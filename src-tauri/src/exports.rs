//! 새 대상만 허용하는 snapshot 내보내기. 원본 문서 저장 상태는 변경하지 않아.
use crate::{
    desktop::{DesktopReadTicket, DesktopState},
    files::{AppError, DOCUMENT_EXTENSIONS, STALE_COPY_NOTICE},
    recovery::RecoveryState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::CString,
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        },
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri_plugin_dialog::DialogExt;
const MAX_REQUESTS: usize = 8;
const MAX_RETAINED: usize = 16;
const MAX_ARTIFACTS: usize = 4096;
const MAX_CHUNKS: usize = 65536;
const CHUNK_BYTES: usize = 1024 * 1024 + 4;
const JS_MAX: u64 = (1u64 << 53) - 1;
static NEXT: AtomicU64 = AtomicU64::new(1);
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTicket {
    pub request_id: String,
    pub target_name: String,
    pub target_path: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRequest {
    pub request_id: String,
    pub document_id: String,
    pub edit_session_id: String,
    pub buffer_version: u64,
    pub expected_utf16_length: u64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSaved {
    pub request_id: String,
    pub saved_buffer_version: u64,
    pub bytes: u64,
    pub target_name: String,
    pub target_path: String,
    pub ticket: Option<DesktopReadTicket>,
    pub open_error: Option<String>,
    pub warning: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportBegin {
    pub request_id: String,
    pub next_sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed: Option<ExportSaved>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct Stamp {
    dev: u64,
    ino: u64,
    len: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl Stamp {
    fn of(m: &Metadata) -> Result<Self, AppError> {
        if !m.is_file() || m.nlink() != 1 || m.file_type().is_symlink() {
            return Err(err("scope", "단일 링크 일반 파일만 허용해요"));
        }
        Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
            len: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        })
    }
}
#[derive(Clone)]
struct Fingerprint {
    stamp: Stamp,
    hash: [u8; 32],
}
enum Status {
    Granted,
    Receiving,
    Completed(ExportSaved),
    Failed(AppError),
}
struct Session {
    owner: String,
    ticket: ExportTicket,
    parent: File,
    parent_identity: (u64, u64),
    target: PathBuf,
    temp_name: String,
    request: Option<ExportRequest>,
    status: Status,
    file: Option<File>,
    stage: PathBuf,
    artifacts: Vec<(PathBuf, Stamp)>,
    chunks: Vec<[u8; 32]>,
    utf16: u64,
    bytes: u64,
    digest: Sha256,
    published: Option<Fingerprint>,
}
struct Inner {
    sessions: HashMap<String, Session>,
    cache_identity: Option<(u64, u64)>,
}
struct Core {
    cache: PathBuf,
    inner: Mutex<Inner>,
    #[cfg(test)]
    fault: Mutex<Option<&'static str>>,
}
#[derive(Clone)]
pub struct ExportsState {
    core: Arc<Core>,
}
fn err(kind: &str, message: &str) -> AppError {
    AppError::new(kind, message)
}
fn ident(m: &Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}
fn nofollow(o: &mut OpenOptions) {
    #[cfg(target_os = "macos")]
    o.custom_flags(0x100);
    #[cfg(target_os = "linux")]
    o.custom_flags(0x20000);
}
pub(crate) fn canonical_directory(path: &Path) -> Result<(PathBuf, (u64, u64)), AppError> {
    if !path.is_absolute() {
        return Err(err("scope", "고정 절대 폴더 경로가 필요해요"));
    }
    let mut ancestor = PathBuf::new();
    for c in path.components() {
        if matches!(
            c,
            std::path::Component::ParentDir | std::path::Component::CurDir
        ) {
            return Err(err("scope", "정규 경로가 필요해요"));
        }
        ancestor.push(c.as_os_str());
        let m = fs::symlink_metadata(&ancestor).map_err(AppError::io)?;
        if !m.is_dir() || m.file_type().is_symlink() {
            return Err(err("scope", "폴더 symlink/일반 파일은 허용하지 않아요"));
        }
    }
    let actual = fs::canonicalize(path).map_err(AppError::io)?;
    if actual != path {
        return Err(err("scope", "폴더 실제 경로가 달라요"));
    }
    let m = fs::symlink_metadata(path).map_err(AppError::io)?;
    Ok((actual, ident(&m)))
}
fn fingerprint(path: &Path, expected_bytes: u64) -> Result<Fingerprint, AppError> {
    let before = Stamp::of(&fs::symlink_metadata(path).map_err(AppError::io)?)?;
    if before.len != expected_bytes {
        return Err(err(
            "conflict",
            "저장한 파일의 길이가 달라서 확인을 멈췄어요",
        ));
    }
    let mut o = OpenOptions::new();
    o.read(true);
    nofollow(&mut o);
    let mut f = o.open(path).map_err(AppError::io)?;
    if Stamp::of(&f.metadata().map_err(AppError::io)?)? != before {
        return Err(err("conflict", "읽기 시작할 때 파일이 바뀌었어요"));
    }
    let mut digest = Sha256::new();
    let mut buf = vec![0; 1024 * 1024];
    let mut limited = Read::by_ref(&mut f).take(expected_bytes.saturating_add(1));
    let mut count = 0u64;
    loop {
        let n = limited.read(&mut buf).map_err(AppError::io)?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
        count += n as u64;
    }
    if count != expected_bytes {
        return Err(err("conflict", "저장한 파일의 길이가 달라요"));
    }
    if Stamp::of(&f.metadata().map_err(AppError::io)?)? != before
        || Stamp::of(&fs::symlink_metadata(path).map_err(AppError::io)?)? != before
    {
        return Err(err("conflict", "확인하는 동안 파일이 바뀌었어요"));
    }
    Ok(Fingerprint {
        stamp: before,
        hash: digest.finalize().into(),
    })
}
fn new_file(path: &Path) -> Result<File, AppError> {
    let mut o = OpenOptions::new();
    o.read(true).write(true).create_new(true).mode(0o600);
    nofollow(&mut o);
    o.open(path).map_err(AppError::io)
}
fn sibling(parent: &File, name: &str) -> std::io::Result<File> {
    unsafe extern "C" {
        fn openat(fd: i32, path: *const std::ffi::c_char, flags: i32, ...) -> i32;
    }
    let name = CString::new(name)?;
    #[cfg(target_os = "macos")]
    let flags = 0x2 | 0x100 | 0x200 | 0x800 | 0x01000000;
    #[cfg(target_os = "linux")]
    let flags = 0x2 | 0x20000 | 0x40 | 0x80 | 0x80000;
    let fd = unsafe { openat(parent.as_raw_fd(), name.as_ptr(), flags, 0o600u32) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
// 이름이 가리키는 파일을 따라가지 않고 열어 봐. 확인할 수 없으면 우리 파일이 아닌 것으로 봐.
fn sibling_metadata(parent: &File, name: &str) -> Option<Metadata> {
    unsafe extern "C" {
        fn openat(fd: i32, path: *const std::ffi::c_char, flags: i32, ...) -> i32;
    }
    let name = CString::new(name).ok()?;
    #[cfg(target_os = "macos")]
    let flags = 0x100 | 0x4 | 0x01000000;
    #[cfg(target_os = "linux")]
    let flags = 0x20000 | 0x800 | 0x80000;
    let fd = unsafe { openat(parent.as_raw_fd(), name.as_ptr(), flags) };
    if fd < 0 {
        return None;
    }
    unsafe { File::from_raw_fd(fd) }.metadata().ok()
}
// 우리가 만든 파일이 아직 그 이름일 때만 지워.
fn remove_own_sibling(parent: &File, name: &str, file: &File) {
    unsafe extern "C" {
        fn unlinkat(fd: i32, path: *const std::ffi::c_char, flags: i32) -> i32;
    }
    let (Ok(own), Some(current), Ok(path)) = (file.metadata(), sibling_metadata(parent, name), CString::new(name)) else {
        return;
    };
    if ident(&own) == ident(&current) {
        unsafe { unlinkat(parent.as_raw_fd(), path.as_ptr(), 0) };
    }
}
// 공개에 성공하면 이 이름은 사라져. 그 전에 실패하면 문서 옆에 숨김 파일을 남기지 않아.
struct Temp<'a> {
    parent: &'a File,
    name: &'a str,
    file: File,
}
impl Drop for Temp<'_> {
    fn drop(&mut self) {
        remove_own_sibling(self.parent, self.name, &self.file);
    }
}
fn target_exists() -> AppError {
    err("conflict", "같은 이름의 파일이 이미 있어서 저장하지 않았어요. 기존 파일은 그대로예요. 다른 이름으로 다시 저장해 주세요")
}
// exFAT·FAT는 '없을 때만 이름 바꾸기'를 지원하지 않아. 빈 파일을 배타 생성해 이름을 먼저 차지하고 그 위로만 옮겨.
#[cfg(target_os = "macos")]
fn publish_over_placeholder(parent: &File, temp: &CString, target: &CString) -> Result<(), AppError> {
    unsafe extern "C" {
        fn renameat(from: i32, old: *const std::ffi::c_char, to: i32, new: *const std::ffi::c_char) -> i32;
    }
    let name = target.to_str().map_err(AppError::io)?;
    let placeholder = sibling(parent, name).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists { target_exists() } else { AppError::write_io(e) }
    })?;
    let own = ident(&placeholder.metadata().map_err(AppError::io)?);
    if !sibling_metadata(parent, name).is_some_and(|m| ident(&m) == own && m.len() == 0) {
        return Err(target_exists());
    }
    if unsafe { renameat(parent.as_raw_fd(), temp.as_ptr(), parent.as_raw_fd(), target.as_ptr()) } != 0 {
        let failure = std::io::Error::last_os_error();
        if sibling_metadata(parent, name).is_some_and(|m| m.len() == 0) {
            remove_own_sibling(parent, name, &placeholder);
        }
        return Err(AppError::write_io(failure));
    }
    Ok(())
}
fn publish(parent: &File, temp: &str, target: &std::ffi::OsStr) -> Result<(), AppError> {
    let temp = CString::new(temp).map_err(AppError::io)?;
    let target = CString::new(target.as_bytes()).map_err(AppError::io)?;
    #[cfg(target_os = "macos")]
    let result = {
        unsafe extern "C" {
            fn renameatx_np(
                from: i32,
                old: *const std::ffi::c_char,
                to: i32,
                new: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        unsafe {
            renameatx_np(
                parent.as_raw_fd(),
                temp.as_ptr(),
                parent.as_raw_fd(),
                target.as_ptr(),
                0x4,
            )
        }
    };
    #[cfg(target_os = "linux")]
    let result = {
        unsafe extern "C" {
            fn renameat2(
                from: i32,
                old: *const std::ffi::c_char,
                to: i32,
                new: *const std::ffi::c_char,
                flags: u32,
            ) -> i32;
        }
        unsafe {
            renameat2(
                parent.as_raw_fd(),
                temp.as_ptr(),
                parent.as_raw_fd(),
                target.as_ptr(),
                1,
            )
        }
    };
    if result != 0 {
        let failure = std::io::Error::last_os_error();
        // sys/errno.h: ENOTSUP=45, EOPNOTSUPP=102.
        #[cfg(target_os = "macos")]
        if matches!(failure.raw_os_error(), Some(45 | 102)) {
            return publish_over_placeholder(parent, &temp, &target);
        }
        return Err(if failure.kind() == std::io::ErrorKind::AlreadyExists {
            target_exists()
        } else {
            AppError::write_io(failure)
        });
    }
    Ok(())
}
/// 저장 창은 폴더를 한글 조합·대소문자·symlink가 다른 표기로 줄 수 있어.
/// 사용자가 직접 고른 위치라서 실제 경로로 바꾼 뒤 검사해.
pub(crate) fn picked_save_path(path: PathBuf) -> Result<PathBuf, AppError> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(path);
    };
    let target = fs::canonicalize(parent).map_err(AppError::io)?.join(name);
    // 파일 자체가 symlink면 그대로 넘겨 대상 검사가 거부하게 해.
    if fs::symlink_metadata(&target).is_ok_and(|m| m.is_file()) {
        return fs::canonicalize(&target).map_err(AppError::io);
    }
    Ok(target)
}
/// 확장자 없이 이름을 넣으면 저장 창이 첫 확장자를 붙여. 지금 문서의 확장자를 맨 앞에 둬.
/// 원래 확장자가 없는 문서면 None이야. 그때는 저장 창이 확장자를 붙이지 않게 해.
pub(crate) fn dialog_extensions(name: &str) -> Option<Vec<String>> {
    let current = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    let known = DOCUMENT_EXTENSIONS.iter().filter(|x| **x != current).map(|x| x.to_string());
    Some(std::iter::once(current.clone()).chain(known).collect())
}
fn copy_file_name(name: &str) -> String {
    let path = Path::new(name);
    let extension = path.extension().and_then(|x| x.to_str()).map(|x| format!(".{x}")).unwrap_or_default();
    let mut stem = path.file_stem().and_then(|x| x.to_str()).unwrap_or("제목 없는 문서").to_owned();
    while stem.len() + " 사본".len() + extension.len() > 255 {
        stem.pop();
    }
    format!("{} 사본{extension}", stem.trim_end())
}
/// 저장 창에 처음 넣을 이름이야. 복구한 문서는 내부 파일 이름 대신 원래 이름을 써.
pub(crate) fn target_file_name(d: &DesktopState, recovery: &RecoveryState, doc: &str) -> Result<String, AppError> {
    let locator = d.registered_locator(doc)?;
    if let Some(kind) = d.untitled_kind(doc)? {
        return Ok(format!("제목 없는 문서.{kind}"));
    }
    if let Some(record) = recovery.source_record(doc)? {
        let kind = match record.document_kind.as_deref() {
            Some("md") => "md",
            Some("sql") => "sql",
            Some("txt") => "txt",
            Some("json") => "json",
            Some(_) => return Err(err("metadata", "복구 문서 형식이 잘못됐어요")),
            None => crate::files::kind_of(Path::new(&record.source_path)).unwrap_or("txt"),
        };
        let fallback = format!("제목 없는 문서.{kind}");
        let name = &record.source_name;
        let stem = std::path::Path::new(name).file_stem().and_then(|value| value.to_str()).unwrap_or("");
        let internal_name = ["body-", "untitled-"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|tail| !tail.is_empty()
                && tail.split('-').all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())))
        });
        if record.source_kind.as_deref() == Some("untitled") || name.is_empty()
            || internal_name
            || name.len() > 255 || name.trim() != name
            || name.ends_with('.') || locator.file_name().and_then(|value| value.to_str()) == Some(name.as_str())
            || name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*'))
        {
            return Ok(fallback);
        }
        let path = std::path::Path::new(name);
        let candidate = if crate::files::kind_of(path).unwrap_or("txt") == kind {
            name.clone()
        } else {
            path.with_extension(kind).to_string_lossy().into_owned()
        };
        return Ok(if candidate.len() <= 255 { candidate } else { fallback });
    }
    locator.file_name().and_then(|name| name.to_str()).map(str::to_owned)
        .ok_or_else(|| err("scope", "저장 제안 이름을 표시할 수 없어요"))
}
impl ExportsState {
    pub fn new(cache: PathBuf) -> Self {
        crate::files::clean_stale_copies(cache.clone());
        Self {
            core: Arc::new(Core {
                cache,
                inner: Mutex::new(Inner {
                    sessions: HashMap::new(),
                    cache_identity: None,
                }),
                #[cfg(test)]
                fault: Mutex::new(None),
            }),
        }
    }
    /// host 문서 해제 뒤 요청/FD만 회수해. 실패·부분·완료 파일은 모두 유지해.
    pub(crate) fn release_document(&self, doc: &str) -> Result<usize, AppError> {
        let mut inner = self.core.inner.lock().map_err(|_| err("io", "사본 상태 잠금 오류예요"))?;
        let before = inner.sessions.len();
        inner.sessions.retain(|_, session| session.owner != doc);
        Ok(before - inner.sessions.len())
    }
    fn cache(&self, inner: &mut Inner) -> Result<(), AppError> {
        // 지워진 폴더만 다시 만들어. 다른 폴더로 바뀌었으면 아래에서 거부해.
        if fs::symlink_metadata(&self.core.cache).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            inner.cache_identity = None;
        }
        if inner.cache_identity.is_none() {
            if !self.core.cache.is_absolute() {
                return Err(err("scope", "고정 절대 복구 폴더가 필요해요"));
            }
            let mut p = PathBuf::new();
            for c in self.core.cache.components() {
                if matches!(
                    c,
                    std::path::Component::ParentDir | std::path::Component::CurDir
                ) {
                    return Err(err("scope", "정규 복구 경로가 필요해요"));
                }
                p.push(c.as_os_str());
                match fs::symlink_metadata(&p) {
                    Ok(m) if !m.is_dir() || m.file_type().is_symlink() => {
                        return Err(err("scope", "복구 경로 symlink는 허용하지 않아요"))
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(AppError::io(e)),
                }
            }
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&self.core.cache)
                .map_err(AppError::io)?;
            inner.cache_identity = Some(canonical_directory(&self.core.cache)?.1);
        }
        if canonical_directory(&self.core.cache)?.1 != inner.cache_identity.unwrap() {
            return Err(err("scope", "복구 폴더가 교체됐어요"));
        }
        Ok(())
    }
    fn check_parent(s: &Session) -> Result<(), AppError> {
        let (_, id) = canonical_directory(
            s.target
                .parent()
                .ok_or_else(|| err("scope", "대상 부모가 없어요"))?,
        )?;
        if id != s.parent_identity || ident(&s.parent.metadata().map_err(AppError::io)?) != id {
            return Err(err("scope", "선택한 부모 폴더가 교체됐어요"));
        }
        Ok(())
    }
    // native picker 또는 합성 FS 시험만 호출해. renderer path 명령이 아니야.
    pub(crate) fn grant(
        &self,
        desktop: &DesktopState,
        document_id: &str,
        target: PathBuf,
    ) -> Result<ExportTicket, AppError> {
        let mut inner = self
            .core
            .inner
            .lock()
            .map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        // release_document와 같은 잠금 안에서 재확인해 해제 뒤 늦은 grant 삽입을 막아.
        let current = desktop.document_name(document_id)?;
        if inner
            .sessions
            .values()
            .filter(|s| matches!(s.status, Status::Granted | Status::Receiving))
            .count()
            >= MAX_REQUESTS
            || inner.sessions.len() >= MAX_REQUESTS + MAX_RETAINED
        {
            return Err(err("budget","사본 저장이 너무 많이 밀려 있어요. 진행 중인 저장이 끝난 뒤 다시 시도해 주세요"));
        }
        if !crate::files::savable_name(&target, &current) {
            return Err(err("scope", "지원하는 확장자나 지금 문서와 같은 확장자로 저장해 주세요"));
        }
        let name = target
            .file_name()
            .ok_or_else(|| err("scope", "대상 파일 이름이 없어요"))?;
        let display = name
            .to_str()
            .ok_or_else(|| err("scope", "표시할 수 없는 파일 이름이에요"))?
            .to_owned();
        let parent_path = target
            .parent()
            .ok_or_else(|| err("scope", "부모 폴더가 없어요"))?;
        let (_, parent_identity) = canonical_directory(parent_path)?;
        match fs::symlink_metadata(&target) {
            Ok(_) => return Err(target_exists()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(AppError::io(e)),
        }
        let mut o = OpenOptions::new();
        o.read(true);
        nofollow(&mut o);
        let parent = o.open(parent_path).map_err(AppError::io)?;
        if ident(&parent.metadata().map_err(AppError::io)?) != parent_identity {
            return Err(err("scope", "선택 중 부모 폴더가 바뀌었어요"));
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(AppError::io)?
            .as_nanos();
        let id = format!(
            "export-{:x}-{nonce:x}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let ticket = ExportTicket {
            request_id: id.clone(),
            target_name: display,
            target_path: target
                .to_str()
                .ok_or_else(|| err("scope", "표시할 수 없는 대상 경로예요"))?
                .into(),
        };
        let stage = self.core.cache.join(format!("{id}.stage"));
        let temp_name = format!(".noteweave-{id}.tmp");
        inner.sessions.insert(
            id,
            Session {
                owner: document_id.into(),
                ticket: ticket.clone(),
                parent,
                parent_identity,
                target,
                temp_name,
                request: None,
                status: Status::Granted,
                file: None,
                stage,
                artifacts: vec![],
                chunks: vec![],
                utf16: 0,
                bytes: 0,
                digest: Sha256::new(),
                published: None,
            },
        );
        Ok(ticket)
    }
    fn owner<'a>(inner: &'a mut Inner, doc: &str, id: &str) -> Result<&'a mut Session, AppError> {
        let s = inner
            .sessions
            .get_mut(id)
            .ok_or_else(|| err("scope", "알 수 없거나 최종 확인한 내보내기 요청이에요"))?;
        if s.owner != doc {
            return Err(err("scope", "다른 문서의 내보내기 요청이에요"));
        }
        Ok(s)
    }
    pub fn begin(&self, request: ExportRequest) -> Result<ExportBegin, AppError> {
        if request.edit_session_id.is_empty()
            || request.edit_session_id.len() > 80
            || !request
                .edit_session_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            || request.buffer_version > JS_MAX
            || request.expected_utf16_length > JS_MAX
        {
            return Err(err("protocol", "사본 저장 요청이 올바르지 않아요"));
        }
        let mut inner = self
            .core
            .inner
            .lock()
            .map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        let s = Self::owner(&mut inner, &request.document_id, &request.request_id)?;
        if s.request.as_ref().is_some_and(|r| r != &request) {
            return Err(err("protocol", "같은 요청에 다른 내용을 저장할 수 없어요"));
        }
        match &s.status {
            Status::Failed(e) => return Err(e.clone()),
            Status::Completed(done) => {
                return Ok(ExportBegin {
                    request_id: request.request_id,
                    next_sequence: s.chunks.len() as u64,
                    completed: Some(done.clone()),
                })
            }
            Status::Receiving => {
                return Ok(ExportBegin {
                    request_id: request.request_id,
                    next_sequence: s.chunks.len() as u64,
                    completed: None,
                })
            }
            Status::Granted => {}
        }
        self.cache(&mut inner)?;
        let s = Self::owner(&mut inner, &request.document_id, &request.request_id)?;
        Self::check_parent(s)?;
        for (n, entry) in fs::read_dir(&self.core.cache)
            .map_err(AppError::io)?
            .enumerate()
        {
            entry.map_err(AppError::io)?;
            if n >= MAX_ARTIFACTS - 2 {
                return Err(AppError::new(
                    "budget",
                    format!(
                        "남겨 둔 임시 사본이 4,096개를 넘었어요. 이 폴더를 확인해 주세요: {}",
                        self.core.cache.display()
                    ),
                ));
            }
        }
        s.request = Some(request.clone());
        let result = (|| {
            let file = new_file(&s.stage)?;
            s.file = Some(file);
            let manifest = s.stage.with_extension("request.json");
            let raw=serde_json::to_vec(&serde_json::json!({"schemaVersion":1,"status":"receiving","request":request,"targetPath":s.ticket.target_path})).map_err(AppError::io)?;
            let mut f = new_file(&manifest)?;
            f.write_all(&raw)
                .and_then(|_| f.sync_all())
                .map_err(AppError::io)?;
            s.artifacts
                .push((manifest, Stamp::of(&f.metadata().map_err(AppError::io)?)?));
            File::open(&self.core.cache)
                .and_then(|f| f.sync_all())
                .map_err(AppError::io)
        })();
        if let Err(e) = result {
            s.status = Status::Failed(e.clone());
            s.file.take();
            return Err(e);
        }
        s.status = Status::Receiving;
        Ok(ExportBegin {
            request_id: request.request_id,
            next_sequence: 0,
            completed: None,
        })
    }
    pub fn chunk(&self, doc: &str, id: &str, sequence: u64, text: &str) -> Result<(), AppError> {
        let mut inner = self
            .core
            .inner
            .lock()
            .map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        {
            let s = Self::owner(&mut inner, doc, id)?;
            if matches!(s.status, Status::Completed(_)) {
                if text.is_empty() || text.len() > CHUNK_BYTES || sequence >= s.chunks.len() as u64
                {
                    return Err(err("protocol", "저장할 내용을 받은 순서나 크기가 달라요"));
                }
                let hash: [u8; 32] = Sha256::digest(text.as_bytes()).into();
                return if s.chunks[sequence as usize] == hash {
                    Ok(())
                } else {
                    Err(err("protocol", "저장할 내용이 중간에 달라졌어요"))
                };
            }
        }
        self.cache(&mut inner)?;
        let s = Self::owner(&mut inner, doc, id)?;
        match &s.status {
            Status::Failed(e) => return Err(e.clone()),
            Status::Granted => return Err(err("protocol", "사본 저장을 먼저 시작해 주세요")),
            _ => {}
        }
        if text.is_empty() || text.len() > CHUNK_BYTES {
            return Err(err(
                "protocol",
                "저장할 내용이 비었거나 한 번에 보낼 크기를 넘었어요",
            ));
        }
        let hash: [u8; 32] = Sha256::digest(text.as_bytes()).into();
        if sequence < s.chunks.len() as u64 {
            return if s.chunks[sequence as usize] == hash {
                Ok(())
            } else {
                Err(err("protocol", "저장할 내용이 중간에 달라졌어요"))
            };
        }
        if !matches!(s.status, Status::Receiving)
            || sequence != s.chunks.len() as u64
            || text.is_empty()
            || text.len() > CHUNK_BYTES
            || s.chunks.len() >= MAX_CHUNKS
        {
            return Err(err(
                "protocol",
                "저장할 내용을 받은 순서나 크기가 달라요",
            ));
        }
        let n = text.encode_utf16().count() as u64;
        if s.utf16
            .checked_add(n)
            .is_none_or(|v| v > s.request.as_ref().unwrap().expected_utf16_length)
        {
            return Err(err("protocol", "저장할 내용이 알려 준 길이보다 길어요"));
        }
        let result = (|| {
            #[cfg(test)]
            if *self.core.fault.lock().unwrap() == Some("partial-write") {
                s.file
                    .as_mut()
                    .unwrap()
                    .write_all(&text.as_bytes()[..text.len() / 2])
                    .map_err(AppError::io)?;
                s.file
                    .as_ref()
                    .unwrap()
                    .sync_all()
                    .map_err(AppError::io)?;
                return Err(err("io", "합성 부분 쓰기 실패; snapshot과 원본을 유지해요"));
            }
            s.file
                .as_mut()
                .unwrap()
                .write_all(text.as_bytes())
                .map_err(AppError::write_io)
        })();
        if let Err(e) = result {
            s.status = Status::Failed(e.clone());
            s.file.take();
            return Err(e);
        }
        s.digest.update(text.as_bytes());
        s.utf16 += n;
        s.bytes += text.len() as u64;
        s.chunks.push(hash);
        Ok(())
    }
    pub(crate) fn commit_snapshot(&self, desktop: &DesktopState, doc: &str, id: &str) -> Result<ExportSaved, AppError> {
        self.commit_mode(desktop, doc, id, false)
    }
    pub fn commit(&self, desktop: &DesktopState, doc: &str, id: &str) -> Result<ExportSaved, AppError> {
        self.commit_mode(desktop, doc, id, true)
    }
    fn commit_mode(
        &self,
        desktop: &DesktopState,
        doc: &str,
        id: &str,
        open: bool,
    ) -> Result<ExportSaved, AppError> {
        let mut inner = self
            .core
            .inner
            .lock()
            .map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        let s = Self::owner(&mut inner, doc, id)?;
        match &s.status {
            Status::Completed(done) => return Ok(done.clone()),
            Status::Failed(e) => return Err(e.clone()),
            Status::Granted => return Err(err("protocol", "저장할 내용을 아직 다 받지 못했어요")),
            Status::Receiving => {}
        }
        self.cache(&mut inner)?;
        let s = Self::owner(&mut inner, doc, id)?;
        let result = self.commit_receiving(desktop, s, open);
        match result {
            Ok(done) => {
                s.file.take();
                s.status = Status::Completed(done.clone());
                Ok(done)
            }
            Err(e) => {
                s.file.take();
                s.status = Status::Failed(e.clone());
                Err(e)
            }
        }
    }
    fn commit_receiving(
        &self,
        desktop: &DesktopState,
        s: &mut Session,
        open: bool,
    ) -> Result<ExportSaved, AppError> {
        let request = s.request.as_ref().unwrap();
        if s.utf16 != request.expected_utf16_length {
            return Err(err("protocol", "저장할 내용이 알려 준 길이보다 짧아요"));
        }
        Self::check_parent(s)?;
        let file = s
            .file
            .as_mut()
            .ok_or_else(|| err("io", "저장할 임시 파일이 없어요"))?;
        file.sync_all().map_err(AppError::io)?;
        let stage = fingerprint(&s.stage, s.bytes)?;
        let expected: [u8; 32] = s.digest.clone().finalize().into();
        if stage.hash != expected
            || stage.stamp.len != s.bytes
            || Stamp::of(&file.metadata().map_err(AppError::io)?)? != stage.stamp
        {
            return Err(err("conflict", "임시 파일이 저장할 내용과 달라요"));
        }
        let mut temp = Temp {
            file: sibling(&s.parent, &s.temp_name).map_err(AppError::write_io)?,
            parent: &s.parent,
            name: &s.temp_name,
        };
        file.rewind().map_err(AppError::io)?;
        let mut buf = vec![0; 1024 * 1024];
        let mut limited = Read::by_ref(file).take(s.bytes.saturating_add(1));
        let mut copied = 0u64;
        loop {
            let n = limited.read(&mut buf).map_err(AppError::io)?;
            if n == 0 {
                break;
            }
            temp.file.write_all(&buf[..n]).map_err(AppError::write_io)?;
            copied += n as u64;
        }
        if copied != s.bytes {
            return Err(err(
                "conflict",
                "복사하는 동안 길이가 달라져서 저장하지 않았어요",
            ));
        }
        temp.file.sync_all().map_err(AppError::write_io)?;
        let temp_path = s.target.parent().unwrap().join(&s.temp_name);
        Self::check_parent(s)?;
        let verified = fingerprint(&temp_path, s.bytes)?;
        if verified.hash != expected
            || verified.stamp.len != s.bytes
            || Stamp::of(&temp.file.metadata().map_err(AppError::io)?)? != verified.stamp
        {
            return Err(err("conflict", "저장할 폴더의 임시 파일을 확인하지 못했어요"));
        }
        #[cfg(test)]
        if *self.core.fault.lock().unwrap() == Some("before-publish") {
            return Err(err("io", "합성 공개 전 실패; snapshot을 유지해요"));
        }
        Self::check_parent(s)?;
        publish(&s.parent, &s.temp_name, s.target.file_name().unwrap())?;
        // FAT는 이름을 바꾸면 파일 번호가 달라질 수 있어 공개한 뒤의 열린 파일과 비교해.
        let published = temp.file.metadata().ok().map(|m| ident(&m));
        drop(temp);
        #[cfg(test)]
        if *self.core.fault.lock().unwrap() == Some("external-after-publish") {
            let path = s.target.clone();
            std::thread::spawn(move || fs::write(path, b"external changed").unwrap())
                .join()
                .unwrap();
        }
        let mut warning = None;
        let mut open_error = None;
        let mut ticket = None;
        if let Err(e) = s.parent.sync_all() {
            warning = Some(format!(
                "새 파일 공개 뒤 폴더 동기화 실패; 파일은 이미 생겼고 저장하려던 내용의 사본도 남겼어요({STALE_COPY_NOTICE}): {e}"
            ));
        }
        match Self::check_parent(s).and_then(|_| fingerprint(&s.target, s.bytes)) {
            Ok(fp)
                if fp.hash == expected
                    && fp.stamp.len == s.bytes
                    && Some((fp.stamp.dev, fp.stamp.ino)) == published =>
            {
                s.published = Some(fp)
            }
            _ => {
                warning = Some(
                    format!("새 파일 공개 뒤 현재 경로/본문을 재검증하지 못했어요; 저장하려던 내용의 사본도 남겼어요({STALE_COPY_NOTICE})"),
                );
                open_error = Some("공개 후 대상 변경 가능성으로 자동 열기를 하지 않았어요".into());
            }
        }
        s.artifacts.push((s.stage.clone(), stage.stamp));
        #[cfg(test)]
        if *self.core.fault.lock().unwrap() == Some("after-publish") {
            warning = Some("합성 공개 후 폴더 동기화 확인 필요; snapshot을 유지해요".into());
        }
        if warning.is_some() && open_error.is_none() {
            open_error =
                Some("파일은 공개됐지만 내구성 확인이 필요해 자동 열기를 하지 않았어요".into());
        }
        if open && open_error.is_none() {
            let opened = (|| {
                #[cfg(test)]
                if *self.core.fault.lock().unwrap() == Some("open") {
                    return Err(err("io", "합성 자동 열기 실패"));
                }
                let q = desktop.enqueue_open(s.target.clone())?;
                match desktop.open_pending(&q.request_id) {
                    Ok(t) => Ok(t),
                    Err(e) => {
                        let _ = desktop.dismiss(&q.request_id);
                        Err(e)
                    }
                }
            })();
            match opened {
                Ok(t) => ticket = Some(t),
                Err(e) => {
                    open_error = Some(format!(
                        "파일 저장은 성공했지만 자동 열기에 실패했어요: {}",
                        e.message
                    ))
                }
            }
        }
        Ok(ExportSaved {
            request_id: request.request_id.clone(),
            saved_buffer_version: request.buffer_version,
            bytes: s.bytes,
            target_name: s.ticket.target_name.clone(),
            target_path: s.ticket.target_path.clone(),
            ticket,
            open_error,
            warning,
        })
    }
    pub fn cancel(&self, doc: &str, id: &str) -> Result<(), AppError> {
        let mut inner = self
            .core
            .inner
            .lock()
            .map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        {
            let s = Self::owner(&mut inner, doc, id)?;
            if matches!(s.status, Status::Completed(_)) {
                return Err(err("protocol", "성공한 내보내기는 ack로 최종 확인해 주세요"));
            }
        }
        let mut s = inner.sessions.remove(id).unwrap();
        let sync = s.file.as_ref().map(|f| f.sync_all()).transpose();
        s.file.take();
        let preserved = fs::symlink_metadata(&s.stage).is_ok() || !s.artifacts.is_empty();
        if preserved || sync.is_err() {
            return Err(AppError::new("cancel_preserved",format!("저장은 취소했고 저장하려던 내용의 사본은 남겼어요(일부만 있을 수 있고 {STALE_COPY_NOTICE}): {}",s.stage.display())));
        }
        Ok(())
    }
    /// TargetState의 확정된 부분 성공만 호출해. 파일·stage·receipt는 삭제하지 않아.
    pub(crate) fn abandon_completed(&self, doc: &str, id: &str, version: u64) -> Result<(), AppError> {
        let mut inner = self.core.inner.lock().map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        let s = Self::owner(&mut inner, doc, id)?;
        if !matches!(&s.status, Status::Completed(done) if done.saved_buffer_version == version) {
            return Err(err("protocol", "확정된 내보내기 완료 버전만 보존 종료할 수 있어요"));
        }
        inner.sessions.remove(id);
        Ok(())
    }
    pub fn ack(&self, doc: &str, id: &str, version: u64) -> Result<(), AppError> {
        let mut inner = self
            .core
            .inner
            .lock()
            .map_err(|_| err("io", "내보내기 잠금이 손상됐어요"))?;
        {
            let s = Self::owner(&mut inner, doc, id)?;
            match &s.status {
                Status::Completed(done) if done.saved_buffer_version == version => {}
                _ => {
                    return Err(err(
                        "protocol",
                        "성공한 내보내기 receipt/버전만 최종 확인할 수 있어요",
                    ))
                }
            }
        }
        let cleanup = (|| {
            self.cache(&mut inner)?;
            let s = Self::owner(&mut inner, doc, id)?;
            let Status::Completed(done) = &s.status else {
                unreachable!()
            };
            if done.warning.is_some() {
                return Err(err(
                    "ack_cleanup",
                    "저장한 뒤 확인할 점이 있어서 임시 사본을 남겨 뒀어요",
                ));
            }
            Self::check_parent(s)?;
            let old = s
                .published
                .as_ref()
                .ok_or_else(|| err("ack_cleanup", "저장한 파일을 확인하지 못해서 임시 사본을 남겨 뒀어요"))?;
            let now = fingerprint(&s.target, old.stamp.len)?;
            if old.hash != now.hash {
                return Err(err("ack_cleanup", "저장한 파일이 바뀌어서 임시 사본을 남겨 뒀어요"));
            }
            for (path, stamp) in &s.artifacts {
                if &Stamp::of(&fs::symlink_metadata(path).map_err(AppError::io)?)? != stamp {
                    return Err(err("ack_cleanup", "복구 artifact가 바뀌어 유지했어요"));
                }
            }
            for (path, stamp) in &s.artifacts {
                if &Stamp::of(&fs::symlink_metadata(path).map_err(AppError::io)?)? != stamp {
                    return Err(err("ack_cleanup", "정리 직전 artifact가 바뀌었어요"));
                }
                fs::remove_file(path).map_err(AppError::io)?;
            }
            File::open(&self.core.cache)
                .and_then(|f| f.sync_all())
                .map_err(AppError::io)
        })();
        inner.sessions.remove(id);
        cleanup.map_err(|e| {
            AppError::new(
                "ack_cleanup",
                format!(
                    "파일 저장은 이미 성공했고 요청 수명은 종료됐어요; 정리 경고: {}. 남은 사본은 {STALE_COPY_NOTICE}",
                    e.message
                ),
            )
        })
    }
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_export_pick(
    app: tauri::AppHandle,
    state: tauri::State<'_, ExportsState>,
    desktop: tauri::State<'_, DesktopState>,
    recovery: tauri::State<'_, RecoveryState>,
    document_id: String,
) -> Result<Option<ExportTicket>, AppError> {
    let file_name = copy_file_name(&target_file_name(desktop.inner(), recovery.inner(), &document_id)?);
    let (send, recv) = std::sync::mpsc::channel();
    let mut dialog = app.dialog().file();
    if let Some(extensions) = dialog_extensions(&file_name) {
        dialog = dialog.add_filter(crate::files::SAVE_FILTER_NAME, &extensions.iter().map(String::as_str).collect::<Vec<_>>());
    }
    dialog
        .set_file_name(file_name)
        .save_file(move |file| {
            let _ = send.send(file);
        });
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || match recv.recv().map_err(AppError::io)? {
        None => Ok(None),
        Some(p) => s
            .grant(&d, &document_id, picked_save_path(p.into_path().map_err(AppError::io)?)?)
            .map(Some),
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_export_begin(
    state: tauri::State<'_, ExportsState>,
    request: ExportRequest,
) -> Result<ExportBegin, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.begin(request))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_export_chunk(
    state: tauri::State<'_, ExportsState>,
    document_id: String,
    request_id: String,
    sequence: u64,
    text: String,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        s.chunk(&document_id, &request_id, sequence, &text)
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_export_commit(
    state: tauri::State<'_, ExportsState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
) -> Result<ExportSaved, AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.commit(&d, &document_id, &request_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_export_cancel(
    state: tauri::State<'_, ExportsState>,
    document_id: String,
    request_id: String,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.cancel(&document_id, &request_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_export_ack(
    state: tauri::State<'_, ExportsState>,
    document_id: String,
    request_id: String,
    saved_buffer_version: u64,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        s.ack(&document_id, &request_id, saved_buffer_version)
    })
    .await
    .map_err(AppError::io)?
}
#[cfg(test)]
#[path = "exports_tests.rs"]
mod tests;
