# Roadmap & TODO — BoomFlow

> 最后更新：2026-12-31（当前版本：`v0.4.12`）
>
> 更多早期扩展功能构想见 [docs/feature-roadmap.md](docs/feature-roadmap.md)，插件体系设计见 [docs/plans/2026-12-27-plugin-marketplace-architecture-design.md](docs/plans/2026-12-27-plugin-marketplace-architecture-design.md)。

---

## ✅ 已落地 · v0.4.2 – v0.4.12 增量交付（Shipped in v0.4.2 – v0.4.12）

- [x] **Capture 单击固定模式自动关闭与单次拖动位置、插件快捷键 API 及 Allegro IPC 诊断增强（`v0.4.12`）**：OrCAD Capture 悬浮属性窗「单击固定模式」新增 `capture.select.cleared` 原生事件、`hoverSchClickSeq` 画布点击计数与 Win32 窗口/焦点归属判定，未锁定状态下单击空白处、非器件、Capture 工具栏/标题栏或窗口外/切窗即自动关闭（保留图钉锁定、编辑与中文输入法候选框体验）；移除 `capture_hover_panel_pos.json` 磁盘坐标持久化，拖动位置仅作用于当前一次弹窗，下次单击其他器件或重开按与非固定模式一致的默认光标旁位置弹出；新增插件窗口作用域快捷键引擎（`bf.hotkey` / `sdk.hotkey.v1`、`@boomflow/sdk` v1.2.0）并解耦 `HotkeyEmitter` 修复 Windows `cargo test --lib` 0xc0000139；Allegro `boomflow_bridge.il` 与桌面端诊断包新增 `READY` 前 stdout / 延迟 `cdsServIpc` stderr 捕获、`ipcDiagnostics` 与 `discoverySnapshot`；社区插件目录升级至 `serial: 14`（上架 `fyqflow.capture-nc-variant-bom` v1.0.0、升级 `eda.gerber-viewer` 至 v1.3.8）。
- [x] **三边贴边自动隐藏引擎与五分类设置中心重构（`v0.4.11`）**：新增 Rust 原生贴边自动隐藏模块（`Frontend/src-tauri/src/edge_hide.rs`），默认开启左/右/上三边吸附与鼠标碰边滑出，内置多屏外边缘检测（`EnumDisplayMonitors` 避开双屏中缝）、`DwmFlush` 硬件 VSync 纯位移动画与中途打断反向滑出、EDA 拖拽防误弹、原生模态与前端 Overlay 防打断挂起、宽工作台暂停联动与用户 `Pin` 置顶状态无损还原，系统托盘同步补充「贴边自动隐藏」开关与「取消贴边」复位入口，并在 `settings.json` 持久化吸附边缘、呼出方式、收回延迟与仅紧凑栏生效等可选项；全面重构设置页为「通用 / 外观 / 连接 / 插件 / 关于」五分类纯 shadcn/ui 响应式布局（窄栏顶部接入首页同款平滑滑动胶囊与方向感滑入动效，宽屏自动切换为左侧粘性导航栏 + 右侧定宽卡片），全标签常驻「请作者喝杯咖啡」卡片与社区/诊断快捷入口，同步修复缩放比例下拉触发器文字裁切与暗色模式 Logo 反色问题。
- [x] **交互位号图（iBOM）与 PCB 全层对比改原点重新同步错位修复（`v0.4.10`）**：在 `Cadence/allegro/tools/ibom_export.il` 的 `boomflow_ibom_export`、`boomflow_ibom_board_info`、`boomflow_ibom_locate_refdes` 与 `boomflow_ibom_highlight_net` 入口读取设计几何前调用 `errset(axlDBRefreshId(nil) nil)` 刷新 Allegro SKILL `dbid` 属性缓存，根治通过 `axlDBChangeDesignOrigin` 等方式修改 PCB 设计原点后点击「重新同步最新板图」导致板框、走线、丝印线及圆形焊盘停留在旧原点，而 `pad->figure` 矩形/异形焊盘、`axlText2Lines` 矢量文字与 `edges_bbox` 偏移至新原点的跨层撕裂错位及双向定位偏移；同步在 `boomflow_ibom_figureToSvgPath` 中补齐起终点重合整圆弧（`isCirc`）判定以对齐上游 `juulsA/exportJson`，前端 iBOM 画布渲染继续保持与上游 Spec v1 一致。
- [x] **立创高级搜索与快捷预览、一级目录与预生成重命名、3D 倾斜 Logo 清洗、属性管理多关键词检索及社区插件目录升级（`v0.4.9`）**：立创一键建库新增三栏双端自适应「高级搜索与批量选型」弹窗（型号/封装/品牌组合搜索、50 条/页分页加载、6 路并行批量 C 编号检索、类目/封装/品牌/价格/3D/基础库/SMT 本地分面筛选、BOM 文本批量提取导入、内置实时同步「待转换清单」一键生成、窄屏折叠抽屉与顶部「建议宽屏使用」通知、宽屏左右分栏工作台）及「二级快捷预览弹窗」（实物图/3D/原理图/封装四宫格 + 放大 + PDF + 直接「放入 Capture」+ 复用生成页单器件「导出封装」）；封装导出新增一级平铺目录（`flat`）、生成前自定义符号/封装名及 UTF-8 BOM `footprint_map.csv` 映射报告；3D STEP 清洗引擎升级任意朝向平面厚度 + 2D OBB + 圆弧半径保护 + 极薄容差聚类，根治 `C2836609` 侧面倾斜云朵与 `C55381750` 超薄 Logo 残留；Capture「属性管理&BOM」及 BOM 导出弹窗全面支持 `AND`/`OR`/`NOT`/列前缀多关键词检索与「显示列/全部」作用域切换；修复跨页检查无工程无限重试弹窗（#17）与 `plugin-core` 静态 `namespace eval` 误报；社区插件目录推进至 `serial: 12`（收录 `zanford.schematic-quick-tools` v3.0.0 替换旧条目 #16、新上架 `boomflow.refdes-renumber` v0.4.0 #19、升级 `boomflow.footprint-compare` 至 v0.1.7 #18/#20）。
- [x] **插件市场切页自动刷新、插件源启停开关与单行工具栏重构，SDK 存储解包修复及原理图快捷工具 v2.0.0 升级（`v0.4.8`）**：进入「插件市场」Tab 首帧渲染后自动触发一次无闪烁后台刷新并联动顶部刷新按钮旋转反馈与并发竞态防护；前后端贯通内置官方源、本地内置源及自定义插件源的独立启用/停用 `<Switch>` 开关与 `catalog-sources.json`（`disabledBuiltinSources`）跨重启持久化（新增 `plugin_marketplace_set_source_enabled` 命令、全量刷新静默跳过停用源、已启用源计数汇总与全部停用引导）；基于 `useResponsiveWide(660)` 与原生 shadcn `sm` 层级重构工具栏为全 7 主题单行布局——窄屏 `< 660px` 采用 `<ButtonGroup>` 紧凑并排插件源、外置「插件开发文档」图标与 `⋯` 本地插件菜单，宽屏 `≥ 660px` 单行展示 `+ 本地导入 | ▾`、插件源与插件开发按钮；修复 `@boomflow/sdk` `bf.storage.get()` 桌面端 `{ key, found, value }` 信封解包（完整保留假值与嵌套对象）并对齐 `createMockHost` 与单测；社区插件「原理图快捷工具 (`zanford.capture-quick-drc`)」升级至 `v2.0.0` 四工作区 WebUI 完整版（原理图 DRC、位号重标、页面重标、Allegro 反标，`plugins-catalog/index.json` `serial` 推进至 `10`）。
- [x] **多版本 Cadence 并存双锚点桥接自愈、全系列目录探测增强与运行中会话加载引导（`v0.4.7`）**：重构 `run_install` 在保留 P1-1 目标合法性校验与激活主版本锁定的前提下，对本机全部并存 Cadence 版本批量部署启动钩子，并将 Allegro 钩子升级为各安装目录 `<root>/share/pcb/etc/allegro.ilinit` + 用户生效 `pcbenv/allegro.ilinit` 双锚点同步写入，全面覆盖 `%HOME%`、`%APPDATA%\SPB_Data`、`%USERPROFILE%\SPB_Data`、`Documents`、同级/父级 `SPB_Data` 与 `ALLEGRO_SITE` 下的 `pcbenv` 并自动修复 0 字节空 `allegro.ilinit` 遮蔽与失效旧钩子（卸载清理、只读诊断包与立创无头建库同步对齐）；新增桌面端启动后台 `needsHookSync` 静默补齐与 `switch_cadence_version` 切版即时同步；扩展 `system.rs` 与前端版本探测支持 `OrCAD_X_*`、`Allegro_*`、纯版本号子目录、`Program Files (x86)`、`Cadence Switch Release` 动态注册表深度扫描及注册表实时 `CDSROOT`/`Path` 回退；在版本化运行时 Stub 与纯 ASCII `boomflow_bridge.il` 双层植入幂等静默守卫（双锚点命中零控制台输出、零函数重定义警告、零重复桥接进程，同时保留离线手动重载与空闲 OTA 热迁移）；设置页在 Allegro 运行中且磁盘钩子已就绪但会话离线时展示原生 `<Alert>` 说明与一键复制 `skill load(...)` 免重启加载命令。
- [x] **WebUI 全链路插件能力开放、四大宿主 Hook 实装、开发热重载与立创引脚规范化（`v0.4.6`）**：一次性落地第一批与第二批插件平台能力——WebUI 开放 `bf.command.invoke`（直调 Capture 原生 Tcl / Allegro 原生 SKILL 与只读托管命令）、`bf.command.cancel`、`bf.command.getPlan`/`requestApply`（宿主 `PlanPreviewDialog` 确认闭环）、`bf.view.highlight`（免确认高亮聚焦，同步修复声明式结果定位）、`bf.dialog.openFile/saveFile`、`bf.fs.*`（`$designDir`/`$pluginData`/`$tempDir` 作用域代理防穿越/重解析点/配额）、`bf.eda.*`、`bf.pick.*` + `plugin://pick-event` 异步画布拾取（含声明式表单回填）、`bf.clipboard.*`/`bf.ui.toast`/`bf.locale.*`/`bf.host.openExternal/revealInExplorer`；加固 `bf_sdk.tcl` 多命令合并注册、命名空间自动规范化与提交后 IR 缓存失效；全线实装 `check:design_qa`、`before:gerber.export`、`before:bom.export`、`enrich:capture.hoverCard` 四大宿主 Hook；插件市场新增「挂载开发目录」与 WebUI 顶栏一键「热重载 Dev」（无权限/风险升级免重授）；立创一键建库新增「原理图引脚统一设为 Passive」与「重名引脚自动追加 `_引脚号`」双持久化开关；社区插件 `boomflow.footprint-compare` 更新至 `v0.1.5`；`@boomflow/sdk` 升级 `v1.1.0` 并同步 `bfpm preview`、SDK 契约、Agent Skill 与官网。
- [x] **WebUI 插件全视口布局放开、2 款社区 WebUI 插件上架与插件市场体验打磨（`v0.4.5`）**：彻底移除 `WebUiPluginFrame` 与 `bfpm preview` 的 `540px` 高度限制及 `max-w-5xl` 宽度限制，全面落地 `surface.layout` 默认全高全宽弹性布局、单行合并宿主工具栏、折叠日志零占位与移除 WebUI 页签无关底栏；修复 `GlobalTooltipBridge` 悬停 `iframe` 误弹提示框并放宽窗口逻辑缩放上限；上架 `boomflow.footprint-compare` v0.1.1 与 `eda.gerber-viewer` v1.3.6 两款社区 WebUI 插件，补齐插件市场真实开发者署名（支持按作者检索与源码仓库直达）、右上角「插件开发」官网文档入口及插件详情弹窗高度与单行底栏布局优化，同步更新插件 SDK 文档与 Agent Skill。
- [x] **PCB 快速换层快捷键默认关闭与 6 款 Zanford 社区插件上架（`v0.4.4`）**：将快速换层快捷键默认状态改为关闭（用户按需手动开启），补充存量未自定义偏好的平滑迁移与关闭态零监听/零多余 `env` 同步优化；插件市场上架 6 款 Zanford 社区插件并暂存下架 13 款待测官方插件。
- [x] **版本化 Cadence 运行时隔离与零阻塞 OTA 热迁移（`v0.4.3`）**：落地 `Cadence/runtime/<id>/Cadence/` 版本隔离目录、外层稳定 Stub 入口与 `current.txt` 原子切换，配合 NSIS `.boomflow-runtime.lock`、`OFF-PAGE.OLB` 暂存副本、`cadence_runtime.rs` 空闲热迁移与基于活跃租约/SHA-256 白名单的自动回收，以及 Allegro/Capture 桥接与 Go 原生服务全链路 `runtimeId` 追踪，彻底消除运行 Cadence 期间升级被占用的阻塞。
- [x] **属性管理&BOM 与全站嵌套 `<ScrollArea>` 滚动条修复（`v0.4.3`）**：修复 `ScrollArea` 层叠上下文导致纵/横向滚动条被粘性表头与表格单元格遮挡不可拖拽的问题，收窄 `AppContent`/`ToolActionLayout` 等外层后代选择器避免污染内层 `display: table` 尺寸监听，表格滚动条切换为 `type="auto"` 并提升浅/深色 6 主题滑块对比度。
- [x] **Allegro 配色方案安全化与 Windows `bfplugin://` 协议路径修复（`v0.4.3`）**：移除 `color_preset.il` 对 `fixedPattern` 的改写并补齐完整调色板/背钻孔色/GND 自定义配色备份还原；修复 Windows WebView2 `bfplugin://localhost/<nonce>/<asset>` 路径解析并补齐跨平台单元测试。
- [x] **插件市场默认启用与开发者生态完善（`v0.4.2`）**：默认启用插件市场并切源至官网纯静态托管 `https://flow.boooom.cn/plugins/index.json`，修复本地 `.bfpkg` 插件列表显示，上线 `skills/boomflow-plugin-dev/` Agent Skill 与 `bfpm`/`plugin-core` 打包与 Schema 校验优化。

