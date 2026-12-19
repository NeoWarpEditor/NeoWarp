/**
 * 图片编辑器 AI 助手的回归测试。
 *
 * 从 src-renderer/image-editor/index.html 中取出真实的纯逻辑函数，放进最小的桩环境里直接调用，验证：
 *   - 工具调用解析：合法 JSON、代码块包裹、尾随逗号、中文引号、字符串里的换行、参数写成字符串、
 *     参数平铺在顶层、工具名写成别名或大小写不一致、输出被截断、工具不存在
 *   - 换色算法：相近颜色被替换、深浅变体保留明暗、容差之外的像素不动、边缘平滑过渡
 *   - 高斯模糊：滑动窗口不再漂移，结果与逐像素直接计算一致
 *   - 请求失败分类：哪些错误值得自动重试、哪些属于对话超出上下文、HTTP 状态码如何翻译成提示
 *   - 看图能力识别：设置里的显式声明优先，其次是服务商默认值与个别模型的例外
 *   - 生图尺寸参数的校验
 *
 * 用法：node scripts/test-image-editor-ai.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = path.join(__dirname, '../src-renderer/image-editor/index.html');
const html = fs.readFileSync(HTML, 'utf8');
const NL = String.fromCharCode(10);

// ── 从内联脚本中取出源码 ───────────────────────────────────────────────────
function slice (startMarker, endMarker, label) {
  const start = html.indexOf(NL + startMarker);
  if (start === -1) throw new Error(`${label || startMarker} not found`);
  const end = html.indexOf(NL + endMarker, start + 1);
  if (end === -1) throw new Error(`end of ${label || startMarker} not found`);
  return html.slice(start + 1, end + 1 + endMarker.length);
}
const grabFunction = name => slice(`      function ${name} (`, '      }', `function ${name}`);
const grabObject = name => slice(`      var ${name} = {`, '      };', `var ${name}`);
function grabLine (name) {
  const re = new RegExp('\\n      var ' + name + ' = [^\\n]*');
  const m = re.exec(html);
  if (!m) throw new Error(`var ${name} not found`);
  return m[0].slice(1);
}

const FUNCTIONS = ['clamp', 'round2', 'aiTryJson', 'aiFixControlChars', 'aiRepairJson', 'aiStripFence', 'aiCanonicalTool', 'aiSuggestTools',
  'aiParseToolCalls', 'aiVisibleText', 'aiErrorDetail', 'aiHttpMessage', 'aiIsTransientError', 'aiIsContextOverflowError',
  'aiTrimHistory', 'aiImageSize', 'aiModelId', 'aiModelSupportsVision', 'aiVignette', 'aiTemperature', 'aiSepia',
  'aiReplaceColor', 'aiRunEffect', 'aiGradientColor', 'aiParseColor', 'aiRequireColor', 'boxBlur'];
const OBJECTS = ['AI_PROVIDERS', 'AI_TOOL_LABELS', 'AI_NAMED_COLORS', 'AI_TOOL_ALIASES', 'AI_EFFECTS'];
const LINES = ['AI_EFFECT_NAMES', 'AI_DEFAULT_IMAGE_MODELS', 'AI_CONTEXT_OVERFLOW_RE', 'AI_CONTEXT_OVERFLOW_EXCLUDE_RE', 'AI_RETRY_DELAYS'];
const source = [...FUNCTIONS.map(grabFunction), ...OBJECTS.map(grabObject), ...LINES.map(grabLine)].join(NL);

// ── 桩环境 ─────────────────────────────────────────────────────────────────
// AI_TOOLS 的真实实现依赖画布，这里只需要它的工具名集合（取自界面名称表）
const toolNames = [...grabObject('AI_TOOL_LABELS').matchAll(/^ {8}([a-z_]+):/gm)].map(m => m[1]);
const context = vm.createContext({
  IS_ZH: true,
  ai: { history: [] },
  AI_TOOLS: toolNames.reduce((acc, name) => { acc[name] = () => {}; return acc; }, {})
});
vm.runInContext(source, context, { filename: 'image-editor-ai.js' });
const M = name => context[name];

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
    console.error(`FAIL ${label}${detail === undefined ? '' : `\n  ${detail}`}`);
  }
}

// ── 工具调用解析 ───────────────────────────────────────────────────────────
const wrap = inner => `<neowarp-image-tool>${inner}</neowarp-image-tool>`;
const callsOf = text => M('aiParseToolCalls')(text).map(c => ({ tool: c.tool, args: c.args, parseError: !!c.parseError, unknown: !!c.unknown }));
const parsed = text => JSON.stringify({ tool: 'add_text', args: { text: text } });

check('解析：合法的调用', callsOf('好的。' + wrap(parsed('你好')) + ' 完成'), [{ tool: 'add_text', args: { text: '你好' }, parseError: false, unknown: false }]);
check('解析：一次输出里的多个调用按顺序取出', callsOf(wrap(parsed('一')) + wrap(parsed('二'))).map(c => c.args.text), ['一', '二']);
check('解析：调用被放进 Markdown 代码块', callsOf(wrap('```json\n' + parsed('代码块') + '\n```'))[0].args.text, '代码块');
check('解析：尾随逗号', callsOf(wrap('{"tool":"add_text","args":{"text":"尾随逗号",}}'))[0].args.text, '尾随逗号');
check('解析：字符串里直接出现的换行', callsOf(wrap('{"tool":"add_text","args":{"text":"第一行\n第二行"}}'))[0].args.text, '第一行 第二行');
check('解析：拿中文引号当引号用', callsOf(wrap('{"tool":"add_text","args":{"text":"中文引号"}}'))[0].args.text, '中文引号');
check('解析：文字内容里的中文引号保持原样', callsOf(wrap(parsed('他说“你好”')))[0].args.text, '他说“你好”');
check('解析：参数写成了字符串', callsOf(wrap('{"tool":"add_text","args":"{\\"text\\":\\"字符串参数\\"}"}'))[0].args.text, '字符串参数');
check('解析：参数平铺在顶层（没有 args）', callsOf(wrap('{"tool":"add_text","text":"平铺参数","size":30}'))[0].args, { text: '平铺参数', size: 30 });
check('解析：OpenAI 风格的 function / arguments 写法', callsOf(wrap('{"function":{"name":"add_text","arguments":"{}"}}'))[0].tool, 'add_text');
check('解析：前后混入了说明文字', callsOf(wrap('根据你的要求：{"tool":"add_text","args":{"text":"带说明"}} 请执行'))[0].args.text, '带说明');
check('解析：输出被截断、没有结束标签', callsOf(wrap('{"tool":"add_text","args":{"text":"截断')).map(c => [c.parseError, c.tool]), [[true, null]]);
check('解析：JSON 不完整时记为解析失败，不会误当成别的调用', callsOf(wrap('{"tool":"add_text","args":{"text":"坏的"')).map(c => c.parseError), [true]);
check('解析：缺少 tool 字段', callsOf(wrap('{"args":{"text":"没有工具名"}}')).map(c => c.parseError), [true]);
check('解析：不存在的工具名记为 unknown', callsOf(wrap('{"tool":"blurfy","args":{}}')).map(c => [c.unknown, c.tool]), [[true, 'blurfy']]);
check('解析：工具名 addText 自动归一为 add_text', callsOf(wrap('{"tool":"addText","args":{"text":"驼峰"}}'))[0].tool, 'add_text');
check('解析：工具名大小写与空格差异（Add Text）也能识别', callsOf(wrap('{"tool":"Add Text","args":{"text":"空格"}}'))[0].tool, 'add_text');
check('解析：别名 crop 对应 crop_canvas', callsOf(wrap('{"tool":"crop","args":{"x":0}}'))[0].tool, 'crop_canvas');
check('解析：模型把效果名写成了工具名，自动换成 apply_effect 并补上 effect 参数', callsOf(wrap('{"tool":"Blur","args":{"amount":2}}'))[0], { tool: 'apply_effect', args: { amount: 2, effect: 'blur' }, parseError: false, unknown: false });
check('解析：不写参数时是一个空对象', callsOf(wrap('{"tool":"get_document_info"}'))[0].args, {});
check('解析：没有调用时返回空数组', callsOf('这只是一个回答，没有工具调用。'), []);
check('解析：正文里去掉调用块', M('aiVisibleText')('说明文字' + wrap(parsed('x')) + ' 结尾'), '说明文字 结尾');

// ── 工具名归一与提示 ───────────────────────────────────────────────────────
check('工具名：合法名原样返回', M('aiCanonicalTool')('add_shape'), 'add_shape');
check('工具名：效果名对应 apply_effect', M('aiCanonicalTool')('vignette'), 'apply_effect');
check('工具名：带冗余后缀的写法', M('aiCanonicalTool')('add_text_layer'), 'add_text');
check('工具名：完全不相关的名字返回 null', M('aiCanonicalTool')('order-pizza'), null);
const suggest = M('aiSuggestTools')('addtxt');
truthy('工具名提示：写错的名字给出相近的工具', suggest.includes('add_text'), suggest.join(','));
check('工具名提示：没有相近的工具时返回空数组', M('aiSuggestTools')('zzzzzz'), []);

// ── JSON 修复 ──────────────────────────────────────────────────────────────
check('修复：数组里的尾随逗号', M('aiRepairJson')('{"points":[[1,2],[3,4],]}'), { points: [[1, 2], [3, 4]] });
check('修复：嵌套的尾随逗号', M('aiRepairJson')('{"a":{"b":1,},"c":[2,],}'), { a: { b: 1 }, c: [2] });
check('修复：彻底无法修复时返回 null', M('aiRepairJson')('{"a":'), null);
check('修复：不是对象时返回 null', M('aiRepairJson')('123'), null);
check('修复：空字符串返回 null', M('aiRepairJson')('   '), null);

// ── 换色 ───────────────────────────────────────────────────────────────────
/** 生成一行像素：每项为 [r,g,b] */
function image (pixels) {
  const data = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach((p, i) => { data[i * 4] = p[0]; data[i * 4 + 1] = p[1]; data[i * 4 + 2] = p[2]; data[i * 4 + 3] = 255; });
  return data;
}
const at = (data, i) => [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
const replace = (pixels, from, to, tolerance, strength) => {
  const data = image(pixels);
  const count = M('aiReplaceColor')(data, from, to, tolerance, strength === undefined ? 1 : strength);
  return { pixels: Array.from({ length: pixels.length }, (_, i) => at(data, i)), count: count };
};
const RED = { r: 255, g: 0, b: 0 }, DARK_RED = { r: 128, g: 0, b: 0 }, BLUE = { r: 0, g: 0, b: 255 };
let out = replace([[255, 0, 0], [255, 255, 255], [0, 255, 0]], RED, BLUE, 60);
check('换色：只替换与目标颜色相近的像素', out.pixels, [[0, 0, 255], [255, 255, 255], [0, 255, 0]]);
check('换色：返回受影响的像素数', out.count, 1);
out = replace([[255, 0, 0], [128, 0, 0], [64, 0, 0]], RED, BLUE, 280);
truthy('换色：同一颜色的深浅变体都被替换，并且深色换色后仍然更深',
  out.pixels[0].join() === '0,0,255' && Math.abs(out.pixels[1][2] - 128) <= 1 && out.pixels[1][0] === 0 && Math.abs(out.pixels[2][2] - 64) <= 1 && out.pixels[2][0] === 0 && out.count === 3,
  JSON.stringify(out.pixels));
out = replace([[255, 0, 0], [255, 255, 255]], RED, BLUE, 200);
check('换色：容差之外的像素保持不变', out.pixels[1], [255, 255, 255]);
out = replace([[255, 100, 100]], RED, BLUE, 150);
truthy('换色：接近容差边界的像素只做部分替换（边缘平滑过渡）', out.pixels[0][2] > 60 && out.pixels[0][2] < 200 && out.pixels[0][0] > 60, JSON.stringify(out.pixels[0]));
out = replace([[255, 0, 0]], RED, BLUE, 60, 0.5);
check('换色：strength 控制替换的程度（一半替换时是红色与蓝色的混合）', out.pixels[0], [128, 0, 128]);
out = replace([[10, 200, 10], [255, 0, 0]], { r: 10, g: 200, b: 10 }, { r: 0, g: 0, b: 0 }, 60);
check('换色：目标色是纯黑时一律变成黑色', out.pixels, [[0, 0, 0], [255, 0, 0]]);
const transparent = image([[255, 0, 0]]);
transparent[3] = 0;
M('aiReplaceColor')(transparent, RED, BLUE, 60, 1);
check('换色：完全透明的像素不会被改动', Array.from(transparent), [255, 0, 0, 0]);

// ── 高斯模糊 ───────────────────────────────────────────────────────────────
/** 逐像素直接计算的盒式模糊，作为对照 */
function referenceBlur (width, height, pixels, radius) {
  let current = pixels.map(p => [...p, 255]);
  const passes = 3;
  for (let pass = 0; pass < passes; pass++) {
    for (const horizontal of [true, false]) {
      const next = current.map(p => p.slice());
      const outer = horizontal ? height : width;
      const inner = horizontal ? width : height;
      for (let a = 0; a < outer; a++) {
        for (let b = 0; b < inner; b++) {
          const sum = [0, 0, 0, 0];
          let count = 0;
          for (let d = -radius; d <= radius; d++) {
            const pos = b + d;
            if (pos < 0 || pos >= inner) continue;
            const p = current[horizontal ? a * inner + pos : pos * outer + a];
            for (let c = 0; c < 4; c++) sum[c] += p[c];
            count++;
          }
          const target = next[horizontal ? a * inner + b : b * outer + a];
          for (let c = 0; c < 4; c++) target[c] = sum[c] / count;
        }
      }
      current = next;
    }
  }
  return current;
}
{
  const w = 36, h = 12;
  const pixels = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) pixels.push(x < w / 2 ? [0, 0, 0] : [255, 255, 255]);
  const img = { width: w, height: h, data: image(pixels) };
  M('boxBlur')(img, 3);
  const reference = referenceBlur(w, h, pixels, 3);
  let worst = 0;
  let farLeft = 255;
  let farRight = 0;
  for (let i = 0; i < pixels.length; i++) {
    worst = Math.max(worst, Math.abs(img.data[i * 4] - reference[i][0]));
    if (i % w < 6) farLeft = Math.min(farLeft, img.data[i * 4]);
    if (i % w >= w - 6) farRight = Math.max(farRight, img.data[i * 4]);
  }
  truthy('模糊：结果与逐像素直接计算一致（最大误差不超过 1）', worst <= 1, `max error ${worst}`);
  truthy('模糊：离交界处较远的黑色一侧保持黑色', farLeft <= 1, `far left = ${farLeft}`);
  truthy('模糊：离交界处较远的白色一侧保持白色（原算法在这里会变成暗灰色）', farRight >= 254, `far right = ${farRight}`);
  truthy('模糊：交界处的像素变成灰色', pixels.length && Array.from(img.data).filter((v, i) => i % 4 === 0 && v > 40 && v < 215).length > 0, '');
  const uniform = { width: 5, height: 5, data: image(Array.from({ length: 25 }, () => [90, 120, 150])) };
  M('boxBlur')(uniform, 4);
  check('模糊：纯色区域模糊后颜色不变', at(uniform.data, 12), [90, 120, 150]);
}

