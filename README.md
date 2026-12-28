# astra-relay

极简单文件 OpenAI 兼容中转（Node 22，无第三方依赖，单文件 `server.js`），用于部署到 Altare Docker 应用，把上游的 OpenAI 兼容接口（如 `https://arcabox.org/v1`）用自有密钥对外提供。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` `/health` | 状态 / 健康检查 |
| GET | `/v1/models` | 模型列表（需鉴权） |
| POST | `/v1/chat/completions` | 透传到上游同名接口（支持流式 SSE） |
| POST | `/v1/responses` | 透传到上游同名接口（支持流式 SSE） |
| POST | `/v1/embeddings` `/v1/completions` | 透传 |

鉴权：`Authorization: Bearer <API_KEYS 之一>` 或 `x-api-key: <API_KEYS 之一>`。

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `UPSTREAM_BASE_URL` | 是 | 上游 OpenAI 兼容地址，如 `https://arcabox.org/v1` |
| `UPSTREAM_API_KEY` | 是 | 上游密钥 |
| `API_KEYS` | 是 | 客户端可用密钥，逗号分隔 |
| `MODELS` | 否 | 允许的模型，逗号分隔；留空 = 全部放行；填了就拒绝列表外的模型 |
| `PORT` | 否 | 监听端口，默认 `8080` |

## 本地运行

```bash
UPSTREAM_BASE_URL=https://arcabox.org/v1 \
UPSTREAM_API_KEY=sk-xxx \
API_KEYS=sk-mine \
MODELS=gpt-6.3-astra \
PORT=8080 node server.js
```

## 客户端调用

```bash
curl https://<app>.go.altare.global/v1/chat/completions \
  -H "Authorization: Bearer sk-mine" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-6.3-astra","messages":[{"role":"user","content":"你好"}]}'
```

OpenAI SDK：`base_url = https://<app>.go.altare.global/v1`，`api_key = sk-mine`。

## 部署（Altare Docker 应用）

- 镜像：`ghcr.io/ly194589/astra-relay:latest`（由 GitHub Actions 自动构建）
- 端口：`8080`
- 数据文件夹：不需要
- 环境变量：见上