---

## ✅ 已落地 · v0.4.1 增量交付（Shipped in v0.4.1）

- [x] **实验性「DC IR 压降仿真」3D 工作台（Beta）**：新增纯 ASCII Allegro 实板几何与叠层提取器（`Cadence/allegro/tools/dc_ir.il`，支持精确圆/椭圆/圆角矩/八边/异形 `SHAPE` 焊盘与反焊盘挖空）、零外部依赖纯 Rust 2.5D FVM 电-热耦合求解器（KCL/能量守恒、双网格收敛自检、IPC-2152 过孔模型与最坏工艺角评估）、纯 Rust Earcut 带孔多边形三角剖分、真矢量 3D WebGL / 2D Canvas 视口（1:1 真实叠层铜厚、钻孔内径空心镀铜过孔柱、正交屏幕平面右键平移）、双段式智能工程标尺 / 相对归一双色标、改板前后对比、离线 HTML 报告、3 套内置演示/解析校准板及每次打开工具自动弹出的实验性免责提示弹窗。

---

## ✅ 已落地 · v0.4.0 里程碑交付（Shipped in v0.4.0）

- [x] **叠层与阻抗规则工作台（Stackup & Impedance Manager）**：内置 Polar Si9000 级 2D BEM 静电场求解器（18 种单端/差分/共面/宽边耦合传输线拓扑）、多源叠层导入、自定义叠层模板持久化、Allegro Cross-Section & Constraint Manager 一键同步与安全撤销。
- [x] **快速设置 XNet（Quick XNet）**：串联无源器件（2–16 引脚）自动对边几何配对、多格式阻容感值与欧标简写解析、`ESpiceDevice` 自动建模、交互点选/框选与暂存队列逐行定制命名、全板 XNet 聚焦/重命名/移除。
- [x] **BoomFlow 插件体系与插件市场（Beta）**：落地 `plugin-core` / `plugin-sandbox`（QuickJS-ng）/ `bfpm` CLI / `@boomflow/sdk`、桌面端 `extension_runtime`（五大资产槽位、四类生命周期 Hook、版本化 Board/Schematic IR、`Plan → Preview → Apply` 冻结写入、`bfplugin://` 隔离 WebUI iframe、双源签名目录与安全模式）、Named Pipe v2 双通道桥接、本地 MCP 网关 + `boomflow-mcp-proxy`、自托管插件目录服务端、零密钥 PR 校验 CI 以及 **13 款官方首发插件**。
- [x] **全用户主导宽窄窗、320Hz 流畅缩放、三态外观与无阻塞路由**：取消路由自动缩放，落地 320Hz 三阶段合成缩放管线、跟随系统三态外观动画、悬停预加载无阻塞路由与重型工作台常驻 Tab DOM。

