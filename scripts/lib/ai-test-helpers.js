/**
 * Shared loaders for the AI toolchain regression tests.
 *
 * The DSL helpers are top-level functions in desktop-hoc.jsx and the operation executor
 * lives inside a React class method, so neither can be `require`d. These loaders cut the
 * real source out of the file and evaluate it against a real scratch-vm, the same way
 * scripts/test-dsl-roundtrip.js and scripts/test-delete-block.js already do.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const HOC = path.join(ROOT, 'src-renderer-webpack/editor/gui/desktop-hoc.jsx');
const ASSISTANT = path.join(ROOT, 'src-renderer/ai-assistant/ai-assistant.html');

const VirtualMachine = require(path.join(ROOT, 'node_modules/scratch-vm/src/virtual-machine.js'));
const Sprite = require(path.join(ROOT, 'node_modules/scratch-vm/src/sprites/sprite.js'));
const RenderedTarget = require(path.join(ROOT, 'node_modules/scratch-vm/src/sprites/rendered-target.js'));

function readSource (file) {
    return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

/** Every top-level `function` / `const` / `let` / `var` name declared before the React component. */
function topLevelNames (head) {
    const names = [];
    const re = /^(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm;
    let match;
    while ((match = re.exec(head)) !== null) names.push(match[1]);
    return names;
}

/** Evaluate everything before `const DesktopHOC = function` and return all of it as an object. */
function loadDslHelpers () {
    const src = readSource(HOC);
    const cut = src.indexOf('const DesktopHOC = function');
    if (cut < 0) throw new Error('DesktopHOC marker not found in ' + HOC);
    const head = src.slice(0, cut);
    const names = topLevelNames(head);
    const stripped = head
        .replace(/^import[\s\S]*?;$/gm, '')
        .replace(/^const \{[\s\S]*?\} = require\([^)]*\);$/gm, '')
        .replace(/^const [A-Za-z_$][\w$]* = require\([^)]*\);$/gm, '');
    // eslint-disable-next-line no-new-func
    const factory = new Function(
        'require', 'module', 'exports',
        stripped + '\nreturn {' + names.map(n => n + ': typeof ' + n + " !== 'undefined' ? " + n + ' : undefined').join(', ') + '};'
    );
    return factory(require, { exports: {} }, {});
}

/**
 * The body of `case 'executeOperations'` in desktop-hoc.jsx, wrapped so it can be called
 * directly: `runOperations(vm, {operations, contextMapping})` returns the same
 * `{success, data: {results: [...]}}` the AI tool returns.
 */
function loadOperationsExecutor (helpers) {
    const src = readSource(HOC);
    const start = src.indexOf("const operationsStr = params.operations || '[]';");
    const end = src.indexOf("case 'changeCostume':", start);
    if (start < 0 || end < 0) throw new Error('executeOperations body not found in ' + HOC);
    const body = src.slice(start, end).replace(/\s*break;\s*\}\s*$/, '\n');
    const names = Object.keys(helpers);
    // The body sits inside `switch (toolName) { case 'executeOperations': { try { … } catch … } }`;
    // an outer switch gives its top-level `break` statements something to bind to.
    // eslint-disable-next-line no-new-func
    const run = new Function('vm', 'params', ...names,
        'let result;\nswitch (true) { case true: {\ntry {\n' + body + '\n} }\nreturn result;');
    return (vm, operations, contextMapping, extraParams) =>
        run(vm, Object.assign({ operations: operations, contextMapping: contextMapping || {} }, extraParams || {}),
            ...names.map(n => helpers[n]));
}

/**
 * The project-context code out of ai-assistant.html (buildProjectContext and the functions
 * it uses). Drive it the way the page does: `load()` the snapshot the editor produced
 * (H.buildAiProjectSnapshot(vm)), then `build()` returns what is sent to the model —
 * `{text}` for a Scratch project or `{json}` for the other states.
 * @param {object} [options] getContextLimit: function returning the model's context limit
 */
function loadProjectContextBuilder (options) {
    const html = readSource(ASSISTANT);
    const start = html.indexOf('    // 工程快照：编辑器生成的带编号的 DSL');
    const end = html.indexOf('    function showPauseIndicator(', start);
    if (start < 0 || end < 0) throw new Error('project snapshot code not found in ' + ASSISTANT);
    // eslint-disable-next-line no-new-func
    const factory = new Function('IS_SOLO', 'soloProject', 'projectCodeCache', 'getContextLimit', 'estimateTokens',
        'var currentContextMapping = {};\n' + html.slice(start, end) +
        '\nreturn {' +
        'build: buildProjectContext, mapping: function () { return currentContextMapping; },' +
        'noteTouched: noteTouchedSprites,' +
        'load: function (snapshot, extensionBlocks) {' +
        'projectSnapshotCache = snapshot; extensionBlocksCache = extensionBlocks || \'\'; },' +
        'fail: function (error) { projectCodeCache = { loadFailed: true, loadError: error }; },' +
        'unreadable: function () { projectSnapshotCache = null; projectCodeCache = null; }' +
        '};');
    const opts = options || {};
    return factory(false, null, null, opts.getContextLimit || (() => 128000), estimateTokensLikePage);
}

