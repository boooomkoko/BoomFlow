# BoomFlow 自研 Design QA 模块架构与实施规划

> **文档日期**：2026-12-17  
> **目标工程**：`BoooomSkill`（Tauri v2 / React 19 / Rust 2021 / Go Bridge / Cadence SPB 16.6–24.1）+ `boomflow-cadence-mcp`  
> **定位**：面向当前打开 `.brd` 板的深度 DFM / DFA / 电气隐患 / 高速参考层体检工作台（全自研纯净 Allegro SKILL 实现，零第三方闭源依赖）

---

## 1. 背景、定位与边界

### 1.1 为什么需要独立的 Design QA？
Allegro 原生 DRC 主要覆盖“约束规则违例（间距、线宽、未布线）”，但在真实打样、SMT 贴片与高速调试中，大量返工来自 **DRC 全绿但板厂/贴片厂/SI 翻车** 的隐患（例如器件原点偏移导致贴偏立碑、单点网络遗漏连线、铜皮误接普通信号、丝印压阻焊被削字、走线跨参考平面分割等）。

### 1.2 与 BoomFlow 现有模块的职责边界
| 模块 | 作用域 | 核心职责 | 与 Design QA 的关系 |
| --- | --- | --- | --- |
| [Footprint Hub Audit](../../Frontend/src/features/boomflow/views/footprint-hub/audit-panel.tsx) | 离线本地封装库（`.dra`/`.psm`/`.pad`） | 库文件配对、缺失焊盘、库级丝印/占位框规范 | 复用其“卡片统计 + 规则筛选 + 定位”交互范式 |
| [Quick Export Preflight](../../Frontend/src/features/boomflow/views/quick-export/preflight-card.tsx) | 生产导出前的秒级轻预检 | 板框、铜皮过期、未布线、DRC 总数、孔统计 | 复用 Design QA 的轻量规则子集，并补齐出图时间戳校验 |
| **Design QA（本模块）** | 当前打开的 `.brd` 设计全板 | 26 项深度体检 + 实时进度 + 缩放高亮定位 + 安全修复 + 白名单 + 评审报告 | 核心板级体检中心，结果可直供 `boomflow-cadence-mcp` 做 AI Review |

### 1.3 核心设计原则
1. **板厂视角（Artwork 驱动）**：阻焊/丝印类规则不写死层名，默认读取 `.brd` 中实际的 Artwork Film 定义（支持手动微调），保证“发给板厂出什么层，QA 就查什么层”。
2. **工艺 Profile 与规则解耦**：内置 `打样通用 (Prototype)`、`量产标准 (Production)`、`高密高速 (HDI)` 三套阈值模板，并支持自定义覆盖与持久化。
3. **四态结果 + 单条 `errset` 容错隔离**：每条规则独立产出 `pass` / `warn` / `fail` / `error`（规则异常），单个畸形封装或特殊铜皮绝不中断整次体检。
4. **逐条调度 + 实时进度 + 可取消**：由 Rust 侧按规则逐条调度 SKILL，通过 Tauri 事件流实时回传进度，避免大板单次调用超时假死，支持中途取消。
5. **零脏状态定位 + `SessionScopeManager` 自动回收**：常规点击定位仅缩放高亮，不把 `.brd` 置脏；临时辅助图形（如位号错位连线）基于事务/专用临时层管理，并注册到 `SessionScopeManager`，离开页面、切板（`design.changed`）、断连或退出时自动 LIFO 清理。
6. **白名单（Waiver）与误报治理**：每条规则设计明确的工程豁免条件，且支持按单板记录“已确认合理”的忽略项与备注，避免重复告警噪音。

---

## 2. 端到端系统架构

完全遵循 [2026-12-13 P0 & P1 架构演进设计稿](./2026-12-13-p0-p1-architecture-design.md) 的分层规范：

