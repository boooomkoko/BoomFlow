# BoomFlow OTA Backend

## 推荐先看

- 1Panel GUI 部署文档: [deploy-1panel-gui.md](./deploy-1panel-gui.md)
- 容器环境变量示例: [.env.example](./.env.example)
- Compose 示例: [docker-compose.yml](./docker-compose.yml)

## 环境变量

- `OTA_HTTP_ADDR` 默认 `:8080`
- `OTA_PUBLIC_BASE_URL` 默认 `http://localhost:8080`
- `OTA_DOWNLOAD_BASE_URL` 可选，用于重写 `latest.yml` 和 Tauri updater JSON 里的下载地址
- `OTA_DATA_DIR` 默认 `./data/ota`
- `OTA_ADMIN_TOKEN` 必填
- `OTA_GITHUB_REPO` 可选，默认 `boooomkoko/BoomFlow`，用于控制台「GitHub 同步」一键拉取发布
- `OTA_GITHUB_TOKEN` 可选，提高 GitHub API 速率限制（匿名 60 次/小时）
- `OTA_GITHUB_PROXY_PREFIX` 可选，GitHub Release 下载加速前缀（如 `https://mirror.example.com/`，也支持 `{url}` 占位符）
- `OTA_CHUNK_SIZE` 默认 `4194304`
- `OTA_MAX_UPLOAD_SIZE` 默认 `2147483648`

## 本地运行

```bash
cd Backend
go run ./cmd/ota-server
```

## 构建二进制

当前仓库没有额外的构建脚本，直接执行：

```bash
cd Backend
CGO_ENABLED=0 go build -o ./ota-server ./cmd/ota-server
```

运行示例：

```bash
OTA_HTTP_ADDR=:8080 \
OTA_PUBLIC_BASE_URL=https://updates.example.com \
OTA_DOWNLOAD_BASE_URL=https://updates.example.com \
OTA_DATA_DIR=./data/ota \
OTA_ADMIN_TOKEN=your-token \
./ota-server
```

## 生产部署建议

- 服务本体只监听内网或 `127.0.0.1`
- HTTPS 终止放在 1Panel 站点层
- `OTA_PUBLIC_BASE_URL` 和 `OTA_DOWNLOAD_BASE_URL` 使用最终公网 HTTPS 域名
- 保留 `OTA_DATA_DIR` 对应的数据目录，升级服务时不要删除

## 管理界面

- 内置 Web 管理页: `/admin`
- 管理页使用 `OTA_ADMIN_TOKEN` 进行鉴权
- 可以直接在浏览器里上传产物、发布版本、修改资源 OTA 版本号、删除发布记录，以及上传维护 7 天有效期的微信群二维码图片

## APIs

管理接口需要请求头：

```text
Authorization: Bearer <OTA_ADMIN_TOKEN>
```

管理接口：

- `GET /api/admin/info`
- `POST /api/admin/uploads/init`
- `PUT /api/admin/uploads/{uploadId}`
- `POST /api/admin/uploads/{uploadId}/complete`
- `POST /api/admin/releases/publish`
- `GET /api/admin/releases`
- `DELETE /api/admin/releases`
- `PATCH /api/admin/releases/version`
- `PATCH /api/admin/releases/notes`
- `GET /api/admin/github/releases`
- `POST /api/admin/github/sync`
- `GET /api/admin/github/sync/status`
- `POST /api/admin/github/sync/cancel`
- `GET /api/admin/telemetry/summary`
- `GET /api/admin/community/wechat-group`
- `POST /api/admin/community/wechat-group`（`multipart/form-data`，字段 `file`、可选 `validDays` / `expiresAt` / `note`）
- `PATCH /api/admin/community/wechat-group`
- `DELETE /api/admin/community/wechat-group`
- `POST /api/admin/plugins/publish`（发布 `.bfpkg` 插件包并原子更新签名目录索引与 `serial`）
- `POST /api/admin/plugins/revoke`（远程吊销指定插件或版本并写入 `revocations`）
- `GET /api/admin/plugins/reports`（查看社区插件违规举报队列）

公开接口：

- `GET /healthz`
- `GET /api/public/releases/latest?channel=stable&platform=win32&arch=x64`
- `GET /api/public/community/wechat-group`（微信群二维码元数据与 7 天有效期状态；传入 `?tag=<metaTag>` 且未变更未过期时返回 `204 No Content`）
- `GET /api/public/community/wechat-group/image`（微信群二维码图片文件）
- `GET /ota/stable/win32/x64/latest.yml`
- `GET /ota/stable/win32/x64/{artifact}`
- `GET /ota/stable/windows/x86_64/{currentVersion}`，用于 Tauri 动态 updater，或返回 `204 No Content`
- `GET /plugins/index.json` & `GET /plugins/index.json.minisig`（带 `ETag` / `If-None-Match` 缓存与独立 Minisign 签名的插件市场目录）
- `GET /plugins/packages/{pluginId}/{version}/{filename}`（带 `X-Checksum-Sha256`、`ETag` 与 `immutable` 缓存的 `.bfpkg` 包分发）
- `GET /plugins/details/{pluginId}/{version}.json`（插件版本详情）
- `GET /api/public/plugins/quality/{pluginId}` & `GET /api/public/plugins/compat/{pluginId}`（插件质量评分明细与 Cadence SPB 兼容性统计）
- `POST /api/public/plugins/compat-vote` & `POST /api/public/plugins/report`（兼容性反馈投票与违规举报）
