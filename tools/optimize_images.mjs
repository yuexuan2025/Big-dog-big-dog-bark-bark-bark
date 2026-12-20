#!/usr/bin/env node

// 把 Image/ 下的角色立绘 PNG 转成网页实际引用的 WebP。
// 只做「源图 → 产物」的确定性转换：不改源 PNG，不手工编辑产物。
// 依赖：ffmpeg（与 build_character_animation.mjs 相同）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(toolsDir);
const imageDir = path.join(rootDir, 'Image');

// 页面里 #dog-inner 的宽度是屏幕短边的一半（--scene-unit），
// 常见桌面/平板下为 300–400 CSS px；按 2 倍屏取 768 足够，再大只是浪费流量。
const MAX_EDGE = 768;
const QUALITY = 82;

// 只转换页面实际引用的四张立绘；其余文件（图集、图标）由各自脚本生成。
const CHARACTER_IMAGES = Object.freeze([
  'dagou_close_mouth',
  'dagou_open_mouth',
  'dingdongji_close_mouth',
  'dingdongji_open_mouth',
  'maodie_close_mouth',
  'maodie_open_mouth',
]);

function runFfmpeg(args) {
  const result = spawnSync('ffmpeg', args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ffmpeg 退出码 ${result.status}：${args.join(' ')}`);
  }
}

function main() {
  if (!fs.existsSync(imageDir)) {
    throw new Error(`找不到图片目录：${imageDir}`);
  }

  let sourceBytes = 0;
  let outputBytes = 0;
  for (const name of CHARACTER_IMAGES) {
    const source = path.join(imageDir, `${name}.png`);
    const target = path.join(imageDir, `${name}.webp`);
    if (!fs.existsSync(source)) {
      throw new Error(`缺少源图：${source}`);
    }
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', source,
      '-vf', `scale='min(${MAX_EDGE},iw)':-1:flags=lanczos`,
      '-c:v', 'libwebp',
      '-quality', String(QUALITY),
      '-preset', 'drawing',
      '-compression_level', '6',
      target,
    ]);
    const sourceSize = fs.statSync(source).size;
    const targetSize = fs.statSync(target).size;
    sourceBytes += sourceSize;
    outputBytes += targetSize;
    console.log(
      `${name}: ${(sourceSize / 1024).toFixed(0)} KB → ${(targetSize / 1024).toFixed(0)} KB`,
    );
  }

  console.log(
    `合计 ${(sourceBytes / 1024 / 1024).toFixed(2)} MiB → ` +
    `${(outputBytes / 1024).toFixed(0)} KiB（省 ${(100 - outputBytes / sourceBytes * 100).toFixed(1)}%）`,
  );
}

try {
  main();
} catch (error) {
  console.error(`[optimize-images] ${error.message}`);
  process.exit(1);
}
