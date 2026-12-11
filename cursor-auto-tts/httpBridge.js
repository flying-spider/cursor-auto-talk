const http = require('http');

const PORT = 51730;
// 抢不到端口（别的窗口已经在朗读）时，隔多久再试一次。
// 主窗口关掉之后要由别的窗口接手，否则自动朗读会彻底哑掉。
const RETRY_MS = 20000;

/**
 * 本机 HTTP 桥接服务。两个来源都往这里发：
 *   1. inject/observer.js —— DevTools 注入的 DOM 观察器，句级流式分片
 *   2. hooks/after-agent-response.js —— Cursor 原生 hook，消息级
 *
 * POST /speak   { text, force?, stream?, turn? }
 *   text   要朗读的文本
 *   force  true = 忽略「自动朗读」开关（MCP speak 工具用）
 *   stream true = 作为流式分片排进队列，不打断正在念的内容
 *   turn   （可选）这一轮回复的标识，如 hook 的 generation_id、观察器的消息节点 id。
 *           停止朗读后，同一 turn 的后续文本会被静音丢弃，换一轮才恢复朗读。
 *
 * GET  /status  返回 { ok, autoRead, muted, rate }，方便排查 hook 是否打通、是否处于停止状态
 * POST /stop    立刻停止朗读（等价于点命令面板的「停止朗读」，也给外部脚本留一个入口）
 *
 * 多窗口说明：Cursor 每个窗口一个扩展宿主，但本机只有一个 51730 端口，
 * 所以只有一个窗口能真正收到 /speak（先占到的那个，称作「朗读主窗口」）。
 * 其余窗口 isOwner=false，它们的「停止朗读 / 手动朗读」会转发给主窗口
 * （见 postToOwner），否则在别的窗口点停止是没有任何反应的。
 */
class HttpBridge {
  constructor(onText, getStatus, onStop) {
    this.onText = onText;
    this.getStatus = getStatus || (() => ({}));
    this.onStop = onStop || null;
    this.server = null;
    this.isOwner = false;      // 本窗口是否是「朗读主窗口」
    this._retryTimer = null;
  }

  _createServer() {
    const server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.writeHead(204); res.end(); return;
      }

      if (req.method === 'GET' && req.url === '/status') {
        let extra = {};
        try { extra = this.getStatus() || {}; } catch (e) { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Object.assign({ ok: true }, extra)));
        return;
      }

      if (req.method === 'POST' && req.url === '/stop') {
        try { if (this.onStop) this.onStop(); } catch (e) { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }

      if (req.method === 'POST' && req.url === '/speak') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try {
            const j = JSON.parse(body);
            if (j && typeof j.text === 'string' && this.onText) {
              this.onText(j.text, {
                force: !!j.force,
                stream: !!j.stream,
                turn: j.turn == null ? undefined : String(j.turn),
              });
            }
          } catch (e) { /* ignore malformed */ }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('cursor-auto-tts bridge ok');
    });
    return server;
  }

  start() {
    if (this.server || this.isOwner) return Promise.resolve();
    return this._listen();
  }

  /** 尝试监听端口；被占用时不算失败，只是本窗口不当主窗口，稍后重试。 */
  _listen() {
    return new Promise((resolve) => {
      if (this.server) {
        try { this.server.close(); } catch (e) { /* ignore */ }
        this.server = null;
      }
      const server = this._createServer();
      this.server = server;

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      server.on('error', (e) => {
        this.isOwner = false;
        const code = e && e.code;
        if (code === 'EADDRINUSE') {
          console.log('[cursor-auto-tts] 端口 ' + PORT + ' 已被另一个 Cursor 窗口占用，'
            + '本窗口作为「非朗读窗口」运行：停止朗读/手动朗读会自动转发过去。');
        } else {
          console.error('[cursor-auto-tts] bridge error:', e && e.message);
        }
        // 端口被占用时也要让 activate 正常结束，否则命令和状态栏会处于半激活状态
        done();
        this._scheduleRetry();
      });

      server.listen(PORT, '127.0.0.1', () => {
        this.isOwner = true;
        done();
      });
    });
  }

  _scheduleRetry() {
    if (this._retryTimer) return;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (this.isOwner) return;
      this._listen().catch(() => { /* ignore */ });
    }, RETRY_MS);
    if (this._retryTimer.unref) this._retryTimer.unref();
  }

  dispose() {
    if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    if (this.server) {
      try { this.server.close(); } catch (e) { /* ignore */ }
      this.server = null;
    }
    this.isOwner = false;
  }
}

/**
 * 往「朗读主窗口」发一个请求（POST /stop、POST /speak）。
 * 只有占住 51730 的那个窗口能收到 /speak，非主窗口的操作都要走这里转发。
 * resolve(true) = 主窗口收到了，resolve(false) = 没有主窗口在跑。
 */
function postToOwner(pathname, body) {
  return new Promise((resolve) => {
    const data = body == null ? '' : JSON.stringify(body);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    try {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: PORT,
          path: pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
          },
          timeout: 1000,
        },
        (res) => { res.resume(); res.on('end', () => finish(true)); }
      );
      req.on('error', () => finish(false));
      req.on('timeout', () => { req.destroy(); finish(false); });
      req.write(data);
      req.end();
    } catch (e) {
      finish(false);
    }
  });
}

module.exports = { HttpBridge, PORT, postToOwner };
