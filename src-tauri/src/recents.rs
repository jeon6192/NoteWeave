//! 최근 외부 파일의 위치 metadata. 경로 등록은 열린 native 문서에서만 받아.
use crate::{
    desktop::{DesktopReadTicket, DesktopState},
    files::AppError,
    state_store::{RawSnapshot, StateStore},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
const MAX_RECENTS: usize = 64;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentPosition {
    pub anchor: u64,
    pub head: u64,
    pub scroll_top: f64,
    pub scroll_left: f64,
    pub reader_top: f64,
    pub reader_on: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecentDocument {
    pub recent_id: String,
    pub name: String,
    pub path: String,
    pub updated_at_ms: u64,
    pub revision: String,
    pub position: DocumentPosition,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentsCleared {
    pub preserved_path: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentOpen {
    pub recent: RecentDocument,
    pub ticket: DesktopReadTicket,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    recent: RecentDocument,
    dev: u64,
    ino: u64,
    parent_dev: u64,
    parent_ino: u64,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Records {
    version: u32,
    records: Vec<Stored>,
}
#[derive(Clone)]
pub struct RecentsState {
    store: Arc<StateStore>,
    // 여러 문서가 한꺼번에 기록할 때 서로 밀어내지 않게 이 앱 안의 접근을 줄 세워.
    serial: Arc<Mutex<()>>,
    owned_directories: Vec<PathBuf>,
}
fn err(kind: &str, message: &str) -> AppError {
    AppError::new(kind, message)
}
fn id(path: &str) -> String {
    format!("recent-{:x}", Sha256::digest(path.as_bytes()))
}
fn valid_position(p: &DocumentPosition) -> bool {
    p.anchor <= 9_007_199_254_740_991
        && p.head <= 9_007_199_254_740_991
        && [p.scroll_top, p.scroll_left, p.reader_top]
            .into_iter()
            .all(|n| n.is_finite() && (0.0..=1_000_000_000.0).contains(&n))
}
fn valid_revision(s: &str) -> bool {
    !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
}
fn valid_path(p: &Path) -> bool {
    p.is_absolute()
        && p.to_str()
            .is_some_and(|s| s.len() <= 4096 && !s.chars().any(char::is_control))
        && p.components().all(|c| {
            !matches!(
                c,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )
        })
}
fn checked_file(p: &Path) -> Result<(fs::Metadata, fs::Metadata), AppError> {
    if !valid_path(p) || fs::canonicalize(p).map_err(AppError::io)? != p {
        return Err(err(
            "scope",
            "최근 파일 경로의 symlink/비정규 경로를 거부했어요",
        ));
    }
    let m = fs::symlink_metadata(p).map_err(AppError::io)?;
    if !m.is_file() || m.file_type().is_symlink() || m.nlink() != 1 {
        return Err(err("scope", "최근 파일은 단일 링크 일반 파일이어야 해요"));
    }
    let parent = fs::symlink_metadata(
        p.parent()
            .ok_or_else(|| err("scope", "최근 파일 부모가 없어요"))?,
    )
    .map_err(AppError::io)?;
    if !parent.is_dir() || parent.file_type().is_symlink() {
        return Err(err("scope", "최근 파일 부모가 바뀌었어요"));
    }
    Ok((m, parent))
}
impl RecentsState {
    pub fn new(path: PathBuf) -> Self {
        Self {
            store: Arc::new(StateStore::new(path, 256 * 1024)),
            serial: Arc::new(Mutex::new(())),
            owned_directories: Vec::new(),
        }
    }
    pub fn with_owned_directories(mut self, paths: Vec<PathBuf>) -> Self {
        self.owned_directories = paths;
        self
    }
    fn lock(&self) -> Result<MutexGuard<'_, ()>, AppError> {
        self.serial
            .lock()
            .map_err(|_| err("io", "최근 기록 잠금이 손상됐어요"))
    }
    fn records(&self) -> Result<(RawSnapshot, Records), AppError> {
        let raw = self.store.load()?;
        let rows=match raw.bytes.as_deref(){None=>Records{version:1,records:Vec::new()},Some(bytes)=>serde_json::from_slice::<Records>(bytes).map_err(|_|err("schema","최근 기록이 손상됐어요. 원본은 유지하며 명시적인 최근 목록 비우기로 초기화할 수 있어요"))?};
        if rows.version != 1 || rows.records.len() > MAX_RECENTS {
            return Err(err("schema", "최근 기록의 형식이 맞지 않아요"));
        }
        let mut seen = std::collections::HashSet::new();
        for row in &rows.records {
            let r = &row.recent;
            let path = Path::new(&r.path);
            if !valid_path(path)
                || id(&r.path) != r.recent_id
                || path.file_name().and_then(|s| s.to_str()) != Some(&r.name)
                || !seen.insert(r.recent_id.clone())
                || !valid_position(&r.position)
                || !valid_revision(&r.revision)
                || r.updated_at_ms > 9_007_199_254_740_991
            {
                return Err(err(
                    "schema",
                    "최근 기록의 ID/경로/위치 값이 잘못됐어요. 기존 기록을 유지했어요",
                ));
            }
        }
        Ok((raw, rows))
    }
    fn write(&self, old: &RawSnapshot, records: Records) -> Result<(), AppError> {
        let bytes = serde_json::to_vec(&records).map_err(AppError::io)?;
        self.store.compare_update(old, &bytes)?;
        Ok(())
    }
    pub fn list(&self) -> Result<Vec<RecentDocument>, AppError> {
        let _serial = self.lock()?;
        Ok(self
            .records()?
            .1
            .records
            .into_iter()
            .map(|r| r.recent)
            .collect())
    }
    pub fn record(
        &self,
        desktop: &DesktopState,
        document_id: &str,
        revision: String,
        position: DocumentPosition,
    ) -> Result<RecentDocument, AppError> {
        if !valid_position(&position) || !valid_revision(&revision) {
            return Err(err("validation", "최근 기록의 위치 값이 맞지 않아요"));
        }
        let path = desktop.selected_path(document_id)?;
        if self
            .owned_directories
            .iter()
            .any(|root| path.starts_with(root))
        {
            return Err(err("recent_ignored", "앱 관리 메모/복구 파일은 최근 외부 목록에 기록하지 않아요. 해당 메모·복구 목록을 사용해 주세요"));
        }
        let (m, parent) = checked_file(&path)?;
        let locator = path
            .to_str()
            .ok_or_else(|| err("scope", "최근 파일 경로를 표시할 수 없어요"))?;
        let recent = RecentDocument {
            recent_id: id(locator),
            name: path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| err("scope", "최근 파일 이름이 없어요"))?
                .into(),
            path: locator.into(),
            updated_at_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(AppError::io)?
                .as_millis()
                .try_into()
                .map_err(AppError::io)?,
            revision,
            position,
        };
        let _serial = self.lock()?;
        let (old, mut rows) = self.records()?;
        rows.records
            .retain(|r| r.recent.recent_id != recent.recent_id);
        rows.records.insert(
            0,
            Stored {
                recent: recent.clone(),
                dev: m.dev(),
                ino: m.ino(),
                parent_dev: parent.dev(),
                parent_ino: parent.ino(),
            },
        );
        rows.records.truncate(MAX_RECENTS);
        self.write(&old, rows)?;
        Ok(recent)
    }
    pub fn open(&self, desktop: &DesktopState, id: &str) -> Result<RecentOpen, AppError> {
        let (_, rows) = {
            let _serial = self.lock()?;
            self.records()?
        };
        let row = rows
            .records
            .into_iter()
            .find(|r| r.recent.recent_id == id)
            .ok_or_else(|| err("scope", "해제됐거나 등록하지 않은 최근 항목이에요"))?;
        let path = PathBuf::from(&row.recent.path);
        if self
            .owned_directories
            .iter()
            .any(|root| path.starts_with(root))
        {
            return Err(err(
                "scope",
                "앱 관리 파일은 최근 외부 기록으로 열지 않아요. 메모·복구 목록을 사용해 주세요",
            ));
        }
        // 다른 편집기는 새 파일로 바꿔 저장하고 장치 번호는 재부팅으로 바뀌어서, 저장된 dev·inode와 비교하지 않아.
        checked_file(&path)?;
        let pending = desktop.enqueue_open(path)?;
        match desktop.open_pending(&pending.request_id) {
            Ok(ticket) => Ok(RecentOpen {
                recent: row.recent,
                ticket,
            }),
            Err(e) => {
                desktop.dismiss(&pending.request_id)?;
                Err(e)
            }
        }
    }
    /// 앱에서 이름을 바꾸거나 옮긴 메모의 기록이 새 경로를 가리키게 해. 새 경로를 기록할 수 없으면 옛 기록만 지워.
    pub fn moved(&self, from: &Path, to: &Path) -> Result<(), AppError> {
        if from == to {
            return Ok(());
        }
        let text = |p: &Path| p.to_str().map(str::to_owned).ok_or_else(|| err("scope", "최근 파일 경로를 표시할 수 없어요"));
        let (old_id, path) = (id(&text(from)?), text(to)?);
        let _serial = self.lock()?;
        let (old, mut rows) = self.records()?;
        if !rows.records.iter().any(|r| r.recent.recent_id == old_id) {
            return Ok(());
        }
        // 새 경로에 예전에 있던 다른 파일의 기록은 이 메모의 것이 아니야.
        let new_id = id(&path);
        rows.records.retain(|r| r.recent.recent_id != new_id);
        let checked = checked_file(to).ok().zip(to.file_name().and_then(|s| s.to_str()));
        if let (Some(((m, parent), name)), Some(row)) = (checked, rows.records.iter_mut().find(|r| r.recent.recent_id == old_id)) {
            row.recent.recent_id = new_id;
            row.recent.name = name.into();
            row.recent.path = path;
            (row.dev, row.ino, row.parent_dev, row.parent_ino) = (m.dev(), m.ino(), parent.dev(), parent.ino());
        } else {
            rows.records.retain(|r| r.recent.recent_id != old_id);
        }
        self.write(&old, rows)
    }
    pub fn forget(&self, id: &str) -> Result<(), AppError> {
        let _serial = self.lock()?;
        let (old, mut rows) = self.records()?;
        let count = rows.records.len();
        rows.records.retain(|r| r.recent.recent_id != id);
        if rows.records.len() == count {
            return Err(err("scope", "최근 항목이 이미 없어요"));
        }
        self.write(&old, rows)
    }
    pub fn clear(&self) -> Result<RecentsCleared, AppError> {
        let bytes = serde_json::to_vec(&Records {
            version: 1,
            records: Vec::new(),
        })
        .map_err(AppError::io)?;
        let _serial = self.lock()?;
        match self.store.load() {
            Ok(old) => {
                self.store.compare_update(&old, &bytes)?;
                Ok(RecentsCleared {
                    preserved_path: None,
                })
            }
            Err(e) if e.kind == "size" => {
                let backup = self.store.reset_oversized_preserving(&bytes)?;
                Ok(RecentsCleared {
                    preserved_path: Some(
                        backup
                            .to_str()
                            .ok_or_else(|| err("scope", "보존 경로를 표시할 수 없어요"))?
                            .into(),
                    ),
                })
            }
            Err(e) => Err(e),
        }
    }
}
#[tauri::command]
pub async fn recents_list(
    state: tauri::State<'_, RecentsState>,
) -> Result<Vec<RecentDocument>, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.list())
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recents_record(
    state: tauri::State<'_, RecentsState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    revision: String,
    position: DocumentPosition,
) -> Result<RecentDocument, AppError> {
    let s = state.inner().clone();
    let d = desktop.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.record(&d, &document_id, revision, position))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recents_open(
    state: tauri::State<'_, RecentsState>,
    desktop: tauri::State<'_, DesktopState>,
    recent_id: String,
) -> Result<RecentOpen, AppError> {
    let s = state.inner().clone();
    let d = desktop.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.open(&d, &recent_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn recents_forget(
    state: tauri::State<'_, RecentsState>,
    recent_id: String,
) -> Result<(), AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.forget(&recent_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command]
pub async fn recents_clear(
    state: tauri::State<'_, RecentsState>,
) -> Result<RecentsCleared, AppError> {
    let s = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || s.clear())
        .await
        .map_err(AppError::io)?
}
#[cfg(test)]
#[path = "recents_tests.rs"]
mod tests;
