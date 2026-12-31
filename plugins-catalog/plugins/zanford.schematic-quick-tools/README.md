# Schematic Quick Tools · 原理图快捷工具

`zanford.schematic-quick-tools` · 3.0.0 · MIT · Community · High

适用于 BoomFlow 0.4.6 及以上、Plugin API v1。清单声明 Capture 和 Allegro SPB 17.4 至 25.1。各版本的 Tcl、SKILL 和宿主能力可能不同，请先在副本中验证。仅使用原理图功能时不必打开 PCB。

## 安装与迁移

从[发布目录](https://github.com/Zanford/boomflow-eda-plugins/tree/main/packages/zanford.schematic-quick-tools/3.0.0)下载 `.bfpkg`。在插件市场选择导入本地包，核对发布者、权限与校验值后启用。如果已安装早期单项 DRC 插件，请先停用，避免同一检查运行两次。新版使用独立 ID，需重新授权，不能自动读取旧插件的存储。改号前快照请在两端位号仍一致时重新建立。

## 使用

1. **原理图 DRC**。点击「读取工程」读取当前设计。实时模式随宿主事件刷新，手动批量检查读取器件属性和连接状态。悬空引脚逐脚报告，排除明确的 NC 和隐式电源。整颗器件悬空会单独提示，连接数据不完整时提示缺失数量。保留只读 `check:design_qa` 钩子。
2. **检查设置**。读取 Capture 当前配置，在插件内编辑运行选项、批量和实时规则、报告、ERC 矩阵和例外。仅启用当前版本提供的字段，显示 7 项电气、10 项物理、1 项仿真、8 项自定义规则及 8 个报告开关。ERC 成对更新，例外按 ORCAP 编号管理。应用时比对工程和配置版本，通过白名单校验后写入并回读，失败尝试恢复。要执行完整原生 DRC，请在设置中选择「转到原生运行」，在 Capture 最后确认 Run，再用「导入报告」选择本次 .DRC。报告条目按页面、坐标、位号和引脚匹配，不确定时保留文字供人工核对。
3. **图页与配色**。按图页和实例路径查看导线、引脚、器件和可用层次块。滚轮围绕指针缩放，拖动平移，Ctrl+0 适页，Page Up / Down 翻页。点击图形可定位器件。Capture、AD、PADS、KiCad 为显示预设，不改变设计连接。仅切换预览不会写入。点击「同步配色」确认后，插件先用宿主存储备份颜色，再修改 Capture 画布偏好。这会影响共用该配置的工程。可恢复原色，保留后来手动调整的颜色和打印标志。
4. **智能 PDF**。选择全部或当前图页，A2、A3、A4 横向纸张，可选配色、网格和索引。导出复用预览的几何图形与文字。书签定位器件、网络与端点。开启索引后点击器件或引脚可访问相应表格，点击索引回到图中。支持可解析的父子图页导航。通过宿主保存对话框写入用户选择的文件。没有外部服务或 PDF 脚本。超过 32 MiB 时请分图页导出。
5. **位号和页面重标**。可全局连续、按页或按层次分段生成位号。复核旧值和前缀后，由宿主展示 `setPartProp.v1` 计划并确认。页面可全局或按模块自增，也可手改目标名。先检查同目录冲突，原生两阶段改名后回读，失败尝试恢复。更名作用于物理页，复用通道共享该变更。
6. **Allegro 反标**。当前设计按前缀、逐脚网络、封装、Value 和器件类型核对。也可用改号前保存的 REUSE_ID 对应表，或在执行 Auto Rename Refdes 后选择当时工作目录的 `rename.log`。兼容 CHANGEREF 与旧新位号两列文本。点击差异行进入同页双视图，全局查看图纸与整板焊盘分布。底面自动左右镜像，可翻面、聚焦、逐项切换并双端高亮。板端坐标仍为设计原始坐标。
7. **互换候选**。仅在二脚无源器件的网络、封装、数值、类型、可用料号及装配字段一致时提出建议。弹窗确认后只把两个方向加入预览，写回前仍需确认。封装不一致、目标冲突和数据变化会阻止写回。请核对极性、装配版本和位置约束，软件无法保证生产可互换。

## 权限与边界

- Capture 读取和写入，Allegro 只读。原生脚本仅通过声明的命令执行。写入前请保存并备份，宿主按能力协商备份。反标只修改 Capture 位号，不移动板端器件。出现未知状态时先检查宿主操作记录，禁止直接重试。
- WebUI 使用随包附带的官方 SDK，许可见 `ui/SDK-LICENSE.txt`。不申请网络、任意文件访问、剪贴板或进程权限。导入和导出只使用宿主对话框。色表备份和位号基准仅写入插件存储。导出的文件可能含项目内容，分享前请自行审阅。
- 插件图纸是按引脚、导线和器件类别重建的矢量映射。并非库符号、全部批注、图框或 PCB 铜层的完整复刻。PCB 全局视图按实际器件和焊盘范围绘制。智能 PDF 用于核对与导航，出图前请对照原始设计。
- 运行选项和色表需要兼容的 Capture 原生接口。原生运行和标记清除保留在 Capture 中最终确认。插件不替换宿主的 DRC 回调。只读结果、手动批量扫描与原生报告的范围不同。

## 验证

在仓库根目录使用[官方插件 SDK](https://flow.boooom.cn/docs/plugin-sdk/)和 Node.js 22.18 或更新版本。原生离线测试需要 Tcl 8.6 和 Tcllib。浏览器测试使用 Playwright 与 Chromium，全部采用合成数据。

```sh
node --test tests/quick-tools.test.mjs
tclsh tests/quick-tools-native.tcl
node tests/quick-tools-webui.mjs
bfpm check plugins/zanford.schematic-quick-tools --json
bfpm test plugins/zanford.schematic-quick-tools --json
bfpm preview plugins/zanford.schematic-quick-tools --no-screenshot --json
bfpm pack plugins/zanford.schematic-quick-tools -o dist/zanford.schematic-quick-tools-3.0.0.bfpkg --json
bfpm inspect dist/zanford.schematic-quick-tools-3.0.0.bfpkg --json
bfpm publish plugins/zanford.schematic-quick-tools --dry-run --publisher-id github:45144851 --out dist --json
```

当前官方扫描器可能将 SDK 要求的静态 `namespace eval` 声明标为 `TCL_DYNAMIC_EVAL`。声明使用固定的插件命名空间和花括号体，顶层仅定义变量及过程，不把用户输入当作 Tcl 脚本执行。
