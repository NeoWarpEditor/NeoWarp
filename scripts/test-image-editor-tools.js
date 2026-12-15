/**
 * 图片编辑器工具层的回归测试。
 *
 * 从 src-renderer/image-editor/index.html 中取出真实的纯逻辑函数（文字折行、裁剪比例、
 * 泛洪填充、蒙版轮廓等），放进最小的桩环境里直接调用，验证：
 *   - 自动换行：中文逐字断行、英文按单词断行、超宽的单词按字符硬断、行尾空白不计入宽度
 *   - 裁剪框：拖动任何一个手柄、在框外重新拉框，都保持选定的比例且不超出画布
 *   - 泛洪填充：「连续」只填充相连区域，「不连续」填充所有相似颜色
 *   - 选区轮廓：由蒙版描出的路径每一段都是闭合的，环形蒙版得到内外两圈
 *   - 文字光标定位：点击位置换算成字符偏移，再换算回 x 坐标，结果一致
 *
 * 用法：node scripts/test-image-editor-tools.js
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
const NAMES = ['clamp', 'round2', 'isCjkCode', 'textWidth', 'wrapText', 'fitAspectSize', 'resizeCropRect', 'newCropRect',
  'frameAABB', 'floodMask', 'maskOutline', 'wordRangeAt', 'textColAtX', 'textCaretX', 'textLineLeft', 'textAnchorX'];
const source = NAMES.map(grab).join('\n');

// ── 桩环境 ─────────────────────────────────────────────────────────────────
// 假的字宽度量：汉字 20，其余 10。宽度只取决于字符本身，便于手算期望值。
const fakeCtx = {
  font: '',
  measureText (s) {
    let w = 0;
    for (const ch of s) w += ch.charCodeAt(0) >= 0x2E80 ? 20 : 10;
    return { width: w };
  }
};
class FakePath2D {
  constructor () { this.points = []; this.closed = 0; }
  moveTo (x, y) { this.points.push([x, y]); }
  lineTo (x, y) { this.points.push([x, y]); }
  closePath () { this.closed++; }
}
const context = vm.createContext({
  Path2D: FakePath2D,
  doc: { width: 800, height: 600 },
  view: { zoom: 1 },
  measureCtx: () => fakeCtx
});
vm.runInContext(source, context, { filename: 'image-editor-tools.js' });
const M = (x, y) => ({ x, y });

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

// ── 自动换行 ───────────────────────────────────────────────────────────────
const measure = s => context.textWidth(fakeCtx, s, 0);

check('换行：内容不超宽时保持一行', context.wrapText('你好', 100, measure), ['你好']);
check('换行：中文逐字断行', context.wrapText('你好世界你好', 60, measure), ['你好世', '界你好']);
check('换行：英文按单词断行', context.wrapText('hello world foo', 60, measure), ['hello', 'world', 'foo']);
check('换行：行尾空白不计入宽度', context.wrapText('hello world', 60, measure), ['hello', 'world']);
check('换行：正好等于框宽时不断', context.wrapText('ab cd', 50, measure), ['ab cd']);
check('换行：超过框宽的单词按字符硬断', context.wrapText('abcdefghij', 60, measure), ['abcdef', 'ghij']);
check('换行：硬断之后接别的单词', context.wrapText('abcdefghij x', 60, measure), ['abcdef', 'ghij', 'x']);
truthy('换行：单词被硬断后结尾没有多余的空行',
  context.wrapText('abcdefghijklmnop', 60, measure).every(line => line.length > 0));

const mixed = context.wrapText('中文English混排text文字', 60, measure);
check('换行：中英混排', mixed, ['中文', 'Englis', 'h', '混排', 'text文', '字']);
truthy('换行：中英混排时每行不超过框宽', mixed.every(line => measure(line) <= 60));
check('换行：折行后内容不丢失', mixed.join(''), '中文English混排text文字');

const loose = context.wrapText('a b  c', 20, measure);
check('换行：折行处丢弃多余的空白', loose, ['a', 'b', 'c']);
truthy('换行：不会出现只有空白的行', loose.every(line => line.trim().length > 0));
check('换行：尾随空格较长的单词仍能放进新的一行', context.wrapText('ab  cd', 20, measure), ['ab', 'cd']);
check('换行：空内容', context.wrapText('', 60, measure), ['']);

const spaced = context.wrapText('one two', 35, measure);
check('换行：恰好放不下时单词整体换到下一行', spaced, ['one', 'two']);

// ── 裁剪比例 ───────────────────────────────────────────────────────────────
check('裁剪比例：尺寸已符合比例', context.fitAspectSize(300, 200, 1.5, 800, 600), [300, 200]);
check('裁剪比例：以变化较大的一维为准', context.fitAspectSize(700, 100, 16 / 9, 800, 600), [700, 700 * 9 / 16]);
check('裁剪比例：超出上限时等比缩小', context.fitAspectSize(1000, 100, 1, 800, 600), [600, 600]);
check('裁剪比例：自由比例只做上限裁切', context.fitAspectSize(1000, 100, 0, 800, 600), [800, 100]);

const A = 16 / 9;
const ORIGIN = { x: 0, y: 75, w: 800, h: 450 }; // 800×600 画布内最大的 16:9 框
const insideCanvas = r => r.x >= -1e-6 && r.y >= -1e-6 && r.x + r.w <= 800 + 1e-6 && r.y + r.h <= 600 + 1e-6;
const keepsRatio = r => Math.abs(r.w / r.h - A) < 1e-6;
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const POINTS = [M(400, 300), M(500, 700), M(-60, 20), M(799, 599), M(300, 76), M(2, 2), M(1200, -40), M(0, 0)];
for (const handle of HANDLES) {
  for (const p of POINTS) {
    const r = context.resizeCropRect(ORIGIN, handle, p, A);
    const label = `裁剪：拖动 ${handle} 到 (${p.x}, ${p.y})`;
    truthy(`${label} 保持比例`, keepsRatio(r), `${JSON.stringify(r)}`);
    truthy(`${label} 不超出画布`, insideCanvas(r), `${JSON.stringify(r)}`);
    // 没有被拖动的那条边保持不动
    if (handle.includes('w')) truthy(`${label} 右边不动`, Math.abs(r.x + r.w - 800) < 1e-6, JSON.stringify(r));
    if (handle.includes('e')) truthy(`${label} 左边不动`, Math.abs(r.x) < 1e-6, JSON.stringify(r));
    if (handle.includes('n')) truthy(`${label} 下边不动`, Math.abs(r.y + r.h - 525) < 1e-6, JSON.stringify(r));
    if (handle.includes('s')) truthy(`${label} 上边不动`, Math.abs(r.y - 75) < 1e-6, JSON.stringify(r));
  }
}
check('裁剪：自由比例下拖边只改一边', context.resizeCropRect(ORIGIN, 'w', M(300, 300), 0), { x: 300, y: 75, w: 500, h: 450 });
check('裁剪：在框外拉出正方形', context.newCropRect(M(100, 100), M(400, 400), 1), { x: 100, y: 100, w: 300, h: 300 });
check('裁剪：向左上方向拉框时锚点保持不动', context.newCropRect(M(400, 400), M(250, 250), 1), { x: 250, y: 250, w: 150, h: 150 });
truthy('裁剪：拉出画布时收缩到画布内并保持比例',
  (() => {
    const r = context.newCropRect(M(100, 100), M(750, 1000), 1);
    return insideCanvas(r) && Math.abs(r.w / r.h - 1) < 1e-6 && r.x === 100 && r.y === 100;
  })());

// ── 泛洪填充 ───────────────────────────────────────────────────────────────
// 5×5 的图：左侧三列与右下角是红色，其余是蓝色
const W = 5;
const H = 5;
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const img = new Uint8ClampedArray(W * H * 4);
const isRed = (x, y) => x < 3 || (x === 4 && y === 4);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) img.set(isRed(x, y) ? RED : BLUE, (y * W + x) * 4);
}
/** 从 (sx, sy) 出发泛洪，目标颜色取该点自身的颜色 */
function painted (contiguous, sx, sy) {
  const mask = new Uint8ClampedArray(W * H * 4);
  const target = Array.from(img.slice((sy * W + sx) * 4, (sy * W + sx) * 4 + 4));
  const bounds = context.floodMask(img, W, H, sx, sy, target, 20, contiguous, mask);
  const pixels = [];
  for (let i = 0; i < W * H; i++) if (mask[i * 4 + 3] === 255) pixels.push(i);
  return { pixels: pixels, bounds: bounds };
}
check('填充：连续模式只选中相连的红色', painted(true, 0, 0).pixels.length, 15);
check('填充：连续模式的内容范围', painted(true, 0, 0).bounds, { x: 0, y: 0, w: 3, h: 5 });
check('填充：不连续模式选中所有相似颜色', painted(false, 0, 0).pixels.length, 16);
check('填充：从孤立的红色区域出发（连续）', painted(true, 4, 4).pixels, [24]);
check('填充：蓝色区域不会带上红色', painted(false, 3, 0).pixels.length, 9);

