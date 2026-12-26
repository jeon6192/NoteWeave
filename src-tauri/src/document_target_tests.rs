use super::*;
use std::os::unix::fs::symlink;
struct Fixture {
    root: PathBuf,
    d: DesktopState,
    e: ExportsState,
    w: WindowState,
    t: TargetState,
    dirs: ManagedDirectories,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "nw-target-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        Self {
            d: DesktopState::new(root.join("cache")).unwrap(),
            e: ExportsState::new(root.join("exports")),
            w: WindowState::default(),
            t: TargetState::new(root.join("targets")),
            dirs: ManagedDirectories {
                notes: root.join("notes"),
                recovery: root.join("recovery"),
                cache: root.join("cache"),
                state: root.join("state"),
            },
            root,
        }
    }
    fn source(&self, kind: &str) -> DesktopReadTicket {
        let (_, ticket) = self.d.new_document(kind).unwrap();
        self.w
            .claim("main", &ticket.document_id, &ticket.path)
            .unwrap();
        while !self
            .d
            .read(&ticket.document_id, &ticket.read_id)
            .unwrap()
            .done
        {}
        ticket
    }
    fn grant(&self, source: &DesktopReadTicket, name: &str) -> TargetTicket {
        self.t
            .grant(
                &self.d,
                &self.e,
                &self.w,
                &self.dirs,
                "main",
                &source.document_id,
                0,
                self.root.join(name),
                true,
            )
            .unwrap()
    }
    fn upload(&self, source: &DesktopReadTicket, target: &TargetTicket, text: &str) {
        self.t
            .begin(
                &self.e,
                TargetRequest {
                    request_id: target.request_id.clone(),
                    document_id: source.document_id.clone(),
                    edit_session_id: "edit-a".into(),
                    binding_generation: 0,
                    buffer_version: 4,
                    expected_utf16_length: text.encode_utf16().count() as u64,
                },
            )
            .unwrap();
        if !text.is_empty() {
            self.t
                .chunk(&self.e, &source.document_id, &target.request_id, 0, text)
                .unwrap();
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}
#[test]
fn first_save_bom_mixed_eol_eof_binding_and_idempotent_receipt() {
    let f = Fixture::new();
    let src = f.source("sql");
    let text = "\u{feff}select 1;\r\n한글\r끝";
    let t = f.grant(&src, "first.sql");
    f.upload(&src, &t, text);
    let result =
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
            .unwrap();
    assert!(result.adoption_error.is_none(), "{:?}", result);
    assert_eq!(fs::read(f.root.join("first.sql")).unwrap(), text.as_bytes());
    assert_eq!(result.saved_buffer_version, 4);
    assert_eq!(result.binding_generation, 1);
    let binding = result.binding.as_ref().unwrap();
    assert!(f
        .d
        .read(&binding.ticket.document_id, &binding.ticket.read_id)
        .is_err());
    assert!(f.w.authorize("main", &binding.ticket.document_id).is_ok());
    assert!(f.d.registered_locator(&src.document_id).is_ok());
    fs::write(f.root.join("first.sql"), b"later").unwrap();
    assert_eq!(
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
            .unwrap()
            .binding
            .as_ref()
            .unwrap()
            .metadata
            .revision,
        binding.metadata.revision
    );
    assert_eq!(fs::read(f.root.join("first.sql")).unwrap(), b"later");
}
#[test]
fn existing_replacement_preserves_source_bom_and_rechecks_revision() {
    let f = Fixture::new();
    let src = f.source("txt");
    fs::write(f.root.join("replace.txt"), b"old").unwrap();
    let t = f.grant(&src, "replace.txt");
    let text = "\u{feff}new\r\n";
    f.upload(&src, &t, text);
    let done =
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
            .unwrap();
    assert!(done.binding.is_some(), "{done:?}");
    assert_eq!(
        fs::read(f.root.join("replace.txt")).unwrap(),
        text.as_bytes()
    );
    f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &t.request_id, 4)
        .unwrap();
    assert!(f
        .t
        .status(&src.document_id, &t.request_id)
        .unwrap()
        .is_some());
    fs::write(f.root.join("race.txt"), b"old").unwrap();
    let src = f.source("txt");
    let second = f.grant(&src, "race.txt");
    f.upload(&src, &second, "race");
    fs::write(f.root.join("race.txt"), b"external edit").unwrap();
    assert_eq!(
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &second.request_id)
            .unwrap_err()
            .kind,
        "conflict"
    );
    assert_eq!(fs::read(f.root.join("race.txt")).unwrap(), b"external edit");
}
#[test]
fn reservations_block_same_window_other_window_and_new_open() {
    let f = Fixture::new();
    let a = f.source("md");
    let b = f.source("txt");
    let target = f.grant(&a, "reserved.md");
    let c = f.source("md");
    let other_window = f.w.reserve().unwrap();
    f.w.release("main", &c.document_id).unwrap();
    f.w.claim(&other_window, &c.document_id, &c.path).unwrap();
    // dialog parent는 호출 창이야. 다른 창 문서의 grant나 예약을 대신 얻을 수 없어.
    assert_eq!(f.t.grant(&f.d, &f.e, &f.w, &f.dirs, "main", &c.document_id,
        0, f.root.join("wrong-window.md"), true).unwrap_err().kind, "scope");
    assert_eq!(f.t.grant(&f.d, &f.e, &f.w, &f.dirs, &other_window, &a.document_id,
        0, f.root.join("wrong-owner.md"), true).unwrap_err().kind, "scope");
    assert!(f.t.grant(&f.d, &f.e, &f.w, &f.dirs, &other_window, &c.document_id,
        0, f.root.join("reserved.md"), true).is_err());
    let owned = f.t.grant(&f.d, &f.e, &f.w, &f.dirs, &other_window, &c.document_id,
        0, f.root.join("own-window.md"), true).unwrap();
    f.t.cancel(&f.d, &f.e, &f.w, &c.document_id, &owned.request_id).unwrap();
    assert!(!f.root.join("wrong-window.md").exists());
    assert!(!f.root.join("wrong-owner.md").exists());
    assert!(!f.root.join("own-window.md").exists());
    assert!(f
        .t
        .grant(
            &f.d,
            &f.e,
            &f.w,
            &f.dirs,
            "main",
            &b.document_id,
            0,
            f.root.join("reserved.md"),
            true
        )
        .is_err());
    fs::write(f.root.join("reserved.md"), b"outside").unwrap();
    let q = f.d.enqueue_open(f.root.join("reserved.md")).unwrap();
    assert_eq!(f.d.open_pending(&q.request_id).unwrap_err().kind, "busy");
    f.upload(&a, &target, "mine");
    assert!(f
        .t
        .commit(&f.d, &f.e, &f.w, &a.document_id, &target.request_id)
        .is_err());
    assert_eq!(fs::read(f.root.join("reserved.md")).unwrap(), b"outside");
}
#[test]
fn protected_alias_and_untitled_direct_save_rejected() {
    let f = Fixture::new();
    let src = f.source("md");
    let r = SaveRequest {
        request_id: "bad".into(),
        document_id: src.document_id.clone(),
        edit_session_id: "edit".into(),
        buffer_version: 1,
        expected_revision: "none".into(),
        expected_utf16_length: 0,
    };
    assert_eq!(f.d.begin_save(r).unwrap_err().kind, "scope");
    assert!(f
        .t
        .grant(
            &f.d,
            &f.e,
            &f.w,
            &f.dirs,
            "main",
            &src.document_id,
            0,
            PathBuf::from(&src.path),
            true
        )
        .is_err());
    let path = f.root.join("source.md");
    fs::write(&path, b"original").unwrap();
    let q = f.d.enqueue_open(path.clone()).unwrap();
    let t = f.d.open_pending(&q.request_id).unwrap();
    f.w.claim("main", &t.document_id, &t.path).unwrap();
    symlink(&path, f.root.join("alias.md")).unwrap();
    assert!(f
        .t
        .grant(
            &f.d,
            &f.e,
            &f.w,
            &f.dirs,
            "main",
            &src.document_id,
            0,
            f.root.join("alias.md"),
            true
        )
        .is_err());
    assert!(f
        .t
        .grant(
            &f.d,
            &f.e,
            &f.w,
            &f.dirs,
            "main",
            &src.document_id,
            0,
            path,
            true
        )
        .is_err());
    assert_eq!(fs::read(f.root.join("source.md")).unwrap(), b"original");
}
#[cfg(target_os = "macos")]
#[test]
fn absent_case_unicode_alias_reservation_and_open_are_blocked() {
    let f = Fixture::new();
    let a = f.source("md");
    let b = f.source("md");
    for (left, right) in [("Case.md", "case.md"), ("Café.md", "Cafe\u{301}.md")] {
        if !crate::desktop::same_target_candidate(&f.root.join(left), &f.root.join(right)).unwrap()
        {
            continue;
        }
        let t = f.grant(&a, left);
        assert!(f
            .t
            .grant(
                &f.d,
                &f.e,
                &f.w,
                &f.dirs,
                "main",
                &b.document_id,
                0,
                f.root.join(right),
                true
            )
            .is_err());
        fs::write(f.root.join(right), b"external").unwrap();
        let q = f.d.enqueue_open(f.root.join(right)).unwrap();
        assert_eq!(f.d.open_pending(&q.request_id).unwrap_err().kind, "busy");
        f.t.cancel(&f.d, &f.e, &f.w, &a.document_id, &t.request_id)
            .unwrap();
        fs::remove_file(f.root.join(right)).unwrap();
    }
}
#[test]
fn replacement_readonly_failure_and_missing_chunks_preserve_original() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let src = f.source("txt");
    let p = f.root.join("readonly.txt");
    fs::write(&p, b"original\r\n").unwrap();
    fs::set_permissions(&p, fs::Permissions::from_mode(0o400)).unwrap();
    let t = f.grant(&src, "readonly.txt");
    f.upload(&src, &t, "new");
    assert!(f
        .t
        .commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
        .is_err());
    assert_eq!(fs::read(&p).unwrap(), b"original\r\n");
    f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
        .unwrap();
    let p = f.root.join("incomplete.txt");
    fs::write(&p, b"unchanged").unwrap();
    let t = f.grant(&src, "incomplete.txt");
    f.t.begin(
        &f.e,
        TargetRequest {
            request_id: t.request_id.clone(),
            document_id: src.document_id.clone(),
            edit_session_id: "missing".into(),
            binding_generation: 0,
            buffer_version: 1,
            expected_utf16_length: 9,
        },
    )
    .unwrap();
    f.t.chunk(&f.e, &src.document_id, &t.request_id, 0, "short")
        .unwrap();
    assert_eq!(
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "protocol"
    );
    assert_eq!(fs::read(p).unwrap(), b"unchanged");
    assert!(fs::read_dir(f.root.join("targets")).unwrap().count() >= 2);
}
#[test]
fn failed_window_reservation_releases_rekeyed_export_and_native_reservation() {
    let f = Fixture::new();
    let src = f.source("md");
    let w = f.w.clone();
    let id = src.document_id.clone();
    *f.t.before_reserve.lock().unwrap() = Some(Box::new(move || w.release("main", &id).unwrap()));
    let path = f.root.join("not-created.md");
    assert!(f
        .t
        .grant(
            &f.d,
            &f.e,
            &f.w,
            &f.dirs,
            "main",
            &src.document_id,
            0,
            path.clone(),
            true
        )
        .is_err());
    assert!(!path.exists());
    assert_eq!(f.e.release_document(&src.document_id).unwrap(), 0);
    f.d.reserve_target(&path, "new-owner").unwrap();
    f.d.unreserve_target(&path, "new-owner").unwrap();
}
#[test]
fn published_then_external_change_returns_partial_and_never_republishes() {
    let f = Fixture::new();
    let src = f.source("txt");
    let target = f.grant(&src, "published.txt");
    let path = f.root.join("published.txt");
    f.upload(&src, &target, "snapshot");
    *f.t.before_adopt.lock().unwrap() =
        Some(Box::new(move || fs::write(path, b"external").unwrap()));
    let done =
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id)
            .unwrap();
    assert!(done.binding.is_none());
    assert!(done.adoption_error.is_some());
    assert_eq!(done.bytes, 8);
    assert!(f.d.registered_locator(&src.document_id).is_ok());
    let again =
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id)
            .unwrap();
    assert_eq!(again.adoption_error, done.adoption_error);
    assert!(f
        .t
        .status(&src.document_id, &target.request_id)
        .unwrap()
        .unwrap()
        .binding
        .is_none());
    assert_eq!(fs::read(f.root.join("published.txt")).unwrap(), b"external");
    assert_eq!(
        f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &target.request_id, 4)
            .unwrap_err()
            .kind,
        "ack_cleanup"
    );
    let artifacts = files_under(&f.root);
    let other_window = f.w.reserve().unwrap();
    assert!(f.t.abandon(&f.d, &f.e, &f.w, &other_window, &src.document_id, &target.request_id, 4).is_err());
    let other = f.source("txt");
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &other.document_id, &target.request_id, 4).is_err());
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, "unknown", 4).is_err());
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &target.request_id, 5).is_err());
    let mut changed = f.t.lock().unwrap().sessions[&target.request_id].request.clone().unwrap();
    changed.edit_session_id = "different-session".into();
    assert!(f.t.begin(&f.e, changed).is_err());
    for _ in 0..2 {
        let abandoned = f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &target.request_id, 4).unwrap();
        assert_eq!(abandoned.request_id, target.request_id);
        assert_eq!(abandoned.target_path, target.target_path);
        assert!(abandoned.preserved);
    }
    // 새 문서 backing 하나 외에는 원본/발행 파일/stage/receipt를 바꾸거나 지우지 않아.
    let after = files_under(&f.root);
    for (path, bytes) in artifacts {
        assert_eq!(after.get(&path), Some(&bytes), "{}", path.display());
    }
    assert_eq!(f.e.release_document(&src.document_id).unwrap(), 0);
    assert!(f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &target.request_id, 4).is_err());
    assert!(f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).is_err());
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap().binding.is_none());
    assert!(f.t.status(&src.document_id, &target.request_id).unwrap().unwrap().binding.is_none());
    assert_eq!(fs::read(f.root.join("published.txt")).unwrap(), b"external");
    // 해제된 대상의 native/창 예약을 다른 소유자가 다시 얻을 수 있어.
    let reserved = f.grant(&other, "published.txt");
    f.t.cancel(&f.d, &f.e, &f.w, &other.document_id, &reserved.request_id).unwrap();
    let next = f.grant(&src, "rescued.txt");
    f.upload(&src, &next, "snapshot");
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &next.request_id).unwrap().binding.is_some());
    f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &next.request_id, 4).unwrap();
    assert_eq!(fs::read(f.root.join("rescued.txt")).unwrap(), b"snapshot");
    assert_eq!(fs::read(&src.path).unwrap(), b"");
}

