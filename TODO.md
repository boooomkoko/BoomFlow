# Roadmap & TODO — BoomFlow

> 最后更新：2026-12-21（当前版本：`v0.3.18`）
>
> 更多早期扩展功能构想见 [docs/feature-roadmap.md](docs/feature-roadmap.md)。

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
  - **桥接事件流升级**：将 [boomflow_bridge.il](Cadence/allegro/boomflow_bridge.il) 的单槽请求升级为 FIFO 队列，并在 [main.go](Native/cadence_bridge_server/main.go) 中增加 `EVENT:` 主动推送通道
- [ ] **Allegro 效率工具扩展**
  - 泪滴（Teardrops）一键添加/移除管理
  - 差分对按命名规则自动识别与创建
  - [x] DRC 违规报告可视化解析与定位（已集成至 `Design QA 体检台`）
  - 叠层（Cross-Section）与网络走线长度报告
- [ ] **OrCAD Capture 原理图工具扩展**
  - [x] 原理图元件属性批量编辑（Value / PCB Footprint / MPN 等，已落地 `属性管理&BOM`）
  - 原理图 BOM 与 Allegro 网表双向差异对比
  - 原理图 PDF 智能导出
- [ ] **动态铜皮（Add Dynamic Shape）维护修复**
  - 完成 `add_dyn_shape.il` 稳定性修复并重新在首页启用入口
- [ ] **应用体验与工程化**
  - 补充真实运行界面截图 / GIF 演示到仓库与官网
  - `Frontend/src-tauri/src/commands.rs` 模块化拆分（参见 `Frontend/docs/commands.rs 全面架构重构计划.md`）
