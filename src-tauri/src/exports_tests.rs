use super::*;
use std::os::unix::fs::{symlink, PermissionsExt};
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-export-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&p).unwrap();
        let p = fs::canonicalize(p).unwrap();
        fs::create_dir(p.join("targets")).unwrap();
        Self(p)
    }
    fn setup(&self) -> (ExportsState, DesktopState, DesktopReadTicket) {
        let p = self.0.join("source.md");
        fs::write(&p, b"source unchanged\r\n").unwrap();
        let d = DesktopState::new(self.0.join("desktop-cache")).unwrap();
        let q = d.enqueue_open(p).unwrap();
        let t = d.open_pending(&q.request_id).unwrap();
        (ExportsState::new(self.0.join("export-cache")), d, t)
    }
    fn target(&self, name: &str) -> PathBuf {
        self.0.join("targets").join(name)
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::set_permissions(self.0.join("targets"), fs::Permissions::from_mode(0o700)).unwrap();
        if self.0.join("export-cache").exists() {
            fs::set_permissions(
                self.0.join("export-cache"),
                fs::Permissions::from_mode(0o700),
            )
            .unwrap();
        }
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn request(t: &ExportTicket, doc: &str, text: &str, version: u64) -> ExportRequest {
    ExportRequest {
        request_id: t.request_id.clone(),
        document_id: doc.into(),
        edit_session_id: "editor-snapshot".into(),
        buffer_version: version,
        expected_utf16_length: text.encode_utf16().count() as u64,
    }
}
fn receive(
    s: &ExportsState,
    d: &DesktopState,
    doc: &str,
    target: PathBuf,
    text: &str,
) -> ExportTicket {
    let t = s.grant(d, doc, target).unwrap();
    s.begin(request(&t, doc, text, 7)).unwrap();
    if !text.is_empty() {
        s.chunk(doc, &t.request_id, 0, text).unwrap();
    }
    t
}
fn body(d: &DesktopState, t: &DesktopReadTicket) -> String {
    let mut text = String::new();
    loop {
        let c = d.read(&t.document_id, &t.read_id).unwrap();
        text.push_str(&c.text);
        if c.done {
            return text;
        }
    }
}
#[test]
fn export_new_utf8_bom_mixed_eol_exact_and_idempotent_ack_keeps_source() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    assert!(!b.0.join("export-cache").exists());
    let text = "\u{feff}한글😀\r\nLF\nCR\rlast";
    let p = b.target("new.md");
    let t = s.grant(&d, &source.document_id, p.clone()).unwrap();
    assert!(!p.exists());
    assert!(!b.0.join("export-cache").exists());
    let r = request(&t, &source.document_id, text, 19);
    assert_eq!(s.begin(r.clone()).unwrap().next_sequence, 0);
    let split = "\u{feff}한글😀\r\n";
    let rest = "LF\nCR\rlast";
    assert!(s
        .chunk(&source.document_id, &t.request_id, 1, rest)
        .is_err());
    s.chunk(&source.document_id, &t.request_id, 0, split)
        .unwrap();
    s.chunk(&source.document_id, &t.request_id, 0, split)
        .unwrap();
    assert!(s
        .chunk(&source.document_id, &t.request_id, 0, "changed")
        .is_err());
    assert_eq!(s.begin(r.clone()).unwrap().next_sequence, 1);
    s.chunk(&source.document_id, &t.request_id, 1, rest)
        .unwrap();
    let saved = s.commit(&d, &source.document_id, &t.request_id).unwrap();
    assert_eq!(saved.saved_buffer_version, 19);
    assert_eq!(saved.bytes, text.len() as u64);
    assert!(saved.warning.is_none());
    assert!(saved.open_error.is_none());
    assert_eq!(fs::read(&p).unwrap(), text.as_bytes());
    assert!(saved.ticket.as_ref().unwrap().bom);
    assert_eq!(body(&d, saved.ticket.as_ref().unwrap()), &text[3..]);
    assert_eq!(
        serde_json::to_value(s.commit(&d, &source.document_id, &t.request_id).unwrap()).unwrap(),
        serde_json::to_value(&saved).unwrap()
    );
    assert!(s.begin(r).unwrap().completed.is_some());
    assert!(s.ack("wrong-owner", &t.request_id, 19).is_err());
    assert!(s.ack(&source.document_id, &t.request_id, 20).is_err());
    s.ack(&source.document_id, &t.request_id, 19).unwrap();
    assert!(s.commit(&d, &source.document_id, &t.request_id).is_err());
    assert!(s
        .chunk(&source.document_id, &t.request_id, 0, split)
        .is_err());
    assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    assert_eq!(fs::read_dir(b.0.join("export-cache")).unwrap().count(), 0);
    assert_eq!(
        fs::read(b.0.join("source.md")).unwrap(),
        b"source unchanged\r\n"
    );
    assert_eq!(body(&d, &source), "source unchanged\r\n");
}
#[test]
fn export_existing_and_concurrent_target_never_overwrite_and_cancel_preserves_failed_material() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let p = b.target("raced.sql");
    fs::write(&p, b"existing").unwrap();
    assert!(s.grant(&d, &source.document_id, p.clone()).is_err());
    fs::remove_file(&p).unwrap();
    let t = receive(&s, &d, &source.document_id, p.clone(), "snapshot");
    std::thread::scope(|scope| {
        scope
            .spawn(|| fs::write(&p, b"racing creator").unwrap())
            .join()
            .unwrap();
    });
    assert!(s.commit(&d, &source.document_id, &t.request_id).is_err());
    assert_eq!(fs::read(&p).unwrap(), b"racing creator");
    assert!(s.ack(&source.document_id, &t.request_id, 7).is_err());
    assert_eq!(
        s.cancel(&source.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "cancel_preserved"
    );
    assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    assert!(fs::read_dir(b.0.join("export-cache")).unwrap().any(|e| e
        .unwrap()
        .path()
        .extension()
        .is_some_and(|e| e == "stage")));
    assert!(!fs::read_dir(b.0.join("targets")).unwrap().any(|e| e
        .unwrap()
        .file_name()
        .to_str()
        .unwrap()
        .starts_with(".noteweave-")));
    let next = receive(
        &s,
        &d,
        &source.document_id,
        b.target("fresh.sql"),
        "retry snapshot",
    );
    let done = s.commit(&d, &source.document_id, &next.request_id).unwrap();
    s.ack(
        &source.document_id,
        &next.request_id,
        done.saved_buffer_version,
    )
    .unwrap();
    assert_eq!(fs::read(b.target("fresh.sql")).unwrap(), b"retry snapshot");
}
#[test]
fn export_partial_write_permission_failure_and_protocol_preserve_source_and_snapshot() {
    for fault in ["partial-write", "permission", "short"] {
        let b = Sandbox::new();
        let (s, d, source) = b.setup();
        let p = b.target("failure.txt");
        let t = s.grant(&d, &source.document_id, p.clone()).unwrap();
        let r = request(&t, &source.document_id, "snapshot", 7);
        s.begin(r).unwrap();
        if fault == "partial-write" {
            *s.core.fault.lock().unwrap() = Some(fault);
            assert!(s
                .chunk(&source.document_id, &t.request_id, 0, "snapshot")
                .is_err());
        } else if fault == "permission" {
            s.chunk(&source.document_id, &t.request_id, 0, "snapshot")
                .unwrap();
            fs::set_permissions(b.0.join("targets"), fs::Permissions::from_mode(0o500)).unwrap();
        } else {
            s.chunk(&source.document_id, &t.request_id, 0, "snap")
                .unwrap();
        }
        assert!(s.commit(&d, &source.document_id, &t.request_id).is_err());
        assert!(!p.exists());
        assert_eq!(
            fs::read(b.0.join("source.md")).unwrap(),
            b"source unchanged\r\n"
        );
        assert_eq!(
            s.cancel(&source.document_id, &t.request_id)
                .unwrap_err()
                .kind,
            "cancel_preserved"
        );
        assert!(s.core.inner.lock().unwrap().sessions.is_empty());
        let stage = fs::read_dir(b.0.join("export-cache"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.extension().is_some_and(|e| e == "stage"))
            .unwrap();
        assert!(!fs::read(stage).unwrap().is_empty());
    }
}
#[test]
fn export_success_open_failure_and_post_publish_warning_are_separate_results() {
    for fault in ["open", "after-publish", "external-after-publish"] {
        let b = Sandbox::new();
        let (s, d, source) = b.setup();
        let p = b.target("saved.md");
        let t = receive(&s, &d, &source.document_id, p.clone(), "saved snapshot");
        *s.core.fault.lock().unwrap() = Some(fault);
        let saved = s.commit(&d, &source.document_id, &t.request_id).unwrap();
        assert_eq!(saved.bytes, 14);
        assert!(saved.ticket.is_none());
        assert!(saved.open_error.is_some());
        assert_eq!(
            fs::read(&p).unwrap(),
            if fault == "external-after-publish" {
                &b"external changed"[..]
            } else {
                &b"saved snapshot"[..]
            }
        );
        let result = s.ack(&source.document_id, &t.request_id, 7);
        if fault == "open" {
            assert!(saved.warning.is_none());
            result.unwrap();
            assert_eq!(fs::read_dir(b.0.join("export-cache")).unwrap().count(), 0);
        } else {
            assert!(saved.warning.is_some());
            assert_eq!(result.unwrap_err().kind, "ack_cleanup");
            assert_eq!(fs::read_dir(b.0.join("export-cache")).unwrap().count(), 2);
        }
        assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    }
}
#[test]
fn export_target_parent_and_cache_links_or_replacement_are_rejected() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let p = b.target("new.md");
    let t = receive(&s, &d, &source.document_id, p.clone(), "snapshot");
    fs::rename(b.0.join("targets"), b.0.join("old-targets")).unwrap();
    fs::create_dir(b.0.join("targets")).unwrap();
    assert!(s.commit(&d, &source.document_id, &t.request_id).is_err());
    assert!(!p.exists());
    assert_eq!(
        s.cancel(&source.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "cancel_preserved"
    );
    let alias = b.0.join("alias");
    symlink(b.0.join("targets"), &alias).unwrap();
    assert!(s
        .grant(&d, &source.document_id, alias.join("bad.txt"))
        .is_err());
    fs::write(b.target("real.md"), b"real").unwrap();
    symlink(b.target("real.md"), b.target("link.md")).unwrap();
    assert!(s
        .grant(&d, &source.document_id, b.target("link.md"))
        .is_err());
    fs::hard_link(b.target("real.md"), b.target("hard.md")).unwrap();
    assert!(s
        .grant(&d, &source.document_id, b.target("hard.md"))
        .is_err());
    assert_eq!(fs::read(b.target("real.md")).unwrap(), b"real");
    let state = ExportsState::new(b.0.join("alias-cache"));
    symlink(b.0.join("targets"), b.0.join("alias-cache")).unwrap();
    let t = state
        .grant(&d, &source.document_id, b.target("other.md"))
        .unwrap();
    assert!(state
        .begin(request(&t, &source.document_id, "x", 1))
        .is_err());
    assert!(!b.target("other.md").exists());
}
#[test]
fn export_cancel_reclaims_grants_and_receiving_slots_without_deleting_artifacts() {
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "exports::tests::export_cancel_fd_child",
            "--ignored",
            "--nocapture",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
#[test]
#[ignore]
fn export_cancel_fd_child() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let base = fs::read_dir("/dev/fd").unwrap().count();
    for n in 0..16 {
        let t = s
            .grant(&d, &source.document_id, b.target(&format!("cancel-{n}.md")))
            .unwrap();
        s.cancel(&source.document_id, &t.request_id).unwrap();
        assert!(s.commit(&d, &source.document_id, &t.request_id).is_err());
    }
    let mut grants = vec![];
    for n in 0..MAX_REQUESTS {
        grants.push(
            s.grant(&d, &source.document_id, b.target(&format!("active-{n}.md")))
                .unwrap(),
        );
    }
    assert_eq!(
        s.grant(&d, &source.document_id, b.target("excess.md"))
            .unwrap_err()
            .kind,
        "budget"
    );
    for t in grants {
        s.cancel(&source.document_id, &t.request_id).unwrap();
    }
    let t = receive(
        &s,
        &d,
        &source.document_id,
        b.target("partial.md"),
        "partial",
    );
    assert_eq!(
        s.cancel(&source.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "cancel_preserved"
    );
    assert!(s
        .chunk(&source.document_id, &t.request_id, 0, "partial")
        .is_err());
    assert!(!b.target("partial.md").exists());
    assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    assert!(fs::read_dir("/dev/fd").unwrap().count() <= base + 8);
}
#[test]
fn export_empty_snapshot_source_deleted_after_grant_and_request_binding() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let p = b.target("empty.txt");
    assert!(s.grant(&d, "unknown", p.clone()).is_err());
    let t = s.grant(&d, &source.document_id, p.clone()).unwrap();
    let mut r = request(&t, "other", "", 3);
    assert!(s.begin(r.clone()).is_err());
    r.document_id = source.document_id.clone();
    s.begin(r.clone()).unwrap();
    r.buffer_version = 4;
    assert!(s.begin(r).is_err());
    assert!(s.chunk("other", &t.request_id, 0, "x").is_err());
    assert!(s.commit(&d, "other", &t.request_id).is_err());
    fs::remove_file(b.0.join("source.md")).unwrap();
    let done = s.commit(&d, &source.document_id, &t.request_id).unwrap();
    assert_eq!(done.bytes, 0);
    assert_eq!(fs::read(p).unwrap(), b"");
    s.ack(&source.document_id, &t.request_id, 3).unwrap();
}
#[test]
fn export_ack_external_modification_and_cache_permission_warn_and_keep_snapshot() {
    for permission in [false, true] {
        let b = Sandbox::new();
        let (s, d, source) = b.setup();
        let p = b.target("saved.txt");
        let t = receive(&s, &d, &source.document_id, p.clone(), "snapshot");
        let done = s.commit(&d, &source.document_id, &t.request_id).unwrap();
        if permission {
            fs::set_permissions(b.0.join("export-cache"), fs::Permissions::from_mode(0o500))
                .unwrap();
        } else {
            fs::write(&p, b"external").unwrap();
        }
        assert_eq!(
            s.ack(
                &source.document_id,
                &t.request_id,
                done.saved_buffer_version
            )
            .unwrap_err()
            .kind,
            "ack_cleanup"
        );
        assert!(s.core.inner.lock().unwrap().sessions.is_empty());
        assert_eq!(fs::read_dir(b.0.join("export-cache")).unwrap().count(), 2);
        assert_eq!(
            fs::read(&p).unwrap(),
            if permission {
                &b"snapshot"[..]
            } else {
                &b"external"[..]
            }
        );
    }
}

#[test]
fn export_artifact_budget_is_separate_from_cancelled_request_slots() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let t = s
        .grant(&d, &source.document_id, b.target("budget.md"))
        .unwrap();
    fs::create_dir(b.0.join("export-cache")).unwrap();
    for n in 0..MAX_ARTIFACTS - 2 {
        fs::write(
            b.0.join("export-cache").join(format!(".preserved-{n}")),
            b"",
        )
        .unwrap();
    }
    s.begin(request(&t, &source.document_id, "x", 1)).unwrap();
    s.chunk(&source.document_id, &t.request_id, 0, "x").unwrap();
    assert_eq!(
        s.cancel(&source.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "cancel_preserved"
    );
    let next = s
        .grant(&d, &source.document_id, b.target("budget-next.md"))
        .unwrap();
    assert_eq!(
        s.begin(request(&next, &source.document_id, "x", 2))
            .unwrap_err()
            .kind,
        "budget"
    );
    s.cancel(&source.document_id, &next.request_id).unwrap();
    assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    assert!(!b.target("budget.md").exists());
    assert_eq!(
        fs::read_dir(b.0.join("export-cache")).unwrap().count(),
        MAX_ARTIFACTS
    );
}

#[test]
fn export_actual_desktop_document_budget_failure_is_saved_with_open_error() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    for _ in 0..127 {
        let q = d.enqueue_open(b.0.join("source.md")).unwrap();
        d.open_pending(&q.request_id).unwrap();
    }
    let p = b.target("budget-saved.txt");
    let t = receive(
        &s,
        &d,
        &source.document_id,
        p.clone(),
        "saved despite open budget",
    );
    let saved = s.commit(&d, &source.document_id, &t.request_id).unwrap();
    assert!(saved.ticket.is_none());
    assert!(saved.open_error.as_ref().unwrap().contains("문서 한도"));
    assert!(saved.warning.is_none());
    assert_eq!(fs::read(&p).unwrap(), b"saved despite open budget");
    s.ack(&source.document_id, &t.request_id, 7).unwrap();
    assert_eq!(
        fs::read(b.0.join("source.md")).unwrap(),
        b"source unchanged\r\n"
    );
}

