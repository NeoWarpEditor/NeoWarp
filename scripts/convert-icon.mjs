import sharp from 'sharp';
import toIco from 'to-ico';
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { executeAppBuilder } = require('builder-util');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..');

const logoPath = resolve(rootDir, 'Logo.png');
const icoOutputPath = resolve(rootDir, 'build/icon.ico');
const icnsOutputPath = resolve(rootDir, 'build/icon.icns');
const iconPngPath = resolve(rootDir, 'art/icon.png');
const titlebarIconPngPath = resolve(rootDir, 'art/icon-titlebar.png');
const largePngPath = resolve(rootDir, 'build/512x512.png');
const appxIconsDir = resolve(rootDir, 'build/appx');

// 图案在图标画布中占的最大边比例：原图四周透明留白较多，直接缩放会让小图标只剩中间一点 N。
const ICON_FILL = 0.84;
// Windows 原生标题栏图标只有 16px：多留透明边距，让 N 略小于标题文字，避免顶到标题栏上下边缘。
const TITLEBAR_ICON_FILL = 0.64;
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };

async function main() {
  console.log('Reading Logo.png...');
  const logoBuffer = readFileSync(logoPath);
  const logoMeta = await sharp(logoBuffer).metadata();

  // 裁掉透明边距一次，后续所有图标尺寸共用同一份图案缓存。
  const trimmed = await sharp(logoBuffer).trim({ threshold: 10 }).png().toBuffer({ resolveWithObject: true });
  const trimmedPng = trimmed.data;
  const cropX = Math.round(-trimmed.info.trimOffsetLeft);
  const cropY = Math.round(-trimmed.info.trimOffsetTop);
  const cropW = trimmed.info.width;
  const cropH = trimmed.info.height;

  const makeFitted = async (size, fill = ICON_FILL) => {
    const inner = Math.round(size * fill);
    const innerBuf = await sharp(trimmedPng)
      .resize(inner, inner, { fit: 'contain', background: TRANSPARENT })
      .png()
      .toBuffer();
    return sharp({ create: { width: size, height: size, channels: 4, background: TRANSPARENT } })
      .composite([{ input: innerBuf, gravity: 'centre' }])
      .png()
      .toBuffer();
  };

  // Generate resized PNG buffers for ICO
  console.log('Generating icon.ico...');
  const icoSizes = [256, 128, 64, 48, 32, 16];
  const pngBuffers = [];
  for (const size of icoSizes) {
    pngBuffers.push(await makeFitted(size));
  }
  writeFileSync(icoOutputPath, await toIco(pngBuffers));
  console.log(`icon.ico written to ${icoOutputPath}`);

  // Windows window icon / tray icon / extraResources icon (1024x1024)
  console.log('Generating art/icon.png...');
  const icon1024 = await makeFitted(1024);
  writeFileSync(iconPngPath, icon1024);

  // Windows 原生标题栏左上角的小图标（留白更大，图案占比更小）
  console.log('Generating art/icon-titlebar.png...');
  writeFileSync(titlebarIconPngPath, await makeFitted(256, TITLEBAR_ICON_FILL));

  // Generate 512x512 PNG for build/ and pages that display the standalone mark
  console.log('Generating 512x512 icon derivatives...');
  const icon512 = await makeFitted(512);
  writeFileSync(largePngPath, icon512);
  writeFileSync(resolve(rootDir, 'docs/logo.png'), icon512);
  writeFileSync(resolve(rootDir, 'src-renderer/ai-assistant/Logo.png'), icon512);
  writeFileSync(resolve(rootDir, 'art/rich-presence-icon.png'), icon1024);

  // Self-contained SVG wrapper referencing the original-resolution PNG pixels
  const viewSize = Math.round(Math.max(cropW, cropH) / ICON_FILL);
  const viewX = Math.max(0, Math.round(cropX - (viewSize - cropW) / 2));
  const viewY = Math.max(0, Math.round(cropY - (viewSize - cropH) / 2));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="${viewX} ${viewY} ${viewSize} ${viewSize}">\n` +
    `  <image href="data:image/png;base64,${logoBuffer.toString('base64')}" x="0" y="0" width="${logoMeta.width}" height="${logoMeta.height}"/>\n` +
    `</svg>\n`;
  writeFileSync(resolve(rootDir, 'art/icon.svg'), svg);
  console.log('art/icon.svg written');

  // Website favicon
  console.log('Generating docs/favicon.ico...');
  const faviconBuffers = [];
  for (const size of [16, 32, 48, 64]) {
    faviconBuffers.push(await makeFitted(size));
  }
  writeFileSync(resolve(rootDir, 'docs/favicon.ico'), await toIco(faviconBuffers));

  // Generate AppX icons
  console.log('Generating AppX icons...');
  const appxIconConfigs = [
    { name: 'Square44x44Logo.png', size: 44 },
    { name: 'Square44x44Logo.targetsize-256.png', size: 256 },
    { name: 'Square44x44Logo.targetsize-44_altform-unplated.png', size: 44 },
    { name: 'Square150x150Logo.png', size: 150 },
    { name: 'Wide310x150Logo.png', size: { width: 310, height: 150 } },
    { name: 'StoreLogo.png', size: 50 },
    { name: 'SmallTile.png', size: 71 },
  ];

  for (const config of appxIconConfigs) {
    const buf = typeof config.size === 'object'
      ? await sharp(icon512).resize(config.size.width, config.size.height, { fit: 'contain', background: TRANSPARENT }).png().toBuffer()
      : await makeFitted(config.size);
    writeFileSync(join(appxIconsDir, config.name), buf);
    console.log(`  ${config.name}`);
  }

  // macOS ICNS via electron-builder's app-builder (cross-platform binary)
  console.log('Generating icon.icns...');
  const tmpDir = mkdtempSync(join(tmpdir(), 'neowarp-icon-'));
  try {
    const raw = await executeAppBuilder(['icon', '--format', 'icns', '--out', tmpDir, '--input', iconPngPath]);
    const result = JSON.parse(raw);
    if (result.error || !result.icons || !result.icons[0]) {
      throw new Error(result.error || 'app-builder failed to produce icns');
    }
    copyFileSync(result.icons[0].file, icnsOutputPath);
    console.log(`icon.icns written to ${icnsOutputPath}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Keep scratch-gui particle loader logo in sync when dependencies are installed
  const loaderDest = resolve(rootDir, 'node_modules/scratch-gui/src/components/loader/logo.png');
  if (existsSync(dirname(loaderDest))) {
    mkdirSync(dirname(loaderDest), { recursive: true });
    writeFileSync(loaderDest, icon1024);
    console.log('Synced scratch-gui loader/logo.png');
  }

  console.log('\nAll icons generated successfully!');
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
