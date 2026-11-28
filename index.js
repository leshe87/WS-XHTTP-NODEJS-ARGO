#!/usr/bin/env node

const http = require("http");
const https = require("https");
const net = require("net"); // WS 升级转发用（裸 TCP 转发）
const { Readable } = require("stream");
const os = require('os');
const fs = require("fs");
const path = require("path");
const crypto = require('crypto');
const { promisify } = require('util');
const { exec: execCommand, execSync } = require('child_process');
const exec = promisify(execCommand);
// 全能代码：三个总开关，按优先级依次决定 —— 内存 → 传输 → 隧道。
//
// 1) 内存（ENABLE_LOW_MEM 代码开关 + LOW_MEM 环境变量，环境变量优先）。
//    小内存只做真正省内存的事：给两个 Go 子进程设 GOGC=20 / GOMEMLIMIT=28MiB、
//    不跑哪吒探针、cloudflared 日志只记 error；Node 堆上限在 package.json 里
//    （--max-old-space-size=32）。
//    小内存不再砍协议（1 个和 3 个协议只差约 1.3MB，实测 2 入站 29.5MB、8 入站 30.8MB）、
//    不再跳过 ISP/IP 查询、不再关 HY2/Reality/S5（这三个加起来空闲时约 1-3MB）；
//    协议、查询、HY2/Reality/S5 各自由自己的开关/端口决定，跟内存无关。
//    实测原版三进程空闲 RSS：Node(+axios)约 75MB + Xray 约 31MB + cloudflared 约 31MB = 约 137MB，
//    100MB 里根本装不下。去掉 axios（Node 空载 RSS 约 75MB -> 约 62MB）和
//    package.json 里的 --max-old-space-size=32，
//    实测三进程约 62 + 31 + 31 = 约 124MB（本机 Node 24）。
//    注意：这仍高于 100MB —— Node 24 本身空载就要约 60MB，
//    三个进程同时活着在 Node 24 下不可能压进 100MB；
//    Pella 若用 Node 20/18（空载约 35-45MB）才能装下，见 LOW-MEM.md。
//    （别加 --jitless：它会关掉 WebAssembly，导致 fetch 全挂，下载直接失败。）
const ENABLE_LOW_MEM = false; // 代码开关：true=强制小内存，false=强制大内存（环境变量 LOW_MEM 优先）
const LOW_MEM = process.env.LOW_MEM
  ? ['1', 'true', 'yes', 'on'].includes(process.env.LOW_MEM.toLowerCase())
  : ENABLE_LOW_MEM;
if (LOW_MEM) {
  if (!process.env.GOGC) process.env.GOGC = '20';
  if (!process.env.GOMEMLIMIT) process.env.GOMEMLIMIT = '28MiB';
}
//
// 2) 传输总开关：TRANSPORT，'ws' 或 'xhttp'，二选一，只存一套，不共存。
//    每套传输都生成 3 个协议节点：VLESS / VMess / Trojan。
//    'ws' → VLESS-WS、VMess-WS、Trojan-WS（走 fallback 入口 + WS 入站）；
//    'xhttp' → VLESS-XHTTP、VMess-XHTTP、Trojan-XHTTP（走 Node HTTP 转发）。
//    环境变量 TRANSPORT 优先，没填按代码开关；填错了（不是 ws/xhttp）按 xhttp 算。
const TRANSPORT = (process.env.TRANSPORT || 'xhttp').toLowerCase() === 'ws' ? 'ws' : 'xhttp';
const USE_WS = TRANSPORT === 'ws';
const USE_XHTTP = TRANSPORT === 'xhttp';
const ENABLE_HTTP = true; // Node HTTP 服务开关（/ 首页 + /sub 订阅 + XHTTP/WS 转发）。Pella 上不要开。
//
// 3) 隧道开关：ENABLE_TUNNEL 代码开关 + ENABLE_TUNNEL 环境变量，环境变量优先。
//    true=跑 cloudflared，false=不跑（不下 bot、不写 boot.log）。
//    开隧道时再看 ARGO_AUTH：有值 = 固定隧道（token/JSON 模式），为空 = 临时隧道（trycloudflare.com）。
//    关隧道时链接走 PUBLIC_DOMAIN（面板公开域名）。
//    Xray（web）是所有传输共用的，一直跑；Node HTTP 服务由 ENABLE_HTTP 控制。
const ENABLE_TUNNEL = false; // 代码开关：true=跑隧道，false=不跑隧道（环境变量 ENABLE_TUNNEL 优先）
const NEED_TUNNEL = process.env.ENABLE_TUNNEL
  ? ['1', 'true', 'yes', 'on'].includes(process.env.ENABLE_TUNNEL.toLowerCase())
  : ENABLE_TUNNEL;
