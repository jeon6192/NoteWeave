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
                "nw-recent-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&p).unwrap();
        fs::create_dir(p.join("source")).unwrap();
        Self(p)
    }
    fn state(&self) -> RecentsState {
        RecentsState::new(self.0.join("config/recent.json"))
    }
    fn desktop(&self) -> DesktopState {
        DesktopState::new(self.0.join("cache")).unwrap()
    }
    fn file(&self, name: &str) -> PathBuf {
        let p = self.0.join("source").join(name);
        fs::write(&p, "원본 전체 본문은 최근 JSON에 넣지 않아\r\n").unwrap();
        p
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn position() -> DocumentPosition {
    DocumentPosition {
        anchor: 3,
        head: 5,
        scroll_top: 123.0,
        scroll_left: 7.0,
        reader_top: 50.0,
        reader_on: true,
    }
}
fn open(d: &DesktopState, p: PathBuf) -> DesktopReadTicket {
    let q = d.enqueue_open(p).unwrap();
    d.open_pending(&q.request_id).unwrap()
}
#[test]
fn recent_restart_position_and_host_only_source_preserve_original() {
    let t = Temp::new();
    let s = t.state();
    assert!(s.list().unwrap().is_empty());
    let d = t.desktop();
    let p = t.file("same.md");
    let before = fs::read(&p).unwrap();
    let ticket = open(&d, p.clone());
    assert!(s
        .record(&d, "unknown", "revision".into(), position())
        .is_err());
    let r = s
        .record(&d, &ticket.document_id, "revision".into(), position())
        .unwrap();
    assert_eq!(s.list().unwrap(), vec![r.clone()]);
    assert_eq!(t.state().list().unwrap(), vec![r.clone()]);
    let opened = t.state().open(&d, &r.recent_id).unwrap();
    assert_eq!(opened.recent.position, position());
    assert_ne!(opened.ticket.document_id, ticket.document_id);
    assert_eq!(opened.ticket.path, p.to_str().unwrap());
    let raw = fs::read_to_string(t.0.join("config/recent.json")).unwrap();
    assert!(!raw.contains("원본 전체 본문"));
    assert_eq!(fs::read(&p).unwrap(), before);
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
fn recent_missing_or_symlink_file_is_not_reopened_but_replaced_file_is() {
    let t = Temp::new();
    let s = t.state();
    let d = t.desktop();
    let p = t.file("old.txt");
    let ticket = open(&d, p.clone());
    let r = s
        .record(&d, &ticket.document_id, "rev".into(), position())
        .unwrap();
    fs::rename(&p, t.0.join("old.txt")).unwrap();
    assert!(s.open(&d, &r.recent_id).is_err());
    fs::write(&p, b"other").unwrap();
    let replaced = s.open(&d, &r.recent_id).unwrap();
    assert_eq!(replaced.ticket.path, p.to_str().unwrap());
    fs::remove_file(&p).unwrap();
    symlink(t.0.join("old.txt"), &p).unwrap();
    assert!(s.open(&d, &r.recent_id).is_err());
    assert_eq!(s.list().unwrap().len(), 1);
    s.forget(&r.recent_id).unwrap();
    assert!(s.list().unwrap().is_empty());
    assert!(t.0.join("old.txt").exists());
}
#[test]
fn recent_deduplicates_bounds_metadata_and_clear_only_forgets() {
    let t = Temp::new();
    let s = t.state();
    let d = t.desktop();
    let p = t.file("first.md");
    let ticket = open(&d, p.clone());
    let first = s
        .record(&d, &ticket.document_id, "rev".into(), position())
        .unwrap();
    let mut pos = position();
    pos.head = 0;
    s.record(&d, &ticket.document_id, "rev2".into(), pos.clone())
        .unwrap();
    assert_eq!(s.list().unwrap().len(), 1);
    assert_eq!(s.list().unwrap()[0].position, pos);
    pos.scroll_top = f64::NAN;
    assert!(s
        .record(&d, &ticket.document_id, "rev".into(), pos)
        .is_err());
    assert_eq!(s.list().unwrap()[0].recent_id, first.recent_id);
    for n in 0..66 {
        let q = open(&d, t.file(&format!("doc-{n}.txt")));
        s.record(&d, &q.document_id, "revision".into(), position())
            .unwrap();
        d.cancel_read(&q.document_id, &q.read_id).unwrap();
        d.release(&q.document_id).unwrap();
    }
    assert_eq!(s.list().unwrap().len(), 64);
    s.clear().unwrap();
    assert!(s.list().unwrap().is_empty());
    assert!(p.exists());
    assert!(t.0.join("source/doc-65.txt").exists());
}
#[test]
fn recent_corrupt_metadata_errors_and_explicit_clear_does_not_touch_source() {
    let t = Temp::new();
    let s = t.state();
    s.list().unwrap();
    fs::write(t.0.join("config/recent.json"), b"{broken").unwrap();
    fs::set_permissions(
        t.0.join("config/recent.json"),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    let p = t.file("keep.txt");
    let before = fs::read(&p).unwrap();
    assert!(s.list().is_err());
    assert_eq!(
        fs::read(t.0.join("config/recent.json")).unwrap(),
        b"{broken"
    );
    s.clear().unwrap();
    assert!(s.list().unwrap().is_empty());
    assert_eq!(fs::read(p).unwrap(), before);
}

#[test]
fn recent_native_excludes_owned_note_directory_even_through_file_picker() {
    let t = Temp::new();
    let d = t.desktop();
    let owned = t.0.join("notes-v1");
    fs::create_dir(&owned).unwrap();
    let p = owned.join("draft.md");
    fs::write(&p, b"owned note").unwrap();
    let ticket = open(&d, p.clone());
    let s = t.state().with_owned_directories(vec![owned]);
    assert!(s
        .record(&d, &ticket.document_id, "revision".into(), position())
        .is_err());
    assert!(s.list().unwrap().is_empty());
    assert_eq!(fs::read(p).unwrap(), b"owned note");
}

// C-RECENTS-R1: 최근 metadata 초기화만 검증해. DesktopState/본문 저장은 호출하지 않아.
#[test]
fn recent_explicit_clear_handles_oversized_sparse_record() {
    use std::io::{Seek, SeekFrom, Write};
    use std::os::unix::fs::OpenOptionsExt;
    let t = Temp::new();
    let s = t.state();
    s.list().unwrap();
    let source = t.file("unchanged.md");
    let source_before = fs::read(&source).unwrap();
    let recovery = t.0.join("recovery-copy.md");
    fs::write(&recovery, b"recovery must stay").unwrap();
    let path = t.0.join("config/recent.json");
    let mut f = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap();
    f.write_all(b"{broken sparse record").unwrap();
    f.set_len(256 * 1024 + 17).unwrap();
    f.seek(SeekFrom::End(-8)).unwrap();
    f.write_all(b"tailseed").unwrap();
    f.sync_all().unwrap();
    drop(f);
    let old_bytes = fs::read(&path).unwrap();
    let old_meta = fs::metadata(&path).unwrap();
    assert!(s.list().is_err());
    let cleared = s
        .clear()
        .expect("초과 손상 기록에도 명시 clear 출구가 있어야 해");
    let backup = PathBuf::from(cleared.preserved_path.expect("보존 경로가 필요해"));
    let kept = fs::read(&backup).unwrap();
    assert_eq!(kept, old_bytes);
    assert_eq!(Sha256::digest(&kept), Sha256::digest(&old_bytes));
    let kept_meta = fs::metadata(&backup).unwrap();
    assert_eq!(
        (kept_meta.dev(), kept_meta.ino(), kept_meta.len()),
        (old_meta.dev(), old_meta.ino(), old_meta.len())
    );
    assert_eq!(kept_meta.permissions().mode() & 0o777, 0o600);
    assert!(s.list().unwrap().is_empty());
    assert_eq!(fs::read(source).unwrap(), source_before);
    assert_eq!(fs::read(recovery).unwrap(), b"recovery must stay");
}
#[test]
fn recent_regular_clear_uses_strict_cas_and_reports_no_backup() {
    let t = Temp::new();
    let s = t.state();
    s.list().unwrap();
    let p = t.0.join("config/recent.json");
    fs::write(&p, b"{broken").unwrap();
    fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
    let source = t.file("keep.md");
    let before = fs::read(&source).unwrap();
    let clear = s.clear().unwrap();
    assert!(clear.preserved_path.is_none());
    assert!(s.list().unwrap().is_empty());
    assert_eq!(fs::read(source).unwrap(), before);
    assert!(fs::read_dir(t.0.join("config")).unwrap().all(|e| !e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".preserved")));
}
#[test]
fn recent_moved_file_follows_to_new_path_and_keeps_position() {
    let t = Temp::new();
    let (s, d) = (t.state(), t.desktop());
    let record = |p: &PathBuf| {
        let ticket = open(&d, p.clone());
        s.record(&d, &ticket.document_id, "revision".into(), position()).unwrap()
    };
    let (from, to, other) = (t.file("옛 이름.md"), t.file("새 이름.md"), t.file("다른.md"));
    record(&to);
    let old = record(&from);
    let kept = record(&other);
    // 이름이 그대로면 기록도 그대로야.
    s.moved(&from, &from).unwrap();
    assert_eq!(s.list().unwrap().len(), 3);
    fs::rename(&from, &to).unwrap();
    s.moved(&from, &to).unwrap();
    // 다시 켠 앱도 읽을 수 있어야 하고, 새 경로에 있던 옛 기록과 겹치지 않아야 해.
    let list = t.state().list().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0], kept);
    assert_eq!((list[1].path.as_str(), list[1].name.as_str()), (to.to_str().unwrap(), "새 이름.md"));
    assert_eq!((list[1].updated_at_ms, &list[1].position), (old.updated_at_ms, &old.position));
    assert!(s.open(&d, &old.recent_id).is_err());
    assert_eq!(s.open(&d, &list[1].recent_id).unwrap().ticket.path, to.to_str().unwrap());
    // 새 경로를 확인할 수 없으면 옛 기록만 지워.
    s.moved(&to, &from).unwrap();
    assert_eq!(s.list().unwrap(), vec![kept.clone()]);
    // 기록에 없던 파일이면 그대로야.
    s.moved(&from, &to).unwrap();
    assert_eq!(s.list().unwrap(), vec![kept]);
}
