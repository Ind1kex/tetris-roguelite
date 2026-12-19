//! 方块肉鸽 · Tauri 2 薄平台层
//! 只负责：本机存档读写、构建元数据、窗口配置。
//! 核心玩法全部在 TS 规则内核（02-前端/src/core/），Rust 不参与游戏逻辑。
//! 契约：G0契约冻结.md §7 —— 3～5 个 command + capabilities 白名单默认拒绝。

use std::fs;
use std::path::PathBuf;
use serde::Serialize;
use tauri::Manager;

const SAVE_FILE: &str = "run_save.json";

/// 应用数据目录（Windows: %APPDATA%/com.tetrisroguelite.app/）
fn save_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(SAVE_FILE))
}

/// Command 1：保存本局状态（序列化后的 JSON 字符串），仅写应用自身数据目录。
#[tauri::command]
fn save_run(app: tauri::AppHandle, payload: String) -> Result<(), String> {
    let path = save_path(&app)?;
    fs::write(path, payload).map_err(|e| e.to_string())
}

/// Command 2：读取存档；不存在时返回 null，绝不联网。
#[tauri::command]
fn load_run(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = save_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    Ok(Some(raw))
}

#[derive(Serialize)]
struct BuildMeta {
    version: String,
    target: String,
    platform: String,
}

/// Command 3：构建元数据，供前端展示「桌面客户端 / 浏览器试玩」。
#[tauri::command]
fn get_build_meta() -> BuildMeta {
    BuildMeta {
        version: env!("CARGO_PKG_VERSION").to_string(),
        target: std::env::consts::ARCH.to_string(),
        platform: "tauri".to_string(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![save_run, load_run, get_build_meta])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
