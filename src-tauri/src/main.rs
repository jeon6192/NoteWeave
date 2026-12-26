mod encoding;
mod files;
mod desktop;
mod preferences;
mod drafts;
mod state_store;
mod recents;
mod exports;
mod document_target;
mod window_state;
mod window_host;
mod recovery;
mod memo_folder;
mod memo_search;
mod memo_attachments;
mod notes_import;
#[cfg(target_os = "macos")]
mod macos_termination;
use std::sync::{atomic::{AtomicBool, Ordering}, Mutex};
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
extern "C" {
    fn noteweave_enable_key_repeat();
}

#[derive(Default)]
struct DesktopExitAllowed(AtomicBool);
#[derive(Default)]
struct DesktopOpenErrors(Mutex<Vec<String>>);

fn accept_desktop_urls(app: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    for url in urls {
        let result = url.to_file_path()
            .map_err(|_| "이 Mac에 있는 파일만 열 수 있어요".to_owned())
            .and_then(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                window_host::queue_open(app, path).map_err(|e| format!("{name}: {}", e.message))
            });
        if let Err(message) = result {
            report_desktop_open_error(app, message);
        }
    }
}

/// 화면이 다음에 준비될 때 보여 줄 안내를 남겨.
fn keep_desktop_open_error(app: &tauri::AppHandle, message: String) {
    if let Ok(mut errors) = app.state::<DesktopOpenErrors>().0.lock() {
        if errors.len() == 16 { errors.remove(0); }
        errors.push(message);
    }
}

fn report_desktop_open_error(app: &tauri::AppHandle, message: String) {
    keep_desktop_open_error(app, message.clone());
    let _ = app.emit("noteweave:open-error", message);
}

#[tauri::command]
fn desktop_take_open_errors(state: tauri::State<'_, DesktopOpenErrors>) -> Result<Vec<String>, String> {
    let mut errors = state.0.lock().map_err(|_| "파일 열기 오류 상태를 확인하지 못했어요")?;
    Ok(std::mem::take(&mut *errors))
}

/// 사용자 자료와 떨어진 곳에서 앱을 시험할 때 쓰는 폴더야. 지정하면 설정·메모·복구 기록을 모두 그 아래에 둬.
/// 값이 잘못됐을 때 평소 자료를 쓰면 안 돼서 앱을 시작하지 않아.
pub(crate) fn isolated_data() -> Option<std::path::PathBuf> {
    static ROOT: std::sync::OnceLock<Option<std::path::PathBuf>> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        let path = std::path::PathBuf::from(std::env::var_os("NOTEWEAVE_DATA_DIR")?);
        // 저장과 복구는 상위 경로의 링크를 거부해. macOS의 /tmp는 링크라서 실제 경로로 바꿔 써.
        let ready = if path.is_absolute() { std::fs::create_dir_all(&path).and_then(|()| std::fs::canonicalize(&path)) } else { Err(std::io::Error::other("절대 경로가 아니에요")) };
        // temp가 링크면 폴더 밖을 정리하게 돼.
        let ready = ready.and_then(|root| if root.join("temp").is_symlink() { Err(std::io::Error::other("안에 있는 temp가 링크예요")) } else { Ok(root) });
        Some(ready.unwrap_or_else(|error| {
            eprintln!("NOTEWEAVE_DATA_DIR를 쓸 수 없어서 시작하지 않았어요: {error}");
            std::process::exit(2);
        }))
    }).clone()
}

