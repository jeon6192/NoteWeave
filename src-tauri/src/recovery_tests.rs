use super::*;
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("nw-recovery-{}", nonce()));
        fs::create_dir(&p).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn setup(&self) -> (RecoveryState, DesktopState, DesktopReadTicket) {
        let p = self.0.join("source.sql");
        fs::write(&p, b"source\r\n").unwrap();
        let d = DesktopState::new(self.0.join("desktop")).unwrap();
        let q = d.enqueue_open(p).unwrap();
        let t = d.open_pending(&q.request_id).unwrap();
        (RecoveryState::new(self.0.join("recovery")), d, t)
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn req(doc: &str, text: &str, v: u64) -> RecoveryRequest {
    RecoveryRequest {
        request_id: nonce(),
        document_id: doc.into(),
        edit_session_id: "test-session".into(),
        buffer_version: v,
        expected_utf16_length: text.encode_utf16().count() as u64,
        source_revision: "revision-reference".into(),
    }
}
fn store(s: &RecoveryState, d: &DesktopState, doc: &str, text: &str, v: u64) -> RecoveryStored {
    let r = req(doc, text, v);
    s.begin(d, r.clone()).unwrap();
    for (n, c) in text.as_bytes().chunks(1024 * 1024).enumerate() {
        s.chunk(
            doc,
            &r.request_id,
            n as u64,
            std::str::from_utf8(c).unwrap(),
        )
        .unwrap();
    }
    s.commit(doc, &r.request_id).unwrap()
}
fn body(d: &DesktopState, t: &DesktopReadTicket) -> String {
    let mut b = String::new();
    loop {
        let c = d.read(&t.document_id, &t.read_id).unwrap();
        b.push_str(&c.text);
        if c.done {
            return b;
        }
    }
}
#[test]
fn restart_deleted_origin_bom_eol_open_and_continued_source() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    assert!(!b.0.join("recovery").exists());
    fs::remove_file(b.0.join("source.sql")).unwrap();
    let text = "\u{feff}한글😀\r\nLF\nCR\rend";
    let saved = store(&s, &d, &t.document_id, text, 1);
    s.ack(&d, &t.document_id, &saved.request_id, 1).unwrap();
    drop(s);
    let s = RecoveryState::new(b.0.join("recovery"));
    assert_eq!(s.list().unwrap(), vec![saved.record.clone()]);
    let opened = s.open(&d, &saved.record.recovery_id).unwrap();
    assert!(s.source_record(&opened.ticket.document_id).unwrap().is_some());
    assert!(s.source_record(&t.document_id).unwrap().is_none());
    assert!(s
        .source_record("renderer-path-is-not-authority")
        .unwrap()
        .is_none());
    assert!(opened.ticket.bom);
    assert_eq!(
        body(&d, &opened.ticket),
        text.trim_start_matches('\u{feff}')
    );
    let mut r = req(&opened.ticket.document_id, "continued", 1);
    r.edit_session_id = "new-recovery-session".into();
    s.begin(&d, r.clone()).unwrap();
    s.chunk(&r.document_id, &r.request_id, 0, "continued")
        .unwrap();
    let second = s.commit(&r.document_id, &r.request_id).unwrap();
    assert_eq!(second.record.source_path, saved.record.source_path);
    assert_eq!(second.record.source_name, "source.sql");
    assert!(!b.0.join("source.sql").exists());
}
#[test]
fn request_order_owner_lengths_duplicates_and_stale() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let r = req(&t.document_id, "abc😀", 4);
    s.begin(&d, r.clone()).unwrap();
    assert!(s.chunk("other", &r.request_id, 0, "abc").is_err());
    assert!(s.chunk(&t.document_id, &r.request_id, 1, "abc").is_err());
    s.chunk(&t.document_id, &r.request_id, 0, "abc").unwrap();
    s.chunk(&t.document_id, &r.request_id, 0, "abc").unwrap();
    assert!(s.chunk(&t.document_id, &r.request_id, 0, "bad").is_err());
    s.chunk(&t.document_id, &r.request_id, 1, "😀").unwrap();
    let a = s.commit(&t.document_id, &r.request_id).unwrap();
    assert_eq!(
        s.commit(&t.document_id, &r.request_id).unwrap().record,
        a.record
    );
    assert!(s.ack(&d, "other", &r.request_id, 4).is_err());
    assert!(s.ack(&d, &t.document_id, &r.request_id, 3).is_err());
    s.ack(&d, &t.document_id, &r.request_id, 4).unwrap();
    assert!(s.commit(&t.document_id, &r.request_id).is_err());
    assert!(s.begin(&d, req(&t.document_id, "older", 3)).is_err());
    assert_eq!(fs::read(b.0.join("source.sql")).unwrap(), b"source\r\n");
}
#[test]
fn discard_manifest_aba_and_open_old_snapshot_pin() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "one", 1);
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
    let old = s.open(&d, &a.record.recovery_id).unwrap();
    let r = req(&t.document_id, "late", 2);
    s.begin(&d, r.clone()).unwrap();
    s.chunk(&t.document_id, &r.request_id, 0, "late").unwrap();
    s.discard(&a.record.recovery_id, 1, "test-session")
        .unwrap();
    assert!(s.core.root.join("manifest.json").exists());
    assert!(s.commit(&t.document_id, &r.request_id).is_err());
    assert!(s.list().unwrap().is_empty());
    assert_eq!(body(&d, &old.ticket), "one");
    s.cancel(&t.document_id, &r.request_id).unwrap();
    d.release(&old.ticket.document_id).unwrap();
    let next = store(&s, &d, &t.document_id, "new", 3);
    s.ack(&d, &t.document_id, &next.request_id, 3).unwrap();
    assert!(!s
        .core
        .root
        .join(format!("body-{}.md", a.record.recovery_id))
        .exists());
}
#[test]
fn failures_keep_last_good_and_partial_bytes() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let good = store(&s, &d, &t.document_id, "last good", 1);
    s.ack(&d, &t.document_id, &good.request_id, 1).unwrap();
    let r = req(&t.document_id, "partial", 2);
    s.begin(&d, r.clone()).unwrap();
    let p = s.lock().unwrap().sessions[&r.request_id].entry.body.clone();
    *s.core.fault.lock().unwrap() = Some("partial");
    assert!(s
        .chunk(&t.document_id, &r.request_id, 0, "partial")
        .is_err());
    assert_eq!(fs::read(s.core.root.join(&p)).unwrap(), b"par");
    assert!(s.ack(&d, &t.document_id, &r.request_id, 2).is_err());
    s.cancel(&t.document_id, &r.request_id).unwrap();
    assert!(!s.core.root.join(&p).exists());
    let r = req(&t.document_id, "metadata failure", 3);
    s.begin(&d, r.clone()).unwrap();
    s.chunk(&t.document_id, &r.request_id, 0, "metadata failure")
        .unwrap();
    *s.core.fault.lock().unwrap() = Some("metadata");
    assert!(s.commit(&t.document_id, &r.request_id).is_err());
    assert_eq!(s.list().unwrap(), vec![good.record]);
}
#[test]
fn snapshots_160_cycles_have_finite_sessions_and_artifacts() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    for v in 1..=160 {
        let a = store(&s, &d, &t.document_id, &format!("v{v}"), v);
        s.ack(&d, &t.document_id, &a.request_id, v).unwrap();
        assert!(s.lock().unwrap().sessions.is_empty());
        assert!(s.lock().unwrap().retired.is_empty());
    }
    assert_eq!(fs::read_dir(&s.core.root).unwrap().count(), 3);
    assert_eq!(s.list().unwrap()[0].buffer_version, 160);
}
#[test]
fn metadata_corruption_symlink_hardlink_and_permission_preserve_bytes() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    for kind in ["metadata", "symlink", "hardlink", "permission"] {
        let b = Sandbox::new();
        let (s, d, t) = b.setup();
        let good = store(&s, &d, &t.document_id, "safe snapshot", 1);
        s.ack(&d, &t.document_id, &good.request_id, 1).unwrap();
        let path = s
            .core
            .root
            .join(format!("body-{}.md", good.record.recovery_id));
        let raw = fs::read(&path).unwrap();
        match kind {
            "metadata" => {
                fs::write(s.core.root.join("manifest.json"), b"{ broken").unwrap();
            }
            "symlink" => {
                fs::rename(&path, s.core.root.join("kept")).unwrap();
                symlink(s.core.root.join("kept"), &path).unwrap();
            }
            "hardlink" => {
                fs::hard_link(&path, s.core.root.join("kept")).unwrap();
            }
            _ => {
                fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
            }
        }
        if kind == "metadata" {
            assert!(s.list().is_err(), "{kind}");
        } else {
            let record = &s.list().unwrap()[0];
            assert!(record.unreadable && !record.damaged, "{kind}");
        }
        assert!(s.open(&d, &good.record.recovery_id).is_err());
        if kind == "permission" {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert_eq!(fs::read(&path).unwrap(), raw);
    }
}
#[test]
fn concurrent_instances_cas_global_conflict_keeps_last_good() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let s2 = RecoveryState::new(s.core.root.clone());
    let r = req(&t.document_id, "late", 1);
    s.begin(&d, r.clone()).unwrap();
    s.chunk(&t.document_id, &r.request_id, 0, "late").unwrap();
    let r2 = req(&t.document_id, "winner", 2);
    let d2 = d.clone();
    let s3 = s2.clone();
    let winner = std::thread::spawn(move || {
        s3.begin(&d2, r2.clone()).unwrap();
        s3.chunk(&r2.document_id, &r2.request_id, 0, "winner")
            .unwrap();
        s3.commit(&r2.document_id, &r2.request_id).unwrap()
    })
    .join()
    .unwrap();
    assert!(s.commit(&t.document_id, &r.request_id).is_err());
    assert_eq!(s2.list().unwrap(), vec![winner.record]);
}
#[test]
fn large_100mib_stream_is_exact_without_whole_body_metadata() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let chunk = "한😀\r\n".repeat(60000);
    let n = 200u64;
    assert!(chunk.len() as u64 * n > 100 * 1024 * 1024);
    let mut r = req(&t.document_id, "", 1);
    r.expected_utf16_length = chunk.encode_utf16().count() as u64 * n;
    s.begin(&d, r.clone()).unwrap();
    let mut hash = Sha256::new();
    for seq in 0..n {
        s.chunk(&t.document_id, &r.request_id, seq, &chunk).unwrap();
        hash.update(chunk.as_bytes());
    }
    let a = s.commit(&t.document_id, &r.request_id).unwrap();
    assert_eq!(a.record.bytes, chunk.len() as u64 * n);
    let e = s.load().unwrap().1.entries.remove(0);
    assert_eq!(e.hash, <Sha256 as Digest>::finalize(hash).as_slice());
    assert!(
        fs::metadata(s.core.root.join("manifest.json"))
            .unwrap()
            .len()
            < 4096
    );
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
}
#[test]
fn fd_cycles_parent() {
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "recovery::tests::fd_cycles_child",
            "--ignored",
            "--nocapture",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}
