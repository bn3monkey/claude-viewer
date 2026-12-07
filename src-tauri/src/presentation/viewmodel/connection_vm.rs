use tauri::State;

use crate::domain::entity::{AppError, AuthStatus, ClaudeBinary, Settings};
use crate::domain::usecase::connection;
use crate::presentation::state::AppState;

#[tauri::command(async)]
pub fn connection_get(state: State<'_, AppState>) -> Option<ClaudeBinary> {
    connection::verify_claude(&*state.binaries, &*state.settings)
}

#[tauri::command(async)]
pub fn connection_find_auto(state: State<'_, AppState>) -> Result<ClaudeBinary, AppError> {
    connection::find_claude_auto(&*state.binaries, &*state.settings)
}

#[tauri::command(async)]
pub fn connection_set_manual(state: State<'_, AppState>, path: String) -> Result<ClaudeBinary, AppError> {
    connection::set_claude_manual(&*state.binaries, &*state.settings, &path)
}

/// 연결된 CLI 에서 모델 목록을 다시 받아 저장하고 바뀐 설정을 돌려준다. CLI 를 잠깐 띄우므로 몇 초 걸린다.
#[tauri::command(async)]
pub fn models_refresh(state: State<'_, AppState>) -> Result<Settings, AppError> {
    connection::refresh_models(&*state.binaries, &*state.settings)
}

/// 연결된 CLI 의 로그인 상태. CLI 를 잠깐 띄우므로 1~2초 걸린다.
#[tauri::command(async)]
pub fn auth_status(state: State<'_, AppState>) -> Result<AuthStatus, AppError> {
    connection::auth_status(&*state.binaries, &*state.settings)
}

/// 모델 목록, 선택한 모델 등 프론트가 그리는 데 필요한 설정.
#[tauri::command(async)]
pub fn settings_get(state: State<'_, AppState>) -> Settings {
    state.settings.load()
}
