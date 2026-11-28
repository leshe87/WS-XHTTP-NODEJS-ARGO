# 低内存版（LOW_MEM）——给 100MB 免费档用

分支 `low-mem-100mb`，基于上游 eooce/nodejs-argo + 本 fork 的 Konchok 首页。
不开 `LOW_MEM` 时行为与原版一致，Hostless 上那台不用改任何东西。
**不推 GitHub**，Pella 用文件上传。

## LOW_MEM 开关：代码里也能控制（2026-11-28 加）

两种控制方式，环境变量优先：
- **环境变量**：`LOW_MEM=1`（`true`/`yes`/`on` 也行）开，`LOW_MEM=0`（`false`/`off`）关。
- **代码开关**：`ENABLE_LOW_MEM`，`true`=强制小内存，`false`=强制大内存。
- 没填环境变量时按代码开关来；填了环境变量就按环境变量来（代码开关改了也不生效）。
- 实测（2026-11-28 v3）：代码开关 `true`、不填环境变量 → 小内存模式（GOGC=20/GOMEMLIMIT=28MiB 生效）；
  代码开关 `true`、环境变量 `LOW_MEM=0` → 大内存模式（环境变量赢了）。
- 注意：v3 起小内存不再砍协议、不再跳过查询、不再关 Reality/S5（见下面“LOW_MEM=1 时改了什么”）。

## 先说实测结论，别抱错期望

本机 Node 24.22 实测，各进程空闲 RSS：

| 进程 | 原版 | LOW_MEM |
|---|---|---|
| Node（含 axios） | 约 75 MB | — |
| Node（去掉 axios + `--max-old-space-size=32`） | — | 约 62 MB |
| Xray（web，下发的那个 36MB 二进制） | 约 31 MB | 约 31 MB（精简配置也还是 31MB，Go 运行时底子） |
| cloudflared（bot，40MB 二进制） | 约 31 MB | 约 31 MB |
| **合计** | **约 137 MB** | **约 124 MB** |

**只靠改代码，在 Node 24 下压不进 100MB**：Node 本身空载就要约 60MB，
Xray + cloudflared 两个 Go 进程各约 31MB 是底子，省不掉。
这版能稳进 100MB 的前提是 Pella 用的 Node 是 20 / 18（空载约 35–45MB），
合计约 97–107MB，勉强装下；Pella 若也是 Node 24，仍会 OOM 被杀，
那就只能上 Nano 256MB（$3/年）那档。

另外两个实测发现，顺手修了：

- 原版下载二进制用的 axios **没有超时**（timeout 写进了 headers 里，
  实际不生效），网络一卡就永远挂在 0 字节。新版下载改用内置 fetch /
  http，带 180 秒真实超时，失败会走备用源重试。
- 原版 `getMetaInfo` / `getServerIP` 的 axios 超时同样写错了位置，
  新版已修正。

## LOW_MEM=1 时改了什么（v3，2026-11-28 改）

小内存只做真正省内存的事：
- 两个 Go 子进程继承 `GOGC=20` / `GOMEMLIMIT=28MiB`，
  cloudflared 日志只记 error。
- 不下载、不跑哪吒探针（多一个常驻进程，多约 10MB）。
- Node 堆上限在 package.json 里（`--max-old-space-size=32`）。

以下三件事 v3 起**不再**在小内存里做（实测都不省内存）：
- **不再只留 VLESS**：1 个协议和 3 个协议只差约 1.3MB（实测 2 入站 29.5MB、8 入站 30.8MB），
  小内存也是 3 个协议全有，走选定的传输（WS 或 XHTTP）。
- **不再跳过 ISP/IP 查询**：`getMetaInfo` / `getServerIP` 正常跑，
  节点名恢复成 `NAME-ISP` 或 `ISP` 的形式；HY2/Reality/S5 的链接也能正常拼。