fn files_under(root: &std::path::Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    let mut files = std::collections::BTreeMap::new();
    for entry in fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() { files.extend(files_under(&path)); }
        else { files.insert(path.clone(), fs::read(path).unwrap()); }
    }
    files
}

#[test]
fn abandon_rejects_pending_receiving_failed_and_successful_requests() {
    let f = Fixture::new();
    let src = f.source("md");
    let t = f.grant(&src, "pending.md");
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &t.request_id, 4).is_err());
    f.upload(&src, &t, "# frozen\r\n");
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &t.request_id, 4).is_err());
    fs::write(f.root.join("pending.md"), b"external").unwrap();
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id).is_err());
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &t.request_id, 4).is_err());
    let _ = f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &t.request_id);
    let t = f.grant(&src, "success.md");
    f.upload(&src, &t, "# frozen\r\n");
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id).unwrap().binding.is_some());
    assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &t.request_id, 4).is_err());
    f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &t.request_id, 4).unwrap();
    f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &t.request_id, 4).unwrap();
    assert_eq!(fs::read(f.root.join("success.md")).unwrap(), b"# frozen\r\n");
}
#[test]
fn cancelled_and_released_source_never_create_target() {
    let f = Fixture::new();
    let src = f.source("txt");
    let t = f.grant(&src, "cancelled.txt");
    f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
        .unwrap();
    assert!(!f.root.join("cancelled.txt").exists());
    assert_eq!(fs::read(&src.path).unwrap(), b"");
    let t = f.grant(&src, "released.txt");
    f.upload(&src, &t, "unsaved");
    f.d.release(&src.document_id).unwrap();
    assert_eq!(
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "scope"
    );
    assert!(!f.root.join("released.txt").exists());
}
#[test]
fn external_save_as_keeps_a_and_subsequent_save_writes_b() {
    let f = Fixture::new();
    let path = f.root.join("a.sql");
    let original = b"select 1;\r\n";
    fs::write(&path, original).unwrap();
    let pending = f.d.enqueue_open(path.clone()).unwrap();
    let src = f.d.open_pending(&pending.request_id).unwrap();
    f.w.claim("main", &src.document_id, &src.path).unwrap();
    while !f.d.read(&src.document_id, &src.read_id).unwrap().done {}
    let t = f.grant(&src, "b.sql");
    f.upload(&src, &t, "select 2;\r\n");
    let saved =
        f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &t.request_id)
            .unwrap();
    let b = saved.binding.as_ref().unwrap();
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(fs::read(f.root.join("b.sql")).unwrap(), b"select 2;\r\n");
    f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &t.request_id, 4)
        .unwrap();
    let text = "select 3;\r\n";
    f.d.begin_save(SaveRequest {
        request_id: "followup".into(),
        document_id: b.ticket.document_id.clone(),
        edit_session_id: "edit-a".into(),
        buffer_version: 5,
        expected_revision: b.metadata.revision.clone(),
        expected_utf16_length: text.encode_utf16().count() as u64,
    })
    .unwrap();
    f.d.chunk(&b.ticket.document_id, "followup", 0, text)
        .unwrap();
    let next = f.d.commit(&b.ticket.document_id, "followup").unwrap();
    assert_eq!(next.saved_buffer_version, 5);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(fs::read(f.root.join("b.sql")).unwrap(), text.as_bytes());
    assert!(f.d.registered_locator(&src.document_id).is_ok());
}

