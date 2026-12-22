'use strict';

// 网页端 UI 冒烟：静态服务 + 无头 Chromium + CDP 断言。
// 不依赖 Windows 打包产物，Linux/macOS/Windows 均可运行。
// 用法：node tools/smoke.cjs

const path = require('path');
const { serveStatic, launch, createAsserter, sleep } = require('./smoke_util.cjs');

const PORT = Number(process.env.SMOKE_CDP_PORT || 9320);

(async () => {
  const assert = createAsserter('网页 UI 冒烟');
  const server = await serveStatic(path.resolve(__dirname, '..'));
  let session = null;

  try {
    session = await launch({ url: `${server.origin}/index.html`, port: PORT });
    const { ev } = session;
    await sleep(600);

    const initial = await ev(`({
      title: document.title,
      samples: typeof AUDIO_B64 === 'undefined' ? 0 : Object.keys(AUDIO_B64).length,
      zones: typeof zones === 'undefined' ? -1 : zones.length,
      cols: typeof cols === 'undefined' ? -1 : cols,
      rows: typeof rows === 'undefined' ? -1 : rows,
      started: typeof started === 'undefined' ? null : started,
      images: [...document.images].map(img => img.getAttribute('src')).filter(Boolean),
    })`);
    assert.check('页面标题正确', initial.title === '大狗Tap · yuexuan', String(initial.title));
    assert.check('内嵌音频包为 9 段', initial.samples === 9, `实际 ${initial.samples}`);
    assert.check('初始为横屏 4×3 = 12 分区', initial.zones === 12 && initial.cols === 4 && initial.rows === 3,
      `${initial.cols}×${initial.rows} / ${initial.zones}`);
    assert.check('首屏未开始演奏', initial.started === false, String(initial.started));
    assert.check('页面不引用 PNG 立绘', initial.images.every((src) => !src.endsWith('.png')),
      initial.images.filter((src) => src.endsWith('.png')).join(','));
    assert.check('页面引用 WebP 立绘', initial.images.some((src) => src.endsWith('.webp')),
      initial.images.join(','));

    // 未开始演奏前顶部控件必须锁死，第一下点击只能启动音频
    const lockedControls = await ev(`(function(){
      const music = document.getElementById('music-toggle');
      const rect = music.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        inert: document.getElementById('top-controls').inert === true,
        locked: document.getElementById('top-controls').classList.contains('is-locked'),
        hitId: hit ? (hit.id || hit.className || '') : '',
      };
    })()`);
    assert.check('未开始时顶部控件 inert', lockedControls.inert === true, JSON.stringify(lockedControls));
    assert.check('未开始时顶部控件带启动锁样式', lockedControls.locked === true, JSON.stringify(lockedControls));
    assert.check('未开始时音乐按钮不可命中', lockedControls.hitId !== 'music-toggle', lockedControls.hitId);

    // 键盘同样要挡住：音量/静音快捷键不得在启动前生效或写存储
    const lockedKeys = await ev(`(function(){
      const before = { volume: volumePercent, bgm: bgmMuted, sfx: sfxMuted };
      const storedBefore = localStorage.getItem('yuexuan_volume_v1');
      const keys = [
        { key: 'ArrowUp', code: 'ArrowUp' },
        { key: 'ArrowDown', code: 'ArrowDown' },
        { key: 'm', code: 'KeyM' },
        { key: 'n', code: 'KeyN' },
      ];
      for (const k of keys) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: k.key, code: k.code, bubbles: true }));
      }
      return {
        before,
        after: { volume: volumePercent, bgm: bgmMuted, sfx: sfxMuted },
        storedBefore,
        storedAfter: localStorage.getItem('yuexuan_volume_v1'),
        started,
      };
    })()`);
    assert.check('未开始时键盘不改音量', lockedKeys.before.volume === lockedKeys.after.volume,
      JSON.stringify(lockedKeys));
    assert.check('未开始时键盘不改静音',
      lockedKeys.before.bgm === lockedKeys.after.bgm && lockedKeys.before.sfx === lockedKeys.after.sfx,
      JSON.stringify(lockedKeys.after));
    assert.check('未开始时键盘不写本地存储',
      lockedKeys.storedBefore === null && lockedKeys.storedAfter === null, String(lockedKeys.storedAfter));

    const licenseLink = await ev(`(function(){
      const link = document.querySelector('.about-card .about-link');
      if (!link) return null;
      return {
        href: link.getAttribute('href'),
        target: link.getAttribute('target'),
        rel: link.getAttribute('rel'),
        text: link.textContent.trim(),
      };
    })()`);
    assert.check('关于卡提供许可证入口',
      licenseLink && licenseLink.href === 'LICENSE' && licenseLink.target === '_blank' &&
        /noopener/.test(licenseLink.rel || ''),
      JSON.stringify(licenseLink));

    // 启动：首次点击解锁音频
    await ev(`document.getElementById('stage').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,clientX:120,clientY:120,isPrimary:true}))`);
    let started = null;
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      started = await ev(`({
        started: typeof started === 'undefined' ? null : started,
        buffers: typeof buffers === 'undefined' ? 0 : Object.keys(buffers).length,
        state: typeof ctx === 'undefined' || !ctx ? null : ctx.state,
        overlay: document.getElementById('overlay').className,
        sub: document.querySelector('#overlay .sub').textContent,
        sustainReady: typeof sustainLoops === 'undefined' ? 0
          : Object.values(sustainLoops).filter(Boolean).length,
      })`);
      if (started?.started) break;
    }
    assert.check('点击后进入演奏状态', started?.started === true, JSON.stringify(started));
    assert.check('9 段采样全部解码', started?.buffers === 9, `实际 ${started?.buffers}`);
    assert.check('AudioContext 处于运行态', started?.state === 'running', String(started?.state));
    assert.check('开始遮罩已隐藏', /(^|\s)hide(\s|$)/.test(started?.overlay || ''), started?.overlay);

    const unlockedControls = await ev(`(function(){
      const controls = document.getElementById('top-controls');
      return { inert: controls.inert === true, locked: controls.classList.contains('is-locked') };
    })()`);
    assert.check('启动后顶部控件解锁', unlockedControls.inert === false && unlockedControls.locked === false,
      JSON.stringify(unlockedControls));

    // 延音纹理延后构建：给空闲回调留出时间，最终应全部就绪
    for (let i = 0; i < 30; i++) {
      await sleep(100);
      const ready = await ev(`Object.values(sustainLoops).filter(Boolean).length`);
      if (ready >= 3) break;
    }
    const sustain = await ev(`({
      ready: Object.values(sustainLoops).filter(Boolean).length,
      required: Object.keys(SUSTAIN_REGIONS).filter(name => SUSTAIN_REGIONS[name].enabled).length,
    })`);
    assert.check('延音纹理最终构建完成', sustain.ready === sustain.required,
      `${sustain.ready}/${sustain.required}`);

    // 音量滑杆 + 持久化
    const volume = await ev(`(function(){
      const slider = document.getElementById('master-volume');
      slider.value = '55';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        percent: volumePercent,
        label: document.getElementById('master-volume-value').textContent,
        stored: localStorage.getItem('yuexuan_volume_v1'),
        gain: master ? master.gain.value : null,
      };
    })()`);
    assert.check('滑杆写入音量', volume.percent === 55, String(volume.percent));
    assert.check('音量百分比文案同步', volume.label === '55%', volume.label);
    assert.check('音量写入本地存储', volume.stored === '55', String(volume.stored));
    assert.check('总线增益随音量变化', Math.abs((volume.gain ?? -1) - 0.55) < 0.02, String(volume.gain));

    // 键盘音量快捷键
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}))`);
    const afterUp = await ev(`volumePercent`);
    assert.check('非钢琴模式 ↑ 提升 5%', afterUp === 60, String(afterUp));

    // 静音按钮（控件会在闲置 2 秒后自动淡入；这里先用 pointerenter 加速唤出）
    const pointerCleanup = await ev(`(function(){
      window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,clientX:120,clientY:120,isPrimary:true}));
      document.getElementById('music-toggle')
        .dispatchEvent(new PointerEvent('pointerenter',{bubbles:true,pointerType:'mouse'}));
      return { pointers: pointers.size };
    })()`);
    assert.check('pointerup 后指针状态被清空', pointerCleanup.pointers === 0, String(pointerCleanup.pointers));
    await sleep(500);
    const controlsVisible = await ev(`document.getElementById('top-controls').classList.contains('is-visible')`);
    assert.check('闲置后顶部控件重新出现', controlsVisible === true, String(controlsVisible));

    const muted = await ev(`(function(){
      const button = document.getElementById('music-toggle');
      button.click();
      const first = { pressed: button.getAttribute('aria-pressed'), muted: bgmMuted };
      button.click();
      return { first, restored: !bgmMuted };
    })()`);
    assert.check('音乐静音按钮切换 aria-pressed', muted.first.pressed === 'true' && muted.first.muted === true,
      JSON.stringify(muted.first));
    assert.check('再次点击恢复音乐', muted.restored === true, String(muted.restored));

    // 设置面板
    const settings = await ev(`(function(){
      document.getElementById('settings-button').click();
      const opened = document.getElementById('settings-overlay').classList.contains('is-open');
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      return { opened, closed: !document.getElementById('settings-overlay').classList.contains('is-open') };
    })()`);
    assert.check('设置面板可打开', settings.opened === true, JSON.stringify(settings));
    assert.check('Esc 可关闭设置面板', settings.closed === true, JSON.stringify(settings));

    // 网格与钢琴模式联动
    const layout = await ev(`(function(){
      document.getElementById('show-grid-setting').click();
      const gridVisible = document.getElementById('key-grid').classList.contains('is-visible');
      const cells = document.querySelectorAll('#key-grid .key-grid-cell').length;
      document.getElementById('piano-mode-setting').click();
      const piano = {
        cols, rows,
        zones: zones.length,
        cells: document.querySelectorAll('#key-grid .key-grid-cell').length,
        octaveRowVisible: !document.getElementById('octave-switching-setting').hidden,
        octaveControls: document.getElementById('octave-controls').classList.contains('is-visible'),
      };
      return { gridVisible, cells, piano };
    })()`);
    assert.check('显示网格开关生效', layout.gridVisible === true, String(layout.gridVisible));
    assert.check('网格单元数与分区数一致', layout.cells === 12, String(layout.cells));
    assert.check('钢琴模式切换为 8×3 = 24 分区', layout.piano.cols === 8 && layout.piano.rows === 3 && layout.piano.zones === 24,
      JSON.stringify(layout.piano));
    assert.check('钢琴模式下网格同步为 24 格', layout.piano.cells === 24, String(layout.piano.cells));
    assert.check('钢琴模式展开八度设置行', layout.piano.octaveRowVisible === true, String(layout.piano.octaveRowVisible));

    // 本地存储写入失败时必须明说，不能继续宣称“已自动保存”
    const storageFailure = await ev(`(function(){
      const status = document.getElementById('performance-settings-status');
      const before = status.textContent;
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(){ throw new Error('QuotaExceededError'); };
      let toggled = false;
      try {
        document.getElementById('show-grid-setting').click();
        toggled = status.classList.contains('is-error');
      } finally {
        Storage.prototype.setItem = original;
      }
      const notice = document.getElementById('app-notice');
      return {
        toggled,
        statusText: status.textContent,
        noticeText: notice.textContent,
        noticeVisible: notice.classList.contains('is-visible'),
        recovers: (function(){
          document.getElementById('show-grid-setting').click();
          return !status.classList.contains('is-error') && status.textContent === before;
        })(),
      };
    })()`);
    assert.check('存储失败时设置状态转为错误', storageFailure.toggled === true, JSON.stringify(storageFailure));
    assert.check('存储失败文案不再宣称已保存',
      storageFailure.statusText.includes('无法保存') || storageFailure.statusText.includes('不可用'),
      storageFailure.statusText);
    assert.check('存储失败给出提示条',
      storageFailure.noticeVisible === true && /存储/.test(storageFailure.noticeText),
      storageFailure.noticeText);
    assert.check('存储恢复后状态回正常', storageFailure.recovers === true, JSON.stringify(storageFailure));

    assert.check('运行期间无未捕获异常', session.exceptions.length === 0, session.exceptions.join(' | '));
    assert.check('运行期间无 console.error', session.consoleErrors.length === 0, session.consoleErrors.join(' | '));

    process.exitCode = assert.report() ? 0 : 1;
  } catch (error) {
    console.error('[网页 UI 冒烟] 执行失败：', error);
    process.exitCode = 1;
  } finally {
    if (session) await session.close();
    await server.close();
  }
})();
