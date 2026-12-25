# Desktop OTA（上游默认自托管主源 + GitHub Releases 备用源）

BoomFlow Desktop 使用 Tauri v2 官方 `tauri-plugin-updater` 执行桌面端应用更新，默认配置按仓库区分：

1. **上游仓库（`boooomkoko/BoomFlow`）默认双源模式**：
   - **主源**：自托管 Go OTA 服务 `https://ota.flow.boooom.cn/ota/stable/{{target}}/{{arch}}/{{current_version}}`（有更新返回动态清单，无更新返回 `204`）
   - **备用源**：GitHub Releases 静态清单 `https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json`
   - 正式安装版默认开启：**启动检查、每小时定时查新、后台自动下载、下次启动自动拉起安装**（也可在应用内点击立即安装并重启）；若启动自动拉起或 UAC 取消，已验签安装包缓存会保留在本地并暂停该版本自动拉起，支持断网手动重试。
   - 便携版（`*-portable.zip`）与安装版共用双源查新，但**不自动下载、不拉起 NSIS 安装**，检测到新版后引导跳转 GitHub Releases 手动下载替换。
2. **Fork 仓库 / 零服务器模式（仅 GitHub Releases）**：
   - 当 `BOOMFLOW_GITHUB_REPO` 不为 `boooomkoko/BoomFlow`（或显式设置 `BOOMFLOW_RESOURCE_OTA_BASE_URL=none`）时，仅使用 GitHub Releases 静态 `latest.json`
   - 推送形如 `v0.3.24` 的 Git Tag 即可通过 `.github/workflows/release.yml` 自动编译 Windows NSIS 安装包、生成 `.sig` 签名、便携版 ZIP 与 `latest.json` 并发布到 GitHub Releases
3. **私有部署 / 自托管 OTA 服务（保留完整后端 `Backend/`）**：
   - 设置 `BOOMFLOW_RESOURCE_OTA_BASE_URL`（如 `https://ota.example.com`）或 `BOOMFLOW_RESOURCE_OTA_FEED_URL` 即可指向自有 `Backend/` Go OTA 后端
   - 如需开启启动统计上报，可额外显式设置 `BOOMFLOW_TELEMETRY_BASE_URL`（非官方构建默认关闭遥测）

---

## 一、默认模式：使用 GitHub Releases 发布更新

### 1. 生成 Tauri Updater 签名密钥对（只需一次）

```bash
cd Frontend
npx tauri signer generate -w .tauri-updater/boomflow-updater.key
```

> **安全提醒**：`Frontend/.tauri-updater/*.key` 已被 `.gitignore` 忽略，**切勿提交私钥到任何 Git 仓库**。

### 2. 配置公钥与 GitHub Secrets

1. 将生成的 `.pub` 公钥内容写入 `Frontend/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`（或在 GitHub Actions Variables 中配置 `BOOMFLOW_TAURI_UPDATER_PUBKEY`）。
2. 在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中配置：
   - `TAURI_SIGNING_PRIVATE_KEY`：私钥文件的完整内容
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：私钥密码（若生成时未设密码可留空）

### 3. 发版与验证

更新 `Frontend/package.json`、`Frontend/src-tauri/Cargo.toml`、`Frontend/src-tauri/tauri.conf.json` 中的版本号后，打 tag 推送即可触发 `.github/workflows/release.yml`：

```bash
git tag v0.1.15
git push origin main v0.1.15
```

工作流会自动上传：
- `BoomFlow_<version>_x64-setup.exe`（Windows 安装版）
- `BoomFlow_<version>_x64-setup.exe.sig`
- `BoomFlow_<version>_x64-portable.zip`（Windows 免安装便携版，配置与 WebView2 数据存于同级 `data/` 目录；与安装版共用双源检查更新，但检测到新版后跳转 GitHub Releases 手动下载替换，自托管 OTA 服务端不托管便携版更新包，也不自动触发 NSIS 安装）
- `latest.json`（Tauri v2 标准静态清单，客户端默认拉取此文件）

---

## 二、私有部署 / 自托管 OTA（可选保留方案）

如果需要在内网或自有服务器上独立托管更新包与发布台，仓库完整保留了 `Backend/` Go OTA 服务端与发布脚本：

- Feed template: `/ota/{channel}/{target}/{arch}/{current_version}`
- Dynamic response: `version`, `url`, `signature`, optional `notes`, optional `pub_date`
- 无更新时返回 `204 No Content`

### 私有部署构建与发布脚本

在 `Frontend/` 下可使用：