#[test]
#[ignore = "부모가 별도 프로세스로 실행해 FD 병렬 잡음을 제거해"]
fn fd_cycles_child() {
    let count = || fs::read_dir("/dev/fd").unwrap().count();
    let initial = count();
    {
        let b = Sandbox::new();
        let (s, d, t) = b.setup();
        for v in 1..=160 {
            let a = store(&s, &d, &t.document_id, "fd snapshot", v);
            s.ack(&d, &t.document_id, &a.request_id, v).unwrap();
        }
        d.release(&t.document_id).unwrap();
        assert!(count() <= initial + 8);
    }
    assert!(count() <= initial + 2);
}
#[test]
fn discard_rejects_new_request_with_old_family_version() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "one", 4);
    s.ack(&d, &t.document_id, &a.request_id, 4).unwrap();
    s.discard(&a.record.recovery_id, 4, "test-session")
        .unwrap();
    assert_eq!(
        s.begin(&d, req(&t.document_id, "old", 3)).unwrap_err().kind,
        "stale"
    );
    let mut r = req(&t.document_id, "same version new tag", 4);
    r.edit_session_id = "new-tag-after-explicit-discard".into();
    s.begin(&d, r).unwrap();
}
#[test]
fn own_child_termination_before_commit_preserves_last_good() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "durable last good", 1);
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
    let marker = b.0.join("child-ready");
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "recovery::tests::crash_child",
            "--ignored",
            "--nocapture",
        ])
        .env("NW_RECOVERY_CRASH_ROOT", &b.0)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !marker.exists() && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let ready = marker.exists();
    child.kill().unwrap();
    let _ = child.wait();
    assert!(ready);
    let restarted = RecoveryState::new(s.core.root.clone());
    assert_eq!(restarted.list().unwrap(), vec![a.record.clone()]);
    let opened = restarted.open(&d, &a.record.recovery_id).unwrap();
    assert_eq!(body(&d, &opened.ticket), "durable last good");
    assert!(fs::read_dir(&s.core.root).unwrap().count() >= 4);
}
#[test]
#[ignore = "부모가 자기 합성 child만 종료해"]
fn crash_child() {
    let root = PathBuf::from(std::env::var_os("NW_RECOVERY_CRASH_ROOT").unwrap());
    let d = DesktopState::new(root.join("child-desktop")).unwrap();
    let q = d.enqueue_open(root.join("source.sql")).unwrap();
    let t = d.open_pending(&q.request_id).unwrap();
    let s = RecoveryState::new(root.join("recovery"));
    let r = req(&t.document_id, "incomplete child body", 2);
    s.begin(&d, r.clone()).unwrap();
    s.chunk(&t.document_id, &r.request_id, 0, "incomplete child body")
        .unwrap();
    s.lock().unwrap().sessions[&r.request_id]
        .file
        .as_ref()
        .unwrap()
        .sync_all()
        .unwrap();
    fs::write(root.join("child-ready"), b"ready").unwrap();
    loop {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}
#[test]
fn opened_old_generation_is_pinned_across_state_instances() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "old pinned", 1);
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
    let opened = s.open(&d, &a.record.recovery_id).unwrap();
    let s2 = RecoveryState::new(s.core.root.clone());
    let next = store(&s2, &d, &t.document_id, "next", 2);
    s2.ack(&d, &t.document_id, &next.request_id, 2).unwrap();
    let oldpath = s
        .core
        .root
        .join(format!("body-{}.md", a.record.recovery_id));
    assert!(oldpath.exists());
    assert_eq!(body(&d, &opened.ticket), "old pinned");
    d.release(&opened.ticket.document_id).unwrap();
    let newer = store(&s, &d, &t.document_id, "newer", 3);
    s.ack(&d, &t.document_id, &newer.request_id, 3).unwrap();
    let finalone = store(&s2, &d, &t.document_id, "last", 4);
    s2.ack(&d, &t.document_id, &finalone.request_id, 4).unwrap();
    assert!(!oldpath.exists());
}
#[test]
fn completed_receipt_stays_success_when_manifest_or_body_changes() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "saved", 1);
    let path = s
        .core
        .root
        .join(format!("body-{}.md", a.record.recovery_id));
    fs::write(&path, b"external mutation").unwrap();
    assert!(s.list().unwrap()[0].damaged);
    assert_eq!(
        s.commit(&t.document_id, &a.request_id).unwrap().record,
        a.record
    );
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"external mutation");
}
#[test]
fn malformed_parent_and_active_budget_are_explicit() {
    use std::os::unix::fs::symlink;
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    fs::create_dir(b.0.join("other")).unwrap();
    symlink(b.0.join("other"), &s.core.root).unwrap();
    assert!(s.begin(&d, req(&t.document_id, "x", 1)).is_err());
    fs::remove_file(&s.core.root).unwrap();
    for v in 1..=8 {
        s.begin(&d, req(&t.document_id, "x", v)).unwrap();
    }
    assert_eq!(
        s.begin(&d, req(&t.document_id, "x", 9)).unwrap_err().kind,
        "busy"
    );
    assert_eq!(s.lock().unwrap().sessions.len(), 8);
}
#[test]
fn cleanup_warning_retires_success_and_preserves_changed_old_body() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "one", 1);
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
    let path = s
        .core
        .root
        .join(format!("body-{}.md", a.record.recovery_id));
    fs::write(&path, b"externally changed old body").unwrap();
    let next = store(&s, &d, &t.document_id, "next", 2);
    assert_eq!(
        s.ack(&d, &t.document_id, &next.request_id, 2)
            .unwrap_err()
            .kind,
        "ack_cleanup"
    );
    assert!(s.lock().unwrap().sessions.is_empty());
    assert_eq!(fs::read(path).unwrap(), b"externally changed old body");
    assert_eq!(s.list().unwrap(), vec![next.record]);
}
#[test]
fn running_service_rejects_missing_or_replaced_root_without_empty_reset() {
    use std::os::unix::fs::PermissionsExt;
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let saved = store(&s, &d, &t.document_id, "last durable root", 1);
    s.ack(&d, &t.document_id, &saved.request_id, 1).unwrap();
    let raw = fs::read(s.core.root.join("manifest.json")).unwrap();
    let name = s.load().unwrap().1.entries[0].body.clone();
    let hash = s.load().unwrap().1.entries[0].hash;
    let moved = b.0.join("moved-recovery");
    fs::rename(&s.core.root, &moved).unwrap();
    assert_eq!(s.list().unwrap_err().kind, "scope");
    assert!(!s.core.root.exists());
    assert_eq!(
        s.begin(&d, req(&t.document_id, "new", 2)).unwrap_err().kind,
        "scope"
    );
    assert!(!s.core.root.exists());
    fs::create_dir(&s.core.root).unwrap();
    fs::set_permissions(&s.core.root, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(s.list().unwrap_err().kind, "scope");
    assert_eq!(
        s.begin(&d, req(&t.document_id, "new", 2)).unwrap_err().kind,
        "scope"
    );
    assert_eq!(fs::read_dir(&s.core.root).unwrap().count(), 0);
    assert_eq!(fs::read(moved.join("manifest.json")).unwrap(), raw);
    assert_eq!(
        <[u8; 32]>::from(Sha256::digest(fs::read(moved.join(name)).unwrap())),
        hash
    );
    assert_eq!(fs::read(b.0.join("source.sql")).unwrap(), b"source\r\n");
}
#[test]
fn family_id_is_stable_but_body_generation_and_opened_bytes_are_independent() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let a = store(&s, &d, &t.document_id, "N snapshot", 1);
    s.ack(&d, &t.document_id, &a.request_id, 1).unwrap();
    let old = s.open(&d, &a.record.recovery_id).unwrap();
    let old_body = s.load().unwrap().1.entries[0].body.clone();
    let next = store(&s, &d, &t.document_id, "N+1 snapshot", 2);
    assert_eq!(next.record.recovery_id, a.record.recovery_id);
    assert_ne!(s.load().unwrap().1.entries[0].body, old_body);
    s.ack(&d, &t.document_id, &next.request_id, 2).unwrap();
    assert_eq!(s.list().unwrap(), vec![next.record.clone()]);
    let latest = s.open(&d, &next.record.recovery_id).unwrap();
    assert_eq!(latest.record.buffer_version, 2);
    assert_eq!(body(&d, &old.ticket), "N snapshot");
    assert_eq!(body(&d, &latest.ticket), "N+1 snapshot");
    assert!(s
        .discard(&next.record.recovery_id, 1, "test-session")
        .is_err());
}
#[test]
fn running_service_rejects_manifest_disappearance_without_recreation() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let saved = store(&s, &d, &t.document_id, "last good metadata", 1);
    s.ack(&d, &t.document_id, &saved.request_id, 1).unwrap();
    let entry = s.load().unwrap().1.entries.remove(0);
    let old = fs::read(s.core.root.join("manifest.json")).unwrap();
    fs::rename(
        s.core.root.join("manifest.json"),
        s.core.root.join("preserved-manifest"),
    )
    .unwrap();
    assert_eq!(s.list().unwrap_err().kind, "scope");
    assert_eq!(
        s.begin(&d, req(&t.document_id, "new", 2)).unwrap_err().kind,
        "scope"
    );
    assert!(!s.core.root.join("manifest.json").exists());
    assert_eq!(
        fs::read(s.core.root.join("preserved-manifest")).unwrap(),
        old
    );
    assert_eq!(
        <[u8; 32]>::from(Sha256::digest(
            fs::read(s.core.root.join(entry.body)).unwrap()
        )),
        entry.hash
    );
    assert_eq!(fs::read(b.0.join("source.sql")).unwrap(), b"source\r\n");
}
#[test]
fn untitled_three_formats_restart_and_legacy_optional_fields() {
    let b = Sandbox::new();
    let d = DesktopState::new(b.0.join("desktop")).unwrap();
    let s = RecoveryState::new(b.0.join("recovery"));
    for kind in ["md", "sql", "txt"] {
        let (_, t) = d.new_document(kind).unwrap();
        let text = "\u{feff}새 문서\r\n끝";
        let saved = store(&s, &d, &t.document_id, text, 1);
        assert_eq!(saved.record.source_kind.as_deref(), Some("untitled"));
        assert_eq!(saved.record.document_kind.as_deref(), Some(kind));
        assert_eq!(saved.record.source_name, format!("제목 없는 문서.{kind}"));
        d.release(&t.document_id).unwrap();
        fs::remove_file(&t.path).unwrap();
    }
    drop(s);
    drop(d);
    let restarted = RecoveryState::new(b.0.join("recovery"));
    let d = DesktopState::new(b.0.join("desktop-restart")).unwrap();
    let records = restarted.list().unwrap();
    assert_eq!(records.len(), 3);
    for record in records {
        let open = restarted.open(&d, &record.recovery_id).unwrap();
        // BOM은 ticket 표시 + 실제 읽기 계약에 따라 본문 앞에서 분리돼.
        assert!(open.ticket.bom);
        assert_eq!(body(&d, &open.ticket), "새 문서\r\n끝");
        let mut legacy = serde_json::to_value(&record).unwrap();
        legacy.as_object_mut().unwrap().remove("sourceKind");
        legacy.as_object_mut().unwrap().remove("documentKind");
        let old: RecoveryRecord = serde_json::from_value(legacy).unwrap();
        assert!(old.source_kind.is_none() && old.document_kind.is_none());
    }
}

