# 方块肉鸽 · TetrisRoguelite

保留俄罗斯方块基础手感、叠加肉鸽式构筑的轻量消除游戏。  
TypeScript + Canvas 2D + DOM HUD + Tauri 2；离线可玩，无账号、无遥测。

当前版本：**v0.79.0**

[在线试玩](https://Ind1kex.github.io/tetris-roguelite/play/) ·
[下载 Windows 版](https://github.com/Ind1kex/tetris-roguelite/releases/latest) ·
[问题与建议](https://github.com/Ind1kex/tetris-roguelite/issues/new/choose) ·
[集中反馈帖（可附图/记录）](https://github.com/Ind1kex/tetris-roguelite/issues/1) ·
[更新日志](CHANGELOG.md)

> 本仓库为个人项目，非官方作品，与 The Tetris Company 无关联、赞助或授权关系。  
> 项目仓库：<https://github.com/Ind1kex/tetris-roguelite>

## 游戏截图

| 对局 | 技能 |
|---|---|
| ![对局画面](05-集成与发布/site/assets/shot-gameplay.webp) | ![技能施放](05-集成与发布/site/assets/shot-skills.webp) |
| ![选牌界面](05-集成与发布/site/assets/shot-cardpick.webp) | ![主菜单](05-集成与发布/site/assets/shot-menu.webp) |

## 玩法与特色

- **6 关 × 180 秒限时达标**：每关有独立目标分；达标后可继续留场凹分，或按 `Enter` 速通终结。
- **三流派构筑**：平整流 / 多消流 / 连消流，各自拥有常驻被动；20 张卡牌（4 槽，含 5 张通用牌），每关选牌，可刷新。
- **共享技能点与三技能**：长条重构、回退一步、豆腐工程；每关重新计算，技能点可在三个技能间分配。
- **标准方块手感**：7-bag 随机袋、SRS 旋转与踢墙、Hold、Next 预览、Ghost 落点、0.5 秒锁定延迟与移动重置。
- **七色形状身份**：颜色与方块形状一一对应；豆腐为特殊材质，不改变规则判定。
- **可读的视听反馈**：三套主题、主题多色达标彩框、高堆红色内晕、近尾盘棋盘抖动、合成音效与粒子、可选对局记录器。
- **完全离线**：游戏本体不发起网络请求；桌面版使用系统 WebView2；单文件离线 HTML 可直接双击运行。

## 操作说明（默认键位）

| 操作 | 按键 |
|---|---|
| 左 / 右移动 | `A` / `D` 或 `←` / `→` |
| 顺时针 / 逆时针旋转 | `W` / `↑`，`Q` / `Z` |
| 软降 / 硬降 | `S` / `↓`，`Space` |
| 暂存 | `C` 或 `Shift` |
| 选牌 | `1` / `2` / `3` |
| 确认 / 速通终结 | `Enter` |
| 暂停 / 帮助 | `P` / `?` |
| 三个技能 | `J` / `K` / `L` |

键位、音量、主题与最高分保存在本机浏览器/应用数据中；键位可在暂停页重新绑定。

## 安装与运行（Windows 桌面版）

- **主下载**：在 [Releases](https://github.com/Ind1kex/tetris-roguelite/releases/latest) 下载 `TetrisRoguelite-<版本>-windows-x64-nsis-setup.exe`。
- **系统要求**：Windows 10 / 11 x64；键盘操作。macOS / Linux 使用在线试玩或单文件离线 HTML。
- **未签名安装包**：本项目未购买代码签名证书，Windows SmartScreen 可能提示“未知发布者”。请先核对下载文件的 SHA-256 与 Release 的 `SHA256SUMS.txt`，再选择“更多信息 → 仍要运行”；不要关闭系统安全设置。
- **WebView2**：Windows 10/11 通常已有；若缺失，安装程序会联网引导安装。无法联网时使用 Release 中的 `*-offline.html`。
- **卸载**：Windows 设置 → 应用 → 已安装的应用 → 方块肉鸽 → 卸载。

## 开发与测试

环境：Node.js 22（含 npm）；桌面构建还需要 Rust stable、MSVC 构建工具与 WebView2。

```bash
npm ci --prefix 02-前端
npm --prefix 02-前端 run typecheck
npm --prefix 02-前端 test
npm --prefix 02-前端 run build
npm --prefix 02-前端 run standalone

npm ci --prefix 05-集成与发布
npm --prefix 05-集成与发布 run tauri -- build --bundles nsis
```

- 前端源码：`02-前端/src`；测试：`02-前端/tests`。
- 桌面壳 / 打包配置：`05-集成与发布/src-tauri`。
- 站点源：`05-集成与发布/site`；本地组装可运行 `node 05-集成与发布/site/build-site.mjs --out _site --play-dist 02-前端/dist`。
- 演算线：`05-集成与发布/sim`；v0.79 当前有 **219 项单测**、**515 项浏览器冒烟**与 **47 项记录插件冒烟**全部通过。

## 技术架构

| 层 | 技术 | 位置 |
|---|---|---|
| 规则内核 | 纯 TypeScript，零 DOM | `02-前端/src/core/` |
| 表现层 | Canvas 2D + DOM HUD | `02-前端/src/render/`、`02-前端/src/ui/` |
| 平台封装 | Rust + Tauri 2，薄平台层 | `05-集成与发布/src-tauri/` |
| 演算验证 | 复用规则内核的蒙特卡洛模拟 | `05-集成与发布/sim/` |

游戏规则与渲染、UI、宿主解耦；Tauri 仅承担本地存档读写、版本元数据与桌面窗口。更详细的可公开技术说明可直接阅读源码和发布日志。

## 发布与反馈

- Windows 安装包由 `.github/workflows/release-windows.yml` 在 `windows-latest` 上构建，生成草稿 Release；验收后由维护者发布。
- GitHub Pages 由 `.github/workflows/pages.yml` 从 `05-集成与发布/site/` 组装并部署；仓库 Pages 的 Source 需设为 **GitHub Actions**。
- 问题与建议通过 [GitHub Issues](https://github.com/Ind1kex/tetris-roguelite/issues/new/choose) 表单提交，或直接在 [置顶集中反馈帖](https://github.com/Ind1kex/tetris-roguelite/issues/1) 评论；可附截图、对局记录 JSON/MD。需要 GitHub 账号。请不要在公开 Issue 中填写真实姓名、学号、手机号、邮箱等个人信息。
- 游戏无账号、无遥测、无自动上传；本地保存内容与隐私说明见 [PRIVACY.md](PRIVACY.md)。

## 已知限制

- 仅提供 Windows 10/11 x64 桌面安装包；移动端触控、窄屏和 macOS / Linux 桌面安装包未适配。
- 安装包未签名，可能触发 SmartScreen；不集成自动更新器，新版本需手动下载。
- 不包含 T-Spin、B2B、全清等进阶判定；界面为简体中文。
- v0.5 全量演算的 2 项判据尚未闭环（慢节奏时间压力、技能点密度），已如实记录，未擅改规则与数值。
- 演算 AI 偏好低堆叠，不能代表真人的贴险 / 憋尾盘玩法；手感与难度需真人试玩判断。

## AI 协助说明

本项目在开发过程中使用了 AI 编程助手辅助编写代码、测试、文档与发布配置；规则取舍、手感、听感、安装体验与最终发布由作者确认。自动化测试通过不代表上述人工验收已全部完成。

## 许可与致谢

- **代码与原创美术 / 合成音效**：MIT License，见 [LICENSE](LICENSE)。
- **背景音乐**：「Voxel Revolution」— Kevin MacLeod (incompetech.com)，CC BY 4.0（<http://creativecommons.org/licenses/by/4.0/>）；署名与授权证据见 [LICENSES/音乐/](LICENSES/音乐/)。
- **字体**：Orbitron，SIL Open Font License 1.1；许可文本见 `02-前端/src/assets/fonts/OFL.txt`。
- **第三方组件**：Tauri、Rust、WebView2、Vite、Vitest、TypeScript 等许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- Kevin MacLeod / Incompetech 不为本游戏背书。
