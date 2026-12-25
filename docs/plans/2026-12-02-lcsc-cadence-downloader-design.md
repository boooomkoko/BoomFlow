# BoomFlow 立创商城（LCSC）OrCAD / Allegro 封装下载与转换模块设计文档

> 文档日期：2026-12-02  
> 适用项目：BoomFlow（Tauri v2 + React + Rust + Allegro SKILL + Capture Tcl）  
> 集成入口：整合至现有 **Library Creator → 在线搜索** (`SearchFlow`)  
> 首发验证环境：**Cadence SPB 17.2**（兼容规划覆盖 16.6 / 17.4 / 22.1 / 23.1+）

---

## 1. 背景与目标

### 1.1 现状盘点

BoomFlow 现有代码已具备 Library Creator 与 Cadence 双向桥接的大部分基础设施，但“在线搜索 → 直接生成可用 Cadence 封装库”的闭环尚未打通：

| 现有模块 | 文件位置 | 当前状态 | 缺口 |
| :--- | :--- | :--- | :--- |
| 建库入口与搜索页 | `Frontend/src/features/boomflow/views/library-creator/library-creator-view.tsx`<br>`Frontend/src/features/boomflow/views/library-creator/search-flow.tsx` | 已有「在线搜索 / AI 识别 / 手动建库」三入口 | 搜索页点击使用仍为 `cadModelComingSoonFull` 占位；缺少队列管理、四宫格预览、尺寸标注与批量建库 UI |
| 外部器件搜索 | `Frontend/src-tauri/src/external_search.rs` | 已并行搜索 Ultra Librarian / SnapEDA / `szlcsc` / SamacSys | `szlcsc` 仅抓取商品搜索列表，未拉取 C 编号、封装图元、3D 模型与实物图；`has_symbol/footprint/3d_model` 硬编码为 `false` |
| OrCAD 符号生成 | `Frontend/src-tauri/src/edif.rs` | 仅能基于手动引脚表输出 `.edf` + `EDI2CAP.CFG` | 需手动导入 Capture；不支持矢量符号/多 Part、无法直接编译或追加 `.olb` |
| Allegro 封装生成 | `Cadence/allegro/tools/create_library.il`<br>`Cadence/allegro/tools/create_pad.il` | 已跑通 `.scr` 录屏建封装与 `axlDBCreatePadStack` 建焊盘（含 `OVAL_SLOT`） | 仅支持规则双排/四排/网格模板；逐个启动 `padstack_editor`/`allegro` 速度慢；不支持异形焊盘 `.ssm` 与 3D STEP 自动绑定 |
| 生态联动 | `Cadence/capture/capture_bridge.tcl`<br>`ComponentLibrary/` | 已支持 `placeFromLibrary` 放置器件及团队元器件库后端 | 尚未与在线拉取的立创库打通一键放置与一键入库 |

### 1.2 设计目标

1. **无缝整合进 Library Creator**：升级现有「在线搜索」流程，保留多源搜索能力，将**立创商城（LCSC / EasyEDA）**作为首选可一键下载转换的数据源。
2. **原生零外部运行时依赖**：下载、解析、几何修复与脚本生成全部由 **Rust** 完成，延续 BoomFlow 终端无需安装 Python / Node.js 的工程优势。
3. **SPB 17.2 原生高可靠生成**：基于本机 Cadence SPB 17.2 实测可用的无头工具链，直接产出 **OrCAD `.olb`** + **Allegro `.pad` / `.ssm` / `.dra` / `.psm`** + **自动绑定的 3D `.step`** + **PDF Datasheet**，无需用户手工二次导入。
4. **“下载前看清、生成即可用”**：
   - 四宫格预览（实物图 / 3D 信息与预览 / 原理图 SVG / PCB 封装 SVG + 自动尺寸标注）；
   - 自动修复异形焊盘、椭圆/矩形槽孔、重复引脚编号与非法命名，修复结果透明可查。
5. **发挥 BoomFlow 专属优势**：支持追加合并到已有 `.olb`/封装库（自动防重复）、一键放入当前打开的 OrCAD Capture 原理图、以及一键归档到 `ComponentLibrary` 团队库。

### 1.3 非目标（明确不做）

- 不支持 Altium Designer / PADS / KiCad 导出（BoomFlow 聚焦 Cadence 生态，避免分散维护精力）。
- 不增加开机自启托盘、通用快捷启动器、常用语剪贴板、机器码激活等与 EDA 工作流无关的杂项功能。

---

## 2. SPB 17.2 本机工具链验证结论

在进入详细设计前，已对 Cadence SPB 17.2（`<CDSROOT>`）进行只读验证，确认了以下决定架构选型的关键事实：

1. **SPB 17.2 无独立 `edif2cap.exe`**：`EDI2CAPD.DLL` 仅作为 Capture 内部 DLL 存在，不能作为独立 CLI 静默编译 `.olb`。
2. **SPB 17.2 支持无头 `tclsh.exe` 直接编译与读写 `.olb`（实测通过）**：
   - `tools\bin\tclsh.exe` 加载 `tools\bin\orDb_Dll_Tcl64.dll`（包名 `DboTclWriteBasic`）可在 **< 1 秒内无界面运行**；
   - 加载后同时暴露 `DboTclHelper_sCreateSession`（完整 DBO `.olb` 读写/查重/合并 API）与 **`XMATIC_XML2OLB`**（官方 Capture XML 转 `.olb` 引擎）；
   - 官方 XML Schema 位于 `tools\capture\tclscripts\capDB\olb.xsd`。