#[test]
fn immediate_untitled_commit_failure_never_reports_stored_and_preserves_durable_n() {
    let b = Sandbox::new();
    let d = DesktopState::new(b.0.join("desktop")).unwrap();
    let s = RecoveryState::new(b.0.join("recovery"));
    let (_, t) = d.new_document("sql").unwrap();
    let frozen = "\u{feff}select 'n';\r\n끝";
    let r = req(&t.document_id, frozen, 4);
    s.begin(&d, r.clone()).unwrap();
    s.chunk(&t.document_id, &r.request_id, 0, frozen).unwrap();
    *s.core.fault.lock().unwrap() = Some("metadata");
    assert_eq!(s.commit(&t.document_id, &r.request_id).unwrap_err().kind, "io");
    assert!(s.list().unwrap().is_empty());
    assert!(s.ack(&d, &t.document_id, &r.request_id, 4).is_err());
    assert!(s.commit(&t.document_id, &r.request_id).is_err());
    let _ = s.cancel(&t.document_id, &r.request_id);
    let n = store(&s, &d, &t.document_id, frozen, 4);
    let next = req(&t.document_id, "select 'n+1';", 5);
    s.begin(&d, next.clone()).unwrap();
    s.chunk(&t.document_id, &next.request_id, 0, "select 'n+1';").unwrap();
    // n+1은 진행 중이고 n의 manifest는 그대로야. n 응답이 n+1 저장 성공으로 바뀌지 않아.
    assert_eq!(s.commit(&t.document_id, &n.request_id).unwrap().stored_buffer_version, 4);
    assert_eq!(fs::read(&t.path).unwrap(), b"");
    drop(s);
    drop(d);
    let s = RecoveryState::new(b.0.join("recovery"));
    let d = DesktopState::new(b.0.join("restart")).unwrap();
    assert_eq!(s.list().unwrap(), vec![n.record.clone()]);
    let open = s.open(&d, &n.record.recovery_id).unwrap();
    assert!(open.ticket.bom);
    assert_eq!(body(&d, &open.ticket), frozen.trim_start_matches('\u{feff}'));
    assert_eq!(open.record.document_kind.as_deref(), Some("sql"));
}

