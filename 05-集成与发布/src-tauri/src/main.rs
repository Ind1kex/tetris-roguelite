// 方块肉鸽 · Windows 桌面入口
// 隐藏控制台窗口（Release 构建），避免游戏时弹出黑框。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tetris_roguelite_lib::run();
}