// 用极小的容差区分相近但不同的颜色
const near = new Uint8ClampedArray(3 * 4);
near.set([200, 0, 0, 255], 0); near.set([210, 0, 0, 255], 4); near.set([255, 0, 0, 255], 8);
const nearMask = new Uint8ClampedArray(3 * 4);
context.floodMask(near, 3, 1, 0, 0, [200, 0, 0, 255], 0, true, nearMask);
const nearSelected = [];
for (let i = 0; i < 3; i++) if (nearMask[i * 4 + 3] === 255) nearSelected.push(i);
check('填充：容差为 0 时只有颜色完全一致的像素被选中', nearSelected, [0]);

// 环形边界：从环内出发只会选中环内的区域，不会越过红色的环
const ring = new Uint8ClampedArray(7 * 7 * 4);
for (let y = 0; y < 7; y++) {
  for (let x = 0; x < 7; x++) if (x === 0 || y === 0 || x === 6 || y === 6) ring.set(RED, (y * 7 + x) * 4);
}
const ringMask = new Uint8ClampedArray(7 * 7 * 4);
context.floodMask(ring, 7, 7, 3, 3, [0, 0, 0, 0], 20, true, ringMask);
const ringInside = [];
for (let i = 0; i < 49; i++) if (ringMask[i * 4 + 3] === 255) ringInside.push(i);
check('填充：从环内出发选中整个环内区域', ringInside.length, 25);
// 环上的像素：四个角 (0,0) (6,0) (0,6) (6,6) 与四条边的中点 (3,0) (0,3) (6,3) (3,6)
const ringPixels = [0, 6, 42, 48, 3, 21, 27, 45];
truthy('填充：不会越过颜色不同的环形边界', ringPixels.every(i => !ringInside.includes(i)), ringInside.join(','));