3. **SPB 17.2 Allegro SKILL 原生支持全流程建模与 3D STEP 绑定（官方文档核实）**：
   - 焊盘：`axlDBCreatePadStack` + `axlPadstackToDisk` 原生支持 `'CIRCLE_DRILL`、`'SQUARE_DRILL`、`'OVAL_SLOT`、`'RECTANGLE_SLOT`、`'PLATED`/`'NON_PLATED` 以及异形 Shape Symbol（`?figure "ssm_name"`）；
   - 编译符号：`axlCompileSymbol(?symbol name ?type "shape"|"package" ?silent t ?silentOnOverwrite t)` 可直接无弹窗编译 `.ssm` 与 `.psm`；
   - **3D STEP 绑定**：SPB 17.2 新增原生 **`axlStepSet('primary nil stepFile mapList)`**，支持传入 `offset_x/y/z` 与 `rotation_x/y/z`，彻底免除模拟 3D Canvas GUI 录屏的不稳定方案；
   - 注意：17.2 的焊盘编辑器名为 `padstack_editor.exe`（17.4+ 才改名为 `pad_designer.exe`），但采用 SKILL 批处理后无需再逐个拉起焊盘编辑器进程。

---

## 3. 整体系统架构

```mermaid
flowchart TB
    subgraph UI["Frontend (React + Zustand — 整合至 Library Creator)"]
        SearchBar["搜索栏: 关键词 / 批量 C 编号 / 可选剪贴板监听"]
        Queue["搜索结果 & 下载队列 (勾选 / 右键菜单 / 状态追踪)"]
        Preview["四宫格预览: 实物图 · 3D · Symbol SVG · Footprint SVG(含尺寸标注)"]
        GenDialog["一键生成弹窗: 新建库 / 追加已有库 / 直接放置 / 入团队库"]
    end

    subgraph Rust["Tauri Backend (Rust — src-tauri/src/lcsc/)"]
        Client["lcsc/client.rs<br/>商城搜索 · EasyEDA 数据拉取 · 本地缓存 · 限流"]
        Parser["lcsc/parser_*.rs<br/>Standard/Pro 解析 → Canonical IR"]
        Fixer["lcsc/fixer.rs<br/>异形焊盘 · 槽孔 · 重复引脚 · 命名清洗 · 补全层"]
        StepProc["lcsc/step_cleaner.rs<br/>STEP 下载 · 坐标换算 · 可选去 LCEDA Logo"]
        Emitter["lcsc/generator.rs<br/>调度 OrCAD & Allegro 无头生成 + 进度事件"]
    end

    subgraph Cadence["本机 Cadence SPB 17.2+ 工具链 (无头批处理)"]
        OrCAD["tclsh.exe + orDb_Dll_Tcl64.dll<br/>XMATIC_XML2OLB / DboSession<br/>→ 生成 / 追加 .olb"]
        Allegro["allegro.exe -nographic -s batch.scr<br/>SKILL: .ssm → .pad → .dra/.psm → axlStepSet<br/>→ 生成封装并绑定 3D STEP"]
    end

    subgraph Eco["BoomFlow 现有生态"]
        CapBridge["capture_bridge.tcl<br/>placeFromLibrary 直接放置到原理图"]
        CompLib["ComponentLibrary (Go)<br/>团队元器件库上传与共享"]
    end

    SearchBar --> Client
    Queue --> Emitter
    Client --> Parser --> Fixer
    Fixer --> Preview
    GenDialog --> Emitter
    Fixer --> Emitter
    StepProc --> Emitter
    Emitter --> OrCAD
    Emitter --> Allegro
    OrCAD -.-> CapBridge
    OrCAD -.-> CompLib
    Allegro -.-> CompLib
```

---

## 4. UI 与交互整合设计（Library Creator）

### 4.1 入口整合方式

保持 [library-creator-view.tsx](../../Frontend/src/features/boomflow/views/library-creator/library-creator-view.tsx) 的三入口卡片不变：
- **在线搜索（推荐 / 默认高亮立创源）** → 进入升级后的 `SearchFlow` 工作台；
- **AI 识别** → 保持不变；
- **手动参数建库** → 保持不变；
- **跨入口互通**：在 `SearchFlow` 中选中任意立创器件，除直接一键生成外，还支持「**转入手动编辑器微调**」（将解析出的引脚表与尺寸回填至 `useLibraryCreatorStore`）。