```mermaid
flowchart TB
    subgraph FE["Frontend (React 19 + TypeScript)"]
        REG["ToolRegistry (design-qa / React.lazy / fullWidth)"]
        VIEW["DesignQaView (工具条 + 概览卡片 + 规则树 + 违规明细 + 阈值抽屉)"]
        API["api/design-qa-api.ts (ts-rs 契约 + design-qa:progress 订阅)"]
        PF["QuickExport PreflightCard (轻量联动入口)"]
        REG --> VIEW
        VIEW --> API
        PF -. "跳转/复用快检" .-> API
    end

    subgraph RUST["Tauri v2 Rust Core (src-tauri)"]
        CMD["commands/allegro_qa_cmds.rs (薄路由层)"]
        DOM["design_qa.rs (Profile/白名单/逐条调度/取消令牌/HTML&MD报告导出)"]
        SCOPE["SessionScopeManager (allegro:design-qa:overlay 自动清理)"]
        HUB["BridgeEventHub (监听 design.changed 自动刷新/清临时层)"]
        BR["bridge.rs (execute_allegro_command)"]
        CMD --> DOM
        DOM --> BR
        DOM --> SCOPE
        HUB --> DOM
        DOM -. "app.emit(design-qa:progress)" .-> API
    end

    subgraph SKILL["Cadence Allegro SKILL (SPB 16.6 - 24.1)"]
        BRIDGE["boomflow_bridge.il (mtime 热重载 + FIFO 队列)"]
        QA["tools/design_qa.il (boomflow_qa_state + 规则注册表 + 定位/清理/修复)"]
        BRIDGE --> QA
    end

    subgraph MCP["AI Review 扩展 (M3)"]
        MCP_SRV["boomflow-cadence-mcp (读取 QA JSON 生成评审与修复建议)"]
    end

    API <--> CMD
    BR <-->|"TCP + HMAC"| BRIDGE
    MCP_SRV -. "复用 design_qa.il" .-> QA
```

### 2.1 新增与改动文件清单

| 层级 | 文件路径 | 职责 |
| --- | --- | --- |
| **SKILL** | `Cadence/allegro/tools/design_qa.il` | 板级上下文读取、分规则检查函数、缩放高亮定位、位号连线覆盖层、Dangling 事务删除 |
| **SKILL** | `Cadence/allegro/tools/quick_export.il` | 增补生产包产物时间戳一致性校验与轻量快检接口 |
| **Rust 域模块** | `Frontend/src-tauri/src/design_qa.rs` | 强类型 DTO（`ts-rs`）、3 套工艺 Profile、单板 Waiver 持久化、逐条规则调度器、取消控制、HTML/Markdown 报告生成器 |
| **Rust 命令层** | `Frontend/src-tauri/src/commands/allegro_qa_cmds.rs` | 注册 Tauri IPC 命令，接入 `commands/mod.rs`、`lib.rs`、`ts_bindings.rs` |
| **前端 API** | `Frontend/src/features/boomflow/api/design-qa-api.ts` | `bindApiMethod` / `bindSubscriptionMethod` 封装，对接 `generated/` 契约 |
| **前端注册** | `Frontend/src/features/boomflow/tools/definitions.ts` | 注册 `design-qa` 工具（`category: "allegro"`, `layout: { flexFill: true, fullWidth: true }`） |
| **前端视图** | `Frontend/src/features/boomflow/views/design-qa/` | `design-qa-view.tsx`、`qa-summary-strip.tsx`、`qa-rule-tree.tsx`、`qa-issue-table.tsx`、`qa-config-drawer.tsx`、`qa-cross-plane-bar.tsx` |
| **国际化** | `Frontend/src/i18n/locales/{zh,en}/design-qa.json` | 完整中英文规则说明、修复提示、阈值文案与报告模板 |

---

## 3. 核心规则矩阵（4 大类 · 26 条规则 + 2 个交互辅助工具）

规则编号采用 `<domain>_<slug>` 命名规范，所有长度阈值内部统一按 `axlMKS2UU` 换算，兼容 `mil` / `mm` / `um` 任意设计单位。

### 3.1 SMT 贴片与封装防呆（`dfa`，7 项）

