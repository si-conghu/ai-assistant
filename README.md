# AI 助手服务（Render 部署版）

Node.js 原生实现的轻量对话代理服务，无第三方依赖，Node 20 环境直接运行。

## 环境变量（在 Render Dashboard → Environment 配置，密钥不进仓库）

| 变量 | 必填 | 说明 |
|---|---|---|
| `UPSTREAM_BASE_URL` | 是 | OpenAI 兼容上游，智谱用 `https://open.bigmodel.cn/api/paas/v4` |
| `UPSTREAM_API_KEY` | 是 | 模型 Key（智谱/DeepSeek），走 Render Environment，不进代码 |
| `UPSTREAM_MODEL` | 是 | 如 `glm-4-flash`（免费）/ `deepseek-chat` |
| `ACCESS_TOKEN` | 建议 | 聊天口令；设置后 `/api/chat` 必须携带，防止公网白嫖 |
| `SYSTEM_PROMPT` | 可选 | 系统人设 |
| `PORT` | 自动 | Render 自动注入，无需配置 |

## 接口

- `GET /health` → `{"ok":true,"model":...,"authRequired":...}`
- `POST /api/chat`，体 `{"messages":[{"role":"user","content":"..."}]}`，口令放 `x-access-token` 头
- 限流：每 IP 每分钟 30 次