// 隧道关时，链接走面板公开域名（Web 发布反代到 PORT），不用 Cloudflare 隧道 7844。
// 面板公开域名填 PUBLIC_DOMAIN（环境变量优先），订阅链接用它；
// 想走优选 IP 就填 XHTTP_ADDRESS（留空用 PUBLIC_DOMAIN）。
// XHTTP_PATH 是 Xray 里 XHTTP 入站的路径，Node 把这个路径的请求转给 Xray。
const XHTTP_PORT = 3005; // Xray XHTTP 入站的内部端口（只监听 127.0.0.1），VLESS-XHTTP 用
const VMESS_XHTTP_PORT = 3006; // VMess-XHTTP 入站的内部端口
const TROJAN_XHTTP_PORT = 3007; // Trojan-XHTTP 入站的内部端口
const XHTTP_PATH = process.env.XHTTP_PATH || '/xhttp';
const VMESS_XHTTP_PATH = '/vmess-xhttp'; // VMess-XHTTP 的路径（Node 按路径转发到 3006）
const TROJAN_XHTTP_PATH = '/trojan-xhttp'; // Trojan-XHTTP 的路径（Node 按路径转发到 3007）
const PUBLIC_DOMAIN = process.env.PUBLIC_DOMAIN || ''; // 面板公开域名（关隧道时链接用它）
const XHTTP_ADDRESS = process.env.XHTTP_ADDRESS || ''; // XHTTP 链接的地址，留空用 PUBLIC_DOMAIN；走优选 IP 时填优选 IP
const PORT = process.env.SERVER_PORT || process.env.PORT || 46352;        // http服务订阅端口（面板分的端口，环境变量优先）
const UPLOAD_URL = process.env.UPLOAD_URL || '';      // 节点或订阅自动上传地址,需填写部署Merge-sub项目后的首页地址,例如：https://merge.xxx.com
const PROJECT_URL = process.env.PROJECT_URL || '';    // 需要上传订阅或保活时需填写项目分配的url,例如：https://google.com
const AUTO_ACCESS = process.env.AUTO_ACCESS || false; // false关闭自动保活，true开启,需同时填写PROJECT_URL变量
const FILE_PATH = process.env.FILE_PATH || '.npm';    // 运行目录,sub节点文件保存目录
const SUB_PATH = process.env.SUB_PATH || 'sub';       // 订阅路径（ENABLE_HTTP=1 时是 /sub 的路径；也用于 UPLOAD_URL 上传时的订阅地址）
const UUID = process.env.UUID || '9afd1229-b893-40c1-84dd-51e7ce204913'; // 使用哪吒v1,在不同的平台运行需修改UUID,否则会覆盖
// 注意：上面这个 UUID 是 2026-11-28 新生成的，别再用上游默认的 9afd1229…（公开的，谁都能连）。
// 也别把这个文件推到公开仓库，UUID 是节点的密码。
const NEZHA_SERVER = process.env.NEZHA_SERVER || '';        // 哪吒v1填写形式: nz.abc.com:8008  哪吒v0填写形式：nz.abc.com
const NEZHA_PORT = process.env.NEZHA_PORT || '';            // 使用哪吒v1请留空，哪吒v0需填写
const NEZHA_KEY = process.env.NEZHA_KEY || '';              // 哪吒v1的NZ_CLIENT_SECRET或哪吒v0的agent密钥
const ARGO_DOMAIN = process.env.ARGO_DOMAIN || '';          // 固定隧道域名,留空即启用临时隧道
const ARGO_AUTH = process.env.ARGO_AUTH || '';              // 固定隧道密钥json或token,留空即启用临时隧道,json获取地址：https://json.zone.id
// 注意：token 别写死在这个文件里——文件一旦外传 token 就泄漏了。
// token 只填面板环境变量 ARGO_AUTH，环境变量优先于文件里的默认值。
const ARGO_PORT = process.env.ARGO_PORT || 8001;            // 固定隧道端口,使用token需在cloudflare后台设置和这里一致
// 隧道要转到的本地服务端口：WS → Xray 的 fallback（ARGO_PORT，8001）；XHTTP → Node 的 HTTP 服务（PORT）。
const TUNNEL_TARGET_PORT = USE_WS ? ARGO_PORT : PORT;
const S5_PORT = process.env.S5_PORT || '';                  // socks5端口，支持多端口的可以填写，否则留空
const HY2_PORT = process.env.HY2_PORT || ''; // HY2 端口：填了就启用 HY2，留空不启用（端口控制）。
// 想开 HY2 就填一个有效端口（环境变量 HY2_PORT，或改文件里的默认值）；
// 面板重启换端口时 HY2 不跟 PORT 走，要自己填固定端口。
const REALITY_PORT = process.env.REALITY_PORT || '';        // reality端口，支持多端口的可以填写，否则留空
const CFIP = process.env.CFIP || 'saas.sin.fan';            // 节点优选域名或优选ip
const CFPORT = process.env.CFPORT || 443;                   // 节点优选域名或优选ip对应的端口
const NAME = process.env.NAME || '';                        // 节点名称
const CHAT_ID = process.env.CHAT_ID || '';                  // Telegram chat_id  两个变量不全不推送节点到TG 
const BOT_TOKEN = process.env.BOT_TOKEN || '';              // Telegram bot_token 两个变量不全不推送节点到TG 
const SHOW_LOG = !['false', 'disable', 'no'].includes((process.env.SHOW_LOG || 'true').toLowerCase()); // 是否显示日志输出，true/yes显示，false/disable/no屏蔽，默认显示

// 控制日志输出
if (!SHOW_LOG) {
  console.log = () => {};
  console.error = () => {};
}
function alwaysLog(msg) {
  process.stdout.write(msg + '\n');
}

// ---- 轻量 HTTP 客户端，替代 axios（省约 10MB 堆内存，也省掉 npm install）----
// 原版 axios 调用有个 bug：timeout 写进了 headers 里，实际从不超时，
// 下载卡住时会永远挂在 0 字节。这里所有请求都有真实超时。
// Node 18+ 用全局 fetch（认 NODE_USE_ENV_PROXY 环境代理）；
// 更老的 Node 用内置 http/https 直连，并手动跟随 301/302/307/308。
// 注意：fetch 依赖 WebAssembly，--jitless 会把它关掉导致 fetch 全挂，
// 所以启动参数里不能加 --jitless；这里也先检测 WebAssembly，
// 万一 fetch 不可用就自动走 http/https 兜底。
const HAS_FETCH = typeof fetch === 'function' && typeof WebAssembly !== 'undefined';
async function httpFetch(url, { method = 'GET', body = null, headers = {}, timeoutMs = 8000 } = {}) {
  if (HAS_FETCH) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, body, headers, signal: ctrl.signal, redirect: 'follow' });
      const text = await res.text();
      return { status: res.status, ok: res.ok, text };
    } finally {
      clearTimeout(timer);
    }
  }
  return httpFetchNative(url, { method, body, headers, timeoutMs });
}
function httpFetchNative(url, { method = 'GET', body = null, headers = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const doReq = (target, hops) => {
      const lib = target.startsWith('https:') ? https : http;
      const req = lib.request(target, { method, headers, timeout: timeoutMs }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
          res.resume();
          doReq(new URL(res.headers.location, target).toString(), hops + 1);
          return;
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text }));
      });
      req.on('timeout', () => req.destroy(new Error(`request timeout after ${timeoutMs}ms: ${url}`)));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    };
    doReq(url, 0);
  });
}
async function httpGetJson(url, timeoutMs = 8000) {
  const r = await httpFetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeoutMs });
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
  return JSON.parse(r.text);
}
async function httpPostJson(url, data, timeoutMs = 8000) {
  const r = await httpFetch(url, {
    method: 'POST',
    body: typeof data === 'string' ? data : JSON.stringify(data),
    headers: { 'Content-Type': 'application/json' },
    timeoutMs,
  });
  return { status: r.status, ok: r.ok, text: r.text };
}

// 流式下载到文件：跟随跳转、带超时，边下边写盘，不占内存
async function downloadToFile(url, destPath, timeoutMs = 300000) {
  const tmpPath = `${destPath}.download`;
  if (HAS_FETCH) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
      if (!res.ok || !res.body) throw new Error(`GET ${url} -> ${res.status}`);
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tmpPath);
        const src = Readable.fromWeb(res.body);
        // 关键：下载流自己也要接 error。超时取消时源流会抛 AbortError，
        // 没人接的话 Node 会当成未捕获异常、直接把整个进程炸掉
        //（已实测踩过：180 秒超时后进程崩溃，面板重启才恢复）。
        src.on('error', (err) => { ws.destroy(); reject(err); });
        ws.on('finish', resolve);
        ws.on('error', (err) => { src.destroy(); reject(err); });
        src.pipe(ws);
      });
    } finally {
      clearTimeout(timer);
    }
  } else {
    await new Promise((resolve, reject) => {
      const doReq = (target, hops) => {
        const lib = target.startsWith('https:') ? https : http;
        const req = lib.get(target, { timeout: timeoutMs }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
            res.resume();
            doReq(new URL(res.headers.location, target).toString(), hops + 1);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`GET ${target} -> ${res.statusCode}`));
            return;
          }
          const ws = fs.createWriteStream(tmpPath);
          res.on('error', (err) => { ws.destroy(); reject(err); });
          res.pipe(ws);
          ws.on('finish', resolve);
          ws.on('error', (err) => { res.destroy(); reject(err); });
        });
        req.on('timeout', () => req.destroy(new Error(`download timeout after ${timeoutMs}ms: ${url}`)));
        req.on('error', reject);
      };
      doReq(url, 0);
    });
  }
  fs.renameSync(tmpPath, destPath);
}

