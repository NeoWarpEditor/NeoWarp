/**
 * Tests for the runtime-feedback tools of phase 4 in specs/AI编程DSL优化Spec.md:
 * the runtime state returned by run_project / get_runtime_state, and the block
 * dictionary of loaded extensions (get_extension_blocks and the "extensionBlocks"
 * part of the project context).
 *
 * The functions are the real top-level ones from desktop-hoc.jsx, run against a
 * real scratch-vm.
 *
 *   node scripts/test-ai-runtime.js
 */
const {
    loadDslHelpers, loadProjectContextBuilder, makeTarget, addScripts, makeChecker
} = require('./lib/ai-test-helpers');

const H = loadDslHelpers();
const { check, finish } = makeChecker();

console.log('--- runtime state ---');
{
    const { vm, target, stage } = makeTarget();
    addScripts(H, stage, 'event_whenflagclicked\ndata_setvariableto $score 0');
    addScripts(H, target, 'event_whenflagclicked\ndata_setvariableto $lives 3\ncontrol_repeat 4\n  data_addtolist "x" @log');
    target.setXY(120, -40);
    target.setSize(150);
    target.setVisible(false);
    // 这套夹具里的角色默认没有造型；运行状态要报告造型名，这里各补一个
    target.sprite.costumes.push({ name: 'costume1' });
    stage.sprite.costumes.push({ name: 'backdrop1' });
    const state = H.collectRuntimeState(vm);
    check('variables are listed with their owner and value',
        JSON.stringify(state.variables) === JSON.stringify([
            { name: 'score', owner: 'global', value: '0' }, { name: 'lives', owner: 'global', value: '0' }
        ]), JSON.stringify(state.variables));
    check('lists are listed with their length and items',
        JSON.stringify(state.lists) === JSON.stringify([{ name: 'log', owner: 'global', length: 0, items: [], moreItems: 0 }]),
        JSON.stringify(state.lists));
    const cat = state.sprites.find(sprite => sprite.name === 'Cat');
    check('each sprite reports its position, size, visibility and costume',
        cat && cat.x === 120 && cat.y === -40 && cat.size === 150 && cat.visible === false && cat.costume === 'costume1',
        JSON.stringify(cat));
    check('the stage reports its backdrop',
        state.sprites.find(sprite => sprite.name === 'Stage').backdrop === 'backdrop1',
        JSON.stringify(state.sprites));
    check('the project is not running before the green flag', state.running === false, JSON.stringify(state.running));
    check('the timer is reported', typeof state.timer === 'number', JSON.stringify(state.timer));
    check('broadcasts are not listed as variables', state.variables.every(variable => variable.name.length > 1));
}
{
    // 长列表只返回开头几项，并说明还有多少
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\ncontrol_repeat 12\n  data_addtolist "item" @many');
    const list = Object.values(target.runtime.getTargetForStage().variables).find(variable => variable.type === 'list');
    list.value = Array.from({ length: 12 }, (_, i) => 'item ' + i);
    const state = H.collectRuntimeState(vm);
    check('a long list is previewed, not returned in full', state.lists[0].length === 12 && state.lists[0].items.length === 8 &&
        state.lists[0].moreItems === 4, JSON.stringify(state.lists[0]));
}

console.log('--- extension block dictionary ---');
function installFakeExtensions (target) {
    target.runtime._blockInfo = [
        {
            id: 'myext',
            name: 'My Ext',
            menuInfo: { modes: { items: ['on', 'off'], acceptReporters: false } },
            blocks: [
                { info: {}, json: { type: 'button', message0: 'press me', args0: [] } },
                {
                    info: {
                        blockType: 'command',
                        arguments: {
                            NUM: { type: 'number', defaultValue: 3 },
                            MODE: { type: 'number', menu: 'modes' },
                            FLAG: { type: 'Boolean' }
                        }
                    },
                    json: {
                        type: 'myext_do',
                        args0: [
                            { name: 'NUM', type: 'input_value' },
                            { name: 'MODE', type: 'field_dropdown' },
                            { name: 'FLAG', type: 'input_value', check: 'Boolean' }
                        ]
                    }
                },
                {
                    info: { blockType: 'hat' },
                    json: {
                        type: 'myext_start',
                        args0: [{ name: 'SUBSTACK', type: 'input_statement' }]
                    }
                },
                // 核心积木（画笔）已经在系统提示词的词典里，不应重复列出
                { info: { blockType: 'command', arguments: { SIZE: { type: 'number', defaultValue: 1 } } },
                    json: { type: 'pen_setPenSizeTo', args0: [{ name: 'SIZE', type: 'input_value' }] } }
            ]
        },
        { id: 'empty', name: 'Empty', menuInfo: {}, blocks: [] }
    ];
}
{
    const { vm, target } = makeTarget();
    installFakeExtensions(target);
    const dictionary = H.extensionBlockDictionary(vm);
    const lines = dictionary.split('\n');
    check('the dictionary is grouped under the extension name', lines[0] === 'My Ext:', JSON.stringify(lines));
    check('a block lists its arguments in order with type hints',
        lines.includes('  myext_do NUM:num MODE:"on"|"off" FLAG:bool'), JSON.stringify(lines));
    check('a C-block is marked as such and a hat block is listed',
        lines.includes('  myext_start  [C]'), JSON.stringify(lines));
    check('core blocks are not repeated', !/pen_setPenSizeTo/.test(dictionary), dictionary);
    check('buttons and empty extensions are left out', !/press me/.test(dictionary) && !/Empty/.test(dictionary), dictionary);
    check('only the requested extension is listed when ids are given',
        H.extensionBlockDictionary(vm, ['nobody']) === '', JSON.stringify(H.extensionBlockDictionary(vm, ['nobody'])));
}
check('with no extension loaded the dictionary is empty', H.extensionBlockDictionary(makeTarget().vm) === '');

console.log('--- project context ---');
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "hi"');
    installFakeExtensions(target);
    const builder = loadProjectContextBuilder();
    builder.load(H.buildAiProjectSnapshot(vm), H.extensionBlockDictionary(vm));
    const ctx = builder.build('');
    check('the context carries the extension block dictionary', /My Ext:/.test(ctx.text || '') &&
        /myext_do/.test(ctx.text), ctx.text);
    check('the project itself is still described', /\[b\d+\] looks_say "hi"/.test(ctx.text), ctx.text);
}
{
    const builder = loadProjectContextBuilder();
    builder.fail('Unexpected token < in JSON');
    const ctx = builder.build('make a game');
    check('a project that failed to load is reported as such', ctx.json && ctx.json.projectType === 'loadFailed',
        JSON.stringify(ctx.json));
    check('the note tells the model why and what to do', /could not be loaded \(Unexpected token < in JSON\)/.test(ctx.json.note) &&
        /Do NOT try to rebuild the project/.test(ctx.json.note), ctx.json.note);
    check('the user request is kept', ctx.json.userRequest === 'make a game');
}

finish('AI runtime feedback');