### 4.2 升级后的 `SearchFlow` 布局

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [← 返回]  在线元器件搜索与下载     [● Cadence SPB 17.2 已就绪]  [⚙ 偏好设置] │
├────────────────────────────────────────────────────────────────────────────┤
│ 源筛选: [✓ 立创商城(可一键下载)] [ ] Ultra Librarian [ ] SnapEDA [ ] SamacSys │
│ [ 输入型号/关键词 或 空格分隔的多个C编号，如 C3013946 C529580   ] [ 搜索 ]  │
│ [ ] 剪贴板监听（在立创商城复制编号时自动加入队列，默认关闭）                │
├────────────────────────────────────────┬───────────────────────────────────┤
│ [搜索结果 (20)]  [已选队列 (5)]        │  预览区（四宫格）                 │
│ ────────────────────────────────────── │ ┌───────────────┬───────────────┐ │
│ ☑ C529580  ESP32-WROOM-32U-N16  [✓已拉]│ │ 实物图        │ 3D 模型       │ │
│ ☑ C165948  TYPE-C-31-M-12       [⚠修2] │ │ (含库存/封装) │ 高 3.20 mm    │ │
│ ☐ C709357  KH-TYPE-C-16P        [+加入]│ ├───────────────┼───────────────┤ │
│ ...                                    │ │ 原理图符号    │ PCB 封装      │ │
│                                        │ │ (Part A/B切换)│ [双击看尺寸]  │ │
│ (右键: 重新拉取 / 复制编号 / 查看修复  │ └───────────────┴───────────────┘ │
│        / 打开PDF / 移出队列)           │ 规格: ESP32-WROOM-32U · SMD19x18  │
│                                        │ 修复提示: 自动合并2处重复GND脚    │
│                                        │ [打开Datasheet] [查看修复详情]    │
├────────────────────────────────────────┴───────────────────────────────────┤
│ 已勾选 2 项  |  输出: [✓ OrCAD .olb] [✓ Allegro PCB] [✓ 3D STEP] [✓ PDF]  │
│ [ 一键生成封装库... ]   [ 生成并放入 Capture ]   [ 上传到团队元件库 ]       │
└────────────────────────────────────────────────────────────────────────────┘
```

### 4.3 关键交互细节

1. **单一操作语义清晰化**：输入关键词点「搜索」即返回列表；若输入纯 `C` 编号列表（如 `C165948 C529580`），点击「搜索」自动解析为精准结果并可选直接加入队列，避免参考软件中“同一个按钮点两次分别代表搜索和下载”的困惑。
2. **四宫格预览与 PCB 尺寸标注弹窗**：
   - 新增通用矢量渲染组件 `LcscSymbolPreviewSvg`（渲染真实矩形/折线/圆弧/多边形/引脚，支持多 Part 切换）和 `LcscFootprintPreviewSvg`（渲染 SMD/THT/NPTH/槽孔/异形多边形/丝印/装配框）；
   - 双击 PCB 封装预览弹出全屏/大图尺寸检视框：自动计算并标注**相邻焊盘 Pitch 间距、典型焊盘长×宽、封装丝印外框长×宽、总外廓尺寸、槽孔尺寸与 Pin 1 标记**，方便工程师对照 Datasheet 一眼核验。
3. **「一键生成封装库」配置弹窗**：
   - **库名设置**：默认 `JLC-LIB-YYYYMMDD`（可自定义）；
   - **模式切换**：
     - **新建输出目录**：按标准结构生成 `Cadence/`、`3D/`、`Datasheet/`、`生成结果.txt`；
     - **追加到已有封装库**：分别选择并记忆用户常用的：
       - OrCAD 原理图库文件（`.olb`，追加前自动备份 `.olb.bak`）
       - Allegro 封装库目录（存放 `.dra` / `.psm` / `.pad` / `.ssm`）
       - 3D STEP 目录（存放 `.step`）
       - Devices 目录（可选，存放 `.txt`）
   - **冲突策略**：默认「同名器件跳过（不重复追加）」，可选「覆盖更新」；
   - **实时进度条与结果报告**：通过 Tauri Event (`lcsc-job-progress`) 实时显示每个器件的下载/解析/修复/编译状态，完成后展示汇总清单与「打开文件夹」按钮。

---

## 5. 数据拉取与统一中间表示（Rust）

### 5.1 Rust 模块结构（`Frontend/src-tauri/src/`）

```text
src-tauri/src/
├─ external_search.rs          # 升级 szlcsc 搜索，补充 C 编号、封装、缩略图、价格/库存
├─ lcsc/
│  ├─ mod.rs                   # 模块导出与任务编排入口
│  ├─ client.rs                # HTTP 客户端、限流/重试、本地磁盘缓存、STEP/PDF 下载
│  ├─ parser_std.rs            # EasyEDA 标准版 JSON (~ 分隔图元) 解析器
│  ├─ parser_pro.rs            # EasyEDA 专业版 JSON Lines 解析器（Phase 2 扩展）
│  ├─ ir.rs                    # Canonical IR 数据结构（SymbolIR / FootprintIR / StepIR）
│  ├─ fixer.rs                 # 封装自动修复引擎 + RepairReport
│  ├─ step_cleaner.rs          # STEP 坐标换算 & 可选去 LCEDA Logo 丝印实体
│  ├─ olb_xml.rs               # IR → Cadence olb.xsd 标准 XML 生成器
│  ├─ olb_builder.rs           # 无头 tclsh + orDb_Dll_Tcl64.dll 调度器（新建/追加/查重）
│  └─ allegro_builder.rs       # IR → 批处理 SKILL 脚本 + allegro -nographic 执行器
└─ commands.rs                 # 注册新的 Tauri 命令
```

### 5.2 数据抓取与缓存策略

1. **立创搜索增强（`external_search.rs`）**：
   - 当输入匹配 `^(\s*C\d+\s*)+$`（不区分大小写）时，直接拆分为 C 编号数组并发查询详情，绕开模糊搜索噪音；
   - 关键词搜索保留现有 `so.szlcsc.com` 解析，补充提取 `productCode` (`Cxxxxxx`)、`encapsulationModel`（封装名）、`productImages`（缩略图 URL）、`pdfUrl`（Datasheet）、库存与参考价。
2. **EasyEDA 元件原始数据拉取（`lcsc/client.rs`）**：
   - 使用 C 编号请求 EasyEDA 组件接口（如 `https://easyeda.com/api/products/{lcsc_id}/components?version=6.4.19.5`），提取：
     - 原理图 `dataStr`（含多子单元 `subparts`）；
     - 关联封装 `packageDetail.dataStr`；
     - 关联 3D 模型 `SVGNODE` 中的 `uuid`、中心坐标、Z 轴偏移与 `rotation`；
   - 若标准版接口缺失某新器件数据，预留回退至专业版接口 `parser_pro.rs`；
   - **3D STEP 下载**：根据 3D `uuid` 拉取 `.step` 文件（若仅存在 `.obj` 则在状态中明确标示“无原生 STEP，仅提供 2D 封装”）；
   - **并发与限流**：下载并发上限 `3`，单次请求间隔 ≥ `150 ms`，支持指数退避重试（最多 2 次）；
   - **本地缓存**：缓存至 `%APPDATA%/com.boomflow.desktop/lcsc-cache/<Cxxxxxx>/`（含 `meta.json`、`raw_easyeda.json`、`model.step`、`datasheet.pdf`、`thumb.jpg`），7 天内重复选中直接命中缓存，也可通过右键“重新拉取”强制刷新。

### 5.3 统一中间表示（Canonical IR）

