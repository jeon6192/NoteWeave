use super::*;
use crate::files::SaveRequest;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::sync::Barrier;
struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "nw-drafts-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&p).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn drafts(&self) -> DraftState {
        DraftState::new(self.0.join("notes-v1"))
    }
    fn desktop(&self) -> DesktopState {
        DesktopState::new(self.0.join("cache")).unwrap()
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::set_permissions(&self.0, fs::Permissions::from_mode(0o700)).unwrap();
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn body(d: &DesktopState, t: &DesktopReadTicket) -> (String, String) {
    let mut text = String::new();
    loop {
        let c = d.read(&t.document_id, &t.read_id).unwrap();
        text.push_str(&c.text);
        if c.done {
            return (text, c.metadata.unwrap().revision);
        }
    }
}
#[test]
fn draft_create_body_save_restart_and_archive_keep_same_file() {
    let b = Sandbox::new();
    let s = b.drafts();
    assert!(!b.0.join("notes-v1").exists());
    assert!(s.list().unwrap().is_empty());
    assert!(!b.0.join("notes-v1").exists());
    let d = b.desktop();
    let first = s.create(&d).unwrap();
    assert_eq!(first.draft.category, DraftCategory::Scratch);
    let (text, rev) = body(&d, &first.ticket);
    assert_eq!(text, "");
    let snapshot = "# 합성 메모\r\n마지막 성공 본문";
    let request = SaveRequest {
        request_id: "draft-save".into(),
        document_id: first.ticket.document_id.clone(),
        edit_session_id: "draft-editor".into(),
        buffer_version: 2,
        expected_revision: rev,
        expected_utf16_length: snapshot.encode_utf16().count() as u64,
    };
    d.begin_save(request).unwrap();
    d.chunk(&first.ticket.document_id, "draft-save", 0, snapshot)
        .unwrap();
    let saved = d.commit(&first.ticket.document_id, "draft-save").unwrap();
    assert_eq!(saved.saved_buffer_version, 2);
    let id = first.draft.draft_id.clone();
    let path = first.draft.path.clone();
    let archived = s
        .update(
            &id,
            &first.draft.revision,
            "합성 제목".into(),
            DraftCategory::Archive,
        )
        .unwrap();
    assert_eq!(archived.path, path);
    assert_eq!(fs::read(&path).unwrap(), snapshot.as_bytes());
    assert_ne!(archived.revision, first.draft.revision);
    assert!(s
        .update(
            &id,
            &first.draft.revision,
            "stale".into(),
            DraftCategory::Scratch
        )
        .is_err());
    drop(s);
    drop(d);
    let restarted = b.drafts();
    let list = restarted.list().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].category, DraftCategory::Archive);
    let d = b.desktop();
    let reopened = restarted.open(&d, &id).unwrap();
    assert_eq!(reopened.draft.path, path);
    assert_eq!(body(&d, &reopened.ticket).0, snapshot);
    assert!(restarted.open(&d, "../outside").is_err());
}
#[test]
fn draft_two_instances_only_one_expected_revision_wins() {
    let b = Sandbox::new();
    let s = b.drafts();
    let initial = s.create(&b.desktop()).unwrap().draft;
    let barrier = Arc::new(Barrier::new(3));
    let mut threads = vec![];
    for title in ["A", "B"] {
        let state = b.drafts();
        let gate = barrier.clone();
        let r = initial.clone();
        threads.push(std::thread::spawn(move || {
            gate.wait();
            state.update(
                &r.draft_id,
                &r.revision,
                title.into(),
                DraftCategory::Archive,
            )
        }));
    }
    barrier.wait();
    let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| r.as_ref().is_err_and(|e| e.kind == "stale"))
            .count(),
        1
    );
    assert_eq!(s.list().unwrap().len(), 1);
}
#[test]
fn draft_invalid_json_readonly_partial_update_preserve_previous() {
    let b = Sandbox::new();
    let s = b.drafts();
    let d = b.desktop();
    let r = s.create(&d).unwrap().draft;
    let path = b.0.join("notes-v1").join(format!("{}.json", r.draft_id));
    let old = fs::read(&path).unwrap();
    *s.core.fault.lock().unwrap() = Some("update-metadata");
    assert!(s
        .update(
            &r.draft_id,
            &r.revision,
            "new".into(),
            DraftCategory::Archive
        )
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), old);
    *s.core.fault.lock().unwrap() = None;
    assert_eq!(s.list().unwrap()[0].revision, r.revision);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
    assert!(s
        .update(
            &r.draft_id,
            &r.revision,
            "new".into(),
            DraftCategory::Archive
        )
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), old);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&path, b"{broken").unwrap();
    assert!(s.list().is_err());
    assert!(s.open(&d, &r.draft_id).is_err());
    assert!(s
        .update(
            &r.draft_id,
            &r.revision,
            "new".into(),
            DraftCategory::Scratch
        )
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), b"{broken");
}
#[test]
fn draft_partial_create_orphan_is_visible_error_and_never_overwritten() {
    let b = Sandbox::new();
    let s = b.drafts();
    let d = b.desktop();
    *s.core.fault.lock().unwrap() = Some("create-metadata");
    assert!(s.create(&d).is_err());
    let root = b.0.join("notes-v1");
    let files: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "json" || e == "md"))
        .collect();
    assert_eq!(files.len(), 2);
    let snapshots: Vec<_> = files.iter().map(|p| fs::read(p).unwrap()).collect();
    assert!(b.drafts().list().is_err());
    *s.core.fault.lock().unwrap() = None;
    assert!(s.create(&d).is_err());
    for (p, raw) in files.iter().zip(snapshots) {
        assert_eq!(fs::read(p).unwrap(), raw);
    }
    let metadata = files
        .iter()
        .find(|p| p.extension().unwrap() == "json")
        .unwrap();
    fs::remove_file(metadata).unwrap();
    assert!(b.drafts().list().is_err());
    assert!(files
        .iter()
        .find(|p| p.extension().unwrap() == "md")
        .unwrap()
        .exists());
}
#[test]
fn draft_symlinks_hardlinks_lock_and_directory_replacement_rejected() {
    for target in ["body", "metadata", "lock"] {
        for hard in [false, true] {
            let b = Sandbox::new();
            let s = b.drafts();
            let d = b.desktop();
            let r = s.create(&d).unwrap().draft;
            let root = b.0.join("notes-v1");
            let victim = match target {
                "body" => PathBuf::from(&r.path),
                "metadata" => root.join(format!("{}.json", r.draft_id)),
                _ => root.join(".drafts.lock"),
            };
            let original = fs::read(&victim).unwrap();
            let outside = b.0.join("outside");
            fs::write(&outside, &original).unwrap();
            if hard {
                fs::hard_link(&victim, b.0.join("alias")).unwrap();
            } else {
                fs::remove_file(&victim).unwrap();
                symlink(&outside, &victim).unwrap();
            }
            assert!(s.list().is_err(), "{target} hard={hard}");
            assert!(s.open(&d, &r.draft_id).is_err());
            assert!(s
                .update(
                    &r.draft_id,
                    &r.revision,
                    "bad".into(),
                    DraftCategory::Archive
                )
                .is_err());
            assert_eq!(fs::read(outside).unwrap(), original);
        }
    }
    let b = Sandbox::new();
    let s = b.drafts();
    s.create(&b.desktop()).unwrap();
    let root = b.0.join("notes-v1");
    fs::rename(&root, b.0.join("preserved")).unwrap();
    fs::create_dir(&root).unwrap();
    assert!(s.list().is_err());
    fs::remove_dir(&root).unwrap();
    symlink(b.0.join("preserved"), &root).unwrap();
    assert!(b.drafts().list().is_err());
}
#[test]
fn draft_limits_and_constructor_permission_failure_are_explicit() {
    let b = Sandbox::new();
    let s = b.drafts();
    let r = s.create(&b.desktop()).unwrap().draft;
    assert!(s
        .update(
            &r.draft_id,
            &r.revision,
            "x".repeat(257),
            DraftCategory::Scratch
        )
        .is_err());
    let path = b.0.join("notes-v1").join(format!("{}.json", r.draft_id));
    fs::write(&path, vec![b' '; MAX_METADATA as usize + 1]).unwrap();
    assert!(s.list().is_err());
    let missing = DraftState::new(b.0.join("absent/notes-v1"));
    assert!(missing.list().unwrap().is_empty());
    assert!(!b.0.join("absent").exists());
    fs::set_permissions(&b.0, fs::Permissions::from_mode(0o500)).unwrap();
    assert!(missing.create(&b.desktop()).is_err());
    fs::set_permissions(&b.0, fs::Permissions::from_mode(0o700)).unwrap();
}
#[test]
#[ignore]
fn draft_lock_child() {
    let Some(root) = std::env::var_os("NW_DRAFT_LOCK_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    fs::write(root.join("attempted"), b"attempted").unwrap();
    assert_eq!(
        DraftState::new(root.join("notes-v1")).list().unwrap().len(),
        1
    );
    fs::write(root.join("completed"), b"completed").unwrap();
}
#[test]
fn draft_actual_cross_process_file_lock_serializes_reader() {
    let b = Sandbox::new();
    b.drafts().create(&b.desktop()).unwrap();
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .open(b.0.join("notes-v1/.drafts.lock"))
        .unwrap();
    lock.lock().unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "drafts::tests::draft_lock_child", "--ignored"])
        .env("NW_DRAFT_LOCK_ROOT", &b.0)
        .spawn()
        .unwrap();
    let start = std::time::Instant::now();
    while !b.0.join("attempted").exists() {
        assert!(start.elapsed().as_secs() < 10);
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    std::thread::sleep(std::time::Duration::from_millis(100));
    assert!(!b.0.join("completed").exists());
    lock.unlock().unwrap();
    assert!(child.wait().unwrap().success());
    assert!(b.0.join("completed").exists());
}

