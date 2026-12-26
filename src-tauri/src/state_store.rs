//! 최근·복구·연결 metadata용 고정 경로 저장소. 본문 저장 계층과 분리해.
use crate::files::AppError;
use sha2::{Digest, Sha256};
use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Component, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(target_os = "macos")]
const NOFOLLOW: i32 = 0x100;
#[cfg(not(target_os = "macos"))]
const NOFOLLOW: i32 = 0x20000;
unsafe extern "C" {
    fn geteuid() -> u32;
}
#[derive(Clone, PartialEq, Eq)]
struct Revision {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
    hash: [u8; 32],
}
#[derive(Clone)]
pub struct RawSnapshot {
    pub bytes: Option<Vec<u8>>,
    parent: (u64, u64),
    revision: Option<Revision>,
}
pub struct StateStore {
    path: PathBuf,
    max_bytes: u64,
    #[cfg(test)]
    reset_competing_target: std::sync::Mutex<Option<Vec<u8>>>,
}
fn error(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
fn ident(m: &fs::Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}
fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    ident(a) == ident(b)
        && a.len() == b.len()
        && a.mtime() == b.mtime()
        && a.mtime_nsec() == b.mtime_nsec()
        && a.ctime() == b.ctime()
        && a.ctime_nsec() == b.ctime_nsec()
}
/// 앱이 다른 프로그램을 띄우는 순간에는 자식이 잠금을 잠깐 물려받아. 그때 실패하지 않게 조금 기다려.
fn lock_briefly(file: &File) -> Result<(), fs::TryLockError> {
    for _ in 0..20 {
        match file.try_lock() {
            Err(fs::TryLockError::WouldBlock) => std::thread::sleep(std::time::Duration::from_millis(10)),
            done => return done,
        }
    }
    file.try_lock()
}
fn regular(m: &fs::Metadata) -> Result<(), AppError> {
    if !m.is_file()
        || m.nlink() != 1
        || m.uid() != unsafe { geteuid() }
        || m.mode() & 0o777 != 0o600
    {
        return Err(error(
            "scope",
            "상태 기록/잠금은 사용자 소유 0600 단일 링크 일반 파일이어야 해요",
        ));
    }
    Ok(())
}
fn revision(m: &fs::Metadata, raw: &[u8]) -> Revision {
    Revision {
        dev: m.dev(),
        ino: m.ino(),
        len: m.len(),
        mtime: (m.mtime(), m.mtime_nsec()),
        ctime: (m.ctime(), m.ctime_nsec()),
        hash: Sha256::digest(raw).into(),
    }
}
fn nonce() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!(
        "{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|x| x.as_nanos())
            .unwrap_or(0),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}