| 规则 ID | 名称 | 默认级别 | Allegro SKILL 检测口径 | 误报规避（关键） | 默认阈值 | 阶段 |
| --- | --- | :---: | --- | --- | --- | :---: |
| `dfa_no_refdes` | 无位号器件 | `fail` | 遍历 `axlDBGetDesign()->components`，检查 `comp->name` 为空或未关联有效 `refdes` | 默认跳过无管脚机械/结构/Mark 点封装（`pinCount == 0`），可配开关 | — | **M1** |
| `dfa_origin_outside_body` | 器件原点在体框外 | `warn` | 取封装 `PLACE_BOUND_*`（无则回退所有 Pin 合并 `bBox`），判定 `sym->xy` 是否落在框外 | 排除 `MECHANICAL`、`FORMAT`、`FIDUCIAL` 类型 | — | **M1** |
| `dfa_origin_center_offset` | 原点与几何中心偏移 | `warn` | 计算封装所有 Pin（或 Place Bound）几何中心与 `sym->xy` 的欧氏距离 | **仅查 SMD 器件**；自动跳过单脚测试点、不对称连接器（支持名称正则白名单） | `5 mil` (0.127 mm) | **M1** |
| `dfa_missing_place_bound` | 缺失 Place Bound | `warn` | 检查已摆放封装是否存在 `PACKAGE GEOMETRY/PLACE_BOUND_TOP/BOTTOM` 图形 | 跳过纯钻孔/Mark 点等无实体封装 | — | **M1** |
| `dfa_pad_no_soldermask` | 焊盘缺阻焊开窗 | `warn` | 检查有效电气 Pin 在 `BEGIN/END LAYER` 有 Regular Pad 但对应阻焊层无开窗 | 排除 NPTH 孔；支持按 Padstack 名称正则忽略盖油过孔/散热焊盘 | — | **M1** |
| `dfa_pad_no_pastemask` | 表贴焊盘缺钢网 | `warn` | 仅针对 SMD Pin（无钻孔），检查 `PASTEMASK_TOP/BOTTOM` 是否缺失 | 跳过通孔焊盘、测试点（`TP*`）、金手指/Mark 点封装 | — | **M1** |
| `dfa_refdes_layer_mirror` | 位号错面或镜像异常 | `fail` | 校验 `sym->isMirrored` 与丝印位号 `layer`（TOP/BOTTOM）及 `text->isMirrored` 一致性 | 仅检查可见的 Silkscreen 位号文字 | — | **M1** |

> **配套视觉辅助工具 ①：位号错位连线预览（RefDes Link Overlay）**  
> 按 TOP / BOTTOM 分别在临时辅助层绘制每个可见位号文字中心到其所属器件中心的细连线，并支持一键清除（`SessionScopeManager` 托管）。工程师目视扫描连线交叉点，数秒即可定位“位号张冠李戴”。

---

### 3.2 电气隐患与连通性（`elec`，7 项）

| 规则 ID | 名称 | 默认级别 | Allegro SKILL 检测口径 | 误报规避（关键） | 默认阈值 | 阶段 |
| --- | --- | :---: | --- | --- | --- | :---: |
| `elec_drc_summary` | DRC 违规分类汇总 | `fail` | 遍历 `axlDBGetDesign()->drcs`，按违规类型、层别、涉及网络/器件分组输出坐标 | 支持区分 Waived DRC 与活跃 DRC | `0` | **M1** |
| `elec_unrouted_rats` | 未布线飞线明细 | `fail` | 遍历未连接 `ratsnest` / `unrouted` 连接，输出两端坐标与所属网络 | 跳过 `NO_RAT` 属性或 Dummy Net | `0` | **M1** |
| `elec_single_pin_net` | 单点网络 | `warn` | 遍历 `nets`，统计有效 Pin 数为 `1` 的网络 | 默认排除 `Dummy Net` 及匹配 `^(NC|TP|TEST)` 正则的网络（可配置） | `0` | **M1** |
| `elec_single_net_comp` | 多脚器件仅连单网络 | `warn` | 找出有效电气 Pin ≥ 2 但全部 Pin 只连了 ≤ 1 个非空网络的器件 | 支持排除屏蔽罩、安装孔、全接地散热器件（正则白名单） | — | **M1** |
| `elec_dangling_cline_via` | 悬空走线与孤立过孔 | `warn` | 检查 `clinesegs` 自由端点无 Pin/Via/T-Node/铜皮连接，及无有效连接的孤立 Via | 排除标记为 `FIXED` 或天线/测试 Stub 白名单网络；**支持勾选一键清理** | `0` | **M1** |
| `elec_overlapping_via` | 重叠或极近过孔 | `fail` | 对所有 Via 按空间网格分桶（$O(N)$），检测中心距过近且钻孔层跨重叠的过孔对 | 盲埋孔若层跨（start–end）无交集则不误报 | 中心距 `< 4 mil` | **M1** |
| `elec_shape_on_signal` | 铜皮误接普通信号 | `warn` | 检查面积大于阈值的动态/静态 Etch 铜皮所连网络是否命中电源/地关键词 | 内置电源/地正则（`GND|VCC|VDD|PWR|VBUS|3V3|5V|12V|VBAT|AGND|PGND`）可自定义 | 面积 `> 4 mm²` | **M1** |

