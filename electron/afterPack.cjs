'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

/**
 * electron-builder 在无签名证书时会跳过 rcedit，
 * 这里在封包前给主 exe 补上图标与版本信息（portable 外壳图标由 NSIS -XIcon 负责）。
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  // rcedit 是 Windows 可执行文件，在 Linux/macOS 上跑不起来（需要 wine），
  // 交叉打包时明确告警：产物会保留 Electron 默认图标与版本信息。
  if (process.platform !== 'win32') {
    console.warn(
      '[afterPack] 构建机不是 Windows，跳过 rcedit：产物的图标与版本信息为 Electron 默认值，' +
        '正式发布请在 Windows 上重新打包。',
    );
    return;
  }

  const exeName = `${context.packager.appInfo.productFilename}.exe`;
  const exePath = path.join(context.appOutDir, exeName);
  if (!fs.existsSync(exePath)) return;

  // LOCALAPPDATA 缺失时不能拼相对路径：那会相对当前工作目录，可能误命中无关文件。
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.RCEDIT_PATH,
    localAppData && path.join(
      localAppData,
      'Temp',
      'electron-builder-cache',
      'winCodeSign',
      'rcedit-x64.exe'
    ),
    localAppData && path.join(
      localAppData,
      'electron-builder',
      'Cache',
      'winCodeSign',
      'rcedit-x64.exe'
    ),
  ].filter(Boolean);

  const rcedit = candidates.find((p) => fs.existsSync(p));
  if (!rcedit) {
    // 静默跳过会产出没有图标与版本信息的 exe，宁可让打包失败并说清楚原因。
    throw new Error(
      '[afterPack] 未找到 rcedit，无法写入应用图标与版本信息。' +
        '请先完整跑一次 electron-builder 让 winCodeSign 缓存落地，' +
        '或用环境变量 RCEDIT_PATH 指定 rcedit-x64.exe。',
    );
  }

  const icon = path.join(context.packager.projectDir, 'build', 'icon.ico');
  if (!fs.existsSync(icon)) {
    throw new Error(`[afterPack] 图标文件缺失：${icon}`);
  }
  const version = context.packager.appInfo.version;
  const args = [
    exePath,
    '--set-icon', icon,
    '--set-version-string', 'ProductName', context.packager.appInfo.productName,
    '--set-version-string', 'FileDescription', context.packager.appInfo.description || context.packager.appInfo.productName,
    '--set-version-string', 'CompanyName', 'yuexuan',
    '--set-version-string', 'LegalCopyright', 'Copyright yuexuan',
    '--set-file-version', `${version}.0`,
    '--set-product-version', `${version}.0`,
  ];

  try {
    execFileSync(rcedit, args, { stdio: 'inherit' });
  } catch (error) {
    throw new Error(
      `[afterPack] rcedit 执行失败（${rcedit}）：${error && error.message ? error.message : error}`,
    );
  }
  console.log('[afterPack] 已写入图标与版本信息:', exePath);
};