- **不再关 HY2/Reality/S5**：这三个加起来空闲时约 1-3MB，纯端口控制——
  `HY2_PORT` / `REALITY_PORT` / `S5_PORT` 填了就开，空了就关，跟内存大小无关。
  有没有直连端口，看环境变量里填没填端口号就知道。

## 全能代码 v3：三个总开关（2026-11-28）

优先级：内存 → 传输 → 隧道。

1. **内存**（`ENABLE_LOW_MEM` + `LOW_MEM`，环境变量优先）：见上面。
2. **传输总开关**（`TRANSPORT`，`'ws'` 或 `'xhttp'`，二选一，只存一套；环境变量 `TRANSPORT` 优先，填错按 `xhttp` 算）：
   每套都是 3 个协议（VLESS / VMess / Trojan）。
   - `'ws'`：隧道开 → fallback（8001）+ VLESS-TCP + 3 个 WS 入站；
     隧道关 → 只要 3 个 WS 入站（Node 直接按路径转发 WS 升级，不用 fallback）。
   - `'xhttp'`：3 个 XHTTP 入站（Node 按路径转发），隧道开/关都一样。
3. **隧道开关**（`ENABLE_TUNNEL` + 环境变量 `ENABLE_TUNNEL`，环境变量优先）：
   - 开：跑 cloudflared。`ARGO_AUTH` 有值 = 固定隧道（token/JSON 模式），为空 = 临时隧道（trycloudflare.com）。
   - 关：不跑隧道（不下 bot、不写 boot.log），链接走 `PUBLIC_DOMAIN`。
   - 隧道入口按传输定：WS → Xray fallback（ARGO_PORT，8001）；XHTTP → Node 的 PORT。
     JSON 模式由 `argoType()` 自动写；token 模式要在 Cloudflare 后台把入口改成对应的端口。
     临时隧道（`--url`）也按传输定。

8 种组合（本地实测全通过，2026-11-28）：
- XHTTP + 隧道关（面板现状）：3 个 XHTTP 入站、3 条链接、没 bot、XHTTP 路径转发通（Xray 404）。
- WS + 隧道开（Hostless 现状）：5 个入站（fallback+TCP+3 WS）、3 条 WS 链接（走隧道域名）、bot 在跑。
- WS + 隧道关（新功能）：3 个 WS 入站、3 条 WS 链接（走面板域名）、没 bot；
  WS 升级转发实测通（`/vless-argo`、`/vmess-argo` 都回 `101 Switching Protocols`）。
  注意：面板反代能不能透传 WS 升级，本地测不了，要在面板上实测。
- XHTTP + 隧道开：3 个 XHTTP 入站、3 条链接（SNI 走隧道域名）、bot 在跑、XHTTP 路径转发通。
  注意：隧道入口要指到 Node 的 PORT 才能让 XHTTP 走隧道（见上面第 3 条）。
- LOW_MEM + WS + 隧道开：3 个 WS 协议全有（不再只留 VLESS）、节点名是 ISP（`US-Cloudflare`）、
  GOGC=20/GOMEMLIMIT=28MiB 在 Xray 子进程环境里生效。

HY2 / Reality / S5：纯端口控制，`HY2_PORT` / `REALITY_PORT` / `S5_PORT` 填了就开，空了就关，
跟内存和传输都无关。S5 是 SOCKS5 代理（`socks://base64(用户名:密码)@服务器IP:端口`），
要直连 TCP 端口，走不了隧道也走不了面板反代。

## Pella 上怎么用（不推 GitHub，文件上传）

1. 创建服务器选 Free、Node.js，源码用**文件上传**：
   只传 `index.js` + `package.json` 两个文件。
   `index.html` 不用传了——**这版不架 HTTP 服务**，
   Pella 没有对外地址，`/` 和 `/sub` 在外面根本访问不到；
   Node 只留一个 5 分钟一次的心跳保活，让主进程活着、
   容器不退出，真正跑节点的是 nohup 起的 Xray + cloudflared。
