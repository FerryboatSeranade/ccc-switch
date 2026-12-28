use crate::commands::run_db_task;
use crate::services::cc_switch_interop::{
    self, CcSwitchImportOptions, CcSwitchInteropStatus, CcSwitchSyncOptions, CcSwitchTransferResult,
};
use crate::store::AppState;

/// 检测原版 `~/.cc-switch` 数据库与当前独立 `~/.codex-switch` 的互通状态（只读）。
#[tauri::command]
pub async fn inspect_cc_switch_interop(
    state: tauri::State<'_, AppState>,
) -> Result<CcSwitchInteropStatus, String> {
    run_db_task(&state, |state| {
        cc_switch_interop::inspect_cc_switch_interop(&state.db)
    })
    .await
}

/// 从原版 `~/.cc-switch` 只读拉取并合并配置到当前独立库（兼容未来高版本原版库）。
#[tauri::command]
pub async fn import_from_cc_switch(
    state: tauri::State<'_, AppState>,
    options: Option<CcSwitchImportOptions>,
) -> Result<CcSwitchTransferResult, String> {
    let options = options.unwrap_or_default();
    run_db_task(&state, move |state| {
        cc_switch_interop::import_from_cc_switch(&state.db, &options)
    })
    .await
}

/// 将当前 CodexSwitch 配置安全合并回原版 `~/.cc-switch`（含版本守卫、锁检测与强制备份）。
#[tauri::command]
pub async fn sync_to_cc_switch(
    state: tauri::State<'_, AppState>,
    options: Option<CcSwitchSyncOptions>,
) -> Result<CcSwitchTransferResult, String> {
    let options = options.unwrap_or_default();
    run_db_task(&state, move |state| {
        cc_switch_interop::sync_to_cc_switch(&state.db, &options)
    })
    .await
}
