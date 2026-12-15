/**
 * 从 scratch-blocks / scratch-vm 生成 OPCODE_SCHEMA。
 *
 * DSL 是位置式的：一行 `data_addtolist "x" @list` 里的 token 按下标落到 schema
 * 声明的槽位上。所以槽位的顺序、名称、以及"字段还是输入"必须与 scratch-blocks
 * 的 args0 完全一致，否则值会被写进相邻参数，且没有任何报错。
 *
 * 手写这张表容易随上游变动而失配，故改为生成：
 *   node scripts/gen-opcode-schema.js           # 打印，供人工核对
 *   node scripts/gen-opcode-schema.js --write   # 写入 desktop-hoc.jsx（保持文件原有的换行符）
 *   node scripts/gen-opcode-schema.js --check   # 与源码里的表比对，不一致则非零退出
 *
 * 每个参数除了名称和种类，还带有：
 *   default — 从积木区拖出这块积木时该参数的默认值（工具箱里影子积木的取值）。
 *     DSL 省略某个参数时填入它，和用户拖出积木时的表现一致。以前省略的参数会
 *     留下空槽：control_repeat 不写次数时，循环体一次都不会执行。
 *   options — 固定选项下拉框的全部合法取值。校验器据此拒绝 Scratch 会静默忽略的值。
 * 积木层面另有 hat: true，标记只能写在脚本第一行的 hat 积木。
 *
 * 数据来源：
 *   - 参数顺序/名称/类型：node_modules/scratch-blocks/blocks_vertical/*.js 的 args0
 *   - 影子块类型与默认值：同目录的 toolbox XML 片段 + scratch-gui 的 make-toolbox-xml.js
 *     + core/data_category.js（变量/列表分类是动态生成的，XML 里查不到）
 *   - 固定下拉选项：scripts/lib/dropdown-options.js（与系统提示词的积木词典共用）
 *   - 画笔扩展：scratch-vm/src/extensions/scratch3_pen
 */
const fs = require('fs');
const path = require('path');
const { loadFixedDropdownOptions } = require('./lib/dropdown-options');

const ROOT = path.resolve(__dirname, '..');
const BLOCKS_DIR = path.join(ROOT, 'node_modules/scratch-blocks/blocks_vertical');
const GUI_TOOLBOX = path.join(ROOT, 'node_modules/scratch-gui/src/lib/make-toolbox-xml.js');
const TARGET_FILE = path.join(ROOT, 'src-renderer-webpack/editor/gui/desktop-hoc.jsx');

/** 原始值影子块 -> 它承载值的字段名。这类影子只存字面量，不是菜单。 */
const PRIMITIVE_SHADOWS = {
  math_number: 'NUM',
  math_integer: 'NUM',
  math_whole_number: 'NUM',
  math_positive_number: 'NUM',
  math_angle: 'NUM',
  text: 'TEXT',
  colour_picker: 'COLOUR',
  note: 'NOTE',
  matrix: 'MATRIX'
};

const FIELD_TYPES = new Set([
  'field_dropdown', 'field_variable', 'field_variable_getter', 'field_colour_slider',
  'field_note', 'field_angle', 'field_number', 'field_matrix', 'field_numberdropdown',
  'field_input_removable', 'field_label_serializable'
]);

/** 纯菜单块本身不该进 DSL（它们只作为别人的影子出现） */
const MENU_ONLY = new Set([
  'motion_goto_menu', 'motion_glideto_menu', 'motion_pointtowards_menu',
  'looks_costume', 'looks_backdrops', 'sound_sounds_menu', 'event_broadcast_menu',
  'sensing_touchingobjectmenu', 'sensing_distancetomenu', 'sensing_keyoptions',
  'sensing_of_object_menu', 'control_create_clone_of_menu', 'data_variable',
  'data_listcontents'
]);

/** 过时/内部/尚未支持的块 */
const SKIP = /^(extension_|argument_editor_|procedures_|motion_align_scene|motion_scroll|motion_[xy]scroll|data_listindex|looks_hideallsprites|sensing_loud$|sensing_online|sensing_userid|event_whentouchingobject|event_touchingobjectmenu)/;