// ── 像素效果 ───────────────────────────────────────────────────────────────
{
  const white = Array.from({ length: 25 }, () => [255, 255, 255]);
  const img = { width: 5, height: 5, data: image(white) };
  M('aiVignette')(img, 0.6);
  truthy('暗角：四角变暗，中心基本不变', at(img.data, 0)[0] < 200 && at(img.data, 12)[0] === 255, at(img.data, 0).join(',') + ' / ' + at(img.data, 12).join(','));
  const warm = { width: 1, height: 1, data: image([[128, 128, 128]]) };
  M('aiTemperature')(warm, 20);
  check('暖调：红色增多、蓝色减少', at(warm.data, 0), [148, 128, 108]);
  const sepia = { width: 1, height: 1, data: image([[128, 128, 128]]) };
  M('aiSepia')(sepia, 1);
  truthy('棕褐色：结果偏黄', at(sepia.data, 0)[0] > at(sepia.data, 0)[2], JSON.stringify(at(sepia.data, 0)));
}

// ── 请求失败的分类 ─────────────────────────────────────────────────────────
const errWith = props => Object.assign(new Error('x'), props);
check('重试判断：5xx 属于暂时性故障', M('aiIsTransientError')(errWith({ status: 503 })), true);
check('重试判断：429 限流属于暂时性故障', M('aiIsTransientError')(errWith({ status: 429 })), true);
check('重试判断：408 超时属于暂时性故障', M('aiIsTransientError')(errWith({ status: 408 })), true);
check('重试判断：没有状态码（网络错误）按暂时性处理', M('aiIsTransientError')(new TypeError('Failed to fetch')), true);
check('重试判断：401 密钥无效不重试', M('aiIsTransientError')(errWith({ status: 401, noRetry: true })), false);
check('重试判断：400 请求被拒绝不重试', M('aiIsTransientError')(errWith({ status: 400, noRetry: true })), false);
check('重试判断：用户主动停止不属于故障', M('aiIsTransientError')(errWith({ name: 'AbortError' })), false);
check('重试判断：标明不重试的错误不重试', M('aiIsTransientError')(errWith({ noRetry: true })), false);

