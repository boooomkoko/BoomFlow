<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
  <img alt="BoomFlow v0.3.10 — Cadence Allegro & OrCAD Capture 桌面效率工作台（实机 UI 预览）" src="docs/assets/hero-light.png" width="100%" />
</picture>

<br />

[![Release](https://img.shields.io/github/v/release/boooomkoko/BoomFlow?style=flat-square&label=Release&labelColor=171717&color=404040)](https://github.com/boooomkoko/BoomFlow/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/boooomkoko/BoomFlow/ci.yml?style=flat-square&label=Windows%20CI&labelColor=171717)](https://github.com/boooomkoko/BoomFlow/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/boooomkoko/BoomFlow?style=flat-square&label=License&labelColor=171717&color=404040)](LICENSE)
[![Tools](https://img.shields.io/badge/Built--in%20Tools-30%20(Capture%207%20%C2%B7%20Allegro%2024)-404040?style=flat-square&labelColor=171717)](#完整工具箱)
[![Plugins](https://img.shields.io/badge/Official%20Plugins-13%20(Marketplace%20Beta)-404040?style=flat-square&labelColor=171717)](#v040-全新能力叠层-bem-阻抗快速-xnet-与插件市场)
[![Platform](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-404040?style=flat-square&labelColor=171717)](#兼容环境)
[![Cadence](https://img.shields.io/badge/Cadence%20SPB-16.6%20%7C%2017.2%20%7C%2017.4%20%7C%2022.1%2B-404040?style=flat-square&labelColor=171717)](#兼容环境)
[![Zero Deps](https://img.shields.io/badge/Runtime-Zero%20Node%20%2F%20Python-404040?style=flat-square&labelColor=171717)](#为什么做-boomflow)

<p align="center">
  <a href="https://github.com/boooomkoko/BoomFlow/releases/latest"><strong>下载安装包</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#v041-新能力实验性-25d-dc-ir-压降与过孔载流-3d-仿真">v0.4.1 DC IR 仿真</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#v040-全新能力叠层-bem-阻抗快速-xnet-与插件市场">v0.4.0 新能力</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#gerber-一键导出-v2-与大厂级制板工艺图">Gerber V2 &amp; 工艺图</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#四大宽屏工程工作台">四大工程工作台</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#立创商城一键建库">立创一键建库</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#高频板级细节工具">板级细节工具</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#完整工具箱">完整工具箱</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#架构与安全">架构设计</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#快速上手">快速上手</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="TODO.md">Roadmap</a>
</p>

</div>

---

## 为什么做 BoomFlow

用 Cadence 画板子的硬件工程师，大概率都踩过这些坑：

- **发板与交付图耗时费力**：出 Gerber 要逐个点开十几个弹窗、改后缀、手写制造说明；碰到 10 层 HDI 盲埋孔板，手摆几十张钻孔表、叠层剖面图与制板规范极易重叠错位，稍不留神还会被 `pcbenv/env` 里的旧路径污染输出目录。
- **封装库、位号图与改版核对割裂**：本地几百个 `.dra/.psm` 找不到缩略图也看不清阻焊/钢网和 Datasheet 偏差；焊板调试缺离线交互位号图；改版评审靠肉眼叠 Gerber 核对差异，漏一处飞线或移位就是一版打样费。
- **建库与原理图维护繁琐**：找一颗立创器件手画半小时，用脚本导完要么引脚偏离 100 mil 网格、3D 模型带 Logo，要么后台批处理冲掉 **Allegro 停靠布局**；原理图批量改属性、核对跨页悬空网络、导嘉立创 SMT BOM 也总是缺趁手工具。
- **高频操作与个人 SKILL 难迁移**：差分过孔挖反焊盘、焊盘四角避铜、192 色板层配色、`psmpath`/`padpath` 与 `env` 快捷键管理全靠零散脚本，换台工作站或在企业加密机、多版本 SPB 电脑上就跑不起来。

**BoomFlow 把 30 个高频 EDA 效率工具收进一个轻量桌面工作台**（Capture 7 个 · Allegro 24 个，含「一键建库（立创）」双端置顶），在 `v0.4.0` 正式开放 **插件体系与插件市场 Beta（首批内置 13 款官方插件）**，并在 `v0.4.1` 新增实验性 **纯 Rust 2.5D DC IR 压降与过孔载流 3D 仿真工作台**：基于 **Tauri v2 + Rust + 零依赖 Go 原生桥接（Named Pipe v2）**，原生兼容 **Cadence SPB 16.6 – 25.1**。平时以 **400px 轻量侧边栏**安静贴在 Cadence 旁，由用户完全掌控何时一键丝滑展开为 **宽屏工程工作台**（320Hz 三阶段合成缩放管线），按 <kbd>Ctrl</kbd>+<kbd>K</kbd> 搜一下、点一下，重复劳动当场收工。

| 特性 | 说明 |
| :--- | :--- |
| **零外部运行时依赖** | 终端电脑**无需安装 Node.js、无需安装 Python、无需手动配环境变量**；内置纯 Go 标准库静态编译的 `boomflow_bridge_server.exe` 直接驱动 Capture / Allegro 双端通信 |
| **窄边栏 ↔ 宽屏全手动双态工作台** | 基于 Tauri v2 + React 19 + 纯官方 shadcn/ui：默认 **400px 贴边侧边栏**（Win11 原生 DWM 阴影与主题自适应圆角、全用户主导 320Hz 流畅宽窄切换、按 PCB/原理图全流程分组与卡片/紧凑列表一键切换、无阻塞悬停预加载路由与常驻 Tab DOM、<kbd>Ctrl</kbd>+<kbd>K</kbd> 缩写/拼音全局快搜）；支持 **跟随系统 / 浅色 / 深色** 三态外观与 **官方 Create 完整主题定制器**（7 套风格 · 7 底色 · 17 主题色 · 8 款离线可变字体） |
| **开放插件体系与 MCP 生态 (`v0.4.0 Beta`)** | 支持 **Asset 数据资产 / Hook 管线钩子 / Surface 界面** 三种扩展原语，内置 **QuickJS-ng 安全沙箱**、`Plan → Preview → Apply` 受控写入引擎、`bfplugin://` 隔离 WebUI iframe、`@boomflow/sdk`、`bfpm` CLI、**13 款官方首发插件**，以及 SID 隔离 Named Pipe **本地 MCP 网关 + `boomflow-mcp-proxy`** |
| **企业级工程护栏** | 本地回环 `127.0.0.1` + `HMAC-SHA256` 双向鉴权 + **Windows Named Pipe v2（Protected SID DACL）**；`.olb` 写锁预检 + 双备份 + `DboSession` 校验回滚；**SPB 多版本严格隔离**防 DLL/License 冲突；**透明加密环境兼容模式** + Windows 注册表 Qt 停靠布局护盾 + 插件安全模式重启 |
| **多实例、事件流与双源 OTA** | 自动发现多个 Allegro 实例（端口池 `8331–8345` + v2 发现协议）与 Capture 设计并热切换；支持双端实时事件推送与启动看门狗；内置签名 OTA 与插件目录双源（**国内主源 `ota.flow.boooom.cn` + GitHub 自动回退** + 本地 SHA-256 断点缓存复用） |

---

## v0.4.1 新能力：实验性 2.5D DC IR 压降与过孔载流 3D 仿真

> `v0.4.1` 增量更新，详见 [docs/releases/v0.4.1.md](docs/releases/v0.4.1.md)。*注：该工具目前仍处于实验性开发阶段，每次打开均会弹出免责提示，仅供探索体验与画板早期参考，正式签核请结合 Ansys SIwave / Sigrity 等商业工具复核。*

- **⚡ 零外部依赖纯 Rust 2.5D FVM 电-热耦合引擎**：直连当前 Allegro `.brd` 提取真实 Cross-Section 铜厚、板框、铜皮/反焊盘挖空、走线圆弧、过孔与精确圆形/异形焊盘轮廓（`dc_ir.il`），毫秒级求解直流 IR 压降、电流密度、焦耳温升与过孔载流占比，并输出 KCL 电流守恒、能量守恒、双网格收敛误差与最坏工艺角边界；内置 3 套零 Cadence 演示与闭式解析校准板。
- **🎨 真矢量 3D WebGL / 2D Canvas 云图与智能工程标尺**：纯 Rust Earcut 带孔三角剖分 + GPU 片元级双线性纹理着色彻底消除像素锯齿；按叠层管理器 **1:1 真实铜厚** 挤出与 **钻孔内径（`drillMm`）** 空心镀铜过孔柱渲染、正交屏幕平面右键平移、双段式「智能工程标尺 / 相对归一」色标、改板前后对比、离线 HTML 报告导出以及双击热点直跳 Allegro 高亮聚焦。

---

## v0.4.0 全新能力：叠层 BEM 阻抗、快速 XNet 与插件市场

> `v0.4.0` 全新代际大版本，详见 [docs/releases/v0.4.0.md](docs/releases/v0.4.0.md)。

- **📐 叠层与阻抗规则工作台（Stackup & Impedance Manager）**：
  - 内置与 Polar Si9000 同源的 **2D 边界元（BEM / Method of Moments）静电场求解器**，覆盖 **18 种单端/差分/共面/宽边耦合传输线拓扑**（含 `C1/C2/C3` 共形阻焊与梯形蚀刻），单次求解精度 `< 0.1%`（1–3 ms）。
  - 支持嘉立创/华秋标准板厂预设、Excel/CSV/剪贴板、Allegro `.tcf`/`.tcfx`/`.xml`、IPC-2581、KiCad `.kicad_pcb` 与当前 `.brd` 实板读取，支持保存为 **本地自定义叠层模板**；一键同步写入 Allegro Cross-Section 及 Physical / Spacing / Electrical 规则管理器并支持安全撤销。
- **🔗 快速设置 XNet（Quick XNet）**：
  - 单击或框选串联无源器件（阻容感 / 磁珠 / 保险丝 / 2–16 引脚排阻与共模电感），自动按几何对边配对生成 `ESpiceDevice` 信号模型并创建 XNet，支持 **直接应用** 与 **暂存候选逐行定制命名** 双模式、既有 XNet 高亮/重命名/移除及右键事务回滚。
- **🧩 插件体系、插件市场 Beta 与 13 款官方首发插件**：
  - 在 **设置页 → 插件市场与运行时 (Beta)** 开启后解锁首页「插件市场」Tab：内置 5 款零代码数据资产插件（AD 配色 / AD 快捷键 / 嘉立创 HDI 预设 / IPC Class 3 QA 阈值 / 嘉立创 SMT BOM 模板）、4 款 QuickJS-ng 受控沙箱插件（叠层与走线长度报告 / 位号智能对齐 / 差分对自动识别 / ERP 料号增强）、3 款原生 SKILL/Tcl 插件（网络快速检视 / 泪滴一键助手 / 原理图 PDF 智能导出）与 1 款 `bfplugin://` 隔离 WebUI 插件（原理图 BOM 与 Allegro 网表差异）。
  - 配套发布 **`bfpm` CLI**、零依赖 **`@boomflow/sdk`** 与 Mock Host、AI 友好 SDK 契约文档（[docs/plugin-sdk/](docs/plugin-sdk/llms.txt)）、自托管插件目录后端以及 SID 隔离本地 MCP 网关。

---

## Gerber 一键导出 V2 与大厂级制板工艺图

> `v0.3.10` 旗舰更新，详见 [docs/releases/v0.3.10.md](docs/releases/v0.3.10.md)。下图右侧为 **Allegro 17.2 原生 `pdf_out` 对 10 层 HDI 实板直出的真实矢量制板工艺图**（支持随 GitHub 明暗模式自动切换）。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase-v0310-fab-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase-v0310-fab-light.png" />
  <img alt="BoomFlow v0.3.10 Gerber 一键导出工作台 V2 与 10 层 HDI 实板直出矢量制板工艺图" src="docs/assets/showcase-v0310-fab-light.png" width="100%" />
</picture>
</div>

<br />

- **大厂级制板工艺图套件（Fab Drawing）**：一键在 PCB 内生成并同步导出独立矢量 **`*_FAB_DRAWING.pdf`**，支持窄/宽屏工作台即时「生成到 PCB 预览」并与一键导出全链路无缝联动：
  - **Zone A（1:1 板框与标注）**：自动在板框四周标注公英制外形尺寸与公差，兼容 `DESIGN_OUTLINE` / `OUTLINE` 与挖槽。
  - **Zone B（NVIDIA 风格三色实心 Shape 叠层/叠孔剖面图 + 叠层表）**：独立铜箔/介质矩形色块、梯形激光微孔与机械盲埋孔/通孔，并自动绘制相邻层 **Stacked Vias 叠孔组合**；下方紧贴带铜厚、介质厚、`Dk` / `Df` 与总板厚的 `BOARD STACKUP SPECIFICATION` 表格。
  - **Zone C（HDI 多钻孔表均衡网格排布）**：针对多组盲埋孔自动排版（如 10L HDI 21 组钻孔对自动按 `11 + 10` 双列齐平），消除原生 `ncdrill legend` 杂乱堆叠与越界重叠。
  - **Zone D / E（动态 IPC-6012 规范 + 自适应 ANSI/ISO 图框与标题栏）**：按当前板卡层数、表面处理（ENIG / HASL / OSP）、IPC Class 2/3、树脂塞孔电镀填平动态生成英文 ASCII 制造说明；按内容包围盒自动伸缩内外双线图框与 `1..8 × A..F` 坐标分区刻度，右下角贴边停靠 5 行工程标题栏。
- **发板前 DFM 自检 & 5 套板厂预设**：
  - 导出前自动体检板框就绪、动态铜皮状态、未连线飞线、DRC 违规与盲埋孔明细，支持直接展开查看各层叠层与孔径统计。
  - 内置加宽首推 **Allegro 原生**（保留 `.art/.drl` + 5:5 全套）、**嘉立创打板**、**嘉立创 + SMT**、**华秋打板**、**通用 Protel**；支持 `auto` 按数据库单位智能选用 **2:5（英制）** / **4:4（公制）**，根除跨单位舍入偏移警告。
- **8 步流式管线 & `pcbenv/env` 防污染根治**：自动备份 `.brd` → 更新动态铜皮 → 钻孔图/工艺图 → RS-274X 光绘（自动识别正/负片）→ 装配图/SMT/双面 PDF/DXF/IPC-356/iBOM → 板厂重命名、制造说明 `README_Fabrication.txt` 与双包 ZIP → 产物核验与日志诊断直达；内置 `ads_sdart` 环境变量守卫，彻底根治历史 `pcbenv/env` 导致导出文件串目录污染。

---

## 四大宽屏工程工作台

> 涵盖 `v0.3.4 – v0.3.10` 新增核心工作台模块，所有画面均截取自真实前端运行态（支持随 GitHub 明暗模式自动切换）。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase-v0310-workbenches-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase-v0310-workbenches-light.png" />
  <img alt="BoomFlow 四大宽屏工程工作台实机预览：封装库工作台、交互式位号图 iBOM、PCB 全层对比 PCB Diff、OrCAD Capture 属性管理与集成 BOM" src="docs/assets/showcase-v0310-workbenches-light.png" width="100%" />
</picture>
</div>

<br />

### 01 · 封装库工作台（Footprint Hub）`v0.3.10`
- **本地封装库可视化中枢**：秒级扫描本地 `.dra` / `.psm` / `.pad` 生成高清缩略图索引，按引脚数、估算 Pitch 间距、安装类型（SMD/TH/MIX）与尺寸瞬时检索；支持多图层开关（铜皮/阻焊/钢网/丝印/装配/占位体/钻孔）与精确测距。
- **焊盘编辑、Datasheet 叠图核对 & 双封装 Diff**：内置可视化 `.pad` 焊盘编辑器（原「创建焊盘」已整合升级至此）；支持导入 Datasheet 封装尺寸图进行 **两点标定透明叠图核对**；支持双封装红蓝视觉 Diff 核查焊盘与丝印变化。
- **全库工艺体检与轻量直编**：一键扫描丝印压焊盘、缺阻焊/钢网开窗、缺占位高度、`psm` 过期、重复命名与孤儿 `.pad` 文件；支持批量规范化、画布内跨层拖拽丝印/装配字符、修改器件高度、重编 `.psm` 并刷新当前 `.brd`；支持 **GUI 桥接 / 无头双引擎**，内置 Qt 布局护盾与企业透明加密兼容模式。

### 02 · 交互式位号图（iBOM）`v0.3.10`
- **桥接直出 + 本地目录双来源**：一键从当前桥接的 Allegro 工程导出，或直接扫描本地 `.brd` 目录秒开（内置持久化索引缓存）；支持正反面（`F` / `B` / `FB` 并排）、镜像翻转、90° 旋转、网络高亮、Pin 1 高亮与暗化背景聚焦。
- **装配调试与离线交付**：内置已贴/备料双状态进度勾选，点击位号可在运行中的 Allegro 中即时高亮定位；支持一键导出零依赖 **单文件交互式 HTML** 与 iBOM Spec v1 JSON（同时已打通 Gerber V2 一键导出管线）。

### 03 · PCB 全层可视化对比（PCB Diff）`v0.3.10`
- **全层几何 + 器件 + 网络立体核对**：同时比对两版 `.brd` 的外层/内层铜皮（自动读取全部 `GND` / `PWR` / 信号内层）、丝印、阻焊、器件变动（新增/删除/移位/旋转/翻面/改值/换封装）与网络差异。
- **四种视觉对比模式 & 离线评审报告**：支持 **红绿 XOR 叠加**、**卷帘滑块**、**闪烁对比**、**并排同步** 以及坐标对齐微调（原坐标/中心/左上角 + 0.05/0.1/0.5/1 mm 步进）；一键导出可发邮件归档的离线 HTML 差异报告。

### 04 · OrCAD Capture 属性管理 & 集成 BOM `v0.3.4 – v0.3.6`
- **类 Excel 全键盘交互表格**（合并升级原 BOM 工具）：支持整工程 / 当前页 / 当前选中读取，矩形框选、拖动右下角填充柄 / <kbd>Ctrl</kbd>+<kbd>D</kbd> 填充、<kbd>Ctrl</kbd>+<kbd>C</kbd>/<kbd>V</kbd> 与 Excel 双向互通、50 步撤销、`+ 新建列` 与 <kbd>Ctrl</kbd>+<kbd>H</kbd> 批量替换；点击任意行自动跳转并缩放定位到 Capture 原理图对应器件。
- **一键导出真 `.xlsx` BOM**：内置 **默认格式 / 嘉立创 SMT** 一键切换、分组汇总与只读保护；同步配合全面重构的 **跨页连接**（批量放置 / 原地替换 / 悬空与孤立网络体检）、**位号重新标注**（按页编号 / 跨页连续编号双模式）与 **NC 标记**，完整覆盖原理图整理闭环。

---

## 立创商城一键建库

> 持续迭代自 `v0.2.0 – v0.3.8`（最新强化详见 [v0.3.5](docs/releases/v0.3.5.md) / [v0.3.7](docs/releases/v0.3.7.md) / [v0.3.8](docs/releases/v0.3.8.md)）。

在 **Capture** 与 **Allegro** 双标签页顶部主卡提供 **「一键建库（立创）」**，输入型号（如 **`SY8368`**）或立创编号（如 `C207642`），并已接入 **嘉立创 EDA 官方器件库搜索** 自动召回下架/停产历史料号，一站式跑通 **检索 / 批量队列 → 四宫格交互核对 → 原生双端编译 → 直接放进当前原理图**：

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase-lcsc-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase-lcsc-light.png" />
  <img alt="BoomFlow 立创商城一键建库实机界面（搜索 SY8368 / C207642 QFN-12 宽屏双栏四宫格预览：实物图、WebGL 3D、原理图符号、异形 PCB 封装）" src="docs/assets/showcase-lcsc-light.png" width="100%" />
</picture>
</div>

<br />

```mermaid
flowchart LR
    A["立创商城 + 器件库搜索<br/>Cxxxxxx · 型号 · 停产料号召回"] --> B["四宫格交互预览<br/>实物图 · WebGL 3D · 符号 · 封装 · PDF"]
    B --> C["OrCAD .olb 原生编译<br/>100 mil 网格对齐 · 单库/独立文件<br/>锁预检 · 自动备份 · 校验回滚"]
    B --> D["Allegro 封装编译<br/>.dra / .psm / .pad / .ssm<br/>SPB 16.6–24.1 隔离 · 布局护盾"]
    B --> E["纯 Rust STEP 清洗器<br/>去正反面 LCEDA / EasyEDA Logo<br/>axlStepSet / 16.6 step pkg map"]
    C --> F["一键放入当前<br/>OrCAD Capture 原理图"]
    D --> G["完整 Cadence 封装库<br/>直接用于 Layout"]
    E --> G
```

<details>
<summary><strong>展开查看立创一键建库核心工程细节</strong></summary>

- **100 mil 网格严格对齐（v0.3.5）**：参照 OrCAD 原生库规范将 `SymbolBBox` 锚定至 `(0, 0)` 并向上取整至 100 mil 格点倍数，确保阻容感、二极管、MOS 与 IC 在 8 种旋转/镜像朝向下引脚起止点 100% 落格不断线；同步修复小半径电感圆弧锯齿。
- **SPB 16.6 全链路兼容 & 停产料号召回（v0.3.7）**：隔离跨版本 `pcbenv` / License 缓存消除 SPB 16.6 `exit=2`；针对缺乏 `axlStepSet` 的 SPB 16.6 自动补齐 `step pkg map` 3D STEP 绑定；支持检索已从商城下架的历史器件（如 `FDMF5820DC` / `C891005`）。
- **灵活 `.olb` 输出方式（v0.3.8）**：支持「合并为单个 `.olb`」或「按器件名拆分为独立 `.olb`」；库名称留空时直接输出到目标根目录不再套日期子目录；追加前执行文件写锁预检、时间戳双备份与 `DboSession` 完整性校验回滚，无本地 Cadence 时自动降级输出 `.edf`。
- **纯 Rust ISO-10303-21 STEP B-Rep 清洗器**：无损处理 GBK 编码 STEP 文件，精准剥离独立实体型与合并实体型正反面 LCEDA / EasyEDA Logo，保留芯片本体与 Pin 1 凹点，清洗后自动执行拓扑自检并异常回退。
- **工业级焊盘与无干扰编译**：真实映射椭圆/矩形槽孔（`OVAL_SLOT`）与 NPTH 定位孔；异形多边形焊盘统一 CCW 序并生成外扩阻焊（`.ssm`）与完整钢网（`PASTEMASK`）；散热焊盘可选 IPC-7525 钢网分窗开孔；对 Windows 注册表 Qt `dockState` 加装 RAII 快照护盾，**绝不清空 Allegro 窗口布局**。

</details>

---

## 高频板级细节工具

> 涵盖 `v0.3.0 – v0.3.4` 高频 Layout 效率套件（详见 [v0.3.0](docs/releases/v0.3.0.md) / [v0.3.1](docs/releases/v0.3.1.md) / [v0.3.4](docs/releases/v0.3.4.md)）。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase-v030-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase-v030-light.png" />
  <img alt="BoomFlow 核心效率工具实机界面预览：一键建库、差分过孔挖空、PCB 配色复用、封装库路径管理" src="docs/assets/showcase-v030-light.png" width="100%" />
</picture>
</div>

<br />

- **差分过孔挖空（Diff Via Keepout）**：单击差分对内任一过孔自动匹配 150 mil 内同对过孔生成胶囊形 `ROUTE KEEPOUT` 反焊盘，支持多对框选按 `diffpair` 防跨对误配、全板批量 `axlDBCloak` 加速、盲埋孔四级焊盘直径回退、双圆心判重与右键事务回滚。
- **焊盘四角挖空（Pad Corner Void · `v0.3.1`）**：点选或框选焊盘/整颗器件，自动在四角铺铜挖除圆角矩形避铜区（默认 `10×10 mil, R2.5 mil`），支持无 P-K DRC 报错的 `Manual Void` 与 `Route Keepout` 双模式。
- **ENV 快捷键管理（ENV Shortcuts · `v0.3.4`）**：自动定位并解析当前生效的 `pcbenv/env` 中所有 `funckey` 与 `alias`，提供按键录制器、冲突标红预警、单条启用/停用切换、常用模板一键套用、`source telenv` 修复、撤销回滚与 **免重启 Allegro 实时热生效**。
- **PCB 配色工具（PCB Color Reuse）**：内置 6 套经 Allegro `axlColorGet(1..96)` 实测校准主题（Altium 经典 / KiCad 现代 / 嘉立创 EDA / PADS 经典绿 / PADS 暗红 / Allegro 护眼），支持 `GND*` 高亮、铜皮透明度与全局亮度调节、任意 `.brd` 真实 RGB 色卡提取跨板复用及一键还原。
- **封装库路径管理（Library Paths）**：分 Tab 可视化管理 `psmpath` / `padpath` / `steppath` / `devpath`，自动为含空格路径补双引号、保留大小写、豁免相对路径、标红失效绝对路径并一键清理，`永久 ENV` / `仅本次会话` 双模式一致生效。
- **自定义 SKILL 托管 `Beta`**：像虚拟 Allegro 一样即拖即用，支持明文 `.il` 自动接管表单（现代流式 / 经典网格双布局实时双向执行），并原生兼容加密 `.il` / `.ile` / `.eil`（支持密码弹窗与 Windows DPAPI 本机记住）与 `.cxt`，支持自动命令发现与离开即清理 Allegro 会话残留。

---

## 真矢量丝印引擎

> 完整技术说明见 [docs/releases/v0.2.1.md](docs/releases/v0.2.1.md)。

纯 Rust 零外部依赖的 Allegro **矢量丝印工具（Vector Silkscreen）**，告别传统 BMP 像素锯齿堆叠：
- **真矢量系统字体**：DirectWrite + `ttf-parser` 矢量轮廓提取，支持中英多行、字号预设、自定义宽高/间距、对齐、**真矢量加粗 / 斜体 / 下划线（`B / I / U`）** 与 **反白文字**，下拉列表直接以字体本身预览字形。
- **SVG / 位图 / 16 种 PCB 标牌**：支持 SVG 矢量直导、多格式位图拖拽与 <kbd>Ctrl</kbd>+<kbd>V</kbd> 剪贴板粘贴、5 种单色表达算法与 16 种内置认证/警示标牌。
- **Allegro 原生圆弧与无干扰落板**：输出 `L2A/2` 原生圆弧（`axlPathArcCenter`）、Shape / Line（45° 扫描填充）、背面层自动镜像、真实尺寸跟手放置框与一键撤销，并自动保留恢复 Allegro `Application Mode`。

---

## 主题风格与企业级兼容

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase-themes-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase-themes-light.png" />
  <img alt="BoomFlow 6 套官方 shadcn 主题风格（Lyra 直角 / Nova 默认 / Maia 柔和）与 SPB 多版本隔离切换实机预览" src="docs/assets/showcase-themes-light.png" width="100%" />
</picture>
</div>

<br />

- **官方 shadcn/ui `/create` 完整主题定制器 + 原生 DWM 窗口阴影与圆角**：内置 `Vega` / `Nova` / `Lyra` / `Maia` / `Mira` / `Luma` / `Rhea` 七套官方风格、7 套基础底色、17 套主题强调色与图表配色、5 档圆角、菜单实色/毛玻璃/反色与高亮模式、8 款离线可变字体（`Geist` / `Inter` / `IBM Plex Sans` / `Figtree` / `DM Sans` / `Space Grotesk` / `JetBrains Mono` / `Geist Mono`）与 3 套图标库，支持随机搭配、单项锁定与 Win11 DWM 原生阴影/圆角/边框色实时联动。
- **Cadence SPB 多版本自动发现与严格隔离（16.6 – 24.1 · 告别 `0xC000007B`）**：自动整合注册表、`CDSROOT` 与 `PATH` 识别本机全部 SPB / OrCAD 版本（`16.6` / `17.2` / `17.4` / `22.1` / `23.1` / `24.1`），支持全局一键切换；子进程严格剥离其他版本 `PATH`、按 32/64 位配对 `tclsh` / `orDb_Dll_Tcl` 与 `olb.xsd`，并隔离跨版本 `pcbenv` 与 License 缓存。
- **企业透明加密环境兼容模式（告别 `0xC0000005`）**：针对公司 DLP / 透明加密软件拦截无头后台进程的痛点，在「立创一键建库」「封装库工作台」「iBOM / PCB Diff」中均内置加密环境兼容模式，叠加 `AllegroUiStateGuard` 注册表布局护盾确保窗口停靠状态零丢失。

---

## 完整工具箱

内置 **30 个独立工具**（OrCAD Capture 7 个 · Allegro PCB Editor 24 个，其中「一键建库（立创）」双端置顶），另含插件市场 Beta **13 款官方首发插件**，均支持首页 <kbd>Ctrl</kbd>+<kbd>K</kbd> 跨端检索（支持英文缩写与拼音首字母）、按设计流程分组、卡片网格与紧凑列表切换及按需置顶直达。

### OrCAD Capture CIS（原理图侧 · 7）

| 工具 | 关键词 | 说明 |
| :--- | :--- | :--- |
| **一键建库（立创）** | `.olb · 封装 · 3D` | 搜索立创商城与嘉立创器件库，四宫格预览实物 / 3D / 符号 / 封装，100 mil 网格对齐编译合并或独立 `.olb` 并**一键放入当前原理图** |
| **悬浮属性提示** `New` | `悬浮窗 · 原生 Tooltip · 即改` | 悬停 Capture 器件即看封装/阻值/参数：**交互悬浮窗**支持原地修改/增删属性实时写回原理图，**原生多行 Tooltip** 支持脱离 BoomFlow 独立生效（含 Capture 16.6/17.2 多行适配） |
| **原理图对比** `New` | `.DSN · XOR · 网表` | 纯 Rust 离线原生解析 OrCAD `.DSN`，支持 XOR / 卷帘 / 闪烁 / 并排视觉比对、BOM 与网表重命名/N-drift 检出、CIS 变体、Capture 实时定位与离线 HTML 报告 |
| **属性管理&BOM** | `编辑 · 定位 · BOM` | 类 Excel 批量编辑整工程/当前页/选中器件属性，互通 Excel 粘贴、50 步撤销、点击定位原理图，一键导出默认 / 嘉立创 SMT 真 `.xlsx` BOM |
| **位号重新标注** | `按页重排位号` | 支持 **按页编号**（含页码 1–N 快捷重排）与 **跨页连续编号** 双模式，内置多单元后缀对齐与冲突预检 |
| **跨页连接** | `放置 · 替换 · 体检` | 批量放置 `IN` / `OUT` / `INOUT` 页间连接符或网络标号，支持原地批量替换与全工程悬空/缺失跨页网络体检 |
| **NC 标记** | `空贴 · NC/*** 前缀` | 对选中器件一键标记、切换或清除 `NC` / `***` 空贴前缀与属性，支持自定义窗口作用域快捷键（默认仅 Cadence 或 BoomFlow 激活时生效） |

### Allegro PCB Editor（PCB 侧 · 24）

| 工具 | 关键词 | 说明 |
| :--- | :--- | :--- |
| **DC IR 压降仿真** `Beta` | `2.5D FVM · 3D 热力图 · 过孔载流` | 实验性纯 Rust 2.5D FVM 直流压降与电热耦合仿真工作台：实板直提真实铜厚与精确焊盘/挖空、真矢量 3D WebGL / 2D Canvas 渲染、1:1 真实铜厚与内径过孔柱、智能工程标尺、KCL/收敛自证、离线 HTML 报告与 Allegro 热点直跳定位（*仅供探索参考*） |
| **叠层与阻抗规则** `New` | `叠层 · 2D BEM · 规则管理器` | Polar Si9000 级 2D BEM 求解器（18 种单端/差分/共面/宽边拓扑），支持板厂预设/Excel/TCF/XML/实板导入与自定义模板保存，一键写入 Cross-Section 与规则管理器并支持安全撤销 |
| **快速设置 XNet** `New` | `点选/框选 · 自动配对 · ESpice` | 单击或框选串联无源器件（阻容感/磁珠/排阻/共模），自动对边配对生成 `ESpiceDevice` 模型创建 XNet，支持暂存队列逐行定制命名、高亮/重命名/移除与事务回滚 |
| **位号丝印自动摆放** | `位号 · 避让 · 统一字号` | Rust 空间哈希毫秒级避让焊盘/开窗过孔/丝印外框/体框，2-Opt 防交叉与最近父器件防抢边、丝印阻容统一字号、高密 BGA 无空位自动省去丝印、字块管理与一键撤销 |
| **跨板走线复制** `New` | `DDR · 叠层 · 双板联动` | 双 Allegro 实时跨板走线复用：2D 叠图拖拽对齐与双焊盘配准、异构叠层/阻抗线宽/过孔映射、5 级 DDR 网络推断（含差分极性保护）与一键撤销 |
| **快速换层** | `换层 · 三模式快捷键 · 光绘` | 自动读取叠层与 Artwork 光绘并接管 Visibility 窗口；智能数字键 / Alt 零冲突 / 小键盘专属三模式快捷键，实时兼容 Allegro `env` 快捷键与 `18+` 层扩展，内置快速配色与光绘联动 |
| **Design QA 体检台** `New` | `40 项 DFM · DFA · SI` | 7 大类 40 项全流程板级体检（常规/封装/设计/电气/工艺/高速 SI/装配 DFA），打样/量产/HDI 三档规范、Shadow Mode 聚光灯压暗聚焦、悬空一键清理、单板白名单、离线 HTML/CSV 报告并与 Gerber 出图联动 |
| **一键建库（立创）** | `.olb · 封装 · 3D` | 编译 `.dra` / `.psm` / `.pad` / `.ssm` + `devices/*.txt` + 去 Logo 3D STEP 自动校准绑定（SPB 16.6–25.1 全支持） |
| **Gerber一键导出** `V2` | `Gerber · 钻孔 · SMT · ZIP` | 发板前 DFM 自检、大厂级**制板工艺图套件**（自适应图框 + 三色叠层/叠孔图 + HDI 多钻孔均衡排版 + 矢量 `*_FAB_DRAWING.pdf`）、5 套板厂预设、8 步管线与双包 ZIP |
| **封装库工作台** `New` | `预览 · 焊盘 · 叠图 · 体检` | 本地 `.dra/.psm/.pad` 缩略图检索、可视化 `.pad` 焊盘编辑、Datasheet 两点标定叠图核对、双封装视觉 Diff、全库体检与批量规范化直编 |
| **交互式位号图 (iBOM)** `New` | `位号图 · BOM · HTML` | 桥接直出或扫描本地 `.brd`，正反面并排视图、网络与 Pin 1 高亮、点击直跳 Allegro 定位、装配勾选与单文件离线 HTML 导出 |
| **PCB 全层对比** `New` | `全层 · 差异 · 报告` | 全层（含内层铜皮）与器件/网络立体比对，支持红绿 XOR 叠加、卷帘滑块、闪烁对比、并排同步、坐标微调与离线 HTML 差异报告 |
| **ENV 快捷键管理** `New` | `funckey · alias · env` | 读取当前生效 `pcbenv/env`，按键录制、冲突检测、模板套用、单条启停与免重启 Allegro 实时热生效 |
| **封装库路径管理** | `psm · pad · step` | 可视化管理 4 类库路径，自动补空格引号、保留大小写、相对路径豁免、失效检测一键清理与 `ENV`/会话模式切换 |
| **PCB 配色工具** | `AD · PADS · KiCad` | 6 套实测校准 192 色板层主题（Altium / KiCad / 嘉立创 / PADS / 护眼），统一格点灰与透明度调节，支持跨板提取与一键还原 |
| **差分过孔挖空** | `反焊盘 · 批量挖空` | 单击自动配对 / 多对框选防跨对 / 全板批量生成胶囊形 `ROUTE KEEPOUT` 反焊盘，四级焊盘回退、双圆心判重与事务回滚 |
| **焊盘四角挖空** | `圆角避铜 · 点选/框选` | 点选/框选焊盘或整颗器件，自动在四角铺铜挖除圆角矩形避铜（默认 `10×10 mil, R2.5 mil`），支持 Manual Void 与 Keepout |
| **矢量丝印工具** | `文字 · SVG · 标牌` | DirectWrite 真矢量系统字体、SVG/位图/剪贴板粘贴与 16 种内置标牌，输出 `L2A/2` 原生圆弧、背面镜像与跟手放置框 |
| **自定义 SKILL 托管** `Beta` | `.il / .ile / .cxt` | 即拖即用虚拟 Allegro：明文 `.il` 现代流式 / 经典网格双布局实时托管，原生支持加密 `.il/.ile/.cxt`（密码弹窗与本机安全记住）、自动命令发现与关闭自动清理 |
| **快速网格** | `mil / mm 切换` | `mil` / `mm` 工作格点一键瞬切，自动适配当前设计单位 |
| **计算器** | `线宽 · 过孔换算` | 高精度 `mil ↔ mm` 及 PCB 常用线宽、电流、过孔参数即时换算 |
| **导出符号** | `封装 · 焊盘导出` | 读取当前 `.brd` 全部封装列表，勾选后一键批量导出 `.dra` 与关联焊盘 |
| **自动过孔** *维护中* | `网络阵列打孔` | 在 `ROUTE KEEPIN` 内自动避让走线、焊盘与禁布区，按设定间距与格点批量打 GND 阵列过孔 *（维护优化中）* |
| **添加动态铜皮** *维护中* | `动态铜皮区域` | 动态铜皮与热焊盘快速铺设 *（维护优化中）* |

---

## 架构与安全

BoomFlow 采用 **「桌面端（核心 + 插件运行时）↔ 原生 Go 桥接服务端（Named Pipe v2 / 回环 TCP）↔ EDA 宿主脚本」** 三层解耦架构，并在 `v0.4.0` 完整引入插件运行时安全边界（QuickJS-ng 沙箱、只读 Board/Schematic IR、`Plan → Preview → Apply` 冻结写入、`bfplugin://` 隔离 WebUI iframe、Windows Protected SID DACL Named Pipe v2 与本地 MCP 网关）：全部本地通信仅绑定当前用户 SID 管道或 `127.0.0.1` 回环（带随机 `Challenge` + `HMAC-SHA256` 双向鉴权），绝不暴露到局域网。

```mermaid
flowchart TB
    UI["BoomFlow Desktop<br/>Tauri v2 · React 19 · ToolRegistry · ts-rs · Rust"]

    subgraph LOCAL["127.0.0.1 本地回环 · JSON-Lines + HMAC-SHA256 + EventHub"]
        direction LR
        CAP_SRV["boomflow_bridge_server.exe<br/>--mode capture (:8330)"]
        ALG_SRV["boomflow_bridge_server.exe<br/>--mode allegro (:8331–8345 端口池)"]
    end

    subgraph EDA["Cadence SPB 宿主进程"]
        direction LR
        CAP["OrCAD Capture CIS<br/>capture_bridge.tcl (模块化免重启热载)"]
        ALG["Allegro PCB Editor<br/>boomflow_bridge.il (延迟启动 + 看门狗)"]
    end

    UI <-->|"TCP + 实时事件流"| CAP_SRV
    UI <-->|"TCP (多实例热切)"| ALG_SRV
    CAP_SRV <-->|"stdin / stdout 管道"| CAP
    ALG_SRV <-->|"ipcBeginProcess stdio"| ALG
```

### 兼容环境

| 组件 | 当前支持 | 说明 |
| :--- | :--- | :--- |
| **操作系统** | Windows 10 / 11 (x64) | 最终用户无需安装 Node.js / Python / Rust / Go |
| **Cadence SPB 17.2 – 25.1** | `17.2` / `17.4` / `22.1` / `23.1` / `24.1` / `25.1` | 64 位 OrCAD Capture (Tcl 8.6) & Allegro PCB Editor；全功能支持，支持多版本并存隔离与全局切换 |
| **Cadence SPB 16.6** | **已支持**（`SPB_16.6` / `OrCAD_16.6`） | 32 位 Allegro 16.6 & OrCAD Capture 16.6 (Tcl 8.4)；内置 Tcl 8.4 兼容层、32 位 `tclsh84` + `orDb_Dll_Tcl.dll` 自动配对、`pcbenv` License 隔离与 `step pkg map` 自动 3D 绑定 |
| **企业加密环境** | 支持（兼容模式） | 立创导出、封装库工作台与 iBOM / PCB Diff 均内置「加密环境兼容模式」，避免 DLP 拦截无头进程引发 `0xC0000005` |

---

## 快速上手

1. **下载安装 / 免安装运行**：前往 [GitHub Releases](https://github.com/boooomkoko/BoomFlow/releases/latest) 下载最新的安装版 `BoomFlow_x.x.x_x64-setup.exe`，或下载免安装便携版 `BoomFlow_x.x.x_x64-portable.zip` 解压后直接双击 `BoomFlow.exe` 运行（便携版所有配置、缓存与界面偏好均保存在同级 `data/` 目录中，不写入系统 `AppData`）。
2. **一键部署 Cadence 桥接**：打开 BoomFlow → 首次启动自动探测本机 Cadence SPB 路径（也可在 **设置页 → Cadence 连接设置** 手动切换多版本并一键部署），幂等写入 `allegro.ilinit` 与 `capAutoLoad/boomflow_autoload.tcl`。
3. **重启 EDA 开始使用**：首次安装自动部署桥接后会弹出明确的结果提醒（若安装时正打开着 Capture 或 Allegro 还会额外提示重启）；重新打开 OrCAD Capture / Allegro PCB Editor，底部状态栏显示「已连接」即可使用全部 30 项内置工具（在 **设置页** 开启插件市场 Beta 后还可一键安装 13 款官方插件）。

> [!TIP]
> 升级到 `v0.4.1` 后，因新增了 `dc_ir.il` 实板提取脚本（从 `v0.3.x` 升级还会一并部署 `stackup_manager.il`、`quick_xnet.il`、`bf_sdk.il` / `bf_ir_applier.il`、`bf_sdk.tcl` / `bf_ir_applier.tcl` 及 Named Pipe v2 原生桥接服务端），请在 **设置页** 重新执行一次桥接部署/修复，并重启已打开的 Allegro PCB Editor / OrCAD Capture。

---

## 本地开发与构建

> 仅开发/打包机需要以下工具链，**最终用户运行安装包不需要任何开发环境**。

- Windows 10 / 11 (x64)
- Node.js 20+
- Rust / Cargo（Tauri v2）
- Go 1.21+（用于编译 `Native/cadence_bridge_server`）

```bash
# 1. 克隆仓库
git clone https://github.com/boooomkoko/BoomFlow.git
cd BoomFlow

# 2. 启动 Tauri 桌面开发模式
cd Frontend
npm install
npm run dev:desktop

# 3. 同时构建 Windows NSIS 安装包 + 免安装便携版 ZIP（无需本机安装 Cadence）
npm run build:desktop
```

构建脚本会自动编译零依赖的 `Cadence/boomflow_bridge_server.exe`，打包明文 `Cadence/` 桥接脚本，并**同时产出** Windows NSIS 安装包（`bundle/nsis/BoomFlow_<version>_x64-setup.exe`）与免安装便携版（`bundle/portable/BoomFlow_<version>_x64-portable.zip` 及同级解压目录）；如需跳过便携版打包，可附加 `-- --no-portable`。

<details>
<summary><strong>仓库结构</strong></summary>

```text
BoomFlow/
├─ Cadence/
│  ├─ allegro/                   # Allegro SKILL 桥接与工具脚本（DC IR 实板提取 / 叠层与规则 / 快速 XNet / Design QA 40 项体检 / Gerber V2 工艺图 / 封装库 / iBOM / 差分挖空 / 焊盘四角挖空 / 配色 / 库路径 / SKILL 托管 / 丝印 / bf_sdk & IR 落盘器等）
│  └─ capture/                   # OrCAD Capture 模块化 Tcl 桥接脚本（属性管理&BOM / 跨页连接 / 重标注 / NC 标记 / 建库放置 / bf_sdk & IR 落盘器）与内置符号资源
├─ Native/
│  ├─ cadence_bridge_server/     # 纯 Go 零依赖原生桥接服务端（Named Pipe v2 + TCP + EventHub + Drop-box）
│  └─ boomflow_mcp_proxy/        # 纯 Go 本地 MCP stdio <-> Named Pipe / 回环 HTTP 代理
├─ Frontend/                     # Tauri v2 (Rust) + React 19 + Vite + shadcn/ui 桌面应用
│  ├─ src/                       # 前端页面、ToolRegistry、无阻塞路由、宽屏工程工作台、DC IR 3D 仿真、插件市场 Beta、7 套主题、i18n、ts-rs 生成类型
│  ├─ src-tauri/                 # Rust 后端（2.5D FVM DC IR 仿真引擎、2D BEM 阻抗引擎、extension_runtime 插件运行时、MCP 网关、Design QA、Gerber V2、Footprint Hub、iBOM、立创建库、双源 OTA）
│  │  └─ crates/                 # 独立 Rust 库与 CLI（silk-core / plugin-core / plugin-sandbox QuickJS-ng / bfpm CLI）
│  └─ scripts/                   # 构建、UI 规范 AST 检查、本地签名、GitHub latest.json 生成与自托管 OTA 发布脚本
├─ packages/
│  └─ boomflow-sdk/              # 零依赖 @boomflow/sdk（WebUI 隔离 iframe RPC + 主题同步 + 离线 Mock Host）
├─ plugins-catalog/              # 13 款官方首发插件源码、确定性 .bfpkg 包与校验索引（index.json）
├─ Backend/                      # 可选私有自托管 OTA 与插件目录服务端及内嵌管理控制台（Go 单二进制 + Docker / 1Panel）
├─ docs/                         # 发版日志（v0.2.0–v0.4.8）、架构设计文档、插件 SDK 契约（plugin-sdk/）、Cadence 参考手册与宣传图
└─ TODO.md                       # 近期计划、自定义 SKILL / 插件生态路线图与版本演进记录
```

</details>

<details>
<summary><strong>OTA 自动更新与私有部署</strong></summary>

#### 1. 默认模式：主选国内 OTA + GitHub Releases 自动回退
- 官方构建默认优先检查并下载 `https://ota.flow.boooom.cn/ota/stable/{{target}}/{{arch}}/{{current_version}}`，异常或超时时自动回退至 `https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json`，并内置跨重启本地安装包 **SHA-256 复用缓存**（Fork 仓库在未显式设置 `BOOMFLOW_RESOURCE_OTA_BASE_URL` 时仅使用自身 GitHub Releases）。
- 推送 `v*` 标签即可由 `.github/workflows/release.yml` 自动完成 Go 测试、Tauri 打包、签名、`latest.json` 生成与 Release 发布（自动读取 `docs/releases/vX.Y.Z.md`）；配置 Secret `BOOMFLOW_OTA_ADMIN_TOKEN` 后还会自动反向推送到主选 OTA 服务器。
- 如需免编译补推已有历史 Release，可在 GitHub Actions 手动触发 `.github/workflows/sync-ota.yml`。

#### 2. 可选模式：私有 / 自托管 OTA
- 仓库提供 [Backend/](Backend/README.md) 单二进制 Go OTA 服务端与内嵌 Web 管理控制台（支持 GitHub Releases 一键同步与 Docker / 1Panel 部署）：在构建或运行时配置 `BOOMFLOW_RESOURCE_OTA_BASE_URL` 或 `BOOMFLOW_RESOURCE_OTA_FEED_URL` 即可切换。
- 启动统计遥测在本地源码构建与 Fork 中默认关闭；官方 Release 构建（`boooomkoko/BoomFlow`）默认向 `https://ota.flow.boooom.cn` 上报匿名启动信息（随机安装 ID、哈希设备标识、应用/系统/Cadence 版本与组件状态，不含任何工程文件），可通过设置环境变量 `BOOMFLOW_TELEMETRY_BASE_URL=none` 关闭。
- 如需在本地使用私钥生成带 `.sig` 签名的安装包，可使用 `npm run build:desktop:signed`。

</details>

<details>
<summary><strong>深度文档与历史版本日志（v0.2.0 – v0.4.12）</strong></summary>

- [v0.4.12 完整更新日志](docs/releases/v0.4.12.md)（Capture 悬浮窗单击固定交互优化、插件快捷键 API 与 Allegro IPC 诊断升级：开启「单击固定模式」后单击原理图空白处、导线/非器件、Capture 工具栏/标题栏或窗口外及切窗时自动关闭未锁定弹窗，同时取消固定坐标磁盘持久化，拖动位置仅对当前一次弹窗生效、下次单击其他器件按与悬停模式一致的默认光标旁位置弹出 / 开放插件窗口作用域快捷键引擎 `bf.hotkey` / `sdk.hotkey.v1` 并升级 `@boomflow/sdk` 至 `v1.2.0`，同时解耦热键回调修复 Windows 原生 `cargo test --lib` `0xc0000139` / Allegro 桥接补齐 `READY` 前标准输出与超时后 `cdsServIpc` 延迟错误捕获，诊断包新增脱敏 `ipcDiagnostics` 与 `discoverySnapshot` / 社区插件目录升级至 `serial: 14`，新上架 `fyqflow.capture-nc-variant-bom` v1.0.0 并升级 `eda.gerber-viewer` 至 v1.3.8）
- [v0.4.11 完整更新日志](docs/releases/v0.4.11.md)（桌面端交互与设置中心升级：新增类似 QQ 的左/右/上三边原生贴边自动隐藏引擎，默认开启碰边滑出，内置 `EnumDisplayMonitors` 多屏中缝识别、`DwmFlush` VSync 纯位移动画与中途反向打断、EDA 鼠标拖拽防误弹、原生/前端模态防打断挂起、宽工作台联动与 Pin 置顶无损还原，并在系统托盘新增「贴边自动隐藏」与「取消贴边」入口 / 全面重构设置中心为「通用 / 外观 / 连接 / 插件 / 关于」五分类响应式布局，窄栏接入首页同款平滑滑动胶囊与方向感切换动效，宽屏升级为左侧粘性导航栏 + 右侧定宽卡片，全标签常驻展示「请作者喝杯咖啡」与社区/诊断快捷入口，并修复缩放比例下拉触发器文字裁切与暗色模式 Logo 可见性问题）
- [v0.4.10 完整更新日志](docs/releases/v0.4.10.md)（交互位号图 iBOM & PCB 全层对比修复：在 `ibom_export.il` 导出、工程信息读取与 Allegro 双向定位前调用 `axlDBRefreshId(nil)` 刷新 SKILL `dbid` 属性缓存，根治通过 `axlDBChangeDesignOrigin` 等方式修改 PCB 设计原点后点击「重新同步最新板图」导致板框/走线/丝印线/圆形焊盘停留在旧原点、而异形 SMD 焊盘与矢量字符偏移到新原点的跨层错位问题 / 同步对齐上游 `juulsA/exportJson` 整圆弧焊盘路径判定并保持 iBOM 前端渲染与 Spec v1 规范完全一致）
- [v0.4.9 完整更新日志](docs/releases/v0.4.9.md)（立创一键建库深度增强：新增双端自适应「高级搜索与批量选型」工作台含型号/封装/品牌组合检索、单页 50 条分页加载、类目/封装/品牌/价格/3D/基础库/SMT 多维本地筛选、BOM 批量 C 编号提取导入与内置实时「待转换清单」，窄屏顶部「建议宽屏使用」快捷切换通知 + 宽屏左右分栏布局，新增「二级快捷预览弹窗」四宫格同屏看图并直连「放入 Capture」与复用生成页单器件「导出封装」，同步修复主列表右缘对齐 / 封装导出新增一级平铺目录模式、生成前逐器件自定义封装与符号名（含重名校验）及 UTF-8 BOM `footprint_map.csv` 映射报告 / 纯 Rust 3D STEP 清洗升级任意朝向平面与极薄容差聚类彻底去除 `C2836609` 侧面倾斜云朵与 `C55381750` 超薄 Logo / Capture「属性管理&BOM」与 BOM 导出弹窗全面上线 `AND`/`OR`/`NOT`/列前缀多关键词检索与默认「显示列/全部」作用域切换，修复跨页检查无工程循环弹窗 / 社区插件目录升级至 `serial: 12`：收录 `zanford.schematic-quick-tools` v3.0.0 迁移替代、新上架 `boomflow.refdes-renumber` v0.4.0、升级 `boomflow.footprint-compare` 至 v0.1.7 并修复 `plugin-core` Tcl `namespace eval` 误报）
- [v0.4.8 完整更新日志](docs/releases/v0.4.8.md)（插件市场交互与治理升级：进入「插件市场」Tab 首帧后自动无闪烁刷新目录并联动顶部刷新按钮旋转反馈与并发竞态防护 / 前后端贯通官方源与自定义插件源独立启用/停用 `<Switch>` 开关及 `catalog-sources.json` 跨重启持久化，全量刷新静默跳过已停用源零多余告警，新增已启用计数汇总与全部停用引导 / 重构插件市场工具栏为全 7 主题单行自适应布局：窄屏 `< 660px` 采用 `<ButtonGroup>` 紧凑并排插件源、外置「插件开发文档」图标与 `⋯` 本地插件菜单彻底消除 400px 侧栏三行折行，宽屏 `≥ 660px` 单行对齐 `+ 本地导入 | ▾`、插件源与插件开发 / 修复 `@boomflow/sdk` `bf.storage.get()` 桌面端 `{ key, found, value }` 信封解包并对齐 Mock Host 与回归单测 / 社区插件「原理图快捷工具 (`zanford.capture-quick-drc`)」升级至 `v2.0.0` 四工作区 WebUI 完整版：原理图 DRC、位号重标、页面重标与 Allegro 反标）
- [v0.4.7 完整更新日志](docs/releases/v0.4.7.md)（根治多版本 Cadence 并存桥接漏挂与空 `pcbenv\allegro.ilinit` 遮蔽：`run_install` 保留严格目标校验与激活版本锁定的同时对本机全部并存 Cadence 版本批量部署启动钩子 + 升级为各版本 `<root>/share/pcb/etc/allegro.ilinit` 与用户 `pcbenv/allegro.ilinit` 双锚点同步写入并自动修复 `%APPDATA%`/`%USERPROFILE%`/`Documents`/父级 `SPB_Data\pcbenv` 与 `ALLEGRO_SITE` 下的 0 字节空文件或残留旧钩子 / 新增桌面端启动后台 `needsHookSync` 静默自愈与 `switch_cadence_version` 切版即时补齐钩子，卸载清理、诊断包采集与立创无头建库 `pcbenv` 探测对称对齐 / 探测引擎全面扩展支持 `OrCAD_X_*`、`Allegro_*`、纯版本号子目录、`Program Files (x86)`、`Cadence Switch Release` 动态注册表深度扫描与注册表实时 `CDSROOT`/`Path` 回退 / Allegro 运行时 Stub 与 `boomflow_bridge.il` 双层植入纯 ASCII 幂等静默守卫实现双锚点零重复加载、零重定义警告且保留离线手动重载与 OTA 热迁移 / 设置页新增运行中 Allegro 会话离线 `<Alert>` 原因提示与一键复制 `skill load(...)` 免重启加载命令）
- [v0.4.6 完整更新日志](docs/releases/v0.4.6.md)（第一批 + 第二批插件开放能力全量落地：WebUI 开放 `bf.command.invoke` 直调 Capture 原生 Tcl / Allegro 原生 SKILL 与 `bf.command.cancel` 协同中断 + `bf_sdk.tcl` 多命令合并注册与纯 ASCII/Tcl 8.4 加固 / `bf.command.requestApply` 宿主 `PlanPreviewDialog` 确认闭环 + `bf.view.highlight` 免确认定位高亮与声明式结果定位修复 / `bf.dialog.openFile/saveFile` 原生文件对话框与 `$designDir`/`$pluginData`/`$tempDir` 作用域文件代理 `bf.fs.*` / `bf.eda.*` 实时会话与事件流、`bf.pick.*` + `plugin://pick-event` 异步画布拾取闭环、`bf.clipboard.*`/`bf.ui.toast`/`bf.locale.*`/`bf.host.openExternal`/`bf.host.revealInExplorer` / 全线接通 `check:design_qa`、`before:gerber.export`、`before:bom.export`、`enrich:capture.hoverCard` 四大宿主 Hook / 插件市场新增「挂载开发目录」与 WebUI 一键「热重载 Dev」 / 立创一键建库新增「原理图引脚统一设为 Passive」与「重名引脚自动追加 `_引脚号` 后缀」双持久化选项 / 社区插件 `boomflow.footprint-compare` 升级至 `v0.1.5` / `@boomflow/sdk` 升级 `v1.1.0` 并同步 `bfpm preview`、SDK 文档、Agent Skill 与官网）
- [v0.4.5 完整更新日志](docs/releases/v0.4.5.md)（彻底解除 WebUI 插件 `540px` 高度上限与 `max-w-5xl` 宽度限制 + 单行极简宿主栏 + 折叠日志零占位 + 移除 WebUI 页签无关底栏 + 修复 `iframe` 悬浮误弹黑色提示框 + `bfpm preview` 与窗口缩放上限同步放宽 / 上架 `boomflow.footprint-compare` v0.1.1 与 `eda.gerber-viewer` v1.3.6 两款社区 WebUI 插件 / 插件市场展示真实开发者署名并支持按作者检索 + 右上角新增「插件开发」官网文档直达按钮 + 详情弹窗高度与单行底栏布局优化 / 同步更新插件 SDK 文档与 Agent Skill 并触发官网自动部署）
- [v0.4.4 完整更新日志](docs/releases/v0.4.4.md)（PCB 快速换层快捷键改为默认关闭按需手动开启 + 存量未自定义配置一次性平滑迁移 + 关闭态零焦点监听/零多余 `env` 同步开销 / 插件市场上架 6 款 Zanford 社区插件并暂存下架 13 款待测官方插件 / 官网部署触发工作流缺失 Token 显式告警）
- [v0.4.3 完整更新日志](docs/releases/v0.4.3.md)（版本化 Cadence 运行时隔离 `Cadence/runtime/<id>/` + `current.txt` 原子切换与启动后空闲热迁移 / 基于租约与 `v0.4.x` SHA-256 白名单的安全清理 + NSIS 互斥锁与 `OFF-PAGE.OLB` 暂存解除升级占用阻塞 + 桥接全链路 `runtimeId` 透传 / 修复属性管理&BOM 与全站嵌套 `<ScrollArea>` 纵横向滚动条被表头与单元格遮挡无法拖拽、外层后代选择器污染导致动态溢出失效并升级滑块可见度 / 修复 Allegro 配色方案误改 `fixedPattern` 导致固定板框变虚线与固定丝印变斜纹并补齐完整调色板及 GND 配色备份还原 / 修复 Windows WebView2 `bfplugin://localhost/<nonce>/` 插件 WebUI 协议路径解析）
- [v0.4.2 完整更新日志](docs/releases/v0.4.2.md)（插件市场默认启用并切源至官网纯静态托管 `https://flow.boooom.cn/plugins/index.json` + 首开自动刷新 / 修复本地导入 `.bfpkg` 插件不显示在「插件市场 → 已安装」的问题 / 上线标准 Agent Skill `skills/boomflow-plugin-dev/` 支持 `npx skills add boooomkoko/BoomFlow` 与 GitHub 插件投稿表单 / `bfpm pack` 自动排除 AI 规则文件、`MutationOp` 严格拒绝未知字段、模板自带离线测试夹具）
- [v0.4.1 完整更新日志](docs/releases/v0.4.1.md)（新增实验性「DC IR 压降仿真」Beta 工作台：纯 ASCII Allegro SKILL 真实叠层/异形焊盘/挖空提取 `dc_ir.il` + 零外部依赖纯 Rust 2.5D FVM 电-热耦合求解器、IPC-2152 过孔载流与 KCL/能量/双网格收敛运行时自证 + 纯 Rust Earcut 带孔三角剖分与 GPU 双线性纹理真矢量 3D WebGL / 2D Canvas 云图 + 1:1 真实叠层铜厚、钻孔内径空心过孔柱与正交屏幕平面右键平移 + 双段式智能工程标尺/相对归一双色标、改板前后对比、离线 HTML 报告、3 套零 Cadence 演示/校准板及每次启动实验性免责提醒弹窗）
- [v0.4.0 完整更新日志](docs/releases/v0.4.0.md)（全新 0.4 代际大版本：全新「叠层与阻抗规则」工作台与 Polar Si9000 级 2D BEM 求解器 18 种传输线拓扑 + 自定义叠层模板 / 全新「快速设置 XNet」串联器件自动配对与 ESpice 建模工具 / 完整插件体系与插件市场 Beta：QuickJS-ng 沙箱 + Board/Schematic IR + `Plan → Preview → Apply` + `bfplugin://` 隔离 WebUI + 五大资产槽位与 Hook + Named Pipe v2 + 本地 MCP 网关与 `boomflow-mcp-proxy` + 13 款官方首发插件 + `bfpm` CLI + `@boomflow/sdk` + 自托管插件目录服务端 / 全用户主导宽窄窗与 320Hz 流畅缩放 + 三态外观 + 无阻塞预加载路由与常驻 Tab DOM + 首页按流程重排）
- [v0.3.28 完整更新日志](docs/releases/v0.3.28.md)（顶栏全宽贴边分组与宽屏面包屑对齐 / 6 主题同心圆角一体化分段状态栏、语义化状态光点与全状态桥接 Popover 浮卡一键直达修复 / 新增 `ToolActionLayout` 与 `FadeScrollArea`，8 个长表单工具页主操作固定底部零滚动直达并统一升级为轻毛玻璃悬浮 + 滚动感知柔化渐隐 + 动态浮影，同步覆盖首页悬停信息栏、全部常规滚动页与工作台内部列表 / 导出符号转入维护状态）
- [v0.3.27 完整更新日志](docs/releases/v0.3.27.md)（根治 SPB 17.2 HF048–25.1 OrCAD / OrCAD X 档位 License 下无头建库弹出 `Create a New Design` 模态窗并卡死在 75% 的问题：在 `runner.scr`、`_bfLcscInitEnv()`、`create_library.il`、`WarmAllegroWorker`、`footprint_hub` 与 `ibom` 全面注入 `orcad_no_new_design_form` 防护 / 每次 `new` 与 `exit` 前补充 `errset(axlKillDesign() nil)` 杜绝脏设计保存确认弹窗挂起 / 立创批处理统一收口至动态超时 `run_allegro_script_batch` 并接入 `KillOnCloseJob` 彻底杜绝后台僵尸 `allegro.exe` 残留）
- [v0.3.26 完整更新日志](docs/releases/v0.3.26.md)（Allegro SKILL 双向纯 ASCII / `CP_ACP` 编码收口与桥接 `REQUEST:` 冒号拆分修复，同步覆盖自定义 SKILL 托管与跨板走线复制 / Gerber 一键导出全 7 项批处理步骤中文·空格路径纯 ASCII 自动暂存与无损回写、`pcbenv/env` `CP_ACP` 读写加引号、SPB 16.6 `?noLogview` 回退、跨盘符移动与正则转义及 11 步真实异常透传 / 立创 Allegro 批量建库中文目录暂存编译与 `create_pad.il` 跨盘符移动兜底）
- [v0.3.25 完整更新日志](docs/releases/v0.3.25.md)（Cadence 安装/诊断/卸载全链路安全加固：严格目标与桥接文件校验、多版本诊断隔离、词法级 SKILL `allegro.ilinit` 解析与 `.boomflow.bak` 原子备份、Tcl 特殊字符转义、按副本归属卸载与残留重试 / NSIS 全量 37 文件预检·升级前备份·安装后字节大小校验与自动回滚、按安装目录精确限定桥接进程、无害唯一临时写探针与中止还原只读属性 / OTA 取消或非损坏失败保留离线缓存并恢复后台 worker、杀软拦截一键刷新重试、全量透传 `/D=` 与 `/ARGS` 引号转义、SemVer 预发布排序与旧临时目录清理 / `settings.json` 缺省兼容与损坏保护、便携版严格 marker 与独立回退目录隔离、CI 纳入 Rust 单测）
- [v0.3.24 完整更新日志](docs/releases/v0.3.24.md)（封装库工作台焊盘编辑器新增原生圆角矩形焊盘 `ROUNDED_RECTANGLE` 全链路读写/四角控制/联动推导与 SPB 17.2+ 兼容校验 / 根治 OTA 升级与 NSIS 安装器在 `Program Files`·受限目录与管理员运行 Cadence 场景下误报 `OFF-PAGE.OLB` 占用问题：Win32 精确错误码分级、自动清除只读位、高权限进程快照兜底、`hooks.nsh` 与 Rust 双侧按需 UAC 提权及更新前后台 worker 优雅停机）
- [v0.3.23 完整更新日志](docs/releases/v0.3.23.md)（OrCAD Capture 全工具层次化原理图 Occurrence 支持 + 原生事件流实时联动 + NC 同步自定义属性 / Allegro 安装钩子重构为安装级 `share/pcb/etc` 优先 + 运行进程路径反推 + 消除 OTA 误改写与触发器重复注册警告 / 桥接纯 ASCII·GBK 编码加固 + 库路径防崩 + Gerber 预检流式文件传输与批量缓存提速 / 设置页新增一键导出只读诊断包与正式版滚动文件日志 / OTA 后台定时查新 + Minisign 验签 + 下次启动静默自动更新）
- [v0.3.22 完整更新日志](docs/releases/v0.3.22.md)（Gerber 一键导出全面自定义引擎 + 纯矢量 PDF 底层水平镜像 `pdf_mirror` + 双栏选层器/行内设置/自定义预设/SMT 随预设联动/强制宽屏缓动 + 预检卡直达 Design QA 与自动摆位号 / PCB 位号丝印自动摆放升级「一键直达」与 15 档装配外框智能缩字居中 + 字块槽位保护 / 立创封装导出与「放入 Capture」全链路阶段进度条 / iBOM 模块化重构与切页免重导状态缓存 / 顶部返回按钮支持返回历史上一页）
- [v0.3.21 完整更新日志](docs/releases/v0.3.21.md)（修复 OrCAD Capture 编辑器件关闭 DBO 句柄双释放 Double-Free 闪退与悬垂指针 UAF / Capture 悬浮属性窗新增类 AD 固定窗口模式单击切换与自由拖拽定位持久化 / 新增 Allegro 多编码 UTF-8·CP_ACP·GB18030 文本与 JSON 解析引擎含 DBCS `0x5C` 尾字节还原 / OTA 新增杀毒软件拦截 `os error 225/226` 识别与处理引导弹窗 / 封装库·库路径·立创建库全链路新增 Cadence 路径安全校验与风险横幅预警）
- [v0.3.20 完整更新日志](docs/releases/v0.3.20.md)（根治关闭后 `boomflow.exe` 后台进程残留与无法再次打开问题：提前释放单实例锁 + 全链路 1.6s 有界非阻塞退出 + `capture-hover-card` 隐藏窗口联动退出 + 2.5s 硬退出看门狗 / 新增系统托盘常驻与多语言右键菜单 / 点击关闭按钮弹出纯 shadcn/ui 确认窗支持隐藏到托盘或直接退出并勾选记住选择，可在设置页随时修改）
- [v0.3.19 完整更新日志](docs/releases/v0.3.19.md)（全新 OrCAD Capture「悬浮属性提示」交互悬浮窗即看即改属性 + 原生多行 Tooltip 双模式 / 桌面窗口 Win11 原生 DWM 阴影·自适应圆角·描边色同步 / 完整迁移 shadcn/ui 官方 `/create` 主题定制器：新增 `Rhea` 共 7 套风格 + 7 基础底色 + 17 主题色 + 圆角·菜单材质/反色·标题字体 + 8 款离线可变字体净瘦身 `~265 KB` / Allegro 快速换层叠加层智能跟面与 `env` 冲突预警 / 微信群云端动态二维码与自托管 OTA 管理台支持）
- [v0.3.18 完整更新日志](docs/releases/v0.3.18.md)（三大新工具重磅上线：PCB「位号丝印自动摆放」Rust 空间哈希避让 + 阻容统一字号 + 超密 BGA 无空位省去丝印与一键撤销 / 「跨板走线复制」双 Allegro 实时联动与 DDR 异构叠层复用 / 原生 OrCAD `.DSN`「原理图差异对比」纯 Rust 离线解析与四模式比对 + 赋能立创 `.olb` 写后校验 / 快速换层三模式快捷键引擎与实时兼容 Allegro `env` / Bridge 防阻塞、配置原子落盘、Win32 进程探测、多编码 `ilinit` 兼容与全站 15+ 工具页交互统一）
- [v0.3.17 完整更新日志](docs/releases/v0.3.17.md)（全新「快速换层」工具：接管 Visibility + 全局常驻主/小键盘镜像快捷键 + `Ctrl+1..9` 18+ 层扩展 + 配色/光绘联动 / 根治 `allegro.ilinit` 自动安装误写 `share\pcb\text` 缺陷 + GBK/去 BOM 兼容 + 首次安装结果与运行中重启提醒弹窗 / 立创「放入 Capture」彻底解耦仅秒编 `.olb` 不碰 PCB 与 3D / Design QA 规则树全选全不选与明细折叠 / Capture 原理图自然页序排序与重标注记忆 / 设置页用户交流群与赞赏入口 + 首页图标与对比度微调）
- [v0.3.16 完整更新日志](docs/releases/v0.3.16.md)（Design QA 体检台 40 项 DFM/DFA/SI 规则与三档量产规范 + Shadow Mode 聚光灯压暗聚焦 / Gerber 预检联动与 5 分钟时间戳校验 / 首页 4+1 工作流分组与原生 `<Card>` 网格·`<Item>` 紧凑模式重构 + 跨 Tab 缩写检索 / 全站 6 主题纯官方 shadcn 规范治理与 AST 门禁 + 设置页切角修复 / SPB 25.1 切板 DBID 失效与 `funckey` 只读误判修复）
- [v0.3.15 完整更新日志](docs/releases/v0.3.15.md)（安装包中文路径自动规避与标红拦截 / 中文用户名临时目录全链路自动回退 `%PUBLIC%\boomflow_temp` / Capture NC 标记窗口作用域快捷键绑定 / 修复 Allegro SPB 16.6 非 ASCII SKILL 字符报错 `\346` / 自动过孔转维护中且首页维护工具自动置底）
- [v0.3.14 完整更新日志](docs/releases/v0.3.14.md)（自定义 SKILL 托管 v3「虚拟 Allegro」：原生支持加密 `.il/.ile/.cxt` 与 DPAPI 记住密码、零配置命令发现、`axlUIWPrint`/布尔规范化、`fprintf` 静态展开与关闭自动清理 Allegro 残留 / Gerber 整改：修复 SPB 16.6 缺 `.rou` 槽孔、严格遵守工艺图勾选、移除自动保存 `.brd`、诊断悬浮弹窗 + 折叠面板与宽屏下拉修复）
- [v0.3.13 完整更新日志](docs/releases/v0.3.13.md)（Windows 免安装便携版与安装版同步构建发布 / 独立 `data/` 便携数据与 WebView2 隔离 / 便携版双源查新 + GitHub 手动升级 / Capture 已打开 `.olb` 安全热同步 / ESP32-S3 真实引脚号优先与 OrCAD 300 mil 原生引脚长度规范）
- [v0.3.12 完整更新日志](docs/releases/v0.3.12.md)（立创多 Part 连续放置 & SPB 16.6 防崩直写 & 已打开 `.olb` 防闪退 / RK3588 多 Part 预览优化 / Allegro 16.6 制板兼容 & 嘉立创 CPL 规范 / NSIS 安装卸载钩子 & 图标按需瘦身 / OTA 遥测看板重构）
- [v0.3.11 完整更新日志](docs/releases/v0.3.11.md)（SPB 16.6 空格安装路径桥接解析修复 / 菜单重复加载与第三方 SKILL 兼容 / `tools\pcb\bin\allegro.exe` 探测补齐）
- [v0.3.10 完整更新日志](docs/releases/v0.3.10.md)（Gerber V2 与大厂级制板工艺图套件 / 封装库工作台 / 交互位号图 iBOM / PCB 全层对比 / P0·P1 架构演进 / `ads_sdart` 根治）
- [v0.3.9 完整更新日志](docs/releases/v0.3.9.md)（国内主选 + GitHub 自动回退双源 OTA / 本地 SHA-256 缓存复用 / 自托管 OTA 控制台重构）
- [v0.3.8 完整更新日志](docs/releases/v0.3.8.md)（立创按器件独立输出 `.olb` / 库名留空直出根目录 / 全局 22 处 shadcn `ScrollArea` 统一）
- [v0.3.7 完整更新日志](docs/releases/v0.3.7.md)（SPB 16.6 `pcbenv` 隔离与 `step pkg map` 自动 3D 绑定 / 停产下架料号器件库搜索召回）
- [v0.3.6 完整更新日志](docs/releases/v0.3.6.md)（Capture 位号跨页连续编号双模式 / 中英字体协调混排 / NC 标记交互重构）
- [v0.3.5 完整更新日志](docs/releases/v0.3.5.md)（立创原理图符号 100 mil 网格严格对齐 / 小半径电感圆弧修复 / Sonner 多主题同步）
- [v0.3.4 完整更新日志](docs/releases/v0.3.4.md)（Capture 类 Excel 属性管理 & 集成真 `.xlsx` BOM / 模块化 Tcl 热载 / 跨页连接体检 / Allegro ENV 快捷键管理）
- [v0.3.3 完整更新日志](docs/releases/v0.3.3.md)（Cadence SPB 16.6 双端兼容 / 通用原理图符号转换强化 / 全面移除脚本加密层）
- [v0.3.2 完整更新日志](docs/releases/v0.3.2.md)（OTA 更新日志与 GitHub 跳转 / 异形焊盘 PASTEMASK 与 3D STEP 通用居中修复）
- [v0.3.1 完整更新日志](docs/releases/v0.3.1.md)（焊盘四角挖空 / 多会话错误本地化 / README 实机 UI 宣传图升级）
- [v0.3.0 完整更新日志](docs/releases/v0.3.0.md)（差分过孔挖空 / PCB 配色工具 / 库路径管理 / 自定义 SKILL 托管 Beta / Bento 首页重构）
- [v0.2.2 完整更新日志](docs/releases/v0.2.2.md)（企业加密兼容 / SPB 多版本隔离 / 6 套 shadcn 主题圆角规范）
- [v0.2.1 完整更新日志](docs/releases/v0.2.1.md)（真矢量丝印引擎升级）
- [v0.2.0 完整更新日志](docs/releases/v0.2.0.md)（立创商城一键建库 + 纯 Rust STEP 清洗器）
- [项目 TODO 与功能路线图](TODO.md)
- [插件体系与插件市场架构设计（v6）](docs/plans/2026-12-27-plugin-marketplace-architecture-design.md)
- [BoomFlow Plugin SDK 与 AI 开发指南](docs/plugin-sdk/llms.txt)
- [封装库工作台架构设计](docs/footprint-hub-architecture.md)
- [P0/P1 全栈架构演进方案](docs/plans/2026-12-13-p0-p1-architecture-design.md)
- [功能扩展路线图](docs/feature-roadmap.md)
- [Bridge 双向通信架构说明](docs/bridge_architecture.md)
- [PDF 方框图矢量重绘到 OrCAD Capture 实战流程](docs/orcad-capture-pdf-vector-redraw.md)
- [Desktop OTA 与私有部署指南](Frontend/docs/resource-ota.md)
- [CI / Release 自动化发版配置](Frontend/docs/ota-ci.md)

</details>

---

## AI / MCP 生态联动

如果想让 **Claude Desktop、Claude Code、Cursor、Antigravity、Codex、Windsurf** 直接读写和控制正在运行的 OrCAD Capture 与 Allegro PCB，推荐搭配我们的开源通用 MCP Server：

- **[boomflow-cadence-mcp](https://github.com/boooomkoko/boomflow-cadence-mcp)** —— 同样零依赖、单 Go 二进制，让 AI 直接查原理图电源域冲突、按 Datasheet 批量改数百个 BTB/SoC 引脚、自动矢量重绘系统框图。
- **BoomFlow Desktop + boomflow-cadence-mcp**：一个负责日常高频可视化点击操作，一个负责复杂多步 AI 自动化，两套工具互不冲突。

---

## 参与贡献 & 开源协议

欢迎通过 [Issues](https://github.com/boooomkoko/BoomFlow/issues) 反馈问题、提交高频 EDA 效率工具想法，或直接发起 Pull Request。

- 本项目基于 [MIT License](LICENSE) 开源。
- 立创商城一键建库功能的公开元器件与 3D 数据来源归属 [嘉立创EDA / EasyEDA](https://lceda.cn/)。
- 矢量丝印核心引擎（`Frontend/src-tauri/crates/silk-core` 与 `L2A/2` 原生圆弧几何协议）改编自 MIT 开源项目 SilkImport。

<div align="center">
  <br />
  <sub>Built for Hardware &amp; PCB Engineers — 如果 BoomFlow 帮你少画了一个封装或少改了一版 Gerber，欢迎点一颗 ⭐</sub>
</div>