fn main() {
    // 값이 잘못됐으면 평소 앱의 설정을 하나도 건드리기 전에 끝나야 해.
    isolated_data();
    #[cfg(target_os = "macos")]
    // SAFETY: 인자 없는 C 함수야. AppKit과 WKWebView 초기화 전에 호출해.
    unsafe {
        noteweave_enable_key_repeat();
    }

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(DesktopExitAllowed::default())
        .manage(DesktopOpenErrors::default());
    #[cfg(target_os = "macos")]
    {
        builder = builder.on_web_content_process_terminate(window_host::renderer_terminated);
    }
    let mut startup_urls = Vec::new();
    let mut context = tauri::generate_context!();
    // 자료 폴더를 따로 주면 웹 화면 저장소도 평소 앱과 나눠. 디스크에 남기지 않아.
    if isolated_data().is_some() {
        for window in &mut context.config_mut().app.windows { window.incognito = true; }
    }
    builder
        .setup(move |app| {
            let isolated = isolated_data();
            let cache_directory = match &isolated { Some(root) => root.join("cache"), None => app.path().app_cache_dir()? };
            let state = desktop::DesktopState::new(cache_directory.join("save-staging"))?;
            app.manage(state);
            app.manage(window_state::WindowState::default());
            app.manage(document_target::TargetState::new(cache_directory.join("targets-v1")));
            app.manage(exports::ExportsState::new(cache_directory.join("exports-v1")));
            let state_directory = match &isolated { Some(root) => root.join("state-v1"), None => app.path().app_config_dir()?.join("state-v1") };
            if let Err(error) = state_store::StateStore::new(state_directory.join("recent.json"), 256 * 1024).prepare_directory() {
                report_desktop_open_error(app.handle(), format!("최근/폴더 기록 폴더 준비에 실패했어요. 파일 편집은 유지해요: {error}"));
            }
            let notes_directory = match &isolated { Some(root) => root.join("notes-v1"), None => app.path().app_data_dir()?.join("notes-v1") };
            app.manage(recents::RecentsState::new(state_directory.join("recent.json"))
                .with_owned_directories(vec![notes_directory.clone(), notes_directory.parent().ok_or("메모 부모 경로가 없어요")?.join("recovery-v1")]));
            let recovery_directory = notes_directory.parent().ok_or("메모 부모 경로가 없어요")?.join("recovery-v1");
            app.manage(recovery::RecoveryState::new(recovery_directory.clone()));
            app.manage(window_host::ManagedDirectories { notes: notes_directory.clone(), recovery: recovery_directory, cache: cache_directory, state: state_directory.clone() });
            app.manage(drafts::DraftState::new(notes_directory));
            // 사용자가 Finder에서도 보는 메모 폴더야.
            let memo_root = match &isolated { Some(root) => root.join("memos"), None => app.path().document_dir()?.join("NoteWeave") };
            app.manage(memo_folder::MemoFolderState::new(memo_root, state_directory.join("memo-pins.json")));
            let import_temp = match &isolated { Some(root) => root.join("temp"), None => std::env::temp_dir() };
            std::fs::create_dir_all(&import_temp)?;
            let import_temp = std::fs::canonicalize(import_temp)?;
            let notes_import = notes_import::NotesImportState::new(import_temp, state_directory.join("apple-notes-import.jsonl"));
            notes_import.clean_left_behind();
            app.manage(notes_import);
            let preferences_directory = match &isolated { Some(root) => root.join("display-v1"), None => app.path().app_config_dir()?.join("display-v1") };
            app.manage(preferences::PreferencesState::new(preferences_directory));
            #[cfg(target_os = "macos")]
            {
                macos_termination::install(app.handle())?;
                use tauri::menu::{Menu, MenuItem, PredefinedMenuItem as System, Submenu, WINDOW_SUBMENU_ID};
                // 창 안에는 글자 메뉴를 두지 않아서, 모든 명령을 macOS 메뉴 막대에서도 찾을 수 있게 해.
                let item = |id: &str, title: &str, key: Option<&str>| MenuItem::with_id(app, id, title, true, key);
                let line = || System::separator(app);
                // macOS의 predefined Quit는 NSApplication terminate:로 바로 가서
                // RunEvent::ExitRequested를 우회해. 같은 dirty 확인으로 직접 연결해.
                let application = Submenu::with_items(app, "NoteWeave", true, &[
                    &System::about(app, Some("NoteWeave에 관하여"), None)?, &line()?,
                    &item("ui:preferences", "표시 설정…", Some("CmdOrCtrl+,"))?, &line()?,
                    &System::services(app, Some("서비스"))?, &line()?,
                    &System::hide(app, Some("NoteWeave 가리기"))?, &System::hide_others(app, Some("기타 가리기"))?, &System::show_all(app, Some("모두 보기"))?, &line()?,
                    &item("noteweave-quit", "NoteWeave 종료", Some("CmdOrCtrl+Q"))?,
                ])?;
                let file = Submenu::with_items(app, "파일", true, &[
                    &item("new-document", "새 문서", Some("CmdOrCtrl+N"))?, &item("ui:new-window", "새 창", None)?, &line()?,
                    &item("open", "열기…", Some("CmdOrCtrl+O"))?, &item("ui:quick-open", "이름으로 열기…", Some("CmdOrCtrl+P"))?, &item("ui:reopen-tab", "닫은 탭 다시 열기", Some("CmdOrCtrl+Shift+T"))?, &line()?,
                    &item("ui:import-apple-notes", "Apple 메모 가져오기…", None)?, &line()?,
                    &item("save", "저장", Some("CmdOrCtrl+S"))?, &item("save-as", "다른 이름으로 저장…", Some("CmdOrCtrl+Shift+S"))?, &item("save-copy", "사본 저장…", None)?, &line()?,
                    &item("ui:compare", "디스크와 비교", None)?, &item("ui:reload-file", "디스크에서 다시 읽기", None)?, &item("ui:copy-path", "파일 경로 복사", Some("CmdOrCtrl+Alt+C"))?, &line()?,
                    &item("ui:close-tab", "탭 닫기", Some("CmdOrCtrl+W"))?, &item("ui:close-window", "창 닫기", Some("CmdOrCtrl+Shift+W"))?,
                ])?;
                let edit = Submenu::with_items(app, "편집", true, &[
                    &System::undo(app, Some("실행 취소"))?, &System::redo(app, Some("실행 복귀"))?, &line()?,
                    &System::cut(app, Some("오려두기"))?, &System::copy(app, Some("복사하기"))?, &System::paste(app, Some("붙여넣기"))?, &System::select_all(app, Some("모두 선택"))?, &line()?,
                    &item("ui:find", "찾기…", Some("CmdOrCtrl+F"))?, &item("ui:replace", "바꾸기…", Some("CmdOrCtrl+R"))?, &item("ui:search-tabs", "열린 탭에서 찾기…", Some("CmdOrCtrl+Shift+F"))?, &line()?,
                    &item("ui:checklist", "체크리스트 만들기/풀기", Some("CmdOrCtrl+Shift+9"))?, &item("ui:toggle-task", "완료 켜기/끄기", Some("CmdOrCtrl+Shift+Enter"))?, &line()?,
                    &item("ui:tidy", "공백 정리", None)?, &item("ui:format", "문서 형식에 맞춰 정리", None)?, &line()?,
                    &item("ui:next-problem", "다음 오류로", None)?,
                ])?;
                let view = Submenu::with_items(app, "보기", true, &[
                    &item("ui:source", "원문", None)?, &item("ui:reader-view", "읽기 · 트리 · 표 화면", None)?, &line()?,
                    &item("ui:navigation", "메모 목록 보이기/가리기", Some("CmdOrCtrl+Ctrl+S"))?, &item("ui:context", "목차 보이기/가리기", None)?, &item("ui:editor-aids", "편집 도우미…", None)?, &line()?,
                    &System::fullscreen(app, Some("전체 화면"))?,
                ])?;
                let window = Submenu::with_id_and_items(app, WINDOW_SUBMENU_ID, "윈도우", true, &[
                    &System::minimize(app, Some("최소화"))?, &System::maximize(app, Some("확대/축소"))?,
                ])?;
                app.set_menu(Menu::with_items(app, &[&application, &file, &edit, &view, &window])?)?;
                app.on_menu_event(|app, event| {
                    let command=event.id().as_ref();
                    if matches!(command,"new-document"|"open"|"save"|"save-as"|"save-copy") {
                        window_host::menu_command(app, "noteweave:file-command", command);
                        return;
                    }
                    if let Some(command)=command.strip_prefix("ui:") {
                        window_host::menu_command(app, "noteweave:ui-command", command);
                        return;
                    }
                    if event.id() == "noteweave-quit" {
                        let _ = window_host::request_app_exit(app);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler({
            let handlers: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            window_host::owned_desktop_pick_files, window_host::owned_desktop_pending_open, window_host::owned_desktop_open_pending,
            desktop::desktop_read_chunk, desktop::desktop_cancel_read,
            desktop::desktop_retry_read, desktop::desktop_disk_probe,
            desktop::desktop_save_begin, desktop::desktop_save_chunk, window_host::owned_desktop_save_commit,
            desktop::desktop_save_cancel, desktop::desktop_save_ack, window_host::owned_desktop_release,
            document_target::desktop_new_document, document_target::desktop_target_pick,
            document_target::desktop_target_begin, document_target::desktop_target_chunk,
            document_target::desktop_target_commit, document_target::desktop_target_status,
            document_target::desktop_target_cancel, document_target::desktop_target_ack,
            document_target::desktop_target_abandon,
            desktop_take_open_errors,
            window_host::desktop_new_window, window_host::desktop_window_ready,
            window_host::desktop_request_exit, window_host::desktop_exit_ready, window_host::desktop_exit_cancel,
            preferences::preferences_load, preferences::preferences_save, preferences::preferences_reset, preferences::display_font_families,
            recents::recents_list, recents::recents_record, window_host::owned_recents_open, recents::recents_forget, recents::recents_clear,
            exports::desktop_export_pick, exports::desktop_export_begin, exports::desktop_export_chunk,
            window_host::owned_desktop_export_commit, exports::desktop_export_cancel, exports::desktop_export_ack,
            drafts::draft_list, window_host::owned_draft_open, drafts::draft_update,
            memo_folder::memo_list, window_host::owned_memo_open, memo_folder::memo_rename, memo_folder::memo_trash,
            memo_folder::memo_set_pinned, memo_folder::memo_create_folder, memo_folder::memo_move,
            memo_search::memo_search, memo_search::memo_search_cancel,
            memo_attachments::memo_image, memo_attachments::memo_attach_image, memo_attachments::memo_reveal_attachment,
            notes_import::notes_import_begin, notes_import::notes_import_next, notes_import::notes_import_store,
            notes_import::notes_import_skip, notes_import::notes_import_finish, notes_import::notes_import_cancel,
            recovery::recovery_begin, recovery::recovery_chunk, recovery::recovery_commit,
            recovery::recovery_cancel, recovery::recovery_ack, recovery::recovery_list,
            window_host::owned_recovery_open, recovery::recovery_discard, recovery::recovery_settle];
            move |invoke: tauri::ipc::Invoke| {
                let webview = invoke.message.webview_ref();
                let result = match invoke.message.payload() {
                    tauri::ipc::InvokeBody::Json(args) => {
                        let windows = webview.state::<window_state::WindowState>();
                        window_host::authorize_message(windows.inner(), webview.label(), invoke.message.command(), args)
                            .and_then(|_| window_host::authorize_protected_write(webview.state::<window_host::ManagedDirectories>().inner(), windows.inner(), webview.label(), invoke.message.command(), args))
                    },
                    _ => Err(files::AppError::new("protocol", "기본 편집 명령은 구조화된 인자만 받아요")),
                };
                if let Err(error) = result { invoke.resolver.reject(error); return true; }
                handlers(invoke)
            }
        })
        .build(context)
        .expect("NoteWeave 실행 준비에 실패했어요")
        .run(move |app, event| {
            match event {
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } => window_host::destroyed(app, &label),
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { .. }, .. } => window_host::close_requested(app, &label),
            tauri::RunEvent::Exit => {
                if let Some(state) = app.try_state::<notes_import::NotesImportState>() { state.shutdown(); }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { has_visible_windows: false, .. } => window_host::reveal_first(app),
            tauri::RunEvent::Ready => {
                accept_desktop_urls(app, std::mem::take(&mut startup_urls));
            }
            tauri::RunEvent::ExitRequested { api, .. } => {
                let allowed = app.state::<DesktopExitAllowed>();
                if !allowed.0.load(Ordering::Acquire) {
                    api.prevent_exit();
                    let _ = window_host::request_app_exit(app);
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                let managed = app.try_state::<desktop::DesktopState>().is_some();
                if managed {
                    accept_desktop_urls(app, urls);
                } else {
                    // macOS는 Tauri Ready/setup보다 먼저 Opened를 보낼 수 있어.
                    if startup_urls.len() + urls.len() > 32 {
                        report_desktop_open_error(app, "시작 중 파일 열기 대기 한도 32개를 넘었어요. 새 요청 묶음은 열지 않았어요".into());
                    } else {
                        startup_urls.extend(urls);
                    }
                }
            }
            _ => {}
            }
        });
}
