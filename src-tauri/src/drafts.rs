//! 앱 관리 Markdown과 분류 metadata. 본문 저장은 기존 desktop pipeline이 담당해.
use crate::desktop::{DesktopReadTicket, DesktopState};
use crate::files::AppError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
const MAX_METADATA: u64 = 8192;
const MAX_DRAFTS: usize = 256;
const MAX_ENTRIES: usize = 4096;
static NEXT: AtomicU64 = AtomicU64::new(1);
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DraftCategory {
    Scratch,
    Archive,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub draft_id: String,
    pub title: String,
    pub category: DraftCategory,
    pub path: String,
    pub revision: String,
    pub updated_at_ms: u64,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftOpen {
    pub draft: DraftRecord,
    pub ticket: DesktopReadTicket,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MetadataV1 {
    schema_version: u32,
    draft_id: String,
    title: String,
    category: DraftCategory,
    updated_at_ms: u64,
}
struct Core {
    root: PathBuf,
    serial: Mutex<Option<(u64, u64)>>,
    #[cfg(test)]
    fault: Mutex<Option<&'static str>>,
}
#[derive(Clone)]
pub struct DraftState {
    core: Arc<Core>,
}
struct Locked {
    root: PathBuf,
    identity: (u64, u64),
    file: File,
}
struct Stored {
    meta: MetadataV1,
    raw: Vec<u8>,
    record: DraftRecord,
}
fn err(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
fn identity(m: &Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}
fn stamp(m: &Metadata) -> (u64, u64, u64, i64, i64, i64, i64) {
    (
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
    )
}
fn regular(m: &Metadata) -> Result<(), AppError> {
    if !m.is_file() || m.nlink() != 1 || m.file_type().is_symlink() {
        return Err(err(
            "scope",
            "메모 파일이 링크이거나 일반 파일이 아니에요",
        ));
    }
    Ok(())
}
fn nofollow(o: &mut OpenOptions) {
    #[cfg(target_os = "macos")]
    o.custom_flags(0x100);
    #[cfg(target_os = "linux")]
    o.custom_flags(0x20000);
}
fn id_valid(id: &str) -> bool {
    id.strip_prefix("draft-").is_some_and(|s| {
        s.len() == 56
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn nonce() -> Result<String, AppError> {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(AppError::io)?
        .as_nanos();
    Ok(format!(
        "{n:032x}{:08x}{:016x}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}
fn now() -> Result<u64, AppError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(AppError::io)?
        .as_millis()
        .try_into()
        .map_err(AppError::io)
}
fn revision(raw: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(raw))
}
fn title_valid(title: &str) -> Result<(), AppError> {
    if title.len() > 1024 || title.chars().count() > 256 || title.chars().any(char::is_control) {
        return Err(err(
            "validation",
            "제목은 제어 문자 없이 256자까지 쓸 수 있어요",
        ));
    }
    Ok(())
}
fn read_regular(path: &Path, limit: u64) -> Result<Vec<u8>, AppError> {
    let before = fs::symlink_metadata(path).map_err(AppError::io)?;
    regular(&before)?;
    if before.len() > limit {
        return Err(err("size", "메모 정보가 너무 커서 읽지 않았어요"));
    }
    let mut o = OpenOptions::new();
    o.read(true);
    nofollow(&mut o);
    let mut f = o.open(path).map_err(AppError::io)?;
    if stamp(&f.metadata().map_err(AppError::io)?) != stamp(&before) {
        return Err(err("conflict", "읽기 시작할 때 파일이 바뀌었어요"));
    }
    let mut raw = Vec::new();
    Read::by_ref(&mut f)
        .take(limit + 1)
        .read_to_end(&mut raw)
        .map_err(AppError::io)?;
    let after = fs::symlink_metadata(path).map_err(AppError::io)?;
    regular(&after)?;
    if raw.len() as u64 > limit
        || stamp(&before) != stamp(&after)
        || stamp(&before) != stamp(&f.metadata().map_err(AppError::io)?)
    {
        return Err(err("conflict", "읽는 동안 메모 정보가 바뀌었어요"));
    }
    Ok(raw)
}
impl DraftState {
    pub fn new(root: PathBuf) -> Self {
        Self {
            core: Arc::new(Core {
                root,
                serial: Mutex::new(None),
                #[cfg(test)]
                fault: Mutex::new(None),
            }),
        }
    }
    fn directory(
        &self,
        create: bool,
        pinned: &mut Option<(u64, u64)>,
    ) -> Result<Option<Locked>, AppError> {
        if !self.core.root.is_absolute() {
            return Err(err("scope", "고정 앱 데이터 절대 경로가 필요해요"));
        }
        let mut ancestor = PathBuf::new();
        for component in self.core.root.components() {
            if matches!(
                component,
                std::path::Component::ParentDir | std::path::Component::CurDir
            ) {
                return Err(err("scope", "메모 폴더 경로가 정규 절대 경로가 아니에요"));
            }
            ancestor.push(component.as_os_str());
            match fs::symlink_metadata(&ancestor) {
                Ok(m) if !m.is_dir() || m.file_type().is_symlink() => {
                    return Err(err("scope", "메모 폴더 상위 경로가 symlink/일반 파일이에요"))
                }
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(AppError::io(e)),
            }
        }
        match fs::symlink_metadata(&self.core.root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && pinned.is_none() && !create => {
                return Ok(None)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && pinned.is_none() => {
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&self.core.root)
                    .map_err(AppError::io)?;
            }
            Err(e) => return Err(AppError::io(e)),
            Ok(_) => {}
        }
        let m = fs::symlink_metadata(&self.core.root).map_err(AppError::io)?;
        if !m.is_dir() || m.file_type().is_symlink() {
            return Err(err("scope", "메모 폴더 symlink/일반 파일은 허용하지 않아요"));
        }
        let root = fs::canonicalize(&self.core.root).map_err(AppError::io)?;
        // 상위 경로의 symlink도 고정 앱 폴더 권한으로 받아들이지 않아.
        if root != self.core.root {
            return Err(err(
                "scope",
                "메모 폴더 경로에 symlink나 비정규 경로가 있어요",
            ));
        }
        let ident = identity(&m);
        if pinned.is_some_and(|v| v != ident) {
            return Err(err("scope", "메모 폴더가 교체됐어요"));
        }
        *pinned = Some(ident);
        let path = root.join(".drafts.lock");
        if let Ok(m) = fs::symlink_metadata(&path) {
            regular(&m)?;
        }
        let mut o = OpenOptions::new();
        o.read(true).write(true).create(true).mode(0o600);
        nofollow(&mut o);
        let file = o.open(path).map_err(AppError::io)?;
        regular(&file.metadata().map_err(AppError::io)?)?;
        file.lock().map_err(AppError::io)?;
        let l = Locked {
            root,
            identity: ident,
            file,
        };
        self.check(&l)?;
        Ok(Some(l))
    }
    fn check(&self, l: &Locked) -> Result<(), AppError> {
        let m = fs::symlink_metadata(&self.core.root).map_err(AppError::io)?;
        if !m.is_dir()
            || m.file_type().is_symlink()
            || identity(&m) != l.identity
            || fs::canonicalize(&self.core.root).map_err(AppError::io)? != l.root
        {
            return Err(err("scope", "메모 폴더가 바뀌었어요"));
        }
        let m = fs::symlink_metadata(l.root.join(".drafts.lock")).map_err(AppError::io)?;
        regular(&m)?;
        if identity(&m) != identity(&l.file.metadata().map_err(AppError::io)?) {
            return Err(err("scope", "메모 잠금 파일이 바뀌었어요"));
        }
        Ok(())
    }
    fn body_path(&self, l: &Locked, id: &str) -> Result<PathBuf, AppError> {
        if !id_valid(id) {
            return Err(err("scope", "등록 형식이 아닌 메모 ID예요"));
        }
        self.check(l)?;
        let p = l.root.join(format!("{id}.md"));
        regular(&fs::symlink_metadata(&p).map_err(AppError::io)?)?;
        Ok(p)
    }
    fn stored(&self, l: &Locked, id: &str) -> Result<Stored, AppError> {
        let p = self.body_path(l, id)?;
        let raw = read_regular(&l.root.join(format!("{id}.json")), MAX_METADATA)?;
        let meta: MetadataV1 = serde_json::from_slice(&raw)
            .map_err(|_| err("format", "메모 정보가 손상됐어요. 파일은 그대로 뒀어요"))?;
        if meta.schema_version != 1 || meta.draft_id != id {
            return Err(err("format", "메모 정보가 맞지 않아요"));
        }
        title_valid(&meta.title)?;
        self.check(l)?;
        let record = DraftRecord {
            draft_id: id.into(),
            title: meta.title.clone(),
            category: meta.category.clone(),
            path: p
                .to_str()
                .ok_or_else(|| err("scope", "표시할 수 없는 경로예요"))?
                .into(),
            revision: revision(&raw),
            updated_at_ms: meta.updated_at_ms,
        };
        Ok(Stored { meta, raw, record })
    }
    fn records(&self, l: &Locked, reserve: usize) -> Result<Vec<DraftRecord>, AppError> {
        self.check(l)?;
        let mut ids = std::collections::BTreeSet::new();
        for (n, e) in fs::read_dir(&l.root).map_err(AppError::io)?.enumerate() {
            if n >= MAX_ENTRIES.saturating_sub(reserve) {
                return Err(err(
                    "size",
                    "앱 메모 폴더의 항목이 4,096개를 넘었어요. 파일은 그대로예요",
                ));
            }
            let e = e.map_err(AppError::io)?;
            let name = e.file_name();
            let name = name
                .to_str()
                .ok_or_else(|| err("format", "메모 폴더 파일 이름 형식이 잘못됐어요"))?;
            if name.starts_with('.') {
                continue;
            }
            let id = name
                .strip_suffix(".md")
                .or_else(|| name.strip_suffix(".json"))
                .ok_or_else(|| err("format", "메모 폴더에 알 수 없는 파일이 있어요"))?;
            if !id_valid(id) {
                return Err(err("format", "메모 파일 ID 형식이 잘못됐어요"));
            }
            ids.insert(id.to_owned());
            if ids.len() > MAX_DRAFTS {
                return Err(err(
                    "size",
                    "앱 메모는 256개까지 만들 수 있어요. 기존 메모는 그대로예요",
                ));
            }
        }
        let mut out = Vec::new();
        for id in ids {
            out.push(self.stored(l, &id)?.record);
        }
        out.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then(a.draft_id.cmp(&b.draft_id))
        });
        self.check(l)?;
        Ok(out)
    }
    fn write_new(&self, path: &Path, raw: &[u8], _stage: &str) -> Result<(), AppError> {
        let mut o = OpenOptions::new();
        o.write(true).create_new(true).mode(0o600);
        nofollow(&mut o);
        let mut f = o.open(path).map_err(AppError::io)?;
        #[cfg(test)]
        if self.core.fault.lock().unwrap().as_ref() == Some(&_stage) {
            f.write_all(&raw[..raw.len() / 2]).map_err(AppError::io)?;
            f.sync_all().map_err(AppError::io)?;
            return Err(err(
                "io",
                "합성 부분 쓰기 실패; 기존 파일과 부분 artifact를 유지해요",
            ));
        }
        f.write_all(raw)
            .and_then(|_| f.sync_all())
            .map_err(AppError::io)?;
        if read_regular(path, MAX_METADATA)? != raw {
            return Err(err("conflict", "메모 정보를 임시로 저장하지 못했어요"));
        }
        Ok(())
    }
    fn ticket(
        &self,
        l: &Locked,
        id: &str,
        desktop: &DesktopState,
    ) -> Result<DraftOpen, AppError> {
        let stored = self.stored(l, id)?;
        let p = self.body_path(l, id)?;
        let before = identity(&fs::symlink_metadata(&p).map_err(AppError::io)?);
        let q = desktop.enqueue_open(p.clone())?;
        let ticket = match desktop.open_pending(&q.request_id) {
            Ok(t) => t,
            Err(e) => {
                let _ = desktop.dismiss(&q.request_id);
                return Err(e);
            }
        };
        let verified = (|| {
            self.check(l)?;
            regular(&fs::symlink_metadata(&p).map_err(AppError::io)?)?;
            if identity(&fs::symlink_metadata(&p).map_err(AppError::io)?) != before {
                return Err(err("conflict", "메모 열기 중 대상이 교체됐어요"));
            }
            Ok(())
        })();
        if let Err(e) = verified {
            let _ = desktop.cancel_read(&ticket.document_id, &ticket.read_id);
            let _ = desktop.release(&ticket.document_id);
            return Err(e);
        }
        Ok(DraftOpen {
            draft: stored.record,
            ticket,
        })
    }
    pub fn list(&self) -> Result<Vec<DraftRecord>, AppError> {
        let mut guard = self
            .core
            .serial
            .lock()
            .map_err(|_| err("io", "메모 잠금이 손상됐어요"))?;
        let Some(l) = self.directory(false, &mut guard)? else {
            return Ok(vec![]);
        };
        self.records(&l, 0)
    }
    pub fn open(&self, desktop: &DesktopState, id: &str) -> Result<DraftOpen, AppError> {
        let mut guard = self
            .core
            .serial
            .lock()
            .map_err(|_| err("io", "메모 잠금이 손상됐어요"))?;
        let l = self
            .directory(false, &mut guard)?
            .ok_or_else(|| err("scope", "메모 폴더가 없어요"))?;
        self.ticket(&l, id, desktop)
    }
    /// 새 메모는 메모 폴더에 만들어. 이전 앱 메모를 시험에서 준비할 때만 써.
    #[cfg(test)]
    pub fn create(&self, desktop: &DesktopState) -> Result<DraftOpen, AppError> {
        let mut guard = self
            .core
            .serial
            .lock()
            .map_err(|_| err("io", "메모 잠금이 손상됐어요"))?;
        let l = self
            .directory(true, &mut guard)?
            .ok_or_else(|| err("io", "메모 폴더가 없어요"))?;
        if self.records(&l, 2)?.len() >= MAX_DRAFTS {
            return Err(err("size", "메모 256개 한도예요"));
        }
        let id = format!("draft-{}", nonce()?);
        let meta = MetadataV1 {
            schema_version: 1,
            draft_id: id.clone(),
            title: String::new(),
            category: DraftCategory::Scratch,
            updated_at_ms: now()?,
        };
        let created = (|| {
            self.write_new(&l.root.join(format!("{id}.md")), b"", "create-body")?;
            self.write_new(
                &l.root.join(format!("{id}.json")),
                &serde_json::to_vec(&meta).map_err(AppError::io)?,
                "create-metadata",
            )
        })();
        if let Err(e) = created {
            return Err(AppError::new(
                &e.kind,
                format!(
                    "메모 생성 미완료({id}); 기존/부분 파일을 유지해요: {}",
                    e.message
                ),
            ));
        }
        File::open(&l.root)
            .and_then(|f| f.sync_all())
            .map_err(AppError::io)?;
        self.check(&l)?;
        self.ticket(&l, &id, desktop)
    }
    pub fn update(
        &self,
        id: &str,
        expected_revision: &str,
        title: String,
        category: DraftCategory,
    ) -> Result<DraftRecord, AppError> {
        title_valid(&title)?;
        let mut guard = self
            .core
            .serial
            .lock()
            .map_err(|_| err("io", "메모 잠금이 손상됐어요"))?;
        let l = self
            .directory(false, &mut guard)?
            .ok_or_else(|| err("scope", "메모 폴더가 없어요"))?;
        self.records(&l, 2)?; // 숨은 복구 artifact도 전체 항목 예산에 포함해.
        let old = self.stored(&l, id)?;
        if old.record.revision != expected_revision {
            return Err(err("stale", "메모 정보가 바뀌었어요. 다시 불러와 주세요"));
        }
        let path = l.root.join(format!("{id}.json"));
        if fs::symlink_metadata(&path)
            .map_err(AppError::io)?
            .permissions()
            .readonly()
        {
            return Err(err("io", "메모 정보 파일이 읽기 전용이에요"));
        }
        let meta = MetadataV1 {
            title,
            category,
            updated_at_ms: now()?,
            ..old.meta
        };
        let raw = serde_json::to_vec(&meta).map_err(AppError::io)?;
        let temp = l.root.join(format!(".update-{id}-{}.tmp", nonce()?));
        self.write_new(&temp, &raw, "update-metadata")?;
        // 교체 후 fsync 실패에도 이전 성공 metadata bytes를 복구할 수 있게 해.
        let backup = l.root.join(format!(".previous-{id}-{}.json", nonce()?));
        self.write_new(&backup, &old.raw, "backup-metadata")?;
        self.check(&l)?;
        if self.stored(&l, id)?.record.revision != expected_revision {
            return Err(err("stale", "저장 직전에 메모 정보가 바뀌었어요"));
        }
        if fs::symlink_metadata(&path)
            .map_err(AppError::io)?
            .permissions()
            .readonly()
        {
            return Err(err("io", "메모 정보 파일이 읽기 전용으로 바뀌었어요"));
        }
        if read_regular(&temp, MAX_METADATA)? != raw {
            return Err(err("conflict", "저장 직전에 임시 파일이 바뀌었어요"));
        }
        File::open(&l.root)
            .and_then(|f| f.sync_all())
            .map_err(AppError::io)?;
        #[cfg(test)]
        if *self.core.fault.lock().unwrap() == Some("before-rename") {
            return Err(err(
                "io",
                "합성 교체 전 실패; 원본·새 metadata·이전 사본을 유지해요",
            ));
        }
        fs::rename(&temp, &path).map_err(AppError::io)?;
        #[cfg(test)]
        if *self.core.fault.lock().unwrap() == Some("after-rename") {
            return Err(err(
                "io",
                "합성 교체 후 실패; 이미 교체됐을 수 있어 이전 사본을 유지해요",
            ));
        }
        File::open(&l.root)
            .and_then(|f| f.sync_all())
            .map_err(|_| {
                err(
                    "io",
                    "메모 정보를 저장한 뒤 확인하지 못했어요. 이전 사본을 남겨 뒀어요",
                )
            })?;
        let result = self.stored(&l, id)?;
        if result.record.revision != revision(&raw) {
            return Err(err(
                "conflict",
                "저장한 메모 정보가 달라요. 이전 사본을 남겨 뒀어요",
            ));
        }
        Ok(result.record)
    }
}
#[tauri::command(rename_all = "camelCase")]
pub async fn draft_list(
    state: tauri::State<'_, DraftState>,
) -> Result<Vec<DraftRecord>, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.list())
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn draft_open(
    state: tauri::State<'_, DraftState>,
    desktop: tauri::State<'_, DesktopState>,
    draft_id: String,
) -> Result<DraftOpen, AppError> {
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.open(&d, &draft_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn draft_update(
    state: tauri::State<'_, DraftState>,
    draft_id: String,
    expected_revision: String,
    title: String,
    category: DraftCategory,
) -> Result<DraftRecord, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        s.update(&draft_id, &expected_revision, title, category)
    })
    .await
    .map_err(AppError::io)?
}
#[cfg(test)]
#[path = "drafts_tests.rs"]
mod tests;