/** 无参数块：scratch-blocks 里用 appendField 而非 args0，正则扫不到 */
const ZERO_ARG = [
  'control_clear_counter', 'control_delete_this_clone', 'control_get_counter',
  'control_incr_counter', 'control_start_as_clone', 'event_whenflagclicked',
  'event_whenstageclicked', 'event_whenthisspriteclicked', 'looks_cleargraphiceffects',
  'looks_hide', 'looks_nextbackdrop', 'looks_nextcostume', 'looks_show', 'looks_size',
  'motion_direction', 'motion_ifonedgebounce', 'motion_xposition', 'motion_yposition',
  'sensing_answer', 'sensing_dayssince2000', 'sensing_loudness', 'sensing_mousedown',
  'sensing_mousex', 'sensing_mousey', 'sensing_resettimer', 'sensing_timer',
  'sensing_username', 'sound_cleareffects', 'sound_stopallsounds', 'sound_volume',
  'pen_clear', 'pen_stamp', 'pen_penDown', 'pen_penUp'
];

/**
 * 无法从 args0 正则得到的条目。
 * control_stop 用 appendField 挂下拉（substack 可选：单独 "all" 合法 → optionalBody）；
 * argument_reporter_* 用 init 里的 appendDummyInput 声明字段，args0 扫不出来；
 * control_all_at_once 的 substack 在 args1；
 * 画笔扩展的块由 scratch-vm 在运行时注册，没有 blocks_vertical 定义。
 */
const MANUAL = {
  control_stop: { args: [{ name: 'STOP_OPTION', kind: 'field' }], substack: true, optionalBody: true },
  argument_reporter_boolean: { args: [{ name: 'VALUE', kind: 'field' }] },
  argument_reporter_string_number: { args: [{ name: 'VALUE', kind: 'field' }] },
  control_all_at_once: { args: [], substack: true },
  looks_switchbackdroptoandwait: {
    args: [{ name: 'BACKDROP', kind: 'menu', shadow: 'looks_backdrops', menuField: 'BACKDROP' }]
  },
  pen_setPenColorToColor: { args: [{ name: 'COLOR', kind: 'input', shadow: 'colour_picker' }] },
  pen_changePenColorParamBy: {
    args: [
      { name: 'COLOR_PARAM', kind: 'menu', shadow: 'pen_menu_colorParam', menuField: 'colorParam' },
      { name: 'VALUE', kind: 'input', shadow: 'math_number' }
    ]
  },
  pen_setPenColorParamTo: {
    args: [
      { name: 'COLOR_PARAM', kind: 'menu', shadow: 'pen_menu_colorParam', menuField: 'colorParam' },
      { name: 'VALUE', kind: 'input', shadow: 'math_number' }
    ]
  },
  pen_changePenSizeBy: { args: [{ name: 'SIZE', kind: 'input', shadow: 'math_number' }] },
  pen_setPenSizeTo: { args: [{ name: 'SIZE', kind: 'input', shadow: 'math_number' }] }
};

/**
 * 变量/列表/说话类块的默认影子取自 core/data_category.js 的 addBlock 调用与
 * scratch-blocks 的官方默认值——这些分类的 toolbox 是运行时拼的，XML 里没有。
 */
const DYNAMIC_SHADOWS = {
  data_setvariableto: { VALUE: 'text' },
  data_changevariableby: { VALUE: 'math_number' },
  data_addtolist: { ITEM: 'text' },
  data_deleteoflist: { INDEX: 'math_integer' },
  data_insertatlist: { INDEX: 'math_integer', ITEM: 'text' },
  data_replaceitemoflist: { INDEX: 'math_integer', ITEM: 'text' },
  data_itemoflist: { INDEX: 'math_integer' },
  data_itemnumoflist: { ITEM: 'text' },
  data_listcontainsitem: { ITEM: 'text' },
  looks_say: { MESSAGE: 'text' },
  looks_sayforsecs: { MESSAGE: 'text', SECS: 'math_number' },
  looks_think: { MESSAGE: 'text' },
  looks_thinkforsecs: { MESSAGE: 'text', SECS: 'math_number' },
  sensing_askandwait: { QUESTION: 'text' },
  control_for_each: { VALUE: 'math_whole_number' },
  looks_changestretchby: { CHANGE: 'math_number' },
  looks_setstretchto: { STRETCH: 'math_number' }
};

/**
 * 工具箱 XML 里查不到默认值的参数。取值与 Scratch 积木区一致：
 * 变量/列表类来自 core/data_category.js，画笔类来自 scratch3_pen 的 defaultValue，
 * TurboWarp 新增块来自 make-toolbox-xml.js。工具箱里用 `${变量}` 写默认文本的块
 * （如 looks_say 的 "Hello!"）解析不出真实值，也列在这里。
 */
