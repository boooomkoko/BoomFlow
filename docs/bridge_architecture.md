# BoomFlow Bridge 架构说明

## 概述

BoomFlow Bridge 是连接 Electron 前端和 Allegro SKILL 后端的通信桥梁，采用 TCP Socket 架构实现低延迟、高可靠的双向通信。

## 架构图

```
┌─────────────────┐         ┌──────────────────┐         ┌─────────────────┐
│  Electron App   │         │   TCP Server     │         │  Allegro SKILL  │
│   (Node.js)     │◄───────►│   (Node.js)      │◄───────►│   (Parent)      │
│                 │  TCP    │   (IPC Child)    │  IPC    │                 │
│  main.cjs       │  Socket │  tcp_bridge_     │  stdio  │  boomflow_     │
│                 │         │  server.js       │         │  bridge.il      │
└─────────────────┘         └──────────────────┘         └─────────────────┘
      客户端                      中间桥梁                      父进程
```

## 核心文件

### 1. TCP Server (`Cadence/allegro/tcp_bridge_server.js`)
- **职责**: 作为 Electron 和 Allegro 之间的通信桥梁
- **启动方式**: 由 Allegro SKILL 通过 `ipcBeginProcess` 启动
- **监听端口**: 12345（可通过环境变量 `BOOMFLOW_TCP_PORT` 配置）
- **通信协议**:
  - 接收 Electron 的 JSON 请求（TCP Socket）
  - 通过 stdout 转发给 Allegro（IPC）
  - 通过 stdin 接收 Allegro 响应（IPC）
  - 转发 JSON 响应给 Electron（TCP Socket）

### 2. SKILL Bridge (`Cadence/allegro/boomflow_bridge.il`)
- **职责**: 管理 TCP Server 生命周期，处理命令执行
- **核心功能**:
  - 启动和监控 TCP Server 子进程
  - 接收 TCP Server 的请求（通过 stdout 回调）
  - 执行 SKILL 命令
  - 发送响应给 TCP Server（通过 stdin）
  - 自动重启机制（子进程异常退出时）

### 3. Electron Client (`Frontend/electron/main.cjs`)
- **职责**: 发起命令请求，处理响应
- **核心功能**:
  - 读取 `bridge.ready` 获取 TCP 端口
  - 建立 TCP 连接发送命令
  - 接收并解析响应
  - 错误处理和超时控制

## 通信协议

### Electron → TCP Server (JSON over TCP)
```json
{
  "id": "1772381037375-bf2d5415",
  "command": "axlVersion()",
  "timeout": 45000
}
```

### TCP Server → SKILL (stdout)
```
REQUEST:1772381037375-bf2d5415:axlVersion()
```

### SKILL → TCP Server (stdin)
```
RESPONSE:1772381037375-bf2d5415:OK:"17.4"
```

### TCP Server → Electron (JSON over TCP)
```json
{
  "id": "1772381037375-bf2d5415",
  "status": "OK:\"17.4\""
}
```

## 启动流程

1. **Allegro 加载 SKILL**
   ```skill
   load("<BoomFlow>/Cadence/allegro/boomflow_bridge.il")
   ```

2. **SKILL 启动 TCP Server**
   - 调用 `ipcBeginProcess("node Cadence/allegro/tcp_bridge_server.js")`
   - 注册 stdout/stderr/exit 回调

3. **TCP Server 初始化**
   - 监听端口 12345
   - 通过 stdout 发送 `READY:12345`

4. **SKILL 接收端口信息**
   - 解析 `READY:12345`
   - 写入 `bridge.ready` 文件: `ready tcp 12345`

5. **Electron 连接**
   - 读取 `bridge.ready` 获取端口
   - 建立 TCP 连接准备发送命令

## 命令执行流程

