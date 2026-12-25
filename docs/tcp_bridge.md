# TCP Bridge 通信架构

## 架构概览

```
Electron (Node.js)  ←→  TCP Server (Node.js)  ←→  Allegro SKILL
     客户端              中间桥梁 (IPC子进程)        父进程
```

### 核心组件

1. **TCP Server** (`Cadence/allegro/tcp_bridge_server.js`)
   - 由 Allegro SKILL 通过 `ipcBeginProcess` 启动
   - 监听固定端口 12345（可通过环境变量 `BOOMFLOW_TCP_PORT` 覆盖）
   - 接收 Electron 的 JSON 请求，通过 stdout 转发给 Allegro
   - 接收 Allegro 的响应（通过 stdin），转发回 Electron

2. **Allegro SKILL** (`Cadence/allegro/boomflow_bridge.il`)
   - 启动并管理 TCP Server 子进程
   - 监听 TCP Server 的 stdout 接收请求
   - 执行 SKILL 命令
   - 通过 stdin 发送响应给 TCP Server

3. **Electron Client** (`Frontend/electron/main.cjs`)
   - 读取 `bridge.ready` 获取 TCP 端口
   - 建立 TCP 连接发送命令
   - 接收响应并处理结果

## 通信流程

### 1. 启动阶段
```
Allegro SKILL
  ↓ ipcBeginProcess("node Cadence/allegro/tcp_bridge_server.js")
TCP Server 启动
  ↓ stdout: "READY:12345"
SKILL 接收端口号
  ↓ 写入 bridge.ready
bridge.ready 内容: "ready tcp 12345"
```

### 2. 命令执行
```
Electron
  ↓ 读取 bridge.ready 获取端口
  ↓ TCP 连接 127.0.0.1:12345
  ↓ 发送 JSON: {"id":"req-123", "command":"axlVersion()", "timeout":45000}
TCP Server
  ↓ stdout: "REQUEST:req-123:axlVersion()"
SKILL
  ↓ 执行命令
  ↓ stdin: "RESPONSE:req-123:OK:\"17.4\""
TCP Server
  ↓ 转发 JSON: {"id":"req-123", "status":"OK:\"17.4\""}
Electron
  ↓ 接收响应并处理
```

## 使用指南

### 在 Allegro 中加载

```skill
load("<BoomFlow>/Cadence/allegro/boomflow_bridge.il")
```

应该看到：
```
>>BoomFlow TCP bridge server started: <cid>
>>BoomFlow TCP bridge ready on port: 12345
>>BoomFlow TCP bridge ready: C:\Users\...\Temp\boomflow_bridge
```

### 检查状态

```bash
# 查看 bridge.ready 文件
cat %TEMP%\boomflow_bridge\bridge.ready
# 输出: ready tcp 12345

# 查看 TCP 监听端口
netstat -ano | findstr "LISTENING" | findstr "127.0.0.1:12345"
```

### 在 Electron 中使用

启动 Electron 应用，执行任何功能（如 Place Silk），查看日志：
```
[tcp-bridge] Sending request: 1772381037375-bf2d5415
[tcp-bridge] Request done: 1772381037375-bf2d5415 (OK)
```

## 验证方法

### 方法 1: 查看日志

**Electron 日志**
```
[tcp-bridge] Sending request: 1772376695009-3379fd7f
[tcp-bridge] Request done: 1772376695009-3379fd7f (OK)
```

**Allegro 控制台**
```
>>BoomFlow TCP bridge: received request 1772376695009-3379fd7f
>>BoomFlow TCP bridge: sent response for request 1772376695009-3379fd7f
```

**TCP Server 日志（stderr）**
```
[TCP] Server listening on port 12345
[TCP] Client connected: 127.0.0.1:54321
[TCP] Request received: 1772376695009-3379fd7f
[TCP] Response sent: 1772376695009-3379fd7f
[TCP] Client disconnected: 127.0.0.1:54321
```

### 方法 2: 使用测试脚本

```bash
# 在项目根目录运行
node Cadence/test_tcp_bridge.js
```

应该看到：
```
bridge.ready content: ready tcp 12345

Connecting to TCP bridge on port 12345...
✓ Connected!

Sending request: {"id":"test-1772376695009","command":"axlVersion()","timeout":5000}

✓ Response received: {"id":"test-1772376695009","status":"OK:\"17.4\""}

✓ TCP communication verified!
```

