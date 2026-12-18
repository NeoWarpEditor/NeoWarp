/**
 * SOLO 舞台画面流的回归测试。
 *
 * 直接加载编辑器里真实的 solo-stream-policy.js（ESM 源码转成 CJS 后 require），
 * 验证「出图分辨率、脏检查、自适应出帧间隔」的策略行为：
 *   - 预览模式（无舞台窗口）按舞台原生分辨率出图；
 *   - 舞台窗口可见时按显示区设备像素出图，保持舞台比例；
 *   - 分辨率有上限（1280），超界按长边收敛；
 *   - 画面/分辨率/覆盖层没变化、没被强制时不重出帧；
 *   - 出帧间隔随出图耗时自适应，且被夹在 [100, 250]ms；预览档固定 500ms。
 *
 * 另附一组静态接线检查：desktop-hoc.jsx / solo.js / solo-stage.html 里的
 * 关键挂点存在，防止后续改动把链路悄悄拆断。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const MODULE_PATH = path.join(ROOT, 'src-renderer-webpack/editor/gui/solo-stream-policy.js');

// ── 把 ESM 源码转成能 require 的 CJS 副本 ────────────────────────────────
const source = fs.readFileSync(MODULE_PATH, 'utf8');
if (source.indexOf('export {') < 0) throw new Error('solo-stream-policy.js: export block not found');
const cjsSource = source.replace(/export \{[\s\S]*?\};/, '') +
  '\nmodule.exports = {SOLO_STREAM_POLICY, computeSoloFrameTarget, shouldCaptureSoloFrame, nextSoloInterval};\n';
const tmpPath = path.join(os.tmpdir(), 'solo-stream-policy-test-' + process.pid + '.cjs');
fs.writeFileSync(tmpPath, cjsSource);

let policy;
try {
  policy = require(tmpPath);
} catch (error) {
  console.error('failed to load solo-stream-policy.js:', error);
  process.exit(1);
}

let failures = 0;
function check (label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log('ok   ' + label);
  } else {
    failures++;
    console.log('FAIL ' + label);
    console.log('  actual  : ' + JSON.stringify(actual));
    console.log('  expected: ' + JSON.stringify(expected));
  }
}

const {computeSoloFrameTarget, shouldCaptureSoloFrame, nextSoloInterval} = policy;

// ── computeSoloFrameTarget：出图分辨率 ─────────────────────────────────
check('预览模式：无舞台窗口 → 舞台原生分辨率',
  computeSoloFrameTarget([480, 360], null), {width: 480, height: 360});
check('预览模式：deviceArea 缺省字段 → 原生分辨率',
  computeSoloFrameTarget([480, 360], {width: 0, height: 0}), {width: 480, height: 360});
check('空 native → 默认 480×360',
  computeSoloFrameTarget(null, null), {width: 480, height: 360});
check('非法 native（0）→ 默认 480×360',
  computeSoloFrameTarget([0, 0], null), {width: 480, height: 360});
check('显示区 720×540（DPR 1）→ 720×540',
  computeSoloFrameTarget([480, 360], {width: 720, height: 540}), {width: 720, height: 540});
check('显示区 1440×1080（DPR 2）→ 压到 1280×960 上限',
  computeSoloFrameTarget([480, 360], {width: 1440, height: 1080}), {width: 1280, height: 960});
check('超大显示区 → 收敛到 1280×960 上限',
  computeSoloFrameTarget([480, 360], {width: 3000, height: 3000}), {width: 1280, height: 960});
check('自定义舞台 960×720 + 显示区同尺寸 → 960×720',
  computeSoloFrameTarget([960, 720], {width: 960, height: 720}), {width: 960, height: 720});
check('显示区比舞台更“宽” → 按高度定标，保持比例',
  computeSoloFrameTarget([480, 360], {width: 1000, height: 500}), {width: 666, height: 500});
check('显示区小于舞台 → 等比缩小（高度取整到偶数）',
  computeSoloFrameTarget([640, 480], {width: 100, height: 100}), {width: 100, height: 74});
check('奇数舞台尺寸 → 取整到偶数',
  computeSoloFrameTarget([481, 361], null), {width: 480, height: 360});
check('大舞台 1600×1200 无窗口 → 长边压到 1280',
  computeSoloFrameTarget([1600, 1200], null), {width: 1280, height: 960});

// ── shouldCaptureSoloFrame：脏检查 ─────────────────────────────────────
check('强制补帧 → 出帧', shouldCaptureSoloFrame({
  forced: true, hasLast: true, keyMatches: true, drawsChanged: false, rendererDirty: false
}), true);
check('还没有上一帧 → 出帧（首帧）', shouldCaptureSoloFrame({
  forced: false, hasLast: false, keyMatches: false, drawsChanged: false, rendererDirty: false
}), true);
check('画面静止且分辨率没变 → 不出帧', shouldCaptureSoloFrame({
  forced: false, hasLast: true, keyMatches: true, drawsChanged: false, rendererDirty: false
}), false);
check('舞台重绘计数变了 → 出帧', shouldCaptureSoloFrame({
  forced: false, hasLast: true, keyMatches: true, drawsChanged: true, rendererDirty: false
}), true);
check('渲染器有待重绘（VM 停着也可能置脏）→ 出帧', shouldCaptureSoloFrame({
  forced: false, hasLast: true, keyMatches: true, drawsChanged: false, rendererDirty: true
}), true);
check('分辨率目标变了 → 出帧', shouldCaptureSoloFrame({
  forced: false, hasLast: true, keyMatches: false, drawsChanged: false, rendererDirty: false
}), true);
check('空状态 → 不出帧', shouldCaptureSoloFrame(null), false);

// ── nextSoloInterval：自适应节奏 ────────────────────────────────────────
check('预览档 → 固定 500ms', nextSoloInterval(null, true), 500);
check('预览档（忽略出图耗时）→ 500ms', nextSoloInterval(90, true), 500);
check('还没有出图耗时 → 最小间隔 100ms', nextSoloInterval(null, false), 100);
check('出图耗时 0 → 最小间隔 100ms', nextSoloInterval(0, false), 100);
check('出图耗时 20ms → 期望 70ms，夹到 100ms', nextSoloInterval(20, false), 100);
check('出图耗时 40ms → 140ms', nextSoloInterval(40, false), 140);
check('出图耗时 90ms → 期望 315ms，夹到 250ms', nextSoloInterval(90, false), 250);

// ── 静态接线检查：链路上的关键挂点没有被拆掉 ───────────────────────────
function checkContains (label, file, needle) {
  const content = fs.readFileSync(path.join(ROOT, file), 'utf8');
  check(label, content.includes(needle), true);
}

function checkNotContains (label, file, needle) {
  const content = fs.readFileSync(path.join(ROOT, file), 'utf8');
  check(label, content.includes(needle), false);
}

checkContains('desktop-hoc 订阅补帧指令',
  'src-renderer-webpack/editor/gui/desktop-hoc.jsx', 'EditorPreload.onSoloStageRefresh');
checkContains('desktop-hoc 把流参数传给 startSoloStream',
  'src-renderer-webpack/editor/gui/desktop-hoc.jsx', 'startSoloStream(this.props.vm, data)');
checkContains('desktop-hoc 用离屏出图 + skipPrivateSkins',
  'src-renderer-webpack/editor/gui/desktop-hoc.jsx', 'captureStageFrameOffscreen(vm, size, {skipPrivateSkins: true})');
checkContains('desktop-hoc 覆盖层变化检测',
  'src-renderer-webpack/editor/gui/desktop-hoc.jsx', 'soloLastOverlaysJSON');
checkContains('preload 暴露 onSoloStageRefresh',
  'src-preload/editor.js', 'onSoloStageRefresh');
checkContains('solo.js 发送出图尺寸',
  'src-main/windows/solo.js', 'size: this.isStageWindowVisible() ? this.stageAreaSize : null');
checkContains('solo.js 请求补帧',
  'src-main/windows/solo.js', 'solo-stage-refresh');
checkContains('solo-stage.js 转发可见性',
  'src-main/windows/solo-stage.js', 'handleStageWindowVisibility');
checkContains('solo-stage.js 转发显示区尺寸',
  'src-main/windows/solo-stage.js', 'solo-stage-window-size');
checkContains('舞台页面上报显示区尺寸',
  'src-renderer/solo-stage/index.html', 'sendStageAreaSize');
checkNotContains('舞台页面已去掉硬像素缩放',
  'src-renderer/solo-stage/index.html', 'image-rendering: pixelated');
checkContains('舞台页面按覆盖层同步舞台原生尺寸',
  'src-renderer/solo-stage/index.html', 'setStageNativeSize(data.stageWidth, data.stageHeight)');
checkContains('编辑器窗口：隐藏宿主关闭后台节流',
  'src-main/windows/editor.js', 'setBackgroundThrottling(false)');

console.log(failures === 0 ? '\nAll checks passed.' : '\n' + failures + ' check(s) failed.');
process.exit(failures === 0 ? 0 : 1);