> **配套一键修复工具 ②：Dangling 安全清理（带 Undo 事务）**  
> 允许在明细表中全选或勾选特定悬空 `clineseg` / `via`，在 `axlDBTransactionStart` + `axlDBCloak` 内执行精确删除，删除后支持 Allegro 原生 `Undo` 回退并自动复检该规则。

---

### 3.3 PCB 制板工艺（`dfm`，10 项）

| 规则 ID | 名称 | 默认级别 | Allegro SKILL 检测口径 | 误报规避（关键） | 默认阈值 | 阶段 |
| --- | --- | :---: | --- | --- | --- | :---: |
| `dfm_design_units` | 设计单位与精度 | `warn` | `axlDBGetDesignUnits()` 检查单位与小数精度 | `mil` 建议精度 ≥ 2，`mm` 建议精度 ≥ 4 | `mil≥2 / mm≥4` | **M1** |
| `dfm_via_type_count` | 通孔过孔种类超限 | `warn` | 统计全部 Via 的 `padstackName` 种类及每种数量分布，列出少量“离群过孔” | 可选是否将盲埋孔与通孔分开统计 | 通孔 `≤ 2 种` | **M1** |
| `dfm_silk_min_width` | 丝印最小线宽 | `warn` | 基于 Artwork 选定丝印层，检查线段/圆弧宽及文字 `photoWidth` | 仅检有效 Silkscreen Artwork 包含的 subclass | `≥ 4 mil` (0.10 mm) | **M1** |
| `dfm_text_orientation` | 丝印文字方向规范 | `info` | 检查 TOP/BOTTOM 丝印位号旋转角是否符合正向可读规范（0°/90°） | 仅针对 RefDes 文本，忽略自定义 Logo/说明文字 | `0° / 90°` | **M1** |
| `dfm_short_cline_seg` | 极短折线残留 | `warn` | 遍历 Etch `clinesegs`，筛出长度小于阈值的碎片线段 | 排除圆弧逼近段或泪滴（Teardrop）自带短段 | `< 2 mil` (0.05 mm) | **M1** |
| `dfm_acute_angle` | 锐角走线与出焊盘锐角 | `warn` | 同网共端点线段夹角 `< 90°`（可选含 90° 直角）；走线出 SMD 焊盘夹角检测 | 自动过滤圆弧过渡与泪滴（`isTeardrop` / 焊盘内端点） | `< 90°` | **M1** |
| `dfm_silk_on_soldermask` | 字符/丝印压阻焊开窗 | `warn` | 基于 Artwork 丝印层与阻焊层，BBox 初筛 + `axlPolyOperation('AND)` 精确相交 | 仅查有效开窗区域，可配最小侵入容差（默认 `0 mil`） | 容差 `0 mil` | **M2** |
| `dfm_etch_on_soldermask` | 外层非焊盘走线露铜 | `fail` | 外层 Etch 走线与对应阻焊开窗做多边形交集，扣除焊盘自身及邻域 | 自动豁免焊盘连接区及用户标记“加锡开窗”的网络白名单 | — | **M2** |
| `dfm_copper_balance` | 各层残铜率与对称平衡 | `warn` | 基于板框多边形面积与各 Etch 层铜面积估算残铜率，比较对称层差值 | 提示为“面积估算值”（供压合防板翘参考） | 对称差 `≤ 20%` | **M2** |
| `dfm_nc_route_path` | 铣槽 / NC Route 检查 | `warn` | 检查 `BOARD GEOMETRY/NCROUTE_PATH` 线宽、闭合性及距附近 Etch 安全距 | 仅当设计包含 `NCROUTE_PATH` 图形时生效 | 距铜 `≥ 12 mil` | **M2** |

---

### 3.4 高速与参考平面（`si`，2 项）