---

## ✅ 已落地 · 持续打磨（Shipped in v0.3.3）

### Cadence SPB 16.6 兼容适配

> **当前进展**：**Allegro PCB Editor 16.6** 与 **OrCAD Capture 16.6**（32 位 + Tcl 8.4）均已实机测试可用并在 `v0.3.3` 正式支持；包含 Tcl 8.4 零开销兼容层、32/64 位 PE 工具链自动配对、16.6 `olb.xsd` 动态适配与立创 `.olb` 直接编译放置。

#### 已完成项

- [x] **安装器与多版本并存**
  - `Frontend/src-tauri/src/system.rs` & `Frontend/src/features/boomflow/store.ts`：已支持 `SPB_16.6` / `OrCAD_16.6` / `OrCAD_16.6_Lite` 自动发现、版本切换，并将 `tools/tcltk/8.4/bin` 纳入单版本隔离 `PATH`。
  - `Frontend/src-tauri/src/lcsc/generator.rs` & `install.rs`：多版本严格隔离并保留当前选中 Capture 版本的 `capAutoLoad` 部署优先级。
- [x] **Allegro PCB Editor 16.6**（已实测可用）
- [x] **OrCAD Capture 16.6 核心桥接与立创建库**（已实测可用）
  - `Cadence/capture/capture_bridge.tcl`：按需启用 Tcl 8.4 兼容层（零开销不影响 Tcl 8.6）、`partPropsCache` 数组化、移除全部 `{*}`/`in`/`ni`/`clock milliseconds`/非 ASCII 字符，加固 `placeFromLibrary` 与 `capsym.olb` 探测。
  - `Frontend/src-tauri/src/lcsc/olb_builder.rs` & `olb_xml.rs`：PE 位数自动配对 32 位 `tclsh84.exe` + `orDb_Dll_Tcl.dll`，`XMATIC_XML2OLB` 多参数回退 + `DboState`/`SPSMI-` 错误检测，新增 `OlbXsdCaps` 按本机 `olb.xsd` 动态开关 `charset` 等字段，实机直编 `.olb` 与原理图放置通过。
