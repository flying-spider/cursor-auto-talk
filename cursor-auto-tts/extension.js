const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TtsEngine } = require('./ttsEngine');
const { AudioPanel } = require('./audioPanel');
const { HttpBridge, postToOwner } = require('./httpBridge');
const player = require('./player');

const SPOKEN_LOG = path.join(os.homedir(), '.cursor', 'cursor-tts-spoken.log');
const SPOKEN_LOG_OFF = !!process.env.CURSOR_TTS_NO_LOG;

let engine = null;
let panel = null;
let bridge = null;
let statusBar = null;
let autoReadEnabled = false;
let queue = null;

/** 记录「实际送去朗读的文本」，用于和界面原文逐字比对。 */
function logSpoken(source, text) {
  if (SPOKEN_LOG_OFF) return;
  try {
    fs.appendFileSync(SPOKEN_LOG, '[' + new Date().toISOString() + '][' + source + '] ' + text + '\n');
  } catch (e) { /* ignore */ }
}

function cfg() {
  return vscode.workspace.getConfiguration('cursorAutoTts');
}

/** 语速允许范围（相对百分比）。低于 -60% 已经听不清，高于 +120% 意义不大。 */
const RATE_MIN = -60;
const RATE_MAX = 120;
const RATE_STEP = 10;

/**
 * 把用户填的各种写法归一化成「相对百分比」整数。
 * 接受：+20% / -10% / 20%（= 1.2 倍）/ 100% / 1.2（倍速）/ 10（当百分比）/ 数字。
 */
function parseRatePercent(value) {
  if (value == null) return 0;
  if (typeof value === 'number') {
    if (!isFinite(value)) return 0;
    // 0.5 ~ 3 之间当倍速（1.2 → +20%），否则当百分比
    if (value > 0 && value <= 3) return Math.round((value - 1) * 100);
    return Math.round(value);
  }
  const s = String(value).trim();
  if (!s) return 0;
  const m = s.match(/^([+-]?\d+(?:\.\d+)?)\s*(%|x|倍)?$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!isFinite(n)) return 0;
  const unit = (m[2] || '').toLowerCase();
  const signed = s[0] === '+' || s[0] === '-';
  if (unit === 'x' || unit === '倍') return Math.round((n - 1) * 100);
  if (unit === '%') {
    // "+20%" / "-10%" 是相对量；不带符号的 "120%" 是倍速（= +20%），"100%" = +0%
    return signed ? Math.round(n) : Math.round(n - 100);
  }
  if (n > 0 && n <= 3) return Math.round((n - 1) * 100); // 1.2 → +20%
  return Math.round(n);
}

function clampRate(percent) {
  const p = Math.max(RATE_MIN, Math.min(RATE_MAX, Math.round(percent)));
  return Math.round(p / 5) * 5;
}

function formatRate(percent) {
  const p = Math.round(percent) || 0;
  return (p >= 0 ? '+' : '') + p + '%';
}

/** 「+20%」→「1.2×」，给状态栏和提示用。 */
function rateLabel(percent) {
  const x = 1 + (Number(percent) || 0) / 100;
  const s = (Math.round(x * 100) / 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return s + '×';
}

function currentRatePercent() {
  return clampRate(parseRatePercent(cfg().get('rate', '+0%')));
}

function setRate(percent) {
  const p = clampRate(percent);
  cfg().update('rate', formatRate(p), vscode.ConfigurationTarget.Global);
  updateStatus(false);
  const msg = '语速：' + rateLabel(p) + '（' + formatRate(p) + '）';
  vscode.window.setStatusBarMessage(msg, 2500);
  return p;
}

function adjustRate(delta) {
  return setRate(currentRatePercent() + delta);
}

async function pickRate() {
  const cur = currentRatePercent();
  const items = [0.6, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.5, 1.8, 2].map((x) => {
    const p = Math.round((x - 1) * 100);
    return {
      label: rateLabel(p) + (p === cur ? '（当前）' : ''),
      description: formatRate(p),
      percent: p,
    };
  });
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: '选择朗读语速（当前 ' + rateLabel(cur) + '）',
  });
  if (picked) setRate(picked.percent);
}

