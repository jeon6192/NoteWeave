//! 실제 호출 창의 소유권 경계. GUI 동작은 사용자가 해당 명령을 실행할 때만 호출돼.
use crate::{
    desktop::{self, DesktopPendingOpen, DesktopPickedFiles, DesktopReadTicket, DesktopRejectedFile, DesktopState},
    drafts::{self, DraftOpen, DraftState},
    exports::{self, ExportSaved, ExportsState},
    files::AppError,
    recents::{self, RecentOpen, RecentsState},
    window_state::{CancelResolution, ExitApproval, ExitIntent, ExitPrepare, WindowState},
};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{Emitter, Manager};
const PREPARE: &str = "noteweave:prepare-exit";
const CANCELLED: &str = "noteweave:exit-cancelled";
const CHANGED: &str = "noteweave:document-changed";
static CHANGE_SEQUENCE: AtomicU64 = AtomicU64::new(1);
#[derive(Clone)]
pub struct ManagedDirectories {
    pub notes: PathBuf,
    pub recovery: PathBuf,
    pub cache: PathBuf,
    pub state: PathBuf,
}
impl ManagedDirectories {
    pub(crate) fn private(&self, path: &Path) -> bool {
        [&self.notes, &self.recovery, &self.cache, &self.state]
            .iter()
            .any(|root| path.starts_with(root))
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentChanged {
    sequence: u64,
    kind: &'static str,
    document_id: String,
    revision: String,
    saved_buffer_version: u64,
    notice: Option<String>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitCancelled {
    round_id: String,
    reason: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewWindow {
    window_label: String,
}
fn error(kind: &str, text: &str) -> AppError {
    AppError::new(kind, text)
}
fn emit_prepare(
    app: &tauri::AppHandle,
    labels: &[String],
    prepare: &ExitPrepare,
) -> Result<(), AppError> {
    let windows = app.state::<WindowState>();
    for label in labels {
        if windows.initialized(label)? {
            app.emit_to(label, PREPARE, prepare)
                .map_err(AppError::io)?;
            // 저장 확인은 창 안에 떠서, 최소화돼 있으면 종료가 멈춘 것처럼 보여.
            if let Some(window) = app.get_webview_window(label) {
                if window.is_minimized().unwrap_or(false) {
                    let _ = window.unminimize();
                }
            }
        }
    }
    Ok(())
}
/// 최소화된 창도 꺼내서 앞으로 가져와.
fn reveal(app: &tauri::AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
    }
}
fn focused(app: &tauri::AppHandle, labels: &[String]) -> Option<String> {
    labels
        .iter()
        .find(|label| {
            app.get_webview_window(label)
                .is_some_and(|w| w.is_focused().unwrap_or(false))
        })
        .cloned()
}
/// Dock 아이콘을 눌렀는데 보이는 창이 없을 때야.
pub fn reveal_first(app: &tauri::AppHandle) {
    let windows = app.state::<WindowState>();
    let first = windows.live_labels().ok().and_then(|labels| labels.first().cloned())
        .or_else(|| windows.labels().ok().and_then(|labels| labels.first().cloned()));
    if let Some(label) = first {
        reveal(app, &label);
    }
}
/// 메뉴 막대 명령을 초점 창에 보내. 초점 창이 없으면 첫 창을 꺼내고,
/// 보고 있지 않던 문서를 바꾸지 않게 새로 여는 명령만 이어서 보내.
pub fn menu_command(app: &tauri::AppHandle, event: &str, command: &str) {
    let windows = app.state::<WindowState>();
    let Ok(labels) = windows.live_labels() else { return };
    let label = match focused(app, &labels) {
        Some(label) => label,
        None => {
            let Some(label) = labels.first().cloned() else { return };
            reveal(app, &label);
            if !matches!(command, "new-document" | "open" | "new-window" | "preferences") {
                return;
            }
            label
        }
    };
    if windows.initialized(&label).unwrap_or(false) {
        let _ = app.emit_to(&label, event, command);
    }
}
/// macOS가 종료 답을 기다리고 있으면 답하고 true를 돌려줘.
fn answer_termination(terminate: bool) -> bool {
    #[cfg(target_os = "macos")]
    return crate::macos_termination::answer(terminate);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = terminate;
        false
    }
}
fn emit_cancel(app: &tauri::AppHandle, labels: Vec<String>, round_id: &str, reason: &str) {
    let windows = app.state::<WindowState>();
    for label in labels {
        if !windows.initialized(&label).unwrap_or(false) {
            continue;
        }
        let _ = app.emit_to(
            &label,
            CANCELLED,
            ExitCancelled {
                round_id: round_id.into(),
                reason: reason.into(),
            },
        );
    }
}
fn begin_exit(
    app: &tauri::AppHandle,
    label: &str,
    intent: ExitIntent,
) -> Result<ExitPrepare, AppError> {
    let windows = app.state::<WindowState>();
    let start = windows.begin_exit(label, intent)?;
    if start.newly_started {
        if let Err(e) = emit_prepare(app, &start.targets, &start.preparation) {
            let targets = windows.cancel_exit(label, &start.preparation.round_id)?;
            emit_cancel(
                app,
                targets,
                &start.preparation.round_id,
                "종료 알림을 전달하지 못해 종료를 취소했어요",
            );
            return Err(e);
        }
    }
    Ok(start.preparation)
}
pub fn request_app_exit(app: &tauri::AppHandle) -> Result<(), AppError> {
    let windows = app.state::<WindowState>();
    let labels = windows.live_labels()?;
    let Some(label) = labels.first() else {
        if windows.labels()?.is_empty() {
            return Err(error("scope", "종료를 확인할 창이 없어요"));
        }
        // 남은 창이 모두 화면을 잃어서 확인할 문서가 없어.
        app.state::<crate::DesktopExitAllowed>()
            .0
            .store(true, Ordering::Release);
        app.exit(0);
        return Ok(());
    };
    begin_exit(app, label, ExitIntent::App).map(|_| ())
}
#[tauri::command]
pub async fn desktop_new_window(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
) -> Result<NewWindow, AppError> {
    windows.known(window.label())?;
    let label = windows.reserve()?;
    // 첫 창(tauri.conf.json)과 같은 크기·제목줄을 써.
    let builder = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("NoteWeave")
    .inner_size(1200.0, 800.0)
    .min_inner_size(640.0, 420.0)
    .incognito(crate::isolated_data().is_some());
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(18.0, 25.0));
    match builder.build() {
        Ok(_) => Ok(NewWindow {
            window_label: label,
        }),
        Err(e) => {
            let removed = windows.remove(&label)?;
            finish_removed(&app, removed);
            Err(AppError::io(e))
        }
    }
}
#[tauri::command]
pub fn desktop_window_ready(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
) -> Result<(), AppError> {
    let label = window.label();
    if let Some(prepare) = windows.ready(label)? {
        app.emit_to(label, PREPARE, prepare)
            .map_err(AppError::io)?;
    }
    if windows.pending(label)?.is_some() {
        app.emit_to(label, "noteweave:open-requested", ())
            .map_err(AppError::io)?;
    }
    Ok(())
}
#[tauri::command(rename_all = "camelCase")]
pub fn desktop_request_exit(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    intent: ExitIntent,
) -> Result<ExitPrepare, AppError> {
    begin_exit(&app, window.label(), intent)
}
#[tauri::command(rename_all = "camelCase")]
pub fn desktop_exit_ready(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    round_id: String,
) -> Result<(), AppError> {
    match windows.approve_exit(window.label(), &round_id)? {
        ExitApproval::Waiting => Ok(()),
        ExitApproval::Commit {
            preparation,
            targets,
        } => {
            let last = windows.labels()?.len() == targets.len();
            if preparation.intent == ExitIntent::App {
                app.state::<crate::DesktopExitAllowed>()
                    .0
                    .store(true, std::sync::atomic::Ordering::Release);
                if !answer_termination(true) {
                    app.exit(0);
                }
                return Ok(());
            }
            if last {
                app.state::<crate::DesktopExitAllowed>()
                    .0
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            for label in &targets {
                let result = app
                    .get_webview_window(label)
                    .ok_or_else(|| error("scope", "종료할 창이 없어요"))
                    .and_then(|w| w.destroy().map_err(AppError::io));
                if let Err(e) = result {
                    app.state::<crate::DesktopExitAllowed>()
                        .0
                        .store(false, std::sync::atomic::Ordering::Release);
                    let labels = windows.abort_committed(&round_id)?;
                    emit_cancel(
                        &app,
                        labels,
                        &round_id,
                        "창을 닫지 못해 편집 상태를 유지했어요",
                    );
                    return Err(e);
                }
            }
            Ok(())
        }
    }
}
#[tauri::command(rename_all = "camelCase")]
pub fn desktop_exit_cancel(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    round_id: String,
) -> Result<(), AppError> {
    if app
        .state::<crate::DesktopExitAllowed>()
        .0
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Err(error("busy", "앱 종료가 이미 확정됐어요"));
    }
    match windows.cancel_or_recover(window.label(), &round_id)? {
        CancelResolution::Cancelled(labels) => {
            emit_cancel(
                &app,
                labels,
                &round_id,
                "종료를 취소했어요. 편집 내용을 유지해요",
            );
            answer_termination(false);
        }
        CancelResolution::Stale(current) => {
            emit_cancel(
                &app,
                vec![window.label().into()],
                &round_id,
                "이전 종료 확인은 이미 끝났어요. 현재 창의 입력을 복원해 주세요",
            );
            if let Some(prepare) = current {
                app.emit_to(window.label(), PREPARE, prepare)
                    .map_err(AppError::io)?;
            }
        }
    }
    Ok(())
}
fn assign_open(
    desktop: &DesktopState,
    windows: &WindowState,
    label: &str,
    path: std::path::PathBuf,
) -> Result<DesktopPendingOpen, AppError> {
    let pending = desktop.enqueue_open(path)?;
    if let Err(e) = windows.queue(label, pending.clone()) {
        desktop.dismiss(&pending.request_id)?;
        return Err(e);
    }
    Ok(pending)
}
pub fn queue_open(app: &tauri::AppHandle, path: std::path::PathBuf) -> Result<(), AppError> {
    let windows = app.state::<WindowState>();
    let labels = windows.live_labels()?;
    let focus = focused(app, &labels);
    let label = focus
        .as_ref()
        .or_else(|| labels.first())
        .ok_or_else(|| error("scope", "파일을 받을 창이 없어요"))?;
    let desktop = app.state::<DesktopState>();
    let pending = assign_open(&desktop, &windows, label, path)?;
    if windows.initialized(label)? {
        if focus.is_none() {
            reveal(app, label);
        }
        app.emit_to(label, "noteweave:open-requested", pending)
            .map_err(AppError::io)?;
    }
    Ok(())
}
/// 화면 프로세스가 종료된 창을 정리하고 다시 불러와. 저장하지 않은 내용은 복구 기록에만 남아 있어.
#[cfg(target_os = "macos")]
pub fn renderer_terminated(webview: &tauri::Webview) {
    let (app, label) = (webview.app_handle(), webview.label());
    let windows = app.state::<WindowState>();
    let Ok(lost) = windows.renderer_lost(label, std::time::Instant::now()) else {
        return;
    };
    if let Some(cancelled) = &lost.cancelled {
        if let Ok(labels) = windows.labels() {
            emit_cancel(
                app,
                labels,
                &cancelled.round_id,
                "종료 확인 중 창 하나가 멈춰서 종료를 취소했어요",
            );
        }
        answer_termination(false);
    }
    release_window_work(app, label);
    release_owned(app, lost.documents);
    if lost.reload {
        crate::keep_desktop_open_error(app, "창이 갑자기 멈춰서 다시 불러왔어요. 저장하지 않은 내용은 복구 기록에서 찾아봐 주세요".into());
        if webview.reload().is_ok() {
            return;
        }
    }
    let others = windows.live_labels().is_ok_and(|labels| labels.iter().any(|x| x != label));
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .message(if others {
            "창이 계속 멈춰서 다시 불러오지 않았어요. 이 창을 닫고 새 창을 열거나 NoteWeave를 다시 실행해 주세요. 저장하지 않은 내용은 복구 기록에서 찾아봐 주세요."
        } else {
            "창이 계속 멈춰서 다시 불러오지 않았어요. NoteWeave를 다시 실행해 주세요. 저장하지 않은 내용은 복구 기록에서 찾아봐 주세요."
        })
        .title("NoteWeave")
        .show(|_| {});
}
/// 화면이 없는 창은 닫기 확인에 답할 수 없어서 바로 닫아.
pub fn close_requested(app: &tauri::AppHandle, label: &str) {
    if app.state::<WindowState>().renderer_missing(label).unwrap_or(false) {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
}
pub fn destroyed(app: &tauri::AppHandle, label: &str) {
    let windows = app.state::<WindowState>();
    let Ok(removed) = windows.remove(label) else {
        return;
    };
    release_window_work(app, label);
    finish_removed(app, removed);
}
fn finish_removed(app: &tauri::AppHandle, removed: crate::window_state::RemovedWindow) {
    let windows = app.state::<WindowState>();
    if let Some(cancelled) = removed.cancelled {
        if let Ok(labels) = windows.labels() {
            emit_cancel(
                app,
                labels,
                &cancelled.round_id,
                "종료 확인 중 창 상태가 바뀌어 나머지 창의 종료를 취소했어요",
            );
        }
        if !removed.last {
            answer_termination(false);
        }
    }
    if let Ok(labels) = windows.live_labels() {
        let desktop = app.state::<DesktopState>();
        for pending in removed.pending {
            if let Some(target) = labels.first() {
                if windows.queue(target, pending.clone()).is_ok() {
                    if windows.initialized(target).unwrap_or(false) {
                        let _ = app.emit_to(target, "noteweave:open-requested", ());
                    }
                    continue;
                }
            }
            let _ = desktop.dismiss(&pending.request_id);
        }
    }
    release_owned(app, removed.documents);
    if removed.last {
        app.state::<crate::DesktopExitAllowed>()
            .0
            .store(true, std::sync::atomic::Ordering::Release);
        if !answer_termination(true) {
            app.exit(0);
        }
    }
}
/// 화면이 사라진 창이 시킨 가져오기와 메모 찾기를 멈춰.
fn release_window_work(app: &tauri::AppHandle, label: &str) {
    crate::notes_import::release_window(app, label);
    if let Err(e) = app.state::<crate::memo_folder::MemoFolderState>().searches().cancel_window(label) {
        eprintln!("창 닫기 메모 찾기 취소 실패: {}", e.kind);
    }
}
/// 화면이 사라진 창의 문서·복구·내보내기 요청을 회수해.
fn release_owned(app: &tauri::AppHandle, documents: Vec<String>) {
    let desktop = app.state::<DesktopState>().inner().clone();
    let cleanup_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        for doc in documents {
            if let Err(e) = desktop.release(&doc) {
                eprintln!("창 닫기 자원 정리 실패: {}", e.kind);
            } else {
                release_sidecars(&cleanup_app, &doc);
            }
        }
    });
}
// 성공한 Desktop 해제 뒤만 수행해. 복구/사본 파일은 그대로 두고 늦은 요청 권한을 회수해.
fn release_sidecars(app: &tauri::AppHandle, doc: &str) {
    let results = [
        app.state::<crate::recovery::RecoveryState>().release_document(doc),
        app.state::<ExportsState>().release_document(doc),
        app.state::<crate::document_target::TargetState>().release_document(app.state::<DesktopState>().inner(),app.state::<ExportsState>().inner(),app.state::<WindowState>().inner(),doc),
    ];
    for error in results.into_iter().filter_map(Result::err) {
        let _ = app.emit(CHANGED, DocumentChanged {
            sequence: CHANGE_SEQUENCE.fetch_add(1, Ordering::Relaxed), kind: "released",
            document_id: doc.into(), revision: String::new(), saved_buffer_version: 0,
            notice: Some(format!("문서는 닫았지만 별도 요청 자원 회수에 실패했어요. 파일은 보존했어요: {}", error.kind)),
        });
        eprintln!("별도 요청 자원 회수 실패: {}", error.kind);
    }
}
fn own_ticket(
    app: &tauri::AppHandle,
    windows: &WindowState,
    desktop: &DesktopState,
    label: &str,
    generation: u64,
    ticket: DesktopReadTicket,
) -> Result<DesktopReadTicket, AppError> {
    own_ticket_with_policy(app, windows, desktop, label, generation, ticket, false)
}
fn own_ticket_with_policy(
    app: &tauri::AppHandle,
    windows: &WindowState,
    desktop: &DesktopState,
    label: &str,
    generation: u64,
    ticket: DesktopReadTicket,
    recovery: bool,
) -> Result<DesktopReadTicket, AppError> {
    if let Some(dirs) = app.try_state::<ManagedDirectories>() {
        if Path::new(&ticket.path).starts_with(&dirs.cache) || Path::new(&ticket.path).starts_with(&dirs.state) {
            let _=desktop.release(&ticket.document_id);
            return Err(error("scope","내부 문서 자원은 일반 파일 열기로 접근하지 않아요"));
        }
        let managed = Path::new(&ticket.path).starts_with(&dirs.recovery);
        if managed != recovery {
            let _ = desktop.cancel_read(&ticket.document_id, &ticket.read_id);
            let _ = desktop.release(&ticket.document_id);
            return Err(error("scope", "보호된 복구 본문은 복구 목록에서 열어 주세요. 일반 파일 열기/저장으로 복구 기록을 바꾸지 않아요"));
        }
    }
    match windows.claim_opened(label, generation, &ticket.document_id, &ticket.path) {
        Ok(()) => {
            let kind=if recovery {"recovery"} else if app.try_state::<ManagedDirectories>().is_some_and(|d|Path::new(&ticket.path).starts_with(&d.notes)){"appNote"}else{"external"};
            desktop.set_source_kind(&ticket.document_id,kind)?;
            Ok(ticket)
        },
        Err(e) => {
            let _ = desktop.cancel_read(&ticket.document_id, &ticket.read_id);
            let _ = desktop.release(&ticket.document_id);
            if e.kind == "already_open" {
                if let Ok(Some(owner)) = windows.owner_for_path(&ticket.path) {
                    reveal(app, &owner);
                }
            }
            Err(e)
        }
    }
}
#[tauri::command(rename = "desktop_save_commit", rename_all = "camelCase")]
pub async fn owned_desktop_save_commit(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
) -> Result<crate::files::SaveResult, AppError> {
    let saved = desktop::desktop_save_commit(state, document_id.clone(), request_id).await?;
    let _ = app.emit(
        CHANGED,
        DocumentChanged {
            sequence: CHANGE_SEQUENCE.fetch_add(1, Ordering::Relaxed),
            kind: "saved",
            document_id,
            revision: saved.revision.clone(),
            saved_buffer_version: saved.saved_buffer_version,
            notice: None,
        },
    );
    Ok(saved)
}
pub fn authorize_protected_write(
    dirs: &ManagedDirectories,
    windows: &WindowState,
    label: &str,
    command: &str,
    payload: &serde_json::Value,
) -> Result<(), AppError> {
    if command == "desktop_save_begin" {
        if let Some(doc) = payload
            .get("request")
            .and_then(|v| v.get("documentId"))
            .and_then(|v| v.as_str())
        {
            if Path::new(&windows.document_path(label, doc)?).starts_with(&dirs.recovery) {
                return Err(error(
                    "scope",
                    "복구 사본 파일에는 직접 저장할 수 없어요. 다른 이름으로 저장해 주세요",
                ));
            }
        }
    }
    Ok(())
}
/// 창 하나의 문서 한도(desktop.ts MAX_OPEN_DOCUMENTS)와 같게 두어, 메모·최근 문서 열기도 쓰는 대기열 32칸을 다 채우지 않아.
const MAX_PICKED_FILES: usize = 12;
/// 고른 파일을 이 창의 열기 대기열에 넣어. 본문은 화면이 desktop_open_pending으로 하나씩 읽어.
#[tauri::command(rename = "desktop_pick_files")]
pub async fn owned_desktop_pick_files(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, DesktopState>,
) -> Result<Option<DesktopPickedFiles>, AppError> {
    windows.check_open_allowed(window.label())?;
    let Some(paths) = desktop::pick_files(&app).await? else {
        return Ok(None);
    };
    let (w, d, label) = (windows.inner().clone(), state.inner().clone(), window.label().to_owned());
    tauri::async_runtime::spawn_blocking(move || {
        let mut picked = DesktopPickedFiles { pending: Vec::new(), rejected: Vec::new() };
        for (index, path) in paths.into_iter().enumerate() {
            let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if index >= MAX_PICKED_FILES {
                picked.rejected.push(DesktopRejectedFile { name, message: "한 번에 12개까지 열 수 있어요".into() });
                continue;
            }
            match assign_open(&d, &w, &label, path) {
                Ok(pending) => picked.pending.push(pending),
                Err(e) => picked.rejected.push(DesktopRejectedFile { name, message: e.message }),
            }
        }
        Some(picked)
    })
    .await
    .map_err(AppError::io)
}
#[tauri::command(rename = "desktop_pending_open")]
pub fn owned_desktop_pending_open(
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
) -> Result<Option<DesktopPendingOpen>, AppError> {
    windows.pending(window.label())
}
#[tauri::command(rename = "desktop_open_pending", rename_all = "camelCase")]
pub async fn owned_desktop_open_pending(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, DesktopState>,
    request_id: String,
) -> Result<DesktopReadTicket, AppError> {
    let generation = windows.generation(window.label())?;
    windows.check_open_allowed(window.label())?;
    windows.authorize_pending(window.label(), &request_id)?;
    let d = state.inner().clone();
    let r = desktop::desktop_open_pending(state, request_id.clone()).await;
    // 실패한 열기 요청도 소비해 뒤의 파일 요청을 계속 처리할 수 있어. 원본/버퍼는 삭제하지 않아.
    d.dismiss(&request_id)?;
    windows.dismiss(window.label(), &request_id)?;
    let ticket = r?;
    own_ticket(&app, &windows, &d, window.label(), generation, ticket)
}
#[tauri::command(rename = "desktop_release", rename_all = "camelCase")]
pub async fn owned_desktop_release(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, DesktopState>,
    document_id: String,
) -> Result<(), AppError> {
    windows.authorize(window.label(), &document_id)?;
    desktop::desktop_release(state, document_id.clone()).await?;
    let cleanup_id = document_id.clone();
    tauri::async_runtime::spawn_blocking(move || release_sidecars(&app, &cleanup_id)).await.map_err(AppError::io)?;
    windows.release(window.label(), &document_id)
}
#[tauri::command(rename = "memo_open", rename_all = "camelCase")]
pub async fn owned_memo_open(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, crate::memo_folder::MemoFolderState>,
    desktop: tauri::State<'_, DesktopState>,
    name: String,
) -> Result<DesktopReadTicket, AppError> {
    let generation = windows.generation(window.label())?;
    let (s, d) = (state.inner().clone(), desktop.inner().clone());
    let opener = d.clone();
    let ticket = tauri::async_runtime::spawn_blocking(move || s.open(&opener, &name))
        .await
        .map_err(AppError::io)??;
    own_ticket(&app, &windows, &d, window.label(), generation, ticket)
}
#[tauri::command(rename = "draft_open", rename_all = "camelCase")]
pub async fn owned_draft_open(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, DraftState>,
    desktop: tauri::State<'_, DesktopState>,
    draft_id: String,
) -> Result<DraftOpen, AppError> {
    let generation = windows.generation(window.label())?;
    let d = desktop.inner().clone();
    let mut opened = drafts::draft_open(state, desktop, draft_id).await?;
    opened.ticket = own_ticket(&app, &windows, &d, window.label(), generation, opened.ticket)?;
    Ok(opened)
}
#[tauri::command(rename = "recents_open", rename_all = "camelCase")]
pub async fn owned_recents_open(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, RecentsState>,
    desktop: tauri::State<'_, DesktopState>,
    recent_id: String,
) -> Result<RecentOpen, AppError> {
    let generation = windows.generation(window.label())?;
    let d = desktop.inner().clone();
    let mut opened = recents::recents_open(state, desktop, recent_id).await?;
    opened.ticket = own_ticket(&app, &windows, &d, window.label(), generation, opened.ticket)?;
    Ok(opened)
}
#[tauri::command(rename = "recovery_open", rename_all = "camelCase")]
pub async fn owned_recovery_open(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, crate::recovery::RecoveryState>,
    desktop: tauri::State<'_, DesktopState>,
    recovery_id: String,
) -> Result<crate::recovery::RecoveryOpen, AppError> {
    let generation = windows.generation(window.label())?;
    let d = desktop.inner().clone();
    let mut opened = crate::recovery::recovery_open(state, desktop, recovery_id).await?;
    opened.ticket = own_ticket_with_policy(&app, &windows, &d, window.label(), generation, opened.ticket, true)?;
    Ok(opened)
}
#[tauri::command(rename = "desktop_export_commit", rename_all = "camelCase")]
pub async fn owned_desktop_export_commit(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    windows: tauri::State<'_, WindowState>,
    state: tauri::State<'_, ExportsState>,
    desktop: tauri::State<'_, DesktopState>,
    document_id: String,
    request_id: String,
) -> Result<ExportSaved, AppError> {
    let generation = windows.generation(window.label())?;
    let d = desktop.inner().clone();
    let mut saved = exports::desktop_export_commit(state, desktop, document_id, request_id).await?;
    if let Some(ticket) = saved.ticket.take() {
        match own_ticket(&app, &windows, &d, window.label(), generation, ticket) {
            Ok(t) => saved.ticket = Some(t),
            Err(e) => {
                saved.open_error = Some(format!(
                    "사본 파일은 저장됐지만 자동 열기를 하지 못했어요: {e}"
                ))
            }
        }
    }
    Ok(saved)
}
fn inspect_ids(
    value: &serde_json::Value,
    depth: usize,
    budget: &mut usize,
    ids: &mut Vec<String>,
) -> Result<(), AppError> {
    if depth > 8 || *budget == 0 {
        return Err(error("protocol", "요청이 너무 복잡해서 처리하지 않았어요"));
    }
    *budget -= 1;
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if k == "documentId" || k == "sourceDocumentId" {
                    ids.push(
                        v.as_str()
                            .ok_or_else(|| error("protocol", "문서 ID가 문자열이 아니에요"))?
                            .into(),
                    );
                } else if v.is_object() || v.is_array() {
                    inspect_ids(v, depth + 1, budget, ids)?;
                }
            }
        }
        serde_json::Value::Array(rows) => {
            for row in rows {
                if row.is_object() || row.is_array() {
                    inspect_ids(row, depth + 1, budget, ids)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}
pub fn authorize_message(
    windows: &WindowState,
    label: &str,
    command: &str,
    payload: &serde_json::Value,
) -> Result<(), AppError> {
    windows.known(label)?;
    if matches!(
        command,
        "desktop_new_document"
            | "desktop_pick_files"
            | "desktop_open_pending"
            | "draft_open"
            | "memo_open"
            | "recents_open"
            | "recovery_open"
            | "desktop_export_pick"
    ) {
        windows.check_open_allowed(label)?;
    }
    let mut ids = Vec::new();
    inspect_ids(payload, 0, &mut 2048, &mut ids)?;
    for id in ids {
        windows.authorize(label, &id)?;
    }
    if command == "desktop_open_pending" {
        let id = payload
            .get("requestId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| error("protocol", "파일 열기 요청 ID가 없어요"))?;
        windows.authorize_pending(label, id)?;
    }
    Ok(())
}
#[cfg(test)]
#[path = "window_host_tests.rs"]
mod tests;
