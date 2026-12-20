#!/usr/bin/env node

// 回归验证：覆盖本轮健壮性改动（后台恢复、启动超时、输入异常隔离、资源与工程约定）。
// 与 verify_interaction_queue.mjs 一样，直接从 main.js 里提取真实函数执行，
// 避免测试与实现各写一份逻辑。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(toolsDir);
const mainSource = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

function extractFunction(name) {
  const start = mainSource.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Cannot find function ${name} in main.js`);
  const bodyStart = mainSource.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < mainSource.length; index++) {
    if (mainSource[index] === '{') depth++;
    if (mainSource[index] === '}') {
      depth--;
      if (depth === 0) return mainSource.slice(start, index + 1);
    }
  }
  throw new Error(`Unclosed function ${name} in main.js`);
}

function extractDeclaration(pattern, label) {
  const match = mainSource.match(pattern);
  if (!match) throw new Error(`Cannot find ${label} in main.js`);
  return match[0];
}

const schedulerConstants = [
  extractDeclaration(/const SCHEDULER_MAX_LAG = [^;]+;/, 'SCHEDULER_MAX_LAG'),
  extractDeclaration(/const SCHEDULER_RESUME_LEAD = [^;]+;/, 'SCHEDULER_RESUME_LEAD'),
].join('\n');

/* ---------------- 1. 调度器落后时必须重新对齐，不能补发风暴 ---------------- */
const schedulerSandbox = {};
vm.runInNewContext(
  `
  let nextNoteTime = 0;
  let stepCount = 0;
  let reflowCount = 0;
  const scheduledTimes = [];
  const INPUT_LOOKAHEAD = 0.12;
  const INPUT_QUEUE_LOOKAHEAD = 0.03;
  const S16 = 0.1171875;
  const ctx = { currentTime: 0 };
  ${schedulerConstants}
  function scheduleStep(step, time) { scheduledTimes.push(time); }
  function reflowQueuedInputTimes() { reflowCount++; }
  function scheduleQueuedInputs() {}
  ${extractFunction('scheduler')}
  globalThis.schedulerApi = {
    run(now, nextNote, step = 0) {
      ctx.currentTime = now;
      nextNoteTime = nextNote;
      stepCount = step;
      scheduledTimes.length = 0;
      reflowCount = 0;
      scheduler();
      return {
        times: [...scheduledTimes],
        reflowCount,
        nextNoteTime,
        stepCount,
      };
    },
  };
  `,
  schedulerSandbox,
);
const schedulerApi = schedulerSandbox.schedulerApi;

const normal = schedulerApi.run(5, 5);
assert.ok(
  normal.times.length <= 2 && normal.times.every((time) => time >= 5 - 1e-9),
  `正常推进不应补发：${normal.times.length} 步`,
);
assert.equal(normal.reflowCount, 0, '正常推进不需要重排队列');

const lagged = schedulerApi.run(20, 5);
assert.equal(lagged.reflowCount, 1, '落后时必须重排待调度输入');
assert.ok(
  lagged.times.length <= 2,
  `落后 15 秒只允许补 1–2 步，实际 ${lagged.times.length} 步`,
);
assert.ok(
  lagged.times.every((time) => time >= 20 - 1e-9),
  '重同步后不允许把音符排到过去',
);
assert.ok(
  lagged.nextNoteTime >= 20,
  `重同步后 nextNoteTime 必须追到当前时刻之后，实际 ${lagged.nextNoteTime}`,
);

/* ---------------- 2. 回到前台要恢复调度器与音频上下文 ---------------- */
const resumeSandbox = {};
vm.runInNewContext(
  `
  let started = true;
  let schedulerTimer = 0;
  let nextNoteTime = 1;
  let resumeCalls = 0;
  let reflowCount = 0;
  let intervalCalls = 0;
  const ctx = {
    currentTime: 30,
    state: 'suspended',
    resume() { resumeCalls++; return Promise.resolve(); },
  };
  ${schedulerConstants}
  function setInterval(fn, ms) { intervalCalls++; return 4242; }
  function scheduler() {}
  function reflowQueuedInputTimes() { reflowCount++; }
  ${extractFunction('resumeAfterBackground')}
  globalThis.resumeApi = {
    run(options = {}) {
      started = options.started ?? true;
      ctx.state = options.state ?? 'suspended';
      nextNoteTime = options.nextNoteTime ?? 1;
      schedulerTimer = options.schedulerTimer ?? 0;
      resumeCalls = 0;
      reflowCount = 0;
      intervalCalls = 0;
      resumeAfterBackground();
      return { resumeCalls, reflowCount, intervalCalls, nextNoteTime, schedulerTimer };
    },
  };
  `,
  resumeSandbox,
);
const resumeApi = resumeSandbox.resumeApi;

const resumed = resumeApi.run({});
assert.equal(resumed.resumeCalls, 1, '挂起状态恢复时必须调用 ctx.resume()');
assert.equal(resumed.intervalCalls, 1, '调度器被 pagehide 停掉后必须重建 interval');
assert.equal(resumed.schedulerTimer, 4242, '重建的 interval 句柄必须写回 schedulerTimer');
assert.ok(resumed.nextNoteTime >= 30, '恢复时 nextNoteTime 必须追到当前时刻之后');
assert.equal(resumed.reflowCount, 1, '恢复后必须重排待调度输入');

const stillRunning = resumeApi.run({ state: 'running', schedulerTimer: 99 });
assert.equal(stillRunning.resumeCalls, 0, '运行态不应重复 resume');
assert.equal(stillRunning.intervalCalls, 0, '已有 interval 时不应重复创建');

const notStarted = resumeApi.run({ started: false });
assert.equal(notStarted.intervalCalls, 0, '未开始演奏时不应恢复调度器');

/* ---------------- 3. start() 的超时保护 ---------------- */
const timeoutSandbox = { setTimeout, clearTimeout };
vm.runInNewContext(
  `
  ${extractFunction('withTimeout')}
  globalThis.withTimeout = withTimeout;
  `,
  timeoutSandbox,
);
const withTimeout = timeoutSandbox.withTimeout;

await assert.rejects(
  () => withTimeout(new Promise(() => {}), 30, '模拟挂起'),
  /模拟挂起/,
  '永不 resolve 的 Promise 必须被超时打断',
);
assert.equal(await withTimeout(Promise.resolve('ok'), 30, '不应触发'), 'ok');
process.on('unhandledRejection', () => {});

/* ---------------- 4. 错误提示节流 ---------------- */
const noticeSandbox = {};
vm.runInNewContext(
  `
  let noticeCount = 0;
  function showNotice() { noticeCount++; }
  ${extractDeclaration(/const ERROR_NOTICE_INTERVAL_MS = [^;]+;/, 'ERROR_NOTICE_INTERVAL_MS')}
  let lastErrorNoticeAt = 0;
  ${extractFunction('reportRuntimeError')}
  globalThis.noticeApi = {
    fire(times) {
      for (let i = 0; i < times; i++) reportRuntimeError('boom');
      return noticeCount;
    },
    rewind() { lastErrorNoticeAt -= 6000; },
  };
  `,
  noticeSandbox,
);
assert.equal(noticeSandbox.noticeApi.fire(5), 1, '同一时间窗内只允许提示一次');
noticeSandbox.noticeApi.rewind();
assert.equal(noticeSandbox.noticeApi.fire(1), 2, '超出时间窗后应允许再次提示');

/* ---------------- 5. 单条输入异常不得打穿调度器 ---------------- */
const inputSandbox = {};
vm.runInNewContext(
  `
  const playedZones = [];
  let errorNotices = 0;
  const pointers = new Map();
  let failNext = true;
  function barkPlaybackRate(sample) {
    if (failNext) throw new Error('no mapping');
    return 1;
  }
  function resolveSfxSample(sample) { return sample; }
  function playPressVoice() { return null; }
  function releaseVoice() {}
  function retuneSustainVoice() { return false; }
  function scheduleActivationVisual(zone) { playedZones.push(zone); }
  function reportRuntimeError() { errorNotices++; }
  console.error = () => {};
  ${extractFunction('playQueuedInput')}
  globalThis.inputApi = {
    play(zone) { playQueuedInput({ zone, sample: 'da', pitchTier: 0, pointerId: 1, when: 0 }); },
    setFail(value) { failNext = value; },
    state() { return { playedZones: [...playedZones], errorNotices }; },
  };
  `,
  inputSandbox,
);
const inputApi = inputSandbox.inputApi;
const plainInput = () => JSON.parse(JSON.stringify(inputApi.state()));
inputApi.play(0);
assert.deepEqual(
  plainInput(),
  { playedZones: [], errorNotices: 1 },
  '异常输入应被隔离并上报一次',
);
inputApi.setFail(false);
inputApi.play(3);
assert.deepEqual(
  plainInput(),
  { playedZones: [3], errorNotices: 1 },
  '异常之后的正常输入必须继续播放',
);

/* ---------------- 6. 延音纹理不得留在启动关键路径 ---------------- */
assert.doesNotMatch(
  extractFunction('loadSamples'),
  /buildSustainTexture/,
  'loadSamples 不应同步构建 WSOLA 纹理',
);
assert.match(
  extractFunction('start'),
  /scheduleSustainTextureBuild/,
  'start() 应在启动完成后安排纹理构建',
);
assert.match(
  extractFunction('playPressVoice'),
  /if \(!sustain\)/,
  '纹理未就绪时 playPressVoice 必须退化为一次性短音',
);

/* ---------------- 7. 页面引用的图片资源必须存在 ---------------- */
const referencedImages = new Set();
for (const source of [htmlSource, mainSource]) {
  for (const match of source.matchAll(/Image\/[A-Za-z0-9_\-]+\.(?:webp|png)/g)) {
    referencedImages.add(match[0]);
  }
}
assert.ok(referencedImages.size >= 8, `图片引用数量异常：${referencedImages.size}`);
for (const relativePath of referencedImages) {
  assert.ok(
    fs.existsSync(path.join(rootDir, ...relativePath.split('/'))),
    `引用的图片不存在：${relativePath}`,
  );
  assert.ok(
    relativePath.endsWith('.webp'),
    `网页不应再引用未压缩的 PNG：${relativePath}`,
  );
}

/* ---------------- 8. 工程约定：忽略规则与测试入口 ---------------- */
const gitignore = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8');
for (const pattern of ['node_modules/', 'dist/', 'tools/tmp/']) {
  assert.ok(gitignore.includes(pattern), `.gitignore 缺少 ${pattern}`);
}
const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
assert.ok(packageJson.scripts?.test, 'package.json 缺少 test 脚本');
assert.ok(
  packageJson.scripts?.['assets:images']?.includes('optimize_images'),
  'package.json 缺少图片生成脚本入口',
);
assert.ok(
  packageJson.scripts?.['assets:check']?.includes('sync_android_assets'),
  'package.json 缺少 Android 资源校验入口',
);

/* ---------------- 9. Android 资源必须与根目录一致 ---------------- */
execFileSync(process.execPath, [path.join(toolsDir, 'sync_android_assets.mjs')], {
  stdio: 'pipe',
});

console.log('Resilience verification passed:');
console.log('- scheduler resyncs after long stalls instead of replaying every missed step');
console.log('- pagehide / visibilitychange restore the beat scheduler and audio context');
console.log('- start() aborts a hung AudioContext.resume() instead of locking the overlay');
console.log('- runtime error notices are throttled');
console.log('- a single bad input no longer breaks the scheduler');
console.log('- WSOLA sustain textures are built after startup with a one-shot fallback');
console.log('- every referenced image exists and is a compressed WebP');
console.log('- .gitignore, npm test entry, and Android asset parity are enforced');
