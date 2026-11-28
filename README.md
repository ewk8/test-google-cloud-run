# IT-Tools on Google Cloud Run

基于官方镜像 `ghcr.io/corentinth/it-tools:latest` 封装，自动适配 Google Cloud Run 动态 `$PORT`（默认 `8080`），并启用了 Gzip 压缩与静态资源缓存。

## 部署方式 1：GitHub + Cloud Run（Developer Connect 持续部署）

1. 将本仓库推送到 GitHub (`main` 分支)。
2. 打开 Google Cloud Run 控制台 -> **Create service** -> 选择 **Continuously deploy from a repository**（Set up with Developer Connect）。
3. 关联本仓库，Build Type 选择 **Dockerfile**（默认路径 `/Dockerfile`）。
4. 推荐配置：
   - **Region**：`asia-east1` (台湾) 或 `asia-northeast1` (东京)（Tier 1）
   - **Authentication**：Allow unauthenticated invocations
   - **Billing**：Request-based
   - **Minimum instances**：`0`，**Maximum instances**：`2`
   - **Container port**：保持默认 `8080` 即可
   - **Memory**：`256 MiB` 或 `512 MiB`

## 部署方式 2：使用 `gcloud` CLI 一键部署

```bash
gcloud auth login
gcloud config set project <你的项目ID>

gcloud run deploy it-tools \
  --source . \
  --region asia-east1 \
  --allow-unauthenticated \
  --min-instances 0 \
  --max-instances 2 \
  --memory 256Mi
```