### 方法 3: 使用 PowerShell 测试连接

```powershell
# 读取端口号
$port = (Get-Content "$env:TEMP\boomflow_bridge\bridge.ready" | Select-String -Pattern "tcp (\d+)").Matches.Groups[1].Value

# 测试连接
Test-NetConnection -ComputerName 127.0.0.1 -Port $port

# 应该显示：
# TcpTestSucceeded : True
```

## 性能优势

| 指标 | 旧架构（文件通信） | 新架构（TCP 通信） |
|------|-------------------|-------------------|
| 延迟 | 100-500ms | 20-100ms |
| 文件 I/O | 高（频繁读写） | 无（纯内存） |
| 并发支持 | 单队列 | 多连接 |
| 可靠性 | 中（依赖文件系统） | 高（操作系统级 IPC） |

## 故障排查

### TCP Server 未启动

**症状**: Electron 报错 "SESSION_BRIDGE_OFFLINE"

**检查**:
1. Node.js 是否安装: `node --version`
2. `tcp_bridge_server.js` 是否存在
3. 查看 Allegro 控制台错误信息

**解决**:
- 重新加载 `boomflow_bridge.il`
- 检查 Node.js 路径是否在 PATH 中

### 端口连接失败

**症状**: Electron 连接超时

**检查**:
1. 防火墙是否阻止 localhost 连接
2. `bridge.ready` 文件中的端口号是否正确
3. 端口是否被占用: `netstat -ano | findstr "12345"`

**解决**:
- 修改环境变量 `BOOMFLOW_TCP_PORT` 使用其他端口
- 关闭占用端口的程序

### 命令执行失败

**症状**: 收到错误响应或超时

**检查**:
1. SKILL 语法是否正确
2. BoomFlow 运行时是否已加载
3. Allegro 控制台的错误信息

**解决**:
- 在 Allegro 中手动执行命令验证语法
- 重新加载 BoomFlow 运行时

### 客户端端口频繁变化

**说明**: 这是正常现象

Electron 每次发起 TCP 连接时，操作系统会自动分配临时端口（ephemeral port）。日志中显示的客户端端口（如 52078, 57820）是正常的，不影响功能。

**服务端端口**: 固定 12345
**客户端端口**: 随机分配（正常行为）

## 技术细节

### 协议格式

**Electron → TCP Server (JSON over TCP)**
```json
{"id": "req-123", "command": "axlVersion()", "timeout": 45000}
```

**TCP Server → SKILL (stdout)**
```
REQUEST:req-123:axlVersion()
```

**SKILL → TCP Server (stdin)**
```
RESPONSE:req-123:OK:"17.4"
```

**TCP Server → Electron (JSON over TCP)**
```json
{"id": "req-123", "status": "OK:\"17.4\""}
```

### 连接模式

当前使用**短连接**模式：
- 每次请求建立新连接
- 请求完成后关闭连接
- 简单可靠，无需维护连接状态

### 超时机制

- 默认超时: 45 秒
- TCP Server 每秒检查一次超时请求
- 超时后自动清理并返回错误

### 端口配置

默认端口: 12345

修改端口:
```bash
# Windows
set BOOMFLOW_TCP_PORT=54321

# 或在 SKILL 启动前设置
```

## 与旧架构对比

### 旧架构（已废弃）
- PowerShell FileSystemWatcher 监听文件变化
- 文件轮询和 nudge 机制
- 高文件 I/O，延迟较高
- 依赖文件系统可靠性

### 新架构（当前）
- TCP Socket 直接通信
- 无文件 I/O（仅 bridge.ready 用于端口发现）
- 低延迟，高可靠性
- 操作系统级 IPC 保证

## 文件清单

### 核心文件
- `Cadence/allegro/tcp_bridge_server.js` - TCP Server 实现
- `Cadence/allegro/boomflow_bridge.il` - SKILL 桥梁实现
- `Frontend/electron/main.cjs` - Electron 客户端实现

### 测试文件
- `Cadence/test_tcp_bridge.js` - 独立测试脚本

### 文档
- `docs/tcp_bridge.md` - 本文档（统一文档）

### 运行时文件
- `%TEMP%\boomflow_bridge\bridge.ready` - 端口信息文件（仅在启动时写入一次）

**注意**: `bridge.ready` 文件仅用于端口发现，不再用于心跳检测。文件内容在 TCP Server 启动后写入一次，之后不会更新。
