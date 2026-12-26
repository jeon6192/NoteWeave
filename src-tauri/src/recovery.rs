//! 원본과 분리한 복구 snapshot. manifest CAS 이전에는 마지막 정상 본문을 바꾸지 않아.
use crate::{
    desktop::{DesktopReadTicket, DesktopState},
    files::AppError,
    state_store::{RawSnapshot, StateStore},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    ffi::CString,
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Write},
    os::fd::{AsRawFd, FromRawFd},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};
const ACTIVE: usize = 8;
const RECORDS: usize = 256;
const WATERMARKS: usize = 1024;
const ARTIFACTS: usize = 4096;
/// 목록 파일이 없는데 본문이 있던 때를 수정 시각으로 남겨. 그때 있던 본문은 정리하지 않아.
const UNLISTED: &str = "unlisted-bodies";
const TOTAL: u64 = 2 * 1024 * 1024 * 1024;
const JS: u64 = (1u64 << 53) - 1;
#[cfg(target_os = "macos")]
const NOFOLLOW: i32 = 0x100;
#[cfg(not(target_os = "macos"))]
const NOFOLLOW: i32 = 0x20000;
static NEXT: AtomicU64 = AtomicU64::new(1);
fn nonce() -> String {
    format!(
        "{}-{}-{}",
        std::process::id(),
        now(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|x| x.as_millis() as u64)
        .unwrap_or(0)
}
fn err(k: &str, m: &str) -> AppError {
    AppError::new(k, m)
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryRecord {
    #[serde(default, skip_serializing_if="Option::is_none")]
    pub source_kind: Option<String>,
    #[serde(default, skip_serializing_if="Option::is_none")]
    pub document_kind: Option<String>,
    pub recovery_id: String,
    pub source_name: String,
    pub source_path: String,
    pub source_revision: String,
    pub edit_session_id: String,
    pub buffer_version: u64,
    pub bytes: u64,
    pub updated_at_ms: u64,
    /// 본문이 없거나 길이·hash가 달라서 다시 열 수 없는 기록이야.
    /// 목록 응답에만 붙여. manifest에는 쓰지 않아서 이전 버전도 같은 파일을 읽어.
    #[serde(skip_deserializing, skip_serializing_if = "std::ops::Not::not")]
    pub damaged: bool,
    /// 권한 오류처럼 지금만 못 읽었을 수 있는 기록이야. 본문이 남아 있을 수 있어서 삭제를 권하면 안 돼.
    #[serde(skip_deserializing, skip_serializing_if = "std::ops::Not::not")]
    pub unreadable: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryRequest {
    pub request_id: String,
    pub document_id: String,
    pub edit_session_id: String,
    pub buffer_version: u64,
    pub expected_utf16_length: u64,
    pub source_revision: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStored {
    pub request_id: String,
    pub stored_buffer_version: u64,
    pub record: RecoveryRecord,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryBegin {
    pub request_id: String,
    pub next_sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed: Option<RecoveryStored>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryOpen {
    pub record: RecoveryRecord,
    pub ticket: DesktopReadTicket,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Stamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}
impl Stamp {
    fn of(m: &Metadata) -> Result<Self, AppError> {
        if !m.is_file() || m.nlink() != 1 || m.file_type().is_symlink() || m.mode() & 0o777 != 0o600
        {
            return Err(err(
                "scope",
                "복구 본문은 0600 단일 링크 일반 파일이어야 해요",
            ));
        }
        Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
            len: m.len(),
            mtime: (m.mtime(), m.mtime_nsec()),
            ctime: (m.ctime(), m.ctime_nsec()),
        })
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    record: RecoveryRecord,
    body: String,
    stamp: Stamp,
    hash: [u8; 32],
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema: u32,
    entries: Vec<Entry>,
    watermarks: Vec<Watermark>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Watermark {
    source_path: String,
    edit_session_id: String,
    version: u64,
}
struct Pin {
    entry: Entry,
    _file: File,
}
struct Session {
    request: RecoveryRequest,
    had_previous: bool,
    entry: Entry,
    file: Option<File>,
    chunks: Vec<[u8; 32]>,
    utf16: u64,
    bytes: u64,
    digest: Sha256,
    result: Option<RecoveryStored>,
    failed: bool,
}
struct Inner {
    sessions: HashMap<String, Session>,
    pins: HashMap<String, Pin>,
    retired: Vec<Entry>,
    swept: bool,
}
struct Core {
    root: PathBuf,
    store: StateStore,
    root_identity: OnceLock<(u64, u64, u32)>,
    manifest_seen: OnceLock<()>,
    inner: Mutex<Inner>,
    #[cfg(test)]
    fault: Mutex<Option<&'static str>>,
}
#[derive(Clone)]
pub struct RecoveryState {
    core: Arc<Core>,
}
fn text_ok(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && !s.contains('\0')
}
fn family(e: &Entry, path: &str, session: &str) -> bool {
    e.record.source_path == path && e.record.edit_session_id == session
}
fn body_name_valid(name: &str) -> bool {
    name.len() <= 160
        && name
            .strip_prefix("body-")
            .and_then(|s| s.strip_suffix(".md"))
            .is_some_and(|s| {
                !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            })
}
// 본문 생성/열기/정리는 검증한 부모 FD에 고정해 부모 경로 재해석을 피해.
fn body_open(parent: &File, name: &str, create: bool) -> Result<File, AppError> {
    unsafe extern "C" {
        fn openat(fd: i32, path: *const std::ffi::c_char, flags: i32, ...) -> i32;
    }
    if !body_name_valid(name) {
        return Err(err("scope", "복구 내부 파일 이름이 잘못됐어요"));
    }
    let name = CString::new(name).map_err(AppError::io)?;
    #[cfg(target_os = "macos")]
    let flags = 0x100 | 0x4 | 0x01000000 | if create { 0x2 | 0x200 | 0x800 } else { 0 };
    #[cfg(target_os = "linux")]
    let flags = 0x20000 | 0x800 | 0x80000 | if create { 0x2 | 0x40 | 0x80 } else { 0 };
    let fd = unsafe { openat(parent.as_raw_fd(), name.as_ptr(), flags, 0o600u32) };
    if fd < 0 {
        let failure = std::io::Error::last_os_error();
        return Err(if failure.kind() == std::io::ErrorKind::NotFound {
            err("missing", "복구 본문 파일이 없어요")
        } else {
            AppError::io(failure)
        });
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
/// 이미 없는 본문은 지워진 것으로 봐.
fn body_unlink(parent: &File, name: &str) -> Result<(), AppError> {
    unsafe extern "C" {
        fn unlinkat(fd: i32, path: *const std::ffi::c_char, flags: i32) -> i32;
    }
    let name = CString::new(name).map_err(AppError::io)?;
    if unsafe { unlinkat(parent.as_raw_fd(), name.as_ptr(), 0) } != 0 {
        let failure = std::io::Error::last_os_error();
        if failure.kind() != std::io::ErrorKind::NotFound {
            return Err(AppError::io(failure));
        }
    }
    Ok(())
}
impl RecoveryState {
    pub fn new(root: PathBuf) -> Self {
        Self {
            core: Arc::new(Core {
                store: StateStore::new(root.join("manifest.json"), 1024 * 1024),
                root,
                root_identity: OnceLock::new(),
                manifest_seen: OnceLock::new(),
                inner: Mutex::new(Inner {
                    sessions: HashMap::new(),
                    pins: HashMap::new(),
                    retired: Vec::new(),
                    swept: false,
                }),
                #[cfg(test)]
                fault: Mutex::new(None),
            }),
        }
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>, AppError> {
        self.core
            .inner
            .lock()
            .map_err(|_| err("io", "복구 상태 잠금 오류예요"))
    }
    /// host가 문서 해제를 성공한 뒤 호출해. 쓰다 만 본문만 지우고 마지막 정상 기록은 삭제하지 않아.
    pub(crate) fn release_document(&self, doc: &str) -> Result<usize, AppError> {
        let mut inner = self.lock()?;
        let ids = inner
            .sessions
            .iter()
            .filter(|(_, session)| session.request.document_id == doc)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        inner.pins.remove(doc);
        for id in &ids {
            if let Some(session) = inner.sessions.remove(id) {
                // 못 지운 부분 파일은 다음 실행의 정리에서 다시 봐.
                let _ = self.remove_partial(&session);
            }
        }
        Ok(ids.len())
    }
    /// 확정하지 못한 요청의 본문을 지워. 교체 결과가 불확정이면 manifest가 이미 가리킬 수 있어서 먼저 확인해.
    fn remove_partial(&self, session: &Session) -> Result<(), AppError> {
        if session.result.is_some() {
            return Ok(());
        }
        let body = &session.entry.body;
        if self.load()?.1.entries.iter().any(|e| &e.body == body) {
            return Err(err("scope", "기록 목록이 가리키는 본문이에요"));
        }
        body_unlink(&self.directory_fd()?, body)
    }
    /// 목록에서 뺀 기록의 본문을 지워. 손상된 본문도 지우고, 열어 둔 본문은 닫힌 뒤에 정리해.
    fn remove_body(&self, i: &mut Inner, e: Entry) {
        let pinned = i.pins.values().any(|p| p.entry.body == e.body);
        let removed = !pinned
            && self.directory_fd().is_ok_and(|dir| {
                let guard = body_open(&dir, &e.body, false);
                let in_use = guard.as_ref().is_ok_and(|f| f.try_lock().is_err());
                !in_use && body_unlink(&dir, &e.body).is_ok()
            });
        if !removed {
            i.retired.push(e);
        }
    }
    /// 강제 종료로 남은 본문을 실행마다 한 번 정리해. 다른 실행이 쓰는 중일 수 있어서 하루 지난 것만 지워.
    /// 목록 파일이 없으면 어떤 본문이 필요한지 알 수 없어서 하나도 지우지 않아.
    fn sweep(&self, i: &mut Inner, raw: &RawSnapshot, m: &Manifest) {
        if std::mem::replace(&mut i.swept, true) {
            return;
        }
        let (Ok(dir), Ok(items)) = (self.directory_fd(), fs::read_dir(&self.core.root)) else {
            return;
        };
        let mut known: HashSet<&str> = m.entries.iter().map(|e| e.body.as_str()).collect();
        known.extend(i.pins.values().map(|p| p.entry.body.as_str()));
        known.extend(i.sessions.values().map(|s| s.entry.body.as_str()));
        known.extend(i.retired.iter().map(|e| e.body.as_str()));
        let marker = self.core.root.join(UNLISTED);
        if raw.bytes.is_none() {
            // 새 목록이 생긴 뒤의 실행이 이 본문들을 남은 찌꺼기로 보지 않게 해.
            if items.flatten().any(|x| x.file_name().to_str().is_some_and(body_name_valid)) {
                let marked = OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(false)
                    .mode(0o600)
                    .custom_flags(NOFOLLOW)
                    .open(marker)
                    .and_then(|f| f.set_modified(SystemTime::now()).and_then(|_| f.sync_all()));
                if let Err(e) = marked {
                    eprintln!("목록 없는 복구 본문 표시 실패: {e}");
                }
            }
            return;
        }
        let unlisted = match fs::symlink_metadata(marker).and_then(|x| x.modified()) {
            Ok(at) => Some(at),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return,
        };
        for item in items.flatten().take(ARTIFACTS * 2) {
            let name = item.file_name();
            let Some(name) = name.to_str().filter(|n| body_name_valid(n) && !known.contains(n)) else {
                continue;
            };
            let Ok(file) = body_open(&dir, name, false) else { continue };
            let old = file.metadata().is_ok_and(|x| {
                x.is_file()
                    && x.nlink() == 1
                    && x.modified()
                        .ok()
                        .filter(|t| unlisted.is_none_or(|at| *t > at))
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|age| age.as_secs() > 24 * 60 * 60)
            });
            if old && file.try_lock().is_ok() {
                let _ = body_unlink(&dir, name);
            }
        }
    }
    fn directory(&self) -> Result<(u64, u64), AppError> {
        if self.core.root_identity.get().is_none() {
            self.core.store.prepare_directory()?;
        }
        // 이미 시작한 서비스는 사라진 root를 재생성하거나 교체 폴더를 빈 정상 상태로 보지 않아.
        let mut cursor = PathBuf::new();
        for component in self.core.root.components() {
            cursor.push(component.as_os_str());
            let m = fs::symlink_metadata(&cursor).map_err(|e| {
                AppError::new(
                    "scope",
                    format!("복구 서비스 폴더가 사라졌거나 접근할 수 없어요: {e}"),
                )
            })?;
            if !m.is_dir() || m.file_type().is_symlink() {
                return Err(err("scope", "복구 부모 symlink/교체를 거부했어요"));
            }
        }
        let m = fs::symlink_metadata(&self.core.root).map_err(AppError::io)?;
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        if !m.is_dir()
            || m.file_type().is_symlink()
            || m.mode() & 0o077 != 0
            || m.uid() != unsafe { geteuid() }
            || fs::canonicalize(&self.core.root).map_err(AppError::io)? != self.core.root
        {
            return Err(err(
                "scope",
                "복구 폴더는 사용자 소유 private 0700이어야 해요",
            ));
        }
        let identity = (m.dev(), m.ino(), m.uid());
        let pinned = self.core.root_identity.get_or_init(|| identity);
        if *pinned != identity {
            return Err(err(
                "scope",
                "실행하는 동안 복구 폴더가 다른 것으로 바뀌었어요. 기존 자료는 그대로예요",
            ));
        }
        Ok((m.dev(), m.ino()))
    }
    fn check_directory(&self, id: (u64, u64)) -> Result<(), AppError> {
        if self.directory()? != id {
            return Err(err("scope", "복구 폴더가 교체됐어요"));
        }
        Ok(())
    }
    fn directory_fd(&self) -> Result<File, AppError> {
        let id = self.directory()?;
        #[cfg(target_os = "macos")]
        let flags = NOFOLLOW | 0x00100000 | 0x4 | 0x01000000;
        #[cfg(target_os = "linux")]
        let flags = NOFOLLOW | 0x10000 | 0x800 | 0x80000;
        let f = OpenOptions::new()
            .read(true)
            .custom_flags(flags)
            .open(&self.core.root)
            .map_err(AppError::io)?;
        let m = f.metadata().map_err(AppError::io)?;
        if !m.is_dir() || (m.dev(), m.ino()) != id {
            return Err(err("scope", "복구 폴더가 바뀌었어요"));
        }
        self.check_directory(id)?;
        Ok(f)
    }
    fn load(&self) -> Result<(RawSnapshot, Manifest), AppError> {
        let identity = self.directory()?;
        let raw = self.core.store.load_existing()?;
        self.check_directory(identity)?;
        if raw.bytes.is_some() {
            self.core.manifest_seen.get_or_init(|| ());
        } else if self.core.manifest_seen.get().is_some() {
            return Err(err(
                "scope",
                "복구 목록 파일이 사라졌어요. 남은 자료는 지우지 않았어요",
            ));
        }
        let m: Manifest = match &raw.bytes {
            Some(b) => serde_json::from_slice(b)
                .map_err(|_| err("metadata", "복구 정보가 손상됐어요. 파일은 그대로 뒀어요"))?,
            None => Manifest {
                schema: 1,
                entries: Vec::new(),
                watermarks: Vec::new(),
            },
        };
        self.validate(&m)?;
        Ok((raw, m))
    }
    fn validate(&self, m: &Manifest) -> Result<(), AppError> {
        if m.schema != 1 || m.entries.len() > RECORDS || m.watermarks.len() > WATERMARKS {
            return Err(err("metadata", "복구 목록의 형식이 맞지 않아요"));
        }
        let mut marks = HashSet::new();
        for w in &m.watermarks {
            if !text_ok(&w.source_path, 16384)
                || !Path::new(&w.source_path).is_absolute()
                || !text_ok(&w.edit_session_id, 128)
                || w.version > JS
                || !marks.insert((&w.source_path, &w.edit_session_id))
            {
                return Err(err("metadata", "복구 버전 정보가 맞지 않아요"));
            }
        }
        let mut ids = HashSet::new();
        let mut bodies = HashSet::new();
        let mut families = HashSet::new();
        for e in &m.entries {
            let r = &e.record;
            if !text_ok(&r.recovery_id, 128)
                || !r
                    .recovery_id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
                || r.source_kind.as_deref().is_some_and(|k|!matches!(k,"untitled"|"appNote"|"external"|"recovery"))
                || r.document_kind.as_deref().is_some_and(|k|!matches!(k,"md"|"sql"|"txt"|"json"))
                || !text_ok(&r.source_name, 1024)
                || !text_ok(&r.source_path, 16384)
                || !Path::new(&r.source_path).is_absolute()
                || !text_ok(&r.source_revision, 4096)
                || !text_ok(&r.edit_session_id, 128)
                || r.buffer_version > JS
                || r.bytes > TOTAL
                || r.bytes != e.stamp.len
                || r.updated_at_ms > JS
                || !body_name_valid(&e.body)
                || !ids.insert(&r.recovery_id)
                || !bodies.insert(&e.body)
                || !families.insert((&r.source_path, &r.edit_session_id))
            {
                return Err(err("metadata", "복구 정보의 형식이 맞지 않아요"));
            }
        }
        Ok(())
    }
    fn write_manifest(&self, token: &RawSnapshot, m: &Manifest) -> Result<(), AppError> {
        self.validate(m)?;
        let raw = serde_json::to_vec(m).map_err(AppError::io)?;
        let result = self.core.store.compare_update(token, &raw);
        if result.is_ok()
            || result
                .as_ref()
                .is_err_and(|e| e.kind == "state_store_uncertain")
        {
            self.core.manifest_seen.get_or_init(|| ());
        }
        result?;
        Ok(())
    }
    /// 저장된 길이와 hash로 판정하고, 이번에 읽은 파일의 세대를 돌려줘.
    /// 장치 번호·inode는 재부팅이나 백업 복원으로 바뀌어서 저장된 값과 비교하지 않아.
    fn fingerprint(&self, e: &Entry) -> Result<Stamp, AppError> {
        let pin = self.directory()?;
        let dir = self.directory_fd()?;
        let mut f = body_open(&dir, &e.body, false)?;
        let before = Stamp::of(&f.metadata().map_err(AppError::io)?)?;
        if before.len != e.record.bytes {
            return Err(err("damaged", "복구 본문 길이가 달라요"));
        }
        let mut digest = Sha256::new();
        let mut buf = [0u8; 65536];
        let mut count = 0u64;
        loop {
            let n = Read::by_ref(&mut f)
                .take(e.record.bytes.saturating_sub(count) + 1)
                .read(&mut buf)
                .map_err(AppError::io)?;
            if n == 0 {
                break;
            }
            count += n as u64;
            if count > e.record.bytes {
                return Err(err("conflict", "복구 본문 길이가 달라요"));
            }
            digest.update(&buf[..n]);
        }
        if count != e.record.bytes
            || Stamp::of(&f.metadata().map_err(AppError::io)?)? != before
            || Stamp::of(
                &body_open(&dir, &e.body, false)?
                    .metadata()
                    .map_err(AppError::io)?,
            )? != before
        {
            return Err(err("conflict", "읽는 동안 복구 사본이 바뀌었어요"));
        }
        self.check_directory(pin)?;
        let hash: [u8; 32] = digest.finalize().into();
        if hash != e.hash {
            return Err(err("damaged", "복구 본문 hash가 달라요"));
        }
        Ok(before)
    }
    fn budget(&self) -> Result<u64, AppError> {
        let mut bytes = 0u64;
        for (n, item) in fs::read_dir(&self.core.root)
            .map_err(AppError::io)?
            .enumerate()
        {
            if n >= ARTIFACTS {
                return Err(err(
                    "size",
                    "복구 자료가 4,096개를 넘어서 새로 만들지 않았어요. 기존 자료는 그대로예요",
                ));
            }
            let m = fs::symlink_metadata(item.map_err(AppError::io)?.path())
                .map_err(AppError::io)?;
            if !m.is_file() || m.file_type().is_symlink() || m.nlink() != 1 {
                return Err(err(
                    "scope",
                    "복구 폴더의 불명확한 항목을 보존하고 중단했어요",
                ));
            }
            bytes = bytes
                .checked_add(m.len())
                .ok_or_else(|| err("size", "복구 용량 계산 초과예요"))?;
        }
        if bytes > TOTAL {
            return Err(err("size", "복구 자료가 2GB를 넘어서 새로 만들지 않았어요. 기존 자료는 그대로예요"));
        }
        Ok(bytes)
    }
    fn collect(&self, i: &mut Inner, d: &DesktopState) -> Result<(), AppError> {
        let mut gone = Vec::new();
        for doc in i.pins.keys() {
            match d.registered_locator(doc) {
                Ok(_) => {}
                Err(e) if e.kind == "scope" => gone.push(doc.clone()),
                Err(e) => return Err(e),
            }
        }
        for doc in gone {
            i.pins.remove(&doc);
        }
        let pinned: HashSet<String> = i.pins.values().map(|p| p.entry.body.clone()).collect();
        let mut keep = Vec::new();
        let mut warning = None;
        for e in i.retired.drain(..) {
            if pinned.contains(&e.body) {
                keep.push(e);
                continue;
            }
            let dir = match self.directory_fd() {
                Ok(f) => f,
                Err(x) => {
                    keep.push(e);
                    warning = Some(x);
                    continue;
                }
            };
            let guard = match body_open(&dir, &e.body, false) {
                Ok(f) => f,
                Err(x) if x.kind == "missing" => continue,
                Err(x) => {
                    keep.push(e);
                    warning = Some(x);
                    continue;
                }
            };
            match guard.try_lock() {
                Ok(()) => {}
                Err(std::fs::TryLockError::WouldBlock) => {
                    keep.push(e);
                    continue;
                }
                Err(x) => {
                    keep.push(e);
                    warning = Some(AppError::new("io", format!("복구 정리 잠금 오류: {x}")));
                    continue;
                }
            }
            match self.fingerprint(&e).and_then(|read| {
                if Stamp::of(&guard.metadata().map_err(AppError::io)?)? != read {
                    return Err(err("conflict", "정리하는 동안 복구 폴더가 바뀌었어요"));
                }
                body_unlink(&dir, &e.body)
            }) {
                Ok(()) => {}
                Err(x) if x.kind == "missing" => {}
                Err(x) => {
                    // 내용이 바뀐 본문은 여기서 지우지 않고 한 번만 알린 뒤 놓아. 하루가 지나면 다음 실행의 sweep이 지워.
                    // 나머지 오류는 들고 있다가 다음 정리 때 다시 시도하고, 또 실패하면 다시 알려.
                    if x.kind != "damaged" {
                        keep.push(e);
                    }
                    warning = Some(x);
                }
            }
        }
        i.retired = keep;
        if let Some(e) = warning {
            return Err(AppError::new(
                "ack_cleanup",
                format!("새 복구 사본은 남겼지만 이전 사본을 정리하지 못했어요: {e}"),
            ));
        }
        Ok(())
    }
    pub fn begin(
        &self,
        d: &DesktopState,
        request: RecoveryRequest,
    ) -> Result<RecoveryBegin, AppError> {
        if !text_ok(&request.request_id, 128)
            || !text_ok(&request.document_id, 128)
            || !text_ok(&request.edit_session_id, 128)
            || !text_ok(&request.source_revision, 4096)
            || request.buffer_version > JS
            || request.expected_utf16_length > TOTAL
        {
            return Err(err("request", "복구 요청의 형식이나 크기가 맞지 않아요"));
        }
        let mut i = self.lock()?;
        if let Some(s) = i.sessions.get(&request.request_id) {
            if s.request != request {
                return Err(err("request", "요청 ID의 소유/내용이 달라요"));
            }
            if s.failed {
                return Err(err("io", "실패 요청 자료를 보존했어요; 새 요청이 필요해요"));
            }
            return Ok(RecoveryBegin {
                request_id: request.request_id,
                next_sequence: s.chunks.len() as u64,
                completed: s.result.clone(),
            });
        }
        let locator = d.registered_locator(&request.document_id)?;
        // 이전 본문 정리 실패로 새 복구 기록까지 막지 않아.
        let _ = self.collect(&mut i, d);
        if i.sessions.len() >= ACTIVE {
            return Err(err("busy", "복구 사본을 만드는 작업이 너무 많아요. 잠시 뒤 다시 시도해 주세요"));
        }
        let (raw, m) = self.load()?;
        self.sweep(&mut i, &raw, &m);
        let (source_path, source_name) = if let Some(p) = i.pins.get(&request.document_id) {
            (
                p.entry.record.source_path.clone(),
                p.entry.record.source_name.clone(),
            )
        } else {
            (
                locator
                    .to_str()
                    .ok_or_else(|| err("scope", "원본 설명 경로를 표시할 수 없어요"))?
                    .to_string(),
                locator
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or_else(|| err("scope", "원본 이름을 표시할 수 없어요"))?
                    .to_string(),
            )
        };
        if m.watermarks.iter().any(|w| {
            w.source_path == source_path
                && w.edit_session_id == request.edit_session_id
                && w.version >= request.buffer_version
        }) {
            return Err(err(
                "stale",
                "삭제한 복구 사본의 번호는 다시 쓸 수 없어요",
            ));
        }
        let source_name = if let Some(kind)=d.untitled_kind(&request.document_id)? {format!("제목 없는 문서.{}",kind)} else {source_name};
        let previous = m
            .entries
            .iter()
            .find(|e| family(e, &source_path, &request.edit_session_id));
        if previous.is_some_and(|e| e.record.buffer_version >= request.buffer_version) {
            return Err(err("stale", "이전/같은 버전은 최신 복구를 덮을 수 없어요"));
        }
        if previous.is_none() && m.entries.len() >= RECORDS {
            return Err(err("size", "복구 기록이 256개라 더 남길 수 없어요. 복구 목록에서 필요 없는 기록을 지워 주세요"));
        }
        let bytes = self.budget()?;
        if request.expected_utf16_length > TOTAL.saturating_sub(bytes) / 3 {
            return Err(err(
                "size",
                "복구 사본을 둘 용량이 부족해요",
            ));
        }
        let pin = self.directory()?;
        let generation = nonce();
        let had_previous = previous.is_some();
        let id = previous
            .map(|e| e.record.recovery_id.clone())
            .unwrap_or_else(|| generation.clone());
        let body = format!("body-{generation}.md");
        let dir = self.directory_fd()?;
        let file = body_open(&dir, &body, true)?;
        self.check_directory(pin)?;
        let stamp = Stamp::of(&file.metadata().map_err(AppError::io)?)?;
        // 이전 복구의 원본 확장자는 열기 허용 목록과 다를 수 있어. 본문 형식만 정규화해.
        let document_kind = i.pins.get(&request.document_id)
            .and_then(|p| p.entry.record.document_kind.clone())
            .unwrap_or_else(|| crate::files::kind_of(Path::new(&source_path)).unwrap_or("txt").into());
        let entry = Entry {
            record: RecoveryRecord {
                source_kind: i.pins.get(&request.document_id).and_then(|p|p.entry.record.source_kind.clone()).or(Some(d.source_kind(&request.document_id)?)),
                document_kind: Some(document_kind),
                recovery_id: id,
                source_path,
                source_name,
                source_revision: request.source_revision.clone(),
                edit_session_id: request.edit_session_id.clone(),
                buffer_version: request.buffer_version,
                bytes: 0,
                updated_at_ms: now(),
                damaged: false,
                unreadable: false,
            },
            body,
            stamp,
            hash: Sha256::digest([]).into(),
        };
        i.sessions.insert(
            request.request_id.clone(),
            Session {
                request: request.clone(),
                had_previous,
                entry,
                file: Some(file),
                chunks: Vec::new(),
                utf16: 0,
                bytes: 0,
                digest: Sha256::new(),
                result: None,
                failed: false,
            },
        );
        Ok(RecoveryBegin {
            request_id: request.request_id,
            next_sequence: 0,
            completed: None,
        })
    }
    fn owner<'a>(i: &'a mut Inner, doc: &str, id: &str) -> Result<&'a mut Session, AppError> {
        let s = i
            .sessions
            .get_mut(id)
            .ok_or_else(|| err("scope", "등록되지 않은 복구 요청이에요"))?;
        if s.request.document_id != doc {
            return Err(err("scope", "다른 문서의 복구 요청이에요"));
        }
        Ok(s)
    }
    pub fn chunk(&self, doc: &str, id: &str, sequence: u64, text: &str) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if s.failed || s.result.is_some() {
            return Err(err("request", "복구 수신이 끝난 요청이에요"));
        }
        if text.len() > 1024 * 1024 || sequence > 65535 {
            return Err(err("size", "복구할 내용이 한 번에 보낼 크기를 넘었어요"));
        }
        let hash: [u8; 32] = Sha256::digest(text.as_bytes()).into();
        if sequence < s.chunks.len() as u64 {
            return if s.chunks[sequence as usize] == hash {
                Ok(())
            } else {
                Err(err("request", "저장할 내용이 중간에 달라졌어요"))
            };
        }
        if sequence != s.chunks.len() as u64 {
            return Err(err("request", "복구할 내용을 받은 순서가 달라요"));
        }
        let units = text.encode_utf16().count() as u64;
        if s.utf16 + units > s.request.expected_utf16_length || s.bytes + text.len() as u64 > TOTAL
        {
            return Err(err("size", "복구 최종 길이/용량을 초과했어요"));
        }
        let result = (|| {
            if self.budget()?.saturating_add(text.len() as u64) > TOTAL {
                return Err(err("size", "복구 사본을 둘 용량이 부족해요"));
            }
            #[cfg(test)]
            if self.core.fault.lock().unwrap().take() == Some("partial") {
                s.file
                    .as_mut()
                    .unwrap()
                    .write_all(&text.as_bytes()[..text.len() / 2])
                    .map_err(AppError::io)?;
                return Err(err("io", "합성 부분쓰기 실패예요"));
            }
            s.file
                .as_mut()
                .ok_or_else(|| err("request", "복구 수신 FD가 없어요"))?
                .write_all(text.as_bytes())
                .map_err(AppError::io)
        })();
        if let Err(e) = result {
            s.failed = true;
            s.file.take();
            return Err(e);
        }
        s.digest.update(text.as_bytes());
        s.bytes += text.len() as u64;
        s.utf16 += units;
        s.chunks.push(hash);
        Ok(())
    }
    pub fn commit(&self, doc: &str, id: &str) -> Result<RecoveryStored, AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if let Some(done) = &s.result {
            return Ok(done.clone());
        }
        if s.failed {
            return Err(err("io", "실패/부분 자료를 보존했어요"));
        }
        let result = (|| {
            if s.utf16 != s.request.expected_utf16_length {
                return Err(err("request", "복구할 내용의 길이가 달라요"));
            }
            let f = s
                .file
                .as_mut()
                .ok_or_else(|| err("request", "복구 FD가 없어요"))?;
            f.sync_all().map_err(AppError::io)?;
            s.entry.stamp = Stamp::of(&f.metadata().map_err(AppError::io)?)?;
            s.entry.record.bytes = s.bytes;
            s.entry.hash = s.digest.clone().finalize().into();
            self.fingerprint(&s.entry)?;
            self.directory_fd()?.sync_all().map_err(AppError::io)?;
            // 다른 창이 그사이 기록했을 수 있어서 시작 때가 아니라 지금 읽은 목록에 더해.
            let (token, mut m) = self.load()?;
            if m.entries.iter().any(|e| {
                family(e, &s.entry.record.source_path, &s.request.edit_session_id)
                    && e.record.buffer_version >= s.request.buffer_version
            }) || m.watermarks.iter().any(|w| {
                w.source_path == s.entry.record.source_path
                    && w.edit_session_id == s.request.edit_session_id
                    && w.version >= s.request.buffer_version
            }) {
                return Err(err("stale", "더 최신 복구 기록이 있어요"));
            }
            let old = m
                .entries
                .iter()
                .find(|e| family(e, &s.entry.record.source_path, &s.request.edit_session_id))
                .cloned();
            if s.had_previous
                && !old
                    .as_ref()
                    .is_some_and(|e| e.record.recovery_id == s.entry.record.recovery_id)
            {
                return Err(err("stale", "기록하는 동안 삭제된 복구 기록이라 되살리지 않아요"));
            }
            m.entries
                .retain(|e| !family(e, &s.entry.record.source_path, &s.request.edit_session_id));
            m.entries.push(s.entry.clone());
            m.watermarks.retain(|w| {
                w.source_path != s.entry.record.source_path
                    || w.edit_session_id != s.request.edit_session_id
            });
            m.watermarks.push(Watermark {
                source_path: s.entry.record.source_path.clone(),
                edit_session_id: s.request.edit_session_id.clone(),
                version: s.request.buffer_version,
            });
            // 앞쪽이 오래된 표식이야. 기록이 남아 있는 세션의 표식은 지우지 않아.
            while m.watermarks.len() > WATERMARKS {
                let Some(n) = m.watermarks.iter().position(|w| {
                    !m.entries.iter().any(|e| family(e, &w.source_path, &w.edit_session_id))
                }) else {
                    break;
                };
                m.watermarks.remove(n);
            }
            #[cfg(test)]
            if self.core.fault.lock().unwrap().take() == Some("metadata") {
                return Err(err("io", "합성 metadata 확정 전 실패예요"));
            }
            self.write_manifest(&token, &m)?;
            Ok(old)
        })();
        match result {
            Ok(old) => {
                s.file.take();
                let done = RecoveryStored {
                    request_id: id.into(),
                    stored_buffer_version: s.request.buffer_version,
                    record: s.entry.record.clone(),
                };
                s.result = Some(done.clone());
                if let Some(e) = old {
                    i.retired.push(e);
                }
                Ok(done)
            }
            Err(e) => {
                s.failed = true;
                s.file.take();
                Err(e)
            }
        }
    }
    pub fn cancel(&self, doc: &str, id: &str) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if s.result.is_some() {
            return Err(err("request", "완료된 복구는 ack로 확인해야 해요"));
        }
        let Some(session) = i.sessions.remove(id) else {
            return Ok(());
        };
        self.remove_partial(&session).map_err(|e| {
            AppError::new(
                "cancel_preserved",
                format!("복구 요청은 취소했지만 쓰다 만 자료를 지우지 못했어요: {e}"),
            )
        })
    }
    pub fn ack(
        &self,
        d: &DesktopState,
        doc: &str,
        id: &str,
        version: u64,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if s.result
            .as_ref()
            .is_none_or(|x| x.stored_buffer_version != version)
        {
            return Err(err("request", "성공한 복구 버전만 ack할 수 있어요"));
        }
        i.sessions.remove(id);
        self.collect(&mut i, d)
    }
    pub fn list(&self) -> Result<Vec<RecoveryRecord>, AppError> {
        let mut i = self.lock()?;
        let (raw, m) = self.load()?;
        self.sweep(&mut i, &raw, &m);
        Ok(m.entries
            .into_iter()
            .map(|e| {
                let failure = self.fingerprint(&e).err();
                let damaged = failure.as_ref().is_some_and(|x| matches!(x.kind.as_str(), "damaged" | "missing"));
                RecoveryRecord { damaged, unreadable: failure.is_some() && !damaged, ..e.record }
            })
            .collect())
    }
    /// 열린 복구 pin의 원본 설명만 반환해. 경로 접근/쓰기 권한은 만들지 않아.
    pub(crate) fn source_record(&self, document_id: &str) -> Result<Option<RecoveryRecord>, AppError> {
        Ok(self.lock()?.pins.get(document_id).map(|pin| pin.entry.record.clone()))
    }
    pub fn open(&self, d: &DesktopState, id: &str) -> Result<RecoveryOpen, AppError> {
        let mut i = self.lock()?;
        let _ = self.collect(&mut i, d);
        if i.pins.len() >= 128 {
            return Err(err("busy", "복구 사본은 128개까지 열 수 있어요"));
        }
        let (_, m) = self.load()?;
        let e = m
            .entries
            .into_iter()
            .find(|e| e.record.recovery_id == id)
            .ok_or_else(|| err("scope", "등록되지 않은 복구 기록이에요"))?;
        let read = self.fingerprint(&e)?;
        let dir = self.directory_fd()?;
        let file = body_open(&dir, &e.body, false)?;
        if Stamp::of(&file.metadata().map_err(AppError::io)?)? != read {
            return Err(err("conflict", "여는 동안 복구 사본이 바뀌었어요"));
        }
        file.try_lock_shared().map_err(|e| {
            AppError::new("busy", format!("복구 사본을 열지 못했어요: {e}"))
        })?;
        self.fingerprint(&e)?;
        let pending = d.enqueue_open(self.core.root.join(&e.body))?;
        let ticket = match d.open_pending(&pending.request_id) {
            Ok(t) => t,
            Err(e) => {
                let _ = d.dismiss(&pending.request_id);
                return Err(e);
            }
        };
        if let Err(x) = self.fingerprint(&e) {
            let _ = d.release(&ticket.document_id);
            return Err(x);
        }
        d.set_document_name(&ticket.document_id, &e.record.source_name)?;
        i.pins.insert(
            ticket.document_id.clone(),
            Pin {
                entry: e.clone(),
                _file: file,
            },
        );
        Ok(RecoveryOpen {
            record: e.record,
            ticket,
        })
    }
    pub fn discard(
        &self,
        id: &str,
        version: u64,
        session: &str,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let (token, mut m) = self.load()?;
        let e = m
            .entries
            .iter()
            .find(|e| e.record.recovery_id == id)
            .ok_or_else(|| err("scope", "등록되지 않은 복구 기록이에요"))?
            .clone();
        if e.record.buffer_version != version || e.record.edit_session_id != session {
            return Err(err("stale", "삭제하려는 복구 사본이 바뀌었어요"));
        }
        m.entries.retain(|e| e.record.recovery_id != id);
        self.write_manifest(&token, &m)?;
        // CAS 성공 뒤 본문 정리 실패를 삭제 실패로 바꾸지 않아. 다음 ack/begin에서 다시 정리해.
        self.remove_body(&mut i, e);
        Ok(())
    }
    /// 저장이 확정된 편집 세션의 복구 기록을 지워. 저장한 버전보다 새 기록과,
    /// 이 문서를 연 원래 복구 기록은 남겨.
    pub fn settle(&self, doc: &str, session: &str, saved: u64) -> Result<(), AppError> {
        let mut i = self.lock()?;
        for s in i.sessions.values_mut() {
            if s.request.document_id == doc
                && s.request.edit_session_id == session
                && s.request.buffer_version <= saved
                && s.result.is_none()
            {
                // 저장 전에 시작한 기록이 저장 뒤에 확정돼 다시 생기지 않게 해.
                s.failed = true;
                s.file.take();
            }
        }
        let origin = i.pins.get(doc).map(|p| p.entry.record.recovery_id.clone());
        let (token, mut m) = self.load()?;
        let (done, kept) = m.entries.into_iter().partition::<Vec<_>, _>(|e| {
            e.record.edit_session_id == session
                && e.record.buffer_version <= saved
                && origin.as_ref() != Some(&e.record.recovery_id)
        });
        if done.is_empty() {
            return Ok(());
        }
        // 지우는 기록 위에 올리던 더 새 요청은 새 기록으로 확정해. 안 그러면 삭제된 기록으로 보고 거절해.
        for s in i.sessions.values_mut() {
            if s.request.document_id == doc
                && s.request.edit_session_id == session
                && done.iter().any(|e| e.record.recovery_id == s.entry.record.recovery_id)
            {
                s.had_previous = false;
            }
        }
        m.entries = kept;
        self.write_manifest(&token, &m)?;
        for e in done {
            self.remove_body(&mut i, e);
        }
        Ok(())
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_begin(
    state: tauri::State<'_, RecoveryState>,
    desktop: tauri::State<'_, DesktopState>,
    request: RecoveryRequest,
) -> Result<RecoveryBegin, AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.begin(&d, request))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_chunk(
    state: tauri::State<'_, RecoveryState>,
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
pub async fn recovery_commit(
    state: tauri::State<'_, RecoveryState>,
    document_id: String,
    request_id: String,
) -> Result<RecoveryStored, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.commit(&document_id, &request_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_cancel(
    state: tauri::State<'_, RecoveryState>,
    document_id: String,
    request_id: String,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.cancel(&document_id, &request_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_ack(
    state: tauri::State<'_, RecoveryState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
    stored_buffer_version: u64,
) -> Result<(), AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        s.ack(&d, &document_id, &request_id, stored_buffer_version)
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_list(
    state: tauri::State<'_, RecoveryState>,
) -> Result<Vec<RecoveryRecord>, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.list())
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_open(
    state: tauri::State<'_, RecoveryState>,
    desktop: tauri::State<'_, DesktopState>,
    recovery_id: String,
) -> Result<RecoveryOpen, AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.open(&d, &recovery_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_discard(
    state: tauri::State<'_, RecoveryState>,
    recovery_id: String,
    expected_buffer_version: u64,
    edit_session_id: String,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        s.discard(&recovery_id, expected_buffer_version, &edit_session_id)
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recovery_settle(
    state: tauri::State<'_, RecoveryState>,
    document_id: String,
    edit_session_id: String,
    saved_buffer_version: u64,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        s.settle(&document_id, &edit_session_id, saved_buffer_version)
    })
    .await
    .map_err(AppError::io)?
}
#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