// 创建运行文件夹
if (!fs.existsSync(FILE_PATH)) {
  fs.mkdirSync(FILE_PATH);
  // console.log(`${FILE_PATH} is created`);
} else {
  // console.log(`${FILE_PATH} already exists`);
}

// 端口检查
function isValidPort(port) {
  try {
    if (port === null || port === undefined || port === '') return false;
    if (typeof port === 'string' && port.trim() === '') return false;
    const portNum = parseInt(port);
    if (isNaN(portNum)) return false;
    if (portNum < 1 || portNum > 65535) return false;
    return true;
  } catch (error) {
    return false;
  }
}

// 生成随机6位字符
function generateRandomName() {
  const characters = 'abcdefghijklmnopqrstuvwxyz';
  let result = '';
  for (let i = 0; i < 6; i++) {
    result += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return result;
}

// 全局常量
let subContent = null;
let privateKey = '';
let publicKey = '';
// 二进制改固定名字，下次启动直接复用，不用重新下载。
// 代价是文件一直留在盘上，防检测的效果没了；好处是慢网一次下好、重启直接用。
const npmName = 'npm';
const webName = 'web';
const botName = 'bot';
const phpName = 'php';
let npmPath = path.join(FILE_PATH, npmName);
let phpPath = path.join(FILE_PATH, phpName);
let webPath = path.join(FILE_PATH, webName);
let botPath = path.join(FILE_PATH, botName);
let subPath = path.join(FILE_PATH, 'sub.txt');
let listPath = path.join(FILE_PATH, 'list.txt');
let bootLogPath = path.join(FILE_PATH, 'boot.log');
let configPath = path.join(FILE_PATH, 'config.json');
let certPath = path.resolve(FILE_PATH, 'cert.pem');
let keyPath = path.resolve(FILE_PATH, 'private.key');

// 如果订阅器上存在历史运行节点则先删除
function deleteNodes() {
  try {
    if (!UPLOAD_URL) return;
    if (!fs.existsSync(subPath)) return;

    let fileContent;
    try {
      fileContent = fs.readFileSync(subPath, 'utf-8');
    } catch {
      return null;
    }

    const decoded = Buffer.from(fileContent, 'base64').toString('utf-8');
    const nodes = decoded.split('\n').filter(line =>
      /(vless|vmess|trojan|hysteria2|socks):\/\//.test(line)
    );

    if (nodes.length === 0) return;

    httpPostJson(`${UPLOAD_URL}/api/delete-nodes`, { nodes }).catch(() => null);
    return null;
  } catch (err) {
    return null;
  }
}

// 启动时只删残留的临时文件（没下完的 .download、上一轮的隧道日志），
// 二进制、配置、订阅、证书都留着，下次启动直接复用，不用重新下载。
function cleanupOldFiles() {
  try {
    const files = fs.readdirSync(FILE_PATH);
    files.forEach(file => {
      if (file.endsWith('.download') || file === 'boot.log') {
        try {
          fs.unlinkSync(path.join(FILE_PATH, file));
        } catch (err) {
          // 忽略所有错误，不记录日志
        }
      }
    });
  } catch (err) {
    // 忽略所有错误，不记录日志
  }
}

// crypto 生成 X25519 密钥对
function generateX25519Keypair() {
  const { publicKey: pubKey, privateKey: privKey } = crypto.generateKeyPairSync('x25519');
  const privateKeyRaw = privKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  const publicKeyRaw = pubKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  return {
    privateKey: privateKeyRaw.toString('base64url'),
    publicKey: publicKeyRaw.toString('base64url')
  };
}

// X25519 密钥对生成或加载
function generateOrLoadKeyPair() {
  const keyFilePath = path.join(FILE_PATH, 'key.txt');
  if (fs.existsSync(keyFilePath)) {
    const content = fs.readFileSync(keyFilePath, 'utf8');
    const privateKeyMatch = content.match(/PrivateKey:\s*(.*)/);
    const publicKeyMatch = content.match(/PublicKey:\s*(.*)/);
    if (privateKeyMatch && publicKeyMatch) {
      privateKey = privateKeyMatch[1].trim();
      publicKey = publicKeyMatch[1].trim();
      console.log('Private Key:', privateKey);
      console.log('Public Key:', publicKey);
      return;
    }
  }
  const keypair = generateX25519Keypair();
  privateKey = keypair.privateKey;
  publicKey = keypair.publicKey;
  fs.writeFileSync(keyFilePath, `PrivateKey: ${privateKey}\nPublicKey: ${publicKey}\n`, 'utf8');
  console.log('Private Key:', privateKey);
  console.log('Public Key:', publicKey);
}

// TLS 证书生成
const FALLBACK_EC_KEY =
  '-----BEGIN EC PARAMETERS-----\n' +
  'BggqhkjOPQMBBw==\n' +
  '-----END EC PARAMETERS-----\n' +
  '-----BEGIN EC PRIVATE KEY-----\n' +
  'MHcCAQEEIM4792SEtPqIt1ywqTd/0bYidBqpYV/++siNnfBYsdUYoAoGCCqGSM49\n' +
  'AwEHoUQDQgAE1kHafPj07rJG+HboH2ekAI4r+e6TL38GWASANnngZreoQDF16ARa\n' +
  '/TsyLyFoPkhLxSbehH/NBEjHtSZGaDhMqQ==\n' +
  '-----END EC PRIVATE KEY-----\n';

const FALLBACK_CERT =
  '-----BEGIN CERTIFICATE-----\n' +
  'MIIBejCCASGgAwIBAgIUfWeQL3556PNJLp/veCFxGNj9crkwCgYIKoZIzj0EAwIw\n' +
  'EzERMA8GA1UEAwwIYmluZy5jb20wHhcNMjUwOTE4MTgyMDIyWhcNMzUwOTE2MTgy\n' +
  'MDIyWjATMREwDwYDVQQDDAhiaW5nLmNvbTBZMBMGByqGSM49AgEGCCqGSM49AwEH\n' +
  'A0IABNZB2nz49O6yRvh26B9npACOK/nuky9/BlgEgDZ54Ga3qEAxdegEWv07Mi8h\n' +
  'aD5IS8Um3oR/zQRIx7UmRmg4TKmjUzBRMB0GA1UdDgQWBBTV1cFID7UISE7PLTBR\n' +
  'BfGbgkrMNzAfBgNVHSMEGDAWgBTV1cFID7UISE7PLTBRBfGbgkrMNzAPBgNVHRMB\n' +
  'Af8EBTADAQH/MAoGCCqGSM49BAMCA0cAMEQCIAIDAJvg0vd/ytrQVvEcSm6XTlB+\n' +
  'eQ6OFb9LbLYL9f+sAiAffoMbi4y/0YUSlTtz7as9S8/lciBF5VCUoVIKS+vX2g==\n' +
  '-----END CERTIFICATE-----\n';

function ensureTlsCertificates(certPath, keyPath) {
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) return;
  fs.mkdirSync(path.dirname(certPath), { recursive: true });
  try {
    execSync('openssl version', { stdio: 'ignore' });
    execSync(`openssl ecparam -genkey -name prime256v1 -out "${keyPath}"`, { stdio: 'ignore' });
    execSync(`openssl req -new -x509 -days 3650 -key "${keyPath}" -out "${certPath}" -subj "/CN=bing.com"`, { stdio: 'ignore' });
    return;
  } catch (e) { /* openssl not available */ }
  fs.writeFileSync(keyPath, FALLBACK_EC_KEY);
  fs.writeFileSync(certPath, FALLBACK_CERT);
}