| 规则 ID | 名称 | 默认级别 | Allegro SKILL 检测口径 | 误报规避（关键） | 默认阈值 | 阶段 |
| --- | --- | :---: | --- | --- | --- | :---: |
| `si_cross_plane` | **跨分割走线检查** | `fail` | 用户选择「信号层 + 参考平面层 + 检查范围（全层/差分对/指定 Net Class）」；合并参考层有效铜皮（正片取铜皮，负片取板框减 Anti-Etch），对信号走线多边形做 `ANDNOT` 差集并提取跨缝段坐标与跨缝长度 | 忽略长度极短的过孔反焊盘擦边（可配最小跨缝长度阈值，默认 `> 15 mil`），支持仅扫高速网络集 | 跨缝 `> 15 mil` | **M2** |
| `si_neg_plane_anti_etch` | 负片花焊盘压隔离带 | `fail` | 仅对负片层生效：检查 `ANTI ETCH` 隔离线与同层 Thermal Pad / Via 干涉 | 全正片设计自动标记 `pass (不适用)` | — | **M2** |

---

## 4. 工艺 Profile 预设（参考大厂分层管控）

| 参数项 | 打样通用 (`prototype`) | 量产标准 (`production`) | 高密高速 (`hdi`) |
| --- | :---: | :---: | :---: |
| 丝印最小线宽 (`silkMinWidthMil`) | `4.0 mil` | `5.0 mil` | `4.0 mil` |
| 器件原点偏移上限 (`originOffsetMil`) | `10.0 mil` | `5.0 mil` | `3.0 mil` |
| 通孔过孔种类上限 (`maxViaTypes`) | `4` | `2` | `3`（盲埋孔单独计） |
| 重叠过孔判定距 (`viaOverlapMil`) | `3.0 mil` | `4.0 mil` | `2.0 mil` |
| 短折线阈值 (`shortClineMil`) | `1.5 mil` | `2.0 mil` | `1.0 mil` |
| 锐角检查含直角 (`flagRightAngle`) | `false` | `false` | `true` |
| 跨分割忽略擦边长度 (`crossPlaneMinMil`) | `20.0 mil` | `15.0 mil` | `8.0 mil` |
| 对称层残铜率差上限 (`copperBalanceDiffPct`) | `25%` | `20%` | `15%` |

---

## 5. 数据契约与通信协议（对接 `ts-rs` 与 Tauri IPC）

