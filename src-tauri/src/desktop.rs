//! 파일 열기와 저장이야. OS 열기 창에서 고른 파일만 허용하고 복구 artifact는 앱 cache에 보존해.
use crate::files::{self, AppError, FileStore, ReadChunk, SaveBegin, SaveRequest, SaveResult};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopReadTicket {
    pub document_id: String,
    pub read_id: String,
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub bom: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPendingOpen {
    pub request_id: String,
    pub name: String,
    pub path: String,
}
#[derive(Debug, Serialize)]
pub struct DesktopRejectedFile {
    pub name: String,
    pub message: String,
}
#[derive(Debug, Serialize)]
pub struct DesktopPickedFiles {
    pub pending: Vec<DesktopPendingOpen>,
    pub rejected: Vec<DesktopRejectedFile>,
}
#[derive(Clone)]
struct Document {
    state: FileStore,
    locator: PathBuf,
    resource: Arc<Resource>,
    lifecycle: Arc<Mutex<()>>,
}
struct Resource {
    state: OnceLock<FileStore>,
    registration: Mutex<()>,
    // EOF/정상 Save에서 확인한 객체야. locator가 이동해도 원본 별칭을 보호해.
    last_identity: Mutex<Option<(u64, u64)>>,
}
struct Inner {
    targets: HashMap<PathBuf, String>,
    untitled: HashMap<String, String>,
    origins: HashMap<String, String>,
    // 복구 문서처럼 실제 파일 이름과 보여 주는 이름이 다를 때의 이름이야.
    names: HashMap<String, String>,
    pending: VecDeque<(DesktopPendingOpen, PathBuf)>,
    documents: HashMap<String, Document>,
    // 열린 같은 경로의 문서는 Core/commit 큐를 공유해. 마지막 release 뒤 회수해.
    resources: HashMap<PathBuf, Arc<Resource>>,
    reads: HashMap<String, (String, String)>,
    requests: HashMap<String, (String, SaveRequest)>,
}
struct Core {
    cache: PathBuf,
    next: AtomicU64,
    inner: Mutex<Inner>,
    #[cfg(test)]
    before_lifecycle: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    #[cfg(test)]
    release_failure: Mutex<Option<AppError>>,
}
#[derive(Clone)]
pub struct DesktopState {
    core: Arc<Core>,
}
fn error(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
fn locked<T>(m: &Mutex<T>) -> Result<MutexGuard<'_, T>, AppError> {
    m.lock().map_err(|_| error("io", "문서 잠금이 손상됐어요"))
}
fn revision_identity(revision: &str) -> Result<(u64, u64), AppError> {
    let mut parts = revision.splitn(3, ':');
    let dev = parts.next().and_then(|part| part.parse().ok());
    let ino = parts.next().and_then(|part| part.parse().ok());
    match (dev, ino, parts.next()) {
        (Some(dev), Some(ino), Some(hash)) if !hash.is_empty() => Ok((dev, ino)),
        _ => Err(error("protocol", "파일 정보를 확인하지 못했어요")),
    }
}
// 없는 대상도 같은 볼륨의 이름 비교 규칙으로 예약해. 파일명을 소문자 key로 바꾸지 않아.
pub(crate) fn same_target_candidate(
    a: &std::path::Path,
    b: &std::path::Path,
) -> Result<bool, AppError> {
    if a == b {
        return Ok(true);
    }
    use std::os::unix::fs::MetadataExt;
    let (Some(ap), Some(bp), Some(an), Some(bn)) =
        (a.parent(), b.parent(), a.file_name(), b.file_name())
    else {
        return Ok(false);
    };
    // 사라진 부모는 현재 이름 공간이 아니야. source 객체 보호는 별도 캐시 identity로 검사해.
    let parent_metadata = |path: &std::path::Path| match fs::metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::io(e)),
    };
    let (Some(am), Some(bm)) = (parent_metadata(ap)?, parent_metadata(bp)?) else {
        return Ok(false);
    };
    if (am.dev(), am.ino()) != (bm.dev(), bm.ino()) {
        return Ok(false);
    }
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        unsafe extern "C" {
            fn pathconf(path: *const std::ffi::c_char, name: i32) -> i64;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        unsafe extern "C" {
            fn CFStringCreateWithBytes(
                allocator: *const std::ffi::c_void,
                bytes: *const u8,
                length: isize,
                encoding: u32,
                external: u8,
            ) -> *const std::ffi::c_void;
            fn CFStringCompare(
                a: *const std::ffi::c_void,
                b: *const std::ffi::c_void,
                flags: u64,
            ) -> isize;
            fn CFRelease(value: *const std::ffi::c_void);
        }
        let parent = CString::new(ap.as_os_str().as_bytes()).map_err(AppError::io)?;
        // SDK sys/unistd.h: _PC_CASE_SENSITIVE=11. 비교 옵션은 CFString.h 정의야.
        let case_sensitive = unsafe { pathconf(parent.as_ptr(), 11) };
        if case_sensitive < 0 {
            return Err(error("scope", "볼륨 이름 비교 규칙을 확인하지 못했어요"));
        }
        let make = |name: &std::ffi::OsStr| unsafe {
            CFStringCreateWithBytes(
                std::ptr::null(),
                name.as_bytes().as_ptr(),
                name.as_bytes().len() as isize,
                0x08000100,
                0,
            )
        };
        let (a, b) = (make(an), make(bn));
        if a.is_null() || b.is_null() {
            unsafe {
                if !a.is_null() {
                    CFRelease(a)
                }
                if !b.is_null() {
                    CFRelease(b)
                }
            }
            return Err(error("scope", "대상 이름의 Unicode 비교를 하지 못했어요"));
        }
        let same =
            unsafe { CFStringCompare(a, b, 16 | if case_sensitive == 0 { 1 } else { 0 }) == 0 };
        unsafe {
            CFRelease(a);
            CFRelease(b);
        }
        return Ok(same);
    }
    #[cfg(not(target_os = "macos"))]
    Ok(an == bn)
}
impl DesktopState {
    pub fn new(cache_dir: PathBuf) -> Result<Self, AppError> {
        fs::create_dir_all(&cache_dir).map_err(AppError::io)?;
        let base = fs::canonicalize(cache_dir).map_err(AppError::io)?;
        files::clean_stale_copies(base.clone());
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(AppError::io)?
            .as_nanos();
        let cache = base.join(format!("desktop-{}-{nonce}", std::process::id()));
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&cache)
            .map_err(AppError::io)?;
        Ok(Self {
            core: Arc::new(Core {
                cache,
                next: AtomicU64::new(1),
                inner: Mutex::new(Inner {
                    targets: HashMap::new(),
                    untitled: HashMap::new(),
                    origins: HashMap::new(),
                    names: HashMap::new(),
                    pending: VecDeque::new(),
                    documents: HashMap::new(),
                    resources: HashMap::new(),
                    reads: HashMap::new(),
                    requests: HashMap::new(),
                }),
                #[cfg(test)]
                before_lifecycle: Mutex::new(None),
                #[cfg(test)]
                release_failure: Mutex::new(None),
            }),
        })
    }
    fn id(&self, prefix: &str) -> String {
        format!(
            "{prefix}-{}",
            self.core.next.fetch_add(1, Ordering::Relaxed)
        )
    }
    fn selected(path: PathBuf) -> Result<PathBuf, AppError> {
        let path = fs::canonicalize(path).map_err(AppError::io)?;
        #[cfg(target_os = "macos")]
        let path = {
            use std::os::{
                fd::AsRawFd,
                unix::{
                    ffi::OsStrExt,
                    fs::{MetadataExt, OpenOptionsExt},
                },
            };
            unsafe extern "C" {
                fn fcntl(fd: i32, command: i32, ...) -> i32;
            }
            let before = fs::symlink_metadata(&path).map_err(AppError::io)?;
            if !before.is_file() || before.file_type().is_symlink() || before.nlink() != 1 {
                return Err(error("scope", "단일 링크 일반 파일만 선택할 수 있어요"));
            }
            let file = fs::OpenOptions::new()
                .read(true)
                .custom_flags(0x100 | 0x4)
                .open(&path)
                .map_err(AppError::io)?;
            let metadata = file.metadata().map_err(AppError::io)?;
            if !metadata.is_file()
                || metadata.nlink() != 1
                || (metadata.dev(), metadata.ino()) != (before.dev(), before.ino())
            {
                return Err(error("scope", "선택한 파일이 열기 중 교체됐어요"));
            }
            // Mac SDK F_GETPATH=50 / PATH_MAX=1024. lowercase로 다른 파일을 합치지 않아.
            let mut bytes = [0u8; 1024];
            if unsafe {
                fcntl(
                    file.as_raw_fd(),
                    50,
                    bytes.as_mut_ptr().cast::<std::ffi::c_char>(),
                )
            } < 0
            {
                return Err(AppError::io(std::io::Error::last_os_error()));
            }
            let end = bytes
                .iter()
                .position(|b| *b == 0)
                .ok_or_else(|| error("scope", "선택 파일의 실제 경로가 너무 길어요"))?;
            let actual = PathBuf::from(std::ffi::OsStr::from_bytes(&bytes[..end]));
            // 기존 선택 경로와 실제 이름 경로가 여전히 같은 객체여야 해. 이동을 새 scope로 승격하지 않아.
            for candidate in [&path, &actual] {
                let current = fs::symlink_metadata(candidate).map_err(AppError::io)?;
                if !current.is_file()
                    || current.file_type().is_symlink()
                    || current.nlink() != 1
                    || (current.dev(), current.ino()) != (metadata.dev(), metadata.ino())
                {
                    return Err(error(
                        "scope",
                        "선택 파일의 현재 경로/단일 링크 경계가 바뀌었어요",
                    ));
                }
            }
            actual
        };
        if !path.is_file() {
            return Err(error("scope", "일반 파일을 선택해 주세요"));
        }
        // 모르는 확장자는 글자 파일일 때만 열어. 이미지·압축 파일은 앞부분에 NUL이 있어.
        if files::kind_of(&path).is_none() && files::looks_binary(&path)? {
            return Err(error("format", "글자 파일이 아니라서 열 수 없어요"));
        }
        if path.to_str().is_none() {
            return Err(error("scope", "표시할 수 없는 경로예요"));
        }
        Ok(path)
    }
    pub fn enqueue_open(&self, path: PathBuf) -> Result<DesktopPendingOpen, AppError> {
        let path = Self::selected(path)?;
        let item = DesktopPendingOpen {
            request_id: self.id("pending"),
            name: path.file_name().unwrap().to_string_lossy().into(),
            path: path.to_string_lossy().into(),
        };
        let mut inner = locked(&self.core.inner)?;
        if inner.pending.len() >= 32 {
            return Err(error("protocol", "대기 파일 한도에 도달했어요"));
        }
        inner.pending.push_back((item.clone(), path));
        Ok(item)
    }
    pub fn dismiss(&self, request_id: &str) -> Result<(), AppError> {
        locked(&self.core.inner)?
            .pending
            .retain(|x| x.0.request_id != request_id);
        Ok(())
    }
    pub fn open_pending(&self, request_id: &str) -> Result<DesktopReadTicket, AppError> {
        let path = locked(&self.core.inner)?
            .pending
            .iter()
            .find(|x| x.0.request_id == request_id)
            .map(|x| x.1.clone())
            .ok_or_else(|| error("scope", "대기 요청이 없어요"))?;
        let ticket = self.open_selected(path)?;
        self.dismiss(request_id)?;
        Ok(ticket)
    }
    #[cfg(target_os = "macos")]
    fn locator_identity(path: &PathBuf) -> Result<(u64, u64), AppError> {
        use std::os::unix::fs::MetadataExt;
        let m = fs::symlink_metadata(path).map_err(AppError::io)?;
        if !m.is_file() || m.file_type().is_symlink() || m.nlink() != 1 {
            return Err(error("scope", "일반 파일이 아니거나 링크가 여러 개인 파일이에요"));
        }
        let actual = fs::canonicalize(path).map_err(AppError::io)?;
        let current = fs::symlink_metadata(&actual).map_err(AppError::io)?;
        let parent = path
            .parent()
            .ok_or_else(|| error("scope", "파일이 있는 폴더를 찾지 못했어요"))?;
        let parent_metadata = fs::symlink_metadata(parent).map_err(AppError::io)?;
        let actual_parent = fs::metadata(
            actual
                .parent()
                .ok_or_else(|| error("scope", "파일이 있는 폴더를 찾지 못했어요"))?,
        )
        .map_err(AppError::io)?;
        if !current.is_file()
            || current.file_type().is_symlink()
            || current.nlink() != 1
            || (m.dev(), m.ino()) != (current.dev(), current.ino())
            || !parent_metadata.is_dir()
            || parent_metadata.file_type().is_symlink()
            || (parent_metadata.dev(), parent_metadata.ino())
                != (actual_parent.dev(), actual_parent.ino())
        {
            return Err(error("scope", "파일이나 폴더가 다른 것으로 바뀌었어요"));
        }
        Ok((m.dev(), m.ino()))
    }
    #[cfg(target_os = "macos")]
    fn locator_signature(
        path: &PathBuf,
    ) -> Result<(u64, u64, u64, i64, i64, i64, i64), AppError> {
        use std::os::unix::fs::MetadataExt;
        let identity = Self::locator_identity(path)?;
        let m = fs::symlink_metadata(path).map_err(AppError::io)?;
        if !m.is_file() || m.nlink() != 1 || (m.dev(), m.ino()) != identity {
            return Err(error("conflict", "확인하는 동안 파일이 바뀌었어요"));
        }
        Ok((
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
        ))
    }
    fn resource_for_selected(
        &self,
        path: &PathBuf,
        permit: Option<&str>,
    ) -> Result<(PathBuf, Arc<Resource>), AppError> {
        loop {
            let snapshot = {
                let inner = locked(&self.core.inner)?;
                for (candidate,id) in &inner.targets {
                    if Some(id.as_str()) != permit && same_target_candidate(path,candidate)? {
                        return Err(error("busy", "저장 대상으로 예약된 파일이에요"));
                    }
                }
                if inner.documents.len() >= 128 {
                    return Err(error(
                        "protocol",
                        "문서 한도에 도달했어요; 열린 문서를 닫은 뒤 다시 열어 주세요",
                    ));
                }
                if let Some(resource) = inner.resources.get(path) {
                    return Ok((path.clone(), resource.clone()));
                }
                inner
                    .resources
                    .iter()
                    .map(|(key, resource)| (key.clone(), resource.clone()))
                    .collect::<Vec<_>>()
            };
            // key miss에서만 최대128개 현재 locator를 전역 mutex 밖에서 검사해.
            #[cfg(target_os = "macos")]
            let alias = {
                let signature = Self::locator_signature(path)?;
                let selected_identity = (signature.0, signature.1);
                let mut matches = vec![];
                for (key, resource) in &snapshot {
                    let scoped = resource
                        .state
                        .get()
                        .map_or(true, |state| state.bound_selected_path().is_ok());
                    if scoped && Self::locator_identity(key).ok() == Some(selected_identity) {
                        matches.push((key.clone(), resource.clone()));
                    }
                }
                if Self::locator_signature(path)? != signature {
                    return Err(error(
                        "conflict",
                        "여는 동안 파일이 바뀌었어요. 다시 선택해 주세요",
                    ));
                }
                if matches.len() > 1 {
                    return Err(error(
                        "scope",
                        "같은 파일의 여러 Core가 감지됐어요; 열린 문서를 보존하고 다시 선택해 주세요",
                    ));
                }
                matches.pop()
            };
            #[cfg(not(target_os = "macos"))]
            let alias: Option<(PathBuf, Arc<Resource>)> = None;
            let mut inner = locked(&self.core.inner)?;
            for (candidate,id) in &inner.targets {
                if Some(id.as_str()) != permit && same_target_candidate(path,candidate)? {
                    return Err(error("busy", "등록 중 저장 대상으로 예약된 파일이에요"));
                }
            }
            if inner.resources.len() != snapshot.len()
                || !snapshot.iter().all(|(key, resource)| {
                    inner
                        .resources
                        .get(key)
                        .is_some_and(|current| Arc::ptr_eq(current, resource))
                })
            {
                continue;
            }
            if let Some(alias) = alias {
                return Ok(alias);
            }
            if inner.resources.len() >= 128 {
                return Err(error(
                    "protocol",
                    "등록 중인 파일 128개 한도예요; 진행 중 열기를 기다려 주세요",
                ));
            }
            let resource = Arc::new(Resource {
                state: OnceLock::new(),
                registration: Mutex::new(()),
                last_identity: Mutex::new(None),
            });
            inner.resources.insert(path.clone(), resource.clone());
            return Ok((path.clone(), resource));
        }
    }
    // renderer 명령으로 경로를 받지 않아. native picker/등록 큐만 호출해.
    fn open_selected(&self, path: PathBuf) -> Result<DesktopReadTicket, AppError> {
        self.open_target(path, None)
    }
    pub(crate) fn open_target(&self, path: PathBuf, permit: Option<&str>) -> Result<DesktopReadTicket, AppError> {
        let selected_path = Self::selected(path)?;
        loop {
            let (path, resource) = self.resource_for_selected(&selected_path, permit)?;
            let _registration = locked(&resource.registration)?;
            if !locked(&self.core.inner)?
                .resources
                .get(&path)
                .is_some_and(|r| Arc::ptr_eq(r, &resource))
            {
                continue;
            }
            let result = (|| {
                #[cfg(target_os = "macos")]
                if path != selected_path
                    && Self::locator_identity(&path)? != Self::locator_identity(&selected_path)?
                {
                    return Err(error(
                        "conflict",
                        "여는 동안 파일이 바뀌었어요",
                    ));
                }
                if let Some(state) = resource.state.get() {
                    state.rebind_root()?;
                } else {
                    files::recreate_private_directory(&self.core.cache)?;
                    let state = FileStore::selected_file(
                        path.clone(),
                        self.core.cache.join(self.id("snapshot")),
                    )?;
                    resource
                        .state
                        .set(state)
                        .map_err(|_| error("protocol", "등록 파일 상태가 중복 초기화됐어요"))?;
                }
                let state = resource.state.get().unwrap().clone();
                let begin = state.begin_open("selected")?;
                let id = self.id("document");
                let read_id = self.id("read");
                let mut inner = locked(&self.core.inner)?;
                if inner.documents.len() >= 128 {
                    drop(inner);
                    state.cancel_open(&begin.read_id)?;
                    return Err(error(
                        "protocol",
                        "문서 한도에 도달했어요; 동시 열기는 128개까지예요. 기존 문서를 닫은 뒤 다시 열어 주세요",
                    ));
                }
                inner
                    .reads
                    .insert(read_id.clone(), (id.clone(), begin.read_id));
                inner.documents.insert(
                    id.clone(),
                    Document {
                        state,
                        locator: path.clone(),
                        resource: resource.clone(),
                        lifecycle: Arc::new(Mutex::new(())),
                    },
                );
                Ok(DesktopReadTicket {
                    document_id: id,
                    read_id,
                    name: path.file_name().unwrap().to_string_lossy().into(),
                    path: path.to_string_lossy().into(),
                    bytes: begin.bytes,
                    bom: begin.bom,
                })
            })();
            if result.is_err() {
                self.remove_unused_resource(&path, &resource)?;
            }
            return result;
        }
    }
    // resource.registration을 잡은 호출자만 실행해. 새 등록과 마지막 회수를 원자화해.
    fn remove_unused_resource(
        &self,
        path: &PathBuf,
        resource: &Arc<Resource>,
    ) -> Result<(), AppError> {
        let mut inner = locked(&self.core.inner)?;
        if !inner
            .documents
            .values()
            .any(|doc| Arc::ptr_eq(&doc.resource, resource))
            && inner
                .resources
                .get(path)
                .is_some_and(|r| Arc::ptr_eq(r, resource))
        {
            inner.resources.remove(path);
        }
        Ok(())
    }
    fn document(&self, id: &str) -> Result<Document, AppError> {
        locked(&self.core.inner)?
            .documents
            .get(id)
            .cloned()
            .ok_or_else(|| error("scope", "해제되었거나 선택하지 않은 문서예요"))
    }
    fn with_document<T>(
        &self,
        document_id: &str,
        action: impl FnOnce(&Document) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let doc = self.document(document_id)?;
        #[cfg(test)]
        {
            let hook = locked(&self.core.before_lifecycle)?.take();
            if let Some(hook) = hook {
                hook();
            }
        }
        let _lifecycle = locked(&doc.lifecycle)?;
        if !locked(&self.core.inner)?
            .documents
            .get(document_id)
            .is_some_and(|current| Arc::ptr_eq(&current.lifecycle, &doc.lifecycle))
        {
            return Err(error("scope", "문서가 이미 해제됐어요"));
        }
        action(&doc)
    }
    pub(crate) fn set_source_kind(&self, id: &str, kind: &str) -> Result<(), AppError> {
        self.document(id)?;
        locked(&self.core.inner)?
            .origins
            .insert(id.into(), kind.into());
        Ok(())
    }
    pub(crate) fn set_document_name(&self, id: &str, name: &str) -> Result<(), AppError> {
        locked(&self.core.inner)?.names.insert(id.into(), name.into());
        Ok(())
    }
    pub(crate) fn document_name(&self, id: &str) -> Result<String, AppError> {
        if let Some(name) = locked(&self.core.inner)?.names.get(id) {
            return Ok(name.clone());
        }
        Ok(self.registered_locator(id)?.file_name().unwrap_or_default().to_string_lossy().into_owned())
    }
    pub(crate) fn source_kind(&self, id: &str) -> Result<String, AppError> {
        let i = locked(&self.core.inner)?;
        Ok(if i.untitled.contains_key(id) {
            "untitled".into()
        } else {
            i.origins
                .get(id)
                .cloned()
                .unwrap_or_else(|| "external".into())
        })
    }
    pub(crate) fn untitled_kind(&self, id: &str) -> Result<Option<String>, AppError> {
        Ok(locked(&self.core.inner)?.untitled.get(id).cloned())
    }
    pub(crate) fn new_document(
        &self,
        kind: &str,
    ) -> Result<(String, DesktopReadTicket), AppError> {
        if !matches!(kind, "md" | "sql" | "txt" | "json") {
            return Err(error("protocol", "MD/SQL/TXT/JSON 형식이 필요해요"));
        }
        files::recreate_private_directory(&self.core.cache)?;
        let id = self.id("untitled");
        let path = self.core.cache.join(format!("{id}.{kind}"));
        use std::{io::Write, os::unix::fs::OpenOptionsExt};
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .map_err(AppError::io)?;
        f.write_all(b"")
            .and_then(|_| f.sync_all())
            .map_err(AppError::io)?;
        let mut ticket = self.open_selected(path)?;
        ticket.name = format!("제목 없는 문서.{kind}");
        locked(&self.core.inner)?
            .untitled
            .insert(ticket.document_id.clone(), kind.into());
        Ok((id, ticket))
    }
    pub(crate) fn reserve_target(&self, path: &PathBuf, request: &str) -> Result<(), AppError> {
        let mut inner = locked(&self.core.inner)?;
        for candidate in inner.targets.keys().chain(inner.resources.keys()) {
            if same_target_candidate(path, candidate)? {
                return Err(error(
                    "already_open",
                    "이미 열렸거나 저장 대상으로 예약된 파일이에요",
                ));
            }
        }
        #[cfg(target_os = "macos")]
        if let Ok(id) = Self::locator_identity(path) {
            for (locator, resource) in &inner.resources {
                if *locked(&resource.last_identity)? == Some(id)
                    || Self::locator_identity(locator).ok() == Some(id)
                {
                    return Err(error("already_open", "열린 원본의 현재/이동된 별칭은 저장 대상으로 쓸 수 없어요"));
                }
            }
            for candidate in inner.targets.keys() {
                if Self::locator_identity(candidate).ok() == Some(id) {
                    return Err(error("already_open", "예약된 대상의 별칭은 저장 대상으로 쓸 수 없어요"));
                }
            }
        }
        inner.targets.insert(path.clone(), request.into());
        Ok(())
    }
    pub(crate) fn replace_target_reservation(
        &self,
        path: &PathBuf,
        old: &str,
        new: &str,
    ) -> Result<(), AppError> {
        let mut i = locked(&self.core.inner)?;
        if i.targets.get(path).map(String::as_str) != Some(old) {
            return Err(error("scope", "대상 예약이 달라요"));
        }
        i.targets.insert(path.clone(), new.into());
        Ok(())
    }
    pub(crate) fn unreserve_target(&self, path: &PathBuf, request: &str) -> Result<(), AppError> {
        let mut inner = locked(&self.core.inner)?;
        if inner.targets.get(path).is_some_and(|id| id == request) {
            inner.targets.remove(path);
        }
        Ok(())
    }
    pub(crate) fn with_source<T>(
        &self,
        id: &str,
        action: impl FnOnce() -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        self.with_document(id, |_| action())
    }
    // 복구 metadata용 locator야. FS 검사/읽기 권한이나 renderer IPC가 아니야.
    pub(crate) fn registered_locator(&self, document_id: &str) -> Result<PathBuf, AppError> {
        self.with_document(document_id, |doc| Ok(doc.locator.clone()))
    }
    // 실제 I/O에 쓰는 host helper는 기존 selected scope 검사를 유지해.
    pub(crate) fn selected_path(&self, document_id: &str) -> Result<PathBuf, AppError> {
        self.with_document(document_id, |doc| doc.state.bound_selected_path())
    }
    pub fn disk_probe(&self, document_id: &str, known_stamp: Option<&str>) -> Result<DesktopDiskProbe, AppError> {
        self.with_document(document_id, |doc| {
            let (stamp, revision) = doc.state.disk_probe(known_stamp)?;
            Ok(DesktopDiskProbe { stamp, revision })
        })
    }
    pub fn retry_read(&self, document_id: &str) -> Result<DesktopReadTicket, AppError> {
        self.with_document(document_id, |doc| {
            let old_reads = {
                let mut inner = locked(&self.core.inner)?;
                let reads = inner
                    .reads
                    .iter()
                    .filter(|(_, (owner, _))| owner == document_id)
                    .map(|(id, (_, local))| (id.clone(), local.clone()))
                    .collect::<Vec<_>>();
                for (id, _) in &reads {
                    inner.reads.remove(id);
                }
                reads
            };
            for (_, local) in old_reads {
                doc.state.cancel_open(&local)?;
            }
            doc.state.rebind_root()?;
            let path = doc.state.bound_selected_path()?;
            let begin = doc.state.begin_open("selected")?;
            let read_id = self.id("read");
            locked(&self.core.inner)?
                .reads
                .insert(read_id.clone(), (document_id.into(), begin.read_id));
            Ok(DesktopReadTicket {
                document_id: document_id.into(),
                read_id,
                name: match self.untitled_kind(document_id)? {
                    Some(kind) => format!("제목 없는 문서.{kind}"),
                    None => path
                        .file_name()
                        .ok_or_else(|| error("scope", "파일 이름이 없어요"))?
                        .to_string_lossy()
                        .into(),
                },
                path: path.to_string_lossy().into(),
                bytes: begin.bytes,
                bom: begin.bom,
            })
        })
    }
    fn read_binding(&self, document_id: &str, read_id: &str) -> Result<String, AppError> {
        let inner = locked(&self.core.inner)?;
        let (owner, local) = inner
            .reads
            .get(read_id)
            .ok_or_else(|| error("scope", "읽기 요청이 없어요"))?;
        if owner != document_id {
            return Err(error("scope", "다른 문서의 읽기 요청이에요"));
        }
        Ok(local.clone())
    }
    pub fn read(&self, document_id: &str, read_id: &str) -> Result<ReadChunk, AppError> {
        self.with_document(document_id, |doc| {
            let local = self.read_binding(document_id, read_id)?;
            let result = doc.state.pull_read(&local);
            if let Ok(chunk) = &result {
                if let Some(metadata) = chunk.metadata.as_ref().filter(|_| chunk.done) {
                    *locked(&doc.resource.last_identity)? = Some(revision_identity(&metadata.revision)?);
                }
            }
            if result.as_ref().map_or(true, |x| x.done) {
                locked(&self.core.inner)?.reads.remove(read_id);
            }
            result.map(|mut x| {
                if let Some(m) = &mut x.metadata {
                    m.document_id = document_id.into();
                }
                x
            })
        })
    }
    pub fn cancel_read(&self, document_id: &str, read_id: &str) -> Result<(), AppError> {
        self.with_document(document_id, |doc| {
            let local = self.read_binding(document_id, read_id)?;
            doc.state.cancel_open(&local)?;
            locked(&self.core.inner)?.reads.remove(read_id);
            Ok(())
        })
    }
    pub fn begin_save(&self, request: SaveRequest) -> Result<SaveBegin, AppError> {
        if self.untitled_kind(&request.document_id)?.is_some() {
            return Err(error("scope", "제목 없는 문서는 첫 저장 대상을 선택해야 해요"));
        }
        self.with_document(&request.document_id.clone(), |doc| {
            {
                let mut inner = locked(&self.core.inner)?;
                if let Some((owner, original)) = inner.requests.get(&request.request_id) {
                    if owner != &request.document_id || original != &request {
                        return Err(error("protocol", "다른 문서의 요청이에요"));
                    }
                } else {
                    if inner.requests.len() >= 1024 {
                        return Err(error("protocol", "저장 요청 한도에 도달했어요"));
                    }
                    inner.requests.insert(
                        request.request_id.clone(),
                        (request.document_id.clone(), request.clone()),
                    );
                }
            }
            let mut local = request.clone();
            local.document_id = "selected".into();
            let result = doc.state.begin_save(local);
            if result.is_err() && !doc.state.has_save_request(&request.request_id)? {
                let mut inner = locked(&self.core.inner)?;
                if inner
                    .requests
                    .get(&request.request_id)
                    .is_some_and(|(_, old)| old == &request)
                {
                    inner.requests.remove(&request.request_id);
                }
            }
            result
        })
    }
    fn save_binding(&self, document_id: &str, request_id: &str) -> Result<(), AppError> {
        let inner = locked(&self.core.inner)?;
        if !inner
            .requests
            .get(request_id)
            .is_some_and(|x| x.0 == document_id)
        {
            return Err(error("scope", "다른 문서의 저장 요청이에요"));
        }
        Ok(())
    }
    pub fn chunk(
        &self,
        document_id: &str,
        request_id: &str,
        sequence: u64,
        text: &str,
    ) -> Result<(), AppError> {
        self.with_document(document_id, |doc| {
            self.save_binding(document_id, request_id)?;
            doc.state.push_save(request_id, sequence, text)
        })
    }
    pub fn commit(&self, document_id: &str, request_id: &str) -> Result<SaveResult, AppError> {
        self.with_document(document_id, |doc| {
            self.save_binding(document_id, request_id)?;
            let result = doc.state.commit_save(request_id);
            if let Ok(saved) = &result {
                *locked(&doc.resource.last_identity)? = Some(revision_identity(&saved.revision)?);
            }
            result
        })
    }
    pub fn ack_save(
        &self,
        document_id: &str,
        request_id: &str,
        revision: &str,
        saved_buffer_version: u64,
    ) -> Result<(), AppError> {
        self.with_document(document_id, |doc| {
            self.save_binding(document_id, request_id)?;
            let binding = locked(&self.core.inner)?
                .requests
                .get(request_id)
                .cloned()
                .ok_or_else(|| error("scope", "저장 바인딩이 없어요"))?;
            let result = doc
                .state
                .ack_save(request_id, revision, saved_buffer_version);
            if result.is_ok() || result.as_ref().is_err_and(|e| e.kind == "ack_cleanup") {
                let mut inner = locked(&self.core.inner)?;
                if inner.requests.get(request_id) == Some(&binding) {
                    inner.requests.remove(request_id);
                }
            }
            result
        })
    }
    pub fn cancel_save(&self, document_id: &str, request_id: &str) -> Result<(), AppError> {
        self.with_document(document_id, |doc| {
            self.save_binding(document_id, request_id)?;
            doc.state.cancel_save(request_id)
        })
    }
    pub fn release(&self, document_id: &str) -> Result<(), AppError> {
        self.with_document(document_id, |doc| {
            let _registration = locked(&doc.resource.registration)?;
            let (reads, saves) = {
                let inner = locked(&self.core.inner)?;
                (
                    inner
                        .reads
                        .iter()
                        .filter(|(_, (owner, _))| owner == document_id)
                        .map(|(id, (_, local))| (id.clone(), local.clone()))
                        .collect::<Vec<_>>(),
                    inner
                        .requests
                        .iter()
                        .filter(|(_, (owner, _))| owner == document_id)
                        .map(|(id, _)| id.clone())
                        .collect::<Vec<_>>(),
                )
            };
            let mut first_error = None;
            for (_, id) in &reads {
                if let Err(e) = doc.state.cancel_open(id) {
                    first_error.get_or_insert(e);
                }
            }
            for id in &saves {
                if let Err(e) = doc.state.cancel_if_present(id) {
                    first_error.get_or_insert(e);
                }
            }
            #[cfg(test)]
            if let Some(e) = locked(&self.core.release_failure)?.take() {
                first_error.get_or_insert(e);
            }
            if let Some(e) = first_error {
                return Err(e);
            }
            {
                let mut inner = locked(&self.core.inner)?;
                inner.documents.remove(document_id);
                inner.untitled.remove(document_id);
                inner.origins.remove(document_id);
                inner.names.remove(document_id);
                for (id, _) in reads {
                    inner.reads.remove(&id);
                }
                for id in saves {
                    inner.requests.remove(&id);
                }
            }
            self.remove_unused_resource(&doc.locator, &doc.resource)?;
            Ok(())
        })
    }
}