- [ ] **16.6 细节打磨（后续跟进）**
  - 在 OrCAD 16.6 下进一步回归跨页连接（`OFF-PAGE.OLB` 16.6 原生兼容与 `PlaceOffPage` 路径/选区细节）、BOM / 位号重标注 / DNP-NC 与中文 GBK 属性编码。

---

## 🚀 近期计划（Planned）

- [ ] **Design QA 体检台 Phase 3 与引擎瘦身**（Phase 1 + Phase 2 共 40 项规则已于 `v0.3.16` 落地）
  - **高速与回流进阶校验**：差分对长度匹配/组内间距/跨分割精细校验、参考层换层回流地孔（Return Path Via）邻近度检查、高速线残桩（Stub）与背钻（Backdrill）提示
  - **拼板与工艺边 / 装配阴影进阶**：V-Cut 与邮票孔距器件/铜皮安全边距、光学定位 Mark 点（Fiducial）阻焊/净空规范、高器件回流焊/波峰焊阴影效应进阶检查
  - **一键自动修复扩展（Auto-Fix）**：在悬空线/悬空过孔清理基础上，扩展短折线批量清理、丝印压焊盘/过孔自动避让微调与修复前后快照回滚
  - **团队工艺模板与豁免协同**：支持按工厂/项目导入导出自定义 QA 工艺阈值模板（JSON）与带备注的团队白名单规则
  - **引擎计算下沉（SKILL → Rust）**：逐步将 `Cadence/allegro/tools/design_qa.il` 中与 Allegro API 低耦合的纯几何运算（多边形布尔/最小间距、角度与热焊盘统计、DFA 邻接检索）下沉至 Rust 端多核并行计算，SKILL 侧收口为轻量化几何采集与高亮定位回显
