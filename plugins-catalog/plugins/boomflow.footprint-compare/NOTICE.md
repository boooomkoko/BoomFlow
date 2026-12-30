# NOTICE

本插件（`boomflow.footprint-compare`）以 **GPL-3.0-or-later** 发布。

## 内置离线解析器（`ui/vendor/fp-converter.js`）

`ui/vendor/fp-converter.js` 由独立命令行转换器编译为纯 JavaScript（asm.js）产物，用于离线解析 Cadence Allegro `.brd` / `.dra` 文件。

- 解析核心来自 **KiCad 10.0.9** 的 `pcbnew/pcb_io/allegro`（Allegro importer：`convert/allegro_parser.*`、`convert/allegro_db.*` 等），版权归 KiCad Developers 及贡献者所有，按 GPL-3.0-or-later 授权。
- 兼容层与命令行封装基于上述源码的最小化裁剪与扩展，整体同样按 GPL-3.0-or-later 授权。
- 本插件内嵌该解析器产物后，整体按 GPL-3.0-or-later 分发；完整许可证见仓库根目录 `LICENSE`。

## 第三方源码说明

- KiCad: https://gitlab.com/kicad/code/kicad （GPL-3.0-or-later）
- 解析器构建工具：Emscripten（MIT / UIUC 许可）