// ── 选区轮廓 ───────────────────────────────────────────────────────────────
/** 用一张 alpha 蒙版伪造画布：inside(x, y) 为 true 的像素 alpha = 255 */
function fakeMask (w, h, inside) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (inside(x, y)) data[(y * w + x) * 4 + 3] = 255;
  }
  return {
    width: w,
    height: h,
    getContext () {
      return {
        getImageData (x, y, gw, gh) {
          const out = new Uint8ClampedArray(gw * gh * 4);
          for (let j = 0; j < gh; j++) {
            for (let i = 0; i < gw; i++) out.set(data.subarray(((y + j) * w + x + i) * 4, ((y + j) * w + x + i) * 4 + 4), (j * gw + i) * 4);
          }
          return { data: out };
        }
      };
    }
  };
}
const square = context.maskOutline(fakeMask(8, 8, (x, y) => x >= 2 && x <= 4 && y >= 2 && y <= 4), { x: 2, y: 2, w: 3, h: 3 });
check('轮廓：实心方块得到 4 个角点', square.points.sort(), [M(2, 2), M(5, 2), M(5, 5), M(2, 5)].map(p => [p.x, p.y]).sort());
check('轮廓：实心方块的路径是闭合的', square.closed, 1);

const frame = context.maskOutline(fakeMask(6, 6, (x, y) => x === 0 || y === 0 || x === 5 || y === 5), { x: 0, y: 0, w: 6, h: 6 });
check('轮廓：空心方框有内外两圈', frame.closed, 2);
const frameCorners = frame.points.map(p => `${p[0]},${p[1]}`);
truthy('轮廓：空心方框的外圈经过画布四角', ['0,0', '6,0', '6,6', '0,6'].every(c => frameCorners.includes(c)), frameCorners.join(' '));
truthy('轮廓：空心方框的内圈经过空洞四角', ['1,1', '1,5', '5,5', '5,1'].every(c => frameCorners.includes(c)), frameCorners.join(' '));

const diagonal = context.maskOutline(fakeMask(4, 4, (x, y) => (x === 1 && y === 1) || (x === 2 && y === 2)), { x: 1, y: 1, w: 2, h: 2 });
check('轮廓：斜向相接的两块区域保持连通', diagonal.closed, 1);
check('轮廓：全空的蒙版没有轮廓', context.maskOutline(fakeMask(4, 4, () => false), { x: 0, y: 0, w: 4, h: 4 }), null);
check('轮廓：贴着画布边缘的区域也能闭合',
  context.maskOutline(fakeMask(3, 3, () => true), { x: 0, y: 0, w: 3, h: 3 }).closed, 1);