2. 环境变量只填这几项（别的不用动）：
   - `LOW_MEM=1`
   - `UUID=` 新随机生成一个，不要用 Hostless 那台的
   - `FILE_PATH=/tmp/.npm`（Pella 工作目录可能只读，写 /tmp 最稳）
   - 固定隧道（可选）：`ARGO_DOMAIN=` + `ARGO_AUTH=`，**不要复用
     Hostless 那台的域名和 token**，两边抢同一个隧道会互顶；
     没有就都留空，走临时隧道，域名去日志里找 trycloudflare 地址。
   - `NAME=Pella`（可选，节点名）
   - `SHOW_LOG=false`（可选，省日志）
3. 启动后看日志：出现 `Download web/bot successfully` 和一串 base64
   订阅就是成了。节点信息**直接读 `FILE_PATH` 下的文件**，不用访问网页：
   - `sub.txt`：base64 订阅，复制出来直接导入客户端
   - `list.txt`：明文节点，一行一条
   - 默认 `FILE_PATH=/tmp/.npm`，就在面板文件管理器里看。
   `/sub` 没有了，访问它会连不上，这是正常的，不是有问题。
4. 如果还是 OOM 重启：说明 Pella 的 Node 也是 24，直接升 Nano 256MB，
   同一份代码不用改，`LOW_MEM=1` 留着就行。

## 别处部署（有直连端口、有对外地址的主机，如 BotKeep / VPS）

Pella 上没有的东西，这版直接写死在 `index.js` 里开，不用去环境变量里填：

- HY2（端口控制，没有开关了）：`HY2_PORT` 填了有效端口就启用，留空不启用。
  想开 HY2 就填端口（环境变量 `HY2_PORT`，或改文件里的默认值）。
  证书自动生成（有 openssl 就现签，没有就用内置备用证书）。
  订阅里多一条 `hysteria2://`，直连服务器公网 IP，不走隧道。
  **前提是主机有直连 UDP 端口**——Pella、Hostless 这类面板机没有，
  开了也连不上，别在 Pella 上用这一版。
- Reality（端口控制，本来就是）：`REALITY_PORT` 填了有效端口就启用，留空不启用。
  VLESS + Reality + XTLS-Vision，直连 TCP 端口，伪装成真实网站的 TLS。
  **前提是主机有直连 TCP 端口**，走不了 Cloudflare/面板反代（TLS 到不了 Xray）。
- `ENABLE_HTTP = true`（index.js 里写死的）：恢复 HTTP 服务。
  `/` 显示首页（要同时传 `index.html`），`/sub` 返回 base64 订阅，
  监听 `PORT`（默认 3000，环境变量 `PORT` 或 `SERVER_PORT` 可改）。
  **前提是主机有对外地址**，Pella 上没有，别在 Pella 上用这一版。

别处部署的环境变量和 Pella 一样填（`LOW_MEM=1` 留着省内存；
`UUID=`、`FILE_PATH=`、固定隧道那几项照旧），不用再加别的。

本地实测（LOW_MEM=1，不设任何环境变量）：配置 3 个入站
（VLESS fallback + VLESS WS + hysteria），`/` 和 `/sub` 都返回 200，
订阅里 VLESS + HY2 各一条，证书自动生成。

顺手修了一个坑：`getServerIP` 原来不校验返回内容，查 IP 的服务一旦
返回错误页面（如 403 HTML），那段 HTML 会被直接拼进 HY2 订阅链接，
`list.txt` 当场乱掉。现版只认像 IP 的结果，不是 IP 就换下一个源，
都拿不到就跳过 HY2 链接，不再污染订阅。

另外修了一个崩溃问题：下载二进制超时时（现版默认 300 秒），被取消的
下载流会抛一个没人接的错误，直接炸掉整个进程，面板重启后会再跑一次，
但那次运行的节点没生成。现版接住了这个错误，超时只会换备用源重试，
不再崩进程。

## 二进制复用（2026-11-28 改）

