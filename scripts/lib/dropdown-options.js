/**
 * Fixed dropdown option values per opcode, shared by the two AI toolchain generators:
 *   - scripts/gen-prompt-dictionary.js lists them in the block dictionary
 *   - scripts/gen-opcode-schema.js stores them in OPCODE_SCHEMA so the DSL validator
 *     can reject a value Scratch would silently ignore
 *
 * Options are read from the field_dropdown definitions in scratch-blocks. Menus whose
 * contents depend on the project (costume / sound / sprite names) are overridden with
 * placeholders; `fixedOnly()` drops those, leaving only lists that are always valid.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const BLOCKS_DIR = path.join(ROOT, 'node_modules/scratch-blocks/blocks_vertical');

/** Dropdown option values per opcode: { opcode: { fieldName: [values] } } */
function loadDropdownOptions () {
  const perOpcode = {};
  const blockRe = /Blockly\.Blocks\['([a-zA-Z0-9_]+)'\]\s*=\s*\{([\s\S]*?)\n\};/g;
  const dropRe = /["']type["']:\s*["']field_dropdown["'],\s*["']name["']:\s*["']([A-Z_0-9]+)["'],\s*["']options["']:\s*\[([\s\S]*?)\n\s*\]/g;
  const valueRe = /,\s*'((?:[^'\\]|\\.)*)'\s*\]/g;

  for (const f of fs.readdirSync(BLOCKS_DIR)) {
    if (!f.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(BLOCKS_DIR, f), 'utf8');
    let block;
    blockRe.lastIndex = 0;
    while ((block = blockRe.exec(src)) !== null) {
      const opcode = block[1];
      const body = block[2];
      let drop;
      dropRe.lastIndex = 0;
      while ((drop = dropRe.exec(body)) !== null) {
        const values = [];
        let v;
        valueRe.lastIndex = 0;
        while ((v = valueRe.exec(drop[2])) !== null) values.push(v[1].replace(/\\'/g, "'"));
        if (!values.length) continue;
        if (!perOpcode[opcode]) perOpcode[opcode] = {};
        perOpcode[opcode][drop[1]] = values;
      }
    }
  }

  // Menus whose contents depend on the project (costume/sound/sprite names) can't be
  // listed as fixed values; the special-value menus can.
  const OVERRIDES = {
    motion_goto: { TO: ['_mouse_', '_random_', '<sprite name>'] },
    motion_glideto: { TO: ['_mouse_', '_random_', '<sprite name>'] },
    motion_pointtowards: { TOWARDS: ['_mouse_', '_random_', '<sprite name>'] },
    control_create_clone_of: { CLONE_OPTION: ['_myself_', '<sprite name>'] },
    control_stop: { STOP_OPTION: ['all', 'this script', 'other scripts in sprite'] },
    sensing_touchingobject: { TOUCHINGOBJECTMENU: ['_mouse_', '_edge_', '<sprite name>'] },
    sensing_distanceto: { DISTANCETOMENU: ['_mouse_', '<sprite name>'] },
    sensing_of: { OBJECT: ['_stage_', '<sprite name>'] },
    looks_switchcostumeto: { COSTUME: ['<costume name>'] },
    looks_switchbackdropto: { BACKDROP: ['<backdrop name>', 'next backdrop', 'previous backdrop', 'random backdrop'] },
    looks_switchbackdroptoandwait: { BACKDROP: ['<backdrop name>'] },
    event_whenbackdropswitchesto: { BACKDROP: ['<backdrop name>'] },
    sound_play: { SOUND_MENU: ['<sound name>'] },
    sound_playuntildone: { SOUND_MENU: ['<sound name>'] },
    pen_changePenColorParamBy: { COLOR_PARAM: ['color', 'saturation', 'brightness', 'transparency'] },
    pen_setPenColorParamTo: { COLOR_PARAM: ['color', 'saturation', 'brightness', 'transparency'] },
    // sensing_keypressed's menu is generated at runtime from the same key list as
    // event_whenkeypressed, so borrow that opcode's options.
    sensing_keypressed: null
  };
  if (perOpcode.event_whenkeypressed && perOpcode.event_whenkeypressed.KEY_OPTION) {
    OVERRIDES.sensing_keypressed = { KEY_OPTION: perOpcode.event_whenkeypressed.KEY_OPTION };
  } else {
    delete OVERRIDES.sensing_keypressed;
  }
  Object.keys(OVERRIDES).forEach(op => {
    perOpcode[op] = Object.assign({}, perOpcode[op], OVERRIDES[op]);
  });
  return perOpcode;
}

/**
 * Same data restricted to lists that are valid in every project: any menu that
 * includes a placeholder such as "<sprite name>" is left out.
 */
function loadFixedDropdownOptions () {
  const all = loadDropdownOptions();
  const fixed = {};
  Object.keys(all).forEach(opcode => {
    Object.keys(all[opcode]).forEach(field => {
      const values = all[opcode][field];
      if (values.some(value => typeof value !== 'string' || value.charAt(0) === '<')) return;
      if (!fixed[opcode]) fixed[opcode] = {};
      fixed[opcode][field] = values;
    });
  });
  return fixed;
}

module.exports = { loadDropdownOptions, loadFixedDropdownOptions };