// Mac SDK와 로컬 libc0.2.186의 Linux x86_64/aarch64 상수를 확인했어.
fn reset_flags(create: bool, directory: bool) -> std::io::Result<i32> {
    #[cfg(target_os = "macos")]
    let (nofollow, nonblock, dir, cloexec, creating) =
        (0x100, 0x4, 0x00100000, 0x01000000, 0x2 | 0x200 | 0x800);
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    let (nofollow, nonblock, dir, cloexec, creating) =
        (0x20000, 2048, 0x10000, 0x80000, 0x2 | 0x40 | 0x80);
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    let (nofollow, nonblock, dir, cloexec, creating) =
        (0x8000, 2048, 0x4000, 0x80000, 0x2 | 0x40 | 0x80);
    #[cfg(not(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    )))]
    return Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "초기화 open flags가 검증되지 않은 플랫폼이에요",
    ));
    #[cfg(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ))]
    Ok(nofollow
        | nonblock
        | cloexec
        | if directory { dir } else { 0 }
        | if create { creating } else { 0 })
}
// 같은 디렉터리 FD에 고정해 경로 부모의 재해석을 피하고 kernel no-replace를 사용해.
fn reset_open_at(parent: &File, name: &str, create: bool) -> std::io::Result<File> {
    unsafe extern "C" {
        fn openat(fd: i32, path: *const std::ffi::c_char, flags: i32, ...) -> i32;
    }
    let name =
        CString::new(name).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let flags = reset_flags(create, false)?;
    let fd = unsafe { openat(parent.as_raw_fd(), name.as_ptr(), flags, 0o600u32) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
fn reset_move_no_replace(parent: &File, from: &str, to: &str) -> Result<(), AppError> {
    let from = CString::new(from).map_err(AppError::io)?;
    let to = CString::new(to).map_err(AppError::io)?;
    #[cfg(target_os = "macos")]
    let result = {
        unsafe extern "C" {
            fn renameatx_np(
                a: i32,
                b: *const std::ffi::c_char,
                c: i32,
                d: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        unsafe {
            renameatx_np(
                parent.as_raw_fd(),
                from.as_ptr(),
                parent.as_raw_fd(),
                to.as_ptr(),
                0x4,
            )
        }
    };
    #[cfg(target_os = "linux")]
    let result = {
        unsafe extern "C" {
            fn renameat2(
                a: i32,
                b: *const std::ffi::c_char,
                c: i32,
                d: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        unsafe {
            renameat2(
                parent.as_raw_fd(),
                from.as_ptr(),
                parent.as_raw_fd(),
                to.as_ptr(),
                1,
            )
        }
    };
    if result != 0 {
        let e = std::io::Error::last_os_error();
        return Err(AppError::new(
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "conflict"
            } else {
                "io"
            },
            format!("상태 기록 no-replace 이동에 실패했어요: {e}"),
        ));
    }
    Ok(())
}
impl StateStore {
    pub fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self {
            path,
            max_bytes,
            #[cfg(test)]
            reset_competing_target: std::sync::Mutex::new(None),
        }
    }
    pub fn prepare_directory(&self) -> Result<(), AppError> {
        self.parent(true).map(|_| ())
    }
    fn parent(&self, create: bool) -> Result<(PathBuf, (u64, u64)), AppError> {
        if !self.path.is_absolute()
            || self.path.file_name().is_none()
            || self.path.components().count() > 64
            || self.max_bytes == 0
            || self.max_bytes > 4 * 1024 * 1024
        {
            return Err(error("scope", "기록 파일의 위치가 올바르지 않아요"));
        }
        let parent = self
            .path
            .parent()
            .ok_or_else(|| error("scope", "상태 기록 부모가 없어요"))?;
        let mut cursor = PathBuf::new();
        for component in parent.components() {
            if matches!(component, Component::ParentDir | Component::CurDir) {
                return Err(error("scope", "상태 경로는 정규 절대 경로여야 해요"));
            }
            cursor.push(component.as_os_str());
            match fs::symlink_metadata(&cursor) {
                Ok(m) if m.is_dir() && !m.file_type().is_symlink() => {}
                Ok(_) => return Err(error("scope", "상태 부모의 symlink/일반 파일을 거부했어요")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && create => {
                    match fs::DirBuilder::new().mode(0o700).create(&cursor) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                        Err(e) => return Err(AppError::io(e)),
                    }
                    let m = fs::symlink_metadata(&cursor).map_err(AppError::io)?;
                    if !m.is_dir() || m.file_type().is_symlink() {
                        return Err(error("scope", "상태 부모 생성 중 경로가 바뀌었어요"));
                    }
                }
                Err(e) => return Err(AppError::io(e)),
            }
        }
        let m = fs::symlink_metadata(parent).map_err(AppError::io)?;
        if !m.is_dir()
            || m.file_type().is_symlink()
            || m.uid() != unsafe { geteuid() }
            || m.mode() & 0o022 != 0
            || fs::canonicalize(parent).map_err(AppError::io)? != parent
        {
            return Err(error(
                "scope",
                "상태 부모는 사용자 소유이며 다른 사용자 쓰기·symlink를 허용하지 않아요",
            ));
        }
        Ok((parent.to_path_buf(), ident(&m)))
    }
    fn read(
        &self,
        expected_parent: Option<(u64, u64)>,
        create: bool,
    ) -> Result<RawSnapshot, AppError> {
        let (_, parent) = self.parent(create)?;
        if expected_parent.is_some_and(|p| p != parent) {
            return Err(error("scope", "상태 기록 부모가 교체됐어요"));
        }
        let before = match fs::symlink_metadata(&self.path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(RawSnapshot {
                    bytes: None,
                    parent,
                    revision: None,
                })
            }
            Err(e) => return Err(AppError::io(e)),
        };
        regular(&before)?;
        if before.len() > self.max_bytes {
            return Err(error("size", "기록 파일이 너무 커서 읽지 않았어요"));
        }
        let mut f = OpenOptions::new()
            .read(true)
            .custom_flags(NOFOLLOW)
            .open(&self.path)
            .map_err(AppError::io)?;
        let opened = f.metadata().map_err(AppError::io)?;
        regular(&opened)?;
        if !same(&before, &opened) {
            return Err(error("conflict", "읽기 시작할 때 기록 파일이 바뀌었어요"));
        }
        let mut raw = Vec::new();
        Read::by_ref(&mut f)
            .take(self.max_bytes + 1)
            .read_to_end(&mut raw)
            .map_err(AppError::io)?;
        let after = f.metadata().map_err(AppError::io)?;
        let target = fs::symlink_metadata(&self.path).map_err(AppError::io)?;
        regular(&after)?;
        regular(&target)?;
        if raw.len() as u64 > self.max_bytes
            || raw.len() as u64 != after.len()
            || !same(&opened, &after)
            || !same(&after, &target)
            || self.parent(false)?.1 != parent
        {
            return Err(error("conflict", "상태 기록이 읽기 중 바뀌었어요"));
        }
        Ok(RawSnapshot {
            revision: Some(revision(&after, &raw)),
            bytes: Some(raw),
            parent,
        })
    }
    pub fn load(&self) -> Result<RawSnapshot, AppError> {
        self.read(None, true)
    }
    /// 이미 승인한 부모만 읽어. 사라진 복구 저장소를 빈 폴더로 다시 만들지 않아.
    pub fn load_existing(&self) -> Result<RawSnapshot, AppError> {
        self.read(None, false)
    }
    /// 읽기 한도를 넘는 고정 상태 파일의 명시 초기화만 허용해. 원본 bytes는 읽지 않아.
    pub fn reset_oversized_preserving(&self, raw: &[u8]) -> Result<PathBuf, AppError> {
        if raw.len() as u64 > self.max_bytes {
            return Err(error("size", "새 기록이 너무 커서 저장하지 않았어요"));
        }
        let (parent, pin) = self.parent(false)?;
        let parent_fd = OpenOptions::new()
            .read(true)
            .custom_flags(reset_flags(false, true).map_err(AppError::io)?)
            .open(&parent)
            .map_err(AppError::io)?;
        if !parent_fd.metadata().map_err(AppError::io)?.is_dir()
            || ident(&parent_fd.metadata().map_err(AppError::io)?) != pin
        {
            return Err(error("scope", "초기화 부모 FD가 달라요"));
        }
        let name = self
            .path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| error("scope", "고정 상태 파일 이름을 표시할 수 없어요"))?;
        let original = reset_open_at(&parent_fd, name, false).map_err(AppError::io)?;
        let before = original.metadata().map_err(AppError::io)?;
        regular(&before)?;
        if before.len() <= self.max_bytes {
            return Err(error(
                "conflict",
                "상태 파일 크기가 바뀌었어요; 일반 명시 비우기를 다시 요청해 주세요",
            ));
        }
        let lockname = format!("{name}.lock");
        let lock = match reset_open_at(&parent_fd, &lockname, true) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                // 기존 lock은 읽기 FD로 열어도 POSIX exclusive flock을 사용할 수 있어.
                reset_open_at(&parent_fd, &lockname, false).map_err(AppError::io)?
            }
            Err(e) => return Err(AppError::io(e)),
        };
        let lm = lock.metadata().map_err(AppError::io)?;
        regular(&lm)?;
        if lm.len() != 0 {
            return Err(error("scope", "초기화 lock에 예상하지 않은 내용이 있어요"));
        }
        lock_briefly(&lock)
            .map_err(|e| AppError::new("busy", format!("상태 초기화 잠금을 얻지 못했어요: {e}")))?;
        let check_parent_lock = || -> Result<(), AppError> {
            if self.parent(false)?.1 != pin
                || ident(&parent_fd.metadata().map_err(AppError::io)?) != pin
            {
                return Err(error("scope", "초기화 부모가 교체됐어요"));
            }
            let current = reset_open_at(&parent_fd, &lockname, false).map_err(AppError::io)?;
            let a = current.metadata().map_err(AppError::io)?;
            let b = lock.metadata().map_err(AppError::io)?;
            regular(&a)?;
            regular(&b)?;
            if !same(&a, &b) {
                return Err(error("scope", "초기화 잠금이 교체됐어요"));
            }
            Ok(())
        };
        let check_original = || -> Result<(), AppError> {
            check_parent_lock()?;
            let current = reset_open_at(&parent_fd, name, false).map_err(AppError::io)?;
            let a = current.metadata().map_err(AppError::io)?;
            let b = original.metadata().map_err(AppError::io)?;
            regular(&a)?;
            regular(&b)?;
            if !same(&before, &a) || !same(&before, &b) {
                return Err(error("conflict", "초기화하는 동안 기록 파일이 바뀌었어요"));
            }
            Ok(())
        };
        check_original()?;
        let prefix = format!(".{name}.");
        let mut artifacts = 0usize;
        for (n, item) in fs::read_dir(&parent).map_err(AppError::io)?.enumerate() {
            if n >= 4096 {
                return Err(error("size", "기록 폴더의 항목이 4,096개를 넘었어요"));
            }
            let name = item.map_err(AppError::io)?.file_name();
            if name.to_str().is_some_and(|n| {
                n.starts_with(&prefix) && (n.ends_with(".stage") || n.ends_with(".preserved"))
            }) {
                artifacts += 1;
            }
            if artifacts >= 15 {
                return Err(error(
                    "size",
                    "남겨 둔 옛 기록이 너무 많아서 초기화하지 않았어요. 기록 파일은 그대로예요",
                ));
            }
        }
        let token = nonce();
        let backup_name = format!(".{name}.{token}.preserved");
        let stage_name = format!(".{name}.{token}.stage");
        let backup = parent.join(&backup_name);
        if backup.to_str().is_none() {
            return Err(error(
                "scope",
                "초기화 보존 경로를 표시할 수 없어요; 원본을 유지했어요",
            ));
        }
        let stage_path = parent.join(&stage_name);
        let mut stage = reset_open_at(&parent_fd, &stage_name, true).map_err(AppError::io)?;
        stage.write_all(raw).map_err(AppError::io)?;
        stage.sync_all().map_err(AppError::io)?;
        regular(&stage.metadata().map_err(AppError::io)?)?;
        check_original()?;
        reset_move_no_replace(&parent_fd, name, &backup_name)?;
        // 여기부터 원래 이름에 짧은 gap이 있어. 실패해도 보존 파일/새 경쟁 파일은 삭제하지 않아.
        let after_move = (|| -> Result<(), AppError> {
            check_parent_lock()?;
            let kept = reset_open_at(&parent_fd, &backup_name, false).map_err(AppError::io)?;
            let kept_meta = kept.metadata().map_err(AppError::io)?;
            let original_meta = original.metadata().map_err(AppError::io)?;
            regular(&kept_meta)?;
            regular(&original_meta)?;
            if ident(&kept_meta) != ident(&before)
                || kept_meta.len() != before.len()
                || kept_meta.mtime() != before.mtime()
                || kept_meta.mtime_nsec() != before.mtime_nsec()
                || !same(&kept_meta, &original_meta)
            {
                return Err(error(
                    "conflict",
                    "남겨 둔 기록 파일이 바뀌었어요",
                ));
            }
            parent_fd.sync_all().map_err(AppError::io)?;
            #[cfg(test)]
            if let Some(bytes) = self
                .reset_competing_target
                .lock()
                .map_err(|_| error("io", "합성 경합 잠금 오류"))?
                .take()
            {
                let path = self.path.clone();
                std::thread::spawn(move || {
                    let mut f = OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .mode(0o600)
                        .open(path)?;
                    f.write_all(&bytes)?;
                    f.sync_all()
                })
                .join()
                .map_err(|_| error("io", "합성 경쟁 스레드 실패"))?
                .map_err(AppError::io)?;
            }
            let current_stage =
                reset_open_at(&parent_fd, &stage_name, false).map_err(AppError::io)?;
            let a = current_stage.metadata().map_err(AppError::io)?;
            let b = stage.metadata().map_err(AppError::io)?;
            regular(&a)?;
            regular(&b)?;
            if !same(&a, &b) {
                return Err(error("scope", "초기화에 쓰는 임시 파일이 바뀌었어요"));
            }
            check_parent_lock()?;
            reset_move_no_replace(&parent_fd, &stage_name, name)?;
            let finalize = (|| -> Result<(), AppError> {
                parent_fd.sync_all().map_err(AppError::io)?;
                check_parent_lock()?;
                let mut current = reset_open_at(&parent_fd, name, false).map_err(AppError::io)?;
                let a = current.metadata().map_err(AppError::io)?;
                let b = stage.metadata().map_err(AppError::io)?;
                regular(&a)?;
                regular(&b)?;
                if !same(&a, &b) || a.len() != raw.len() as u64 {
                    return Err(error("conflict", "초기화 새 기록이 게시 뒤 바뀌었어요"));
                }
                let mut new_bytes = Vec::new();
                Read::by_ref(&mut current)
                    .take(self.max_bytes + 1)
                    .read_to_end(&mut new_bytes)
                    .map_err(AppError::io)?;
                if new_bytes != raw {
                    return Err(error("conflict", "새 기록 파일의 내용이 달라요"));
                }
                let last = reset_open_at(&parent_fd, name, false)
                    .map_err(AppError::io)?
                    .metadata()
                    .map_err(AppError::io)?;
                if !same(&a, &current.metadata().map_err(AppError::io)?) || !same(&a, &last) {
                    return Err(error("conflict", "확인하는 동안 새 기록 파일이 바뀌었어요"));
                }
                Ok(())
            })();
            finalize.map_err(|e| {
                AppError::new(
                    "state_store_uncertain",
                    format!("새 기록이 잘 저장됐는지 확인하지 못했어요: {e}"),
                )
            })
        })();
        after_move.map_err(|e| {
            // 확인만 실패했으면 임시 파일은 이미 새 기록 자리로 옮겨져서 없어.
            if e.kind == "state_store_uncertain" {
                return AppError::new("state_store_uncertain", format!("최근 기록을 초기화했지만 {e}. 옛 기록: {}", backup.display()));
            }
            AppError::new("state_store_reset_preserved", format!("최근 기록을 초기화하지 못했어요. 옛 기록: {}, 임시 파일: {}. {e}", backup.display(), stage_path.display()))
        })?;
        Ok(backup)
    }
    pub fn compare_update(&self, old: &RawSnapshot, raw: &[u8]) -> Result<RawSnapshot, AppError> {
        if raw.len() as u64 > self.max_bytes {
            return Err(error("size", "기록이 너무 커서 저장하지 않았어요"));
        }
        let (parent, pin) = self.parent(false)?;
        if pin != old.parent {
            return Err(error("scope", "상태 기록 부모가 교체됐어요"));
        }
        let filename = self
            .path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| error("scope", "상태 기록 파일 이름이 잘못됐어요"))?;
        let lockpath = parent.join(format!("{filename}.lock"));
        let lock = match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(NOFOLLOW)
            .open(&lockpath)
        {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(NOFOLLOW)
                .open(&lockpath)
                .map_err(AppError::io)?,
            Err(e) => return Err(AppError::io(e)),
        };
        regular(&lock.metadata().map_err(AppError::io)?)?;
        lock_briefly(&lock).map_err(|_| {
            error(
                "busy",
                "다른 프로세스가 상태 기록을 쓰는 중이에요. 다시 시도해 주세요",
            )
        })?;
        let check = || -> Result<(), AppError> {
            let a = lock.metadata().map_err(AppError::io)?;
            let b = fs::symlink_metadata(&lockpath).map_err(AppError::io)?;
            regular(&a)?;
            regular(&b)?;
            if !same(&a, &b) || self.parent(false)?.1 != pin {
                return Err(error("scope", "상태 잠금/부모가 교체됐어요"));
            }
            Ok(())
        };
        check()?;
        if self.read(Some(pin), false)?.revision != old.revision {
            return Err(error(
                "conflict",
                "다른 프로세스/외부 변경으로 상태 기록이 달라졌어요. 기존 기록을 유지했어요",
            ));
        }
        let prefix = format!(".{filename}.");
        let mut failed_stages = 0;
        for (n, entry) in fs::read_dir(&parent).map_err(AppError::io)?.enumerate() {
            if n >= 4096 {
                return Err(error(
                    "size",
                    "기록 폴더의 항목이 4,096개를 넘었어요. 기존 기록은 그대로예요",
                ));
            }
            let name = entry.map_err(AppError::io)?.file_name();
            if name
                .to_str()
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".stage"))
            {
                failed_stages += 1;
                if failed_stages >= 16 {
                    return Err(error("size", "상태 실패 자료16개를 보존 중이에요. 수동 확인 전에는 기존 기록을 교체하지 않아요"));
                }
            }
        }
        let stage = parent.join(format!(".{filename}.{}.stage", nonce()));
        let mut file = OpenOptions::new()
            .write(true)
            .read(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(NOFOLLOW)
            .open(&stage)
            .map_err(AppError::io)?;
        let mut publish = || -> Result<(), AppError> {
            file.write_all(raw).map_err(AppError::io)?;
            file.sync_all().map_err(AppError::io)?;
            check()?;
            if self.read(Some(pin), false)?.revision != old.revision {
                return Err(error("conflict", "상태 기록이 교체 직전에 바뀌었어요"));
            }
            let a = file.metadata().map_err(AppError::io)?;
            let b = fs::symlink_metadata(&stage).map_err(AppError::io)?;
            regular(&a)?;
            regular(&b)?;
            if !same(&a, &b) {
                return Err(error("scope", "상태 임시 파일이 교체됐어요"));
            }
            fs::rename(&stage, &self.path).map_err(AppError::io)
        };
        // 용량 부족 같은 실패가 쌓여 16개 한도로 이후 기록까지 막지 않게, 내가 만든 임시 파일은 지워.
        publish().inspect_err(|_| {
            let mine = file.metadata().ok().map(|m| ident(&m));
            if mine.is_some() && fs::symlink_metadata(&stage).ok().map(|m| ident(&m)) == mine {
                let _ = fs::remove_file(&stage);
            }
        })?;
        let finalize = || -> Result<RawSnapshot, AppError> {
            File::open(&parent)
                .and_then(|f| f.sync_all())
                .map_err(AppError::io)?;
            check()?;
            let saved = self.read(Some(pin), false)?;
            if saved.revision.as_ref().map(|r| r.hash) != Some(Sha256::digest(raw).into()) {
                return Err(error("conflict", "상태 기록 교체 결과가 달라졌어요"));
            }
            Ok(saved)
        };
        finalize().map_err(|e| {
            AppError::new(
                "state_store_uncertain",
                format!("상태 기록 교체 뒤 확인에 실패했어요. 디스크 결과 재확인이 필요해요: {e}"),
            )
        })
    }
}
#[cfg(test)]
#[path = "state_store_tests.rs"]
mod tests;
