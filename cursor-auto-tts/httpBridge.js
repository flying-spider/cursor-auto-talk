const http = require('http');

const PORT = 51730;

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
 */
class HttpBridge {
  constructor(onText, getStatus, onStop) {
    this.onText = onText;
    this.getStatus = getStatus || (() => ({}));
    this.onStop = onStop || null;
    this.server = null;
  }

  start() {
    if (this.server) return Promise.resolve();
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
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

      this.server.on('error', (e) => {
        console.error('[cursor-auto-tts] bridge error:', e && e.message);
      });
      this.server.listen(PORT, '127.0.0.1', () => resolve());
    });
  }

  dispose() {
    if (this.server) { this.server.close(); this.server = null; }
  }
}

module.exports = { HttpBridge, PORT };