#[test]
fn legacy_manifest_without_kind_fields_is_listed_opened_and_continued() {
    let b = Sandbox::new();
    let (s, d, t) = b.setup();
    let saved = store(&s, &d, &t.document_id, "legacy\r\n", 1);
    s.ack(&d, &t.document_id, &saved.request_id, 1).unwrap();
    let (token, manifest) = s.load().unwrap();
    let mut legacy = serde_json::to_value(manifest).unwrap();
    for entry in legacy["entries"].as_array_mut().unwrap() {
        entry["record"].as_object_mut().unwrap().remove("sourceKind");
        entry["record"].as_object_mut().unwrap().remove("documentKind");
    }
    s.core.store.compare_update(&token, &serde_json::to_vec(&legacy).unwrap()).unwrap();
    drop(s);
    drop(d);
    let s = RecoveryState::new(b.0.join("recovery"));
    let d = DesktopState::new(b.0.join("restart")).unwrap();
    let records = s.list().unwrap();
    assert_eq!(records.len(), 1);
    assert!(records[0].source_kind.is_none() && records[0].document_kind.is_none());
    let open = s.open(&d, &records[0].recovery_id).unwrap();
    assert_eq!(body(&d, &open.ticket), "legacy\r\n");
    let continued = store(&s, &d, &open.ticket.document_id, "continued\r\n", 2);
    assert_eq!(continued.record.source_path, saved.record.source_path);
    assert_eq!(continued.record.document_kind.as_deref(), Some("sql"));
    assert_eq!(fs::read(b.0.join("source.sql")).unwrap(), b"source\r\n");
}