const overflow = message => M('aiIsContextOverflowError')(new Error(message));
check('上下文过长：识别 OpenAI 的说法', overflow("This model's maximum context length is 8192 tokens. However, your messages resulted in 12000 tokens"), true);
check('上下文过长：识别另一种常见说法', overflow('prompt is too long: 250000 tokens > 200000 maximum'), true);
check('上下文过长：识别中文说法', overflow('输入 token 超出上下文长度限制'), true);
check('上下文过长：限流报错不会被误判', overflow('Rate limit reached for gpt-5.4: requests per min'), false);
check('上下文过长：余额不足不会被误判', overflow('Insufficient quota / 余额不足'), false);
check('上下文过长：输出长度超限不会被误判', overflow('max_tokens is too large: 500000 > 128000'), false);
check('上下文过长：普通参数错误不会被误判', overflow('Invalid value for parameter temperature'), false);

context.ai.history = [1, 2, 3, 4, 5, 6].map(n => ({ role: 'user', content: String(n) }));
check('精简对话：丢弃较早的一半', [M('aiTrimHistory')(), context.ai.history.map(m => m.content)], [true, ['4', '5', '6']]);
check('精简对话：可以继续精简', [M('aiTrimHistory')(), context.ai.history.length], [true, 1]);
check('精简对话：已经没有可丢弃的内容时返回 false', [M('aiTrimHistory')(), context.ai.history.length], [false, 1]);

