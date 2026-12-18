/**
 * 图片编辑器「未保存修改 / 崩溃恢复」逻辑的回归测试。
 *
 * 从 src-renderer/image-editor/index.html 中取出真实的函数，放进最小的桩环境里直接调用，验证：
 *   - 序列化：栅格图层导出 canvasData 并丢弃画布字段，形状 / 文字图层原样保留，
 *     下划线开头的临时字段（缩略图缓存等）不入档
 *   - 恢复：由 JSON 重建文档、图层 ID 正确续号、占位画布随图片异步填充、
 *     恢复出来的内容视为未保存（docDirty）
 *   - 脏标记：markDirty 置脏并调度 4 秒自动保存，flushAutosave 把序列化结果交给主进程，
 *     markClean 清掉脏标记并通知主进程删除恢复文件
 *   - 异常数据：损坏的 JSON、缺字段的档、已有文档时拒绝恢复
 *
 * 用法：node scripts/test-image-editor-save.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = path.join(__dirname, '../src-renderer/image-editor/index.html');
const html = fs.readFileSync(HTML, 'utf8');

// ── 从内联脚本中按函数名取出源码 ───────────────────────────────────────────
function grab (name) {
  const startRe = new RegExp('\\n {6}function ' + name + ' \\(');
  const start = startRe.exec(html);
  if (!start) throw new Error(`function ${name} not found in image editor`);
  const endRe = /\n {6}\}\n/g;
  endRe.lastIndex = start.index + 1;
  const end = endRe.exec(html);
  if (!end) throw new Error(`end of function ${name} not found`);
  return html.slice(start.index + 1, end.index + '\n      }'.length);
}
const NAMES = ['markDirty', 'markClean', 'scheduleAutosave', 'cancelAutosave', 'flushAutosave',
  'serializeLayerForAutosave', 'serializeDocForAutosave', 'restoreLayerFromAutosave', 'restoreFromAutosave'];
const source = NAMES.map(grab).join('\n');

// ── 桩环境 ─────────────────────────────────────────────────────────────────
const FAKE_URL = 'data:image/png;base64,QUJD';
function fakeCanvas (w, h) {
  return { width: w, height: h, toDataURL: () => FAKE_URL, getContext: () => ({ drawImage () {}, clearRect () {} }) };
}
class FakeImage {
  set src (v) { this._src = v; if (this.onload) this.onload(); }
  get src () { return this._src; }
}
const ipcCalls = { save: [], clear: 0 };
const timerCalls = [];
const pushedHistory = [];
const context = vm.createContext({
  doc: null,
  activeId: 0,
  layerSeq: 1,
  docDirty: false,
  autosaveTimer: 0,
  autosaveBroken: false,
  sel: null,
  cropRect: null,
  xform: null,
  editHistory: [],
  histIndex: -1,
  IS_ZH: false,
  L: { untitled: 'Untitled' },
  IPC: {
    autosaveSave: (payload) => { ipcCalls.save.push(payload.json); return Promise.resolve('saved'); },
    autosaveClear: () => { ipcCalls.clear++; return Promise.resolve('cleared'); },
    autosaveLoad: () => Promise.resolve(null)
  },
  setTimeout: (fn, ms) => { timerCalls.push(ms); return timerCalls.length; },
  clearTimeout: () => {},
  makeCanvas: (w, h) => fakeCanvas(w, h),
  defaultAdj: () => ({ brightness: 100, contrast: 100, saturate: 100, hue: 0, blur: 0 }),
  currentName: () => 'demo',
  findLayer: (id) => !!(context.doc && context.doc.layers.some(l => l.id === id)),
  documentTitle: () => {},
  setTool: () => {},
  fitZoom: () => {},
  syncAll: () => {},
  toast: () => {},
  pushHistory: (name) => { pushedHistory.push(name); },
  Image: FakeImage
});
vm.runInContext(source, context, { filename: 'image-editor-save.js' });
const run = (code) => vm.runInContext(code, context);

let failures = 0;
let passed = 0;
function check (label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++;
  else {
    failures++;
    console.error(`FAIL ${label}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
  }
}
function truthy (label, ok, detail) {
  if (ok) passed++;
  else {
    failures++;
    console.error(`FAIL ${label}${detail ? `\n  ${detail}` : ''}`);
  }
}

// ── 1. 序列化 ──────────────────────────────────────────────────────────────
run(`doc = {
  width: 800, height: 600,
  layers: [
    { id: 1, type: 'raster', name: '背景', canvas: makeCanvas(800, 600), _thumbUrl: 'blob:x', _cbox: {},
      visible: true, opacity: 100, blend: 'normal', locked: false, adj: { brightness: 88, contrast: 100 } },
    { id: 2, type: 'shape', name: '形状 1', shape: 'rect', box: { x: 10, y: 20, w: 30, h: 40, rot: 50 },
      fill: '#ff0000', stroke: null, strokeWidth: 0, radius: 0, visible: true, opacity: 100, blend: 'normal', locked: false },
    { id: 3, type: 'text', name: '文字 1', text: '你好', box: { x: 0, y: 0, w: 100, h: 20, rot: 0 },
      font: 'sans-serif', size: 24, visible: true, opacity: 100, blend: 'normal', locked: false }
  ]
};
activeId = 2;`);
const json = run('serializeDocForAutosave()');
const data = JSON.parse(json);
check('doc header', [data.version, data.width, data.height, data.title, data.activeId], [1, 800, 600, 'demo', 2]);
check('layer count', data.layers.length, 3);
truthy('raster layer exports canvasData', data.layers[0].canvasData === FAKE_URL, JSON.stringify(data.layers[0]));
truthy('raster layer drops canvas field', !('canvas' in data.layers[0]));
truthy('temporary fields dropped', !('_thumbUrl' in data.layers[0]) && !('_cbox' in data.layers[0]));
check('raster adjustments copied', data.layers[0].adj, { brightness: 88, contrast: 100 });
check('shape box copied', data.layers[1].box, { x: 10, y: 20, w: 30, h: 40, rot: 50 });
check('text content kept', data.layers[2].text, '你好');

// ── 2. 脏标记与自动保存 ────────────────────────────────────────────────────
run('docDirty = false; autosaveTimer = 0;');
run('markDirty()');
truthy('markDirty sets docDirty', context.docDirty === true);
check('markDirty schedules a 4s autosave', timerCalls, [4000]);
run('docDirty = true; flushAutosave()');
check('flushAutosave hands one JSON to main', ipcCalls.save.length, 1);
truthy('handed JSON parses back', !!JSON.parse(ipcCalls.save[0]));
run('markClean()');
truthy('markClean clears docDirty', context.docDirty === false);
check('markClean tells main to delete the file', ipcCalls.clear, 1);
ipcCalls.save = [];
run('docDirty = false; flushAutosave()');
check('flushAutosave skips clean docs', ipcCalls.save.length, 0);

// ── 3. 恢复 ────────────────────────────────────────────────────────────────
run('doc = null; layerSeq = 1; activeId = 0; editHistory = []; histIndex = -1;');
const restored = run(`restoreFromAutosave(${JSON.stringify(json)})`);
Promise.resolve(restored).then((ok) => {
  truthy('restoreFromAutosave reports success', ok === true);
  truthy('document rebuilt', context.doc && context.doc.width === 800 && context.doc.height === 600);
  check('layers rebuilt', context.doc.layers.length, 3);
  check('layer id sequence continues', context.layerSeq, 4);
  check('active layer restored', context.activeId, 2);
  truthy('raster layer got a placeholder canvas', !!context.doc.layers[0].canvas && context.doc.layers[0].canvas.width === 800);
  truthy('shape layer has no canvas', !context.doc.layers[1].canvas);
  truthy('restored content counts as unsaved', context.docDirty === true);
  check('restored project enters history once', pushedHistory.length, 1);
  truthy('autosave rescheduled after restore', context.autosaveTimer !== 0);

  // ── 4. 异常数据 ──────────────────────────────────────────────────────────
  run('doc = null');
  Promise.resolve(run('restoreFromAutosave("{broken json")')).then((bad1) => {
    truthy('broken JSON refuses to restore', bad1 === false);
    Promise.resolve(run('restoreFromAutosave(JSON.stringify({ version: 1 }))')).then((bad2) => {
      truthy('archive without layers refuses to restore', bad2 === false);
      run('doc = { width: 1, height: 1, layers: [] }');
      Promise.resolve(run(`restoreFromAutosave(${JSON.stringify(json)})`)).then((bad3) => {
        truthy('refuses to restore over an open document', bad3 === false);
        console.log(`image editor save: ${passed} passed, ${failures} failed`);
        process.exit(failures ? 1 : 0);
      });
    });
  });
}).catch((error) => {
  console.error('FAIL restore pipeline threw:', error);
  console.log(`image editor save: ${passed} passed, ${failures + 1} failed`);
  process.exit(1);
});