- [ ] **自定义 SKILL 托管平台进阶（Custom SKILL Host）**
  - **独立悬浮小窗口（Pop-out Floating Window）**：支持将任意已托管的 `.il` 虚拟表单弹出为独立的 Tauri 置顶小窗（Always-on-Top），贴边悬浮在 Allegro 画布旁操作不遮挡 PCB 视口
  - **加密 SKILL 支持（`.ile` / `.eil`）**：实测目标 Allegro 版本对 `axlForm*` 写保护解除能力，探索无源码运行时全局 Hook 接管加密脚本
  - **高级控件与交互补齐**：支持 `GRID`（表格）、`TREEVIEW`（树形控件）、`THUMBNAIL`，以及画布点选（`axlSelect` / `axlEnterPoint`）的异步解耦与提示协同
  - **参数记忆与多套预设（Presets）**：自动记住每个自定义 `.il` 上次填写的表单字段值，支持保存/切换多套参数模板与非侵入式字段中英文翻译
  - **多文件 SKILL 工具包导入**：支持 ZIP / 文件夹打包导入（自动关联外部 `.form`、子 `.il`、图标资源）
  - [x] **桥接事件流与双通道升级**（已于 `v0.4.0` 落地）：[boomflow_bridge.il](Cadence/allegro/boomflow_bridge.il) 已升级 `BUILTIN` / `PLUGIN_CALL` 队列隔离与 `DocumentEpoch` / `DesignRevision` 追踪，[cadence_bridge_server](Native/cadence_bridge_server/main.go) 已升级 Named Pipe v2、Drop-box 句柄与 `EVENT:` 主动事件推送通道
