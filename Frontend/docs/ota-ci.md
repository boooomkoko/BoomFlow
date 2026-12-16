# Tauri OTA CI（GitHub Actions 默认 + 私有 Gitea 可选）

BoomFlow Desktop 使用 Tauri v2 官方 updater 与签名 Windows NSIS 安装包。

## 1. 默认方式：GitHub Actions 发布到 GitHub Releases 并自动同步主选 OTA 服务器

- Workflow: `.github/workflows/release.yml`
- Build command: `npm run build:desktop`（开源构建：打包明文 `Cadence/` + 零依赖原生 Go 桥接 `boomflow_bridge_server.exe`，**同时产出** Windows NSIS 安装包与免安装便携版 `BoomFlow_<version>_x64-portable.zip`，无需安装 Cadence）
- 客户端默认更新源顺序（仅官方仓库 `boooomkoko/BoomFlow`，Fork 默认仅使用自身 GitHub Releases；便携版使用相同的双源检查更新，但检测到新版后仅跳转 GitHub Releases 手动下载便携包，自托管 OTA 服务端不托管便携版包）：
  1. 主选：`https://ota.flow.boooom.cn/ota/stable/{{target}}/{{arch}}/{{current_version}}`（可通过 `BOOMFLOW_RESOURCE_OTA_BASE_URL` 覆盖，设为 `none` 可关闭）
  2. 备选：`https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json`（可通过 `BOOMFLOW_RESOURCE_OTA_FALLBACK_FEED_URL` 覆盖，设为 `none` 可关闭）
- Manifest generator: `node scripts/generate-github-latest-json.cjs`
- Primary server sync: `node scripts/publish-tauri-ota.cjs`（支持 `--notes-file`，发布完 GitHub Release 后自动分片上传并重试最多 3 次）
- Manual resync workflow: `.github/workflows/sync-ota.yml`（在 `ubuntu-latest` 上免编译手动触发，可将最新或指定历史 Tag 反向推送到主选 OTA 服务器）

### 需配置的 GitHub Actions Secrets / Variables

- Secret `TAURI_SIGNING_PRIVATE_KEY`：Tauri minisign 私钥内容（未配置时仍会构建并上传安装包，仅跳过 `.sig`、`latest.json` 与主服同步）
- Secret `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：私钥密码（无密码可留空）
- Secret `BOOMFLOW_OTA_ADMIN_TOKEN`：与自托管 `Backend/` 的 `OTA_ADMIN_TOKEN` 一致；配置后发版会自动同步到主选 OTA 服务器
- Variable `BOOMFLOW_OTA_SERVER_URL`（可选）：主选 OTA 上传地址，默认 `https://ota.flow.boooom.cn`
- Variable `BOOMFLOW_RESOURCE_OTA_BASE_URL`（可选）：覆盖客户端内置主选 OTA 域名（设为 `none` 则仅走备选源）
- Variable `BOOMFLOW_RESOURCE_OTA_FALLBACK_FEED_URL`（可选）：覆盖客户端内置备选 updater feed URL（设为 `none` 则关闭回退）
- Variable `BOOMFLOW_TELEMETRY_BASE_URL`（可选）：匿名启动统计上报地址；官方仓库 `boooomkoko/BoomFlow` 发布构建默认 `https://ota.flow.boooom.cn`，Fork 默认关闭，设为 `none` 可关闭
- Variable `BOOMFLOW_TAURI_UPDATER_PUBKEY`（可选）：覆盖 `src-tauri/tauri.conf.json` 中的默认公钥

触发方式：推送 `v*` 标签（如 `git tag v0.1.15 && git push origin v0.1.15`）或在 GitHub Actions 页面手动触发 `workflow_dispatch`。

---

## 2. 私有部署方式：Gitea Actions + 自托管 OTA 服务

如果你在自有服务器部署了 `Backend/` Go OTA 后端与 Gitea Runner，可继续使用 `.gitea/workflows/publish-ota.yml`：

- Build command: `npm run build:desktop`（明文开源包）或 `npm run build:desktop:signed`（本地交互式改版本号 + Tauri 私钥签名）
- Publish command: `npm run publish:desktop-ota`

### 需配置的 Gitea Actions Secrets

- `BOOMFLOW_RESOURCE_OTA_SERVER_URL`（同时建议设为客户端构建时的 `BOOMFLOW_RESOURCE_OTA_BASE_URL`）
- `BOOMFLOW_RESOURCE_OTA_ADMIN_TOKEN`
- `TAURI_SIGNING_PRIVATE_KEY`
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（可选）

### 注意事项

- Windows 构建 Runner 需要安装 Node.js 20+、Rust/Cargo、Go 1.21+（用于编译 `Native/cadence_bridge_server`）。
- 若使用 NSIS 打包，签名产物为 `*-setup.exe` 与 `*-setup.exe.sig`。
- 自托管后端在当前版本已是最新时返回 `204 No Content`。
