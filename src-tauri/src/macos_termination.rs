use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};
use tauri::Manager;

static APPLICATION: OnceLock<tauri::AppHandle> = OnceLock::new();
/// macOS가 종료 답을 기다리는 중이야. 답하는 쪽이 false로 바꿔서 한 번만 답해.
static PENDING: AtomicBool = AtomicBool::new(false);
const CANCEL: i32 = 0;
const NOW: i32 = 1;
const LATER: i32 = 2;

extern "C" {
    fn noteweave_install_termination_guard(callback: extern "C" fn() -> i32) -> bool;
    fn noteweave_reply_termination(terminate: bool);
}

/// 기다리던 macOS 종료 요청에 답해. 기다리는 요청이 없었으면 false야.
pub fn answer(terminate: bool) -> bool {
    if !PENDING.swap(false, Ordering::AcqRel) {
        return false;
    }
    // SAFETY: 인자는 값으로만 넘기고, 실제 답은 .m이 main run loop에서 보내.
    unsafe { noteweave_reply_termination(terminate) };
    true
}

extern "C" fn termination_requested() -> i32 {
    // Objective-C 경계를 넘어 panic을 전파하지 않아. 오류 때는 종료를 막아.
    std::panic::catch_unwind(|| {
        let Some(app) = APPLICATION.get() else { return CANCEL; };
        let Some(allowed) = app.try_state::<crate::DesktopExitAllowed>() else { return CANCEL; };
        let is_allowed = || allowed.0.load(Ordering::Acquire);
        if is_allowed() { return NOW; }
        // 취소로 답하면 로그아웃과 시스템 종료까지 중단돼서, 창의 확인이 끝날 때까지 답을 미뤄.
        PENDING.store(true, Ordering::Release);
        let requested = crate::window_host::request_app_exit(app);
        if requested.is_ok() && !is_allowed() { return LATER; }
        // 다른 쪽이 이미 답을 보냈으면 그 답이 쓰이게 기다리는 상태로 돌려줘.
        if !PENDING.swap(false, Ordering::AcqRel) { return LATER; }
        if requested.is_ok() { NOW } else { CANCEL }
    }).unwrap_or_else(|_| {
        PENDING.store(false, Ordering::Release);
        CANCEL
    })
}

pub fn install(app: &tauri::AppHandle) -> Result<(), &'static str> {
    APPLICATION.set(app.clone()).map_err(|_| "종료 확인이 이미 초기화됐어요")?;
    // SAFETY: Tauri setup의 main thread에서만 호출해. C bool/int/함수 ABI는 .m과 같고,
    // callback과 보관한 AppHandle은 process 수명 동안 살아 있어.
    if unsafe { noteweave_install_termination_guard(termination_requested) } {
        Ok(())
    } else {
        Err("macOS 종료 보호를 준비하지 못해 파일 편집을 시작하지 않았어요")
    }
}