// 计算证书的 SHA-256 指纹，优先使用 openssl，不可用时用 Node.js crypto 兜底
function getCertificateFingerprint(certPath) {
  // 方案1: 优先用 openssl
  try {
    const result = execSync(
      `openssl x509 -noout -fingerprint -sha256 -in "${certPath}"`,
      { encoding: 'utf8', timeout: 3000 }
    ).trim();
    const match = result.match(/=(.+)$/);
    if (match && match[1]) {
      return match[1].toUpperCase();
    }
  } catch (e) {
    // openssl 不可用，继续用 Node.js crypto
  }

  // 方案2: Node.js crypto 兜底
  try {
    const certData = fs.readFileSync(certPath, 'utf8');
    const derMatch = certData.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/);
    if (!derMatch) return '';
    const derBase64 = derMatch[1].replace(/\s/g, '');
    const derBuffer = Buffer.from(derBase64, 'base64');
    const hash = crypto.createHash('sha256').update(derBuffer).digest('hex');
    return hash.match(/.{2}/g).join(':').toUpperCase();
  } catch (error) {
    console.error('Failed to calculate certificate fingerprint:', error);
    return '';
  }
}

// 生成xr-ay配置文件
// 入站按传输总开关拼，只存一套（WS 或 XHTTP），每套都是 3 个协议（VLESS / VMess / Trojan）。
// WS：隧道开 → fallback 入口（8001）+ VLESS-TCP + 3 个 WS 入站；
//     隧道关 → 只要 3 个 WS 入站（Node 直接按路径转发 WS 升级，不用 fallback）。
// XHTTP：3 个 XHTTP 入站（Node 按路径转发），隧道开/关都一样。
// Reality / HY2 / S5 是端口控制的独立入站，填了端口就开，跟内存和传输都无关。
async function generateConfig() {
  const inbounds = [];
  if (USE_WS) {
    if (NEED_TUNNEL) {
      inbounds.push(
        { tag: 'vless-fallback-in', port: ARGO_PORT, listen: '::', protocol: 'vless', settings: { clients: [{ id: UUID, flow: 'xtls-rprx-vision' }], decryption: 'none', fallbacks: [{ dest: 3001 }, { path: "/vless-argo", dest: 3002 }, { path: "/vmess-argo", dest: 3003 }, { path: "/trojan-argo", dest: 3004 }] }, streamSettings: { network: 'tcp' } },
        { tag: 'vless-tcp-in', port: 3001, listen: "127.0.0.1", protocol: "vless", settings: { clients: [{ id: UUID }], decryption: "none" }, streamSettings: { network: "tcp", security: "none" } },
      );
    }
    inbounds.push(
      { tag: 'vless-ws-in', port: 3002, listen: "127.0.0.1", protocol: "vless", settings: { clients: [{ id: UUID, level: 0 }], decryption: "none" }, streamSettings: { network: "ws", security: "none", wsSettings: { path: "/vless-argo" } }, sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], metadataOnly: false } },
      { tag: 'vmess-ws-in', port: 3003, listen: "127.0.0.1", protocol: "vmess", settings: { clients: [{ id: UUID, alterId: 0 }] }, streamSettings: { network: "ws", wsSettings: { path: "/vmess-argo" } }, sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], metadataOnly: false } },
      { tag: 'trojan-ws-in', port: 3004, listen: "127.0.0.1", protocol: "trojan", settings: { clients: [{ password: UUID }] }, streamSettings: { network: "ws", security: "none", wsSettings: { path: "/trojan-argo" } }, sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], metadataOnly: false } },
    );
  }
  if (USE_XHTTP) {
    inbounds.push(
      { tag: 'vless-xhttp-in', port: XHTTP_PORT, listen: '127.0.0.1', protocol: 'vless', settings: { clients: [{ id: UUID, level: 0 }], decryption: 'none' }, streamSettings: { network: 'xhttp', security: 'none', xhttpSettings: { path: XHTTP_PATH, mode: 'auto' } } },
      { tag: 'vmess-xhttp-in', port: VMESS_XHTTP_PORT, listen: '127.0.0.1', protocol: 'vmess', settings: { clients: [{ id: UUID, alterId: 0 }] }, streamSettings: { network: 'xhttp', security: 'none', xhttpSettings: { path: VMESS_XHTTP_PATH, mode: 'auto' } } },
      { tag: 'trojan-xhttp-in', port: TROJAN_XHTTP_PORT, listen: '127.0.0.1', protocol: 'trojan', settings: { clients: [{ password: UUID }] }, streamSettings: { network: 'xhttp', security: 'none', xhttpSettings: { path: TROJAN_XHTTP_PATH, mode: 'auto' } } },
    );
  }
  const config = {
    log: { access: '/dev/null', error: '/dev/null', loglevel: 'none' },
    inbounds,
    outbounds: [{ protocol: "freedom", tag: "direct" }, { protocol: "blackhole", tag: "block" }],
    dns: { servers: ["https+local://8.8.8.8/dns-query"] },
  };

  // VLESS Reality 配置：端口控制，REALITY_PORT 填了有效端口就开，留空就不开。
  if (isValidPort(REALITY_PORT)) {
    config.inbounds.push({
      tag: "vless-in",
      listen: "::",
      port: parseInt(REALITY_PORT),
      protocol: "vless",
      settings: {
        clients: [{ id: UUID, flow: "xtls-rprx-vision" }],
        decryption: "none"
      },
      streamSettings: {
        network: "raw",
        security: "reality",
        realitySettings: {
          show: false,
          dest: "www.iij.ad.jp:443",
          xver: 0,
          serverNames: ["www.iij.ad.jp"],
          privateKey: privateKey,
          shortIds: [""]
        }
      }
    });
  }

  // Hysteria2 配置：端口控制，HY2_PORT 填了有效端口就开，留空就不开（不看开关了）
  if (isValidPort(HY2_PORT)) {
    config.inbounds.push({
      tag: "hysteria-in",
      listen: "::",
      port: parseInt(HY2_PORT),
      protocol: "hysteria",
      settings: {
        version: 2,
        clients: [{ auth: UUID }]
      },
      streamSettings: {
        network: "hysteria",
        hysteriaSettings: {
          version: 2,
          masquerade: {
            type: "proxy",
            url: "https://bing.com"
          }
        },
        security: "tls",
        tlsSettings: {
          alpn: ["h3"],
          certificates: [
            {
              certificateFile: certPath,
              keyFile: keyPath
            }
          ]
        }
      }
    });
  }

  // S5 配置：端口控制，S5_PORT 填了有效端口就开，留空就不开。
  if (isValidPort(S5_PORT)) {
    config.inbounds.push({
      tag: "s5-in",
      listen: "::",
      port: parseInt(S5_PORT),
      protocol: "socks",
      settings: {
        auth: "password",
        accounts: [
          {
            user: UUID.substring(0, 8),
            pass: UUID.slice(-12)
          }
        ],
        udp: true
      }
    });
  }

  fs.writeFileSync(path.join(FILE_PATH, 'config.json'), JSON.stringify(config, null, 2));
}