const http = (status, detail) => M('aiHttpMessage')(status, detail);
check('错误提示：401 说明密钥无效并提示去哪里检查，同时保留服务端说明', http(401, 'Incorrect API key provided'), 'API Key 无效或没有权限（401），请到「设置 → AI 模型」检查 — Incorrect API key provided');
truthy('错误提示：404 提示检查模型名与接口地址', /接口地址或模型名不正确（404）/.test(http(404, '')), http(404, ''));
truthy('错误提示：429 说明是限流或额度', /限流|额度/.test(http(429, '')), http(429, ''));
truthy('错误提示：5xx 说明服务暂时不可用并带上状态码', /模型服务暂时不可用（502）/.test(http(502, '')), http(502, ''));
truthy('错误提示：对话接口的 400 与生图接口的 400 说明不同', /不支持发送的参数或图片/.test(http(400, '')) && /生图模型不支持给出的参数/.test(M('aiHttpMessage')(400, '', true)), http(400, ''));
check('错误提示：没有说明文字时不带多余的破折号', http(500, '   '), '模型服务暂时不可用（500）');
check('错误详情：从 JSON 里取出 message', M('aiErrorDetail')('{"error":{"message":"invalid size","code":"bad"}}'), 'invalid size');
check('错误详情：不是 JSON 时原样返回', M('aiErrorDetail')('  plain text error  '), 'plain text error');
check('错误详情：空内容返回空字符串', M('aiErrorDetail')(''), '');