启动时和 90 秒后的两次删除都去掉了，二进制改固定名字（`web` / `bot`），
下好一次就留着：下次启动先跑一下 `--version`，能跑就直接复用，不下载。
启动时只删没下完的 `.download` 和上一轮的 `boot.log`。
代价是文件一直留在盘上，防检测的效果没了；好处是慢网一次下好、重启直接用。
本地实测：第一次下好两个二进制，重启后日志里是 `Reuse existing web` /
`Reuse existing bot`，一次也没重新下，订阅照常生成。

## 2026-11-28 又改的三点（别处部署版）

- UUID 默认值换成新生成的 `9afd1229-b893-40c1-84dd-51e7ce204913`，
  不再用上游默认的 `9afd1229…`（公开的，谁都能连）。
- HY2 端口跟着面板分的 `PORT` 走（`HY2_PORT` 环境变量优先），
  面板重启换端口时 HY2 自动跟上；别再写死一个数。
- token 模式启动 cloudflared 也加 `--logfile` 写 `boot.log`，
  原来 token 模式不写日志文件，报错直接丢 `/dev/null` 查不到。
  （实测：假 token 下 cloudflared 秒退，`boot.log` 是 0 字节——
  解析 token 失败的报错走 stderr，还是看不到；真 token 连不上时才有日志。）
- 按用户面板上的填法，默认值改成 `PORT=46352`、`ARGO_DOMAIN=你的固定隧道域名`；
  token 没写进文件，填面板环境变量 `ARGO_AUTH`（环境变量优先于文件默认值）。

## XHTTP（2026-11-28 加，走面板公开地址，不用隧道）

MrtCloud 主机出站封了 7844，cloudflared 连不上隧道入口（2026-11-28 03:14 boot.log
确认：DNS 通、QUIC/TCP 到 region1/region2 全 FAIL、api.cloudflare.com:443 也 FAIL，
最后 dial tcp 198.41.192.107:7844 i/o timeout 一直重试）。给 cloudflared 配 HTTP 代理
也走不通：它的隧道连接本身不支持代理，7844 直连不走 HTTPS_PROXY（edge dial path
没有任何代理支持），代理只能管它的 API 请求，不管隧道连接。所以隧道这条路在这台
主机上是死的，改走 XHTTP。

XHTTP 把节点流量伪装成普通网页流量，从面板的公开地址进来，不用 7844：
- 面板 Web 发布把公开域名（如 你的面板公开域名）反代到应用的 PORT（46352）；
- Node 的 HTTP 服务器把 `/xhttp` 的请求流式转给 Xray 的 XHTTP 入站（127.0.0.1:3005）；
- Xray 里多一个 `vless-xhttp-in` 入站（`network: xhttp`，`path: /xhttp`，`mode: auto`）；
- 订阅里多一条 `vless://UUID@面板域名:443?...&type=xhttp&path=%2Fxhttp`，
  SNI/Host 都是面板域名，端口 443（Cloudflare 只在标准端口上提供 HTTPS）。
- 面板公开域名走 Cloudflare（响应头有 Server: cloudflare 和 CF-RAY），
  所以 XHTTP 也可以用优选 IP：地址填优选 IP，SNI/Host 还是面板域名。
  想走优选 IP 就设环境变量 `XHTTP_ADDRESS=优选IP`，留空用面板域名。

相关设置（index.js 里写死的开关 + 环境变量）：
- `ENABLE_XHTTP = true`（写死开）；`XHTTP_PORT = 3005`（Xray 内部端口）；
  `XHTTP_PATH = '/xhttp'`（环境变量可改）；`PUBLIC_DOMAIN`（环境变量优先，
  填好值的副本里默认是 你的面板公开域名）；`XHTTP_ADDRESS`（环境变量，
  留空用 PUBLIC_DOMAIN，填优选 IP 就走优选 IP）。
- 转发必须流式、不缓存，XHTTP 是长连接；`server.requestTimeout` 已关掉，
  不然 Node 默认 5 分钟会掐断长连接。