#[test]
fn immediate_target_save_frozen_recovery_survives_state_recreation_in_three_formats() {
    use crate::recovery::{RecoveryRequest, RecoveryState};
    for kind in ["md", "sql", "txt"] {
        for publish in [false, true] {
            let f = Fixture::new();
            let src = f.source(kind);
            let frozen = "\u{feff}고정 n 😀\r\nLF\nCR\r끝";
            let recovery = RecoveryState::new(f.dirs.recovery.clone());
            let request = RecoveryRequest {
                request_id: "immediate-before-timer".into(), document_id: src.document_id.clone(),
                edit_session_id: "edit-a".into(), buffer_version: 4,
                expected_utf16_length: frozen.encode_utf16().count() as u64,
                source_revision: "untitled-internal-reference".into(),
            };
            let target = f.grant(&src, &format!("first.{kind}"));
            recovery.begin(&f.d, request.clone()).unwrap();
            recovery.chunk(&src.document_id, &request.request_id, 0, frozen).unwrap();
            let barrier = recovery.commit(&src.document_id, &request.request_id).unwrap();
            assert_eq!(barrier.stored_buffer_version, 4);
            assert_eq!(barrier.record.buffer_version, 4);
            assert_eq!(barrier.record.edit_session_id, "edit-a");
            assert_eq!(barrier.record.source_kind.as_deref(), Some("untitled"));
            assert_eq!(barrier.record.document_kind.as_deref(), Some(kind));
            f.upload(&src, &target, frozen);
            if publish {
                f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
            }
            // ack/자동 timer 없이 서비스 RAM을 버려. 실제 OS 프로세스 강제 종료 시험은 아니야.
            drop(recovery);
            let reopened = RecoveryState::new(f.dirs.recovery.clone());
            let desktop = DesktopState::new(f.root.join("restart-cache")).unwrap();
            let records = reopened.list().unwrap();
            assert_eq!(records, vec![barrier.record.clone()]);
            let open = reopened.open(&desktop, &records[0].recovery_id).unwrap();
            assert!(open.ticket.bom);
            let mut restored = String::from("\u{feff}");
            loop {
                let chunk = desktop.read(&open.ticket.document_id, &open.ticket.read_id).unwrap();
                restored.push_str(&chunk.text);
                if chunk.done { break; }
            }
            assert_eq!(restored.as_bytes(), frozen.as_bytes());
            assert_eq!(fs::read(&src.path).unwrap(), b"");
            if publish { assert_eq!(fs::read(f.root.join(format!("first.{kind}"))).unwrap(), frozen.as_bytes()); }
            else { assert!(!f.root.join(format!("first.{kind}")).exists()); }
        }
    }
}

