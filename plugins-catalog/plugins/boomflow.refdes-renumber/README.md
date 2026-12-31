# 位号重排与反标（boomflow.refdes-renumber）

BoomFlow 插件市场原生双端工作流插件：在 **Allegro** 中按器件位置与层别重排位号（Auto Rename RefDes），再把重排结果 **反标回 OrCAD Capture 原理图**（Back Annotate）。

- 插件 ID：`boomflow.refdes-renumber`
- 版本：`0.4.0`
- 发布者：`boomflow`（`publisherId: github:369915829`）
- 许可：MIT
- 支持：Cadence SPB `16.6 ~ 25.1`（Allegro + OrCAD Capture），BoomFlow Desktop `>= 0.4.0`

## 功能概览

| 宿主 | 工具页 | 命令 | 实现 |
| --- | --- | --- | --- |
| Allegro | 位号重排与反标 - Allegro 位号重排 | `boomflow_refdes_renumber_allegro_run` | 原生 SKILL（`skill/refdes_renumber.il`） |
| Capture | 位号重排与反标 - Capture 反标回原理图 | `boomflow_refdes_renumber_capture_run` | 原生 Tcl（`tcl/refdes_backannotate.tcl`） |

### 第一步：Allegro 位号重排

打开待重排的 `.brd`，在 BoomFlow 工具页「位号重排与反标 - Allegro 位号重排」中设置参数并运行：

- **执行模式**：`仅预览（只读）` 只计算并展示旧位号 → 新位号映射，不修改板卡、不写文件；`执行重排` 真正改名并写出映射文件。
- **层别范围 (Layer Options)**：`BOTH`（默认）/ `TOP` / `BOTTOM`。
- **顶层方向**：默认 `从左到右、从上到下`（Left to Right, Downward）。
- **底层方向**：默认 `从右到左、从上到下`（Right to Left, Downward）。
- **序号位数 (Refdes Digits)**：`1 ~ 5`，默认 `1`（选 2 时 `C1` 变为 `C01`）。
- **前缀过滤**：留空重排全部前缀；也可填 `R,C,U` 仅重排指定前缀。未列入前缀的器件保持原位号，但仍参与全局唯一性校验。
- **保留当前前缀**：始终开启（不提供关闭，避免所有器件变成 `RE`）；不添加 Top/Bottom 的 `T`/`B` 层标识。
- **Sequential**：按位置排序后每个前缀从 1 连续编号；同一前缀在 `BOTH` 时先排顶层（按顶层方向）再排底层（按底层方向），序号连续、全局唯一。
- 方向预设：`ltr_ttb` 从左到右、从上到下；`rtl_ttb` 从右到左、从上到下；`ttb_ltr` 从上到下、从左到右；`btt_ltr` 从下到上、从左到右。

执行成功后会在板卡所在目录生成：

- `Rename.log`：人类可读的 `旧位号 -> 新位号` 映射与汇总。
- `refdes-renumber.map.json`：`boomflow.refdes-renumber.map/v1` 结构化映射，供 Capture 端自动读取。

**安全机制**：

- 重排前请务必保存板卡副本（重排不可逆）；建议先运行「仅预览」核对映射与数量。
- 全局唯一性校验：未改动器件旧位号 + 改动器件新位号不得重复，冲突时直接报错且不改板卡。
- 两阶段重命名：先把待改动器件改为唯一临时位号 `BF_TMP_xxxx`，写映射文件成功后再改为目标位号；任一步失败或取消都会按逆序回滚全部临时改名。
- 声明 `transaction: interactive_undo` 与 `backup: on_first_write`，由 BoomFlow 宿主协商恢复能力。

### 第二步：Capture 反标回原理图

在 Capture 打开对应 `.dsn`，进入 BoomFlow 工具页「位号重排与反标 - Capture 反标回原理图」：

