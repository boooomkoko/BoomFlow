# BoomFlow Capture Bridge 调试指南

## 概览

Capture Bridge 默认监听 `127.0.0.1:8330`。当前架构采用轻量核心 + 按需加载模块，并优先启动外置 router：

- `capture_router_server.js` / `boomflow_bridge_server.exe` 负责 TCP、认证、心跳和命令队列。
- `capture_bridge.tcl` 是轻量主入口，OrCAD Capture 启动时只加载核心通信、JSON 解析与模块热加载器，不预加载业务模块。
- `tools/*.tcl` 按命令按需加载（`dbo_common`、`design_session`、`bom`、`reannotate`、`nc_annotation`、`offpage_common`、`offpage`、`offpage_audit`、`library_place`、`debug_selection`）。
- 每次执行命令前会自动检测核心文件与依赖模块的 `mtime + size`，修改任意 `.tcl` 文件后**免重启 Capture 自动热更新**。
- `ping` / `status` 由 router 直接响应，所以 BOM 或批量 offpage 正在执行时仍能返回在线和 busy 状态。
- 如果 Node/router 启动失败，脚本会回退到旧的 Tcl socket 模式。

## 认证协议

1. 连接后服务端发送一行 JSON：`{"challenge":"<hex_string>"}`
2. 客户端计算 `hmac = HMAC-SHA256(HMAC_KEY, challenge)`
3. 发送请求：`{"id":"xxx","command":"<cmd>","params":{...},"timeout":300000,"hmac":"<mac>"}\n`
4. 服务端返回一行 JSON 响应

HMAC_KEY = `boomflow-bridge-hmac-v1-9f3a7c2e8d1b`

## 使用方式

```bash
cd <repo-root>
python Cadence/capture/debug_bridge.py <command> [params_json]
```

## 常用命令

### ping / status

```bash
python Cadence/capture/debug_bridge.py ping
python Cadence/capture/debug_bridge.py status
```

router 模式下返回里会包含 `mode: "router"`、`busy`、`activeCommand` 和 `pendingCount`。

### listModules

查看各按需模块的加载状态和过期标记：

```bash
python Cadence/capture/debug_bridge.py listModules
```

### reload

修改 `capture_bridge.tcl` 或 `tools/*.tcl` 后通常**无需手动 reload**（下一次命令会自动热重载变更文件）。如需手动强制重载核心并清空所有已加载模块缓存：

```bash
python Cadence/capture/debug_bridge.py reload
```

如需重启 router 进程与端口：

```bash
python Cadence/capture/debug_bridge.py reload '{"restart":true}'
```

### debugSelection

在 Capture 原理图中选中对象后执行：

```bash
python Cadence/capture/debug_bridge.py debugSelection
```

### createOffpage

```bash
python Cadence/capture/debug_bridge.py createOffpage '{"direction":"input","mode":"wire-net"}'
python Cadence/capture/debug_bridge.py createOffpage '{"direction":"output","mode":"wire-net"}'
python Cadence/capture/debug_bridge.py createOffpage '{"direction":"input","mode":"offpage"}'
python Cadence/capture/debug_bridge.py createOffpage '{"direction":"output","mode":"offpage"}'
python Cadence/capture/debug_bridge.py createOffpage '{"direction":"bidirectional","mode":"offpage"}'
```

参数：

- `direction`: `input` | `output` | `bidirectional`
- `mode`: `wire-net` | `offpage`

`wire-net` mode:

- selecting wires, ports, or pins keeps the existing behavior
- selecting a part expands its unconnected pins and creates short wires + net aliases from pin names
- selected pins and part-expanded pins share the same wire + net alias placement path
- selected pins are sorted by pin number when available; pins without pin number keep the original placement order
- connected pins are skipped via `GetWire`
- metric pages are rejected because `PlaceWire` / `PlaceNetAlias` use inch coordinates