- `npm run build:desktop`：开源默认构建（明文 `Cadence/` + 原生 `boomflow_bridge_server.exe`，同时产出 NSIS 安装包与免安装便携版 ZIP，无需安装 Cadence）
- `npm run build:desktop:signed`：开源明文构建 + 交互式版本同步与本地私钥签名（同时产出带 `.sig` 签名的 NSIS 安装包与便携版 ZIP）
- `npm run build:desktop:portable`：仅基于当前已编译产物重新打包便携版目录与 ZIP
- `npm run publish:desktop-ota`：自动识别 `*-setup.exe + .sig` 并推送到私有 `Backend/` OTA 服务

构建指向私有 OTA 服务的客户端时，只需在编译/运行时设置：

```powershell
$env:BOOMFLOW_RESOURCE_OTA_BASE_URL='https://ota.example.com'
# 可选：同时开启私有启动统计
$env:BOOMFLOW_TELEMETRY_BASE_URL='https://ota.example.com'
```

## 一句话理解私有 OTA 流程

先安装旧版本桌面程序，再把更高版本签名打包并发布到私有 OTA 服务（下文以 `ota.flow.boooom.cn` + 1Panel 为例），旧版本启动或每小时定时查新发现新版本后自动在后台下载并验签缓存，用户可在应用内点击立即安装并重启，或选择稍后在下次启动时自动拉起安装。

## 1Panel 线上部署后端

如果你的 OTA 后端就部署在 `ota.flow.boooom.cn` 这台 1Panel 服务器上，推荐用这套方式：

- Go 后端进程跑在服务器本机，例如 `127.0.0.1:8080`
- 1Panel 负责域名、HTTPS 证书和反向代理
- 客户端只访问公网 HTTPS 地址 `https://ota.flow.boooom.cn`

这样最稳，也最接近线上真实环境。

### 1. 准备服务目录

下面用 Linux 服务器举例，先在服务器上准备目录：

```bash
mkdir -p /opt/boomflow-ota
mkdir -p /data/boomflow-ota
```

建议约定：

- 程序目录：`/opt/boomflow-ota`
- 数据目录：`/data/boomflow-ota`

## 2. 编译后端程序

在服务器上进入仓库的 `Backend/` 目录后执行：

```bash
cd /path/to/BoomSkill/Backend
CGO_ENABLED=0 go build -o /opt/boomflow-ota/ota-server ./cmd/ota-server
```

如果你是从 CI 或本地上传二进制，也可以直接把编译好的 `ota-server` 放到 `/opt/boomflow-ota/ota-server`。

## 3. 准备后端环境变量

新建环境变量文件 `/opt/boomflow-ota/ota-server.env`：

```bash
OTA_HTTP_ADDR=:8080
OTA_PUBLIC_BASE_URL=https://ota.flow.boooom.cn
OTA_DOWNLOAD_BASE_URL=https://ota.flow.boooom.cn
OTA_DATA_DIR=/data/boomflow-ota
OTA_ADMIN_TOKEN=请替换成你自己的强随机字符串
```

这些变量和代码里的读取位置一致：

- `OTA_HTTP_ADDR`
- `OTA_PUBLIC_BASE_URL`
- `OTA_DOWNLOAD_BASE_URL`
- `OTA_DATA_DIR`
- `OTA_ADMIN_TOKEN`

## 4. 用 systemd 启动后端

推荐把服务交给 `systemd` 管理，这样比手工开一个终端更稳。

新建 `/etc/systemd/system/boomflow-ota.service`：

```ini
[Unit]
Description=BoomFlow OTA Server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/boomflow-ota
EnvironmentFile=/opt/boomflow-ota/ota-server.env
ExecStart=/opt/boomflow-ota/ota-server
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

然后执行：

```bash
systemctl daemon-reload
systemctl enable --now boomflow-ota
systemctl status boomflow-ota
```

如果状态正常，再继续做 1Panel 配置。

## 5. 在 1Panel 里配置域名和 HTTPS

这里按 1Panel 的常见操作路径来写。

### 5.1 创建或确认网站

在 1Panel 面板里：

1. 打开 `网站`
2. 选择 `网站`
3. 如果 `ota.flow.boooom.cn` 还没有站点，就创建一个站点
4. 域名填写 `ota.flow.boooom.cn`

### 5.2 配置反向代理

进入这个站点后，把反向代理指向本机 OTA 服务：

1. 打开站点详情
2. 找到 `反向代理`
3. 代理地址填 `http://127.0.0.1:8080`
4. 保存

这样公网请求 `https://ota.flow.boooom.cn/*` 就会转发到 OTA 后端。

### 5.3 配置 HTTPS 证书

在 1Panel 里给 `ota.flow.boooom.cn` 配好证书：

1. 打开 `网站`
2. 进入 `证书`
3. 申请或导入 `ota.flow.boooom.cn` 的证书
4. 绑定到该站点
5. 开启 HTTPS
6. 建议同时开启强制 HTTPS