- **位号映射文件**：留空时自动在当前 DSN 目录查找 `refdes-renumber.map.json`（优先）或 `Rename.log`；也可填写映射文件绝对路径。
- **仅预览匹配（只读）**：枚举当前原理图器件并匹配映射，展示每条映射的状态：`will_change`、`unchanged`、`not_found`、`ambiguous`、`prefix_mismatch`、`invalid`，不修改设计。
- **执行反标并保存**：对 `will_change` 项调用 DBO 回写 `Part Reference`（使用宿主 `::BoomFlowCapture::setPartPropertySmart`，兼容多单元器件如 `U1A/U1B` 与层次化复用通道的 Occurrence），刷新页面；默认保存 DSN 并在 DSN 目录写出 `BackAnnotate.log`。
- **反标后保存 DSN**：默认开启（`SavePage` + `DboSession_SaveDesign`）；关闭后仅修改内存设计，需手动保存。
- **反标前备份 .dsn**：默认开启，在 DSN 目录复制 `<name>.dsn.bak-YYYYMMDD-HHMMSS`；备份失败会中止执行。

**匹配与安全规则**：

- 优先按完整有效位号（大小写不敏感）匹配；未命中时去掉尾部单元字母（如 `U1A` → `U1`）再匹配。
- 同一旧位号命中多个不同器件视为 `ambiguous`，不写入，避免误改。
- 新旧位号前缀必须一致（大小写不敏感），否则记为 `prefix_mismatch` 不写入。
- 映射中同一旧位号对应多个新位号、或多个旧位号指向同一新位号视为 `invalid`，执行模式会直接拒绝。
- 修改只作用于唯一匹配到的器件；层次化复用子图按具体通道 Occurrence 更新，不影响兄弟通道。

## 与文章流程的对应关系

| 文章步骤 | 插件对应 |
| --- | --- |
| 重排前保存备份、确认网表同步 | 表单警告 + Capture 自动 `.dsn` 备份；Allegro 端先「仅预览」 |
| Logic > Auto Rename RefDes > Rename，设置 BOTH、顶层左→右/上→下、底层右→左/上→下、删除 T/B、勾选 Preserve current prefixes、Sequential、Digits=1 | Allegro 工具页的层别、方向、位数、前缀过滤参数；始终保留前缀、无 T/B 标识、Sequential |
| 生成 Rename.log | 板卡目录 `Rename.log` + `refdes-renumber.map.json` |
| Capture Tools > Back Annotate（.brd + 网表） | Capture 工具页读取映射直接回写 `Part Reference`（不调用 `pstswp.exe`、不需要网表目录） |
| 检查位号并保存 DSN | 预览/反标明细表、`BackAnnotate.log`、可选自动保存 DSN |

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `allegro.read` | 读取当前板卡器件位号、坐标与层别以计算重排方案 |
| `allegro.write` | 通过 `axlRenameRefdes` 重排当前板卡器件位号 |
| `capture.read` | 枚举当前原理图页面与器件位号以匹配重排映射 |
| `capture.write` | 回写原理图器件 `Part Reference` 位号属性 |
| `fs.read` | 读取位号映射文件（作用域 `$designDir`、`$tempDir`） |
| `fs.write` | 写入 `Rename.log`、映射 JSON、反标报告与 DSN 备份（作用域 `$designDir`、`$tempDir`） |

`network` / `clipboard` / `process` 均为 `false`；不调用外部进程或 `pstswp.exe`。

## 开发与打包

```powershell
bfpm check ./ --json
bfpm test ./ --json
bfpm pack ./ -o dist/boomflow.refdes-renumber-0.4.0.bfpkg --json
bfpm inspect dist/boomflow.refdes-renumber-0.4.0.bfpkg --json
bfpm publish ./ --dry-run --out dist --publisher-id github:369915829 --json
bfpm preview ./ --no-screenshot --json
```

## 限制

- 仅处理当前在 Allegro / Capture 中打开的设计，不解析磁盘上的 `.brd` 或 `.dsn`。
- 不提供 Grid Based 重排、仅重排选中器件、Top/Bottom 标识前缀与跳过字符过滤（跳过字符保持默认 `IOQ` 仅作记录）。
- 反标仅同步位号（`Part Reference`），不处理封装、属性、门/引脚交换与网表回导校验。
- 不使用 `.scr` 录制回放：版本/界面敏感且无法提供可靠预览与回滚。
