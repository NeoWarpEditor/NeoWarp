/**
 * Generate the block-dictionary section of the AI system prompt from OPCODE_SCHEMA.
 *
 * The prompt used to carry a hand-maintained opcode list whose argument names and order
 * disagreed with the executor in ~20 places, so the model was being told the wrong
 * signature for blocks like data_addtolist and looks_goforwardbackwardlayers. Generating
 * this from the same source the executor validates against removes that class of failure.
 *
 * Prints the dictionary section; scripts/build-system-prompt.js embeds it into the prompt.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HOC_FILE = path.join(ROOT, 'src-renderer-webpack/editor/gui/desktop-hoc.jsx');
// Shared with scripts/gen-opcode-schema.js so the prompt and the validator agree on
// the legal values of every dropdown.
const { loadDropdownOptions } = require('./lib/dropdown-options');

const START_MARK = '=== BLOCK DICTIONARY (generated from the editor schema — these signatures are exact) ===';

/** Read OPCODE_SCHEMA out of desktop-hoc.jsx without executing the whole module. */
function loadSchema () {
  const src = fs.readFileSync(HOC_FILE, 'utf8');
  const start = src.indexOf('const OPCODE_SCHEMA = {');
  const end = src.indexOf('\n};', start);
  if (start < 0 || end < 0) throw new Error('OPCODE_SCHEMA not found');
  const literal = src.slice(src.indexOf('{', start), end + 2);
  // eslint-disable-next-line no-new-func
  return new Function('return ' + literal)();
}

const CATEGORIES = [
  ['Motion', /^motion_/],
  ['Looks', /^looks_/],
  ['Sound', /^sound_/],
  ['Events', /^event_/],
  ['Control', /^control_/],
  ['Sensing', /^sensing_/],
  ['Operators', /^operator_/],
  ['Variables & Lists', /^data_/],
  ['Pen (extension)', /^pen_/]
];

/** Human-readable token hint for one argument slot. */
function argHint (opcode, arg, dropdowns) {
  if (arg.bool) return arg.name + ':bool';
  const opts = (dropdowns[opcode] || {})[arg.name];
  if (arg.kind === 'field' || arg.kind === 'menu') {
    if (arg.name === 'VARIABLE') return '$var';
    if (arg.name === 'LIST') return '@list';
    if (arg.name === 'BROADCAST_OPTION' || arg.name === 'BROADCAST_INPUT') return '"message"';
    if (opts) return arg.name + ':' + opts.map(o => '"' + o + '"').join('|');
    return arg.name + ':"name"';
  }
  if (arg.shadow === 'colour_picker') return arg.name + ':"#rrggbb"';
  if (arg.shadow === 'text') return arg.name + ':text';
  if (arg.shadow) return arg.name + ':num';
  return arg.name;
}

function build () {
  const schema = loadSchema();
  const dropdowns = loadDropdownOptions();
  const opcodes = Object.keys(schema).sort();
  const lines = [];

  lines.push(START_MARK);
  lines.push('Each line is: opcode <arg1> <arg2> …  — write the arguments in exactly this order.');
  lines.push('$name = variable, @name = list, "text" = string, bare number = number, (opcode …) = nested reporter, () = intentionally empty slot.');
  lines.push('[C] marks a C-block: put its body on the following lines, indented two more spaces.');
  lines.push('');

  const seen = new Set();
  for (const [label, pattern] of CATEGORIES) {
    const group = opcodes.filter(op => pattern.test(op));
    if (!group.length) continue;
    lines.push(label + ':');
    for (const op of group) {
      seen.add(op);
      const def = schema[op];
      const hints = def.args.map(a => argHint(op, a, dropdowns));
      let line = '  ' + op + (hints.length ? ' ' + hints.join(' ') : '');
      if (def.substack && def.substack2) line += '  [C + else]';
      else if (def.substack) line += '  [C]';
      lines.push(line);
    }
    lines.push('');
  }
  const rest = opcodes.filter(op => !seen.has(op));
  if (rest.length) {
    lines.push('Other:');
    rest.forEach(op => {
      const def = schema[op];
      const hints = def.args.map(a => argHint(op, a, dropdowns));
      lines.push('  ' + op + (hints.length ? ' ' + hints.join(' ') : ''));
    });
    lines.push('');
  }
  return lines.join('\n');
}

const section = build();
process.stdout.write(section);