// ── 文字光标定位 ───────────────────────────────────────────────────────────
const LO = { align: 'left', width: 0, ls: 0, lines: [] };
const BOX = { x: 100, y: 50, w: 0, h: 0 };
const LINE = { text: '你好ab', start: 0, width: 60 };
check('光标：点击一行文字的最左边', context.textColAtX(fakeCtx, LO, BOX, LINE, 99), 0);
check('光标：点击第一个字的右半边', context.textColAtX(fakeCtx, LO, BOX, LINE, 115), 1);
check('光标：以字符中点为界', context.textColAtX(fakeCtx, LO, BOX, LINE, 129), 1);
check('光标：越过中点归到下一个字符', context.textColAtX(fakeCtx, LO, BOX, LINE, 131), 2);
check('光标：点击一行文字的最右边', context.textColAtX(fakeCtx, LO, BOX, LINE, 400), 4);
// 右对齐：行宽 60、右端在 160；x = 150 落在「a」与「b」的交界处
check('光标：右对齐的行从右端起算', context.textColAtX(fakeCtx, Object.assign({}, LO, { align: 'right', width: 60 }), BOX, LINE, 150), 3);
check('光标：右对齐时点击行的左端', context.textColAtX(fakeCtx, Object.assign({}, LO, { align: 'right', width: 60 }), BOX, LINE, 101), 0);
for (let col = 0; col <= LINE.text.length; col++) {
  const x = context.textCaretX(fakeCtx, LO, BOX, LINE, col);
  truthy(`光标：偏移 ${col} 的位置再换算回来仍是 ${col}`, context.textColAtX(fakeCtx, LO, BOX, LINE, x + 0.01) === col, `x = ${x}`);
}
check('光标：居中对齐时行的左端', context.textLineLeft(Object.assign({}, LO, { align: 'center', width: 200 }), BOX, LINE), 170);
check('光标：居中对齐的锚点', context.textAnchorX({ width: 200 }, BOX, 'center'), 200);

// ── 其它 ───────────────────────────────────────────────────────────────────
check('选词：英文单词', context.wordRangeAt('hello world', 7), [6, 11]);
check('选词：单词的最后一个字母', context.wordRangeAt('hello world', 4), [0, 5]);
check('选词：汉字一字一词', context.wordRangeAt('你好世界', 2), [2, 3]);
check('选词：空白', context.wordRangeAt('a   b', 2), [1, 4]);
check('选词：空字符串', context.wordRangeAt('', 0), [0, 0]);

const ab = context.frameAABB({ cx: 100, cy: 100, w: 40, h: 20, rot: Math.PI / 2 });
truthy('外框：旋转 90° 后的占位宽高互换', Math.abs(ab.w - 20) < 1e-6 && Math.abs(ab.h - 40) < 1e-6, JSON.stringify(ab));
const flat = context.frameAABB({ cx: 100, cy: 100, w: 40, h: 20, rot: 0 });
truthy('外框：未旋转时占位等于自身', flat.x === 80 && flat.y === 90 && flat.w === 40 && flat.h === 20, JSON.stringify(flat));

// ── 拖动途中的实时显示 ──────────────────────────────────────────────────────
// 画笔 / 橡皮擦和徒手套索曾经只在松手后才显示内容：它们在拖动途中没有刷新画面。
// 这类问题只在「鼠标还按着」时才看得出来，所以要直接检查拖动途中的代码路径。
truthy('实时显示：画笔每画一段都会请求重绘，笔迹在绘制途中就出现',
  /queueRender\(\)/.test(grab('stampSegment')), 'stampSegment 里没有调用 queueRender()');
truthy('实时显示：绘制途中的每一帧都会让笔迹追上停住的指针',
  /paintCatchUp\(paint\)/.test(grab('render')), 'render 里没有调用 paintCatchUp()');
{
  const start = html.indexOf(String.fromCharCode(10) + '      TOOL_IMPL.lasso = {');
  const end = html.indexOf('        move: function (s, p) {', start);
  truthy('实时显示：徒手套索拖动途中显示已经画出的路径',
    start !== -1 && end !== -1 && /draw: function/.test(html.slice(start, end)), '套索的拖动会话没有 draw 预览');
}

console.log(`image editor tools: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