const MANUAL_DEFAULTS = {
  data_setvariableto: { VALUE: 0 },
  data_changevariableby: { VALUE: 1 },
  data_addtolist: { ITEM: 'thing' },
  data_deleteoflist: { INDEX: 1 },
  data_insertatlist: { INDEX: 1, ITEM: 'thing' },
  data_replaceitemoflist: { INDEX: 1, ITEM: 'thing' },
  data_itemoflist: { INDEX: 1 },
  data_itemnumoflist: { ITEM: 'thing' },
  data_listcontainsitem: { ITEM: 'thing' },
  looks_say: { MESSAGE: 'Hello!' },
  looks_sayforsecs: { MESSAGE: 'Hello!', SECS: 2 },
  looks_think: { MESSAGE: 'Hmm...' },
  looks_thinkforsecs: { MESSAGE: 'Hmm...', SECS: 2 },
  sensing_askandwait: { QUESTION: "What's your name?" },
  control_for_each: { VALUE: 10 },
  looks_changestretchby: { CHANGE: 10 },
  looks_setstretchto: { STRETCH: 100 },
  pen_changePenColorParamBy: { COLOR_PARAM: 'color', VALUE: 10 },
  pen_setPenColorParamTo: { COLOR_PARAM: 'color', VALUE: 50 },
  pen_changePenSizeBy: { SIZE: 1 },
  pen_setPenSizeTo: { SIZE: 1 }
};

function readBlocksSources () {
  return fs.readdirSync(BLOCKS_DIR)
    .filter(f => f.endsWith('.js'))
    .map(f => fs.readFileSync(path.join(BLOCKS_DIR, f), 'utf8'));
}