### 5.1 Rust 核心 DTO（`Frontend/src-tauri/src/design_qa.rs`）

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaContext {
    pub design_name: String,
    pub design_path: String,
    pub units: String,                 // "mil" | "mm" | "um" ...
    pub accuracy: i32,
    pub allegro_version: String,
    pub copper_layers: Vec<DesignQaLayerInfo>, // name, index, isNegative, isPlane
    pub artwork_films: Vec<DesignQaArtworkFilm>, // name, subclasses[]
    pub recommended_films: DesignQaFilmMapping,  // silkTop, silkBottom, solderTop, solderBottom
    pub net_classes: Vec<String>,
    pub diff_pair_count: u32,
    pub stats: DesignQaBoardStats,     // components, vias, nets, drcs
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaIssueItem {
    pub id: String,                    // 稳定指纹: "{ruleId}:{layer}:{refdes|net}:{x:.2},{y:.2}"
    pub rule_id: String,
    pub severity: QaSeverity,          // "fail" | "warn" | "info"
    pub title: String,
    pub detail: String,
    pub layer: Option<String>,
    pub refdes: Option<String>,
    pub net: Option<String>,
    pub x: f64,                        // 统一转换为设计单位及 mm
    pub y: f64,
    pub bbox: Option<[f64; 4]>,        // [x1, y1, x2, y2]
    pub fixable: bool,                 // 如 Dangling 项可勾选删除
    pub waived: bool,
    pub waiver_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DesignQaRuleResult {
    pub rule_id: String,
    pub category: QaCategory,          // "dfa" | "elec" | "dfm" | "si"
    pub status: QaRuleStatus,          // "pass" | "warn" | "fail" | "error" | "skipped"
    pub duration_ms: u64,
    pub issue_count: usize,
    pub waived_count: usize,
    pub error_message: Option<String>,
    pub metrics: Option<serde_json::Value>, // 如过孔分布表、各层残铜率数组
    pub items: Vec<DesignQaIssueItem>,
}
```

### 5.2 Tauri IPC 命令清单（`allegro_qa_cmds.rs`）

| 命令名 | 用途 | 备注 |
| --- | --- | --- |
| `design_qa_get_context` | 获取板上下文、层叠、Artwork Film、推荐映射 | 打开页面或收到 `design.changed` 自动刷新 |
| `design_qa_run` | 按选中规则 + Profile 阈值逐条执行检查 | 异步推送 `design-qa:progress` 事件，支持取消 |
| `design_qa_cancel` | 置位取消令牌，优雅中止当前批检 | 当前运行中的单条规则结束后立即停止 |
| `design_qa_focus_item` | Allegro 缩放居中 + 高亮目标对象 + 可选切层 | 默认只读高亮，**不污染 `.brd` 脏状态** |
| `design_qa_toggle_refdes_links` | 开启/关闭 TOP 或 BOTTOM 位号错位连线覆盖层 | 注册 `SessionScopeManager` 自动清理 |
| `design_qa_clear_overlay` | 清理所有高亮与 QA 临时覆盖层 | 同时在 `SessionScopeManager` 销毁回调中调用 |
| `design_qa_fix_dangling` | 在可撤销事务内清理勾选的悬空走线/过孔 | 完成后自动回传最新清理计数 |
| `design_qa_save_waivers` | 保存/移除单板白名单忽略记录 | 持久化至 AppData，按 `designName` 索引 |
| `design_qa_export_report` | 导出自包含 HTML 报告或 Markdown 评审报告 | 复用 Rust 侧缓存的最近一次完整报告 |

### 5.3 SKILL 侧关键工程约束（`Cadence/allegro/tools/design_qa.il`）
1. **单命名空间状态**：`unless(boundp('boomflow_qa_state) defvar(boomflow_qa_state ncons(nil)))`，禁止污染全局符号。
2. **大板性能三级漏斗**：所有空间碰撞类规则（重叠 Via、丝印压阻焊、走线露阻焊、跨分割）必须遵守：
   - **Step 1**：空间网格哈希表（`makeTable`）或按层过滤，杜绝 $O(N^2)$；
   - **Step 2**：BBox 粗筛；
   - **Step 3**：仅对候选对执行 `axlPolyFromDB` + `axlPolyOperation`。
3. **返回体量防爆**：每条规则在 SKILL 侧支持 `maxItems` 上限（默认 `500` 条明细 + `totalCount` 真实总数），防止极端情况下（如整板 2 万个 DRC）导致 Bridge 通信 JSON 过大卡顿。
4. **错误隔离**：每条规则执行包裹 `errset(..., nil)`，异常时返回 `status: "error"` 与 `errset.errset` 消息，绝不把未捕获异常抛回 Bridge 主循环。

---

## 6. 前端工作台交互设计（`views/design-qa/`）

采用与 [Footprint Workbench](../../Frontend/src/features/boomflow/views/footprint-hub/footprint-hub-view.tsx) 一致的 6 套 shadcn 主题令牌（`SHADCN_PANEL_RADIUS` 等）与全宽双栏工作台布局：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [板名.brd | 6层 | mil(2) | 342器件 | 892孔]   [Profile: 量产标准 v] [Artwork] │
│ [▶ 运行全检 (20)]  [■ 停止]  [位号连线: TOP/BOT]  [导出报告 v]  [⚙ 阈值]      │
├────────────────────────────────────────────────────────────────────────────┤
│  [全部问题 23]  [SMT防呆 4]  [电气隐患 7]  [制板DFM 10]  [高速平面 2]  [已忽略 3] │
├──────────────────────────┬─────────────────────────────────────────────────┤
│ 规则清单 (可勾选 / 单项重跑) │ 违规明细表（搜索 / 按层 / 仅看未忽略 / 批量操作）   │
│ ▾ SMT 贴片防呆 (7)        │  [✓] 重叠过孔 | TOP-BOT | GND | (1240, 880)    │
│   ● 无位号器件        0   │  [✓] 悬空走线 | L3_SIG  | CLK | (2105, 612)    │
│   ▲ 原点中心偏移      3   │      └─ 点击行 → Allegro 立即居中缩放并高亮      │
│   ● 缺失 PlaceBound   0   │      └─ 操作按钮：[定位] [忽略并备注] [删除*]    │
│ ▾ 电气隐患 (7)            │                                                 │
│   ✖ DRC 汇总          2   │  (若该规则含汇总指标，如过孔种类/残铜率，表格上方 │
│   ▲ 悬空线/孔 (可修复) 5  │   自动折叠展示紧凑分布条/统计卡)                  │
│ ▾ 制板 DFM (10)           │                                                 │
│ ▾ 高速参考层 (2)          │  底部快捷栏：[全选可清理项] [一键清理悬空 (5)]    │
└──────────────────────────┴─────────────────────────────────────────────────┘
```

- **单行极速定位**：支持键盘 `↑` / `↓` 逐条浏览错误，每按一次自动驱动 Allegro 飞到下一个问题点并居中高亮，复盘效率远超原生 `.form` 弹窗。
- **与 `Quick Export` 协同**：在 [preflight-card.tsx](../../Frontend/src/features/boomflow/views/quick-export/preflight-card.tsx) 底部增加「一键深度体检」快捷按钮，并在出图完成时执行 **Gerber/Drill 文件时间戳跨度校验（默认 ≤ 5 分钟）** 防止旧层文件混包。

---

## 7. 分阶段实施路线与验收标准

### M1：核心闭环与高频 20 项（建议优先交付，约 3–5 天）
- **交付范围**：
  - `design_qa.il` + `design_qa.rs` + `allegro_qa_cmds.rs` + `design-qa-api.ts` + `views/design-qa/` + `ToolRegistry` + `SessionScopeManager` + `zh/en` i18n；
  - 落地 **M1 全部 20 条规则**（DFA 7 项 + 电气 7 项 + DFM 前 6 项无需多边形布尔的高频规则）；
  - 实时逐条进度条、取消扫描、键盘/点击零污染定位、**位号错位连线辅助**、**Dangling 勾选一键撤销清理**、单板白名单、HTML/Markdown 报告导出。
- **验收标准**：
  - 在 2 层 / 6 层 / 12 层实际 `.brd`（SPB 17.4 & 22.x+）上全检 20 项总耗时 `< 5s`；
  - 仅执行检查和点击定位后，`axlDBIsDirty()` 保持不变；
  - 切板或关闭应用后，Allegro 内不残留任何临时图形或高亮；
  - `cargo test --features ts-export` 与前端 `npm run build` / `tsc` 零报错。

### M2：多边形 DFM 与高速跨分割进阶（约 3–4 天）
- **交付范围**：
  - 补齐 6 条多边形/平面类规则：`si_cross_plane`（跨分割）、`dfm_silk_on_soldermask`、`dfm_etch_on_soldermask`、`dfm_copper_balance`、`si_neg_plane_anti_etch`、`dfm_nc_route_path`；
  - 在 `Quick Export` 接入出图产物时间戳一致性校验与深度体检跳转入口；
  - 针对高密大板优化空间分桶性能与规则超时保护。
- **验收标准**：
  - 故意制造一条跨参考层分割缝的走线、一处丝印压阻焊、一处外层走线露铜，均能准确检出并定位到精确坐标；
  - 12 层大板跑完含跨分割在内的全量检查无卡死，取消按钮响应 `< 1s`。

### M3：AI Review 与 MCP 生态联动（约 1–2 天）
- **交付范围**：
  - 在 [boomflow-cadence-mcp](../../../boomflow-cadence-mcp) 中提供标准封装示例或内置工具，直接调用 `design_qa.il` 输出结构化 QA 报告；
  - 允许 AI Agent 读取 QA JSON 后结合原理图/约束上下文生成“按风险排序的发板前修改清单”。

---

## 8. 下一步确认项

进入 M1 开发前只需拍板 3 个小问题：
1. **M1 范围**：是否按上述「20 条高频规则 + 定位 + Dangling 清理 + 位号连线 + 报告导出」作为首版，还是想把 `si_cross_plane`（跨分割走线）也提前拉进 M1？
2. **定位高亮风格**：点击违规项时，是否希望默认开启**自动切换到目标层**（同时记住切层前视图，提供一键还原）？
3. **Quick Export 联动**：是否同期把“出图时间戳 5 分钟一致性校验”一并加进 [quick_export.il](../../Cadence/allegro/tools/quick_export.il)？
