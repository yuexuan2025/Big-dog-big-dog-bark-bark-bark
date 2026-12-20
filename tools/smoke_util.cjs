'use strict';

// 冒烟测试公用件：起静态服务 + 启动本机 Chromium/Chrome + CDP 会话 + 断言收集。
// 目标是在 Linux / macOS / Windows 的 CI 里都能跑，不依赖 Windows 打包产物。

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
};

/** 在项目根目录起一个只读静态服务，返回 { origin, close }。 */
function serveStatic(rootDir, port = 0) {
  const server = http.createServer((request, response) => {
    const urlPath = decodeURIComponent((request.url || '/').split('?')[0]);
    const relativePath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const filePath = path.join(rootDir, relativePath);
    if (!filePath.startsWith(rootDir)) {
      response.writeHead(403).end('forbidden');
      return;
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        response.writeHead(404).end('not found');
        return;
      }
      response.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      response.end(data);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch (_) { /* 权限问题直接跳过 */ }
  }
  throw new Error(
    '未找到 Chrome/Chromium，可设置环境变量 CHROME_PATH 指向浏览器可执行文件',
  );
}

function getJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: urlPath }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve(body));
    });
    request.on('error', reject);
    request.setTimeout(1000, () => request.destroy(new Error('timeout')));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 启动无头浏览器并建立 CDP 会话；失败时会带上浏览器日志便于排查。 */
async function launch({ url, port, timeoutMs = 20000 }) {
  const executable = findBrowser();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dagoutap-smoke-'));
  const logPath = path.join(profileDir, 'browser.log');
  const logFd = fs.openSync(logPath, 'w');
  const child = spawn(executable, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-extensions',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=900,700',
    url,
  ], { stdio: ['ignore', logFd, logFd] });

  const cleanup = async () => {
    try { child.kill(); } catch (_) { /* 已退出 */ }
    await sleep(150);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) { /* 清理失败可忽略 */ }
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = JSON.parse(await getJson(port, '/json/list'));
      const page = list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) {
        const session = await connect(page.webSocketDebuggerUrl);
        return { ...session, close: cleanup };
      }
    } catch (_) {
      /* 浏览器尚未就绪，继续重试 */
    }
    await sleep(200);
  }

  await cleanup();
  let logTail = '';
  try { logTail = fs.readFileSync(logPath, 'utf8').slice(-800); } catch (_) { /* 无日志 */ }
  throw new Error(`浏览器调试端口 ${port} 连接超时\n${logTail}`);
}

function connect(webSocketDebuggerUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl);
    const pending = new Map();
    const exceptions = [];
    const consoleErrors = [];
    let id = 0;

    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')));
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
      if (message.method === 'Runtime.exceptionThrown') {
        exceptions.push(
          message.params.exceptionDetails?.exception?.description ||
          message.params.exceptionDetails?.text,
        );
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        consoleErrors.push(
          message.params.args.map((arg) => arg.value ?? arg.description).join(' '),
        );
      }
    });
    ws.addEventListener('open', () => {
      const send = (method, params = {}) => new Promise((done) => {
        const messageId = ++id;
        pending.set(messageId, done);
        ws.send(JSON.stringify({ id: messageId, method, params }));
      });
      const evaluate = async (expression) => {
        const result = await send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (result.result?.exceptionDetails) {
          const detail = result.result.exceptionDetails;
          return { __err: detail.exception?.description || detail.text };
        }
        return result.result?.result?.value;
      };
      send('Runtime.enable').then(() => resolve({
        send,
        ev: evaluate,
        exceptions,
        consoleErrors,
        close: () => { try { ws.close(); } catch (_) { /* 已关闭 */ } },
      }));
    }, { once: true });
  });
}

/** 断言收集器：全部失败项一次列出，最后统一判定退出码。 */
function createAsserter(title) {
  const failures = [];
  const lines = [];
  return {
    check(name, passed, detail = '') {
      const ok = Boolean(passed);
      if (!ok) failures.push(detail ? `${name}（${detail}）` : name);
      lines.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
      return ok;
    },
    report() {
      console.log(`\n[${title}]`);
      for (const line of lines) console.log(`  ${line}`);
      if (failures.length) {
        console.error(`\n[${title}] 失败 ${failures.length} 项：`);
        for (const failure of failures) console.error(`  - ${failure}`);
        return false;
      }
      console.log(`[${title}] 全部通过（${lines.length} 项）`);
      return true;
    },
  };
}

module.exports = { serveStatic, launch, createAsserter, sleep };
