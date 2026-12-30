# Gerber / .art / .drl / .rou 光绘查看器（`eda.gerber-viewer`）

在 BoomFlow Desktop 内直接导入 Allegro 光绘输出的 `.art` 文件（以及标准 RS-274X Gerber、`nctape` 生成的 `.drl` 钻孔文件和 `ncroute` 生成的 `.rou` 铣槽文件），以分层 Canvas 方式查看、叠加与测量，无需启动 Allegro、无需任何文件系统权限。

## 为什么可以纯前端实现

Allegro 通过 `artwork` 生成的 `.art` 文件本质就是 **RS-274X 格式的 ASCII Gerber 文本**（仅扩展名不同于常见的 `.gbr`）；`nctape` 生成的 `.drl` 与 `ncroute` 生成的 `.rou` 则是 **ASCII Excellon NC Drill / NC Route 文本**。因此本插件采用 `webui` 类型：在 BoomFlow 的隔离 `bfplugin://` iframe 中内置纯 ES2022 的 RS-274X / Excellon 解析器与 Canvas 2D 渲染器，用户通过文件选择器或拖拽把本地文件交给浏览器的 File API 读取，全程不经过宿主文件系统、不调用任何外部进程或网络。

## 功能

- **导入**：点击「导入」或把文件拖入画布，自动识别 RS-274X 与 Excellon，支持一次导入多个文件叠加；兼容 `.art` / `.gbr` / `.ger` / `.gtl` / `.gbl` / `.gts` / `.gbs` / `.gto` / `.gbo` / `.gko` 与 `.drl` / `.rou` / `.xln` / `.nc` / `.drill`。
- **RS-274X 解析**：
  - `%FS` 坐标格式（L/T 零省略、A/I 绝对/增量、任意整/小数位）、`%MO` / `G70` / `G71` 单位
  - `%ADD` 标准光圈（C 圆、R 矩形、O 椭圆、P 多边形，均支持 `X` 分隔尺寸与带孔光圈）与 `%AM` 光圈宏（原语 1 圆、4 轮廓、5 多边形、6 摩尔纹、7 四缺口热焊盘、20 向量线、21/22 矩形，支持 `$n` / `#n` 参数、四则表达式与 `exposure` 0/1 挖空；旋转按规范围绕宏原点）；兼容 Allegro 传统宏光圈写法 `%ADD11MACRO11*%`
  - `D01` 线/圆弧、`D02` 移动、`D03` 曝光；`G01/G02/G03` 可与坐标写在同一数据块（Allegro 实际格式，如 `G01X320780Y146680D02*`、`G03X...I...J...D01*`）；`G74`/`G75` 圆弧按插值方向计算扫角（对不合规的 G74 多象限弧同样兼容）；`G36/G37` 区域填充（弧边界精确离散）
  - `%LPD` / `%LPC` 正负片按文件顺序逐条生效，负片以 `destination-out` 仅在图层内部挖空，不影响其它图层；`%IPNEG` 整图负片
  - 支持 Allegro 将多个扩展参数打包在同一 `%...%` 块内的写法（如 `%FSLAX25Y25*MOIN*%`、`%IR0*IPPOS*OFA...*MIA0B0*SFA1.00000B1.00000*%`），并解析 `%IR` 旋转、`%MI` 镜像、`%OF` 偏移、`%SF` 缩放；`%SR` 步进重复、`%LN` 层名、`G04` 注释、`%TF/%TA/%TO/%TD` 属性安全忽略
- **Excellon 钻孔 / NC Route 解析**：`M48` 头部、`METRIC` / `INCH`（含 `LZ` / `TZ` 零省略）、`;FILE_FORMAT=I:D`、`;TYPE=PLATED/NON_PLATED`、`TxxC<dia>` 刀具表、`Txx` 选刀、绝对/增量（`G90`/`G91`）坐标、`R` 重复孔、`G85` 与 `M15/M16` 槽孔、`G00/G01` 直线路由、`G02/G03` 圆弧路由（`I/J` 圆心偏移与 `R` 半径，顺/逆时针扫角）、`M30` 结束；刀具表映射为圆形光圈，按刀径以圆头线/圆弧渲染铣槽，孔位与槽可直接与铜层/阻焊层叠加对齐，详情面板按 T 码显示孔径与孔数/槽段数统计。
- **图层控制**：按文件名自动推断常见 Gerber/钻孔配色；图层栏顶部提供「全部显示 / 全部隐藏」总开关，一键关闭所有图层，再次拨回可恢复关闭前各层的可见状态；每层独立显示/隐藏、颜色、不透明度、删除；D 码光圈 / T 码刀具、坐标范围与格式/警告详情面板（若当前层坐标范围与可见其它层不重叠会给出提示）。
- **两层差异比对（`C` / 工具栏「比对」）**：在图层栏选择 A、B 两层，按最终成像像素做异或差分高亮——仅 A 层有标红、仅 B 层有标蓝、两层重合压成淡灰，状态栏显示差异占比与三色像素统计。支持缩放、平移、旋转、镜像与正负片极性，退出比对后恢复之前的可见状态。前提是两层坐标系统（单位、原点、镜像/旋转）已对齐。
- **视图操作**：滚轮以指针为中心缩放、拖拽平移、适配视图（按当前可见层聚焦；仅显示一层或可见内容移出视野时自动适配）、旋转 90°、水平镜像、网格、mm/inch 坐标读数、快捷键（`F` 适配、`+`/`-` 缩放、`R` 旋转、`G` 网格）。细线/细槽设有最小显示线宽，缩小到全板视图时仍可辨认。
- **主题适配**：通过 `@boomflow/sdk` 同步 BoomFlow 7 套 shadcn 主题与明暗模式，兼容 400px 侧栏与宽屏工作台。