/** 解析 args0：{opcode: [{type, name, bool}]} */
function parseArgSpecs (sources) {
  const spec = {};
  const blockRe = /Blockly\.Blocks\['([a-zA-Z0-9_]+)'\]\s*=\s*\{([\s\S]*?)\n\};/g;
  const argRe = /\{[^{}]*?["']type["']:\s*["']([a-z_]+)["'][^{}]*?["']name["']:\s*["']([A-Z_0-9]+)["']([^{}]*?)\}/g;
  for (const src of sources) {
    let block;
    while ((block = blockRe.exec(src)) !== null) {
      const [, opcode, body] = block;
      const args = [];
      let arg;
      argRe.lastIndex = 0;
      while ((arg = argRe.exec(body)) !== null) {
        args.push({
          type: arg[1],
          name: arg[2],
          bool: /["']check["']:\s*["']Boolean["']/.test(arg[3])
        });
      }
      if (args.length) spec[opcode] = args;
    }
  }
  return spec;
}

/** 从 toolbox XML 片段里抓 <value name=X><shadow type=Y> 配对 */
function parseShadows (text, joined) {
  const map = {};
  const chunks = text.split(joined ? /'<block type="/ : /<block type="/).slice(1);
  const valueRe = joined
    ? /<value name="([A-Z_0-9]+)">'\s*\+\s*'<shadow(?: id="[^"]*")? type="([a-zA-Z_0-9]+)"/g
    : /<value name="([A-Z_0-9]+)">\s*<shadow(?: id="[^"]*")? type="([a-zA-Z_0-9]+)"/g;
  for (const chunk of chunks) {
    const opcode = chunk.slice(0, chunk.indexOf('"'));
    let m;
    valueRe.lastIndex = 0;
    while ((m = valueRe.exec(chunk)) !== null) {
      if (!map[opcode]) map[opcode] = {};
      if (!map[opcode][m[1]]) map[opcode][m[1]] = m[2];
    }
  }
  return map;
}

const decodeEntities = text => String(text)
  .replace(/&#39;/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');

/** 工具箱里写的值：整数和小数还原成数字，其余保持字符串 */
function toolboxLiteral (raw) {
  const text = decodeEntities(raw).trim();
  return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text;
}

/** 把 blocks_vertical 里用字符串拼接写成的 XML 片段拼回完整 XML，再并上 scratch-gui 的工具箱 */
function toolboxXml (sources) {
  const vertical = sources.join('\n').replace(/'\s*\+\s*'/g, '');
  const gui = fs.existsSync(GUI_TOOLBOX) ? fs.readFileSync(GUI_TOOLBOX, 'utf8') : '';
  return vertical + '\n' + gui;
}

function splitBlockChunks (xml) {
  return xml.split(/<block type="/).slice(1).map(chunk => ({
    opcode: chunk.slice(0, chunk.indexOf('"')),
    chunk
  }));
}

/** <value name=X><shadow ...><field name=F>V</field> → {opcode: {X: V}} */
function parseShadowDefaults (xml) {
  const map = {};
  const re = /<value name="([A-Z_0-9]+)">\s*<shadow(?: id="[^"]*")? type="[a-zA-Z_0-9]+"[^>]*>\s*<field name="[A-Za-z_0-9]+">([\s\S]*?)<\/field>/g;
  for (const { opcode, chunk } of splitBlockChunks(xml)) {
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(chunk)) !== null) {
      const value = toolboxLiteral(m[2]);
      // `${hello}` 这类模板占位符不是真实默认值
      if (typeof value === 'string' && value.indexOf('${') !== -1) continue;
      if (!map[opcode]) map[opcode] = {};
      if (map[opcode][m[1]] === undefined) map[opcode][m[1]] = value;
    }
  }
  return map;
}

/** 积木自身的下拉字段：<block type=X><field name=F>V</field> */
function parseFieldDefaults (xml) {
  const map = {};
  const fieldRe = /<field name="([A-Za-z_0-9]+)">([\s\S]*?)<\/field>/g;
  for (const { opcode, chunk } of splitBlockChunks(xml)) {
    // 只看积木自己的字段：遇到第一个嵌套的 value / statement / block 或自闭合标签为止
    const top = chunk.split(/<block type=|<value name=|<statement name=|\/>/)[0];
    let m;
    fieldRe.lastIndex = 0;
    while ((m = fieldRe.exec(top)) !== null) {
      const value = toolboxLiteral(m[2]);
      if (typeof value === 'string' && value.indexOf('${') !== -1) continue;
      if (!map[opcode]) map[opcode] = {};
      if (map[opcode][m[1]] === undefined) map[opcode][m[1]] = value;
    }
  }
  return map;
}

function build () {
  const sources = readBlocksSources();
  const spec = parseArgSpecs(sources);
  const toolboxShadows = parseShadows(sources.join('\n'), true);
  const guiShadows = fs.existsSync(GUI_TOOLBOX)
    ? parseShadows(fs.readFileSync(GUI_TOOLBOX, 'utf8'), false)
    : {};
  const xml = toolboxXml(sources);
  const shadowDefaults = parseShadowDefaults(xml);
  const fieldDefaults = parseFieldDefaults(xml);
  const fixedOptions = loadFixedDropdownOptions();

  const shadowOf = (opcode, argName) =>
    (toolboxShadows[opcode] || {})[argName] ||
    (guiShadows[opcode] || {})[argName] ||
    (DYNAMIC_SHADOWS[opcode] || {})[argName] ||
    null;

  /** 给一个参数补上默认值和固定选项 */
  const annotate = (opcode, arg) => {
    const manual = MANUAL_DEFAULTS[opcode] || {};
    const options = (fixedOptions[opcode] || {})[arg.name];
    if (arg.kind === 'field' || arg.kind === 'menu') {
      // 只有固定选项的下拉框才有确定的默认值；变量、列表、广播、造型这类字段
      // 的取值取决于工程，留空时由校验器报错。
      if (!options) return;
      let def = (fieldDefaults[opcode] || {})[arg.name];
      if (def === undefined) def = manual[arg.name];
      // 没有写明默认值，或默认值不在选项里时，取第一项，与从积木区拖出的积木一致
      if (typeof def !== 'string' || options.indexOf(def) < 0) def = options[0];
      arg.default = def;
      arg.options = options;
      return;
    }
    let def = (shadowDefaults[opcode] || {})[arg.name];
    if (def === undefined) def = manual[arg.name];
    if (def !== undefined) arg.default = def;
  };

  const opcodes = new Set([...Object.keys(spec), ...ZERO_ARG, ...Object.keys(MANUAL)]);
  const entries = [];

  for (const opcode of [...opcodes].sort()) {
    if (SKIP.test(opcode) || MENU_ONLY.has(opcode)) continue;

    if (MANUAL[opcode]) {
      const entry = { opcode, ...MANUAL[opcode] };
      entry.args.forEach(arg => annotate(opcode, arg));
      entries.push(entry);
      continue;
    }

    const args = [];
    let substack = false;
    let substack2 = false;
    for (const arg of spec[opcode] || []) {
      if (arg.type === 'input_statement') {
        if (arg.name === 'SUBSTACK2') substack2 = true;
        else substack = true;
        continue;
      }
      if (FIELD_TYPES.has(arg.type)) {
        args.push({ name: arg.name, kind: 'field' });
        continue;
      }
      const shadow = shadowOf(opcode, arg.name);
      if (shadow && !PRIMITIVE_SHADOWS[shadow]) {
        // 菜单影子：外观是下拉，实际是可插 reporter 的输入槽
        const menuSpec = spec[shadow];
        args.push({
          name: arg.name,
          kind: 'menu',
          shadow,
          menuField: menuSpec && menuSpec[0] ? menuSpec[0].name : arg.name
        });
      } else if (arg.bool) {
        args.push({ name: arg.name, kind: 'input', bool: true });
      } else {
        const entry = { name: arg.name, kind: 'input' };
        if (shadow) entry.shadow = shadow;
        args.push(entry);
      }
    }
    args.forEach(arg => annotate(opcode, arg));
    const entry = { opcode, args, substack, substack2 };
    if (/^event_when/.test(opcode) || opcode === 'control_start_as_clone') entry.hat = true;
    entries.push(entry);
  }
  return entries;
}

const jsString = value => JSON.stringify(value);

function render (entries) {
  return entries.map(e => {
    const args = e.args.map(a => {
      const bits = [`name: '${a.name}'`, `kind: '${a.kind}'`];
      if (a.shadow) bits.push(`shadow: '${a.shadow}'`);
      if (a.menuField) bits.push(`menuField: '${a.menuField}'`);
      if (a.bool) bits.push('bool: true');
      if (a.default !== undefined) {
        bits.push('default: ' + (typeof a.default === 'number' ? a.default : jsString(a.default)));
      }
      if (a.options) bits.push('options: [' + a.options.map(jsString).join(', ') + ']');
      return `{ ${bits.join(', ')} }`;
    }).join(', ');
    let line = `  ${e.opcode}: { args: [${args}]`;
    if (e.substack) line += ', substack: true';
    if (e.substack2) line += ', substack2: true';
    if (e.optionalBody) line += ', optionalBody: true';
    if (e.hat) line += ', hat: true';
    return line + ' },';
  }).join('\n');
}

const rendered = render(build());

if (process.argv.includes('--check')) {
  const src = fs.readFileSync(TARGET_FILE, 'utf8');
  const start = src.indexOf('const OPCODE_SCHEMA = {');
  const end = src.indexOf('\n};', start);
  if (start < 0 || end < 0) {
    console.error('OPCODE_SCHEMA not found in ' + TARGET_FILE);
    process.exit(2);
  }
  // 工作区文件可能是 CRLF（Windows 编辑器），生成物永远是 LF：比对前归一化换行
  const current = src.slice(src.indexOf('\n', start) + 1, end).replace(/\s+$/, '').replace(/\r\n/g, '\n');
  if (current === rendered) {
    console.log('OPCODE_SCHEMA is up to date (' + rendered.split('\n').length + ' opcodes)');
  } else {
    console.error('OPCODE_SCHEMA is stale. Regenerate with: node scripts/gen-opcode-schema.js --write');
    const a = current.split('\n');
    const b = rendered.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) {
        console.error('  first difference at line ' + (i + 1));
        console.error('    in source:  ' + (a[i] || '(missing)'));
        console.error('    generated:  ' + (b[i] || '(missing)'));
        break;
      }
    }
    process.exit(1);
  }
} else if (process.argv.includes('--write')) {
  const src = fs.readFileSync(TARGET_FILE, 'utf8');
  const start = src.indexOf('const OPCODE_SCHEMA = {');
  const end = src.indexOf('\n};', start);
  if (start < 0 || end < 0) {
    console.error('OPCODE_SCHEMA not found in ' + TARGET_FILE);
    process.exit(2);
  }
  // 只替换 { ... } 之间的内容，沿用文件原有的换行符
  const eol = src.indexOf('\r\n', start) !== -1 ? '\r\n' : '\n';
  const bodyStart = src.indexOf('{', start);
  const updated = src.slice(0, bodyStart) + '{' + eol + rendered.replace(/\n/g, eol) + eol + src.slice(end + 1);
  fs.writeFileSync(TARGET_FILE, updated);
  console.log('wrote OPCODE_SCHEMA: ' + rendered.split('\n').length + ' opcodes');
} else {
  console.log(rendered);
}