```
1. Electron 发起请求
   ↓ TCP Socket: {"id":"req-123", "command":"axlVersion()", "timeout":45000}

2. TCP Server 接收并转发
   ↓ stdout: REQUEST:req-123:axlVersion()

3. SKILL 接收请求（stdout 回调）
   ↓ 解析请求 ID 和命令
   ↓ 调度执行（轻量级回调 + 定时器）

4. SKILL 执行命令
   ↓ evalstring("axlVersion()")
   ↓ 获取结果: "17.4"

5. SKILL 发送响应
   ↓ stdin: RESPONSE:req-123:OK:"17.4"

6. TCP Server 转发响应
   ↓ TCP Socket: {"id":"req-123", "status":"OK:\"17.4\""}

7. Electron 接收响应
   ↓ 解析 JSON
   ↓ 返回结果给调用方
```

## 关键设计决策

### 1. 为什么使用 TCP Socket？
- **低延迟**: 20-100ms（vs 文件通信的 100-500ms）
- **高可靠**: 操作系统级 IPC，无文件系统依赖
- **并发支持**: 天然支持多个客户端连接
- **无文件 I/O**: 纯内存通信

### 2. 为什么需要中间层（TCP Server）？
- Allegro 的 `ipcBeginProcess` 只能启动子进程，无法连接到已存在的进程
- TCP Server 作为 IPC 子进程，桥接 Electron 和 Allegro
- 隔离网络通信和 SKILL 执行逻辑

### 3. 为什么使用短连接？
- 简单可靠，无需维护连接状态
- 避免连接断开后的重连逻辑
- 对于偶发命令执行场景，短连接更合适

### 4. 为什么保留 bridge.ready 文件？
- **端口发现**: Electron 需要知道 TCP Server 的端口号
- **简单可靠**: 文件是最简单的配置传递方式
- **仅写入一次**: TCP Server 启动时写入，之后不再更新
- **不用于心跳**: 已移除文件修改时间检查，不再作为心跳机制

## 错误处理

### 超时机制
- 默认超时: 45 秒
- TCP Server 每秒检查一次超时请求
- 超时后自动清理并返回错误

### 自动重启
- TCP Server 异常退出时，SKILL 自动重启
- 重启失败时，定时器持续重试
- 日志记录所有重启事件

### 降级策略
- 当前仅支持 TCP 模式
- 如果 IPC 不可用（`ipcBeginProcess` 不存在），启动失败并提示

## 性能指标

| 指标 | 旧架构（文件） | 新架构（TCP） |
|------|---------------|--------------|
| 平均延迟 | 100-500ms | 20-100ms |
| 文件 I/O | 高 | 无 |
| 并发支持 | 单队列 | 多连接 |
| 可靠性 | 中 | 高 |

## 测试和验证

### 快速测试
```bash
# 1. 在 Allegro 中加载
load("<BoomFlow>/Cadence/allegro/boomflow_bridge.il")

# 2. 运行测试脚本
node Cadence/test_tcp_bridge.js

# 3. 在 Electron 中执行任意功能
```

### 详细文档
参见 `docs/tcp_bridge.md` 获取完整的使用指南和故障排查方法。

## 文件清单

```
Cadence/
├── tcp_bridge_server.js      # TCP Server 实现
├── boomflow_bridge.il        # SKILL Bridge 实现
└── test_tcp_bridge.js         # 测试脚本

docs/
└── tcp_bridge.md              # 详细文档
```

## 维护建议

1. **日志监控**: 关注 Allegro 控制台和 Electron 开发者工具的日志
2. **端口冲突**: 如果 12345 端口被占用，修改 `BOOMFLOW_TCP_PORT` 环境变量
3. **性能优化**: 当前短连接模式已足够高效，无需改为长连接
4. **错误处理**: 所有错误都有详细日志，便于排查问题

## 未来改进方向

- [ ] 支持长连接模式（如果需要更高频率的命令执行）
- [ ] 添加请求队列和优先级
- [ ] 支持双向推送（Allegro 主动推送事件给 Electron）
- [ ] 添加性能监控和统计