// ── 看图能力识别 ───────────────────────────────────────────────────────────
const vision = cfg => M('aiModelSupportsVision')(cfg);
check('看图识别：设置里的显式声明优先（关闭）', vision({ provider: 'openai', model: 'gpt-5.4', supportsVision: false }), false);
check('看图识别：设置里的显式声明优先（开启）', vision({ provider: 'huaweipangu', model: 'pangu-2.0-pro', supportsVision: true }), true);
check('看图识别：内置目录里支持看图的模型自动开启', vision({ provider: 'glm', model: 'glm-5.4' }), true);
check('看图识别：目录里标明不支持看图的模型不会被误判', vision({ provider: 'glm', model: 'glm-5.3' }), false);
check('看图识别：默认不支持看图的服务商保持关闭', vision({ provider: 'huaweipangu', model: 'pangu-2.0-pro' }), false);
check('看图识别：自定义模型名里带 vl 时推测为支持', vision({ provider: 'custom', customModelId: 'qwen-vl-plus' }), true);
check('看图识别：自定义模型名里看不出能力时不自动开启', vision({ provider: 'custom', customModelId: 'my-model' }), false);
check('看图识别：没有配置时返回 false', vision(null), false);
check('模型 ID：自定义渠道使用用户填写的模型名', M('aiModelId')({ provider: 'custom', customModelId: 'my-model', model: 'ignored' }), 'my-model');
check('模型 ID：内置渠道未指定模型时使用默认模型', M('aiModelId')({ provider: 'openai' }), M('AI_PROVIDERS').openai.defaultModel);