#[test]
fn replaced_target_partial_abandon_preserves_all_artifacts_and_export_budget() {
    let f = Fixture::new();
    let original = f.root.join("original.sql");
    fs::write(&original, b"select 1;\r\n").unwrap();
    let pending = f.d.enqueue_open(original.clone()).unwrap();
    let src = f.d.open_pending(&pending.request_id).unwrap();
    f.w.claim("main", &src.document_id, &src.path).unwrap();
    while !f.d.read(&src.document_id, &src.read_id).unwrap().done {}
    let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
    let frozen = "select 4;\r\n";
    let request = crate::recovery::RecoveryRequest {
        request_id: "partial-frozen-recovery".into(), document_id: src.document_id.clone(),
        edit_session_id: "edit-a".into(), buffer_version: 4,
        expected_utf16_length: frozen.encode_utf16().count() as u64,
        source_revision: "original-reference".into(),
    };
    recovery.begin(&f.d, request.clone()).unwrap();
    recovery.chunk(&src.document_id, &request.request_id, 0, frozen).unwrap();
    let stored = recovery.commit(&src.document_id, &request.request_id).unwrap();
    for index in 0..18 {
        let name = format!("partial-{index}.sql");
        // 신규 exporter와 기존 대상 교체 양쪽의 보존 종료를 검증해.
        if index % 2 == 0 { fs::write(f.root.join(&name), b"old target").unwrap(); }
        let target = f.grant(&src, &name);
        f.upload(&src, &target, "select 4;\r\n");
        let path = f.root.join(&name);
        *f.t.before_adopt.lock().unwrap() = Some(Box::new(move || fs::write(path, b"external").unwrap()));
        assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap().binding.is_none());
        let before = files_under(&f.root);
        f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &target.request_id, 4).unwrap();
        assert_eq!(files_under(&f.root), before);
    }
    let target = f.grant(&src, "final.sql");
    f.upload(&src, &target, "select 4;\r\n");
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap().binding.is_some());
    assert_eq!(fs::read(original).unwrap(), b"select 1;\r\n");
    drop(recovery);
    let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
    assert_eq!(recovery.list().unwrap(), vec![stored.record.clone()]);
    let desktop = DesktopState::new(f.root.join("restart-cache")).unwrap();
    let open = recovery.open(&desktop, &stored.record.recovery_id).unwrap();
    let mut body = String::new();
    loop {
        let chunk = desktop.read(&open.ticket.document_id, &open.ticket.read_id).unwrap();
        body.push_str(&chunk.text);
        if chunk.done { break; }
    }
    assert_eq!(body, frozen);
}