这是 OTA 的关键步骤，因为桌面正式包更新最好直接走 HTTPS。

## 6. 先验证后端是否在线

先不要急着发新版，先确认服务通了：

```bash
curl -i https://ota.flow.boooom.cn/healthz
```

正常应看到：

```json
{"ok":true}
```

如果这一步不通，先别继续折腾前端，优先检查：

- `systemctl status boomflow-ota`
- 1Panel 的站点绑定域名是否正确
- 1Panel 反向代理是否指向 `127.0.0.1:8080`
- 证书是否已生效

## 构建旧版本桌面包

OTA 测试一定要有一个“已经安装的旧版本”。

推荐这样做：

- 先把当前版本设为 `0.1.0`
- 构建并安装 `0.1.0`
- 再把版本升到 `0.1.1`
- 发布 `0.1.1`
- 用已经安装的 `0.1.0` 去收更新

### 1. 版本号要一起改三处

发版前请保持这三处版本一致：

- `Frontend/package.json`
- `Frontend/src-tauri/Cargo.toml`
- `Frontend/src-tauri/tauri.conf.json`

## 2. 指向线上 OTA 地址构建

客户端默认 OTA 地址就是 `https://ota.flow.boooom.cn`，但为了避免以后切环境时搞混，建议构建时显式传入：

```powershell
cd e:\Code\BoomSkill\Frontend
$env:BOOMFLOW_RESOURCE_OTA_BASE_URL='https://ota.flow.boooom.cn'
npm.cmd install
npm.cmd run build:desktop:signed
```

如果你本地私钥放在默认位置 `Frontend/.tauri-updater/boomflow-updater.key`，上面的脚本会自动读取。

构建完成后，当前仓库通常会产出：

- `Frontend/src-tauri/target/release/bundle/nsis/BoomFlow Desktop_<version>_x64-setup.exe`
- `Frontend/src-tauri/target/release/bundle/nsis/BoomFlow Desktop_<version>_x64-setup.exe.sig`

先安装这个旧版本安装包。

## 发布新版本到 ota.flow.boooom.cn

假设你已经安装了 `0.1.0`，现在要发布 `0.1.1`。

### 1. 把版本升到新版本

把下面三处一起改到 `0.1.1`：

- `Frontend/package.json`
- `Frontend/src-tauri/Cargo.toml`
- `Frontend/src-tauri/tauri.conf.json`

## 2. 重新构建签名包

```powershell
cd e:\Code\BoomSkill\Frontend
$env:BOOMFLOW_RESOURCE_OTA_BASE_URL='https://ota.flow.boooom.cn'
npm.cmd run build:desktop:signed
```

## 3. 发布到线上 OTA 后端

使用当前仓库自带脚本发布：

```powershell
cd e:\Code\BoomSkill\Frontend
$env:BOOMFLOW_OTA_SERVER_URL='https://ota.flow.boooom.cn'
$env:BOOMFLOW_OTA_ADMIN_TOKEN='替换成服务器上的 OTA_ADMIN_TOKEN'
npm.cmd run publish:desktop-ota -- --channel stable --platform windows --arch x86_64 --notes "BoomFlow Desktop 0.1.1"
```

这个脚本会自动调用后端的：

- `POST /api/admin/uploads/init`
- `PUT /api/admin/uploads/{uploadId}`
- `POST /api/admin/uploads/{uploadId}/complete`
- `POST /api/admin/releases/publish`

## 在线验证 OTA

服务发版后，可以直接用线上地址验证。

### 1. 验证旧版本会不会收到更新

比如服务器已经有 `0.1.1`，你本地装的是 `0.1.0`，那么可以请求：

```bash
curl -i https://ota.flow.boooom.cn/ota/stable/windows/x86_64/0.1.0
```

预期结果：

- 如果有更新，返回 updater JSON
- JSON 里会有 `version`、`url`、`signature`

### 2. 验证最新版会不会正确返回无更新

```bash
curl -i https://ota.flow.boooom.cn/ota/stable/windows/x86_64/0.1.1
```

预期结果：

- 如果 `0.1.1` 已经是最新版本，返回 `204 No Content`

### 3. 用桌面程序实际收更新

打开你已经安装好的旧版本桌面程序，然后进入：

- `Settings`
- `App Update`

正常情况下会看到状态大致这样变化：

- `checking`
- `available` 或直接 `downloading`
- `downloaded`

下载完成后，界面会显示 `Apply & Restart`，点它即可执行安装和重启。

## 线上测试时最容易踩的坑

- 没有先安装旧版本，直接拿新版本测 OTA
- 三个版本号没有一起改
- 构建时没有走签名脚本，导致没有 `.sig`
- `OTA_ADMIN_TOKEN` 和发布脚本里的 token 不一致
- 1Panel 反向代理没有指向 `127.0.0.1:8080`
- HTTPS 证书没配好，客户端请求线上地址失败
- 旧版本构建时没有显式指定 `BOOMFLOW_RESOURCE_OTA_BASE_URL`