#[test]
fn export_completed_receipt_is_idempotent_even_when_cache_is_replaced() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let t = receive(
        &s,
        &d,
        &source.document_id,
        b.target("durable.txt"),
        "snapshot",
    );
    let done = s.commit(&d, &source.document_id, &t.request_id).unwrap();
    let cache = b.0.join("export-cache");
    let preserved = b.0.join("moved-cache");
    fs::rename(&cache, &preserved).unwrap();
    fs::create_dir(&cache).unwrap();
    assert_eq!(
        serde_json::to_value(s.commit(&d, &source.document_id, &t.request_id).unwrap()).unwrap(),
        serde_json::to_value(&done).unwrap()
    );
    assert!(s
        .begin(request(&t, &source.document_id, "snapshot", 7))
        .unwrap()
        .completed
        .is_some());
    s.chunk(&source.document_id, &t.request_id, 0, "snapshot")
        .unwrap();
    assert_eq!(
        s.ack(&source.document_id, &t.request_id, 7)
            .unwrap_err()
            .kind,
        "ack_cleanup"
    );
    assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    assert_eq!(fs::read_dir(preserved).unwrap().count(), 2);
    assert_eq!(fs::read(b.target("durable.txt")).unwrap(), b"snapshot");
}

#[test]
fn export_changed_stage_and_larger_ack_target_have_bounded_snapshot_validation() {
    let b = Sandbox::new();
    let (s, d, source) = b.setup();
    let t = receive(
        &s,
        &d,
        &source.document_id,
        b.target("never-published.txt"),
        "snapshot",
    );
    let stage = s
        .core
        .inner
        .lock()
        .unwrap()
        .sessions
        .get(&t.request_id)
        .unwrap()
        .stage
        .clone();
    OpenOptions::new()
        .append(true)
        .open(&stage)
        .unwrap()
        .write_all(&vec![b'x'; 128 * 1024])
        .unwrap();
    assert_eq!(
        s.commit(&d, &source.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "conflict"
    );
    assert!(!b.target("never-published.txt").exists());
    assert_eq!(
        s.cancel(&source.document_id, &t.request_id)
            .unwrap_err()
            .kind,
        "cancel_preserved"
    );
    let raw = fs::read(&stage).unwrap();
    assert_eq!(&raw[..8], b"snapshot");
    assert_eq!(raw.len(), 8 + 128 * 1024);
    let next = receive(
        &s,
        &d,
        &source.document_id,
        b.target("saved.txt"),
        "snapshot",
    );
    let saved = s.commit(&d, &source.document_id, &next.request_id).unwrap();
    fs::write(b.target("saved.txt"), vec![b'y'; 128 * 1024]).unwrap();
    assert_eq!(
        s.ack(
            &source.document_id,
            &next.request_id,
            saved.saved_buffer_version
        )
        .unwrap_err()
        .kind,
        "ack_cleanup"
    );
    assert!(s.core.inner.lock().unwrap().sessions.is_empty());
    let cache = fs::read_dir(b.0.join("export-cache"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect::<Vec<_>>();
    assert!(cache
        .iter()
        .filter(|p| p.extension().is_some_and(|e| e == "stage"))
        .any(|p| fs::read(p).unwrap() == b"snapshot"));
    assert_eq!(
        fs::read(b.0.join("source.md")).unwrap(),
        b"source unchanged\r\n"
    );
}

#[test]
fn deleted_source_before_grant_exports_existing_snapshot() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    fs::remove_file(b.0.join("source.md")).unwrap();
    let text = "\u{feff}한글\r\nlast";
    let target = b.target("deleted-source.txt");
    let grant = receive(&s, &d, &t.document_id, target.clone(), text);
    let saved = s.commit(&d, &t.document_id, &grant.request_id).unwrap();
    assert_eq!(fs::read(&target).unwrap(), text.as_bytes());
    assert_eq!(saved.bytes, text.len() as u64);
    assert!(!b.0.join("source.md").exists());
}
