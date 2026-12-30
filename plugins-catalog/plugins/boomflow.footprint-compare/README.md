# boomflow.footprint-compare — 封装库对比 / Footprint Library Compare

BoomFlow 插件市场 WebUI 独立工作台插件（`boomflow.footprint-compare`），把封装库对比能力带到 BoomFlow：直接选择旧/新 `.brd` 单板（单选）、`.dra` 封装文件（可多选，每个文件独立成项）或封装库快照 JSON，按封装名分类新增 / 删除 / 变更 / 一致 / 未提取，给出差异原因，并用 5 种画布模式对比封装几何与引脚差异。

- 插件 ID：`boomflow.footprint-compare`
- 版本：`0.1.5`
- 发布者：`boomflow`（`publisherId: github:369915829`）
- 许可证：GPL-3.0-or-later（内置离线解析器基于 KiCad Allegro importer，见 `NOTICE.md`）
- 宿主：独立运行（Standalone），无需打开 Allegro / Capture
- 权限：无文件系统、无网络、无外部进程权限（仅通过页面内文件选择器读取用户主动选择的文件，解析全部在浏览器沙箱内本地完成）

## 界面

- **左栏**：导入区（旧库/新库支持 `.brd` 单板、单个 `.dra` 封装或快照 JSON）；4 张 KPI 卡（`+新增 / -删除 / ~变更 /=一致`，可点击筛选）；`索引未提取 (N)` 行；搜索框；筛选 Tabs；上下两个工作区面板 **A 旧库工作区 / B 新库工作区**（统计行 + 2 列卡片网格：缩略图、状态 chip、封装名、引脚数、尺寸）。
- **中栏**：视图模式工具栏（叠加差异 / 只看差异 / 卷帘滑块 / 闪烁对比 / 并排同步）、一致置灰、闪烁控制（播放/暂停、慢 1200ms / 中 700ms / 快 350ms、定格A、定格B）、缩放与适配；摘要条（状态 + 封装名 + 原因摘要 + ΔW/ΔH）；画布（A/B 角标、图例、卷帘拖动手柄、空状态）。并排同步模式支持左键拖拽平移（两半共享平移同步）与滚轮缩放；一致置灰在叠加差异 / 并排同步 / 卷帘滑块 / 闪烁对比模式下生效：一致几何与文字整体灰显，差异引脚保持彩色高亮、一致引脚显示灰色圆环（只看差异模式隐藏该按钮）。
- **右栏检查器**：选中封装（名称、状态、旧/新引脚数、旧/新尺寸、对比结论列表）；显示图层（全选 / 默认、12 组图层色块 + `旧/新` 计数、引脚编号）；对齐与容差（原点 / 中心 / 1 脚 + 容差 mm）；引脚差异（仅旧 / 变更 / 一致统计 + 逐引脚列表）。

配色与桌面端一致：旧库独有/删除 `#f43f5e`、新库新增 `#22c55e`、同名变更 `#f59e0b`、一致 `rgba(148,163,184,0.55)`。

## 如何对比 `.brd` / `.dra`

1. 在旧库槽位点击「选择旧库 .dra（可多选）/ .brd / JSON」，选中旧版 `.brd` 单板（或 `.dra` 封装、快照 JSON）。
2. 在新库槽位点击「选择新库 .dra（可多选）/ .brd / JSON」，选中新版文件。
3. `.brd` 单板仅支持**单选**；`.dra` 封装可一次**多选**多个文件：每个 `.dra` 以文件名主干作为封装名独立成项并合并到同侧库（仅同名文件去重，保留引脚数更多、图形/文字更完整的一份）；`.brd` 与其他文件混选会提示错误。
4. 插件在本地离线解析并提取封装（无需联网、无需导出快照；大文件可能需要数秒），随后自动进入对比。JSON 快照仍仅支持单选。

- `.brd` 单板：解析板内所有已放置封装，按封装名分组（同名取顶层实例，背面封装镜像回顶面坐标）。
- `.dra` 单封装：直接解析为单个封装条目。
- 仍兼容导入 `boomflow.footprint-library-snapshot/v1` 格式的 JSON 快照。

快照格式（`boomflow.footprint-library-snapshot/v1`，JSON 导入/内存解析共用）：

```json
{
  "schema": "boomflow.footprint-library-snapshot/v1",
  "exportedAtMs": 1767225600000,
  "toolVersion": "builtin-brd-parser",
  "libraryPath": "board.brd",
  "itemCount": 2,
  "detailCount": 2,
  "items": [
    { "item": { "name": "R0402", "nameKey": "r0402", "indexed": true, "...": "..." }, "detail": { "name": "R0402", "bBox": [], "pins": [], "padGeoms": {}, "paths": [], "shapes": [], "texts": [] } }
  ]
}
```

未索引或缺少几何数据的封装 `detail` 为 `null`，插件中归类为「未提取」。

## 对比规则

- 按封装名（`nameKey`）匹配，分为 `新增 / 删除 / 变更 / 一致 / 未提取`。
- 差异原因：引脚新增/删除（>8 个摘要）、引脚偏移（超容差，显示 Δx/Δy）、引脚旋转（>0.2°）、焊盘名变化、TH/SMD 变化、外形尺寸变化、外框原点偏移、最大/最小高度、符号类型、图形（路径/形状/文字）数量或摘要差异、焊盘几何差异；最多 20 条 + 「另有 N 项差异」。
- 对齐模式：原点（不偏移）/ 中心（按外框中心对齐）/ 1 脚（按 1 号引脚对齐）。
- 容差：毫米，默认 `0.01`，范围 `0.0001 ~ 1`。

## 持久化

容差、视图模式、对齐方式、图层显隐、引脚编号、一致置灰、闪烁速度保存在 BoomFlow 插件存储（`bf.storage`），主题跟随宿主（7 套 shadcn 主题与明暗模式）。

## 限制

- `.brd` 解析基于 KiCad Allegro importer，仅支持其可识别的版本（如 16.6 `0x001315xx`、17.2、17.4 等；部分旧版 `0x00130100` 文件不支持），解析失败时会有明确提示。
- 解析为纯 JS（asm.js）在主线程执行，10MB 级板文件可能需要数秒；解析期间界面会显示进度提示。
- 详细几何差异在隔离 iframe 内本地计算；QuickJS 受控命令仅做参数校验与摘要级对比。
- 画布为只读对比视图，不提供编辑/保存功能。

## 开发与验证

```pwsh
bfpm check ./ --json
bfpm test ./ --json
bfpm preview ./ --no-screenshot --json
bfpm pack ./ -o dist/boomflow.footprint-compare-0.1.5.bfpkg --json
bfpm inspect dist/boomflow.footprint-compare-0.1.5.bfpkg --json
bfpm publish ./ --dry-run --out dist --publisher-id github:369915829 --json
```