#[test]
fn draft_before_after_replace_failures_keep_previous_metadata_bytes() {
    for stage in ["before-rename", "after-rename"] {
        let b = Sandbox::new();
        let s = b.drafts();
        let r = s.create(&b.desktop()).unwrap().draft;
        let path = b.0.join("notes-v1").join(format!("{}.json", r.draft_id));
        let old = fs::read(&path).unwrap();
        *s.core.fault.lock().unwrap() = Some(stage);
        let error = s
            .update(
                &r.draft_id,
                &r.revision,
                "보관".into(),
                DraftCategory::Archive,
            )
            .unwrap_err();
        assert_eq!(error.kind, "io");
        let backups: Vec<_> = fs::read_dir(b.0.join("notes-v1"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with(".previous-")
            })
            .collect();
        assert!(backups.iter().any(|p| fs::read(p).unwrap() == old));
        if stage == "before-rename" {
            assert_eq!(fs::read(&path).unwrap(), old);
        } else {
            assert!(error.message.contains("이미 교체"));
            assert_ne!(fs::read(&path).unwrap(), old);
        }
        assert_eq!(fs::read(&r.path).unwrap(), b"");
    }
}
#[test]
fn draft_parent_symlink_does_not_create_outside_app_folder() {
    let b = Sandbox::new();
    let outside = b.0.join("outside");
    fs::create_dir(&outside).unwrap();
    symlink(&outside, b.0.join("alias")).unwrap();
    let s = DraftState::new(b.0.join("alias/notes-v1"));
    assert!(s.create(&b.desktop()).is_err());
    assert!(!outside.join("notes-v1").exists());
}
