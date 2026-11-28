# Good Tools (Cloud Run)

个人工作台，单容器同时提供：
- **`/`**：极简导航首页
- **`/tools/`**：内置构建好的 [IT-Tools](https://github.com/CorentinTh/it-tools) 工具箱
- **`/drop`**：带访问密码的个人跨设备中转站（文字、链接、剪贴板截图、大文件分片上传），文件保存在你的个人 **Google Drive `good-tools` 文件夹**，**预览与下载全部由 Cloud Run 后端流式转发**，客户端不直接连接 Google Drive。

---

## 为什么必须用 OAuth Refresh Token 而不是 Service Account？

个人 Google One（例如 5 TB 空间）的「我的云端硬盘」不支持 Service Account 上传文件（Service Account 配额固定为 0 字节，直接上传会报 `403 storageQuotaExceeded`）。使用你本人账号的 **OAuth 2.0 Refresh Token** 才能正常使用你自己的 5 TB 空间。

---

## 配置 Google Drive 权限（一次性，约 3 分钟）

1. 打开 Google Cloud 控制台 -> **APIs & Services -> Library**，搜索并启用 **Google Drive API**。
2. 打开 **APIs & Services -> OAuth consent screen**（或 **Google Auth Platform -> Audience**）：
   - User Type 选 **External**，应用名称随便填（如 `Good Tools Drop`）。
   - 在 **Test users（测试用户）** 中添加你自己的 Gmail 地址。
   - **重要**：测试状态下的 Refresh Token 每 7 天会过期；如果你希望长期免重新授权，可在 Audience 页面点击 **Publish app**（个人自用不会强制审核，授权页点「高级 -> 继续前往」即可，之后 Refresh Token 长期有效）。
3. 打开 **Clients -> Create Client**：
   - Application type 选 **Web application**（或 **Desktop app**）。
   - 如果选 Web application，在 **Authorized redirect URIs** 中添加：`http://localhost:53682/callback`。
   - 创建后记录 **Client ID** 和 **Client secret**。
4. 在本地运行一次性授权脚本获取 `GOOGLE_REFRESH_TOKEN`：
   ```bash
   node scripts/get-drive-token.mjs
   ```
   按提示输入 Client ID / Secret，在浏览器打开打印出的链接完成授权，终端会直接输出 `GOOGLE_REFRESH_TOKEN` 和现成的 `gcloud` 更新命令。

---

## 在 Cloud Run 中配置环境变量

在 Cloud Run 服务 `good-tools` -> **Edit & deploy new revision -> Variables & Secrets**（或用 `gcloud` 命令）设置：

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `DROP_PASSWORD` | 是 | `/drop` 中转站的访问密码 |
| `GOOGLE_CLIENT_ID` | 是 | Google OAuth Client ID |
| `GOOGLE_CLIENT_SECRET` | 是 | Google OAuth Client Secret |
| `GOOGLE_REFRESH_TOKEN` | 是 | 脚本换取的 Refresh Token |
| `GOOGLE_DRIVE_FOLDER_NAME` | 否 | 默认 `good-tools`（自动定位或创建同名文件夹） |
| `GOOGLE_DRIVE_FOLDER_ID` | 否 | 若想直接指定某个文件夹 ID，可填此项 |
| `SESSION_SECRET` | 否 | 会话签名密钥（不填则自动从 `DROP_PASSWORD` 派生） |

示例命令：
```bash
gcloud run services update good-tools \
  --region asia-east1 \
  --set-env-vars "DROP_PASSWORD=你的强密码,GOOGLE_DRIVE_FOLDER_NAME=good-tools,GOOGLE_CLIENT_ID=xxx,GOOGLE_CLIENT_SECRET=yyy,GOOGLE_REFRESH_TOKEN=zzz"
```

---

## 本地调试（无需 Google Drive 凭证）

```bash
npm run dev:local
# 访问 http://localhost:8080/ 和 http://localhost:8080/drop（默认密码 devpass）
```
