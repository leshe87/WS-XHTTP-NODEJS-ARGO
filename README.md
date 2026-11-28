# WS-XHTTP-NODEJS-ARGO

基于 [eooce/nodejs-argo](https://github.com/eooce/nodejs-argo) 的改版：**WS / XHTTP 二选一**，三个总开关，按优先级 **内存 → 传输 → 隧道**。

## 三个总开关

| 开关 | 代码默认值 | 环境变量（优先） | 说明 |
|---|---|---|---|
| 内存 | `ENABLE_LOW_MEM = false` | `LOW_MEM=1` | 小内存：GOGC=20 / GOMEMLIMIT=28MiB、不跑哪吒、Node 堆上限 32MB。协议、查询、HY2 / Reality / S5 不受它控制。 |
| 传输 | `TRANSPORT = 'xhttp'` | `TRANSPORT=ws` 或 `TRANSPORT=xhttp` | WS 和 XHTTP 二选一，只存一套；每套都生成 VLESS / VMess / Trojan 三个协议。 |
| 隧道 | `ENABLE_TUNNEL = false` | `ENABLE_TUNNEL=1` | 开：跑 cloudflared，`ARGO_AUTH` 有值 = 固定隧道，空 = 临时隧道。关：不跑隧道，链接走 `PUBLIC_DOMAIN`。 |

## 传输细节

- **XHTTP**：Xray 入站 `3005/3006/3007`（VLESS / VMess / Trojan，路径 `/xhttp`、`/vmess-xhttp`、`/trojan-xhttp`），Node HTTP 服务按路径流式转发。隧道开时入口要指到 Node 的 `PORT`（JSON 模式代码自动写进 `tunnel.yml`；token 模式去 Cloudflare 后台改）。
- **WS + 隧道开**：Xray fallback 入站（`ARGO_PORT`，默认 8001）+ 3 个 WS 入站（`3002/3003/3004`，路径 `/vless-argo`、`/vmess-argo`、`/trojan-argo`）。
- **WS + 隧道关**：只有 3 个 WS 入站，Node HTTP 服务直接转发 WS 升级请求（按路径），走面板公开域名。

## HY2 / Reality / S5

纯端口控制，跟内存开关无关：`HY2_PORT` / `REALITY_PORT` / `S5_PORT` 填了就开，空了就关。都要直连端口，面板反代和隧道都用不了，只适合 VPS / 有直连端口的主机。

## 环境变量（常用）

| 变量 | 说明 |
|---|---|
| `UUID` | 节点密码，**必须改**（默认是上游公开值）。不同平台用不同 UUID，否则会覆盖。 |
| `TRANSPORT` | `ws` 或 `xhttp`，默认 `xhttp`。 |
| `ENABLE_TUNNEL` | `1` 开隧道，`0`/不填关。 |
| `ARGO_AUTH` | 固定隧道 token 或 TunnelSecret JSON，空 = 临时隧道。 |
| `ARGO_DOMAIN` | 固定隧道域名，空 = 临时隧道。 |
| `PUBLIC_DOMAIN` | 隧道关时链接用的面板公开域名。 |
| `XHTTP_ADDRESS` | XHTTP 链接地址，留空用隧道域名或 `PUBLIC_DOMAIN`，填优选 IP 就走优选 IP。 |
| `LOW_MEM` | `1` 开小内存模式。 |
| `FILE_PATH` | 运行目录，默认 `.npm`。Pella 上填 `/tmp/.npm`。 |
| `PORT` / `SERVER_PORT` | HTTP 服务端口，面板分的端口，环境变量优先。 |
| `NAME` | 节点名前缀。 |
| `CFIP` / `CFPORT` | 优选域名/IP 和端口，默认 `saas.sin.fan:443`。 |

## 部署

- **面板 / PaaS**：上传 `index.js`、`index.html`、`package.json`，`npm install` 后 `npm start`。Docker 部署用 `Dockerfile`。
- **Pella（100MB 免费档）**：用小内存模式（`LOW_MEM=1`），`ENABLE_HTTP` 改 `false`（没有对外地址），只留 XHTTP。注意 Pella 上 Node 24 空跑也要约 60MB，100MB 并不宽裕；Node 20/18 或 256MB 档更稳。
- **Hostless**：`TRANSPORT=ws` + `ENABLE_TUNNEL=1`，固定隧道，订阅 `/sub`。

## 文件

| 文件 | 说明 |
|---|---|
| `index.js` | 主程序（Xray + cloudflared 管理、订阅生成、转发）。 |
| `index.html` | 首页。 |
| `package.json` | 启动脚本（带 Node 堆上限）。 |
| `Dockerfile` | Docker 部署。 |
| `LOW-MEM.md` | 小内存模式与三个开关的详细说明。 |

## 声明

仅限个人使用，禁止商业行为与公共代理，请遵守当地法律法规。原项目版权归 eooce 所有。