#[test]
fn unpublished_cancel_receipt_survives_lost_response_and_preserves_all_files() {
    for existing in [false, true] {
        for scenario in ["partial", "chunk-error", "commit-failure"] {
            let f = Fixture::new();
            let original = f.root.join("original.sql");
            fs::write(&original, b"select 1;\r\n").unwrap();
            let pending = f.d.enqueue_open(original.clone()).unwrap();
            let src = f.d.open_pending(&pending.request_id).unwrap();
            f.w.claim("main", &src.document_id, &src.path).unwrap();
            while !f.d.read(&src.document_id, &src.read_id).unwrap().done {}
            let frozen = "select 4;\r\n";
            let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
            let recovery_request = crate::recovery::RecoveryRequest {
                request_id: "cancel-protection".into(), document_id: src.document_id.clone(),
                edit_session_id: "edit-a".into(), buffer_version: 4,
                expected_utf16_length: frozen.encode_utf16().count() as u64,
                source_revision: "original-reference".into(),
            };
            recovery.begin(&f.d, recovery_request.clone()).unwrap();
            recovery.chunk(&src.document_id, &recovery_request.request_id, 0, frozen).unwrap();
            let stored = recovery.commit(&src.document_id, &recovery_request.request_id).unwrap();
            let path = f.root.join("cancel.sql");
            if existing { fs::write(&path, b"old target").unwrap(); }
            let target = f.grant(&src, "cancel.sql");
            let request = TargetRequest {
                request_id: target.request_id.clone(), document_id: src.document_id.clone(),
                edit_session_id: "edit-a".into(), binding_generation: 0, buffer_version: 4,
                expected_utf16_length: frozen.encode_utf16().count() as u64,
            };
            f.t.begin(&f.e, request.clone()).unwrap();
            let uploaded = if scenario == "partial" { "select" } else { frozen };
            f.t.chunk(&f.e, &src.document_id, &target.request_id, 0, uploaded).unwrap();
            if scenario == "chunk-error" {
                assert!(f.t.chunk(&f.e, &src.document_id, &target.request_id, 0, "changed").is_err());
            }
            if scenario == "commit-failure" {
                fs::write(&path, b"external target").unwrap();
                for _ in 0..2 {
                    assert_eq!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap_err().kind, "conflict");
                }
            }
            // 실패 진단이 있어도 status에서 cancel로 진입할 수 있어. null은 미발행 증명이 아니야.
            assert!(f.t.status(&src.document_id, &target.request_id).unwrap().is_none());
            let before = files_under(&f.root);
            // 첫 cancel 응답을 renderer가 받지 못했다고 가정하고 status/cancel을 다시 호출해.
            f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
            assert!(f.t.status(&src.document_id, &target.request_id).unwrap().is_none());
            f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
            assert_eq!(f.t.begin(&f.e, request).err().unwrap().kind, "cancelled");
            assert!(f.t.chunk(&f.e, &src.document_id, &target.request_id, 1, "late").is_err());
            assert_eq!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap_err().kind, "cancelled");
            assert!(f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &target.request_id, 4).is_err());
            assert_eq!(files_under(&f.root), before);
            assert!(f.t.cancel(&f.d, &f.e, &f.w, "other-document", &target.request_id).is_err());
            assert!(f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, "unknown-request").is_err());
            assert!(f.t.status("other-document", &target.request_id).is_err());
            let other_window = f.w.reserve().unwrap();
            assert!(crate::window_host::authorize_message(&f.w, &other_window, "desktop_target_cancel",
                &serde_json::json!({"documentId":src.document_id,"requestId":target.request_id})).is_err());
            let next = f.grant(&src, "rescued.sql");
            f.upload(&src, &next, frozen);
            assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &next.request_id).unwrap().binding.is_some());
            f.t.ack(&f.d, &f.e, &f.w, &src.document_id, &next.request_id, 4).unwrap();
            assert_eq!(fs::read(original).unwrap(), b"select 1;\r\n");
            assert_eq!(fs::read(f.root.join("rescued.sql")).unwrap(), frozen.as_bytes());
            drop(recovery);
            let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
            assert_eq!(recovery.list().unwrap(), vec![stored.record.clone()]);
            let desktop = DesktopState::new(f.root.join("restart-cache")).unwrap();
            let open = recovery.open(&desktop, &stored.record.recovery_id).unwrap();
            let mut body = String::new();
            loop {
                let chunk = desktop.read(&open.ticket.document_id, &open.ticket.read_id).unwrap();
                body.push_str(&chunk.text);
                if chunk.done { break; }
            }
            assert_eq!(body, frozen);
        }
    }
}

#[test]
fn cancel_reservation_failure_keeps_stopped_receipt_for_retry() {
    let f = Fixture::new();
    let src = f.source("txt");
    let other = f.source("txt");
    let other_window = f.w.reserve().unwrap();
    f.w.release("main", &other.document_id).unwrap();
    f.w.claim(&other_window, &other.document_id, &other.path).unwrap();
    let target = f.grant(&src, "retry.txt");
    f.upload(&src, &target, "stage");
    f.w.cancel_target("main", &target.request_id).unwrap();
    f.w.reserve_target(&other_window, &other.document_id, &target.request_id, &target.target_path).unwrap();
    let before = files_under(&f.root);
    assert_eq!(f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap_err().kind, "scope");
    assert!(f.t.status(&src.document_id, &target.request_id).unwrap().is_none());
    assert_eq!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap_err().kind, "cancelled");
    assert!(!f.t.lock().unwrap().sessions[&target.request_id].cancelled);
    assert!(f.t.grant(&f.d, &f.e, &f.w, &f.dirs, "main", &src.document_id, 0, f.root.join("other.txt"), true).is_err());
    // 정리 실패를 복원한 뒤 하위 exporter cancel(scope)을 반복하지 않고 예약 정리만 재시도해.
    f.w.cancel_target(&other_window, &target.request_id).unwrap();
    f.w.reserve_target("main", &src.document_id, &target.request_id, &target.target_path).unwrap();
    f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
    f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
    assert_eq!(files_under(&f.root), before);
    let next = f.grant(&src, "other.txt");
    f.upload(&src, &next, "stage");
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &next.request_id).unwrap().binding.is_some());
}

#[test]
fn cancel_does_not_normalize_unknown_exporter_or_evict_active_request() {
    let f = Fixture::new();
    let src = f.source("txt");
    let target = f.grant(&src, "unknown.txt");
    f.upload(&src, &target, "stage");
    f.e.release_document(&src.document_id).unwrap();
    assert_eq!(f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap_err().kind, "scope");
    assert!(!f.t.lock().unwrap().sessions[&target.request_id].cancelled);
    assert!(f.t.grant(&f.d, &f.e, &f.w, &f.dirs, "main", &src.document_id, 0, f.root.join("other.txt"), true).is_err());
    assert!(!f.root.join("unknown.txt").exists());
}