- [ ] **Allegro 效率工具扩展**
  - [x] 泪滴（Teardrops）一键添加/移除管理（已于 `v0.4.0` 作为官方插件 `boomflow.teardrop-assistant` 交付）
  - [x] 差分对按命名规则自动识别与创建（已于 `v0.4.0` 作为官方插件 `boomflow.diffpair-auto-detect` 交付）
  - [x] DRC 违规报告可视化解析与定位（已集成至 `Design QA 体检台`）
  - [x] 叠层（Cross-Section）与阻抗规则（已于 `v0.4.0` 内置「叠层与阻抗规则」工作台）& 网络走线长度报告（已于 `v0.4.0` 作为官方插件 `boomflow.trace-length-report` 交付）
  - [x] 快速设置 XNet（已于 `v0.4.0` 内置「快速设置 XNet」工具）
- [ ] **OrCAD Capture 原理图工具扩展**
  - [x] 原理图元件属性批量编辑（Value / PCB Footprint / MPN 等，已落地 `属性管理&BOM`）
  - [x] 原理图 BOM 与 Allegro 网表双向差异对比（已于 `v0.4.0` 作为官方 WebUI 插件 `boomflow.bom-netlist-diff` 交付）
  - [x] 原理图 PDF 智能导出（已于 `v0.4.0` 作为官方插件 `boomflow.capture-pdf-smart-export` 交付）
- [ ] **插件市场正式版推进（Beta → GA）**
  - 完善官方目录 `minisign` 离线签名与独立发布流水线、补充 WASM（Extism / Wasmtime）沙箱引擎实装、扩充社区与企业私有源治理能力
- [ ] **动态铜皮（Add Dynamic Shape）维护修复**
  - 完成 `add_dyn_shape.il` 稳定性修复并重新在首页启用入口
- [ ] **应用体验与工程化**
  - 补充真实运行界面截图 / GIF 演示到仓库与官网
  - `Frontend/src-tauri/src/commands.rs` 模块化拆分（参见 `Frontend/docs/commands.rs 全面架构重构计划.md`）