## 安装

在 BoomFlow Desktop 中：**插件市场 → 从本地 `.bfpkg` 安装**，选择 `dist/eda.gerber-viewer-1.3.6.bfpkg`（需 BoomFlow 0.4.3+，修复了 Windows WebUI 握手问题）；也可以直接用系统浏览器打开 `ui/index.html` 离线使用，导入与渲染功能完全一致。

## 权限与安全

| 权限 | 声明 | 说明 |
| --- | --- | --- |
| `allegro.read` / `allegro.write` | `false` | 不读取或修改板卡 |
| `fs.read` / `fs.write` | `false` | 不访问宿主文件系统 |
| `network` | `false` | 不发起任何网络请求（CSP `connect-src 'none'`） |
| `process` | `false` | 不启动外部进程 |
| `requiresCapabilities` | `webui.sandbox.v1` | 仅依赖隔离 WebUI 沙箱 |

所有 UI 资源位于 `ui/`，通过相对路径加载零依赖 `@boomflow/sdk` 客户端（`ui/sdk.js`），无内联脚本、无 `localStorage` / `indexedDB`、无 loopback 连接。

## 边界说明

- 光绘仅支持 **RS-274X** Gerber（X2 属性安全忽略，不参与成像）；钻孔与铣槽仅支持 **ASCII Excellon**（Allegro `nctape` / `ncroute` 标准输出）。不支持 Gerber X3 新增图元、ODB++、二进制 Excellon、IPC-D-356 钻孔文本的孔位可视化；若 `.drl` / `.rou` 实际是二进制或 IPC-D-356 文本，会给出警告而不生成孔位。
- Excellon 坐标按 `;FILE_FORMAT=I:D` 与 `METRIC/INCH,LZ/TZ` 解析；Allegro `nctape` / `ncroute` 在 `nc_param.txt` 设为 `HEADER none` 时输出的 `.drl` / `.rou` 不含 `;FILE_FORMAT`，此时依据实际坐标位数、刀具直径（相邻槽端点或孔位间距不得小于刀径，否则会把孔折叠到一起）与 `;EXTENTS` 板尺度提示自动推断定点格式（支持 `5:5` 等 10 位坐标，`;EXTENTS` 按 mil/0.01 mm 等数据库单位做尺度参考，不与坐标直接同单位比较），并在详情面板的警告中注明推断结果；仍无法判断时按 `2:4` LZ 兜底。如与导出设置不同，请核对详情面板中的格式、孔径与坐标范围。
- `%AM` 光圈宏按 Ucamco 规范支持原语 1/4/5/6/7/20/21/22、参数表达式与 exposure 0/1；热焊盘（原语 7）按四缺口环形精确绘制，旋转围绕宏原点。极罕见的原语会记录警告并跳过。
- 矩形/椭圆光圈（R/O）的 `D01` 扫掠按光圈尺寸沿轨迹绘制；多边形/宏光圈用于 `D01` 时按等效线宽描边近似（`D01` 扫掠宏光圈本身不符合 RS-274X 规范），`D03` 曝光均按精确形状绘制。
- 区域（`G36/G37`）按 `evenodd` 规则填充，复杂自交区域的孔洞语义可能与专业 CAM 软件存在差异。
- 文件仅保存在浏览器内存中，刷新或关闭工具页后需重新导入；不写盘、不上传。

## 验证

- `bfpm check --json`：0 error
- `bfpm test --json`：manifest / scan / form 全通过
- `bfpm preview --no-screenshot --json`：WebUI 加载与主题矩阵通过
- `bfpm pack` + `bfpm inspect`：生成并记录 `.bfpkg` SHA-256
- 使用真实 Cadence Allegro 16.6 输出的 `TOP.art` / `GND.art`（负片铺铜）/ `SOLDERMASK_TOP.art` / `BOTTOM.art` / `DRILL_DRAWING.art` 回归验证：单位 INCH、0 警告、区域/圆弧/宏光圈与叠层对齐均正确