本地实测（2026-11-28）：Xray `-test` 认这个配置（Configuration OK），
`/xhttp` 的请求确实到了 Xray（返回 Xray 的 404 空体，和 Node 自己的 404
带 "Not Found" 正文不一样），订阅里 XHTTP 链接格式正确。
没实测的是真客户端（v2rayN）连通不通——面板反代 + Cloudflare 会不会
缓存或掐长连接，要在面板上跑起来实测；客户端也要新版（支持 XHTTP）。

## 传输×协议矩阵（2026-11-28 改，总开关 + 端口控制）

总开关 `ENABLE_WS` / `ENABLE_XHTTP` 决定用哪套传输方式（可单开、可双开），
每套传输都生成 3 个协议节点（VLESS / VMess / Trojan）：
- WS 开 → VLESS-WS、VMess-WS、Trojan-WS（走隧道域名，fallback 入口也一起开）；
- XHTTP 开 → VLESS-XHTTP、VMess-XHTTP、Trojan-XHTTP（走面板公开域名）。
- 两套都开就是 6 个节点；都关就一个节点都没有。
- XHTTP 三条路径：`/xhttp` → VLESS（3005）、`/vmess-xhttp` → VMess（3006）、
  `/trojan-xhttp` → Trojan（3007），Node 按路径转发到对应的 Xray 入站。
- HY2 改成端口控制：`HY2_PORT` 填了有效端口就启用，留空不启用，
  `ENABLE_HY2` 开关删掉了（避免端口填了但开关是 false 这种打架）。
  HY2 关了，TLS 证书也不生成了。
- Reality 本来就是端口控制（`REALITY_PORT` 填了就启用，留空不启用），不用改。
- 这些开关和端口只控制全量模式；`LOW_MEM=1`（Pella）时仍只走 VLESS-WS，不受影响。

本地实测（2026-11-28）：`node --check` 通过；Xray `-test` 认这个配置
（Configuration OK）。
- 只开 XHTTP（默认）：`config.json` 里 3 个入站（`vless-xhttp-in` 3005、
  `vmess-xhttp-in` 3006、`trojan-xhttp-in` 3007）；`list.txt` 和 `/sub`
  订阅里 3 条 XHTTP 链接；`/xhttp`、`/vmess-xhttp`、`/trojan-xhttp`
  三个请求都到了 Xray（返回 Xray 的 404 空体）。
- WS + XHTTP 双开：`config.json` 里 8 个入站（WS 5 个 + XHTTP 3 个）；
  `list.txt` 和 `/sub` 订阅里 6 条链接；HY2 / Reality 都没生成（端口留空）。

## 总开关控制运行时（2026-11-28 改，NEED_TUNNEL）

总开关不只控制入站和订阅，还控制哪些进程跑：
- `NEED_TUNNEL = ENABLE_WS || LOW_MEM`（WS 要用隧道；LOW_MEM 只走 VLESS-WS，也要隧道）。
- WS 关了（只走 XHTTP）：不下载 cloudflared（bot）、不启动它、不写 `boot.log`、
  也不去拿隧道域名，直接生成订阅。日志里会打一行 `WS off, skip running cloudflared`。
  文件夹里只有 `web`（Xray）、`config.json`、`list.txt`、`sub.txt`，没有 `bot` 和 `boot.log`。
- WS 开了：照常下载、启动 cloudflared，拿隧道域名，订阅里有 WS 节点。
- Xray（web）是所有传输共用的，一直跑；Node HTTP 服务由 `ENABLE_HTTP` 控制。

本地实测（2026-11-28）：只开 XHTTP 时日志里 `web is running` + `WS off, skip running cloudflared`，
没有 `bot is running`、没有 `boot.log`、`tmp/` 里没有 `bot`；订阅 3 条 XHTTP，Xray 配置通过。
WS + XHTTP 双开时 `web is running` + `bot is running` + `ARGO_DOMAIN` 都有，`tmp/` 里有 `bot` 和 `boot.log`，订阅 6 条。