#[test]
fn cancelled_receipts_and_exporter_slots_remain_bounded() {
    let f = Fixture::new();
    let src = f.source("md");
    for index in 0..32 {
        let target = f.grant(&src, &format!("cancel-{index}.md"));
        f.upload(&src, &target, "# stage\r\n");
        f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
        assert!(f.t.lock().unwrap().sessions.len() <= 24);
        assert!(!f.root.join(format!("cancel-{index}.md")).exists());
    }
    assert_eq!(f.e.release_document(&src.document_id).unwrap(), 0);
    let target = f.grant(&src, "rescued.md");
    f.upload(&src, &target, "# stage\r\n");
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap().binding.is_some());
}

#[test]
fn null_target_status_never_authorizes_cancelling_published_export() {
    let f = Fixture::new();
    let src = f.source("txt");
    let target = f.grant(&src, "published-before-receipt.txt");
    f.upload(&src, &target, "snapshot");
    // 하위 exporter는 실제 발행했고 상위 receipt는 아직 없는 경계를 직접 구성해.
    f.e.commit_snapshot(&f.d, &src.document_id, &target.request_id).unwrap();
    assert!(f.t.status(&src.document_id, &target.request_id).unwrap().is_none());
    let before = files_under(&f.root);
    assert_eq!(f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap_err().kind, "protocol");
    assert_eq!(files_under(&f.root), before);
    assert!(!f.t.lock().unwrap().sessions[&target.request_id].cancelled);
    let path = f.root.join("published-before-receipt.txt");
    fs::write(&path, b"external").unwrap();
    let saved = f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
    assert!(saved.binding.is_none());
    assert_eq!(fs::read(&path).unwrap(), b"external");
    assert!(f.t.cancel(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).is_err());
    f.t.abandon(&f.d, &f.e, &f.w, "main", &src.document_id, &target.request_id, 4).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"external");
    let next = f.grant(&src, "rescued.txt");
    f.upload(&src, &next, "snapshot");
    assert!(f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &next.request_id).unwrap().binding.is_some());
}

#[test]
fn untitled_real_ticket_matches_frozen_recovery_fields_and_keeps_file_names_after_save() {
    use crate::recovery::{RecoveryRequest, RecoveryState};
    let mut mismatches = Vec::new();
    for kind in ["md", "sql", "txt"] {
        let f = Fixture::new();
        let (_, ticket) = f.d.new_document(kind).unwrap();
        f.w.claim("main", &ticket.document_id, &ticket.path).unwrap();
        let meta = loop {
            let chunk = f.d.read(&ticket.document_id, &ticket.read_id).unwrap();
            assert!(chunk.text.is_empty());
            if chunk.done { break chunk.metadata.unwrap(); }
        };
        assert_eq!(meta.document_id, ticket.document_id);
        assert_eq!(ticket.bytes, 0);
        assert_eq!(meta.bytes, 0);
        assert!(!ticket.bom && !meta.bom);
        assert_eq!(f.d.registered_locator(&ticket.document_id).unwrap(), PathBuf::from(&ticket.path));
        assert_eq!(fs::read(&ticket.path).unwrap(), b"");
        let retry = f.d.retry_read(&ticket.document_id).unwrap();
        assert_eq!(retry.document_id, ticket.document_id);
        assert_eq!(retry.path, ticket.path);
        assert_eq!(retry.bytes, ticket.bytes);
        assert_eq!(retry.bom, ticket.bom);
        loop {
            let chunk = f.d.read(&retry.document_id, &retry.read_id).unwrap();
            assert!(chunk.text.is_empty());
            if chunk.done {
                assert_eq!(chunk.metadata.unwrap().revision, meta.revision);
                break;
            }
        }
        let snapshot = "1";
        let recovery = RecoveryState::new(f.dirs.recovery.clone());
        let request = RecoveryRequest {
            request_id: format!("first-save-fields-{kind}"), document_id: ticket.document_id.clone(),
            edit_session_id: format!("edit-session-{kind}"), buffer_version: 6,
            expected_utf16_length: snapshot.encode_utf16().count() as u64,
            source_revision: meta.revision.clone(),
        };
        let before = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        let begin = recovery.begin(&f.d, request.clone()).unwrap();
        assert_eq!(begin.request_id, request.request_id);
        assert_eq!(begin.next_sequence, 0);
        recovery.chunk(&ticket.document_id, &request.request_id, 0, snapshot).unwrap();
        let stored = recovery.commit(&ticket.document_id, &request.request_id).unwrap();
        let after = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        assert_eq!(stored.request_id, request.request_id);
        assert_eq!(stored.stored_buffer_version, request.buffer_version);
        assert_eq!(stored.record.buffer_version, request.buffer_version);
        assert_eq!(stored.record.edit_session_id, request.edit_session_id);
        assert_eq!(stored.record.source_revision, request.source_revision);
        assert_eq!(stored.record.source_path, ticket.path);
        assert_eq!(stored.record.source_kind.as_deref(), Some("untitled"));
        assert_eq!(stored.record.document_kind.as_deref(), Some(kind));
        assert_eq!(stored.record.bytes, snapshot.len() as u64);
        assert!(!stored.record.recovery_id.is_empty());
        assert!((before..=after).contains(&stored.record.updated_at_ms));
        assert!(stored.record.updated_at_ms < 1u64 << 53);
        let expected_name = format!("제목 없는 문서.{kind}");
        assert_eq!(stored.record.source_name, expected_name);
        eprintln!("untitled_first_save_fields {}", serde_json::json!({
            "kind":kind, "ticketName":ticket.name, "retryName":retry.name,
            "sourceName":stored.record.source_name, "expectedName":expected_name,
            "requestIdMatches":stored.request_id == request.request_id,
            "storedVersion":stored.stored_buffer_version, "recordVersion":stored.record.buffer_version,
            "sessionMatches":stored.record.edit_session_id == request.edit_session_id,
            "revisionMatches":stored.record.source_revision == meta.revision,
            "pathMatches":stored.record.source_path == ticket.path,
            "sourceKind":stored.record.source_kind, "documentKind":stored.record.document_kind,
            "bytes":stored.record.bytes, "updatedAtInRange":(before..=after).contains(&stored.record.updated_at_ms)
        }));
        if ticket.name != stored.record.source_name || retry.name != stored.record.source_name {
            mismatches.push(format!("{kind}: ticket={} retry={} recovery={}", ticket.name, retry.name, stored.record.source_name));
            continue;
        }
        recovery.ack(&f.d, &ticket.document_id, &request.request_id, request.buffer_version).unwrap();
        let name = format!("chosen-user-name.{kind}");
        let target = f.grant(&ticket, &name);
        f.t.begin(&f.e, TargetRequest {
            request_id: target.request_id.clone(), document_id: ticket.document_id.clone(),
            edit_session_id: request.edit_session_id.clone(), binding_generation: 0,
            buffer_version: request.buffer_version, expected_utf16_length: request.expected_utf16_length,
        }).unwrap();
        f.t.chunk(&f.e, &ticket.document_id, &target.request_id, 0, snapshot).unwrap();
        let saved = f.t.commit(&f.d, &f.e, &f.w, &ticket.document_id, &target.request_id).unwrap();
        assert_eq!(saved.saved_buffer_version, request.buffer_version);
        let binding = saved.binding.as_ref().unwrap();
        assert_eq!(saved.target_name, name);
        assert_eq!(binding.ticket.name, name);
        assert_eq!(fs::read(&binding.ticket.path).unwrap(), snapshot.as_bytes());
        let file_retry = f.d.retry_read(&binding.ticket.document_id).unwrap();
        assert_eq!(file_retry.name, name);
        assert_eq!(file_retry.path, binding.ticket.path);
        assert_eq!(fs::read(&ticket.path).unwrap(), b"");
    }
    assert!(mismatches.is_empty(), "실제 ticket/recovery 이름 불일치: {mismatches:?}");
}

