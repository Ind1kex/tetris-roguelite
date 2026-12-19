# 第三方组件、音乐与字体声明（Third-Party Notices）

本项目（方块肉鸽 · TetrisRoguelite）的**源代码与原创美术 / 合成音效**以 MIT License 发布（见 `LICENSE`）。以下第三方内容不适用 MIT，而适用其各自许可；本项目不主张对它们的所有权。

## 1. 背景音乐（CC BY 4.0 — 必须保留署名）

游戏内使用的背景音乐（`02-前端/src/assets/music/01_Voxel_Revolution_Kevin_MacLeod.mp3`）：

```text
"Voxel Revolution" Kevin MacLeod (incompetech.com)
Licensed under Creative Commons: By Attribution 4.0 License
http://creativecommons.org/licenses/by/4.0/
```

- 作者：Kevin MacLeod（Incompetech，<https://incompetech.com/music/royalty-free/music.html>）
- 许可：**Creative Commons Attribution 4.0 International（CC BY 4.0）** — <https://creativecommons.org/licenses/by/4.0/>
- 使用方式：原曲仅作音量控制与循环播放，未作重新编曲；循环用于游戏内背景音乐。
- 署名位置：游戏内「帮助 / 关于 → 音乐」、`README.md`、GitHub Pages 站点页脚、Release 说明与独立离线 HTML。
- Kevin MacLeod / Incompetech 不为本游戏背书；不得暗示作者为本游戏背书。
- 完整授权与下载校验证据：`LICENSES/音乐/`（Incompetech 授权说明页、CC BY 4.0 法律文本、曲目元数据与 SHA-256 记录）。
- 说明：公开仓库与发行包仅包含游戏实际使用的曲目，不包含评估用候选曲目。

## 2. 字体（SIL OFL 1.1）

**Orbitron**（`02-前端/src/assets/fonts/orbitron-latin-variable.woff2`）

- Copyright 2018 The Orbitron Project Authors (<https://github.com/theleagueof/orbitron>), with Reserved Font Name: "Orbitron"
- 许可：**SIL Open Font License, Version 1.1**（SIL OFL 1.1）
- 许可全文：`02-前端/src/assets/fonts/OFL.txt`（随前端资源与发行包保存）
- 使用方式：仅用于分数 / 标题数字展示；未修改字体文件。

## 3. 主要第三方软件

以下组件用于开发、构建或运行宿主环境，其许可归各自项目所有：

| 组件 | 用途 | 许可 | 项目地址 |
|---|---|---|---|
| **Tauri 2**（及 `tauri-plugin-opener`、`tauri-build`、`tauri-apps/cli`、`tauri-action`） | Windows 桌面壳与构建 | MIT / Apache-2.0 | <https://github.com/tauri-apps/tauri> |
| **Rust**（rustc / cargo / 标准库） | 桌面壳编译 | MIT / Apache-2.0 | <https://www.rust-lang.org/> |
| **Microsoft Edge WebView2** | 桌面版网页渲染宿主（系统组件，不随安装包打包） | Microsoft 软件许可条款 | <https://developer.microsoft.com/microsoft-edge/webview2/> |
| **Serde / serde_json** | Rust 序列化（平台层） | MIT / Apache-2.0 | <https://github.com/serde-rs/serde> |
| **Vite** | 前端生产构建与开发服务器 | MIT | <https://github.com/vitejs/vite> |
| **Vitest** | 单元测试框架 | MIT | <https://github.com/vitest-dev/vitest> |
| **TypeScript** | 类型系统与编译器 | Apache-2.0 | <https://github.com/microsoft/TypeScript> |
| **tsx** | 运行 TS 脚本（演算 / 测试辅助） | MIT | <https://github.com/privatenumber/tsx> |
| **esbuild / Rollup** | 前端打包底层（经 Vite 引入） | MIT | <https://github.com/evanw/esbuild> / <https://github.com/rollup/rollup> |
| **Node.js** | 开发与构建运行时（不随游戏分发） | MIT | <https://nodejs.org/> |
| **NSIS / WiX 工具链** | Windows 安装包打包（由 Tauri 调用） | zlib / MPL-2.0（各自项目） | <https://nsis.sourceforge.io/> / <https://wixtoolset.org/> |
| **GitHub Actions**（`actions/checkout`、`actions/setup-node`、`actions/upload-artifact`、`actions/configure-pages`、`actions/upload-pages-artifact`、`actions/deploy-pages`、`dtolnay/rust-toolchain`、`Swatinem/rust-cache`、`softprops/action-gh-release`） | CI / 发布 / Pages（仅维护侧使用，不随游戏分发） | MIT 等开源许可 | 见各 Action 仓库 |
| **Python（仅本地辅助脚本）** | 文档 / PDF 生成辅助（不随游戏分发） | PSF License | <https://www.python.org/> |

> 以上清单覆盖主要组件，不保证穷尽全部传递依赖；各依赖的完整许可文本以其包内 `LICENSE` 文件为准（`node_modules`、Cargo 依赖树中可查）。

## 4. 非官方与非商标声明

- 本项目为个人项目，**非官方作品**，与 **The Tetris Company** 无任何关联、赞助或授权关系。
- 「Tetris」「俄罗斯方块」及相关标识为其各自权利人的商标；本项目未使用官方标志、官方素材或官方授权内容。
- 本项目不提供任何形式的商业授权或官方认可声明。

## 5. 无外部素材说明

- 三套主题背景（糖果工坊 / 星际航行 / 霓虹夜市）、方块与豆腐造型、UI 样式、图标（`05-集成与发布/src-tauri/icons/icon.svg`）与全部合成音效均为本项目原创，未使用第三方美术 / 音频素材。
- `04-美化/` 下的 JSON 为上述原创资源的参数化配置，与 `02-前端/src/assets/` 对应文件保持字节一致。