// ── 生图尺寸 ───────────────────────────────────────────────────────────────
const size = (model, preferred) => M('aiImageSize')(model, preferred);
check('生图尺寸：gpt-image 系列的横版尺寸', size('gpt-image-1', 'landscape'), { ok: true, value: '1536x1024' });
check('生图尺寸：其他模型的竖版尺寸', size('dall-e-3', 'portrait'), { ok: true, value: '1024x1792' });
check('生图尺寸：未指定时为正方形', size('gpt-image-1', undefined), { ok: true, value: '1024x1024' });
check('生图尺寸：具体写出的尺寸原样使用', size('any-model', '768X768'), { ok: true, value: '768x768' });
check('生图尺寸：写错的尺寸会被标出', size('any-model', '12345x1').ok, false);
check('生图尺寸：写错的方向名会被标出', size('any-model', 'diagonal').ok, false);
check('生图尺寸：OpenAI 自带默认的生图模型', M('AI_DEFAULT_IMAGE_MODELS').openai, 'gpt-image-2.6-sunburst');

// ── 渐变端点的颜色 ─────────────────────────────────────────────────────────
check('渐变颜色：transparent 用 null 表示', [M('aiGradientColor')('transparent', '#000000'), M('aiGradientColor')('TRANSPARENT', '#000000'), M('aiGradientColor')('none', '#000000')], [null, null, null]);
check('渐变颜色：未给出时使用默认颜色', M('aiGradientColor')(undefined, '#123456'), '#123456');
check('渐变颜色：颜色名也能识别', M('aiGradientColor')('red', '#000000'), '#ff0000');
truthy('渐变颜色：无法识别的颜色会报错', (() => { try { M('aiGradientColor')('not-a-color', '#000'); return false; } catch (e) { return /无法识别/.test(e.message); } })(), '');

// ── 效果与工具清单的一致性 ─────────────────────────────────────────────────
const effectIds = Object.keys(M('AI_EFFECTS'));
check('效果清单：提示词里列出的效果都已实现', ['blur', 'sharpen', 'mosaic', 'noise', 'emboss', 'edges', 'posterize', 'threshold', 'sepia', 'grayscale', 'invert', 'vignette', 'warm', 'cool', 'vintage'].filter(id => !effectIds.includes(id)), []);
check('效果清单：可以直接当作工具名使用的效果都在清单里', M('AI_EFFECT_NAMES').filter(id => !effectIds.includes(id)), []);
check('工具清单：别名指向的工具都必须存在', Object.values(M('AI_TOOL_ALIASES')).filter(name => name !== 'apply_effect' && !toolNames.includes(name)), []);
truthy('工具清单：包含本轮新增的工具', ['apply_effect', 'align_layers', 'draw_gradient', 'fill_region', 'replace_color', 'resize_image', 'resize_canvas', 'rotate_canvas', 'flip_canvas', 'merge_down', 'rasterize_layer', 'inspect_region', 'generate_image'].every(name => toolNames.includes(name)), toolNames.join(','));

console.log(`image editor ai: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