在 `lcsc/ir.rs` 中定义与上游数据源解耦的强类型 IR，所有坐标统一归一化为 **mm**（PCB）和 **mil / 100-mil 网格**（Symbol）：

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LcscComponentIr {
    pub lcsc_code: String,              // 如 "C529580"
    pub mpn: String,                    // 如 "ESP32-WROOM-32U-N16"
    pub manufacturer: String,
    pub description: String,
    pub package_raw: String,            // 原始封装描述
    pub footprint_name: String,         // 清洗后的 Allegro 合法封装名
    pub symbol_name: String,            // 清洗后的 OrCAD 合法器件名
    pub refdes_prefix: String,          // "U" / "R" / "C" / "J" / "D" ...
    pub thumb_url: String,
    pub datasheet_url: String,
    pub symbol: SymbolIr,
    pub footprint: FootprintIr,
    pub step_model: Option<StepModelIr>,
    pub repairs: Vec<RepairItem>,       // 自动修复记录，展示给用户确认
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolIr {
    pub is_heterogeneous: bool,
    pub units: Vec<SymbolUnitIr>,       // 单器件 len=1，多 Part 器件 len=N
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolUnitIr {
    pub unit_index: usize,              // 0 -> Part A, 1 -> Part B ...
    pub bbox_mil: [i32; 4],             // [x1, y1, x2, y2] in OrCAD 10-mil units
    pub pins: Vec<SymbolPinIr>,
    pub graphics: Vec<SymbolGraphic>,   // Rect / Polyline / Polygon / Arc / Circle / Text
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FootprintIr {
    pub origin_offset_mm: [f64; 2],     // 归一化前原坐标系偏移
    pub pads: Vec<PadIr>,
    pub holes: Vec<HoleIr>,             // NPTH 机械孔/定位槽
    pub graphics: Vec<FootprintGraphic>,// SilkTop / AssemblyTop / PlaceBound / Copper / Keepout
    pub dimensions: FootprintDimensions,// 自动计算的 Pitch、Pad、Silkscreen、Body 尺寸标注
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PadIr {
    pub number: String,
    pub layer: PadLayer,                // Top / Bottom / Multi (THT)
    pub x_mm: f64,
    pub y_mm: f64,
    pub rotation_deg: f64,
    pub shape: PadShape,                // Rect / Circle / Oblong / Polygon(Vec<[f64;2]>)
    pub width_mm: f64,
    pub height_mm: f64,
    pub drill: Option<DrillIr>,         // Circle / OvalSlot / RectSlot + Plated/NonPlated
    pub soldermask_expansion_mm: f64,
    pub pastemask_expansion_mm: f64,
    pub padstack_name: String,          // 归一化去重后的 .pad 名称
    pub shape_symbol_name: Option<String>, // 异形焊盘对应的 .ssm 名称
}
```

### 5.4 坐标与单位换算约定

| 维度 | EasyEDA 标准版原始坐标 | OrCAD Capture 目标坐标 | Allegro PCB 目标坐标 |
| :--- | :--- | :--- | :--- |
| 长度单位 | `1 unit = 10 mil = 0.254 mm` | 10 mil / 100 mil 栅格（OrCAD XML 单位为 `10 mil` = `0.01 inch`，标准引脚步进 `10` 即 100 mil） | `Millimeter`（精度 4 位小数） |
| Y 轴方向 | 屏幕坐标系（Y 轴向下） | Y 轴向下（与 EasyEDA 同向，对齐到 100 mil 栅格） | 笛卡尔坐标系（**Y 轴向上**，转换时 `y_allegro = -(y_raw - cy) * 0.254`） |
| 旋转方向 | 顺时针为正 | 引脚方向枚举（Left/Right/Top/Bottom） | 逆时针为正（**`rot_allegro = (360 - rot_raw) % 360`**） |
| 原点归零 | 画布绝对偏移 `(head.x, head.y)` | Symbol 左上角或中心对齐 100 mil 格点 | 优先取原始 `head.x, head.y`（若偏离焊盘包围盒中心过远，则归一化到焊盘外接矩形几何中心） |

---

## 6. 难搞封装自动修复引擎（`lcsc/fixer.rs`）

立创封装直接转 Allegro 时，80% 的导网表报错或 DRC 异常来自以下 6 类问题。`fixer.rs` 在解析 IR 后自动执行确定性修复，并将每条改动记入 `RepairItem`（含 `severity: info | warning`、`ruleCode`、`message`）：

### 6.1 异形焊盘 / 切角散热焊盘 / L 形焊盘
- **识别条件**：EasyEDA `PAD` 的 `shape == "POLYGON"`，或 `SOLIDREGION`（TopLayer 实心铜区）与某个 SMD 焊盘重叠且标注相同引脚编号。
- **修复逻辑**：
  1. 提取多边形顶点并转换为以焊盘中心 `(pad.x_mm, pad.y_mm)` 为原点的局部轮廓；
  2. 去除重复连续顶点、保证逆时针闭合、进行简单自交检查；
  3. 对局部轮廓点做 0.01 mm 量化并计算短 Hash，生成复用名 `ssm_<w>x<h>_<hash6>`（相同几何只生成一个 `.ssm`）；
  4. 为该焊盘自动生成 3 个 `.ssm`（或 1 个铜皮 `.ssm` + 外扩 0.05 mm 阻焊 `.ssm` + 内缩/分窗钢网 `.ssm`）；
  5. 对面积 $> 9\text{ mm}^2$ 的大散热焊盘，默认支持在 `PASTEMASK_TOP` 自动采用 60%~75% 覆盖率阵列开窗（可配置开关）。

### 6.2 椭圆槽孔与矩形槽孔（真槽孔）
- **识别条件**：`PAD` 中 `holeLength > 0`（EasyEDA 槽孔标识），或 `HOLE` / `SOLIDREGION(NPTH)` 呈现长圆形槽。
- **修复逻辑**：
  1. 提取短轴（钻孔直径 `d`）与长轴（槽长 `L`），识别槽孔角度并合并到焊盘旋转角中，保证槽孔局部坐标沿主轴对齐；
  2. 映射至 Allegro `make_axlPadStackDrill`：
     - 椭圆槽孔：`?holeType 'OVAL_SLOT`
     - 矩形槽孔：`?holeType 'RECTANGLE_SLOT`
     - **SPB 17.2 关键坑点**：`?slotSize (list drillWidth slotLength)` 中需严格校验两参数与 X/Y 轴方向的对应关系（并在 Phase 2 用真实 Type-C 封装在 17.2 中实测验证旋转 0°/90° 的槽孔渲染方向）；
  3. 禁止将槽孔拆成多个重叠圆孔。

### 6.3 重复引脚编号与导网表防报错
- **识别条件**：常见于 Type-C / RJ45 / 屏蔽罩连接器（多个固定脚都叫 `0`、`SHIELD`、`GND`、`EP`），或原理图与封装引脚集合不完全一致。
- **修复策略（同步作用于 Symbol 与 Footprint，保证 100% 匹配）**：
  1. **引脚号归一化**：去除首尾空格，禁止空引脚号（空编号且为非镀铜固定孔 → 转为 `NPTH` 机械孔；空编号且为镀铜焊盘 → 分配 `MH1, MH2...`）；
  2. **重复编号去重**：对封装中重复出现的相同编号（如 4 个 `GND` 或 4 个 `SHIELD` 焊盘）：
     - 若原理图中只有 1 个对应引脚、封装中有 $N$ 个同名焊盘：按序号自动展开为 `SHIELD_1..N` 或保留原脚号并在原理图补齐对应隐藏/叠放的同名引脚（**推荐策略：采用唯一引脚号如 `S1..S4` 或 `G1..G4` 并双向同步到原理图符号与 PCB 封装**，彻底规避 OrCAD → Allegro `ALG0065` / 重复 Pin Number 报错，同时在 `RepairReport` 清晰列出映射表）；
  3. **一致性强校验**：生成前执行 `SymbolPinSet == FootprintElectricalPinSet` 断言检查，存在孤立引脚时在 UI 标黄提醒。

### 6.4 命名规范化与 SPB 17.2 兼容性
- 清洗所有非 `[A-Za-z0-9_-]` 字符为 `_`，合并连续下划线，去除首尾 `_`；
- **长度控制**：虽然 SPB 17.2 已支持长名称，但为兼容 `devices` 文件、老工程规则及 Allegro 命令行稳健性：
  - 焊盘名统一采用短且语义化的规范命名，控制 ≤ 28 字符：
    - 贴片矩形：`smd_r{W}x{H}`（单位 0.01 mm，如 `smd_r100x65`）
    - 贴片圆/椭圆：`smd_c{D}` / `smd_o{W}x{H}`
    - 贴片异形：`smd_s_{hash8}`
    - 通孔圆孔：`pth_c{padD}_d{drillD}` / `pth_r{W}x{H}_d{drillD}`
    - 通孔槽孔：`pth_o{W}x{H}_s{sW}x{sL}`
    - 非镀铜孔：`npth_d{drillD}` / `npth_s{sW}x{sL}`
  - 封装名（`.dra`/`.psm`）控制 ≤ 64 字符（可配置 31 字符经典兼容模式），重复时追加立创编号后缀 `_{lcsc_code}` 防止不同厂家同名封装互相覆盖。

### 6.5 缺失几何层自动补全
- 若原始立创封装缺少 `PLACE_BOUND_TOP`：自动取所有焊盘与丝印外接矩形再外扩 `0.25 mm` 生成闭合 `PACKAGE GEOMETRY / PLACE_BOUND_TOP` Shape，并写入 `PACKAGE_HEIGHT_MAX`（来自 3D 模型高度或默认值 `1.5 mm`）；
- 若缺少 `ASSEMBLY_TOP`：按器件本体或丝印外接矩形生成带 Pin 1 倒角的装配框；
- 自动放置 `REF DES / SILKSCREEN_TOP`（`U*` / `R*` 等）与 `REF DES / ASSEMBLY_TOP`，避开焊盘区域。

### 6.6 3D STEP 坐标校准与可选去 LCEDA Logo（`step_cleaner.rs`）
- **坐标对齐**：读取 EasyEDA 3D 节点中的 `(x, y, z)` 与 `(rx, ry, rz)`，结合封装原点偏移换算为 Allegro `axlStepSet` 的 `offset_x/y/z`（mm）和 `rotation_x/y/z`（度）；
- **可选去除 LCEDA Logo 丝印**：
  - STEP (ISO-10303-21) 为纯文本格式，立创自制 3D 模型中通常将 `LCEDA` 字样作为独立的 `MANIFOLD_SOLID_BREP` / `STYLED_ITEM` 实体附着在器件顶面；
  - `step_cleaner.rs` 提供保守的启发式过滤器：定位特征尺寸极薄且命名/颜色/外轮廓匹配立创 Logo 的独立实体，将其从 `ADVANCED_BREP_SHAPE_REPRESENTATION` 列表安全摘除并校验实体引用完整性；若无法高置信度匹配，则**原样保留 STEP 文件不破坏几何**并在日志标注。

---

## 7. OrCAD Capture `.olb` 生成与追加方案（SPB 17.2 核心设计）

### 7.1 为什么放弃纯 EDIF，改用 `olb.xsd` XML + 无头 `tclsh`

| 对比项 | 现有 `edif.rs` (`.edf`) | **本方案：`olb.xsd` XML + `tclsh` + `orDb_Dll_Tcl64.dll`** |
| :--- | :--- | :--- |
| 能否直接生成 `.olb` | 不能（SPB 17.2 无独立 `edif2cap.exe`，需手动点 GUI 导入） | **可以，无头直接生成 `.olb`**（本机 SPB 17.2 已实测通过） |
| 速度 | 手动操作耗时 | **毫秒~秒级，不启动 Capture GUI** |
| 追加到已有 `.olb` | 不支持 | **原生支持**（通过 `DboSession` 查重 + 合并/跳过） |
| 多 Part / 复杂矢量图形 | 实现复杂且容易丢属性 | **完整支持**（官方 `olb.xsd` Schema 一比一映射） |
| 器件属性（LCSC/MPN/Footprint） | 受限于 `EDI2CAP.CFG` 映射 | **原生 `PartProp` 完整保留** |

### 7.2 执行流程（`olb_xml.rs` + `olb_builder.rs`）

1. **生成标准 XML**：Rust `olb_xml.rs` 将本次勾选的 1~N 个 `LcscComponentIr` 渲染为严格符合 `tools\capture\tclscripts\capDB\olb.xsd` 的单份临时 XML（如 `batch_symbols.xml`），包含：
   - 必需的 `<DefaultValues>`（默认字体、网格配置）；
   - 每个器件的 `<Package>` / `<LibPart>`（支持 Homogeneous / Heterogeneous 多子单元）；
   - `<NormalView>` 中的所有矢量图元（`Rect`、`Line`、`Polyline`、`Polygon`、`Arc`、`Ellipse`、`Text`）和 `<SymbolPinScalar>`（含引脚号、引脚名、方向、电气类型、长度、可见性）；
   - 标准用户属性：
     - `PCB Footprint` = `ir.footprint_name`
     - `Value` = `ir.mpn`（阻容类可解析容值/阻值）
     - `LCSC` = `ir.lcsc_code`
     - `MPN` = `ir.mpn`
     - `Manufacturer` = `ir.manufacturer`
     - `Datasheet` = `ir.datasheet_url`
     - `Description` = `ir.description`
2. **调用 SPB 17.2 无头 Tcl 引擎**：
   - Rust 注入 `PATH = "<CDSROOT>\tools\bin;<CDSROOT>\tools\libutil\bin;<CDSROOT>\tools\capture;%PATH%"`，以 `CREATE_NO_WINDOW` 启动 `<CDSROOT>\tools\bin\tclsh.exe build_olb.tcl`：
   ```tcl
   load "<CDSROOT>/tools/bin/orDb_Dll_Tcl64.dll" DboTclWriteBasic

   # 模式 1：新建 .olb（直接用官方 XML2OLB）
   set rc [XMATIC_XML2OLB $xmlPath $targetOlb 0 $logPath ""]

   # 模式 2：追加到已有 .olb（安全查重 + 合并）
   # 1) Rust 侧先备份 targetOlb -> targetOlb.bak
   # 2) 用 DboSession 读取 targetOlb 已有 Package 名称列表 existingSet
   # 3) Rust 侧在生成 XML 前过滤掉 existingSet 中的同名器件（当策略=跳过时）
   # 4) 调用 XMATIC_XML2OLB $filteredXml $targetOlb $overwriteFlag $logPath ""
   # 5) 再用 DboSession 校验目标 .olb 可正常打开且新增 Package 均存在
   ```
   > **安全保障**：追加已有 `.olb` 前，Rust 先复制生成带时间戳的 `.bak` 备份；若 `XMATIC_XML2OLB` 失败或校验失败，立即自动回滚恢复原 `.olb`。
   >
   > **如果目标 `.olb` 正在 Capture 中打开**：检测文件锁或通过 `capture_bridge.tcl` 提示用户，也可直接走 `capture_bridge.tcl` 在运行中的 Capture 会话内执行 `XMATIC_XML2OLB` 与刷新库列表。
3. **无本机 Cadence 时的优雅降级**：若用户电脑未安装 Cadence，依然输出 `.xml` + 兼容 `.edf` 文件并提示原因。

---

## 8. Allegro PCB 封装与 3D STEP 绑定方案（SPB 17.2 核心设计）

### 8.1 核心架构：单次无头 Allegro SKILL 批处理

彻底升级现有 [create_library.il](../../Cadence/allegro/tools/create_library.il) 逐个调用 `padstack_editor` 的旧模式，改用 **Rust 生成 JSON/SKILL 数据清单 + 单次 `allegro.exe -nographic -s runner.scr` 批量执行**：

- **优势**：10 个器件、50 种焊盘只需启动 **1 次** Allegro 进程，全程无弹窗，生成耗时从分钟级降至 **5~15 秒**。
- **批处理入口**：
  ```text
  # runner.scr
  setwindow pcb
  skill load("C:/.../job_dir/build_all.il")
  exit
  ```
  执行命令（隐藏窗口 `CREATE_NO_WINDOW`）：
  ```text
  "<CDSROOT>\tools\bin\allegro.exe" -nographic -s "C:\...\job_dir\runner.scr"
  ```

### 8.2 `build_all.il` 五步生成流水线

1. **Step 1 — 配置临时搜索路径**
   ```skill
   axlSetVariable("PADPATH"  list(pcbOutDir))
   axlSetVariable("PSMPATH"  list(pcbOutDir))
   axlSetVariable("STEPPATH" list(stepOutDir))
   ```
2. **Step 2 — 批量生成异形焊盘 Shape Symbol (`.ssm`)**
   - 仅针对去重后的异形焊盘集合；
   - `axlNewDesign("shape" ssmDraPath)` → 设单位 `Millimeter`（精度 4）→ 用 `axlPathStart`/`axlPathLine` + `axlDBCreateShape(path t "ETCH/TOP")` 绘制闭合实心铜形 → `axlCompileSymbol(?symbol ssmName ?type "shape" ?silent t ?silentOnOverwrite t)` 生成 `<ssmName>.ssm`。
3. **Step 3 — 批量生成全部焊盘 (`.pad`)**
   - 对全批次去重后的所有焊盘定义，循环调用：
     - `make_axlPadStackDrill(...)`（圆孔 / 方孔 / `OVAL_SLOT` / `RECTANGLE_SLOT` / `PLATED` / `NON_PLATED`）；
     - `make_axlPadStackPad(...)`（`TOP` / `DEFAULT INTERNAL` / `BOTTOM` / `SOLDERMASK_TOP` / `SOLDERMASK_BOTTOM` / `PASTEMASK_TOP`，异形焊盘直接传 `?figure ssmName ?figureSize (list w h)`）；
     - `axlDBCreatePadStack(padName drillData padList t)` + `axlPadstackToDisk(padName pcbOutDir)`；
   - 若为“追加到已有库”模式且 `padName.pad` 已存在于目标目录，直接跳过复用，极大提速。
4. **Step 4 — 逐器件绘制 `.dra`、绑定 3D STEP、编译 `.psm`**
   - `axlNewDesign("package" draPath)` → 设置设计单位 `Millimeter`、精度 4、画布范围按外接框自动留余量；
   - 放置所有引脚：`axlDBCreatePin(padName (list x y) pinNum rotation)`（机械孔 `NPTH` 用 `axlDBCreatePin(padName (list x y) nil rotation)` 设为 Mechanical Pin）；
   - 绘制各层图形：
     - `PACKAGE GEOMETRY / SILKSCREEN_TOP`（线/弧/圆/多边形）
     - `PACKAGE GEOMETRY / ASSEMBLY_TOP`（外框 + Pin 1 倒角）
     - `PACKAGE GEOMETRY / PLACE_BOUND_TOP`（闭合 Shape + `axlDBAddProp(shape (list "PACKAGE_HEIGHT_MAX" heightStr))`）
     - `REF DES / SILKSCREEN_TOP` 与 `REF DES / ASSEMBLY_TOP`
   - **绑定 3D STEP 模型（SPB 17.2 原生 API）**：
     ```skill
     when(stepFileName && isFile(strcat(stepOutDir "/" stepFileName))
         stepMap = list('rotation_x rx 'rotation_y ry 'rotation_z rz
                        'offset_x ox 'offset_y oy 'offset_z oz)
         axlStepSet('primary nil stepFileName stepMap)
     )
     ```
   - 编译与保存：
     ```skill
     axlCompileSymbol(?symbol fpName ?type "package" ?silent t ?silentOnOverwrite t)
     axlSaveDesign(?design draPath ?noConfirm t)
     ```
5. **Step 5 — 输出结构化执行回执（`allegro_result.json`）**
   - SKILL 脚本将每个封装的 `.dra`/`.psm`/`.pad`/`.ssm`/STEP 绑定成败状态写入 `allegro_result.json`，供 Rust 解析并返回精确结果给前端。
   - 同时由 Rust 直接写出可选的 `devices/<fpName>.txt` 文件（标准 `PACKAGE / CLASS / PINCOUNT / END` 格式）。

### 8.3 Cadence 跨版本兼容矩阵

| Cadence 版本 | OrCAD `.olb` 方案 | Allegro 焊盘/封装方案 | 3D STEP 绑定 | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| **SPB 17.2（本机首选）** | `tools/bin/tclsh.exe` + `orDb_Dll_Tcl64.dll` + `XMATIC_XML2OLB` | `allegro -nographic` + SKILL API | `axlStepSet` 原生绑定 | **首发全功能实测环境** |
| SPB 17.4 / 22.1 / 23.1 / 24.1 | 同上（动态探测 64 位 `orDb_Dll_Tcl*.dll` 路径） | 同上 | `axlStepSet` 原生绑定 | 架构完全复用 |
| SPB 16.6 | 探测 `tools/Capture/orDb_Dll_Tcl.dll` + 32 位 Tcl（或回退 EDIF） | 同上（封装名自动截断 ≤ 31 字符） | 检测 `isCallable('axlStepSet)`，不可用时跳过绑定并提示 | 做好优雅降级 |

---

## 9. 输出目录、Tauri IPC 与状态设计

### 9.1 输出目录规范（新建库模式）

```text
<OutputRoot>/<LibName>/                # 如 D:\Libraries\JLC-LIB-20261202\
├─ Cadence/
│  ├─ JLC-LIB-20261202.olb             # OrCAD Capture 原理图库（含全部勾选器件）
│  ├─ pcb/
│  │  ├─ esp32-wroom-32u-n16.dra       # Allegro 封装源文件
│  │  ├─ esp32-wroom-32u-n16.psm       # Allegro 编译封装文件
│  │  ├─ smd_r120x80.pad               # 去重后的焊盘文件
│  │  └─ ssm_ep_a1b2c3.ssm             # 异形焊盘 Shape Symbol
│  └─ devices/                         # 可选，供第三方网表使用
│     └─ esp32-wroom-32u-n16.txt
├─ 3D/
│  └─ ESP32-WROOM-32U-N16.step         # 3D STEP 模型
├─ Datasheet/
│  └─ C529580_ESP32-WROOM-32U-N16.pdf  # 数据手册（按需勾选）
├─ manifest.json                       # 机器可读元数据（便于导入 ComponentLibrary）
└─ 生成结果.txt                         # 人类可读生成摘要 + Cadence 路径配置指引
```

### 9.2 新增 Tauri Commands 契约

延续 [boomflow-api.ts](../../Frontend/src/features/boomflow/api/boomflow-api.ts) 和 [commands.rs](../../Frontend/src-tauri/src/commands.rs) 的命名与 `{ payload }` 约定：

| Tauri Command | 参数 Payload | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `search_external` *(升级)* | `{ query, sources, limit }` | `MergedExternalSearchResponse` | `szlcsc` 结果新增 `lcscCode`、`packageName`、`thumbUrl`、`price`、`stock`，支持批量 C 编号 |
| `lcsc_fetch_component` | `{ lcscCode, forceRefresh? }` | `LcscComponentIr` | 拉取 EasyEDA 原始数据 + 解析 + 自动修复，返回完整预览 IR 与 `repairs` |
| `lcsc_batch_fetch` | `{ lcscCodes: string[] }` | `LcscBatchFetchResult` | 并发限流拉取多个 C 编号并推送 `lcsc-job-progress` 进度事件 |
| `lcsc_generate_cadence_lib` | `LcscGeneratePayload`（见下） | `LcscGenerateResult` | 执行 `.olb` + Allegro `.dra/.psm/.pad/.ssm` + STEP + PDF 一键生成或追加 |
| `lcsc_open_datasheet` | `{ lcscCode, datasheetUrl }` | `{ localPath }` | 下载缓存 PDF 并用系统默认查看器打开 |
| `lcsc_place_in_capture` | `{ olbPath, symbolName }` | `BridgeCommandResult` | 复用 `capture_bridge.tcl` 的 `placeFromLibrary` 直接放置到当前原理图 |

```ts
export interface LcscGeneratePayload {
  lcscCodes: string[];
  libraryName: string;
  mode: "new" | "append";
  outputDir: string;                  // 新建模式目录
  appendPaths?: {
    olbFile?: string;                 // 追加目标 .olb
    pcbDir?: string;                  // 追加目标 Allegro 封装目录
    stepDir?: string;                 // 追加目标 STEP 目录
    devicesDir?: string;              // 可选 devices 目录
  };
  duplicatePolicy: "skip" | "overwrite";
  options: {
    generateOlb: boolean;
    generateAllegro: boolean;
    downloadStep: boolean;
    bindStep3d: boolean;
    stripLcedaLogo: boolean;
    downloadDatasheet: boolean;
    generateDevicesTxt: boolean;
    nameCompat31: boolean;
  };
}
```

### 9.3 持久化用户偏好（扩展 `settings.rs`）

在现有 `SettingsState` 中新增 `lcsc` 配置段（向后兼容 `#[serde(default)]`）：
- 上次使用的输出根目录与「追加到已有库」各路径（`olbFile` / `pcbDir` / `stepDir` / `devicesDir`）；
- 默认勾选选项（是否默认下载 PDF、是否去除 LCEDA Logo、冲突策略、是否启用剪贴板监听）。

---

## 10. 安全、容错与质量保证

1. **原子写入与库保护**：
   - 追加已有 `.olb` 前强制备份 `<name>.olb.bak`，失败自动回滚；
   - 临时文件统一写入系统临时目录的独立 Job 目录，任务结束自动清理（失败时保留日志供诊断）。
2. **明确错误码体系**：
   - `LCSC_NETWORK_ERROR` / `LCSC_RATE_LIMITED` / `LCSC_NO_FOOTPRINT_DATA`
   - `CADENCE_NOT_FOUND` / `OLB_XML2OLB_FAILED` / `OLB_FILE_LOCKED`
   - `ALLEGRO_BATCH_TIMEOUT` / `ALLEGRO_COMPILE_SYMBOL_FAILED` / `STEP_BIND_FAILED`
3. **日志与可观测性**：所有 Rust 拉取日志、Tcl 输出、Allegro 批处理 `.log`/`.jrl` 统一汇聚到 BoomFlow 现有日志面板（`use-app-logs.ts`），并在生成失败时可一键复制诊断片段。

---

## 11. SPB 17.2 端到端验收测试矩阵

开发完成后，必须在你本机 **Cadence SPB 17.2** 真实环境中，用以下 6 类典型立创器件完成“下载 → 预览 → 生成 → 在 Capture 打开 `.olb` 放置 → 在 Allegro 打开 `.dra`/`.brd` 导网表 & 3D 预览”全链路闭环验证：

| # | 典型器件类型 | 示例特征 | 重点验收项 |
| :--- | :--- | :--- | :--- |
| 1 | 贴片阻容 | 0603 / 0402 | 单位精度、丝印不压焊盘、RefDes 位置、自动属性写入 |
| 2 | 常规 IC | SOP-8 / LQFP-48 | 引脚顺序、Pin 1 标识、PlaceBound 高度、Capture 符号网格对齐 |
| 3 | 电源芯片 / QFN | 带中心散热焊盘 / 切角 / L 形焊盘 | 异形 `.ssm` 生成与绑定、钢网开窗、无 DRC 报错 |
| 4 | Type-C / USB / RJ45 连接器 | 椭圆槽孔 + NPTH 定位孔 + 重复屏蔽脚编号 | 真 `OVAL_SLOT` 槽孔方向、重复脚修复后 Capture→Allegro 导网表零报错 |
| 5 | 无线模组 | ESP32-WROOM 等带 3D 模型与底面焊盘 | 3D STEP 自动绑定且方向/Z 轴贴合焊盘面、可选去 LCEDA Logo |
| 6 | 多单元器件 | 双运放 / 多 Bank MCU | Heterogeneous / Homogeneous 多 Part 符号正确生成；二次追加同一库能正确跳过不重复 |

---

## 12. 分阶段实施路线

### Phase 1：MVP 核心闭环（预计优先落地）
- **Rust**：实现 `lcsc/client.rs` + `parser_std.rs` + `ir.rs` + 基础 `fixer.rs`（命名清洗、缺失层补全、常规 SMD/THT/NPTH 焊盘）；
- **OrCAD `.olb`**：实现 `olb_xml.rs` + `olb_builder.rs`（在 SPB 17.2 实测跑通无头 `tclsh + orDb_Dll_Tcl64.dll + XMATIC_XML2OLB` 新建 `.olb`）；
- **Allegro PCB**：实现 `allegro_builder.rs`（SPB 17.2 单次 `allegro -nographic` SKILL 批处理生成 `.pad` / `.dra` / `.psm`）；
- **Frontend**：升级 `search-flow.tsx`，实现立创搜索（含批量 C 编号）、队列管理、实物图 + Symbol SVG + Footprint SVG 预览、一键生成弹窗。

### Phase 2：难搞封装修复 + 3D STEP + 追加已有库
- 补全 `fixer.rs`：异形焊盘 `.ssm` 自动编译、真椭圆/矩形槽孔、重复引脚号自动修复与修复报告 UI；
- 实现 `step_cleaner.rs` + Allegro `axlStepSet` 3D STEP 自动绑定与坐标校准；
- 实现「追加到已有 `.olb` / 封装库目录」的 `DboSession` 查重与 `.bak` 安全回滚机制；
- 前端补齐 PCB 封装双击尺寸标注视图与 PDF Datasheet 快捷查看。

### Phase 3：BoomFlow 深度生态联动
- 对接 `capture_bridge.tcl` 实现「生成并直接放置到当前 OrCAD 原理图」；
- 对接 `ComponentLibrary` 实现「一键上传到团队元件库」；
- 增加可选的立创商城剪贴板监听开关与专业版（`parser_pro.rs`）格式适配；
- 可选向 `boomflow-cadence-mcp` 暴露立创查库/建库工具。