function cleanForSpeech(text) {
  let t = String(text || '');
  const skip = cfg().get('skipCodeBlocks', true);
  if (skip) {
    const hint = cfg().get('codeBlockHint', '，代码块省略，');
    t = t.replace(/```[\s\S]*?```/g, () => hint);
    t = t.replace(/`[^`\n]*`/g, '');
  }
  // strip markdown/images/links/html
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  t = t.replace(/<[^>]+>/g, '');
  t = t.replace(/[#>*_~|]/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function updateStatus(playing) {
  if (!statusBar) return;
  const rate = rateLabel(currentRatePercent());
  if (playing) {
    statusBar.text = '$(sync~spin) 朗读中… ' + rate;
    statusBar.tooltip = '点击停止朗读（立即停止当前朗读）';
    // 正在念的时候点状态栏就是「停止」，不是「关自动朗读」
    statusBar.command = 'cursorAutoTts.stop';
  } else if (autoReadEnabled) {
    statusBar.text = '$(megaphone) 自动朗读:开 ' + rate;
    statusBar.tooltip = '点击关闭自动朗读（Alt+R 手动朗读，Ctrl+Alt+S 停止，Alt+]/Alt+[ 调语速）';
    statusBar.command = 'cursorAutoTts.toggle';
  } else {
    statusBar.text = '$(unmute) 朗读:关 ' + rate;
    statusBar.tooltip = '点击开启自动朗读（Alt+R 手动朗读，Alt+]/Alt+[ 调语速）';
    statusBar.command = 'cursorAutoTts.toggle';
  }
  statusBar.show();
}

/**
 * 把一段文本切成适合逐段合成的片段。
 *
 * 目的：不必等整条回复都合成完才出声。第一段合成完就立刻播放，
 * 后面的段落在播放期间并行合成，听感上是连续的。
 * 优先在句末标点切；单句过长时再退到逗号/顿号处切。
 */
function splitSegments(text, maxChars) {
  const max = Math.max(20, Number(maxChars) || 60);
  const source = String(text || '');

  // 1) 先按句末标点切成句子
  const sentences = [];
  let cur = '';
  for (const ch of source) {
    cur += ch;
    if ('。！？；!?;\n'.includes(ch)) {
      sentences.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) sentences.push(cur.trim());

  // 2) 单句过长时，在逗号/顿号处再切
  const pieces = [];
  for (const s of sentences) {
    if (!s) continue;
    let rest = s;
    while (rest.length > max) {
      let cut = -1;
      for (let i = Math.min(max, rest.length - 1); i > max / 2; i--) {
        if ('，,、:：'.includes(rest[i])) { cut = i; break; }
      }
      if (cut < 0) cut = max;
      pieces.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) pieces.push(rest);
  }

  // 3) 只有极短碎片（如「好。」）才和相邻段合并，避免为两个字符单独合成一次
  const out = [];
  for (const p of pieces) {
    const last = out.length ? out[out.length - 1] : '';
    if (last && (p.length < 5 || last.length < 5) && last.length + p.length <= max) {
      out[out.length - 1] = last + p;
      continue;
    }
    out.push(p);
  }

  return out.length ? out : (source.trim() ? [source.trim()] : []);
}

/**
 * 一段音频念完之后要留多少静默，由这句结尾的标点决定。
 *
 * 为什么需要它：每一段是单独合成的 mp3，段与段之间原本是「上一段播完立刻接上
 * 下一段」，听起来就是一个字一个字往下冲、没有语气落点。按标点插入停顿之后，
 * 句号处有明显换气，逗号/分号处只有半个停顿，听感接近真人朗读。
 * 逗号以内的停顿由 TTS 自己处理，这里只补段与段之间的那一口气。
 */
function pauseForSegment(text, base) {
  const ms = Math.max(0, Number(base));
  if (!ms) return 0;
  const t = String(text || '').trim();
  const last = t.slice(-1);
  if ('。！？!?…'.includes(last)) return ms;
  if ('；;'.includes(last)) return Math.round(ms * 0.75);
  if ('，,、：:'.includes(last)) return Math.round(ms * 0.5);
  // 没有标点收尾（被字数上限截断或者回复还没写完）：留一点点，不要连着冲
  return Math.round(ms * 0.4);
}

/**
 * 朗读队列：并行合成 + 逐段播放（段间按标点停顿）。
 *
 * 为什么要队列：流式朗读会把一条回复切成很多片，如果每片都像以前那样先
 * player.stop() 再播，就会把上一句拦腰掐断。队列保证「一片播完再播下一片」。
 *
 * 为什么是「逐段」而不是以前那样「把几段拼成一条 mp3 一次播完」：
 *  - 拼接之后一次播放的音频可能长达几十秒，停止时要么等它播完、要么依赖
 *    杀进程；段越短，停止越干脆，中间那些本该有的标点停顿也就无从插入。
 *  - 现在每段播完再按标点停一下（见 pauseForSegment），语句感更自然。
 *  - 合成仍然是并行的：段是提前合成好的，播放只是按顺序一段段取。
 *
 * 去重：hook（整条消息）和 DOM 观察器（逐句分片）会同时投递同一段内容，
 * 这里用一个滚动窗口记录刚念过的文本，只念「还没念过的那部分」。
 *
 * 停止：stop 之后不能只是清空队列 —— 同一轮回复剩下的文本还会继续投递进来，
 * 一投递就又开始念，用户看到的就是「按了停止它在念」。所以停止同时进入
 * 「静音」状态，同一轮回复（turn 相同）的后续文本只记入去重窗口、不出声；
 * 换了一轮（turn 变了 / 安静很久之后才来的新文本 / 手动朗读）才恢复。
 */
class SpeechQueue {
  constructor(ttsEngine) {
    this.engine = ttsEngine;
    this.frames = [];      // 按顺序排列的分段：{ text, buf, task, failed }
    this.busy = false;     // 播放循环是否在跑
    this.gen = 0;          // 打断计数：打断后旧任务不再出声
    this.tail = '';        // 已朗读文本的尾部（归一化），用于去重
    this.tailMax = 8000;
    this.inflight = 0;     // 当前并行合成中的段数
    this._wakers = new Set();
    this.muted = false;        // 停止后是否静音后续内容
    this.mutedTurn = null;     // 被停止的那一轮回复的标识
    this.lastTurn = null;      // 最近一次入队的回复标识
    this.lastStreamAt = 0;     // 最近一次收到流式文本的时间
    this.resumeQuietMs = 3000; // 没有 turn 标识时：安静这么久之后视为新一轮
  }

  /** 清掉待念内容并打断当前播放。resetTail=true 时同时清空去重窗口。 */
  interrupt(resetTail) {
    this.gen++;
    this.frames.length = 0;
    this.inflight = 0;
    if (resetTail) this.tail = '';
    this._notify();
    player.stop();
  }

  /** 用户按了「停止朗读」：立刻停机，并静音这一轮回复剩下的内容。 */
  halt() {
    // 保留去重窗口：停止之后同一轮回复剩下的字不要被当成「没念过」再念一遍
    this.interrupt(false);
    this.muted = true;
    this.mutedTurn = this.lastTurn;
    this.lastStreamAt = Date.now();
    return true;
  }

  /** 手动朗读 / 重新开启自动朗读时解除静音。 */
  unmute() {
    this.muted = false;
    this.mutedTurn = null;
  }

  /** 静音期间判断这条投递要不要放行（放行时顺便解除静音）。 */
  _shouldResume(o) {
    if (!this.muted) return true;
    if (o.force) { this.unmute(); return true; }

    const turn = o.turn == null ? '' : String(o.turn);
    // 换了新一轮回复（hook 的 generation_id、观察器的消息节点都算）：接着念
    if (turn && this.mutedTurn && turn !== this.mutedTurn) { this.unmute(); return true; }
    if (turn && !this.mutedTurn) { this.unmute(); return true; }
    // 没有轮次标识时退化成「安静足够久 = 新的回复」
    if (!turn && Date.now() - this.lastStreamAt >= this.resumeQuietMs) { this.unmute(); return true; }
    return false;
  }

  /**
   * @param {string} rawText
   * @param {{stream?: boolean, minChars?: number, source?: string, turn?: string, force?: boolean}} opts
   * @returns {boolean} 是否真的排队了内容
   */
  enqueue(rawText, opts) {
    const o = opts || {};
    const clean = cleanForSpeech(rawText);
    const minChars = typeof o.minChars === 'number' ? o.minChars : 2;
    if (!clean || clean.length < minChars) return false;

    if (!this._shouldResume(o)) {
      // 停止之后同一轮回复的剩余文本：只记账不出声，免得再被念出来
      this.tail = (this.tail + clean).slice(-this.tailMax);
      this.lastStreamAt = Date.now();
      return false;
    }

    const fresh = cfg().get('dedupe', true) ? this._delta(clean) : clean;
    if (!fresh || fresh.length < minChars) return false;

    logSpoken(o.source || 'unknown', fresh);

    const maxSeg = cfg().get('segmentChars', 60);
    const segments = splitSegments(fresh, maxSeg);
    this.tail = (this.tail + fresh).slice(-this.tailMax);
    if (o.turn != null) this.lastTurn = String(o.turn);
    this.lastStreamAt = Date.now();
    for (const seg of segments) this.frames.push({ text: seg, buf: null, task: null, failed: false });

    player.prewarm();     // 让常驻播放进程在合成这几秒里把 MCI 编译好
    this._fill();
    this._pump();
    return true;
  }

  /** 计算「这段内容里还没念过的部分」。 */
  _delta(text) {
    const tail = this.tail;
    if (!tail) return text;
    if (tail.includes(text)) return '';            // 整段都说过了
    const maxK = Math.min(200, text.length, tail.length);
    for (let k = maxK; k >= 4; k--) {               // 接着上次的结尾往下念
      if (text.startsWith(tail.slice(-k))) return text.slice(k);
    }
    // 结尾一致且不比已念内容长：判定为重复投递
    if (tail.length >= 30 && text.length <= tail.length && text.endsWith(tail.slice(-24))) {
      return '';
    }
    return text;
  }

  /** 等一个事件（合成完成）或超时。 */
  _wait(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._wakers.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this._wakers.add(finish);
    });
  }

  _notify() {
    for (const w of Array.from(this._wakers)) w();
    this._wakers.clear();
  }

  /** 把并行合成补满：始终让最靠前的若干段同时合成。 */
  _fill() {
    const max = Math.max(1, Math.min(8, Number(cfg().get('synthesisConcurrency', 3)) || 3));
    for (const f of this.frames) {
      if (this.inflight >= max) break;
      if (f.buf || f.task || f.failed) continue;
      const gen = this.gen;
      this.inflight++;
      f.task = this.engine.synthesize(f.text)
        .then((b) => {
          if (gen !== this.gen) return;
          if (b && b.length) f.buf = b;
          else f.failed = true;
        })
        .catch(() => { if (gen === this.gen) f.failed = true; })
        .then(() => {
          if (gen !== this.gen) return;
          this.inflight = Math.max(0, this.inflight - 1);
          f.task = null;
          this._fill();        // 有空位就继续往后合成
          this._notify();      // 叫醒等音频的播放循环
        });
    }
  }

  async _pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.frames.length) {
        const gen = this.gen;
        let head = this.frames[0];

        if (!head.buf && !head.failed) {
          this._fill();
          if (!head.buf && !head.failed) {
            await this._wait(1000);    // 等这一段（或更靠前的段）合成完
            continue;
          }
          if (gen !== this.gen) break;
        }
        if (gen !== this.gen) break;

        if (!head.buf) {
          // 合成失败：这一段退回系统语音，接着念后面
          const f = this.frames.shift();
          if (cfg().get('fallbackToSystem', true)) await player.speakNative(f.text);
          if (gen !== this.gen) break;
          continue;
        }

        // 一段一播：停止时最多只损失这一段的尾部，且段间能插入标点停顿
        head = this.frames.shift();
        updateStatus(true);
        const played = await player.playMp3Buffer(head.buf, {
          // 播放进程还没起来就被停止时，直接放弃，不要再出声
          shouldPlay: () => gen === this.gen,
        });
        if (gen !== this.gen) break;
        if (!played && cfg().get('fallbackToSystem', true)) {
          await player.speakNative(head.text);
          if (gen !== this.gen) break;
        }

        // 句号处换气，逗号/分号处短停；后面还有内容才停，最后一段不停
        if (this.frames.length) {
          const pause = pauseForSegment(head.text, cfg().get('segmentPauseMs', 200));
          if (pause > 0) {
            await this._wait(pause);
            if (gen !== this.gen) break;
          }
        }
      }
    } catch (e) {
      console.error('[cursor-auto-tts] speak error:', e && e.message);
    } finally {
      this.busy = false;
      if (this.frames.length) {
        this._pump();               // 兜住入队与退出之间的竞态
      } else {
        updateStatus(false);
      }
    }
  }
}

/** 一次性朗读（手动触发 / MCP）：打断当前内容后整段念，并解除停止后的静音。 */
function speakNow(text, opts) {
  queue.interrupt(!!(opts && opts.resetDedupe));
  queue.unmute();
  return queue.enqueue(text, { source: (opts && opts.source) || 'manual', force: true });
}

async function readClipboard() {
  // prefer active editor selection, then clipboard
  const ed = vscode.window.activeTextEditor;
  let text = '';
  if (ed && !ed.selection.isEmpty) text = ed.document.getText(ed.selection);
  if (!text || !text.trim()) text = await vscode.env.clipboard.readText();
  if (!text || !text.trim()) return;

  // 本窗口不是「朗读主窗口」（端口被别人占着）时，转发给主窗口念，
  // 否则会和主窗口各播各的，声音叠在一起
  if (bridge && !bridge.isOwner) {
    const ok = await postToOwner('/speak', { text, force: true });
    if (!ok) vscode.window.setStatusBarMessage('朗读主窗口没有响应（可重启其它窗口的扩展宿主）', 3000);
    return;
  }

  speakNow(text, { resetDedupe: true, source: 'manual' });
}

/**
 * 停止朗读：立刻静音。
 * 四件事一起做，缺一个都会出现「按了停止还在念」：
 *  1. 清空队列并打断正在跑的那一段（player.stop 杀播放进程）；
 *  2. 进入静音状态，同一轮回复后面继续投递的文本不再出声；
 *  3. 本窗口不是朗读主窗口时，把停止转发给真正在播的那个窗口；
 *  4. 刷新状态栏，让用户看到确实停下来了。
 */
function stop() {
  if (queue) queue.halt();
  if (panel) panel.stop();
  updateStatus(false);
  // 声音可能是在另一个 Cursor 窗口里放的（本机只有一个朗读端口，先占到端口的窗口在念）
  if (bridge && !bridge.isOwner) postToOwner('/stop');
  vscode.window.setStatusBarMessage('已停止朗读（本条回复剩下的内容不再朗读）', 2500);
}

function toggle() {
  autoReadEnabled = !autoReadEnabled;
  cfg().update('autoRead', autoReadEnabled, vscode.ConfigurationTarget.Global);
  if (autoReadEnabled && queue) queue.unmute();
  updateStatus(false);
  vscode.window.setStatusBarMessage(autoReadEnabled ? '已开启自动朗读' : '已关闭自动朗读', 2000);
}

async function activate(context) {
  engine = new TtsEngine();
  panel = new AudioPanel(context);
  queue = new SpeechQueue(engine);

  bridge = new HttpBridge(
    (text, opts) => {
      const o = opts || {};
      if (!o.force && !autoReadEnabled) return;
      if (o.stream) {
        // 流式分片：排队，不打断；长度门槛由投递方（观察器/hook）把控
        queue.enqueue(text, { minChars: 2, source: 'hook/stream', turn: o.turn });
      } else {
        speakNow(text, { source: o.force ? 'mcp' : 'manual' });
      }
    },
    () => ({
      autoRead: autoReadEnabled,
      minChunkChars: cfg().get('minChunkChars', 12),
      muted: !!(queue && queue.muted),
      rate: formatRate(currentRatePercent()),
    }),
    () => stop()
  );

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'cursorAutoTts.toggle';

  context.subscriptions.push(
    vscode.commands.registerCommand('cursorAutoTts.readClipboard', readClipboard),
    vscode.commands.registerCommand('cursorAutoTts.stop', stop),
    vscode.commands.registerCommand('cursorAutoTts.toggle', toggle),
    vscode.commands.registerCommand('cursorAutoTts.rateUp', () => adjustRate(RATE_STEP)),
    vscode.commands.registerCommand('cursorAutoTts.rateDown', () => adjustRate(-RATE_STEP)),
    vscode.commands.registerCommand('cursorAutoTts.rateReset', () => setRate(0)),
    vscode.commands.registerCommand('cursorAutoTts.rateSet', pickRate),
    statusBar
  );

  autoReadEnabled = cfg().get('autoRead', false);
  updateStatus(false);

  await bridge.start();
  vscode.window.setStatusBarMessage('Cursor Auto TTS 已就绪（Alt+R 朗读）', 3000);
}

function deactivate() {
  if (queue) queue.interrupt();
  if (engine && engine.dispose) engine.dispose();
  if (bridge) bridge.dispose();
  if (player.shutdown) player.shutdown();
}

module.exports = {
  activate,
  deactivate,
  SpeechQueue,
  splitSegments,
  pauseForSegment,
  parseRatePercent,
  formatRate,
  rateLabel,
};
