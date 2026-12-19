# 应用图标资源

`icon.ico` 为 Windows 安装包 / 应用窗口 / 开始菜单图标，**已生成**（不再缺失）：

- 规格：16 / 32 / 48 / 64 / 128 / 256 六个尺寸帧（每帧 32 位 PNG，ICO 内嵌）
- 来源：`icon.svg`（原创 1024×1024 矢量源图，糖果工坊主题粉蓝渐变 + 四色方块 + 豆腐小白块，无第三方 IP）
- 生成脚本：`05-集成与发布/scripts/build-icons.mjs`（无头 Chrome/Edge 渲染 PNG + 手写 ICO 容器；不依赖 Rust / ImageMagick）
- 派生文件：`icon.png`（256）、`icon-1024.png`（源图位图版）、`32x32.png`、`128x128.png`、`128x128@2x.png`
- 站点 favicon 复用 `icon.svg` / `32x32.png`（见 `05-集成与发布/site/`）

修改图标后重新运行：

```bash
node 05-集成与发布/scripts/build-icons.mjs
```

> 本文件是图标资源说明；项目入口与开发说明见仓库根 `README.md`。
