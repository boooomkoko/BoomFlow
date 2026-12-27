# BoomFlow 插件体系与插件市场架构设计（v6）

> **设计日期** 2026-12-27 · **复核基线** [BoomFlow v0.3.28](../../Frontend/package.json#L5) · Tauri v2 / React 19 / Rust / Go Bridge
>
> **适用范围** Windows 桌面端，目标覆盖 Cadence SPB 16.6–25.1。具体功能按宿主、版本、补丁、许可证和实机测试结果开放。
>
> **文档状态** v6 实施设计，接续以 v0.3.22 为基线的 v5。文中的接口、命令、状态和工期均为设计目标。现有实现和手册依据见 §13，未验证的宿主能力默认关闭。

**交付顺序**　先发布受限数据资产与基础能力，再开放沙箱逻辑与设计写入。**社区插件（含原生脚本）默认走自动化检查即上架 Community，免人工审核**（靠完整权限红标、不透明标识、安全模式与远程吊销兜底；可选的 Verified 人工审核待生态规模扩大后再启用），已有本地 SKILL 工作流继续保留。

**沙箱主力选型**　受控沙箱首选 **QuickJS-ng（JS/TS）**，同时在 Manifest `runtime` 枚举与 Rust `SandboxRuntime` trait 中预留 **`wasm`（Extism / Wasmtime）** 扩展位供后续重型计算按需挂载。

**两条执行路径**　受控插件读取只读 IR，由宿主生成预览、校验并执行已确认的 `MutationOps`。原生 SKILL、Tcl 和进程按完整用户权限代码管理，单独授权。两条路径共用命令入口、调度、审计和恢复记录，提供不同等级的保证。

**阅读索引**　[包与权限](#3-包格式与-manifest-v1) · [安装和执行](#4-运行时架构named-pipe-传输与本地-mcp-gateway) · [EDA 写入与恢复](#5-标准化-eda-ir-与宿主写入) · [界面与 Hook](#6-前端架构表单hook-与-webui) · [市场与供应链](#8-市场供应链与企业治理) · [SDK](#9-面向-ai-开发的-sdk-与工具链) · [验收](#11-分阶段路线图与验收) · [待决事项](#12-决策状态) · [复核依据](#13-复核依据与适用范围)

---

## 0. 核心架构原则

| # | 原则 | 落地规则 | 验收重点 |
| :-- | :-- | :-- | :-- |
| 1 | **资产先行** | 配色、受限 ENV 快捷键、板厂预设、QA 阈值、BOM 映射均按槽位校验 | 安装只注册，应用前显示差异。含命令或公式语义的数据单独分级 |
| 2 | **薄采集 + 标准 IR + 薄落盘** | 宿主维护版本化 Board/Schematic IR。TypeScript 编译为 JS，Rust 可编译为 WASM，沙箱计算报表或操作提案 | 以 80% 常用插件无需直接写 SKILL/Tcl 为长期目标，按实际样例统计覆盖率 |
| 3 | **Plan → Preview → Apply** | 宿主冻结变更集并生成预览，用户确认后再次验证对象和权限，只执行该变更集 | 切板、重开、属性冲突、插件换版后旧计划失效。原生函数自报的 Plan 仅供参考 |
| 4 | **三种扩展原语** | Asset、Hook、Surface 独立组合，命令提供可调用行为 | ERP/PLM 查询可通过 `enrich:capture.hoverCard` 返回结构化卡片 |
| 5 | **内置即插件** | 重型 Rust 工作台保留在核心。新增中轻量工具优先作为第一方内置插件，共用 `CommandInvoker` | 脚本和预设可独立签发更新，减少整包 NSIS 分发及杀软误报影响 |
| 6 | **分层通信** | Rust ↔ Go 使用 Named Pipe v2，Go ↔ EDA 沿用 stdio 下发 ASCII 请求句柄 | 鉴别端点、分离命令类型、限制载荷、拒绝重放。旧桥接按能力降级 |
| 7 | **按操作承诺恢复能力** | Allegro 快照在 Undo 命令之外完成，随后重建对象引用。Capture 单独验证内存恢复和部分成功处理 | 区分失败回滚、用户撤销、备份恢复和结果未知 |
| 8 | **权限与信任分开** | 受控沙箱无直接 OS IO，WebUI 隔离并受宿主代理约束，所有原生脚本明确提示完整权限 | 发布者认证、源码可见性和签名均不能替代运行时控制 |
| 9 | **AI 优先的 SDK** | 共享 Schema、`bfpm --json`、多 Agent 模板、SPB 参数矩阵和 Capture DBO 托管迭代器 | 离线 fixture、Mock 和实机回归分开出报告 |
| 10 | **企业策略和可诊断性** | 公共双源、企业 HTTPS/UNC/离线源、只读 IT 策略、`requiresCapabilities`、可预览的脱敏诊断 | 能关闭公共源与外发，能标识来源、吊销具体版本和安全恢复 |

---

## 1. 可参考的同类项目

延续 v5 的调研记录，以下比较用于解释设计取舍。第三方产品的版本计划不作为 BoomFlow 的兼容承诺。

### 1.1 EDA 领域对标

| 项目 | 机制要点 | BoomFlow 可借鉴 | 不要照搬 |
| :-- | :-- | :-- | :-- |
| **KiCad PCM**（KiCad 6+） | `repository.json` → `packages.json` → ZIP。版本级 `download_sha256`、`kicad_version`/`max`、`status`。`plugin`/`library`/`colortheme` 分类。支持自定义源 | 目录索引结构、版本兼容上下限、资产与代码包并列、第三方仓库 | 早期缺数字签名，重度依赖人工 MR 审核 |
| **KiCad 9+ IPC API**（protobuf + NNG） | 放弃脆弱的进程内 SWIG 绑定，迁移为进程外稳定 IPC 协议（SWIG 计划在 KiCad 11 移除） | 坚定走稳定结构化协议（Board/Schematic IR + `PLUGIN_CALL`）与 Capture DBO 托管封装 | KiCad 自控宿主源码，BoomFlow 无法修改 Allegro 二进制 |
| **嘉立创 EDA 专业版扩展广场** | `extension.json` + TS SDK (`pro-api-types`) + `.eext` 本地导入 + 「允许外部交互」开关 + 1:1 图标/README 上架规范 | 国内工程师最熟悉的心智模型与上架体验 | Web 编辑器天然有浏览器沙箱，SKILL/Tcl 没有 |
| **Cadence OrCAD Capture Marketplace** | Capture 内直达，以 Tcl App 为主并挂载至 Accessories 菜单 | 证明 Cadence 用户认可应用市场形态，支持迁移存量 Tcl 工具 | 强绑定账号、生态封闭、未覆盖 Allegro 高频场景 |

### 1.2 生态治理与安全技术参考

| 参考项 | 核心借鉴 |
| :-- | :-- |
| **Blender Extensions (4.2+)** | 权限声明附单句理由。远程仓库 + 离线目录仓库。全局「允许联网」开关 |
| **思源集市 / Raycast Store** | GitHub 目录 + 国内 CDN 镜像（对齐 `ota.flow.boooom.cn` 双源）。官方隔离 CI 从固定 commit 构建产物。固定 UI 组件集确保一致体验 |
| **Obsidian** | 首版审核排队和后续作者直传产物的风险值得评估。BoomFlow 按风险分级准入，每版独立构建和验证 |
| **VS Code / Open VSX / Grafana** | 声明式贡献点、懒激活、安全模式、企业只读策略文件、签名信任分级、远程吊销 |
| **Figma / Tauri v2 / Extism / TUF / minisign** | 不透明源 `iframe` + `postMessage`。自定义协议按请求注入 CSP。Rust 内嵌 WASM/QuickJS 沙箱。TUF 的信任根、版本、过期和快照约束，结合现有 `minisign` 验签经验 |

---

## 2. 扩展原语、插件分层与「内置即插件」收敛

### 2.1 三种正交扩展原语（取代碎片化 `contrib.*`）

每个内置工具都可以注册数据槽位、调用 Hook 或提供界面，共用下列三类契约。

| 原语 | 职责 | 典型场景 |
| :-- | :-- | :-- |
| **Asset（数据资产）** | 向宿主 `AssetRegistry<Slot>` 注入只读 JSON 预设 | 配色 (`colorTheme`)、ENV 快捷键 (`envShortcuts`)、Gerber 板厂预设 (`fabPreset`)、Design QA 阈值 (`qaProfile`)、BOM 映射 (`bomTemplate`) |
| **Hook（管线与增强钩子）** | 借鉴 Vite/Rollup 的标准入参出参钩子（`before:*` / `after:*` / `enrich:*` / `check:*`） | `check:design_qa` 自定义体检规则。`before:gerber.export` 导出前校验。`enrich:capture.hoverCard` 输入 `{ mpn, footprint, value }` 返回结构化键值块 `[{ label, value, badge, link }]` 由宿主原生 shadcn 渲染（企业 ERP/PLM 查料**零前端代码**接入悬浮窗） |
| **Surface（UI 呈现面）** | 声明同一逻辑的挂载形态 | `tool-page`（首页独立工具页）、`slot`（嵌入现有工作台侧栏/悬浮窗）、`headless`（仅命令/快捷键/MCP，无界面） |

### 2.2 包、命令与风险分级

`kind` 在 v5 同时描述代码、表单和展示方式，容易造成同一插件在不同界面得到不同风险提示。Manifest v1 将这些维度拆开，分类标签由宿主派生。

| 维度 | 定义位置 | 可选值与含义 |
| :-- | :-- | :-- |
| Runtime | 每个命令的 `runtime` | `none`（纯宿主声明式动作）、`wasm`、`quickjs`、`skill`、`tcl`、`process` |
| Surface | `contributes.surfaces[]` | `tool-page` / `slot` / `headless` 决定位置。`renderer` 取 `declarative` / `webui` / `none`，决定渲染方式 |
| Contribution | `contributes` | `assets`、`hooks`、`surfaces` 组合使用。`commands` 是调用目标，菜单、快捷键、Hook 和视图只引用已声明的命令 |
| Host | 每个命令的 `host` | `allegro`、`capture`、`standalone`。跨宿主比较显式选择两个只读快照，v1 不提供跨宿主原子写 |
| Trust | 受信目录与本地策略 | Official、Verified、Community、Local、Private。包内自报的徽章无效 |

| 兼容 v5 的展示标签 | 运行边界与离线测试 | 公共市场开放条件 |
| :-- | :-- | :-- |
| `asset.*` | 受限 JSON，按槽位校验，无插件代码。可离线验证 | P1，仅通过对应数据契约的包可自动上架 |
| `logic.sandbox` | **首选 QuickJS-ng（JS/TS）**，架构预留 Extism/WASM 接口。按授权读取 IR，输出 `MutationOps[]`、报表或 Hook 结果。可用 fixture 离线测试 | P2，须通过资源限制、宿主调用白名单及输出验证，免人工审核自动上架 |
| `tool.declarative` | 宿主渲染表单，实际风险取决于绑定命令。离线可测表单与沙箱逻辑 | P2 开放受控命令，原生绑定按完整权限红标提示 |
| `script.skill` / `script.tcl` | 在 EDA 内具有宿主进程权限。Tcl 可 mock，SKILL 行为需 `--live` | **自动检查通过即上架 Community（免人工审核）**，强制展示完整权限红标，企业可禁用；可选 Verified 人工审核待生态做大后启用 |
| 原生进程、加密脚本 | 进程具有相应用户权限，闭源部分无法充分检查。仅在隔离测试环境验证 | 自动检查通过即上架 Community（免人工审核），强制「闭源/不透明 + 最高权限」红标与首次运行单独确认，企业可禁用 |
| `tool.webui` | 隔离 iframe + `@boomflow/sdk`。Mock Host 可离线测试，隔离能力需 WebView2 实测 | P4，按 UI 与所绑定命令的最高风险标示准入 |

**风险按实际能力合并。** 安装器检查清单、所有入口、**构建期传递依赖（v1 无运行期插件间依赖）**和包内文件。混合包整体显示最高风险，命令页另列该命令用到的能力。未声明的可执行内容、无法识别的入口或资产中夹带代码应拒绝安装。运行时和风险等级由宿主核定，不能由作者指定。包升级增加原生入口、变更执行边界或扩大自动触发范围时，均须重新授权。

### 2.3 非侵入资产契约与现有工具收敛

安装仅向 `AssetRegistry<Slot>` 注册带来源、版本和内容摘要的只读预设。用户选择后，宿主展示新旧值、作用域、覆盖项及恢复方法，再由对应内置工具应用。引用精确到资产版本，升级不静默改动已应用配置。卸载前提供「拷贝为本地预设」或「切回默认」，并说明已经写入设计或 ENV 的变化是否仍保留。

| 槽位 | 允许内容 | 应用边界 |
| :-- | :-- | :-- |
| `colorTheme` | 已知图层、颜色、显示属性 | 预览影响图层，不自动覆盖当前 `.brd` |
| `envShortcuts` | 键位、修饰键、宿主审核过的 `commandId` 与受限参数 | 宿主映射到命令，检查冲突、保留键、会话或 `pcbenv/env` 作用域，写盘前备份。原始命令串与组合脚本移出纯资产通道 |
| `fabPreset` | 已知 Gerber 参数、枚举、命名占位符 | 导出目录由用户选择，禁止任意路径和后处理程序 |
| `qaProfile` | 已注册检查项、带单位阈值、严重性 | 校验量纲、取值范围，不允许嵌入脚本，企业强制规则不可被降级 |
| `bomTemplate` | 字段映射、排列、受限格式化规则 | 公式、宏和外部引用不纳入纯资产。导出时按目标格式安全写入文本 |

现有 [ENV 模板应用](../../Frontend/src-tauri/src/env_shortcut.rs#L2425) 会下发命令字符串。市场导入须先经过受限转换，不能直接把不受信任的模板交给本地自定义命令入口。

- **本地自定义 SKILL**　保留 [custom_skill.rs](../../Frontend/src-tauri/src/custom_skill.rs) 的导入、临时运行和虚拟表单，增加导出 `script.skill` 草稿 `.bfpkg`。与 `extension_runtime` 共用 `skill_host.il`，草稿另走完整安装校验。
- **第一方内置插件**　`sch_diff`、`footprint_hub`、`silk-core`、`ibom` 等重型 Rust 引擎留核心。新增中轻量工具共用命令总线，独立更新脚本和预设，减少因小修复重推 NSIS `.exe` 触发 `os error 225/226` 的机会。热更新遵守 §4.1 的会话版本锁。
- **原生与闭源**　`.exe`、`.dll`、`.bat`、`.ps1`、Tcl `load` 必须声明 `process`。`.ile`、`.cxt` 等加密脚本和不可审计二进制额外标记「内容不透明」。所有原生代码首次加载前弹出完整权限告警，企业可按运行时或透明度单独封禁。版本化目录保留仍被 DLL 占用的旧版本。

---

## 3. 包格式与 Manifest v1

### 3.1 目录结构（`.bfpkg` = ZIP）

下图展示可选目录的并集，实际包只包含所需内容。示例名称取自 §3.2。

```text
acme.teardrop-1.2.0.bfpkg
├─ boomflow-plugin.json        # 必需的插件清单
├─ README.md / CHANGELOG.md / LICENSE
├─ icon.png                    # 1:1，≥128px
├─ locales/zh.json, en.json    # 动态挂载到 i18next 的 plugin:<id> 命名空间
├─ logic/index.js | *.wasm     # 沙箱逻辑层（quickjs / wasm，P2）
├─ skill/*.il | *.ils          # Allegro 原生脚本（纯 ASCII）
├─ tcl/*.tcl                   # Capture 原生脚本（纯 ASCII，必须包在 namespace 内）
├─ forms/*.form.json           # 声明式表单与受限 visibleWhen 条件（P2）
├─ schemas/*.params.json       # 命令参数 JSON Schema（驱动 UI 校验 / Rust 校验 / MCP）
├─ ui/                         # WebUI 编译产物（仅此目录可被 bfplugin:// 服务，P4）
└─ assets/*.json               # 数据资产（asset.*）
```

### 3.2 Manifest 示例

保留 v5 的泪滴管理示例，展示声明式表单绑定原生 SKILL 的情形。执行模式统一收敛为两档：**`managed`**（宿主托管 `Plan → Preview → Apply`）与 **`native`**（原生脚本拥有完整权限，交互与预览自理，不提供受控保证，禁止无人值守调用）。版本号、域名和能力名用于说明候选契约，不表示相关 SDK 已发布。

```json
{
  "$schema": "https://flow.boooom.cn/schemas/plugin/v1.json",
  "id": "acme.teardrop",
  "version": "1.2.0",
  "publisher": "acme",
  "displayName": { "zh": "泪滴管理", "en": "Teardrop Manager" },
  "description": { "zh": "一键预览并添加/移除泪滴，支持按网络过滤", "en": "Preview and add/remove teardrops by net" },
  "license": "MIT",
  "repository": "https://github.com/acme/boomflow-teardrop",
  "engines": {
    "boomflow": ">=0.4.0",
    "pluginApi": 1,
    "allegro": ">=16.6 <=25.1",
    "capture": null
  },
  "requiresCapabilities": [
    "allegro.native.skill",
    "allegro.tx_undo",
    "allegro.snapshot"
  ],
  "activation": ["onTool", "onCommand:acme_teardrop_add"],
  "permissions": {
    "allegro.read":  "读取当前板卡叠层、网络与焊盘",
    "allegro.write": "在当前设计中添加或移除泪滴",
    "fs.write":      { "reason": "导出变更报告", "scope": ["$designDir", "$pluginData"] },
    "network":       false,
    "clipboard":     false,
    "process":       false
  },
  "contributes": {
    "surfaces": [{
      "type": "tool-page",
      "id": "main",
      "icon": "droplet",
      "category": "allegro",
      "workflowGroup": "route",
      "searchAliases": "td leidi 泪滴",
      "layout": { "flexFill": false },
      "renderer": "declarative",
      "form": "forms/main.form.json",
      "command": "acme_teardrop_add"
    }],
    "commands": [{
      "id": "acme_teardrop_add",
      "host": "allegro",
      "runtime": "skill",
      "entry": "skill/teardrop.il",
      "execution": "native",
      "permissions": ["allegro.read", "allegro.write", "fs.write"],
      "function": "acme_teardrop_apply",
      "params": "schemas/add.params.json",
      "transaction": "interactive_undo",
      "backup": "onFirstWrite",
      "timeoutMs": 30000,
      "nativeCommand": "bf_acme_teardrop",
      "mcp": { "expose": false, "requiresConfirm": true }
    }],
    "hooks": [],
    "assets": [],
    "allegroMenus": [{ "path": "BoomFlow/Route", "command": "acme_teardrop_add" }]
  }
}
```

主力开发路径使用下列受控命令（**首选 `quickjs`**，同时预留 `wasm` 接口）。此处为另一个包的命令片段，包级 `requiresCapabilities` 应包含 `allegro.ir.v1`、`allegro.tx_undo`、`allegro.snapshot`、`command.plan_apply` 及 `ops.moveRefdes.v1`。

```json
{
  "id": "acme_refdes_align",
  "host": "allegro",
  "runtime": "quickjs",
  "entry": "logic/index.js",
  "execution": "managed",
  "permissions": ["allegro.read", "allegro.write"],
  "params": "schemas/align.params.json",
  "ir": ["designMeta", "components", "selection"],
  "operations": ["moveRefdes.v1"],
  "transaction": "interactive_undo",
  "backup": "onFirstWrite",
  "timeoutMs": 30000,
  "mcp": { "expose": false, "requiresConfirm": true }
}
```

受控入口仅计算提案。`apply` 由宿主负责，禁止受控命令声明任意 `applyFunction`。包级 `permissions` 给出上限和理由，每条命令列出子集。只读命令不得声明写操作。原生命令中的 `false` 是作者承诺，`transaction` 与 `backup` 描述所请求的宿主能力，界面须标明保证范围。

### 3.3 身份、兼容性和授权规则

1. **来源和身份**　`sourceId` 绑定信任根，同一公共目录的主站与镜像共享身份。`publisher` 是可读短名，公共源绑定不可变 GitHub 数字 `user_id` 或经授权的组织身份。私有源使用企业签发的主体 ID。安装记录固定 `sourceId + publisherId + pluginId + version + packageDigest`，同源同版本禁止换包。不同来源同名包不得覆盖或继承授权，切源和所有权转移须单独审核、重新确认。执行协议中的 `pluginDigest` 与安装记录的 `packageDigest` 指向同一制品。
2. **唯一键**　ID 按受限小写 ASCII 与长度约束规范化。注册项使用带来源和插件身份的全限定名。`nativeCommand` 必须以 `bf_<publisher>_` 开头，检查实际命令表、核心保留名（如 `move`、`route`、`delete`）及插件冲突。短别名由用户绑定，经过同样校验。拒绝重复键、名称折叠冲突和未声明的入口。
3. **能力协商**　`engines` 约束 BoomFlow、Plugin API 和适用 EDA 版本。`requiresCapabilities` 是包级硬条件，命令可再收紧。宿主按实际会话报告版本、补丁、许可证和已验证能力，如 `form.pick_in_canvas`。不满足时只展示缺失项与原因，不能静默改为原生执行。市场筛选结果不替代调用前检查。
4. **有效权限**　受控命令取包声明、命令子集、用户授权、项目策略、IT 策略和当前能力的交集，默认拒绝。`fs.write` 只可通过宿主在授权范围（如 `$designDir` / `$pluginData`）办理，覆盖文件另确认。联网采用协议、目的主机、端口、用途限制。读取设计、对外发送、MCP 可见性分别授权。
5. **重新授权**　新增权限、扩大目录或网络范围、增加自动 Hook、MCP 暴露、增加原生入口、切换运行时、来源或风险升高时，新版进入 `PendingConsent`。原生代码的制品摘要变化需要再次确认，受管设备可按 IT 预批准的精确摘要激活。用户拒绝时保留候选版的停用状态。禁止回退到已吊销版本。
6. **配置与兼容**　`configSchema`、`dataVersion` 独立于代码版本，配置需默认值、校验和迁移声明。密钥交由宿主凭据存储，包内只引用句柄。v1 只依赖宿主能力，禁止直接加载其他插件目录或调用其私有函数。破坏性接口更改提升 API 主版本，至少保留一个已公告的稳定迁移周期，并提供 `bfpm migrate`。紧急安全停用例外需给出原因。
7. **v5 草稿迁移**　`bfpm migrate` 将 `kind` 拆成命令运行时和渲染器。缺少运行时、写入方式或权限范围的草稿要求作者补全，不能推断成低风险。新增字段、Schema 引用和入口路径均由 CLI 与宿主共享校验，禁用远程 Schema 解析。

---

## 4. 运行时架构、Named Pipe 传输与本地 MCP Gateway

`extension_runtime` 接入现有 [RuntimeRegistry](../../Frontend/src-tauri/src/runtime.rs#L55) 的启动与有界关闭流程。三个模块分别管理安装、执行和 EDA 状态。安装器不持有 EDA 写入权，沙箱不持有桥接句柄，前端不传递可执行表达式。

```mermaid
flowchart TB
    subgraph Entry["调用入口"]
        UI["React · ToolRegistry · 表单 · 市场 · Plan 预览"]
        WEB["隔离 iframe + SDK"]
        CLI["bfpm / 第一方工具 / 菜单与快捷键"]
        AI["Claude Code / Cursor / Antigravity"]
        MCP["Local MCP Gateway + stdio proxy"]
    end
    subgraph Manager["Plugin Manager · Rust"]
        REG["Registry / Installer / Update / Rollback"]
        TRUST["来源、签名、吊销、用户与 IT 策略"]
        PROTO["bfplugin 静态资源服务"]
    end
    subgraph Runtime["Execution Runtime · Rust"]
        INV["CommandInvoker"]
        AUTH["PermissionBroker + Schema"]
        SESSION["Session Manager + Hook Scheduler"]
        SBX["QuickJS / Extism WASM"]
        DIAG["审计、诊断与崩溃关联"]
    end
    subgraph EDA["EDA Core"]
        IR["带版本的 IR Service"]
        MUT["MutationEngine + 宿主预览与确认"]
        CHECK["PermissionBroker 提交前复核"]
        TX["Transaction Manager + RecoveryJournal"]
        AD["Host Adapters / Request Drop-box"]
    end
    subgraph Bridge["Go Bridge · 每个 EDA 实例"]
        PIPE["Named Pipe v2 / v1 只做兼容探测"]
        ALG["Allegro SKILL · 调度、Undo 与 Applier"]
        CAP["Capture Tcl · DBO 作用域与 Applier"]
    end
    AI --> MCP --> INV
    UI --> INV
    CLI --> INV
    WEB -->|"受限 RPC"| INV
    PROTO --> WEB
    UI -->|"安装与管理"| REG
    REG --> TRUST
    REG --> PROTO
    INV --> AUTH
    AUTH --> TRUST
    AUTH --> SESSION
    SESSION --> IR
    IR -->|"授权投影"| SBX
    SBX -->|"操作提案"| MUT
    SBX -->|"报表、Hook 结果"| OUT["输出校验与外发授权"]
    SESSION -->|"受控内置动作"| MUT
    MUT -->|"已确认的冻结操作"| CHECK
    TRUST -->|"当前策略与吊销状态"| CHECK
    CHECK -->|"复核通过"| TX
    SESSION -->|"原生完整权限确认后"| TX
    TX --> AD
    IR -->|"只读采集"| AD
    AD <-->|"认证连接 + 请求句柄"| PIPE
    PIPE <-->|"stdio"| ALG
    PIPE <-->|"stdio"| CAP
    INV --> DIAG
    TX --> DIAG
```

### 4.1 安装生命周期与会话状态

**持久化层。** `plugins-state.json` 记录期望状态、当前版本、候选版本和授权引用。`plugins-lock.json` 固定来源、发布者、版本、摘要、文件清单和签名依据。安装状态按版本区分，避免单个 `Enabled` 同时代表新旧两个版本。两个文件通过同一代次和提交记录关联，进程重启后只读取最后一次完整提交。

```mermaid
stateDiagram-v2
    [*] --> Staging: 安装或升级
    Staging --> Installed: 验签、安全解压、验证清单
    Staging --> Rejected: 校验失败
    Rejected --> [*]
    Installed --> PendingConsent: 需要授权
    Installed --> Activating: 已有有效授权
    PendingConsent --> Activating: 确认
    PendingConsent --> Disabled: 拒绝
    Activating --> Enabled: 数据迁移、健康检查、原子切换
    Activating --> RolledBack: 失败，恢复可用旧版或停用
    Enabled --> Suspended: 暂停或策略变化
    Suspended --> Enabled: 再验证通过
    Enabled --> Disabled: 停用
    Disabled --> Installed: 请求重启用
    Enabled --> Revoked: 吊销
    PendingConsent --> Revoked: 吊销
    Disabled --> Revoked: 吊销
    Disabled --> Uninstalled: 清理或保留数据
    Revoked --> Uninstalled: 清理并保留吊销记录
    Uninstalled --> [*]
```

吊销优先于所有状态，包括图中未逐一绘出的暂存、激活和回滚阶段。发现吊销立即阻止新加载和新调用，撤销计划、RPC、Hook 与排队请求。进行中的写操作按 §4.4 确认最终结果。无法卸载的原生代码提示重启 EDA，不能仅靠移除菜单宣称已释放。

**安装与升级的提交顺序**

1. 按插件身份加互斥锁。在同卷暂存目录下载，验证签名、摘要、解压边界、完整文件列表和能力差异，不执行包内安装脚本。
2. 记录候选版本，保留当前可用版本。需要授权时暂停候选版。旧版仅在仍获授权且未被吊销时可用。
3. 停止接收相关写入，等待旧任务结束。复制配置及数据到新代次，执行受限迁移并验证。禁止旧版和新版同时写同一数据代次。无法隔离时推迟到旧会话退出。
4. 持久化切换意图，完成健康检查后原子切换活动代次，随后提交完成记录。中途断电按日志选择完整旧代或完整新代。迁移失败恢复旧配置和数据，首次安装失败则保持停用。
5. 若新版本已产生用户数据，回退前校验向下兼容或恢复对应数据副本，保留新数据供用户导出。卸载先撤销路由、处理资产引用，待所有文件与会话引用释放后回收代码目录。

**会话层。** 会话 ID 绑定宿主类型、桥接实例和本次连接代次，不依赖端口或 PID 单独判定身份。每个 EDA 实例维护独立的插件版本、注册代次、队列和交互占用。会话固定已加载的制品摘要，升级不得在同一进程中混用两版符号。每次设计打开另分配 `documentEpoch`，同一路径重新打开也换代。Capture 的多个 DSN 和层次化页面独立定位。

```mermaid
stateDiagram-v2
    [*] --> SessionUnloaded
    SessionUnloaded --> SessionLoaded: 验证授权、摘要、版本与能力，注册
    SessionLoaded --> SessionInflight: 命令或交互开始
    SessionInflight --> SessionLoaded: 已确认结束
    SessionInflight --> SessionBlocked: 写入结果未知
    SessionBlocked --> SessionLoaded: 对账并重新采集
    SessionLoaded --> SessionUnloaded: 可完整释放
    SessionLoaded --> SessionPendingRestart: 原生符号、回调或 DLL 残留
    SessionPendingRestart --> [*]: 宿主退出
```

重连时先对账，再重新发现已加载版本。仅在实例、设计和授权重新确认后重放**注册**，绝不自动重放写请求。单实例自动选择与 [Capture 活动设计回退](../../Frontend/src-tauri/src/bridge.rs#L681) 只可用于新请求的目标选择，不得替换既有计划的目标。

### 4.2 Windows Named Pipe v2 与 Request Drop-box

#### 4.2.1 发现、身份和兼容

- **传输范围**　保持 SKILL/Tcl ↔ Go 的 stdio。Rust ↔ `boomflow_bridge_server.exe` 改用 `\\.\pipe\boomflow-<USER_SID>-allegro-<pid>` 或 `...-capture-<pid>`，通过受保护的会话发现记录定位端点，避免常规遍历 15 个 TCP 端口。记录含协议版本、安装身份、进程创建代次、实例 ID、能力和有效期，不含长期凭据。
- **访问控制与多路复用**　创建时指定最小权限 DACL，限制到预期登录会话，显式使用 `PIPE_REJECT_REMOTE_CLIENTS`。**Rust ↔ 每个 Go Bridge 实例收敛为单条全双工多路复用长连接**（同一管道按帧复用请求、响应与 `EVENT:` 推送；若服务端同时接受多个本地控制连接，则**仅第 1 个监听实例使用 `FILE_FLAG_FIRST_PIPE_INSTANCE`** 防抢注，后续 accept 实例不传该标志，避免 `BridgeEventHub` 占用后命令连接报 `ERROR_PIPE_BUSY`）。客户端只授必要的读写权限，不授管道实例创建权。参考 [Microsoft 管道安全](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights) 与 [CreateNamedPipe](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createnamedpipea)。
- **端点鉴别**　双方核对实际对端进程、启动代次、安装来源与预期会话，建立短期会话绑定并协商协议版本。安装版、便携版、开发版分别管理发现和授权。跨安装连接需要显式配对。发现记录、PID、同一 SID 或知道管道名称均不足以证明身份。无法确认时拒绝命令。已在同权限 EDA 进程内运行的原生代码属于受信任边界之内，不能靠管道隔离。
- **兼容期**　仅用轻量 TCP 探测发现尚未重启的 `legacy-v1`，提示「重新部署桥接并重启 EDA」。旧版不接收插件请求。确需现有内置工具或获准的 `boomflow-cadence-mcp` 临时使用旧协议时，显式启用受限回退。沿用用户级发现约定，以受保护且按安装隔离的 `--hmac-key-file` 传递密钥文件位置，不传明文密钥。v2 鉴别失败不得自动降级。

#### 4.2.2 双向载荷与编码

[现有 16.6 分片逻辑](../../Cadence/allegro/boomflow_bridge.il#L518) 针对 SKILL 发送方向的 4 KB 限制，按不超过 2 KB 的片段发送响应。该证据不能推导出双向通道具有完全相同的限制。新协议避免将 32 KB Base64、中文板名或参数拼接到表达式。

1. Rust 完成命令、权限、Schema 和大小校验，在受保护的 ASCII 会话目录内独占创建临时文件，写入并原子发布 `req_<uuid>.json`。字段含 `protocolVersion`、`requestId`、`sessionId`、`documentEpoch`、`expectedDesign`、插件身份与摘要、`commandId`、`argsJson`、`deadlineMs`。写入另带 `operationId` 和受控计划引用。
2. Go 与 EDA 明确区分 `BUILTIN:` 与 `PLUGIN:`。插件仅下发固定格式短句柄，例如 `PLUGIN:req_550e8400e29b41d4a716446655440000`，保持约 60 字节以内。EDA 解析后调用固定分派器，等价于 `boomflow_plugin_dispatch("req_550e8400e29b41d4a716446655440000")`。禁止将帧或文件内容传给 `evalstring` / `eval`，禁止调用方自选通道、函数名、`progn`、`load` 或路径。白名单异常一律拒绝，不继承[旧桥接异常放行逻辑](../../Cadence/allegro/boomflow_bridge.il#L851)。
3. 会话双方按约定目录和句柄派生位置，取消标志同理。Rust 写入同目录临时文件、关闭写句柄后通过原子重命名发布为 `req_<uuid>.json`（存于仅当前用户 SID 可写目录，**不跨进程长期持有非共享文件锁句柄**，避免在企业透明加密 DLP 驱动下触发 `ERROR_SHARING_VIOLATION (32)`）；收到 EDA 消费回执后由 Rust 删除。Go 仅转发已认证会话登记的句柄。EDA 将文件一次读入有界缓冲区，校验句柄与 `requestId`、实例与文档代次、时限及一次性领取状态，解析和执行只使用该缓冲区。禁止先验摘要后重新打开可变文件。权限、路径和竞态控制见 §5.5。
4. 线格式固定 UTF-8 JSON。现有 [Rust 多编码解析](../../Frontend/src-tauri/src/util.rs#L637) 处理 EDA 导出，不能替代 SKILL/Tcl 的入站解析器。两端实现受限、可测试的结构化读取，拒绝重复键、未知类型、过深嵌套、非法编码和越界数值。旧版 SKILL 需要显式校验 Unicode 与系统代码页无损往返，无法表示时返回 `ENCODING_UNSUPPORTED`，不得替换字符后继续写。测试覆盖 `主板_V2.brd`、DBCS 尾字节 `0x5C`、转义、数组和嵌套对象。
5. 小响应与进度走有界帧 / `EVENT:`，大 IR 或结果用同样受控的响应文件或分页。握手公布请求、响应、解码后体积和条目上限，超过时分批读取或拒绝，不能静默拆分原子写。收到消费确认后删除临时数据，崩溃遗留按会话租期清理。恢复日志独立保存，不以请求文件是否存在判断提交结果。

### 4.3 外部 AI 接入层 Local MCP Gateway

托盘常驻 `BoomFlow.exe` 提供本地网关。随包提供轻量 `boomflow-mcp-proxy.exe`，由 Claude Code / Cursor / Antigravity 以 stdio 启动，转发到专用 Named Pipe，避免 GUI 单实例锁。可选 Streamable HTTP 默认关闭，仅监听 `127.0.0.1`，使用每客户端可轮换、可撤销的随机 Bearer Token。校验每个请求的 Host 和 Origin，存在且非法的 Origin 返回 HTTP 403。缺少 Origin 的本地客户端仍须通过认证和配对。遵循 [MCP 传输安全要求](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。

| 决策 | 宿主规则 |
| :-- | :-- |
| 能否发现工具 | `mcp.expose` 缺省或为 `false` 时不公布。显式允许后，Official / Verified 可在已授权客户端默认列出受控工具，Community 仍默认关闭，用户需在插件卡片显式开启。列表变化、禁用、撤权实时同步 |
| 能否读取或外发 | 分离 `allegro.read` / `capture.read`、`mcp.invoke`、`mcp.export` 和插件自身网络权限。按客户端、项目、命令、字段、有效期授权。未授权外发时不返回任何设计内容。已授权时默认只给批准的摘要，位号、网络名、BOM、MPN、路径和原图另行授权 |
| 能否免确认 Plan | 仅已授权的受控只读计算可免交互。预览高亮由宿主单独渲染。原生 `planFunction` 不能免确认。`run_in_allegro` 仅限单独授权的本地开发会话和测试副本，不向生产网关导出 |
| 能否写入 | v1 只允许对受控写入发起 Apply。宿主强制确认，插件的 `requiresConfirm: false` 无法放宽策略。展示客户端、目标设计、精确变更、外发范围与恢复级别，确认绑定一次性计划。无人值守或无法呈现确认时拒绝 |
| 如何返回结果 | 清洗工具描述、限制返回字段和大小，标注 `[Untrusted Plugin Output]`。该标注仅提示来源，不构成提示词注入防线。输出不能直接触发工具链、授权或确认 |

### 4.4 请求、写入与结果对账

`requestId` 对应一次通信，`operationId` 对应一次逻辑写入，`planId` 对应用户审阅的冻结计划。重连查询沿用原 `operationId`。同一操作 ID 绑定同一调用主体、目标、版本和内容摘要，复用 ID 但内容不同返回 `IDEMPOTENCY_CONFLICT`。

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Dropped: 过期、目标变化、撤权或取消
    Queued --> Running: 独占执行并记录开始
    Running --> Committing: 校验通过
    Running --> RolledBack: 确认已撤销全部变更
    Running --> Failed: 确认无写入
    Running --> Partial: 已知部分生效
    Running --> Unknown: 失联或结果无法证明
    Committing --> Committed: 获得提交依据
    Committing --> Partial: 已知部分生效
    Committing --> Unknown: 缺少提交依据
    Unknown --> Committed: 对账确认
    Unknown --> RolledBack: 对账确认未生效或已恢复
    Unknown --> Partial: 对账确认变化范围
```

- **执行前**　对同一 EDA 实例的变更和交互串行调度。持久化操作摘要、目标代次、预期前后状态、恢复引用及意图，再允许下发。同 ID 重试只返回已有状态。恢复记录保留期覆盖客户端重试期，过期 ID 不得当作新请求执行。
- **执行中**　超时、断开、取消请求与取消成功分别记录。已开始写入且无终态证据时返回 `Unknown`，暂停该实例的冲突命令。不得继承[旧 Go 超时即调度下一项](../../Native/cadence_bridge_server/main.go#L834)的行为。重连和应用重启均不得自动重试写。
- **执行后**　提供状态查询。以宿主回执、目标对象复读及恢复日志对账。`Partial` 必须列出已生效、失败及未执行项，恢复动作需单独确认。仍无法证明时保持阻塞，引导检查副本、人工核对或重启后重新采集。手工解除须记录依据并废弃旧计划。跨进程中断不承诺恰好执行一次。

---

## 5. 标准化 EDA IR 与宿主写入

### 5.1 Canonical Board / Schematic IR

IR 是不可变的、按权限裁剪的设计快照。每份快照带 `irVersion`、`snapshotId`、`sessionId`、`designIdentity`、`documentEpoch`、`designRevision`、采集精度、支持字段和完整性标志。`designRev` 是 `designRevision` 的旧称。

| 模型 | 最小字段 | 首批使用者 |
| :-- | :-- | :-- |
| Board 基础 | `designMeta`（板名、单位、精度、原点、边框）、`stackup`（顺序、厚度、正负片）、`nets`、`components`、焊盘、过孔及 `selection` | 颜色、层信息、位号与泪滴预览 |
| Board 走线 | 带网络、层、起终点的直线和圆弧、圆心与扫角、过孔跨层范围、可用的层间距离、差分对成员与约束引用 | 网络长度报告、差分对提案。平面长度与过孔垂直长度分别报告，缺失厚度不计作零 |
| Schematic | `projectMeta`、DSN、根原理图、`pages`、`parts`、位号、封装、属性及 `selection` | BOM、属性编辑、跨页定位 |
| 层次化对象 | `objectId`、`occId`、`schOccId`、`hierPath`、实例值、Occurrence 覆盖值和有效值来源 | 多通道复用子图。参照 [v0.3.23](../releases/v0.3.23.md) 与 [现有对象定位](../../Cadence/capture/tools/property_manager.tcl#L348) |

**对象身份。** `designIdentity` 由适配器根据规范路径、可用的文件标识和文档实例分配，未保存设计使用独立临时身份。重开、另存或目标不确定时切换文档代次。`objectKey` 是该设计代次内的类型化逻辑引用，含可用的稳定标识、定位信息和预期属性。裸 `dbid`、DBO 指针和临时句柄不得进入 IR、计划或日志。删除重建、身份变化或匹配不唯一时拒绝写入，不凭相同位号、坐标或文件名推断为原对象。

**缓存一致性。** 当前 [SKILL 通知](../../Cadence/allegro/boomflow_bridge.il#L937) 与 [Go 的 design.changed](../../Native/cadence_bridge_server/main.go#L753) 主要反映名称变化。同名保存、手工编辑、Undo/Redo、丢事件或同路径重开均可能绕过简单计数器。按以下规则处理。

- 实例、文档、IR 版本与字段投影分别缓存。选择集和页面使用独立上下文代次。未授权请求不能复用更宽权限的视图。
- 设计切换、保存、可观察的编辑、Undo/Redo、插件或内置写入、未知结果、桥接重连均使相应缓存失效。事件只作为失效提示。采集跨页时检测版本漂移，不能保证一致则丢弃整批重采。
- 区分可靠的宿主修订号与本地观察计数。缺乏全板原子修订号时采用**分层乐观校验**：① 修改现有实体（`moveRefdes`、`setPartProp`）按目标 `objectKey` 的 `expect` 精确字段复读校验；② 新建类操作（`createVia`、`addKeepout`、`createDiffPair`）校验父对象（网络/层）存在、冲突键唯一性及轻量板级变化指纹，不把不可判定的“全板全局无任何新增”作为硬阻塞条件。无法覆盖关键前置依赖时重采并重新规划。
- 按需采集，分页传输，对每会话的快照数、字节数、存活期设限。预览占用的快照可短期固定，超过预算明确要求重算。部分 IR 必须暴露缺失字段，禁止将缺失值作为空集合或零参与写入。

### 5.2 MutationEngine 与不可变计划

#### 5.2.1 受控操作契约

受控命令只能提出操作。`OperationSchema` 校验结构，`TargetResolver` 解析对象，`PermissionValidator` 校验授权，`PreconditionValidator` 和 `ConflictDetector` 处理状态、数量、依赖和冲突，`PreviewGenerator` 生成可审阅差异。`TransactionCoordinator` 选择 `AllegroApplier` 或 `CaptureApplier`，`RecoveryJournal` 记录结果。

每个操作版本声明目标类型、读写范围、前置条件、确定性排序、单位与取整、所需能力、最大数量、原子性、可撤销性、恢复策略和验证方法。未知操作、越权字段、重复冲突更新、无法满足的依赖、非有限数值和超预算批次在写入前整批拒绝。

| 示例操作 | 必须核对 | 效果与恢复边界 |
| :-- | :-- | :-- |
| `moveRefdes.v1` | 器件与文字对象、原位置、层、锁定状态和目标坐标 | 仅移动已确认的文字。要求目标版本通过事务与撤销测试 |
| `createVia.v1` / `addKeepout.v1` | 网络、层范围、焊盘栈、几何合法性及冲突规则 | 新建对象回执需记录可重新定位的信息。不绕过宿主约束检查 |
| `createDiffPair.v1` | 正负网络唯一性、现有关系、命名冲突和约束管理能力 | 缺少已验证的写能力时仅输出建议，不创建半对关系 |
| `setPartProp.v1` | 精确实例或 Occurrence、属性来源、旧值、只读标志 | 明确写入层级，区分原本缺失与空值，逐项复读 |
| `highlightItems.v1` | 当前文档和临时 UI 作用域 | 仅作为可清理的视图效果，不混入设计事务或改变计划目标 |

**受控 Plan 示例**（内部记录节选，外部只取得不透明引用和获准的预览字段）

```json
{
  "planId": "plan_0183",
  "sessionId": "allegro_7",
  "designIdentity": "board_42",
  "documentEpoch": 3,
  "designRevision": 97,
  "revisionSource": "observed",
  "snapshotId": "snap_91",
  "sourceId": "official-catalog",
  "publisherId": "github:12345",
  "pluginId": "acme.refdes",
  "pluginVersion": "1.2.0",
  "pluginDigest": "<package-sha256>",
  "commandId": "acme_refdes_align",
  "principal": "local-ui",
  "policyRevision": 12,
  "argsDigest": "<canonical-args-sha256>",
  "readSetDigest": "<dependencies-sha256>",
  "mutationDigest": "<ordered-ops-sha256>",
  "expiresAt": "<RFC3339>",
  "operations": [
    {
      "op": "moveRefdes.v1",
      "objectKey": "component_201/refdes_text_1",
      "expect": { "xDb": 1000, "yDb": 1200, "locked": false },
      "set": { "xDb": 1050, "yDb": 1200 }
    }
  ]
}
```

摘要与时间为格式占位符。宿主保存实际的规范化参数、依赖集和有序操作，固定规范化版本与数据库单位。摘要用于比对，不能替代受保护的计划记录和调用主体校验。

#### 5.2.2 从预览到提交的顺序

1. **Plan**　锁定目标会话与文档，采集授权 IR。沙箱输出提案后由宿主验证、规范化并冻结操作、依赖和风险信息。冻结后不再调用插件重算要执行的操作。
2. **Preview**　宿主依据冻结内容展示目标设计、插件版本、变更前后值、影响对象总数、不可撤销项、外发和备份范围。画布高亮只使用临时图层或可恢复状态。插件提供的文字说明不作为实际变更依据。
3. **确认与领取**　用户确认绑定调用者、目标、计划摘要和有效期。获得实例独占权后，重新检查授权、吊销、版本、过期、活跃命令和依赖。原子绑定 `planId → operationId`，同一凭证只能领取一次。重复请求走 §4.4 对账。
4. **事务外备份**　按 §5.3 创建并验证所需恢复点。记录逻辑选区，废弃所有临时句柄，重建对象映射与选择上下文。备份改变了业务状态、依赖或文档身份时终止本次操作，重新出 Plan 并请用户确认。
5. **提交前最后校验**　在 EDA 实际执行入口再次核对文档、依赖、权限有效性、超时和取消，禁止交互重入。仅执行宿主保存的冻结操作。无法消除校验和写入之间的目标漂移时拒绝执行。
6. **收尾**　提交前检查可验证后置条件，失败按支持范围回滚。提交后复读、更新日志、废弃 IR 并清理临时状态。不能证明结果时进入 `Unknown`，不得将提交后发生的错误报告为回滚成功。

过期、换板、目标冲突、策略变更、插件换版分别返回 `PLAN_EXPIRED`、`DESIGN_CHANGED`、`TARGET_CONFLICT`、`POLICY_CHANGED`、`PLUGIN_CHANGED`，并提供重新规划入口。原生插件可沿用预览界面，但原生函数有自行读取、修改和执行额外动作的能力，必须独立提示并确认。

### 5.3 两类宿主的备份、事务与恢复

| 保证 | Allegro | Capture |
| :-- | :-- | :-- |
| 写入前恢复点 | 事务外另存内存态，校验副作用和副本 | 需能覆盖活动 DSN 的未保存状态，单独验证 |
| 执行失败 | 仅在有效事务内回滚，核验结果 | 按操作使用已验证事务或逐项补偿，允许显式 `Partial` |
| 提交后用户 Undo | 仅已验证的交互命令及 DB 操作 | 需独立验证，不能沿用 Allegro 能力标志 |
| 文件、外部进程、远端系统 | 分开授权、分开记录结果 | 同左，均不纳入 EDA 原子性承诺 |

#### 5.3.1 Allegro

- **快照。** `onFirstWrite` 按文档打开代次维护首次写前恢复点，保存的是含未保存改动的内存态。该副本不能恢复此后所有人工编辑。高风险或不可撤销操作要求最新的单次恢复点。配置快照上限、保留期和可用空间预检，禁止覆盖原文件或仍被未决操作引用的副本。
- **API 边界。** 候选调用为 `axlSaveDesign(?design backupCopyPath ?noConfirm t ?noMru t)`，须先在目标补丁验证关键字与行为。路径须全新且与当前文件不同。`?noMru t` 控制最近文件列表，`?noConfirm t` 涉及覆盖确认，`?mode "nocheck"` 会跳过数据库快速检查，常规恢复点不使用该选项。`?writeModel t` 仅在有版本依据且验证副作用后考虑。不得盲目删参重试或回退为保存原盘。
- **副作用。** SPB 17.2 手册说明 `axlSaveDesign` 会使现有 dbid 失效并清空选区。必须在 Undo 命令与数据库事务之外调用。使用操作 ID 和精确目标路径识别[内部保存触发器](../../Cadence/allegro/boomflow_bridge.il#L963)，只能抑制重复 UI 通知，不能跳过句柄和缓存失效。核对返回值、副本可读性、原文件、当前设计名、脏状态及撤销历史。无法满足恢复要求时阻止写入并说明原因。
- **原生撤销。** 仅当宿主空闲且支持时，由命令系统触发预注册跳板 `axlCmdRegister("bf_plugin_tx_exec" 'boomflow_plugin_tx_runner ?cmdType "interactive" ?undo t)`。写入段使用 `axlDBTransactionStart/Commit/Rollback`，参考 [auto_refdes.il](../../Cadence/allegro/tools/auto_refdes.il#L1677)。明确唯一事务所有者，旧脚本自管事务须单独适配，不能假设任意嵌套安全。Timer 中单独 Commit 不能作为进入全局 Ctrl+Z 栈的依据，Commit 后不得再用旧句柄回滚。
- **不承诺的效果。** Undo 命令内不保存、打开、重载数据库或调用 `axlShell`。磁盘文件、附件、外部进程和部分 UI 状态不随 Ctrl+Z 恢复。大批量变更应测量内存并设上限。实测一次撤销和重做均正确后才公布 `allegro.tx_undo`，不满足时保留只读预览。

#### 5.3.2 Capture

[已有双备份与 DboSession 校验](../../Frontend/src-tauri/src/lcsc/olb_builder.rs#L555) 用于磁盘 `.olb` 库的暂存、写锁预检和追加回滚。活动 `.dsn` 的 `bf_capture_with_backup` 需要独立实现。未验证内存快照前，要求原子恢复的命令保持禁用，不得用旧磁盘副本覆盖用户未保存修改。

- 同时绑定实际设计、根原理图、页面和 Occurrence。有效值按适用的 Occurrence 覆盖优先，保留实例值与继承来源。显式指定修改实例还是单个 Occurrence，定位失败不能切换到另一层级。
- 批量操作先预检所有目标与可写性，记录旧值、存在性、来源、预计新值及逐项回执。失败时只对仍符合预期的已应用项反向补偿，补偿后复读。不能补偿的操作预先展示部分成功风险。用户未接受该模式时拒绝执行。参考 [现有批量编辑返回值](../../Cadence/capture/tools/property_manager.tcl#L1638)。
- `::BoomFlowPlugin::withParts` / `withProps` 只向受控接口输出值对象。迭代器按作用域配对释放，借用对象不释放，手工释放仅适用于明确不受全局跟踪且由当前作用域拥有的对象。禁止插件调用 `DboTclHelper_sReleaseAllCreatedPtrs` 清理全局对象，参照 [dbo_common.tcl](../../Cadence/capture/tools/dbo_common.tcl#L47)。跨回调不保存指针，切图后重新定位。

### 5.4 单线程调度、取消与异步点选

- **队列与取消**　`deadlineMs` 定义为宿主下发的绝对截止时间（Unix 毫秒），经 Rust / Go 校验剩余预算，执行期另用单调时钟计时。排队和实际执行入口都核对过期、目标和撤权，未开始时返回 `STALE_DROPPED`。执行后按 §4.4 判定结果。
- **带外取消**　阻塞时 stdio 可能无法消费取消帧，Rust 在受保护目录写 `cancel_<requestId>.flag`，`bf_should_cancel()` 在安全检查点以 `isFile` 轮询。必要时按已验证签名调用 `axlUIWUpdate(nil)` 刷新主窗口，进度通过限频 `EVENT:` 推送。取消属于协作请求，原生脚本可能不响应。提交临界段不强杀宿主。
- **异步点选**　`start_pick` 立即返回 `picking` 及 `pickId` 并释放同步 FIFO 等待，但保留实例交互租约。禁止并发启动冲突命令。`EVENT:plugin.pick.result` 必须匹配会话、文档代次、插件、页面和 `pickId`，丢弃已取消或迟到的结果。超时、离页、右键取消、停用和切图由 `SessionScopeManager` 结束该作用域。
- **清理**　`finally` 按获得资源的逆序清理本次拥有的交互、临时高亮、选择过滤器、`axlDBCloak` 及 Application Mode，按需调用 `axlCancelEnterFun()`。不得取消用户或其他工具的命令。清理失败锁定受影响交互并提示恢复。

### 5.5 路径、完整性与卸载

| 场景 | 约束 |
| :-- | :-- |
| 便携版 | 纯 ASCII 且可写时使用 `<portable_root>/data/plugins/` 和 `data/plugin-data/`。只读目录沿用 [portable.rs](../../Frontend/src-tauri/src/portable.rs#L103) 的独立回退逻辑，隔离安装版、便携版与开发版的授权、缓存和密钥 |
| 非 ASCII 路径 | 禁用 `%PUBLIC%`。优先 `C:\ProgramData\BoomFlow\users\<USER_SID>\<installId>\`，无权限时允许用户选择如 `D:\BoomFlowData` 的纯 ASCII 目录。受信父目录逐级检查 Owner、有效 DACL 和重解析点，用户子树排除其他普通账户写入。仅 Owner 正确不足以放行 |
| 安装与加载 | 按 `plugins/<sourceId>/<id>/<version>/<digest>/` 保存不可变代码，配置、数据、请求、日志和恢复点分目录。使用受控目录句柄与最终文件身份检查，拒绝 Junction、符号链接、别名越界和可疑硬链接。加载前从已验签清单复核实际文件 SHA-256，不能只信可编辑的 lock 文件。加载期间防止文件被换名或替换，不能保证时停止加载 |
| 文件配额 | `$pluginData` 默认每插件 100 MB，按来源和插件隔离。单独限制临时文件、同期开启请求、日志与快照的总量。受控代理检查真实落盘大小。原生代码绕开代理时不承诺强制额度 |
| 卸载清理 | [hooks.nsh](../../Frontend/src-tauri/windows/hooks.nsh) 与 [install.rs](../../Frontend/src-tauri/src/install.rs) 仅回收受管理、身份已验证且无活动引用的目录。用户数据提供保留或删除选项，默认保留未决恢复材料。占用中的 DLL 延后回收，禁止跟随目录链接递归清理 |

### 5.6 原生脚本命名空间与加载

SKILL 使用 `<publisher>_<name>_` 前缀，推荐 `.ils` 闭包。Tcl 使用 `namespace eval ::BoomFlowPlugin::<publisher>_<name>`，`source` 顶层仅允许声明 `proc` / `variable`，禁止动态初始化副作用。静态检查仅为审核辅助，实际加载前就应取得完整权限同意。停用或换版时摘除路由、菜单和回调，已加载的 SKILL 符号、Tcl 扩展和 DLL 可能需要重启 EDA 才能彻底释放。

---

## 6. 前端架构、表单、Hook 与 WebUI

### 6.1 宿主注册表与声明式表单

将 [registry.ts](../../Frontend/src/features/boomflow/tools/registry.ts) 升级为内置与插件合并的响应式来源。默认 `workflowGroup: "ext"`，复用 [ToolLayoutSpec](../../Frontend/src/features/boomflow/tools/types.ts#L12) 的 `flexFill`、`fullWidth` 和 `dockedFooter`。插件按来源和版本隔离 i18next 命名空间，停用时移除路由、翻译、快捷键和订阅。每个视图包裹独立 `ErrorBoundary`，异常不影响其他页面。

宿主市场、渲染器、预览和权限弹窗遵循 [AGENTS.md](../../AGENTS.md) 的原生 shadcn/ui、主题、间距、窄屏切换和自动验证规范。实际 UI 改动须在 `Frontend` 依次通过 `npm run check:ui`、`npx tsc --noEmit`、`npm run build`。预览测试从 [STYLE_NAMES](../../Frontend/src/components/style-options.ts#L15) 与实际启用配置取值，覆盖规定的 vega、nova、lyra、maia、mira、luma，启用 rhea 时一并验证。每套测试明暗、400 px 侧栏和宽屏。

| 控件 | 支持范围 |
| :-- | :-- |
| 通用 | `text`、`number+unit`（含上下限换算）、`select`、`toggle`、`radio-card`、`file`（由宿主发放文件引用）、`table` |
| EDA | `layer-picker`、`net-picker`、`refdes-picker`、`subclass-picker`、`pick-in-canvas`、`capture-page-picker` |
| 结果 | `result-table`（校验对象后缩放高亮）、`plan-diff-card`、`log`、`key-value` |
| 条件 | `visibleWhen` / `disabledWhen` 只支持等值、包含、数值比较、`and` / `or` / `not` 等有界 JSON 谓词。拒绝循环引用、任意表达式和 `eval` |

表单隐藏或禁用不能替代后端校验。Rust 再验参数、身份、权限和当前设计。插件内容按文本渲染，链接走受限协议和用户确认。权限与提交确认始终由受信任的宿主窗口展示，不允许插件自行绘制或代为确认。

### 6.2 Hook 契约

每个 Hook 声明 `event`、`command`、`schemaVersion`、`priority`、`timeoutMs` 和所需投影。宿主决定该事件的允许动作、失败策略和上限。新启用的自动触发器需要授权。按宿主策略优先级、插件优先级、全限定名和声明顺序稳定排序，单次调用固定注册表版本。

| 类型 | 示例 | 执行与失败规则 |
| :-- | :-- | :-- |
| `before:*` | `before:gerber.export` | 顺序校验，返回通过、告警或阻止原因。强制 QA 超时或失败则阻止导出，可选检查失败明确标记，禁止静默通过 |
| `check:*` | `check:design_qa` | 在同一份快照上有限并发执行，按规则 ID 与对象去重，保留来源和最严重级别。缺失结果标为未完成 |
| `enrich:*` | `enrich:capture.hoverCard` | 输入最少字段 `{mpn, footprint, value}`，返回 `[{label, value, badge, link}]`。键按来源隔离，同名并列，超时跳过。切换元件取消旧请求，迟到结果不得更新新卡片 |
| `after:*` | 导出后的统计或通知 | 只消费最终回执，按操作 ID 去重。失败不撤销已提交设计，也不得自动重复导出 |

v1 自动 Hook 仅开放受控执行，不直接写板、调用其他插件或递归触发自身。变更建议另走 §5.2。宿主记录调用链、总时限、并发数及返回项上限，允许熔断故障插件。ERP/PLM 查料通过批准的宿主连接器，仅发送已授权字段，凭据不进入插件、IR 或日志。

### 6.3 WebUI 隔离（P4）

1. **资源和来源**　主窗口 [tauri.conf.json](../../Frontend/src-tauri/tauri.conf.json#L29) 仅对实际使用的自定义协议映射放行 `frame-src`（Windows 候选为 `http://bfplugin.localhost` / `https://bfplugin.localhost`）。逻辑地址 `bfplugin://<session_nonce>/<asset>` 在 Windows 映射为 `http://bfplugin.localhost/<session_nonce>/<asset>` 等形式。每次挂载绑定随机路径、包摘要和会话，仅服务签名清单内的 `ui/` 静态文件。随机路径只降低可猜测性，不作为唯一授权。
2. **文档策略**　iframe 仅使用 `sandbox="allow-scripts"`，按不透明源处理。Rust 为每次响应设置正确 MIME、`nosniff`、无引用来源和 CSP。以 `default-src 'none'` 起步，显式限制脚本、样式、图片、字体、媒体、Worker、子框架、对象、表单和基址。禁用直连网络 `connect-src 'none'`，不放行回环、内网、`file:`、`ipc:` 或 Tauri IPC 地址。`frame-ancestors` 只允许实际宿主源，`http://127.0.0.1:5173` 只用于独立开发构建。另由 WebView2 拦截未批准导航、新窗口、下载和权限请求。参见 [W3C CSP3](https://www.w3.org/TR/CSP3/)。
3. **CORS 与 RPC**　对 ES Module 确需跨源加载的静态资源，按最小范围设置 CORS 和必要的 `Cross-Origin-Resource-Policy: cross-origin`，不附带凭据。禁止将 `Origin: null` 视为身份。`postMessage` 同时检查 `event.source === iframeRef.current?.contentWindow`、挂载代次、一次性握手 `channelToken`、消息 Schema 与请求 ID。换页、重新加载、移除或撤权即销毁通道。每次 RPC 由宿主重新鉴权，禁止透传任意 Tauri 命令。
4. **SDK 代理**　`bf.storage` 替代 `localStorage` / `IndexedDB`，按来源与包隔离并计量。按需开放受限 Blob Worker。`bf.image` 负责授权图片加载和 Canvas 导出适配。网络代理逐跳检查目的地址、重定向、协议、端口、解析结果、响应类型和大小。WebUI 无权任意访问本机或内部服务，企业连接器单独配置。
5. **验证**　`bfpm check` 标出不兼容 API。实测 `window.__TAURI_INTERNALS__ === undefined` 仅为一项检查，还需验证 IPC 调用被拒、资源跨包不可读、导航和网络限制生效、旧通道失效及配额可控。任何关键能力无法在目标 WebView2 保证时，禁用该运行时并保留可用的声明式界面。

---

## 7. 安全模型、故障归因与一键诊断

### 7.1 威胁与控制矩阵

| 风险 | 主控制点 | 仍需处理的边界 |
| :-- | :-- | :-- |
| AI 逻辑错误、目标漂移、重复写 | 冻结操作、重新定位、幂等回执和恢复点（§4.4、§5） | 原生脚本可自行产生额外副作用，不显示受控保证 |
| 参数拼接、中文板名或编码差异 | 分离通道、固定分派器、有界数据解码（§4.2） | 未验证的旧版编码组合拒绝处理 |
| 本地越权、端点冒用、目录抢注和文件替换 | 会话鉴别、最小 DACL、句柄校验与签名清单（§4.2、§5.5） | 不能隔离已获完整权限的同进程代码 |
| WebUI 越权联网和跨包访问 | 独立 CSP、导航控制、宿主 RPC 与代理校验（§6.3） | 未经真实 WebView2 隔离验证不开启 |
| 恶意 PR、构建脚本或产物替换 | 零密钥构建、来源证明、独立签名和发布审核（§8.1） | 签名证明来源和完整性，不保证业务安全 |
| Zip Slip、压缩炸弹和 Windows 路径碰撞 | 解压前枚举、流式计量、独占输出、落盘再核验（§8.1） | 校验失败不得留下可激活的半成品 |
| MCP 提示词注入、设计内容外发 | 客户端配对、项目和字段授权、宿主确认（§4.3） | 工具描述和所有结果均按不可信输入处理 |
| 镜像回滚、冻结、吊销滞后 | 可信根、版本与过期检查、一致快照、离线策略（§8.2） | 离线无法实时得知新吊销，界面显示最后验证时间 |
| 卡死、资源耗尽和意外断开 | 预算、取消、安全模式、恢复日志和证据分级（§7.2–7.3） | 原生代码不承诺可强制中断或限制内存 |

### 7.2 运行时预算、检查和信任

- **沙箱**　QuickJS 和 Extism WASM 通过同一宿主接口提供能力。默认无文件系统、环境变量、进程、网络、原生模块和隐式 WASI 权限。分别验证内存上限、指令或执行步数、中断、墙钟时间和栈深。运行与 UI/EDA 调度线程分开。不能可靠终止的引擎必须隔离到可回收的工作进程，未达到隔离要求不得标记为受控。
- **端到端预算**　按调用、插件和宿主设置上限，覆盖 IR 物化与复制、JSON 深度、返回字节、操作数量、Hook 频率、并行任务、Worker、临时目录和日志。生效值取宿主、策略和申请值中最严格者。`timeoutMs: 30000` 仅是示例请求。超限返回 `BUDGET_EXCEEDED`，写入前拒绝整批，已开始的写入按恢复协议处理。
- **静态检查**　`bfpm check --json` 检查高危 API、全局符号前缀、DBO 所有权、非 ASCII、路径、WebUI 存储与网络调用。`--fix` 可修复格式、生成缺失权限的候选差异，不静默扩大权限、不授予用户同意。纯源码 SKILL/Tcl 仍标为完整权限，闭源与二进制额外提示不透明。
- **来源徽章**　Official 由官方发布角色签发。Verified 要求开源并逐版人工审核差异。Community 表示社区来源及满足对应通道的检查要求。Local / Private 由开发者模式或企业信任策略授权。徽章绑定具体版本与摘要，不能跨版本继承或替代风险标识。

### 7.3 安全模式、崩溃证据和隐私

托盘菜单或 Shift 启动进入安全模式，暂停非必要插件、自动激活、Hook、MCP 暴露与待切换更新，保留诊断、恢复和禁用入口。提示用户已加载原生代码的 EDA 实例可能仍需重启。

| 证据等级 | 判定与用途 |
| :-- | :-- |
| 疑似关联 | 命令 `inflight` 中或结束 3 秒内异常断开。先排除正常关板、切图、桥接更新、用户退出与网络超时。仅用于诊断 |
| 可重复 | 同一版本、命令、宿主组合多次重现，并排查并发插件与宿主自身故障。可提示用户临时停用 |
| 已确认 | 有最小复现、明确诊断依据或经维护者复核。仅此类证据可进入市场故障率和处置流程 |

扩展 [diagnostics.rs](../../Frontend/src-tauri/src/diagnostics.rs#L214) 时，默认导出经过字段白名单处理的锁文件摘要、权限状态、错误码、运行时版本、执行阶段与故障关联。用户可预览并选择附加分流日志。默认排除源代码、计划明细、IR、BOM、项目路径、内部源 URL、凭据、请求文件、快照和原始转储。脱敏失败则不收录该条。诊断 ZIP 在本地生成，不自动上传。

诊断、市场投票和使用遥测分别控制。说明字段、目的、保留期、删除入口及企业禁用策略。日志有大小与轮换上限。恢复日志按最小必要原则受保护存储，未决操作单独保留，不进入常规遥测。

---

## 8. 市场、供应链与企业治理

### 8.1 固定源码、断网构建与隔离签名

```mermaid
flowchart LR
    A["作者 / AI · bfpm init / dev / check"] --> B["目录 PR · 固定 commit SHA"]
    B --> C["校验发布者、源码与依赖锁"]
    C --> D["只读输入 · 零密钥 · 断网构建与测试"]
    D --> E["安全解包复核 + 制品摘要 + 构建来源证明"]
    E --> F{"发布准入"}
    F -->|"全部 Community 插件 (自动检查通过即上架, 免人工审核)"| G["Merge Bot 核对合入内容"]
    F -.->|"可选 (规模扩大后启用): 申请 Verified"| H["授权审核者绑定准确摘要"]
    H --> G
    G --> I["隔离签名服务独立验证来源和策略"]
    I --> J["归档 .bfpkg 与签名目录快照"]
    J --> K["ota.flow.boooom.cn/plugins"]
    J --> L["GitHub Releases / jsDelivr 镜像"]
    K --> M["客户端独立验签和安全安装"]
    L --> M
```

1. **获取输入**　保留目录仓库 PR 与固定 commit SHA 方案。需要联网的源码、Submodule 和锁定依赖由独立取件阶段获取并校验摘要，输出只读、不可变的构建输入。不得将“断网构建”解释为要求离线容器自行拉取网络依赖。
2. **构建**　每次使用隔离、可销毁的零密钥环境。WebUI 构建包含不受信任的 `vite.config.ts`，使用 `network=none`、`--ignore-scripts`、非特权身份、只读工具链及 cgroup 的 CPU、内存与进程限制。禁止挂载宿主套接字、签名服务凭据和可写共享缓存。执行 Schema、静态扫描、参数矩阵、离线测试和归档检查。
3. **安全解包**　CI、CLI 和客户端执行相同约束。v1 总解压体积 ≤ 50 MB、总条目数 ≤ 500，另限下载体积、单文件大小、路径长度、目录深度与压缩比。按实际输出流计量，拒绝绝对路径、盘符、UNC、父级跳转、备用数据流、设备名、尾点空格、大小写折叠重名、文件目录冲突、链接、重解析点和不支持的加密或嵌套归档。仅向全新暂存目录独占写入，不递归展开未知内容。
4. **发布准入**　Merge Bot 核实不可变发布者身份、授权仓库、合入 SHA 与受检内容。构建系统在插件代码之外出具来源证明，关联源提交、锁定依赖、工具链、构建者、测试结果和产物摘要。合入内容或制品变化须重新验证。Verified 审核和原生准入各自独立，审核记录只对该制品有效。
5. **签名与镜像**　物理隔离签名服务只接收已批准的元数据和制品引用，独立复核构建者、来源证明、版本唯一性及实际摘要，不运行包内代码。使用独立的插件签名角色与 `minisign` 验签能力，不复用应用 OTA 私钥。签发后归档同一份 `.bfpkg` 至官方存储和回退源，避免依赖外部仓库长期存活。参考 [SLSA 制品来源验证](https://slsa.dev/spec/v1.1/verifying-artifacts)。

### 8.2 目录一致性、信任根和吊销

沿用 [Backend 制品分发与管理台](../../Backend/internal/httpapi/router.go) 的基础能力，增加插件专用目录、签名、审计和吊销数据。与应用 OTA 分开命名、授权和缓存。借鉴 [TUF 更新过程](https://theupdateframework.github.io/specification/latest/) 的版本、过期及一致性要求，下述设计不直接宣称符合完整 TUF 规范。

| 数据 | 信任与刷新规则 |
| :-- | :-- |
| 根元数据（P1 务实 2 角色） | 客户端内置公共源初始离线 Root 公钥（仅用于换签轮换），企业源由 IT 独立预置；在线使用 1 把独立 Catalog `minisign` 私钥签发**单份原子快照包（同时内嵌 `index` + `revocations` + 递增 `serial` + `expiresAt`）**，从结构上杜绝目录与吊销混搭不同批次。待生态做大后再按需拆分为多角色门限签名 |
| 时效与一致快照 | 短期签名元数据引用快照的版本、长度和摘要，快照再绑定 `index.json`、`revocations.json` 及版本化详情，禁止混搭不同批次。每个受信来源和角色持久化最高已接受版本。拒绝回退、同版本不同内容、过期或时间异常的更新 |
| 两级索引 | 签名 `index.json` 提供轻量列表，按需取 `detail.json`。ETag / `If-None-Match` 仅优化带宽，304 不能续期安全元数据。包记录绑定来源、发布者、ID、版本、最低宿主能力、制品长度、SHA-256 和审核状态。离线包携带可验证的目录证明或独立受信签名 |
| 吊销 | 签名 `revocations.json` 带递增 `serial`、签发和到期时间。启动、联网恢复、安装和激活时检查有效性，在线每 6 小时轮询。允许按制品、版本范围、发布者或密钥吊销。紧急吊销可独立收紧权限，旧镜像不得撤销已生效的禁令 |
| 离线 | 有效缓存按策略继续使用。元数据过期、系统时间不可信或镜像失配时禁止新增安装、升级和新授权。已安装的低风险本地预设可继续使用。市场代码默认暂停新激活，原生与外发按更严格策略阻止，已运行任务安全收尾。企业可用有明确有效期的离线快照更新信任状态 |

客户端只有在目录、制品和授权全部验证通过后才提交新代次。切换到回退源仍使用同一根和历史版本。可回退到未吊销且仍获当前策略允许的旧插件版本，不能回退目录安全状态。卸载单个插件不清除来源信任历史。

### 8.3 质量分、反刷榜与版权

- **质量分**　分别展示检查结果、测试覆盖、SPB 实测版本、兼容投票、已确认故障率和样本量。仅在用户同意后汇总留存与活跃度。缺少遥测视为样本不足，不能推断零故障。按插件版本、宿主和 SPB 组合统计，明确分母和统计窗口。
- **防刷榜**　按来源、插件、版本、统计窗口和轮换的匿名安装标识去重，服务端用受控密钥生成 HMAC 去重键并限速。相同请求幂等不代表设备真实独立，不依赖原始硬件指纹。兼容投票和运行故障分开计量。可沿用 v5 的候选阈值（≥ 10 个有效独立样本且确认故障率 > 15%）做复核触发条件，阈值经试运营校准后再决定自动降权，保留申诉和纠错。
- **合规**　PR 声明 SPDX License、依赖许可、分发权及不含 Cadence 专有文件。建立版权投诉与下架通道，核实后停止分发、处理镜像并签发对应处置记录。区分“停止新分发”和“禁止已安装版本执行”，有明确安全或强制停用要求时进入吊销清单。

### 8.4 私有源、内置包与只读 IT 策略

企业源支持 HTTPS、离线目录与 UNC 共享路径。网络共享仅作为输入源，先复制到本地受保护暂存区并验签，不在共享路径直接执行。内置包的官方身份和更新源固定，不接受同名第三方包替换。不同来源不能互相继承数据、徽章或授权。

读取 `%ProgramData%\BoomFlow\policy.json` 或 `HKLM\Software\Policies\BoomFlow` 时确认来源、管理员所有权和实际写权限。合并时拒绝项优先，用户只能缩小允许范围。受管设备策略损坏或无法验证时维持最近有效限制并告警，无可信基线则暂停第三方代码和外发。策略变更使旧授权缓存和计划失效。

基础策略接口随 P0 建立，支持禁用市场、限制来源、封禁原生/闭源、关闭开发者模式、MCP、联网和遥测。P4 补齐 UNC、指定发布者、强制安装团队 QA 模板、统一策略分发及可审计的离线更新。禁止 `process` 的强制策略若需覆盖任意系统进程启动，应一并禁止无法强制约束的原生运行时。

---

## 9. 面向 AI 开发的 SDK 与工具链

### 9.1 统一 API、单位与诊断

- 为 Manifest、表单、命令参数、Hook、IR、`MutationOps` 和回执提供版本化 JSON Schema，包含 `description`、`examples`、正反例及兼容规则。UI、Rust、CLI、MCP 共用相同契约和测试向量。
- `bf_<领域>_<动作>` 使用单一签名。保留 SKILL 辅助函数的 `(ok data error)` 约定，跨进程返回结构化 `status`、`code`、`requestId`、`operationId`、`data` 和可安全展示的详情。调用端依据状态决定是否可重试，不能只看传输是否成功。
- 长度示例 `{"type":"length","value":10,"unit":"mil"}`。`bf_to_db_units` / `bf_from_db_units` 双向转换 `mil` / `mm` / `inch` / `um` / `cm`，按 `axlDBGetDesignUnits()` 和当前设计精度统一取整，保存原单位与误差。Capture 依据实际文档网格，只有明确为 100 mil 时按该网格对齐。超出容差、非法单位或溢出须报错。

### 9.2 优先 IR，明确原生能力边界

- 默认模板用 TypeScript 或 Rust 读取标准 IR 并返回操作提案，按需生成表单与 fixture。首版优先打通一种沙箱引擎，另一种须通过同一套一致性、资源和隔离测试后再标注支持。
- Allegro 提供 `bf_*` 辅助库，以及按 SPB、补丁、OrCAD/Allegro 许可证维护的函数签名矩阵（`arglist` / `@key`）。函数同名不表示参数集合或撤销行为一致。区分手册声明、运行时探测和实机验证。
- Capture 通过 `::BoomFlowPlugin::withParts` / `withProps` 和 `bf_capture_*` 访问对象，遵循 §5.3 所有权模型。工具链检查不安全的手工释放、跨作用域引用和全局释放。
- 从 v5 盘点的 27 个实战工具中提炼按任务索引的 Cookbook。只提供独立编写的示例和 API 索引，严禁转载 Cadence 官方手册，`docs/references/` 不随公开 SDK 发布。

### 9.3 `bfpm` 单文件 Rust CLI

CLI 与客户端共享校验 crate，所有命令支持 `--json`。基础检查可独立运行。构建、实机和截图命令报告所需依赖与缺失原因，不把缺少宿主或许可证记为通过。

| 命令 | 行为与验证范围 |
| :-- | :-- |
| `bfpm init` | 按 `asset` / `logic.sandbox` / `script` / `declarative` / `webui` 模板生成 v1 工程和多 Agent 规则 |
| `bfpm check --json` / `--fix` | 输出错误码、`file:line`、修复建议、文档锚点和所需能力。涉及权限的修复作为待确认差异 |
| `bfpm dev` | 显式挂载开发目录，隔离正式授权。表单、预设和受控逻辑可热重载。原生脚本变更重新确认，不能安全释放时提示重启 |
| `bfpm run <cmd> --args` | 明确选择目标会话，走统一权限、计划和写入确认，返回结构化结果、脱敏日志和堆栈 |
| `bfpm status <operationId>` | 查询已有操作与恢复提示，不产生新写入 |
| `bfpm test` | 无 License 离线验证 Manifest、Schema、表单谓词、IR fixture、操作断言、Mock Host WebUI 和受限 Tcl mock。Tcl mock 在隔离测试环境中运行，不加载真实 DBO |
| `bfpm test --live` | 在专用会话及 `fixture_4layer.brd` / 层次化 DSN 的工作副本上验证。对比执行前后状态并检查可用的回滚、Undo/Redo 和恢复。不能恢复时丢弃工作副本，禁止使用用户当前设计作为默认样板 |
| `bfpm preview` | 优先通过受权 IPC 驱动离屏 WebView2，缺失时可用 `msedge.exe --headless` 进行布局检查，不捆绑 Chromium。按 §6.1 动态输出主题截图，浏览器回退不能证明 Tauri 隔离通过 |
| `bfpm migrate` / `pack` / `publish` | 分别提供 API 迁移差异（codemod）、安全归档、创建标准发布 PR。发布仍需来源与准入检查 |

### 9.4 多工具上下文与评测

- **单一源多工具规则**　`bfpm init` 同步生成 `AGENTS.md`、`CLAUDE.md`、`SKILL.md`、`.cursor/rules`、`.trae/rules`（覆盖 Claude Code / Cursor / Antigravity / Codex / Trae / 通义灵码）。
- **AI 友好文档站 + 开发 MCP**　提供 `llms.txt` / `llms-full.txt` 并接入 Context7。扩展 `boomflow-cadence-mcp` 提供 `search_api`、`get_recipe`、`validate_manifest`、`check_plugin`、`run_in_allegro`、`get_board_snapshot`、`preview_ui`。
- **多模型文档评测**　使用固定脱敏任务集，记录 SDK、模型、样板和基线版本。候选 Claude / GPT / Gemini / DeepSeek / Qwen，统计一次通过率、平均修复轮数、越权请求和错误写入率。禁止把用户工程当作公开评测输入，模型清单见 §12。

`AGENTS.md` 模板核心守则摘录

```markdown
- 先阅读 `llms.txt` 或调用 MCP `search_api` / `get_recipe`。优先使用只读 IR 和 MutationOps。
- 使用原生 axl* 前核对最低 SPB 版本、许可证、arglist 和 @key。长度使用带单位结构和宿主换算 API。
- Capture Tcl 必须包在 `namespace eval ::BoomFlowPlugin::<publisher>_<name>` 内，顶层只声明。使用托管迭代器，禁止手动释放借用的 DBO 指针或清理全局指针表。
- 受控写命令只提供操作提案。原生脚本明确声明完整权限和实际恢复范围，不能假设所有宿主支持 interactive_undo。
- 长循环在安全点调用 `bf_should_cancel()`。结果未知时先查询，禁止自动重试写入。
- WebUI 通过 `@boomflow/sdk` 的 `bf.storage` 持久化，禁止直连本地端口或使用 localStorage / IndexedDB。
- .il / .ils / .tcl 源码使用纯 ASCII。每次变更运行 `bfpm check --json`，处理全部 error 并审阅权限差异。
```

---

## 10. 首批第一方示范插件与覆盖范围

从 [TODO.md](../../TODO.md) 中选择能验证关键契约的工具。20–30 个实用插件是冷启动储备目标，不作为首发数量门槛。先用小批样例验证 API，现有 `.il` 封装也须按原生准入。

| 样例 | 推荐形态 | 阶段与验证目标 |
| :-- | :-- | :-- |
| 主流板厂 Gerber、Design QA、AD/PADS 快捷键、PCB 配色、BOM 映射 | `asset.*` | P1，五种槽位的预览、应用、覆盖冲突与卸载固化 |
| 叠层与网络走线长度报告 | `logic.sandbox` + `result-table` | P2，直线、圆弧、跨层长度口径和对象高亮 |
| 位号对齐、差分对按命名识别与创建 | `logic.sandbox` + `MutationOps` | P2，分别验证一次受控写与约束能力降级，离线/实机结果对照 |
| 泪滴一键添加 / 移除 | `tool.declarative` + 原生 SKILL | P3，复核 §3.2 的原生风险告知、建议预览与已验证 Undo 边界 |
| 原理图 PDF 智能导出 | `tool.declarative` + Capture Tcl | P3，DBO 作用域、文件授权与导出恢复边界 |
| 企业 ERP 料号查询卡片 | `enrich:capture.hoverCard` | P3，取消、迟到结果、字段授权及连接器隔离 |
| 原理图 BOM 与 Allegro 网表差异 | `tool.webui` | P4，显式绑定两份快照、跨包隔离与大表格预算 |

---

## 11. 分阶段路线图与验收

### 11.1 交付顺序

以 1 名主力开发配合 AI 为估算前提。v5 的 P0–P3 共 16–20 周未充分覆盖多版本 EDA 验证、恢复演练和市场运维。v6 暂按 **6–9 个月**规划核心路径和分阶段实机回归，属于粗估，不构成交付承诺。WebUI、企业部署和商业能力按范围另估。各阶段以验收证据决定是否开放。

| 阶段 | 交付范围 | 放行条件 |
| :-- | :-- | :-- |
| **P0 基础设施** | Plugin Manager、CommandInvoker、Session Manager、Manifest v1、权限与策略接口、Named Pipe v2、旧桥识别、Drop-box、路径和装卸管理、恢复日志、安全模式与脱敏诊断。同步提供 `bfpm check`、`bf_*`、单位、DBO 托管、能力矩阵、`llms.txt` 与规则模板 | 身份、编码、多实例、超时对账和旧版迁移通过。现有内置工具及本地 SKILL 无功能回退。公共代码市场仍关闭 |
| **P1 受限资产市场** | 五类资产、市场页、权限与差异预览、应用和卸载、零密钥 CI、Merge Bot、隔离签名、双源镜像、吊销、安装迁移与回滚、投票和下架通道 | 仅数据契约合格的资产可发布。完整验证跨源冲突、旧索引、断电、磁盘满、引用固化和受保护路径 |
| **P2 受控逻辑与写入** | 版本化 IR、首个沙箱、MutationEngine、Plan / Preview / Apply、各宿主独立恢复、声明式表单、异步点选、首批受控工具、fixture、`--live` 和 `preview` | 先只读，再按操作逐项开放写能力。旧计划、重复写、备份副作用、部分成功、Undo/Redo 和资源预算均有实测证据 |
| **P3 原生生态与自动化** | 独立审核的原生脚本通道、共享虚拟表单、草稿导出、Hook、开发 MCP、Local MCP Gateway、可选 HTTP、stdio proxy、签名热更和多模型评测 | 原生首次加载和升级均有权限确认。已验证停用、重启、撤权、跨客户端隔离、字段外发与 Hook 失败策略 |
| **P4 WebUI 与企业治理** | `bfplugin://`、iframe、`@boomflow/sdk`、主题同步、Mock Host、分流日志、企业策略与 UNC 源。独立子 WebView、付费许可及账号体系按需 | WebView2 真实隔离和兼容性测试通过。验证离线换根、企业禁用公共源和恢复流程。未达标的子功能独立关闭 |

### 11.2 必测场景及失败判定

每次变更保存操作 ID、输入样板、预期结果和脱敏证据。覆盖 SPB 16.6、17.2、25.1 及计划支持的其他版本和补丁，记录许可证、Windows 代码页、安装/便携模式及桥接版本。采用 `通过 / 失败 / 未测 / 不适用` 四种结果。不得从一个版本外推全系列能力。

| 场景 | 预期结果 | 阶段 |
| :-- | :-- | :-- |
| 两个同名 BRD、端口或 PID 复用、同路径重开、多个 DSN 热切 | 旧会话和文档代次失效，原计划不得转向新目标 | P0 / P2 |
| 中文用户名、`主板_V2.brd`、DBCS、转义、4 KB 边界与超大 JSON | 合法数据无损往返，非法或超预算输入在执行前拒绝，无半条命令 | P0 |
| v2 鉴别失败、过期请求、旧桥探测、请求重复领取、目录异常 | 不降级执行，不重复消费，敏感文件不留在共享路径 | P0 |
| 同名插件切源、包内容变化、吊销、过期目录、离线恢复 | 不继承授权，过期元数据不激活新包，镜像不撤销禁令 | P1 |
| 解压、迁移、激活各阶段断电，磁盘满或旧 DLL 被占用 | 仅完整代次可用，未决数据保留，旧目录延后回收 | P1 / P3 |
| ENV 原始命令、BOM 公式、覆盖现有预设、卸载被引用资产 | 不作为纯数据直接执行。应用前展示差异，卸载不静默改用户设置 | P1 |
| 预览后手工编辑、Undo、对象删除重建、新增冲突对象、插件升级 | 原凭证失效，重新采集和确认。无可靠修订号也必须检出冲突 | P2 |
| 选中对象后首次备份、备份失败、撤销与重做 | 句柄全部重建，选区与原设计按约定保留。备份失败零写入，可撤销操作只产生预期记录 | P2 |
| 写入中超时、提交后回执丢失、用户重复点击、重连 | 返回同一操作状态，未知时不继续冲突写入，无自动重放 | P2 |
| 层次化 DSN 同一子图复用、未保存修改、批量操作中途失败 | 只修改目标 Occurrence，实例与继承关系正确。逐项回执真实，不覆盖未保存工作 | P2 |
| 长时间点选后切图、迟到回调、预算耗尽、宿主崩溃 | 释放所属交互，旧事件无效，超限可恢复，单凭 3 秒窗口不归责 | P2 |
| 原生升级、Hook 超时与递归、MCP 越权读取、撤权时仍有会话 | 重授权生效，强制 QA 不静默跳过，受限数据不返回，失效计划不可提交 | P3 |
| WebUI 跨包请求、联网代理、导航、重挂载与 Tauri IPC | 越权请求和旧通道被拒，受控静态资源、ES Module 与图像功能正常 | P4 |

每阶段保留独立关闭开关和最后一个可用版本。发布记录必须列明开启的运行时、宿主能力、未测组合与降级路径。没有真实宿主证据的设计写入不得以 Mock 测试代替。

---

## 12. 决策状态

### 12.1 v6 采用的设计

- 保留 Asset / Hook / Surface、第一方内置插件、公共双源、企业离线和 AI 优先的 SDK。Manifest 按运行时、呈现方式、贡献、宿主和信任分维度表达。
- 采用统一调用入口、独立 MutationEngine、宿主生成的冻结计划、一次性确认与操作对账。Allegro、Capture 按实际能力分别承诺恢复范围。
- 受限资产、沙箱插件与社区原生插件在通过自动静态检查与构建校验后**均免人工审核直接上架 Community**（按实际能力展示完整权限红标、不透明标识，靠安全模式与远程吊销兜底；可选的 Verified 逐版人工审核待生态规模扩大后再启用）。社区 MCP 默认关闭，数据外发另行授权。
- 沙箱引擎首选 **QuickJS-ng（`runtime: "quickjs"`）**，并在 Manifest 与 Rust `SandboxRuntime` trait 预留 **`wasm`（Extism / Wasmtime）** 扩展位。
- v1 不开放插件间直接依赖、跨宿主原子事务和无人值守的原生写入。P0 的安全模式、基础策略和恢复能力先于公共市场交付。

### 12.2 保留的五项业务决策

| 决策 | 当前建议 | 仍需决定 |
| :-- | :-- | :-- |
| 付费字段 | 先保留命名空间，明文 `licenseKey` 不进入可分发包 | v1 是否定义 `pricing` 和许可引用 |
| 目录仓库 | 目录仓库存元数据，外部仓库固定 commit，取件后隔离构建并归档 | 是否改用单一 monorepo |
| P0 独立发版 | 通过原有内置工具回归后可先行灰度，保留旧桥识别 | 独立小版本或随市场首版发布 |
| 基准模型 | Claude / GPT / Gemini / DeepSeek / Qwen 作为候选 | 固定集合、费用上限和执行频率 |
| 文档语言 | 首期中文主站、英文 API/标识符和 `llms.txt` | 是否同步发布完整英文镜像 |

### 12.3 实机验证后才能确定的参数

首个沙箱引擎、资源预算数值、计划有效期、快照保留期、具体签名角色门限与离线有效期需在对应阶段确定。SPB 各补丁的保存关键字、原设计状态、Undo/Redo、Capture 内存恢复与 WebView2 行为分别形成能力矩阵。任何一项未验证都不能通过更改市场文案直接开放。

---

## 13. 复核依据与适用范围

下表区分已有工程行为、接口手册约束和新增设计。仓库链接按 v0.3.28 定位，后续以符号名和回归样例为准。

| 核对点 | 依据 | 对 v6 的影响 |
| :-- | :-- | :-- |
| 设计变化与超时 | [Allegro 设计通知](../../Cadence/allegro/boomflow_bridge.il#L937)、[Go 事件](../../Native/cadence_bridge_server/main.go#L753)、[超时队列](../../Native/cadence_bridge_server/main.go#L834) | 名称通知不足以证明内容未变，传输超时无法证明未提交 |
| 编码 | [v0.3.21 变更说明](../releases/v0.3.21.md#L21)、[Rust 输入输出方向](../../Frontend/src-tauri/src/util.rs#L627)、[Capture 字段读取](../../Cadence/capture/capture_bridge.tcl#L569) | 新增 SKILL / Tcl 入站结构化解析与往返测试 |
| Allegro 保存、撤销和窗口刷新 | 安装版 SPB 17.2 `<CDSROOT>/doc/algroskill/` 下 `14dsnctl.html` 的 `axlSaveDesign`、`19cmdctl.html` 的 `axlCmdRegister`、`17dbtran.html` 的 `axlDBTransactionStart`、`10usrint.html` 的 `axlUIWUpdate`。另见[既有版本兼容记录](../releases/v0.3.7.md#L13) | 先备份再重建引用，按版本和操作验证 Undo。手册核对不代表完成真机测试 |
| Capture 生命周期 | [托管对象说明](../../Cadence/capture/tools/dbo_common.tcl#L47)、[Occurrence 定位](../../Cadence/capture/tools/property_manager.tcl#L348)、[批量编辑](../../Cadence/capture/tools/property_manager.tcl#L1546)、[OLB 回滚](../../Frontend/src-tauri/src/lcsc/olb_builder.rs#L555) | 区分指针所有权、层次化目标、活动 DSN 与磁盘 OLB 的恢复范围 |
| 资产、路径与隐私 | [快捷键应用](../../Frontend/src-tauri/src/env_shortcut.rs#L2386)、[SKILL 键位注册](../../Cadence/allegro/tools/env_shortcut.il#L128)、[便携目录](../../Frontend/src-tauri/src/portable.rs#L103)、[现有脱敏](../../Frontend/src-tauri/src/diagnostics.rs#L214) | 约束资产可执行语义，隔离安装身份并增加诊断白名单 |

平台安全规范链接分别位于 §4.2、§4.3、§6.3、§8.1 和 §8.2。任何跨版本兼容、隔离效果和故障恢复承诺，均以 §11 的实测记录为准。