#[test]
fn legacy_markdown_and_other_extensions_normalize_after_restart() {
    for (extension, kind) in [("markdown", "md"), ("MARKDOWN", "md"), ("SQL", "sql"), ("unknown", "txt")] {
        let b = Sandbox::new();
        let (s, d, t) = b.setup();
        let frozen = "\u{feff}# legacy\r\n끝";
        let saved = store(&s, &d, &t.document_id, frozen, 1);
        s.ack(&d, &t.document_id, &saved.request_id, 1).unwrap();
        let (token, manifest) = s.load().unwrap();
        let mut legacy = serde_json::to_value(manifest).unwrap();
        let origin = b.0.join(format!("source.{extension}"));
        fs::rename(b.0.join("source.sql"), &origin).unwrap();
        let record = legacy["entries"][0]["record"].as_object_mut().unwrap();
        record.remove("sourceKind");
        record.remove("documentKind");
        record.insert("sourcePath".into(), serde_json::json!(origin));
        record.insert("sourceName".into(), serde_json::json!(format!("source.{extension}")));
        legacy["watermarks"][0]["source_path"] = serde_json::json!(origin);
        s.core.store.compare_update(&token, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        drop(s);
        drop(d);

        let s = RecoveryState::new(b.0.join("recovery"));
        let d = DesktopState::new(b.0.join("restart")).unwrap();
        let records = s.list().unwrap();
        assert!(records[0].source_kind.is_none() && records[0].document_kind.is_none());
        let open = s.open(&d, &records[0].recovery_id).unwrap();
        assert!(open.ticket.bom);
        assert_eq!(body(&d, &open.ticket), frozen.trim_start_matches('\u{feff}'));
        // 실제 host의 recovery_open 분류를 적용해. 원본 확장자는 FS 권한이 아니야.
        d.set_source_kind(&open.ticket.document_id, "recovery").unwrap();
        let continued = store(&s, &d, &open.ticket.document_id, frozen, 2);
        assert_eq!(continued.record.document_kind.as_deref(), Some(kind));
        assert_eq!(continued.record.source_kind.as_deref(), Some("recovery"));
        assert_eq!(continued.record.source_path, origin.to_str().unwrap());
        drop(s);
        drop(d);

        let s = RecoveryState::new(b.0.join("recovery"));
        let d = DesktopState::new(b.0.join("restart-again")).unwrap();
        assert_eq!(s.list().unwrap(), vec![continued.record.clone()]);
        let open = s.open(&d, &continued.record.recovery_id).unwrap();
        assert!(open.ticket.bom);
        assert_eq!(body(&d, &open.ticket), frozen.trim_start_matches('\u{feff}'));
        assert_eq!(fs::read(origin).unwrap(), b"source\r\n");
    }
}

#[test]
fn recovery_reopen_preserves_explicit_origin_kind() {
    for kind in ["untitled", "appNote", "external"] {
        let b = Sandbox::new();
        let (s, d, external) = b.setup();
        let t = if kind == "untitled" { d.new_document("sql").unwrap().1 } else { external };
        d.set_source_kind(&t.document_id, kind).unwrap();
        let saved = store(&s, &d, &t.document_id, "select 'frozen';\r\n", 4);
        assert_eq!(saved.record.source_kind.as_deref(), Some(kind));
        drop(s);
        drop(d);
        let s = RecoveryState::new(b.0.join("recovery"));
        let d = DesktopState::new(b.0.join("restart")).unwrap();
        let open = s.open(&d, &saved.record.recovery_id).unwrap();
        body(&d, &open.ticket);
        d.set_source_kind(&open.ticket.document_id, "recovery").unwrap();
        let next = store(&s, &d, &open.ticket.document_id, "select 'next';\r\n", 5);
        assert_eq!(next.record.source_kind.as_deref(), Some(kind));
        assert_eq!(next.record.document_kind.as_deref(), Some("sql"));
        assert_eq!(next.record.source_path, saved.record.source_path);
        assert_eq!(fs::read(b.0.join("source.sql")).unwrap(), b"source\r\n");
    }
}