/** Same token estimate as estimateTokens() in ai-assistant.html. */
function estimateTokensLikePage (text) {
    if (!text) return 0;
    const str = typeof text === 'string' ? text : JSON.stringify(text);
    const heavy = (str.match(/[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g) || []).length;
    const astral = (str.match(/[\ud800-\udbff]/g) || []).length;
    return Math.ceil((heavy + astral) * 1.5 + Math.max(0, str.length - heavy - astral * 2) / 4);
}

/** A real scratch-vm with a Stage and one sprite named `Cat`. */
function makeTarget (spriteName) {
    const vm = new VirtualMachine();
    const stageSprite = new Sprite(null, vm.runtime);
    stageSprite.name = 'Stage';
    const stage = new RenderedTarget(stageSprite, vm.runtime);
    stage.isStage = true;
    const sprite = new Sprite(null, vm.runtime);
    sprite.name = spriteName || 'Cat';
    const target = new RenderedTarget(sprite, vm.runtime);
    target.isStage = false;
    vm.runtime.targets = [stage, target];
    vm.editingTarget = target;
    return { vm, target, stage };
}

/** Add one more real sprite to a VM made by makeTarget and return it. */
function addSprite (vm, name) {
    const sprite = new Sprite(null, vm.runtime);
    sprite.name = name;
    const target = new RenderedTarget(sprite, vm.runtime);
    target.isStage = false;
    vm.runtime.targets.push(target);
    return target;
}

/** Apply one DSL text to a target through parse → validate → build (throws on validation errors). */
function addScript (H, target, dsl) {
    const parsed = H.parseScratchDSL(dsl, target);
    const validation = H.validateParsedScript(parsed, target);
    if (validation.errors.length) throw new Error('validation failed: ' + validation.errors.join('; '));
    const built = H.buildScriptBlocks(parsed, target);
    built.blocks.forEach(b => target.blocks.createBlock(b));
    return built;
}

/** Apply DSL text as several scripts separated by blank lines (same rule as add_script). */
function addScripts (H, target, dsl) {
    const checked = H.parseAndValidateDslScripts(dsl, target);
    if (!checked.success) throw new Error('validation failed: ' + checked.error);
    checked.parsedScripts.forEach(parsed => {
        H.buildScriptBlocks(parsed, target).blocks.forEach(b => target.blocks.createBlock(b));
    });
}

/** All non-shadow blocks of a target with the given opcode. */
function blocksWithOpcode (target, opcode) {
    const all = target.blocks._blocks;
    return Object.keys(all).map(id => all[id]).filter(b => b && b.opcode === opcode && !b.shadow);
}

/** Text of the shadow sitting in a block's input slot (e.g. the "hi" of looks_say "hi"). */
function shadowValue (target, block, inputName) {
    const input = block.inputs && block.inputs[inputName];
    if (!input || !input.block) return undefined;
    const shadow = target.blocks.getBlock(input.block);
    if (!shadow || !shadow.fields) return undefined;
    const field = Object.keys(shadow.fields)[0];
    return shadow.fields[field] && shadow.fields[field].value;
}

/** Plain pass/fail counter shared by the test scripts. */
function makeChecker () {
    const state = { passed: 0, failed: 0, failures: [] };
    state.check = (name, condition, detail) => {
        if (condition) {
            state.passed++;
        } else {
            state.failed++;
            state.failures.push(name + (detail ? '\n      ' + detail : ''));
        }
    };
    state.finish = (label) => {
        console.log('');
        console.log(label + ': ' + state.passed + ' passed, ' + state.failed + ' failed');
        if (state.failures.length) {
            state.failures.forEach(f => console.log('  FAIL: ' + f));
            process.exit(1);
        }
    };
    return state;
}

module.exports = {
    ROOT,
    HOC,
    loadDslHelpers,
    loadOperationsExecutor,
    loadProjectContextBuilder,
    makeTarget,
    addSprite,
    addScript,
    addScripts,
    blocksWithOpcode,
    shadowValue,
    makeChecker
};
