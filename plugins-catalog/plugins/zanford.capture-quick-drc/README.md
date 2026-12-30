# 原理图快捷工具 / Schematic Quick Tools

**2.0.0** · `zanford.capture-quick-drc` · MIT · BoomFlow ≥ 0.4.6 · Plugin API v1

本版沿用已有 ID。通过市场更新，或从 [2.0.0 安装包](https://github.com/Zanford/boomflow-eda-plugins/blob/main/packages/zanford.capture-quick-drc/2.0.0/zanford.capture-quick-drc-2.0.0.bfpkg) 下载原文件，在插件市场导入。启用前请核对新增的原生脚本与写入权限。

## 四个工作区

| 工作区 | 使用方式 | 实现范围 |
| --- | --- | --- |
| 原理图 DRC | 打开设计后点「批量检查」。实时规则可独立同步至 Capture | 保留属性检查和 Design QA 钩子。工具页另用 Tcl 读取引脚、网络、NC 标记和页内坐标 |
| 位号重标 | 选择全局连续、按页或按层次分段，调整起始号和段长，逐行修订 | 生成属性变更计划，使用宿主确认、前置条件与读回 |
| 页面重标 | 全局或按模块独立编号，可自定义页名 | 保留原理图文件夹和层次引用，校验同目录重名后分两阶段改名。复用页会影响全部通道 |
| Allegro 反标 | 选择无快照分析、改号前快照或改号记录，逐行查看差异 | 读取板端位置与焊盘，按精确逻辑对象定位。只写回选中的原理图位号 |

### 检查和定位

- 重号、未编号、非法字符、封装缺失和 NC/DNP 由 QuickJS 检查。QA 钩子保留只读属性检查，不发起原生写入。
- 引脚检查区分主动标 NC、隐式电源和真正悬空的引脚。没有网络对象且没有导线的普通未标记引脚逐脚列出，整件悬空单独提示。器件不焊接标志和引脚 NC 含义不同。
- 读取工程后，在线模式根据宿主变更事件刷新。批量列和实时列的未连接引脚默认勾选，点击「同步规则」才更新 Capture 设置。未检查或读取不完整会单独提示。
- 原生完整 DRC 在 Capture 对话框中配置并点击 Run，报告、ERC 矩阵、物理、仿真和例外仍由原生引擎处理。
- 选择页面或问题行查看简化映射。支持滚轮缩放、拖动、Ctrl+0 适页、Ctrl+F 搜索及 PageUp/PageDown 翻页。板端视图显示同面焊盘范围、放置点、角度和板面，不代替完整 PCB 渲染。

### 如何决定反标

1. 尚未改号时，在位号、封装和逐脚网络一致的两端保存基准。用 SDK 存储一份当前基准，记录设计身份、实例、板端 REUSE_ID 和连接特征。重建 PCB 或重置 ID 后请重新建立基准。
2. 已改号可导入 `rename.log` 的 `OLD … NEW …`、`CHANGEREF` 或两列映射。门交换和引脚交换不在支持范围。
3. 无快照时先比较位号前缀和有序的引脚编号—网络对，再核对封装与 Value。支持常见阻容感单位换算，保留额定值和精度后缀。多个相同候选必须手动判定；缺失参数、Value 或装配标志不同不默认勾选。
4. 红色为封装冲突，橙色为待核对或其他冲突，紫色为属性差异。选中行查看两端位置、各脚网络和字段差异。封装或网络不匹配禁止提交。不能通过改位号改变封装、数值、连线或 PCB。
5. 写入前重新读取两端并核对预览，拒绝目标占用、重复对象或跨前缀写入。基于 `objectKey` 区分 instance / occurrence，由 `setPartProp.v1` 携带原值前置条件，经过 `plan` → 宿主确认 → `requestApply`。未知结果应核对宿主日志，禁止盲目重试。

## 权限与兼容性

- 风险等级 **High**。WebUI 通过随包附带的 MIT 许可 `@boomflow/sdk` 1.1.0 通信，原生 Tcl / SKILL 代码具有宿主进程权限，请先审阅源码。
- `capture.read` 用于原理图、属性和连接数据；`capture.write` 用于用户选定的重标、页面改名及 DRC 配置；`allegro.read` 用于板端比对与定位。未申请 Allegro 写入、网络、进程、剪贴板或通用文件系统权限。仅通过宿主文件选择器读取用户选择的改号记录。
- 声明 SPB 17.4–25.1，实际可用性取决于桥接器和宿主 DBO 接口。使用前先备份 DSN / BRD，在副本中试跑。写入命令请求宿主首写备份，具体保障以宿主能力为准。页面更名由原生 Tcl 实现，失败尝试撤回。插件不自动保存设计。
- 多单元重号、复杂通道、缺失实例键、引脚读取不完整或器件数量不一致时，反标可能被阻止。请先核对工程与网表。实时刷新需要宿主上报相应事件。

## Verification

Run from the repository root with the [official SDK tools](https://flow.boooom.cn/docs/plugin-sdk/).

```sh
bfpm check plugins/zanford.capture-quick-drc --json
bfpm test plugins/zanford.capture-quick-drc --json
bfpm preview plugins/zanford.capture-quick-drc --out preview --no-screenshot --json
node --test tests/quick-tools.test.mjs
bfpm publish plugins/zanford.capture-quick-drc --dry-run --out dist --publisher-id github:45144851 --json
```

Offline fixtures cover DRC, flat and hierarchical reference plans. A live EDA session and WebView2 are required for end-to-end verification. The scanner may flag the fixed Tcl `namespace eval` declaration mandated by the SDK. No user-supplied string is evaluated as Tcl code.

The SDK license is included in `ui/SDK-LICENSE.txt`. Only synthetic example data is included.
