use super::*;
use std::{
    fs,
    os::unix::fs::{symlink, PermissionsExt},
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(1);
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let p = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!(
                "nw-state-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&p).unwrap();
        Self(p)
    }
    fn store(&self) -> StateStore {
        StateStore::new(self.0.join("config/recent.json"), 256)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
#[test]
fn metadata_roundtrip_and_stale_cas_preserve_winner() {
    let t = Temp::new();
    let store = t.store();
    let empty = store.load().unwrap();
    assert!(empty.bytes.is_none());
    let other = t.store().load().unwrap();
    let a = store
        .compare_update(&empty, "한글 metadata".as_bytes())
        .unwrap();
    assert_eq!(a.bytes.as_deref(), Some("한글 metadata".as_bytes()));
    assert!(t.store().compare_update(&other, b"stale").is_err());
    assert_eq!(t.store().load().unwrap().bytes, a.bytes);
    let b = store.compare_update(&a, b"second").unwrap();
    assert_eq!(b.bytes.as_deref(), Some(&b"second"[..]));
    assert_eq!(
        fs::metadata(t.0.join("config/recent.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
}
#[test]
fn metadata_budget_failure_preserves_previous_bytes() {
    let t = Temp::new();
    let store = t.store();
    let a = store
        .compare_update(&store.load().unwrap(), b"previous")
        .unwrap();
    assert!(store.compare_update(&a, &vec![b'x'; 257]).is_err());
    assert_eq!(store.load().unwrap().bytes, a.bytes);
    fs::write(t.0.join("config/recent.json"), vec![b'x'; 257]).unwrap();
    assert!(store.load().is_err());
}
#[test]
fn metadata_symlink_hardlink_and_unsafe_parent_are_rejected() {
    let t = Temp::new();
    let target = t.0.join("target");
    fs::write(&target, b"keep").unwrap();
    fs::create_dir(t.0.join("config")).unwrap();
    symlink(&target, t.0.join("config/recent.json")).unwrap();
    assert!(t.store().load().is_err());
    fs::remove_file(t.0.join("config/recent.json")).unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
    fs::hard_link(&target, t.0.join("config/recent.json")).unwrap();
    assert!(t.store().load().is_err());
    assert_eq!(fs::read(target).unwrap(), b"keep");
    let unsafe_dir = t.0.join("unsafe");
    fs::create_dir(&unsafe_dir).unwrap();
    fs::set_permissions(&unsafe_dir, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(StateStore::new(unsafe_dir.join("state.json"), 256)
        .load()
        .is_err());
}
#[test]
fn metadata_parent_replacement_and_external_change_reject_old_snapshot() {
    let t = Temp::new();
    let store = t.store();
    let a = store
        .compare_update(&store.load().unwrap(), b"original")
        .unwrap();
    fs::write(t.0.join("config/recent.json"), b"external").unwrap();
    assert!(store.compare_update(&a, b"bad").is_err());
    assert_eq!(
        store.load().unwrap().bytes.as_deref(),
        Some(&b"external"[..])
    );
    let current = store.load().unwrap();
    fs::rename(t.0.join("config"), t.0.join("old")).unwrap();
    fs::create_dir(t.0.join("config")).unwrap();
    assert!(store.compare_update(&current, b"wrong dir").is_err());
    assert_eq!(fs::read(t.0.join("old/recent.json")).unwrap(), b"external");
}
#[test]
fn metadata_symlink_ancestor_is_not_created_through() {
    let t = Temp::new();
    fs::create_dir(t.0.join("other")).unwrap();
    symlink(t.0.join("other"), t.0.join("alias")).unwrap();
    assert!(StateStore::new(t.0.join("alias/new/state.json"), 256)
        .load()
        .is_err());
    assert!(!t.0.join("other/new").exists());
}

#[test]
fn metadata_failed_stage_budget_preserves_current_record() {
    let t = Temp::new();
    let store = t.store();
    let old = store
        .compare_update(&store.load().unwrap(), b"previous")
        .unwrap();
    for n in 0..16 {
        fs::write(
            t.0.join(format!("config/.recent.json.failed-{n}.stage")),
            b"partial",
        )
        .unwrap();
    }
    assert!(store.compare_update(&old, b"must not replace").is_err());
    assert_eq!(store.load().unwrap().bytes, old.bytes);
}

#[test]
fn oversized_reset_competing_target_is_not_overwritten_and_original_is_preserved() {
    let t = Temp::new();
    let store = t.store();
    store
        .compare_update(&store.load().unwrap(), b"seed")
        .unwrap();
    let path = t.0.join("config/recent.json");
    fs::write(&path, vec![b'o'; 257]).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let before = fs::read(&path).unwrap();
    let before_meta = fs::metadata(&path).unwrap();
    *store.reset_competing_target.lock().unwrap() = Some(b"external current".to_vec());
    let failure = store
        .reset_oversized_preserving(b"empty metadata")
        .unwrap_err();
    assert_eq!(failure.kind, "state_store_reset_preserved");
    assert_eq!(fs::read(&path).unwrap(), b"external current");
    let backups: Vec<_> = fs::read_dir(t.0.join("config"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "preserved"))
        .collect();
    assert_eq!(backups.len(), 1);
    let kept = fs::read(&backups[0]).unwrap();
    assert_eq!(kept, before);
    assert_eq!(Sha256::digest(&kept), Sha256::digest(&before));
    let m = fs::metadata(&backups[0]).unwrap();
    assert_eq!(
        (m.dev(), m.ino(), m.len()),
        (before_meta.dev(), before_meta.ino(), before_meta.len())
    );
    assert!(failure.message.contains(backups[0].to_str().unwrap()));
}
#[test]
fn oversized_reset_rejects_symlink_hardlink_and_permission_failures() {
    for mode in [
        "symlink",
        "hardlink",
        "file-permission",
        "parent-permission",
    ] {
        let t = Temp::new();
        let store = t.store();
        store.load().unwrap();
        let path = t.0.join("config/recent.json");
        fs::write(&path, vec![b'o'; 257]).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let before = fs::read(&path).unwrap();
        match mode {
            "symlink" => {
                fs::rename(&path, t.0.join("keep")).unwrap();
                symlink(t.0.join("keep"), &path).unwrap();
            }
            "hardlink" => fs::hard_link(&path, t.0.join("alias")).unwrap(),
            "file-permission" => {
                fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap()
            }
            "parent-permission" => {
                fs::set_permissions(t.0.join("config"), fs::Permissions::from_mode(0o500)).unwrap()
            }
            _ => unreachable!(),
        }
        assert!(store.reset_oversized_preserving(b"empty").is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::set_permissions(t.0.join("config"), fs::Permissions::from_mode(0o700)).unwrap();
        assert!(fs::read_dir(t.0.join("config")).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".preserved")));
    }
}
#[test]
fn oversized_reset_reserves_stage_and_backup_within_artifact_budget() {
    for retained in [15, 16] {
        let t = Temp::new();
        let store = t.store();
        store.load().unwrap();
        let path = t.0.join("config/recent.json");
        fs::write(&path, vec![b'o'; 257]).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        for n in 0..retained {
            fs::write(
                t.0.join(format!("config/.recent.json.old-{n}.preserved")),
                b"preserve",
            )
            .unwrap();
        }
        let before = fs::read(&path).unwrap();
        assert!(store.reset_oversized_preserving(b"empty").is_err());
        assert_eq!(fs::read(path).unwrap(), before);
        assert_eq!(
            fs::read_dir(t.0.join("config"))
                .unwrap()
                .filter(|e| e
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".preserved"))
                .count(),
            retained
        );
    }
}
#[test]
#[ignore]
fn oversized_reset_fifo_child() {
    let base =
        PathBuf::from(std::env::var_os("NOTEWEAVE_R1_FIFO_BASE").expect("합성 부모에서만 호출해"));
    let mode = std::env::var("NOTEWEAVE_R1_FIFO_MODE").unwrap();
    let store = StateStore::new(base.join("config/recent.json"), 256);
    store.prepare_directory().unwrap();
    fn fifo(p: &std::path::Path) {
        let p = CString::new(p.to_str().unwrap()).unwrap();
        #[cfg(target_os = "macos")]
        unsafe extern "C" {
            fn mkfifo(path: *const std::ffi::c_char, mode: u16) -> i32;
        }
        #[cfg(target_os = "linux")]
        unsafe extern "C" {
            fn mkfifo(path: *const std::ffi::c_char, mode: u32) -> i32;
        }
        assert_eq!(unsafe { mkfifo(p.as_ptr(), 0o600) }, 0);
    }
    if mode == "source" {
        fifo(&base.join("config/recent.json"));
        assert!(store.reset_oversized_preserving(b"empty").is_err());
    } else if mode == "lock" {
        fs::write(base.join("config/recent.json"), vec![b'o'; 257]).unwrap();
        fs::set_permissions(
            base.join("config/recent.json"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        fifo(&base.join("config/recent.json.lock"));
        assert!(store.reset_oversized_preserving(b"empty").is_err());
        assert_eq!(
            fs::read(base.join("config/recent.json")).unwrap(),
            vec![b'o'; 257]
        );
    } else if mode == "parent" {
        let p = base.join("fifo-parent");
        fifo(&p);
        assert!(OpenOptions::new()
            .read(true)
            .custom_flags(reset_flags(false, true).unwrap())
            .open(&p)
            .is_err());
        assert!(StateStore::new(p.join("recent.json"), 256)
            .reset_oversized_preserving(b"empty")
            .is_err());
    } else {
        panic!("알 수 없는 FIFO 모드");
    }
}
#[test]
fn oversized_reset_fifo_entries_are_rejected_without_hanging() {
    for mode in ["source", "lock", "parent"] {
        let t = Temp::new();
        let test = format!(
            "{}::oversized_reset_fifo_child",
            module_path!().split_once("::").unwrap().1
        );
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &test, "--ignored", "--nocapture"])
            .env("NOTEWEAVE_R1_FIFO_BASE", &t.0)
            .env("NOTEWEAVE_R1_FIFO_MODE", mode)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() >= deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                panic!("FIFO 합성 child timeout: {mode}");
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "FIFO {mode}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