#[test]
fn suggested_names_use_real_untitled_and_external_metadata_without_granting_paths() {
    let f = Fixture::new();
    let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
    for kind in ["md", "sql", "txt"] {
        let src = f.source(kind);
        let before = files_under(&f.root);
        assert_eq!(target_file_name(&f.d, &recovery, &src.document_id).unwrap(), format!("제목 없는 문서.{kind}"));
        assert_eq!(files_under(&f.root), before);
        let retry = f.d.retry_read(&src.document_id).unwrap();
        let revision = f.d.read(&retry.document_id, &retry.read_id).unwrap().metadata.unwrap().revision;
        let request = crate::recovery::RecoveryRequest {
            request_id: format!("actual-untitled-{kind}"), document_id: src.document_id.clone(),
            edit_session_id: format!("edit-{kind}"), buffer_version: 6, expected_utf16_length: 1,
            source_revision: revision,
        };
        recovery.begin(&f.d, request.clone()).unwrap();
        recovery.chunk(&src.document_id, &request.request_id, 0, "1").unwrap();
        let stored = recovery.commit(&src.document_id, &request.request_id).unwrap();
        recovery.ack(&f.d, &src.document_id, &request.request_id, 6).unwrap();
        let restarted = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
        let desktop = DesktopState::new(f.root.join(format!("restart-{kind}"))).unwrap();
        let open = restarted.open(&desktop, &stored.record.recovery_id).unwrap();
        let before = files_under(&f.root);
        assert_eq!(target_file_name(&desktop, &restarted, &open.ticket.document_id).unwrap(), stored.record.source_name);
        assert_eq!(files_under(&f.root), before);
    }
    for name in ["Query.SQL", "notes.TxT", "Doc.MD"] {
        let path = f.root.join(name);
        fs::write(&path, b"source\r\n").unwrap();
        let pending = f.d.enqueue_open(path).unwrap();
        let src = f.d.open_pending(&pending.request_id).unwrap();
        f.w.claim("main", &src.document_id, &src.path).unwrap();
        while !f.d.read(&src.document_id, &src.read_id).unwrap().done {}
        let before = files_under(&f.root);
        assert_eq!(target_file_name(&f.d, &recovery, &src.document_id).unwrap(), name);
        assert_eq!(files_under(&f.root), before);
    }
    assert!(target_file_name(&f.d, &recovery, "/renderer/任意.sql").is_err());
    let src = f.source("sql");
    assert!(target_file_name(&f.d, &recovery, &src.document_id).unwrap().ends_with(".sql"));
    let target = f.grant(&src, "explicit-other.txt");
    f.upload(&src, &target, "select 4;\r\n");
    let saved = f.t.commit(&f.d, &f.e, &f.w, &src.document_id, &target.request_id).unwrap();
    assert_eq!(saved.target_name, "explicit-other.txt");
    assert_eq!(fs::read(f.root.join("explicit-other.txt")).unwrap(), b"select 4;\r\n");
    assert!(!f.root.join("explicit-other.sql").exists());
}

#[test]
fn recovered_document_can_be_saved_under_its_own_unlisted_name() {
    for name in ["Dockerfile", ".env", "a.rules"] {
        let f = Fixture::new();
        let path = f.root.join(name);
        fs::write(&path, b"source\n").unwrap();
        let pending = f.d.enqueue_open(path.clone()).unwrap();
        let src = f.d.open_pending(&pending.request_id).unwrap();
        let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
        let request = crate::recovery::RecoveryRequest {
            request_id: "unlisted".into(), document_id: src.document_id.clone(), edit_session_id: "edit".into(),
            buffer_version: 2, expected_utf16_length: 9, source_revision: "source-reference".into(),
        };
        recovery.begin(&f.d, request.clone()).unwrap();
        recovery.chunk(&src.document_id, &request.request_id, 0, "snapshot\n").unwrap();
        recovery.commit(&src.document_id, &request.request_id).unwrap();
        let id = recovery.list().unwrap()[0].recovery_id.clone();
        let desktop = DesktopState::new(f.root.join("restart-cache")).unwrap();
        let open = recovery.open(&desktop, &id).unwrap();
        assert_eq!(target_file_name(&desktop, &recovery, &open.ticket.document_id).unwrap(), name);
        let windows = WindowState::default();
        windows.claim("main", &open.ticket.document_id, &open.ticket.path).unwrap();
        let grant = |target: PathBuf| f.t.grant(&desktop, &f.e, &windows, &f.dirs, "main", &open.ticket.document_id, 0, target, true);
        assert_eq!(grant(f.root.join("다른.rtf")).unwrap_err().kind, "scope");
        fs::remove_file(&path).unwrap();
        assert_eq!(grant(path).unwrap().target_name, name);
    }
}

