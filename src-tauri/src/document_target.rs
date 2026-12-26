//! 첫 저장/Save As. native grant와 예약만 쓰기 권한이며 완료 receipt는 재발행하지 않아.
use crate::{
    desktop::{DesktopReadTicket, DesktopState},
    exports::{dialog_extensions, picked_save_path, target_file_name, ExportRequest, ExportsState},
    files::{OpenMeta, AppError, FileStore, SaveRequest, STALE_COPY_NOTICE},
    recovery::RecoveryState,
    window_host::ManagedDirectories,
    window_state::WindowState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
static NEXT: AtomicU64 = AtomicU64::new(1);
fn err(k: &str, m: &str) -> AppError {
    AppError::new(k, m)
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UntitledOpen {
    pub untitled_id: String,
    pub ticket: DesktopReadTicket,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetTicket {
    pub request_id: String,
    pub target_name: String,
    pub target_path: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TargetRequest {
    pub request_id: String,
    pub document_id: String,
    pub edit_session_id: String,
    pub binding_generation: u64,
    pub buffer_version: u64,
    pub expected_utf16_length: u64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetBinding {
    pub ticket: DesktopReadTicket,
    pub metadata: OpenMeta,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetSaved {
    pub request_id: String,
    pub saved_buffer_version: u64,
    pub binding_generation: u64,
    pub bytes: u64,
    pub target_name: String,
    pub target_path: String,
    pub binding: Option<TargetBinding>,
    pub warning: Option<String>,
    pub adoption_error: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetAbandoned {
    pub request_id: String,
    pub target_path: String,
    pub preserved: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetBegin {
    request_id: String,
    next_sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed: Option<TargetSaved>,
}
enum Storage {
    New,
    Existing { state: FileStore, revision: String },
    // 하위 요청/FD는 종료했어. 예약 정리가 실패하면 이 상태에서 재시도해.
    Stopped,
}
struct Session {
    owner: String,
    label: String,
    generation: u64,
    ticket: TargetTicket,
    path: PathBuf,
    storage: Storage,
    request: Option<TargetRequest>,
    done: Option<TargetSaved>,
    failure: Option<AppError>,
    bytes: u64,
    chunks: u64,
    digest: Sha256,
    acknowledged: bool,
    abandoned: bool,
    cancelled: bool,
}
struct Inner {
    sessions: HashMap<String, Session>,
    generations: HashMap<String, u64>,
    cache_identity: Option<(u64, u64)>,
}
#[derive(Clone)]
pub struct TargetState {
    inner: Arc<Mutex<Inner>>,
    cache: PathBuf,
    #[cfg(test)]
    before_reserve: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>,
    #[cfg(test)]
    before_adopt: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>,
}
impl TargetState {
    pub fn new(cache: PathBuf) -> Self {
        crate::files::clean_stale_copies(cache.clone());
        Self {
            inner: Arc::new(Mutex::new(Inner {
                sessions: HashMap::new(),
                generations: HashMap::new(),
                cache_identity: None,
            })),
            cache,
            #[cfg(test)]
            before_reserve: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            before_adopt: Arc::new(Mutex::new(None)),
        }
    }
    fn lock(&self) -> Result<MutexGuard<'_, Inner>, AppError> {
        self.inner
            .lock()
            .map_err(|_| err("io", "대상 상태 잠금 오류예요"))
    }
    fn owner<'a>(i: &'a mut Inner, doc: &str, id: &str) -> Result<&'a mut Session, AppError> {
        let s = i
            .sessions
            .get_mut(id)
            .ok_or_else(|| err("scope", "대상 요청이 없어요"))?;
        if s.owner != doc {
            return Err(err("scope", "다른 문서의 대상 요청이에요"));
        }
        Ok(s)
    }
    pub(crate) fn grant(
        &self,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        dirs: &ManagedDirectories,
        label: &str,
        doc: &str,
        generation: u64,
        path: PathBuf,
        confirmed: bool,
    ) -> Result<TargetTicket, AppError> {
        w.authorize(label, doc)?;
        let current = d.document_name(doc)?;
        let mut i = self.lock()?;
        if crate::files::recreate_private_directory(&self.cache)? || i.cache_identity.is_none() {
            i.cache_identity = Some(crate::exports::canonical_directory(&self.cache)?.1);
        }
        if Some(crate::exports::canonical_directory(&self.cache)?.1) != i.cache_identity {
            return Err(err("scope", "임시 폴더가 다른 것으로 바뀌었어요"));
        }
        if i.sessions.len() >= 24 {
            if let Some(id) = i
                .sessions
                .iter()
                .find(|(_, s)| s.acknowledged || s.abandoned || s.cancelled)
                .map(|(id, _)| id.clone())
            {
                i.sessions.remove(&id);
            }
        }
        if i.sessions.len() >= 24
            || i.sessions
                .values()
                .any(|s| s.owner == doc && !s.acknowledged && !s.abandoned && !s.cancelled)
        {
            return Err(err("busy", "이 문서의 대상 요청을 먼저 확인/취소해 주세요"));
        }
        if *i.generations.get(doc).unwrap_or(&0) != generation || generation >= (1u64 << 53) - 1 {
            return Err(err("stale", "문서의 저장 위치 정보가 바뀌었어요"));
        }
        let parent = path
            .parent()
            .ok_or_else(|| err("scope", "대상 부모가 없어요"))?;
        crate::exports::canonical_directory(parent)?;
        if dirs.private(&path) || !crate::files::savable_name(&path, &current) {
            return Err(err("scope", "앱 전용 폴더 밖에, 지원하는 확장자나 지금 문서와 같은 확장자로 저장해 주세요"));
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| err("scope", "대상 이름이 잘못됐어요"))?
            .to_string();
        let display = path
            .to_str()
            .ok_or_else(|| err("scope", "표시할 수 없는 경로예요"))?
            .to_string();
        let id = format!(
            "target-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        d.reserve_target(&path, &id)?;
        let mut export_id = None;
        let setup = (|| {
            let (storage, ticket) = match fs::symlink_metadata(&path) {
                Ok(m) => {
                    if !confirmed {
                        return Err(err("confirmation", "기존 대상 교체를 명시 확인해야 해요"));
                    }
                    if !m.is_file() || m.file_type().is_symlink() {
                        return Err(err("scope", "일반 파일만 교체할 수 있어요"));
                    }
                    let state = FileStore::selected_file(path.clone(), self.cache.join(&id))?;
                    if state.bound_selected_path()? != path {
                        return Err(err("scope", "선택 대상의 실제 경로/별칭이 달라요"));
                    }
                    let begin = state.begin_open("selected")?;
                    let revision = loop {
                        let c = state.pull_read(&begin.read_id)?;
                        if c.done {
                            break c
                                .metadata
                                .ok_or_else(|| err("protocol", "저장한 파일의 정보를 확인하지 못했어요"))?
                                .revision;
                        }
                    };
                    (
                        Storage::Existing { state, revision },
                        TargetTicket {
                            request_id: id.clone(),
                            target_name: name,
                            target_path: display,
                        },
                    )
                }
                Err(x) if x.kind() == std::io::ErrorKind::NotFound => {
                    let t = e.grant(d, doc, path.clone())?;
                    export_id = Some(t.request_id.clone());
                    (
                        Storage::New,
                        TargetTicket {
                            request_id: t.request_id,
                            target_name: t.target_name,
                            target_path: t.target_path,
                        },
                    )
                }
                Err(x) => return Err(AppError::io(x)),
            };
            // 신규 exporter ID로 예약을 치환해. 그 사이에도 창 권한 예약은 유지해.
            if ticket.request_id != id {
                d.replace_target_reservation(&path, &id, &ticket.request_id)?;
            }
            #[cfg(test)]
            if let Some(hook) = self.before_reserve.lock().unwrap().take() {
                hook();
            }
            w.reserve_target(label, doc, &ticket.request_id, &display_path(&path)?)?;
            Ok((storage, ticket))
        })();
        let (storage, ticket) = match setup {
            Ok(x) => x,
            Err(x) => {
                d.unreserve_target(&path, &id)?;
                if let Some(id) = export_id {
                    d.unreserve_target(&path, &id)?;
                    let _ = e.cancel(doc, &id);
                }
                return Err(x);
            }
        };
        i.sessions.insert(
            ticket.request_id.clone(),
            Session {
                owner: doc.into(),
                label: label.into(),
                generation,
                ticket: ticket.clone(),
                path,
                storage,
                request: None,
                done: None,
                failure: None,
                bytes: 0,
                chunks: 0,
                digest: Sha256::new(),
                acknowledged: false,
                abandoned: false,
                cancelled: false,
            },
        );
        Ok(ticket)
    }
    fn needs_confirmation(&self, doc: &str, id: &str) -> Result<bool, AppError> {
        let mut i = self.lock()?;
        Ok(matches!(
            Self::owner(&mut i, doc, id)?.storage,
            Storage::Existing { .. }
        ))
    }
    pub fn begin(
        &self,
        e: &ExportsState,
        request: TargetRequest,
    ) -> Result<TargetBegin, AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, &request.document_id, &request.request_id)?;
        if matches!(s.storage, Storage::Stopped) {
            return Err(err("cancelled", "취소한 대상 요청은 다시 시작하지 않아요"));
        }
        if s.generation != request.binding_generation
            || s.request.as_ref().is_some_and(|r| r != &request)
        {
            return Err(err("stale", "다른 바인딩/본문 요청이에요"));
        }
        if let Some(x) = &s.failure {
            return Err(x.clone());
        }
        if let Some(done) = &s.done {
            return Ok(TargetBegin {
                request_id: request.request_id,
                next_sequence: 0,
                completed: Some(done.clone()),
            });
        }
        let next = match &s.storage {
            Storage::Stopped => return Err(err("cancelled", "취소한 대상 요청이에요")),
            Storage::New => {
                e.begin(ExportRequest {
                    request_id: request.request_id.clone(),
                    document_id: request.document_id.clone(),
                    edit_session_id: request.edit_session_id.clone(),
                    buffer_version: request.buffer_version,
                    expected_utf16_length: request.expected_utf16_length,
                })?
                .next_sequence
            }
            Storage::Existing { state, revision } => {
                state
                    .begin_target_save(SaveRequest {
                        request_id: request.request_id.clone(),
                        document_id: "selected".into(),
                        edit_session_id: request.edit_session_id.clone(),
                        buffer_version: request.buffer_version,
                        expected_revision: revision.clone(),
                        expected_utf16_length: request.expected_utf16_length,
                    })?
                    .next_sequence
            }
        };
        s.request = Some(request.clone());
        Ok(TargetBegin {
            request_id: request.request_id,
            next_sequence: next,
            completed: None,
        })
    }
    pub fn chunk(
        &self,
        e: &ExportsState,
        doc: &str,
        id: &str,
        seq: u64,
        text: &str,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if s.request.is_none() || s.done.is_some() {
            return Err(err("protocol", "수신 중인 요청이 아니에요"));
        }
        match &s.storage {
            Storage::Stopped => Err(err("cancelled", "취소한 대상 요청이에요")),
            Storage::New => e.chunk(doc, id, seq, text),
            Storage::Existing { state, .. } => state.push_save(id, seq, text),
        }?;
        if seq == s.chunks {
            s.chunks += 1;
            s.bytes += text.len() as u64;
            s.digest.update(text.as_bytes());
        }
        Ok(())
    }
    pub fn status(&self, doc: &str, id: &str) -> Result<Option<TargetSaved>, AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        // null은 완료 receipt가 없다는 뜻이야. 미발행 판단은 안전 cancel에서 따로 해.
        Ok(s.done.clone())
    }
    pub fn commit(
        &self,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        doc: &str,
        id: &str,
    ) -> Result<TargetSaved, AppError> {
        let mut i = self.lock()?;
        d.with_source(doc, || self.commit_locked(&mut i, d, e, w, doc, id))
    }
    fn commit_locked(
        &self,
        mut i: &mut Inner,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        doc: &str,
        id: &str,
    ) -> Result<TargetSaved, AppError> {
        let s = Self::owner(&mut i, doc, id)?;
        if matches!(s.storage, Storage::Stopped) {
            return Err(err("cancelled", "취소한 저장은 다시 진행하지 않아요"));
        }
        if let Some(done) = &s.done {
            return Ok(done.clone());
        }
        if let Some(x) = &s.failure {
            return Err(x.clone());
        }
        let r = s
            .request
            .as_ref()
            .ok_or_else(|| err("protocol", "저장할 내용을 아직 다 받지 못했어요"))?;
        w.authorize(&s.label, doc)?;
        let (bytes, warning, publication_error) = match &s.storage {
            Storage::Stopped => return Err(err("cancelled", "취소한 대상 요청이에요")),
            Storage::New => match e.commit_snapshot(d, doc, id) {
                Ok(x) => (x.bytes, x.warning, x.open_error),
                Err(x) => {
                    s.failure = Some(x.clone());
                    return Err(x);
                }
            },
            Storage::Existing { state, .. } => match state.commit_save(id) {
                Ok(x) => (x.bytes, None, None),
                Err(x) => {
                    if state.target_was_published(id)? {
                        (
                            s.bytes,
                            Some(x.message.clone()),
                            Some(
                                "저장한 뒤 확인하지 못했어요. 원본과 저장하려던 내용의 사본을 남겨 뒀어요".into(),
                            ),
                        )
                    } else {
                        s.failure = Some(x.clone());
                        return Err(x);
                    }
                }
            },
        };
        let mut done = TargetSaved {
            request_id: id.into(),
            saved_buffer_version: r.buffer_version,
            binding_generation: s.generation + 1,
            bytes,
            target_name: s.ticket.target_name.clone(),
            target_path: s.ticket.target_path.clone(),
            binding: None,
            warning,
            adoption_error: publication_error,
        };
        #[cfg(test)]
        if let Some(hook) = self.before_adopt.lock().unwrap().take() {
            hook();
        }
        if done.adoption_error.is_none() {
            let adopted = (|| {
                let ticket = d.open_target(s.path.clone(), Some(id))?;
                let validated = (|| {
                    let meta = loop {
                        let c = d.read(&ticket.document_id, &ticket.read_id)?;
                        if c.done {
                            break c
                                .metadata
                                .ok_or_else(|| err("protocol", "파일 정보를 확인하지 못했어요"))?;
                        }
                    };
                    let hash = format!("{:x}", s.digest.clone().finalize());
                    if meta.bytes != bytes
                        || meta.revision.rsplit(':').next() != Some(hash.as_str())
                    {
                        return Err(err("conflict", "저장한 파일의 내용이 달라요"));
                    }
                    w.claim_target(&s.label, doc, id, &ticket.document_id, &ticket.path)?;
                    Ok(TargetBinding {
                        ticket: ticket.clone(),
                        metadata: meta,
                    })
                })();
                if validated.is_err() {
                    let _ = d.release(&ticket.document_id);
                }
                validated
            })();
            match adopted {
                Ok(binding) => {
                    done.target_path = binding.ticket.path.clone();
                    done.target_name = binding.ticket.name.clone();
                    i.generations
                        .insert(binding.ticket.document_id.clone(), done.binding_generation);
                    done.binding = Some(binding)
                }
                Err(x) => {
                    done.adoption_error =
                        Some(format!("파일은 저장했지만 이 문서와 연결하지 못했어요: {x}"))
                }
            }
        }
        Self::owner(&mut i, doc, id)?.done = Some(done.clone());
        Ok(done)
    }
    pub fn cancel(
        &self,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        doc: &str,
        id: &str,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if s.done.is_some() {
            return Err(err("protocol", "이미 저장이 끝난 요청이에요"));
        }
        if s.cancelled { return Ok(()); }
        match &s.storage {
            Storage::New => match e.cancel(doc, id) {
                Ok(()) => {}
                // exporter가 FD/요청 회수 뒤 자료 보존을 알리는 명시된 종료 결과야.
                Err(x) if x.kind == "cancel_preserved" => {}
                Err(x) => return Err(x),
            },
            Storage::Existing { state, .. } => {
                if s.request.is_some() && state.target_was_published(id)? {
                    return Err(err("protocol", "저장이 끝난 파일은 취소할 수 없어요"));
                }
                state.cancel_if_present(id)?;
            }
            Storage::Stopped => {}
        }
        // 실패 시에도 하위 취소 완료를 잊지 않아. 기존 FileStore/FD도 여기서 회수해.
        s.storage = Storage::Stopped;
        w.cancel_target(&s.label, id)?;
        d.unreserve_target(&s.path, id)?;
        s.cancelled = true;
        Ok(())
    }
    pub(crate) fn release_document(
        &self,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        doc: &str,
    ) -> Result<usize, AppError> {
        let mut i = self.lock()?;
        let ids = i
            .sessions
            .iter()
            .filter(|(_, s)| s.owner == doc)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in &ids {
            let s = i.sessions.get(id).unwrap();
            d.unreserve_target(&s.path, id)?;
            w.cancel_target(&s.label, id)?;
            if s.done.is_none() {
                if let Storage::Existing { state, .. } = &s.storage {
                    state.cancel_if_present(id)?;
                }
            }
            i.sessions.remove(id);
        }
        i.generations.remove(doc);
        let _ = e;
        Ok(ids.len())
    }
    pub fn ack(
        &self,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        doc: &str,
        id: &str,
        version: u64,
    ) -> Result<(), AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        if s.abandoned {
            return Err(err("protocol", "보존 종료한 부분 성공은 ack 정리하지 않아요"));
        }
        let done = s
            .done
            .as_ref()
            .filter(|x| x.saved_buffer_version == version)
            .ok_or_else(|| err("protocol", "완료 버전이 달라요"))?;
        if s.acknowledged {
            return Ok(());
        }
        if done.binding.is_none() || done.warning.is_some() {
            return Err(err(
                "ack_cleanup",
                &format!("저장 결과를 확인하지 못해서 저장하려던 내용의 사본을 남겼어요({STALE_COPY_NOTICE})"),
            ));
        }
        let cleanup = match &s.storage {
            Storage::Stopped => return Err(err("protocol", "취소한 요청은 ack하지 않아요")),
            Storage::New => e.ack(doc, id, version),
            Storage::Existing { state, .. } => state.ack_save(
                id,
                &done.binding.as_ref().unwrap().metadata.revision,
                version,
            ),
        };
        d.unreserve_target(&s.path, id)?;
        w.cancel_target(&s.label, id)?;
        s.acknowledged = true;
        let generation = done.binding_generation;
        i.generations.insert(doc.into(), generation);
        cleanup
    }
    pub fn abandon(
        &self,
        d: &DesktopState,
        e: &ExportsState,
        w: &WindowState,
        label: &str,
        doc: &str,
        id: &str,
        version: u64,
    ) -> Result<TargetAbandoned, AppError> {
        let mut i = self.lock()?;
        let s = Self::owner(&mut i, doc, id)?;
        w.authorize(label, doc)?;
        if s.label != label {
            return Err(err("scope", "대상 요청을 시작한 창만 보존 종료할 수 있어요"));
        }
        let done = s.done.as_ref().filter(|x| x.saved_buffer_version == version)
            .ok_or_else(|| err("protocol", "저장이 끝난 버전만 정리할 수 있어요"))?;
        if done.binding.is_some() || s.acknowledged {
            return Err(err("protocol", "이미 연결이 끝난 요청이에요"));
        }
        let response = TargetAbandoned {
            request_id: id.into(), target_path: done.target_path.clone(), preserved: true,
        };
        if s.abandoned { return Ok(response); }
        // 발행 결과와 source 세대는 그대로 둬. 파일 정리/재발행/경로 재검증을 하지 않아.
        d.unreserve_target(&s.path, id)?;
        w.cancel_target(label, id)?;
        if let Storage::New = &s.storage {
            e.abandon_completed(doc, id, version)?;
        }
        s.abandoned = true;
        Ok(response)
    }
}
fn display_path(p: &std::path::Path) -> Result<String, AppError> {
    p.to_str()
        .map(str::to_owned)
        .ok_or_else(|| err("scope", "표시할 수 없는 경로예요"))
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_new_document(
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    desktop: tauri::State<'_, DesktopState>,
    kind: String,
) -> Result<UntitledOpen, AppError> {
    let (w, d, label) = (
        windows.inner().clone(),
        desktop.inner().clone(),
        window.label().to_string(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        w.check_open_allowed(&label)?;
        let (id, t) = d.new_document(&kind)?;
        if let Err(x) = w.claim(&label, &t.document_id, &t.path) {
            let _ = d.release(&t.document_id);
            return Err(x);
        }
        Ok(UntitledOpen {
            untitled_id: id,
            ticket: t,
        })
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_pick(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    desktop: tauri::State<'_, DesktopState>,
    state: tauri::State<'_, TargetState>,
    exports: tauri::State<'_, ExportsState>,
    recovery: tauri::State<'_, RecoveryState>,
    dirs: tauri::State<'_, ManagedDirectories>,
    memos: tauri::State<'_, crate::memo_folder::MemoFolderState>,
    document_id: String,
    binding_generation: u64,
    suggested_stem: Option<String>,
) -> Result<Option<TargetTicket>, AppError> {
    windows.authorize(window.label(), &document_id)?;
    let mut file_name = target_file_name(desktop.inner(), recovery.inner(), &document_id)?;
    let untitled = desktop.untitled_kind(&document_id)?;
    let mut dialog = app.dialog().file().set_parent(&window);
    if let Some(kind) = untitled {
        // 이름 없는 새 문서는 첫 줄을 파일 이름으로 제안하고 메모 폴더에서 저장을 시작해.
        if let Some(stem) = suggested_stem.as_deref().and_then(crate::memo_folder::clean_stem) {
            file_name = format!("{stem}.{kind}");
        }
        let m = memos.inner().clone();
        if let Ok(Ok(root)) = tauri::async_runtime::spawn_blocking(move || m.ensure_root()).await {
            dialog = dialog.set_directory(root);
        }
    }
    let (send, recv) = std::sync::mpsc::channel();
    if let Some(extensions) = dialog_extensions(&file_name) {
        dialog = dialog.add_filter(crate::files::SAVE_FILTER_NAME, &extensions.iter().map(String::as_str).collect::<Vec<_>>());
    }
    dialog
        .set_file_name(file_name)
        .save_file(move |p| {
            let _ = send.send(p);
        });
    let (s, d, e, w, dirs, label) = (
        state.inner().clone(),
        desktop.inner().clone(),
        exports.inner().clone(),
        windows.inner().clone(),
        dirs.inner().clone(),
        window.label().to_string(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        let Some(p) = recv.recv().map_err(AppError::io)? else {
            return Ok(None);
        };
        let p = picked_save_path(p.into_path().map_err(AppError::io)?)?;
        let ticket = s.grant(
            &d,
            &e,
            &w,
            &dirs,
            &label,
            &document_id,
            binding_generation,
            p,
            true,
        )?;
        // 확인 전에 대상 revision을 고정하고 예약해. 확인 중 바뀐 대상은 commit CAS가 거부해.
        if s.needs_confirmation(&document_id, &ticket.request_id)?
            && !app
                .dialog()
                .message("선택한 기존 파일을 현재 문서 내용으로 교체할까요? 이전 편집 원본은 유지해요.")
                .parent(&window)
                .title("기존 파일 교체")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "교체".into(),
                    "취소".into(),
                ))
                .blocking_show()
        {
            s.cancel(&d, &e, &w, &document_id, &ticket.request_id)?;
            return Ok(None);
        }
        Ok(Some(ticket))
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_begin(
    state: tauri::State<'_, TargetState>,
    exports: tauri::State<'_, ExportsState>,
    request: TargetRequest,
) -> Result<TargetBegin, AppError> {
    let (s, e) = (state.inner().clone(), exports.inner().clone());
    tauri::async_runtime::spawn_blocking(move || s.begin(&e, request))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_chunk(
    state: tauri::State<'_, TargetState>,
    exports: tauri::State<'_, ExportsState>,
    document_id: String,
    request_id: String,
    sequence: u64,
    text: String,
) -> Result<(), AppError> {
    let (s, e) = (state.inner().clone(), exports.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        s.chunk(&e, &document_id, &request_id, sequence, &text)
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_commit(
    state: tauri::State<'_, TargetState>,
    desktop: tauri::State<'_, DesktopState>,
    exports: tauri::State<'_, ExportsState>,
    windows: tauri::State<'_, WindowState>,
    document_id: String,
    request_id: String,
) -> Result<TargetSaved, AppError> {
    let (s, d, e, w) = (
        state.inner().clone(),
        desktop.inner().clone(),
        exports.inner().clone(),
        windows.inner().clone(),
    );
    tauri::async_runtime::spawn_blocking(move || s.commit(&d, &e, &w, &document_id, &request_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_status(
    state: tauri::State<'_, TargetState>,
    document_id: String,
    request_id: String,
) -> Result<Option<TargetSaved>, AppError> {
    state.status(&document_id, &request_id)
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_cancel(
    state: tauri::State<'_, TargetState>,
    desktop: tauri::State<'_, DesktopState>,
    exports: tauri::State<'_, ExportsState>,
    windows: tauri::State<'_, WindowState>,
    document_id: String,
    request_id: String,
) -> Result<(), AppError> {
    let (s, d, e, w) = (
        state.inner().clone(),
        desktop.inner().clone(),
        exports.inner().clone(),
        windows.inner().clone(),
    );
    tauri::async_runtime::spawn_blocking(move || s.cancel(&d, &e, &w, &document_id, &request_id))
        .await
        .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_ack(
    state: tauri::State<'_, TargetState>,
    desktop: tauri::State<'_, DesktopState>,
    exports: tauri::State<'_, ExportsState>,
    windows: tauri::State<'_, WindowState>,
    document_id: String,
    request_id: String,
    saved_buffer_version: u64,
) -> Result<(), AppError> {
    let (s, d, e, w) = (
        state.inner().clone(),
        desktop.inner().clone(),
        exports.inner().clone(),
        windows.inner().clone(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        s.ack(&d, &e, &w, &document_id, &request_id, saved_buffer_version)
    })
    .await
    .map_err(AppError::io)?
}
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_target_abandon(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, TargetState>,
    desktop: tauri::State<'_, DesktopState>,
    exports: tauri::State<'_, ExportsState>,
    windows: tauri::State<'_, WindowState>,
    document_id: String,
    request_id: String,
    saved_buffer_version: u64,
) -> Result<TargetAbandoned, AppError> {
    let (s, d, e, w, label) = (state.inner().clone(), desktop.inner().clone(),
        exports.inner().clone(), windows.inner().clone(), window.label().to_string());
    tauri::async_runtime::spawn_blocking(move || {
        s.abandon(&d, &e, &w, &label, &document_id, &request_id, saved_buffer_version)
    }).await.map_err(AppError::io)?
}
#[cfg(test)]
#[path = "document_target_tests.rs"]
mod tests;
