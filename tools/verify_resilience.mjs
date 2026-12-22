#!/usr/bin/env node

// 回归验证：覆盖本轮健壮性改动（后台恢复、启动超时、输入异常隔离、资源与工程约定）。
// 与 verify_interaction_queue.mjs 一样，直接从 main.js 里提取真实函数执行，
// 避免测试与实现各写一份逻辑。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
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
  let startTime = 0;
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
      startTime = -1;
      scheduledTimes.length = 0;
      reflowCount = 0;
      scheduler();
      return {
        times: [...scheduledTimes],
        reflowCount,
        nextNoteTime,
        stepCount,
        startTime,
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
// 视觉节拍与点击量化都以 startTime 为基准，重同步时基准必须一起平移
assert.equal(
  lagged.startTime,
  lagged.nextNoteTime - lagged.stepCount * 0.1171875,
  '重同步必须把 startTime 平移到新的节拍网格上',
);
assert.equal(
  normal.startTime,
  -1,
  '正常推进不应改动 startTime，避免音频与视觉相位偏移',
);

/* ---------------- 2. 回到前台要恢复调度器与音频上下文 ---------------- */
const resumeSandbox = {};
vm.runInNewContext(
  `
  let started = true;
  let schedulerTimer = 0;
  let nextNoteTime = 1;
  let stepCount = 0;
  let startTime = 0;
  let resumeCalls = 0;
  let reflowCount = 0;
  let intervalCalls = 0;
  const ctx = {
    currentTime: 30,
    state: 'suspended',
    resume() { resumeCalls++; return Promise.resolve(); },
  };
  const S16 = 0.1171875;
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
      stepCount = options.stepCount ?? 0;
      startTime = -1;
      schedulerTimer = options.schedulerTimer ?? 0;
      resumeCalls = 0;
      reflowCount = 0;
      intervalCalls = 0;
      resumeAfterBackground();
      return {
        resumeCalls,
        reflowCount,
        intervalCalls,
        nextNoteTime,
        schedulerTimer,
        stepCount,
        startTime,
      };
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
assert.equal(
  resumed.startTime,
  resumed.nextNoteTime - resumed.stepCount * 0.1171875,
  '回到前台重同步时 startTime 必须一并平移，音频与视觉不能错拍',
);
const midStepResume = resumeApi.run({ nextNoteTime: 1, stepCount: 37 });
assert.equal(
  midStepResume.startTime,
  midStepResume.nextNoteTime - 37 * 0.1171875,
  '重同步必须按当前步进量补偿 startTime',
);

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
  extractFunction('start'),
  /setTopControlsLocked\(false\)/,
  'start() 成功后必须解开顶部控件的启动锁',
);
assert.match(
  mainSource,
  /setTopControlsLocked\(true\)/,
  '页面初始化时必须锁死顶部控件，只允许遮罩启动音频',
);
assert.match(
  extractFunction('renderOctaveControls'),
  /has-octave-bar/,
  '八度条显示时必须给舞台打标记，让顶部控件避让',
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
assert.equal(packageJson.license, 'MIT', 'package.json 的 license 必须与 LICENSE 一致');
assert.ok(fs.existsSync(path.join(rootDir, 'LICENSE')), '缺少 LICENSE');
const readmeSource = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
assert.match(readmeSource, /【许可】/, 'README 必须保留许可说明段');
assert.match(readmeSource, /MIT 许可证授权，详见 LICENSE/, 'README 的许可说明必须指向 LICENSE');

// 打包脚本不能把版本号写死，否则升版本后找不到产物
const buildScript = fs.readFileSync(path.join(rootDir, 'build-exe.ps1'), 'utf8');
assert.doesNotMatch(
  buildScript,
  /YuexuanDaGouTap-\d+\.\d+\.\d+-portable\.exe/,
  'build-exe.ps1 不应硬编码版本化的 exe 文件名',
);
assert.match(
  buildScript,
  /\$version = \$packageJson\.version/,
  'build-exe.ps1 的产物名必须从 package.json 的 version 拼接',
);

/* ---------------- 9. 内嵌音频包必须与 audio/*.wav 保持一致 ---------------- */
// 采样清单只认 tools/build_audio_data.mjs，避免测试与构建各维护一份。
const builderSource = fs.readFileSync(path.join(toolsDir, 'build_audio_data.mjs'), 'utf8');
const sampleMapMatch = builderSource.match(
  /const sampleFiles = Object\.freeze\(\{([\s\S]*?)\}\);/,
);
assert.ok(sampleMapMatch, 'tools/build_audio_data.mjs 里找不到 sampleFiles 映射');
const sampleFiles = [...sampleMapMatch[1].matchAll(/([A-Za-z0-9_]+):\s*'([^']+)'/g)]
  .map((match) => [match[1], match[2]]);
assert.ok(sampleFiles.length >= 9, `内嵌音频段数异常：${sampleFiles.length}`);

const rebuiltAudioData = [
  '/* 自动生成的音频数据（base64），来源：audio 文件夹中的运行时 WAV */',
  'const AUDIO_B64 = {',
  ...sampleFiles.map(([name, file]) => {
    const audioPath = path.join(rootDir, 'audio', ...file.split('/'));
    assert.ok(fs.existsSync(audioPath), `audio 目录缺少 ${file}`);
    const wav = fs.readFileSync(audioPath);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF', `${file} 不是 RIFF 容器`);
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE', `${file} 不是 WAVE 音频`);
    assert.ok(wav.length > 44, `${file} 体积异常：${wav.length}`);
    return `  ${name}: '${wav.toString('base64')}',`;
  }),
  '};',
  '',
].join('\n');
assert.equal(
  fs.readFileSync(path.join(rootDir, 'audio-data.js'), 'utf8'),
  rebuiltAudioData,
  'audio-data.js 与 audio/*.wav 不一致：改完采样必须运行 tools/build_audio_data.mjs 重建',
);

/* ---------------- 10. 打包与 Electron 外壳的硬约束 ---------------- */
// Electron 主进程：导航拦截、外部链接与加载失败都必须有处理分支。
const electronMainSource = fs.readFileSync(
  path.join(rootDir, 'electron', 'main.cjs'),
  'utf8',
);
assert.match(electronMainSource, /on\('will-navigate'/, '主进程必须拦截页面导航');
assert.match(
  electronMainSource,
  /shell\.openExternal\(target\)\.catch\(/,
  'shell.openExternal 被拒绝时不能产生未处理拒绝',
);
assert.match(
  electronMainSource,
  /loadURL\(resolvePageUrl\(\)\)\.catch\(/,
  'loadURL 的拒绝必须有兜底',
);
assert.match(electronMainSource, /showErrorBox/, '加载失败必须给出可见提示');
assert.match(electronMainSource, /startupFailureReported/, '启动失败只允许处理一次');
assert.match(electronMainSource, /mainWindow\.show\(\)/, '启动失败必须把隐藏的窗口显示出来');
assert.match(
  electronMainSource,
  /app\.releaseSingleInstanceLock\(\)/,
  '启动失败必须释放单实例锁',
);
assert.match(electronMainSource, /app\.quit\(\)/, '启动失败必须退出进程，不能挂在后台');
assert.ok(
  Array.isArray(packageJson.build?.files) && packageJson.build.files.includes('LICENSE'),
  'build.files 必须包含 LICENSE，安装包内要带 MIT 许可',
);
assert.ok(
  Array.isArray(packageJson.build?.asarUnpack) &&
    packageJson.build.asarUnpack.includes('LICENSE'),
  'LICENSE 必须 asarUnpack，界面的“查看许可证”才能交给系统程序打开',
);
assert.match(
  electronMainSource,
  /error\.code === 'ERR_ABORTED'/,
  '关窗/重载导致的 ERR_ABORTED 不应被当成启动失败',
);
assert.match(electronMainSource, /resolveLocalTarget/, '本地许可文件要能交给系统程序打开');
assert.match(electronMainSource, /function openExternally/, '打开外部目标必须有统一的失败处理');
assert.match(
  htmlSource,
  /<a class="about-link" href="LICENSE" target="_blank" rel="noopener">/,
  '关于卡必须提供可点击的许可证入口，且不破坏 CSP',
);
assert.match(
  extractFunction('handleGlobalKeyDown'),
  /if \(!started\) \{\s*\r?\n\s*if \(pianoKeyboardBinding\(event\.code\)\) handlePianoKeyDown\(event\);/,
  '音频未启动前键盘只允许放行演奏键，音量与静音快捷键必须被挡住',
);

// afterPack：找不到 rcedit 时必须让打包失败，而不是产出没有图标的 exe。
const requireCjs = createRequire(import.meta.url);
const afterPack = requireCjs(path.join(rootDir, 'electron', 'afterPack.cjs')).default;
const afterPackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dagoutap-afterpack-'));
const afterPackOut = path.join(afterPackRoot, 'out');
const afterPackProject = path.join(afterPackRoot, 'project');
fs.mkdirSync(afterPackOut, { recursive: true });
fs.mkdirSync(path.join(afterPackProject, 'build'), { recursive: true });
fs.writeFileSync(path.join(afterPackOut, '大狗Tap.exe'), '');
fs.writeFileSync(path.join(afterPackProject, 'build', 'icon.ico'), '');
const savedLocalAppData = process.env.LOCALAPPDATA;
const savedRceditPath = process.env.RCEDIT_PATH;
const savedPlatform = process.platform;
delete process.env.LOCALAPPDATA;
delete process.env.RCEDIT_PATH;
// 只有 Windows 构建机才可能跑到 rcedit；这里把平台伪装成 win32 来验证兜底分支。
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
let afterPackError = null;
try {
  await afterPack({
    electronPlatformName: 'win32',
    appOutDir: afterPackOut,
    packager: {
      projectDir: afterPackProject,
      appInfo: {
        productFilename: '大狗Tap',
        productName: '大狗Tap',
        description: '大狗Tap',
        version: '2.0.0',
      },
    },
  });
} catch (error) {
  afterPackError = error;
}
if (savedLocalAppData !== undefined) process.env.LOCALAPPDATA = savedLocalAppData;
if (savedRceditPath !== undefined) process.env.RCEDIT_PATH = savedRceditPath;
Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
fs.rmSync(afterPackRoot, { recursive: true, force: true });
assert.ok(afterPackError, '找不到 rcedit 时 afterPack 必须报错，不能静默跳过');
assert.match(String(afterPackError.message), /rcedit/, '错误信息必须指明缺少 rcedit');

console.log('Resilience verification passed:');
console.log('- scheduler resyncs after long stalls and keeps the beat grid phase-consistent');
console.log('- pagehide / visibilitychange restore the beat scheduler and audio context');
console.log('- start() aborts a hung AudioContext.resume() instead of locking the overlay');
console.log('- runtime error notices are throttled');
console.log('- a single bad input no longer breaks the scheduler');
console.log('- WSOLA sustain textures are built after startup with a one-shot fallback');
console.log('- every referenced image exists and is a compressed WebP');
console.log('- .gitignore and the npm test entry are enforced');
console.log('- audio-data.js stays byte-identical to a fresh rebuild from audio/*.wav');
console.log('- the Electron shell blocks off-page navigation and fails loudly');