#[test]
fn suggested_names_use_reopened_recovery_origin_and_bound_untrusted_names() {
    let cases = [
        ("Legacy.SQL".to_owned(), "sql", true, false, "Legacy.SQL".to_owned()),
        ("Legacy.TxT".to_owned(), "txt", true, false, "Legacy.TxT".to_owned()),
        ("Legacy.markdown".to_owned(), "md", true, false, "Legacy.markdown".to_owned()),
        ("제목 없는 문서.sql".to_owned(), "sql", false, true, "제목 없는 문서.sql".to_owned()),
        ("untitled-13.txt".to_owned(), "txt", false, true, "제목 없는 문서.txt".to_owned()),
        ("untitled-13.sql".to_owned(), "sql", true, false, "제목 없는 문서.sql".to_owned()),
        ("body-123-456-7.md".to_owned(), "sql", true, false, "제목 없는 문서.sql".to_owned()),
        ("report.md".to_owned(), "sql", false, false, "report.sql".to_owned()),
        ("report".to_owned(), "txt", false, false, "report".to_owned()),
        ("../leak.sql".to_owned(), "sql", true, false, "제목 없는 문서.sql".to_owned()),
        ("folder\\leak.txt".to_owned(), "txt", true, false, "제목 없는 문서.txt".to_owned()),
        ("bad:name.sql".to_owned(), "sql", true, false, "제목 없는 문서.sql".to_owned()),
        ("bad\nname.txt".to_owned(), "txt", true, false, "제목 없는 문서.txt".to_owned()),
        (format!("{}.sql", "한".repeat(100)), "sql", true, false, "제목 없는 문서.sql".to_owned()),
        ("a".repeat(255), "txt", true, false, "a".repeat(255)),
        (format!("{}.txt", "a".repeat(251)), "txt", true, false, format!("{}.txt", "a".repeat(251))),
        ("hidden".to_owned(), "txt", true, false, "hidden".to_owned()),
        (".hidden.txt".to_owned(), "txt", true, false, ".hidden.txt".to_owned()),
        ("trailing.sql ".to_owned(), "sql", true, false, "제목 없는 문서.sql".to_owned()),
        ("__body__".to_owned(), "txt", true, false, "제목 없는 문서.txt".to_owned()),
    ];
    for (name, kind, legacy, untitled, expected) in cases {
        let f = Fixture::new();
        let path = f.root.join(format!("origin.{kind}"));
        fs::write(&path, b"source\r\n").unwrap();
        let pending = f.d.enqueue_open(path).unwrap();
        let src = f.d.open_pending(&pending.request_id).unwrap();
        let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
        let request = crate::recovery::RecoveryRequest {
            request_id: "suggestion-recovery".into(), document_id: src.document_id.clone(),
            edit_session_id: "edit".into(), buffer_version: 2, expected_utf16_length: 9,
            source_revision: "source-reference".into(),
        };
        recovery.begin(&f.d, request.clone()).unwrap();
        recovery.chunk(&src.document_id, &request.request_id, 0, "snapshot\n").unwrap();
        recovery.commit(&src.document_id, &request.request_id).unwrap();
        drop(recovery);
        // 실제 schema1 manifest의 원본 설명만 변형해. 본문 fingerprint/원본은 그대로야.
        let manifest_path = f.dirs.recovery.join("manifest.json");
        let mut manifest: serde_json::Value = serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        let body_name = manifest["entries"][0]["body"].as_str().unwrap().to_owned();
        let record = manifest["entries"][0]["record"].as_object_mut().unwrap();
        record.insert("sourceName".into(), serde_json::json!(if name == "__body__" { &body_name } else { &name }));
        if legacy { record.remove("sourceKind"); record.remove("documentKind"); }
        if untitled { record.insert("sourceKind".into(), serde_json::json!("untitled")); }
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let recovery = crate::recovery::RecoveryState::new(f.dirs.recovery.clone());
        let records = recovery.list().unwrap();
        let desktop = DesktopState::new(f.root.join("restart-cache")).unwrap();
        let open = recovery.open(&desktop, &records[0].recovery_id).unwrap();
        let before = files_under(&f.root);
        let suggested = target_file_name(&desktop, &recovery, &open.ticket.document_id).unwrap();
        if name == "Legacy.markdown" {
            let windows = WindowState::default();
            windows.claim("main", &open.ticket.document_id, &open.ticket.path).unwrap();
            assert_eq!(f.t.grant(&desktop, &f.e, &windows, &f.dirs, "main", &open.ticket.document_id,
                0, f.root.join("Legacy.rtf"), true).unwrap_err().kind, "scope");
            // .markdown도 md처럼 열고 저장하니 원래 이름을 그대로 제안하고 grant에서 쓸 수 있어야 해.
            let target = f.t.grant(&desktop, &f.e, &windows, &f.dirs, "main", &open.ticket.document_id,
                0, f.root.join(&suggested), true).unwrap();
            assert_eq!(target.target_name, "Legacy.markdown");
            f.t.cancel(&desktop, &f.e, &windows, &open.ticket.document_id, &target.request_id).unwrap();
            assert_eq!(recovery.list().unwrap()[0].source_name, name);
        }
        assert_eq!(suggested, expected, "원본 이름: {name:?}");
        assert_eq!(files_under(&f.root), before);
        assert_eq!(fs::read(f.root.join(format!("origin.{kind}"))).unwrap(), b"source\r\n");
    }
}