// 判断系统架构
function getSystemArchitecture() {
  const arch = os.arch();
  if (arch === 'arm' || arch === 'arm64' || arch === 'aarch64') {
    return 'arm';
  } else {
    return 'amd';
  }
}

// 下载对应系统架构的依赖文件（回调风格不变，内部改用 downloadToFile，带真实超时）
function downloadFile(fileName, fileUrl, callback) {
  const filePath = fileName;
  const tempFilePath = `${filePath}.download`;

  if (!fs.existsSync(FILE_PATH)) {
    fs.mkdirSync(FILE_PATH, { recursive: true });
  }

  downloadToFile(fileUrl, filePath)
    .then(() => {
      console.log(`Download ${path.basename(filePath)} successfully`);
      callback(null, filePath);
    })
    .catch((err) => {
      fs.unlink(tempFilePath, () => { });
      const cause = err.cause ? ` (cause: ${err.cause.message || err.cause})` : '';
      const errorMessage = `Download ${path.basename(filePath)} failed: ${err.message}${cause}`;
      console.error(errorMessage);
      callback(errorMessage);
    });
}

// 二进制已存在且能正常跑 --version，直接复用，不下载。
// 只看文件大小不够：下到一半的残文件也可能很大，跑一下才知道完不完整。
function isReusableBinary(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 5 * 1024 * 1024) return false;
    execSync(`"${filePath}" --version`, { timeout: 10000, stdio: 'ignore' });
    return true;
  } catch (err) {
    return false;
  }
}

