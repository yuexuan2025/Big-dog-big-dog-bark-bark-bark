'use strict';

// 键盘与快捷键冒烟：验证音量/静音快捷键、钢琴模式下的按键与八度切换互不冲突。
// 用法：node tools/smoke_keys.cjs

const path = require('path');
const { serveStatic, launch, createAsserter, sleep } = require('./smoke_util.cjs');

const PORT = Number(process.env.SMOKE_KEYS_CDP_PORT || 9330);

const press = (key, extra = '') =>
  `window.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',${extra}bubbles:true}))`;
const release = (key, extra = '') =>
  `window.dispatchEvent(new KeyboardEvent('keyup',{key:'${key}',${extra}bubbles:true}))`;

(async () => {
  const assert = createAsserter('键盘与快捷键冒烟');
  const server = await serveStatic(path.resolve(__dirname, '..'));
  let session = null;

  try {
    session = await launch({ url: `${server.origin}/index.html`, port: PORT });
    const { ev } = session;
    await sleep(600);

    // 启动音频
    await ev(`document.getElementById('stage').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,clientX:120,clientY:120,isPrimary:true}))`);
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      if (await ev(`typeof started !== 'undefined' && started`)) break;
    }
    await ev(`window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,clientX:120,clientY:120,isPrimary:true}))`);
    assert.check('音频已启动', (await ev(`started`)) === true);

    const csp = await ev(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || ''`);
    assert.check('CSP 已声明', csp.includes("default-src 'none'"), csp.slice(0, 40));

    // 非钢琴模式：↑↓ 调音量，M/N 切换静音
    const volumeBefore = await ev(`volumePercent`);
    await ev(press('ArrowUp'));
    const volumeUp = await ev(`volumePercent`);
    await ev(press('ArrowDown'));
    const volumeDown = await ev(`volumePercent`);
    assert.check('非钢琴模式 ↑ 提升 5%', volumeUp === volumeBefore + 5, `${volumeBefore} → ${volumeUp}`);
    assert.check('非钢琴模式 ↓ 降低 5%', volumeDown === volumeBefore, `${volumeUp} → ${volumeDown}`);

    const muteKeys = await ev(`(function(){
      const before = { bgm: bgmMuted, sfx: sfxMuted };
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'m',bubbles:true}));
      const afterM = { bgm: bgmMuted, sfx: sfxMuted };
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'n',bubbles:true}));
      const afterN = { bgm: bgmMuted, sfx: sfxMuted };
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'m',bubbles:true}));
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'n',bubbles:true}));
      return { before, afterM, afterN, restored: { bgm: bgmMuted, sfx: sfxMuted } };
    })()`);
    assert.check('M 切换音乐静音', muteKeys.afterM.bgm === !muteKeys.before.bgm, JSON.stringify(muteKeys.afterM));
    assert.check('N 切换音效静音', muteKeys.afterN.sfx === !muteKeys.before.sfx, JSON.stringify(muteKeys.afterN));
    assert.check('M/N 可恢复', muteKeys.restored.bgm === muteKeys.before.bgm && muteKeys.restored.sfx === muteKeys.before.sfx,
      JSON.stringify(muteKeys.restored));

    // 打开钢琴模式与八度切换
    const piano = await ev(`(function(){
      document.getElementById('settings-button').click();
      const pianoRow = document.getElementById('piano-mode-setting');
      if (pianoRow.getAttribute('aria-checked') !== 'true') pianoRow.click();
      const octaveRow = document.getElementById('octave-switching-setting');
      if (!octaveRow.hidden && octaveRow.getAttribute('aria-checked') !== 'true') octaveRow.click();
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      return {
        pianoMode: performanceSettings.pianoMode,
        octaveSwitching: performanceSettings.octaveSwitching,
        octaveStart: performanceSettings.pianoOctaveStart,
        octaveControlsVisible: document.getElementById('octave-controls').classList.contains('is-visible'),
        settingsClosed: !document.getElementById('settings-overlay').classList.contains('is-open'),
      };
    })()`);
    assert.check('钢琴模式已开启', piano.pianoMode === true, JSON.stringify(piano));
    assert.check('八度切换已开启', piano.octaveSwitching === true, String(piano.octaveSwitching));
    assert.check('八度控件随设置显示', piano.octaveControlsVisible === true, String(piano.octaveControlsVisible));
    assert.check('设置面板已关闭', piano.settingsClosed === true, String(piano.settingsClosed));

    // 钢琴模式：↑↓ 不再改音量
    const pianoVolume = await ev(`(function(){
      const before = volumePercent;
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
      return { before, after: volumePercent };
    })()`);
    assert.check('钢琴模式 ↑↓ 不改变音量', pianoVolume.before === pianoVolume.after,
      `${pianoVolume.before} → ${pianoVolume.after}`);

    // ←→ 切八度，并在 C3 / C6 处夹取
    const octave = await ev(`(function(){
      const steps = [];
      const before = performanceSettings.pianoOctaveStart;
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',code:'ArrowLeft',bubbles:true}));
      steps.push(performanceSettings.pianoOctaveStart);
      for (let i = 0; i < 5; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',code:'ArrowLeft',bubbles:true}));
      }
      const lowerStop = performanceSettings.pianoOctaveStart;
      for (let i = 0; i < 6; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',code:'ArrowRight',bubbles:true}));
      }
      const upperStop = performanceSettings.pianoOctaveStart;
      return { before, first: steps[0], lowerStop, upperStop };
    })()`);
    assert.check('← 降低一个八度', octave.first === octave.before - 1, `${octave.before} → ${octave.first}`);
    assert.check('八度下限夹在 C3', octave.lowerStop === 3, String(octave.lowerStop));
    assert.check('八度上限夹在 C6', octave.upperStop === 6, String(octave.upperStop));

    // 钢琴键触发与释放
    const pianoKeys = await ev(`(function(){
      const keyA = new KeyboardEvent('keydown',{key:'a',code:'KeyA',bubbles:true,cancelable:true});
      window.dispatchEvent(keyA);
      const held = { pointers: pointers.size, defaultPrevented: keyA.defaultPrevented };
      window.dispatchEvent(new KeyboardEvent('keyup',{key:'a',code:'KeyA',bubbles:true}));
      return { held, released: pointers.size };
    })()`);
    assert.check('钢琴按键被拦截默认行为', pianoKeys.held.defaultPrevented === true, String(pianoKeys.held.defaultPrevented));
    assert.check('钢琴按键建立输入状态', pianoKeys.held.pointers === 1, String(pianoKeys.held.pointers));
    assert.check('钢琴按键释放后清空状态', pianoKeys.released === 0, String(pianoKeys.released));

    assert.check('运行期间无未捕获异常', session.exceptions.length === 0, session.exceptions.join(' | '));
    assert.check('运行期间无 console.error', session.consoleErrors.length === 0, session.consoleErrors.join(' | '));

    process.exitCode = assert.report() ? 0 : 1;
  } catch (error) {
    console.error('[键盘与快捷键冒烟] 执行失败：', error);
    process.exitCode = 1;
  } finally {
    if (session) await session.close();
    await server.close();
  }
})();
