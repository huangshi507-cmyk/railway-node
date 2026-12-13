# railway-node

Node 网页应用：根路径健康检查、`/ws` 提供 VLESS over WebSocket、`/sub` 返回 base64 编码的节点订阅（美国 + 新加坡两条）。

## 路径

- `GET /` → `ok`
- `GET /sub` → base64 编码的两条 `vless://` 链接（备注：美国加利福尼亚机房 / 新加坡机房）
- `WS /ws` → VLESS over WebSocket 服务端（仅 TCP）

## 环境变量（部署时在平台后台填，不要写进代码仓库）

| 变量 | 说明 | 示例 |
| --- | --- | --- |
| `PORT` | 监听端口，Railway 自动注入；本地默认 8080 | `8080` |
| `UUID` | VLESS 用户 UUID，自己生成一个随机 UUID | `xxxxxxxx-xxxx-4xxx-xxxx-xxxxxxxxxxxx` |
| `US_DOMAIN` | 美国服务生成的公开域名（不带 `https://`） | `xxx.up.railway.app` |
| `SG_DOMAIN` | 新加坡服务生成的公开域名（不带 `https://`） | `yyy.up.railway.app` |

`US_DOMAIN` / `SG_DOMAIN` 未设置时 `/sub` 使用占位域名 `us.example.com` / `sg.example.com`，部署拿到真实域名后填入环境变量并重新部署即可，无需改代码。

两个区域的服务共用同一份代码和同一个 `UUID`，各自的 `US_DOMAIN` / `SG_DOMAIN` 都填两个服务的域名，这样任意一个服务的 `/sub` 都能返回完整的两条节点订阅。

## 本地运行

```bash
npm install
UUID=<你的UUID> US_DOMAIN=us.example.com SG_DOMAIN=sg.example.com npm start
curl http://127.0.0.1:8080/
curl http://127.0.0.1:8080/sub | base64 -d
```

## Railway 部署要点

1. 从 GitHub 仓库部署两个服务，区域分别选 US West（美国加利福尼亚）和 Southeast Asia（新加坡）。
2. 每个服务生成公开域名，目标端口填应用监听端口（`PORT` 环境变量对应的端口，默认 8080）。
3. 两个服务都设置环境变量 `UUID`、`US_DOMAIN`、`SG_DOMAIN`。
4. 客户端通过 443 + TLS + WebSocket（path `/ws`，SNI/Host 为对应域名）连接，平台负责 TLS 终止并转发到容器端口。
