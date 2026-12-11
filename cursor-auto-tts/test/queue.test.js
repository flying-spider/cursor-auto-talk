// 队列去重 / 增量逻辑自测：不联网、不发声，只验证算法。
// 运行：node test/queue.test.js
const Module = require('module');
const path = require('path');
const origLoad = Module._load;

process.env.CURSOR_TTS_NO_LOG = '1';   // 自测不要污染 ~/.cursor/cursor-tts-spoken.log

// 在 Cursor 之外跑时用假 vscode 模块，让 extension.js 能被 require
Module._load = function (req) {
  if (req === 'vscode') {
    return {
      workspace: { getConfiguration: () => ({ get: (k, d) => d, update: () => Promise.resolve() }) },
      window: {
        createStatusBarItem: () => ({ show() {}, hide() {} }),
        activeTextEditor: null,
        setStatusBarMessage: () => {},
        showQuickPick: async () => undefined,
      },
      StatusBarAlignment: { Right: 2 },
      commands: { registerCommand: () => ({ dispose() {} }) },
      ConfigurationTarget: { Global: 1 },
      env: { clipboard: { readText: async () => '' } },
    };
  }
  return origLoad.apply(this, arguments);
};

const root = path.join(__dirname, '..');
const player = require(path.join(root, 'player.js'));
player.speakNative = () => Promise.resolve(false);
player.playMp3Buffer = () => Promise.resolve(false);
player.stop = () => {};
player.prewarm = () => {};

const {
  SpeechQueue,
  splitSegments,
  parseRatePercent,
  formatRate,
  rateLabel,
} = require(path.join(root, 'extension.js'));

let pass = 0;
let fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log((ok ? 'PASS ' : 'FAIL ') + name + '  -> ' + JSON.stringify(actual) + (ok ? '' : ' (期望 ' + JSON.stringify(expected) + ')'));
  ok ? pass++ : fail++;
}

// 永不 resolve 的合成器：让第一段停在「正在念」，后续段落排队
const engine = { synthesize: () => new Promise(() => {}) };

// 1. 去重窗口
const q1 = new SpeechQueue(engine);
check('首次入队', q1.enqueue('今天天气不错。'), true);
check('完全相同再入队被去重', q1.enqueue('今天天气不错。'), false);

// 2. 增量：同一段文本继续增长
const q2 = new SpeechQueue(engine);
q2.enqueue('这句话还没说完');
check('增长部分只念新增', q2._delta('这句话还没说完，后面还有内容。'), '，后面还有内容。');

// 3. 分片后整条消息重复投递（hook 与观察器并存）
const q3 = new SpeechQueue(engine);
q3.enqueue('第一句话。');
q3.enqueue('第二句话。');
check('整条重复投递被去重', q3.enqueue('第一句话。第二句话。'), false);

// 4. 显式停止后重念同一段应该出声
const q4 = new SpeechQueue(engine);
q4.enqueue('重复朗读测试。');
q4.interrupt(true);
check('停止后清空去重窗口', q4.enqueue('重复朗读测试。'), true);

// 5. 代码块剥离
const q5 = new SpeechQueue(engine);
q5.enqueue('这是说明文字。\n\n```js\nconst a = 1;\n```\n\n后面还有一句。');
check('代码块不被朗读', q5.tail.includes('const a = 1'), false);
check('正文保留', q5.tail.includes('这是说明文字'), true);

// 6. 流式排队顺序：并行合成，但播放顺序严格按入队顺序
const q6 = new SpeechQueue(engine);
q6.enqueue('第一片内容。');
q6.enqueue('第二片内容。');
q6.enqueue('第三片内容。');
check('三段按入队顺序排列', q6.frames.map((f) => f.text), ['第一片内容。', '第二片内容。', '第三片内容。']);
check('并行合成不超过并发上限（默认 3）', q6.inflight, 3);

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');

// 7. 分段合成
check('按句切段', splitSegments('第一句话。第二句话！第三句？', 60), ['第一句话。', '第二句话！第三句？']);
check('极短碎片与相邻段合并', splitSegments('嗯。明白了，我马上处理。', 60).length, 1);
const longSegs = splitSegments('这是一个很长很长的句子，需要被切成多段，才能尽快开始播放，不至于让用户等太久。', 20);
check('长句在逗号处切且不超长', longSegs.every((s) => s.length <= 21), true);
check('切段后内容不丢失', longSegs.join('').replace(/\s/g, ''), '这是一个很长很长的句子，需要被切成多段，才能尽快开始播放，不至于让用户等太久。'.replace(/\s/g, ''));
check('空文本不产生分段', splitSegments('   ', 60).length, 0);

// 8. 停止朗读：立刻停，且同一轮回复剩下的内容不再念
const q7 = new SpeechQueue(engine);
q7.enqueue('第一句。', { stream: true, turn: 'gen-1' });
q7.halt();
check('停止后进入静音', q7.muted, true);
check('停止后清空待念队列', q7.frames.length, 0);
check('同一轮回复的后续文本被丢弃', q7.enqueue('第二轮内容。', { stream: true, turn: 'gen-1' }), false);
check('换了新一轮回复后恢复朗读', q7.enqueue('新的一轮回复。', { stream: true, turn: 'gen-2' }), true);
check('恢复后静音解除', q7.muted, false);

// 8b. 刷新一轮回复时，上一轮被静音的文字不应该被当成「念过」而漏掉新内容
const q8 = new SpeechQueue(engine);
q8.enqueue('上一轮的开头。', { stream: true, turn: 'gen-a' });
q8.halt();
q8.enqueue('上一轮被停止后的剩余。', { stream: true, turn: 'gen-a' });
check('新一轮正常念', q8.enqueue('这是全新一轮的回复内容。', { stream: true, turn: 'gen-b' }), true);
check('新一轮内容不丢字', q8.tail.includes('这是全新一轮的回复内容'), true);

// 8c. 没有轮次标识时：安静足够久之后才恢复
const q9 = new SpeechQueue(engine);
q9.enqueue('有标识的推进。', { stream: true, turn: 't1' });
q9.halt();
check('没有标识且刚停止时保持静音', q9.enqueue('紧跟着来的一段内容。', { stream: true }), false);
q9.lastStreamAt = Date.now() - q9.resumeQuietMs - 100;
check('安静足够久后恢复朗读', q9.enqueue('隔了很久才来的内容。', { stream: true }), true);

// 8d. 手动朗读会解除静音
const q10 = new SpeechQueue(engine);
q10.enqueue('被停止的内容。', { stream: true, turn: 't2' });
q10.halt();
check('手动朗读能解除静音', q10.enqueue('手动重念。', { force: true }), true);

// 9. 语速解析与显示
check('+20% 原样', parseRatePercent('+20%'), 20);
check('-10% 原样', parseRatePercent('-10%'), -10);
check('1.2 当成倍速', parseRatePercent('1.2'), 20);
check('0.9 当成倍速', parseRatePercent('0.9'), -10);
check('120% 当成倍速', parseRatePercent('120%'), 20);
check('100% 等于原速', parseRatePercent('100%'), 0);
check('数字 10 当成 +10%', parseRatePercent(10), 10);
check('1.5 数字当成倍速', parseRatePercent(1.5), 50);
check('空值等于原速', parseRatePercent(''), 0);
check('格式化带正号', formatRate(20), '+20%');
check('格式化负号', formatRate(-10), '-10%');
check('倍率标签', rateLabel(20), '1.2×');
check('原速标签', rateLabel(0), '1×');

console.log('追加结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