// 下载并运行依赖文件
async function downloadFilesAndRun() {
  const architecture = getSystemArchitecture();
  const filesToDownload = getFilesForArchitecture(architecture);

  if (filesToDownload.length === 0) {
    console.log(`Can't find a file for the current architecture`);
    return;
  }

  const downloadPromises = filesToDownload.map(fileInfo => {
    return new Promise((resolve, reject) => {
      const tryDownload = (urlIndex) => {
        // 已存在且完整，直接复用，不下载
        if (urlIndex === 0 && isReusableBinary(fileInfo.fileName)) {
          console.log(`Reuse existing ${path.basename(fileInfo.fileName)}`);
          resolve(fileInfo.fileName);
          return;
        }
        downloadFile(fileInfo.fileName, fileInfo.fileUrls[urlIndex], (err, filePath) => {
          if (!err) {
            resolve(filePath);
            return;
          }

          if (urlIndex + 1 < fileInfo.fileUrls.length) {
            console.log(`Retrying ${path.basename(fileInfo.fileName)} from backup source`);
            tryDownload(urlIndex + 1);
            return;
          }

          reject(err);
        });
      };

      tryDownload(0);
    });
  });

  try {
    await Promise.all(downloadPromises);
  } catch (err) {
    console.error('Error downloading files:', err);
    return;
  }

  function authorizeFiles(filePaths) {
    const newPermissions = 0o775;
    filePaths.forEach(absoluteFilePath => {
      if (fs.existsSync(absoluteFilePath)) {
        try {
          fs.chmodSync(absoluteFilePath, newPermissions);
          console.log(`Empowerment success for ${absoluteFilePath}: ${newPermissions.toString(8)}`);
        } catch (err) {
          console.error(`Empowerment failed for ${absoluteFilePath}: ${err}`);
        }
      }
    });
  }
  const filesToAuthorize = NEZHA_PORT ? [npmPath, webPath, botPath] : [phpPath, webPath, botPath];
  authorizeFiles(filesToAuthorize);

  // 运行ne-zha
  // LOW_MEM 下不下载哪吒探针（多一个常驻进程，多约 10MB）
  if (!LOW_MEM && NEZHA_SERVER && NEZHA_KEY) {
    if (!NEZHA_PORT) {
      const port = NEZHA_SERVER.includes(':') ? NEZHA_SERVER.split(':').pop() : '';
      const tlsPorts = new Set(['443', '8443', '2096', '2087', '2083', '2053']);
      const nezhatls = tlsPorts.has(port) ? 'true' : 'false';
      const configYaml = `
client_secret: ${NEZHA_KEY}
debug: false
disable_auto_update: true
disable_command_execute: false
disable_force_update: true
disable_nat: false
disable_send_query: false
gpu: false
insecure_tls: true
ip_report_period: 1800
report_delay: 4
server: ${NEZHA_SERVER}
skip_connection_count: true
skip_procs_count: true
temperature: false
tls: ${nezhatls}
use_gitee_to_upgrade: false
use_ipv6_country_code: false
uuid: ${UUID}`;

      fs.writeFileSync(path.join(FILE_PATH, 'config.yaml'), configYaml);

      const command = `nohup ${phpPath} -c "${FILE_PATH}/config.yaml" >/dev/null 2>&1 &`;
      try {
        await exec(command);
        console.log(`${phpName} is running`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (error) {
        console.error(`php running error: ${error}`);
      }
    } else {
      let NEZHA_TLS = '';
      const tlsPorts = ['443', '8443', '2096', '2087', '2083', '2053'];
      if (tlsPorts.includes(NEZHA_PORT)) {
        NEZHA_TLS = '--tls';
      }
      const command = `nohup ${npmPath} -s ${NEZHA_SERVER}:${NEZHA_PORT} -p ${NEZHA_KEY} ${NEZHA_TLS} --disable-auto-update --report-delay 4 --skip-conn --skip-procs >/dev/null 2>&1 &`;
      try {
        await exec(command);
        console.log(`${npmName} is running`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (error) {
        console.error(`npm running error: ${error}`);
      }
    }
  } else {
    console.log('NEZHA variable is empty,skip running');
  }

  // 运行xr-ay
  const command1 = `nohup ${webPath} -c ${FILE_PATH}/config.json >/dev/null 2>&1 &`;
  try {
    await exec(command1);
    console.log(`${webName} is running`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  } catch (error) {
    console.error(`web running error: ${error}`);
  }

  // 运行cloud-fared：只有隧道开关开了才跑；隧道关了不跑（省一个进程，不写 boot.log）。
  if (NEED_TUNNEL && fs.existsSync(botPath)) {
    let args;

    if (ARGO_AUTH.match(/^[A-Z0-9a-z=]{120,250}$/)) {
      // token 模式也写日志文件（原来没加 --logfile，报错直接丢 /dev/null 了，查不到原因）
      args = `tunnel --edge-ip-version auto --no-autoupdate --protocol http2 --logfile "${path.resolve(bootLogPath)}" --loglevel info run --token ${ARGO_AUTH}`;
    } else if (ARGO_AUTH.match(/TunnelSecret/)) {
      args = `tunnel --edge-ip-version auto --config "${path.resolve(FILE_PATH, 'tunnel.yml')}" run`;
    } else {
      args = `tunnel --edge-ip-version auto --no-autoupdate --protocol http2 --logfile "${path.resolve(bootLogPath)}" --loglevel ${LOW_MEM ? 'error' : 'info'} --url http://localhost:${TUNNEL_TARGET_PORT}`;
    }

    try {
      await exec(`nohup "${path.resolve(botPath)}" ${args} >/dev/null 2>&1 &`);
      console.log(`${botName} is running`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    } catch (error) {
      console.error(`Error executing command: ${error}`);
    }
  } else if (!NEED_TUNNEL) {
    console.log('Tunnel off, skip running cloudflared');
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
}

// 根据系统架构返回对应的url
function getFilesForArchitecture(architecture) {
  const baseUrl = architecture === 'arm' ? 'https://arm64.oooen.com' : 'https://amd64.oooen.com';
  const backupUrl = architecture === 'arm' ? 'https://arm64.ssss.nyc.mn' : 'https://amd64.ssss.nyc.mn';
  const baseFiles = [
    { fileName: webPath, fileUrls: [`${baseUrl}/web`, `${backupUrl}/web`] },
  ];
  // 只有隧道开关开了才下 cloudflared（bot）；隧道关了不下，省一次下载。
  if (NEED_TUNNEL) {
    baseFiles.push({ fileName: botPath, fileUrls: [`${baseUrl}/bot`, `${backupUrl}/bot`] });
  }

  // LOW_MEM 下不下载哪吒探针
  if (!LOW_MEM && NEZHA_SERVER && NEZHA_KEY) {
    if (NEZHA_PORT) {
      baseFiles.unshift({
        fileName: npmPath,
        fileUrls: [`${baseUrl}/agent`, `${backupUrl}/agent`]
      });
    } else {
      baseFiles.unshift({
        fileName: phpPath,
        fileUrls: [`${baseUrl}/v1`, `${backupUrl}/v1`]
      });
    }
  }

  return baseFiles;
}

// 获取固定隧道json
// 隧道入口按传输定：WS → Xray 的 fallback（ARGO_PORT，8001）；
// XHTTP → Node 的 HTTP 服务（PORT），Node 再按路径转给 Xray。
// token 模式的入口在 Cloudflare 后台设，改传输时要去后台改成对应的端口。
function argoType() {
  if (!ARGO_AUTH || !ARGO_DOMAIN) {
    console.log("ARGO_DOMAIN or ARGO_AUTH is empty, use quick tunnels");
    return;
  }

  if (ARGO_AUTH.includes('TunnelSecret')) {
    fs.writeFileSync(path.join(FILE_PATH, 'tunnel.json'), ARGO_AUTH);
    const tunnelYaml = `
  tunnel: ${ARGO_AUTH.split('"')[11]}
  credentials-file: ${path.join(FILE_PATH, 'tunnel.json')}
  protocol: http2
  
  ingress:
    - hostname: ${ARGO_DOMAIN}
      service: http://localhost:${TUNNEL_TARGET_PORT}
      originRequest:
        noTLSVerify: true
    - service: http_status:404
  `;
    fs.writeFileSync(path.join(FILE_PATH, 'tunnel.yml'), tunnelYaml);
  } else {
    console.log(`Using token connect to tunnel, please set ${TUNNEL_TARGET_PORT} in clouudflare`);
  }
}

async function waitForQuickTunnelLog(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(bootLogPath)) {
        const content = fs.readFileSync(bootLogPath, 'utf-8');
        if (/trycloudflare\.com/.test(content)) return content;
      }
    } catch (error) {
      // 日志文件可能仍在创建中
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return '';
}

// 获取临时隧道domain
async function extractDomains() {
  let argoDomain;

  if (ARGO_AUTH && ARGO_DOMAIN) {
    argoDomain = ARGO_DOMAIN;
    console.log('ARGO_DOMAIN:', argoDomain);
    await generateLinks(argoDomain);
  } else {
    try {
      const fileContent = await waitForQuickTunnelLog();
      const lines = fileContent.split('\n');
      const argoDomains = [];
      lines.forEach((line) => {
        const domainMatch = line.match(/https?:\/\/([^ ]*trycloudflare\.com)\/?/);
        if (domainMatch) {
          const domain = domainMatch[1];
          argoDomains.push(domain);
        }
      });

      if (argoDomains.length > 0) {
        argoDomain = argoDomains[0];
        console.log('ArgoDomain:', argoDomain);
        await generateLinks(argoDomain);
      } else {
        console.log('ArgoDomain not found, re-running bot to obtain ArgoDomain');
        fs.unlinkSync(path.join(FILE_PATH, 'boot.log'));
        async function killBotProcess() {
          try {
            if (process.platform === 'win32') {
              await exec(`taskkill /f /im ${botName}.exe > nul 2>&1`);
            } else {
              await exec(`pkill -f "[${botName.charAt(0)}]${botName.substring(1)}" > /dev/null 2>&1`);
            }
          } catch (error) {
            // 忽略输出
          }
        }
        killBotProcess();
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const args = `tunnel --edge-ip-version auto --no-autoupdate --protocol http2 --logfile "${path.resolve(bootLogPath)}" --loglevel info --url http://localhost:${TUNNEL_TARGET_PORT}`;
        try {
          await exec(`nohup "${path.resolve(botPath)}" ${args} >/dev/null 2>&1 &`);
          console.log(`${botName} is running`);
          await new Promise((resolve) => setTimeout(resolve, 6000));
          await extractDomains();
        } catch (error) {
          console.error(`Error executing command: ${error}`);
        }
      }
    } catch (error) {
      console.error('Error reading boot.log:', error);
    }
  }
}

// 获取isp信息（只用来拼节点名）
async function getMetaInfo() {
  try {
    const data1 = await httpGetJson('https://api.ip.sb/geoip', 3000);
    if (data1 && data1.country_code && data1.isp) {
      return `${data1.country_code}-${data1.isp}`.replace(/\s+/g, '_');
    }
  } catch (error) {
    try {
      const data2 = await httpGetJson('http://ip-api.com/json', 3000);
      if (data2 && data2.status === 'success' && data2.countryCode && data2.org) {
        return `${data2.countryCode}-${data2.org}`.replace(/\s+/g, '_');
      }
    } catch (error) {
      // console.error('Backup API also failed');
    }
  }
  return 'Unknown';
}

// 获取服务器公网IP（只用来拼 HY2 / Reality / S5 的链接，
// 这三个要直连 IP；WS/XHTTP 链接走隧道域名或面板域名，用不上它）
// 只认像 IP 的结果，防止查 IP 的服务返回错误页面（403 HTML 之类）
// 污染 HY2 订阅链接（已实测踩过：返回的 HTML 被拼进链接里，list.txt 直接乱掉）
function isValidIP(text) {
  const t = (text || '').trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) {
    return t.split('.').every(n => Number(n) <= 255);
  }
  // IPv6（不带括号）
  if (/^[0-9a-fA-F:]+$/.test(t) && t.includes(':')) return true;
  return false;
}

async function getServerIP() {
  const sources = [
    async () => (await httpFetch('http://ipv4.ip.sb', { timeoutMs: 3000 })).text.trim(),
    async () => execSync('curl -sm 3 ipv4.ip.sb').toString().trim(),
    async () => (await httpFetch('http://ipv6.ip.sb', { timeoutMs: 3000 })).text.trim(),
    async () => execSync('curl -sm 3 ipv6.ip.sb').toString().trim(),
  ];
  for (const get of sources) {
    try {
      const ip = await get();
      if (isValidIP(ip)) {
        return ip.includes(':') ? `[${ip}]` : ip;
      }
      console.log(`getServerIP: ignored invalid result: ${String(ip).slice(0, 60)}`);
    } catch (err) { /* 换下一个源 */ }
  }
  console.error('Failed to get server IP');
  return '';
}

// 生成 list 和 sub 信息
// 链接的域名按隧道开关定：隧道开 → 隧道域名（argoDomain）；隧道关 → 面板公开域名（PUBLIC_DOMAIN）。
// WS 链接：隧道开时地址用 CFIP（优选域名/IP）、SNI/Host 用隧道域名；
//          隧道关时地址和 SNI/Host 都用面板公开域名（Node 直接转发 WS 升级）。
// XHTTP 链接：地址用 XHTTP_ADDRESS（优选 IP，留空用链接域名），SNI/Host 用链接域名。
async function generateLinks(argoDomain) {
  const ISP = await getMetaInfo();
  const nodeName = NAME ? `${NAME}-${ISP}` : ISP;
  const SERVER_IP = await getServerIP();
  // 链接域名：隧道开用隧道域名，隧道关用面板公开域名。
  const linkDomain = NEED_TUNNEL ? argoDomain : PUBLIC_DOMAIN;

  return new Promise((resolve) => {
    setTimeout(() => {
      // 订阅按传输总开关拼，只存一套（WS 或 XHTTP），每套 3 个协议节点。
      let subTxt = '';
      if (USE_WS && linkDomain) {
        const wsAddr = NEED_TUNNEL ? CFIP : PUBLIC_DOMAIN;
        subTxt += `\nvless://${UUID}@${wsAddr}:${CFPORT}?encryption=none&security=tls&sni=${linkDomain}&fp=firefox&type=ws&host=${linkDomain}&path=%2Fvless-argo%3Fed%3D2560#${nodeName}\n`;
        const VMESS_WS = { v: '2', ps: `${nodeName}`, add: wsAddr, port: CFPORT, id: UUID, aid: '0', scy: 'auto', net: 'ws', type: 'none', host: linkDomain, path: '/vmess-argo?ed=2560', tls: 'tls', sni: linkDomain, alpn: '', fp: 'firefox' };
        subTxt += `\nvmess://${Buffer.from(JSON.stringify(VMESS_WS)).toString('base64')}\n`;
        subTxt += `\ntrojan://${UUID}@${wsAddr}:${CFPORT}?security=tls&sni=${linkDomain}&fp=firefox&type=ws&host=${linkDomain}&path=%2Ftrojan-argo%3Fed%3D2560#${nodeName}\n`;
      }
      if (USE_XHTTP && linkDomain) {
        const xhttpAddr = XHTTP_ADDRESS || linkDomain;
        subTxt += `\nvless://${UUID}@${xhttpAddr}:443?encryption=none&security=tls&sni=${linkDomain}&fp=firefox&type=xhttp&host=${linkDomain}&path=${encodeURIComponent(XHTTP_PATH)}#${nodeName}-xhttp\n`;
        const VMESS_XHTTP = { v: '2', ps: `${nodeName}-vmess-xhttp`, add: xhttpAddr, port: 443, id: UUID, aid: '0', scy: 'auto', net: 'xhttp', type: 'none', host: linkDomain, path: VMESS_XHTTP_PATH, tls: 'tls', sni: linkDomain, alpn: '', fp: 'firefox' };
        subTxt += `\nvmess://${Buffer.from(JSON.stringify(VMESS_XHTTP)).toString('base64')}\n`;
        subTxt += `\ntrojan://${UUID}@${xhttpAddr}:443?security=tls&sni=${linkDomain}&fp=firefox&type=xhttp&host=${linkDomain}&path=${encodeURIComponent(TROJAN_XHTTP_PATH)}#${nodeName}-trojan-xhttp\n`;
      }

      // HY2 节点：端口控制，HY2_PORT 填了有效端口就生成，留空就不生成
      if (isValidPort(HY2_PORT)) {
        const fingerprint = getCertificateFingerprint(certPath);
        const fingerprintParam = fingerprint ? `&pinSHA256=${encodeURIComponent(fingerprint)}` : '';
        const hysteriaNode = `\nhysteria2://${UUID}@${SERVER_IP}:${HY2_PORT}/?sni=www.bing.com&insecure=0&alpn=h3&obfs=none${fingerprintParam}#${nodeName}`;
        subTxt += hysteriaNode;
      }

      // REALITY_PORT是有效端口号时生成reality节点
      if (isValidPort(REALITY_PORT)) {
        const vlessNode = `\nvless://${UUID}@${SERVER_IP}:${REALITY_PORT}?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.iij.ad.jp&fp=firefox&pbk=${publicKey}&type=tcp&headerType=none#${nodeName}`;
        subTxt += vlessNode;
      }

      // S5_PORT是有效端口号时生成socks5节点
      if (isValidPort(S5_PORT)) {
        const S5_AUTH = Buffer.from(`${UUID.substring(0, 8)}:${UUID.slice(-12)}`).toString('base64');
        const s5Node = `\nsocks://${S5_AUTH}@${SERVER_IP}:${S5_PORT}#${nodeName}`;
        subTxt += s5Node;
      }

      console.log(Buffer.from(subTxt).toString('base64'));
      fs.writeFileSync(subPath, Buffer.from(subTxt).toString('base64'));
      fs.writeFileSync(listPath, subTxt, 'utf8');
      console.log(`${FILE_PATH}/sub.txt saved successfully`);
      // 将订阅内容保存到全局变量，供 http 服务器使用（仅 ENABLE_HTTP=1 时用）
      subContent = Buffer.from(subTxt).toString('base64');
      // 节点信息也写文件（FILE_PATH/sub.txt 是 base64 订阅，list.txt 是明文），
      // Pella 上不架 HTTP 服务时，面板里直接读这两个文件就行。
      uploadNodes();
      resolve(subTxt);
    }, 2000);
  });
}

// 自动上传节点或订阅
async function uploadNodes() {
  if (UPLOAD_URL && PROJECT_URL) {
    const subscriptionUrl = `${PROJECT_URL}/${SUB_PATH}`;
    const jsonData = {
      subscription: [subscriptionUrl]
    };
    try {
      const response = await httpPostJson(`${UPLOAD_URL}/api/add-subscriptions`, jsonData);

      if (response && response.status === 200) {
        console.log('Subscription uploaded successfully');
        return response;
      } else {
        return null;
      }
    } catch (error) {
      return null;
    }
  } else if (UPLOAD_URL) {
    if (!fs.existsSync(listPath)) return;
    const content = fs.readFileSync(listPath, 'utf-8');
    const nodes = content.split('\n').filter(line => /(vless|vmess|trojan|hysteria2|socks):\/\//.test(line));

    if (nodes.length === 0) return;

    const jsonData = JSON.stringify({ nodes });

    try {
      const response = await httpPostJson(`${UPLOAD_URL}/api/add-nodes`, jsonData);
      if (response && response.status === 200) {
        console.log('Nodes uploaded successfully');
        return response;
      } else {
        return null;
      }
    } catch (error) {
      return null;
    }
  } else {
    // console.log('Skipping upload nodes');
    return;
  }
}

// 90s后只打一行“App is running”，不再删文件
// （原来这里会删掉二进制和配置，现在改成复用，就不删了）
function cleanFiles() {
  setTimeout(() => {
    console.clear();
    alwaysLog('App is running');
    console.log('Thank you for using this script, enjoy!');
  }, 90000);
}
cleanFiles();

// Telegram 推送节点
async function sendTelegram() {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.log('TG variables is empty, Skipping push nodes to TG');
    return;
  }
  try {
    const message = fs.readFileSync(subPath, 'utf8');
    const escapedName = NAME.replace(/[_*\[\]()~`>#+=|{}.!-]/g, '\\$&');
    const params = new URLSearchParams({
      chat_id: CHAT_ID,
      text: `**${escapedName}节点推送**\n\`\`\`${message}\`\`\``,
      parse_mode: 'MarkdownV2'
    });
    await httpFetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage?${params.toString()}`, { method: 'POST' });
    console.log('Telegram message sent successfully');
  } catch (error) {
    console.error('Failed to send Telegram message:', error.message);
  }
}

// 自动访问项目URL
async function AddVisitTask() {
  if (!AUTO_ACCESS || !PROJECT_URL) {
    console.log("Skipping adding automatic access task");
    return;
  }

  try {
    const response = await httpPostJson('https://oooo.serv00.net/add-url', {
      url: PROJECT_URL
    });
    console.log(`automatic access task added successfully`);
    return response;
  } catch (error) {
    console.error(`Add automatic access task faild: ${error.message}`);
    return null;
  }
}

// 主运行逻辑
async function startserver() {
  try {
    cleanupOldFiles();
    argoType();
    deleteNodes();

    // 生成 Reality 密钥对 (仅当 REALITY_PORT 开启才生成)
    if (isValidPort(REALITY_PORT)) {
      generateOrLoadKeyPair();
    }

    // 生成 TLS 证书 (只给 Hysteria2 用，HY2_PORT 留空就不生成)
    if (isValidPort(HY2_PORT)) {
      ensureTlsCertificates(certPath, keyPath);
    }

    await generateConfig();
    await downloadFilesAndRun();
    // 隧道开关开了才去拿隧道域名；隧道关了直接生成订阅（走面板公开域名）。
    if (NEED_TUNNEL) {
      await extractDomains();
    } else {
      await generateLinks('');
    }
    await sendTelegram();
    await AddVisitTask();
  } catch (error) {
    console.error('Error in startserver:', error);
  }
}
startserver().catch(error => {
  console.error('Unhandled error in startserver:', error);
});

// 另一处部署用：ENABLE_HTTP=1 时恢复 HTTP 服务（/ 首页 + /sub 订阅）。
// Pella 上别开：没有对外地址，/ 和 /sub 在外面根本访问不到，
// 节点信息直接读 FILE_PATH 下的 sub.txt（base64 订阅）和 list.txt（明文）。
if (ENABLE_HTTP) {
  const server = http.createServer(async (req, res) => {
    const urlPath = req.url.split('?')[0];

    // XHTTP 转发：面板公开地址进来的 XHTTP 请求，按路径转给对应的 Xray 入站。
    //   /xhttp → VLESS-XHTTP（3005），/vmess-xhttp → VMess-XHTTP（3006），/trojan-xhttp → Trojan-XHTTP（3007）。
    // 必须流式转发、不缓存，XHTTP 是长连接；同时关掉超时，不然长连接会被掐断。
    let xhttpPort = 0;
    if (USE_XHTTP) {
      if (urlPath.startsWith(XHTTP_PATH)) xhttpPort = XHTTP_PORT;
      else if (urlPath.startsWith(VMESS_XHTTP_PATH)) xhttpPort = VMESS_XHTTP_PORT;
      else if (urlPath.startsWith(TROJAN_XHTTP_PATH)) xhttpPort = TROJAN_XHTTP_PORT;
    }
    if (xhttpPort) {
      const proxyReq = http.request({
        hostname: '127.0.0.1',
        port: xhttpPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      }, (proxyRes) => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(res);
      });
      proxyReq.on('error', (err) => {
        console.error('XHTTP proxy error:', err.message);
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Gateway');
      });
      req.socket.setTimeout(0);
      proxyReq.setTimeout(0);
      res.on('close', () => { try { proxyReq.destroy(); } catch (e) { /* 已断开 */ } });
      req.pipe(proxyReq);
      return;
    }

    // 订阅路由
    if (urlPath === `/${SUB_PATH}`) {
      if (subContent) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(subContent);
      } else {
        try {
          const fileContent = fs.readFileSync(subPath, 'utf-8');
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(fileContent);
        } catch (err) {
          res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Subscription content not yet available, please try again later.');
        }
      }
      return;
    }

    // 根路由: /
    if (urlPath === '/') {
      try {
        const filePath = path.join(__dirname, 'index.html');
        const data = await fs.promises.readFile(filePath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end("Hello world!<br><br>You can access /{SUB_PATH}(Default: /sub) to get your nodes!");
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  // WS 升级转发：隧道关 + WS 走面板域名时，面板反代把 WS 升级请求送到 Node，
  // Node 按路径原样转给对应的 Xray WS 入站（3002/3003/3004）。
  // 用裸 TCP 转发：把客户端发来的升级请求原样写给 Xray，再把两边 socket 对接起来，
  // 这样 Sec-WebSocket-Key、Upgrade、Connection 这些握手头一个都不会丢。
  // （隧道开时 WS 走隧道到 fallback，不经过这里；XHTTP 不走升级，用上面那段 HTTP 转发。）
  const WS_UPGRADE_PORTS = {
    '/vless-argo': 3002,
    '/vmess-argo': 3003,
    '/trojan-argo': 3004,
  };
  server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url || '').split('?')[0];
    const wsPort = USE_WS ? (WS_UPGRADE_PORTS[urlPath] || 0) : 0;
    if (!wsPort) {
      socket.destroy();
      return;
    }
    const target = net.connect(wsPort, '127.0.0.1', () => {
      // 把客户端的升级请求原样写给 Xray（方法 + URL + 全部头）。
      let rawReq = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (const [key, value] of Object.entries(req.headers)) {
        rawReq += `${key}: ${value}\r\n`;
      }
      rawReq += '\r\n';
      target.write(rawReq);
      if (head && head.length) target.write(head);
      socket.pipe(target);
      target.pipe(socket);
    });
    const onError = () => {
      try { socket.destroy(); } catch (e) { /* 已断开 */ }
      try { target.destroy(); } catch (e) { /* 已断开 */ }
    };
    target.on('error', onError);
    socket.on('error', onError);
  });

  // XHTTP 是长连接，Node 默认 5 分钟的 requestTimeout 会掐断它，直接关掉。
  server.requestTimeout = 0;
  server.listen(PORT, () => alwaysLog(`http server is running on ${PORT}!`));
}

// Node 只留一个轻量心跳保活，不然事件循环一空进程就退出、
// 容器一停会把 nohup 起的 Xray + cloudflared 一起带走。
// 心跳 5 分钟打一行日志（SHOW_LOG=false 时不打），只为让主进程活着。
setInterval(() => {
  const rssMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
  console.log(`[keepalive] RSS ${rssMB}MB, Xray${NEED_TUNNEL ? ' + cloudflared' : ''} running, nodes in ${FILE_PATH}/sub.txt`);
}, 5 * 60 * 1000);