## 典型异常和排查方式

### 构建时报错 `A public key has been found, but no private key`

意思是：

- 你的应用已经配置了 updater 公钥
- 但当前构建环境没有提供对应私钥

优先使用：

```powershell
npm.cmd run build:desktop:signed
```

### `/healthz` 正常，但 OTA 路径返回 `404`

优先排查：

- 当前服务器上是否真的已经发布过对应版本
- 1Panel 站点是不是把全部路径都代理到后端了
- 服务器运行的是否是最新 OTA 后端代码

### 程序里一直看不到更新

优先排查：

- 安装的客户端版本是否确实低于服务器版本
- 构建旧版本时是否指向了 `https://ota.flow.boooom.cn`
- 设置页里 `Feed URL` 是否符合预期

## 当前仓库支持的环境变量

客户端构建常用：

- `BOOMFLOW_RESOURCE_OTA_BASE_URL`
- `BOOMFLOW_RESOURCE_OTA_FEED_URL`
- `TAURI_SIGNING_PRIVATE_KEY`
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
- `BOOMFLOW_TAURI_LOCAL_SIGNING_KEY_PATH`

发布脚本常用：

- `BOOMFLOW_OTA_SERVER_URL`
- `BOOMFLOW_OTA_ADMIN_TOKEN`
- `BOOMFLOW_TAURI_OTA_ARTIFACT_DIR`
- `BOOMFLOW_TAURI_OTA_CHANNEL`
- `BOOMFLOW_TAURI_OTA_PLATFORM`
- `BOOMFLOW_TAURI_OTA_ARCH`
- `BOOMFLOW_TAURI_OTA_VERSION`
- `BOOMFLOW_TAURI_OTA_NOTES`

兼容旧名称的 fallback：

- `BOOMFLOW_RESOURCE_OTA_SERVER_URL`
- `BOOMFLOW_RESOURCE_OTA_ADMIN_TOKEN`

## 官方文档参考

1Panel 官方文档入口：

- `https://1panel.cn/docs/`
- `https://1panel.cn/docs/v1/user_manual/websites/website/`
- `https://1panel.cn/docs/v1/user_manual/websites/proxy/`
- `https://1panel.cn/docs/v1/user_manual/websites/ssl/`

如果你后面希望，我也可以再把这份文档继续拆成两份：

- 一份只讲 1Panel 服务器部署
- 一份只讲桌面端发版与 OTA 验证

## P1 安全说明

BoomFlow Desktop 当前使用 Tauri 官方 updater 执行应用 OTA，更新包由 minisign 公钥校验。仓库中的 `src-tauri/tauri.conf.json` 和 `resource_update.rs` 只保存公钥；私钥必须只存在于本地构建机或 CI Secret，不能提交到仓库。

客户端构建/运行时的 updater 配置优先级：

1. `BOOMFLOW_TAURI_UPDATER_PUBKEY`：覆盖默认 minisign 公钥，用于公钥轮换或独立环境。
2. `BOOMFLOW_RESOURCE_OTA_FEED_URL`：完整覆盖 updater feed URL 模板（支持静态 JSON 或占位符模板）。
3. `BOOMFLOW_RESOURCE_OTA_BASE_URL`：切换或禁用（`none`/`off`）自托管 OTA 后端域名，客户端会拼接 `/ota/{channel}/{{target}}/{{arch}}/{{current_version}}`；上游默认仓库 `boooomkoko/BoomFlow` 未显式覆盖时默认启用 `https://ota.flow.boooom.cn` 作为主源。
4. `BOOMFLOW_RESOURCE_OTA_FALLBACK_FEED_URL`：覆盖或禁用（`none`/`off`）备用源；默认回退到 GitHub Releases 静态清单 `https://github.com/{BOOMFLOW_GITHUB_REPO}/releases/latest/download/latest.json`（Fork 仓库在未配置 `BOOMFLOW_RESOURCE_OTA_BASE_URL` 时仅使用该静态清单）。
5. 启动统计遥测默认关闭，仅在显式配置 `BOOMFLOW_TELEMETRY_BASE_URL` 时启用。

历史上的 `RESOURCE_OTA` 命名现在仅作为兼容配置名称使用；实际更新路径是 Tauri app updater，不再执行 Electron 时代的资源热更新。轮换公钥时必须同步完成客户端新包构建、服务端新签名发布和旧版本兼容验证。

`opener:default` 目前保留，用于避免破坏已有外链打开行为；后续若要继续收敛权限，需要先盘点所有外链和文件打开入口，再改为更细的 capability。
