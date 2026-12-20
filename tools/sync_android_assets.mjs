#!/usr/bin/env node

// 三端复用同一套前端资源：根目录的 index.html / main.js / audio-data.js / Image/*
// 会被 Electron 与 Android 共同加载。Android 侧是 assets 副本，必须显式同步，
// 否则改完网页只在浏览器验证、忘记拷贝时，安卓端会静默跑旧逻辑。
//
// 用法：
//   node tools/sync_android_assets.mjs            # 只校验（默认，不一致时退出码 1）
//   node tools/sync_android_assets.mjs --write    # 写入副本并清理多余文件

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(toolsDir);
const targetDir = path.join(rootDir, 'android', 'app', 'src', 'main', 'assets', 'www');
const write = process.argv.includes('--write');

const ROOT_FILES = Object.freeze(['index.html', 'main.js', 'audio-data.js']);
const IMAGE_DIR = 'Image';

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** 返回相对根目录的受管文件清单（与 .gitignore 无关，只看源码目录）。 */
function listManagedFiles() {
  const files = [...ROOT_FILES];
  const imageDir = path.join(rootDir, IMAGE_DIR);
  if (!fs.existsSync(imageDir)) {
    throw new Error(`缺少图片目录：${imageDir}`);
  }
  for (const name of fs.readdirSync(imageDir).sort()) {
    const stat = fs.statSync(path.join(imageDir, name));
    // 只同步运行时会请求的 WebP 产物；PNG 是生成这些产物的源图，不进安装包
    if (stat.isFile() && name.toLowerCase().endsWith('.webp')) {
      files.push(`${IMAGE_DIR}/${name}`);
    }
  }
  return files;
}

function main() {
  const managed = listManagedFiles();
  const added = [];
  const changed = [];
  const stale = [];

  for (const relativePath of managed) {
    const source = path.join(rootDir, ...relativePath.split('/'));
    const target = path.join(targetDir, ...relativePath.split('/'));
    if (!fs.existsSync(target)) {
      added.push(relativePath);
    } else if (sha256(source) !== sha256(target)) {
      changed.push(relativePath);
    }
    if (write) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  }

  // assets/www 下所有受管类型的文件都应来自根目录；其余视为上次同步的残留
  const managedSet = new Set(managed);
  const walk = (relativeDir) => {
    const absoluteDir = path.join(targetDir, ...relativeDir.split('/').filter(Boolean));
    if (!fs.existsSync(absoluteDir)) return;
    for (const name of fs.readdirSync(absoluteDir)) {
      const relativePath = relativeDir ? `${relativeDir}/${name}` : name;
      const stat = fs.statSync(path.join(absoluteDir, name));
      if (stat.isDirectory()) walk(relativePath);
      else if (!managedSet.has(relativePath)) stale.push(relativePath);
    }
  };
  if (fs.existsSync(targetDir)) walk('');

  if (write) {
    for (const relativePath of stale) {
      fs.rmSync(path.join(targetDir, ...relativePath.split('/')), { force: true });
    }
  }

  const summary = {
    target: path.relative(rootDir, targetDir).split(path.sep).join('/'),
    managed: managed.length,
    added: added.length,
    changed: changed.length,
    stale: stale.length,
    mode: write ? 'write' : 'check',
  };

  if (added.length || changed.length || stale.length) {
    for (const item of added) console.log(`  缺失 ${item}`);
    for (const item of changed) console.log(`  不一致 ${item}`);
    for (const item of stale) console.log(`  多余 ${item}`);
  }

  console.log(JSON.stringify(summary));
  if (!write && (added.length || changed.length || stale.length)) {
    console.error('[sync-android-assets] Android 资源与根目录不一致，请运行 --write 后重新打包');
    process.exit(1);
  }
  if (write) console.log('[sync-android-assets] 已同步');
}

try {
  main();
} catch (error) {
  console.error(`[sync-android-assets] ${error.message}`);
  process.exit(1);
}