async fn blocking<T: Send + 'static>(
    state: DesktopState,
    task: impl FnOnce(DesktopState) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(move || task(state))
        .await
        .map_err(AppError::io)?
}
/// 열기 창에서 고른 경로만 돌려줘. 취소하면 None이야. 어떤 파일이든 고를 수 있고 글자 파일인지는 열 때 확인해.
pub async fn pick_files(app: &tauri::AppHandle) -> Result<Option<Vec<PathBuf>>, AppError> {
    let (send, recv) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .pick_files(move |files| {
            let _ = send.send(files);
        });
    tauri::async_runtime::spawn_blocking(move || {
        recv.recv()
            .map_err(AppError::io)?
            .map(|files| files.into_iter().map(|f| f.into_path().map_err(AppError::io)).collect())
            .transpose()
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_open_pending(
    state: tauri::State<'_, DesktopState>,
    request_id: String,
) -> Result<DesktopReadTicket, AppError> {
    blocking(state.inner().clone(), move |s| s.open_pending(&request_id)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_read_chunk(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    read_id: String,
) -> Result<ReadChunk, AppError> {
    blocking(state.inner().clone(), move |s| {
        s.read(&document_id, &read_id)
    })
    .await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_cancel_read(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    read_id: String,
) -> Result<(), AppError> {
    blocking(state.inner().clone(), move |s| {
        s.cancel_read(&document_id, &read_id)
    })
    .await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_save_begin(
    state: tauri::State<'_, DesktopState>,
    request: SaveRequest,
) -> Result<SaveBegin, AppError> {
    blocking(state.inner().clone(), move |s| s.begin_save(request)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_save_chunk(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
    sequence: u64,
    text: String,
) -> Result<(), AppError> {
    blocking(state.inner().clone(), move |s| {
        s.chunk(&document_id, &request_id, sequence, &text)
    })
    .await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_save_commit(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
) -> Result<SaveResult, AppError> {
    blocking(state.inner().clone(), move |s| {
        s.commit(&document_id, &request_id)
    })
    .await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_save_cancel(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
) -> Result<(), AppError> {
    blocking(state.inner().clone(), move |s| {
        s.cancel_save(&document_id, &request_id)
    })
    .await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_release(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
) -> Result<(), AppError> {
    blocking(state.inner().clone(), move |s| s.release(&document_id)).await
}
#[cfg(test)]
#[path = "desktop_tests.rs"]
mod tests;

#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_save_ack(
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
    revision: String,
    saved_buffer_version: u64,
) -> Result<(), AppError> {
    blocking(state.inner().clone(), move |s| {
        s.ack_save(&document_id, &request_id, &revision, saved_buffer_version)
    }).await
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDiskProbe {
    pub stamp: String,
    pub revision: Option<String>,
}

#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_disk_probe(
    state: tauri::State<'_, DesktopState>, document_id: String, known_stamp: Option<String>,
) -> Result<DesktopDiskProbe, AppError> {
    blocking(state.inner().clone(), move |s| s.disk_probe(&document_id, known_stamp.as_deref())).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_retry_read(
    state: tauri::State<'_, DesktopState>, document_id: String,
) -> Result<DesktopReadTicket, AppError> {
    blocking(state.inner().clone(), move |s| s.retry_read(&document_id)).await
}
