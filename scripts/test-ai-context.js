/**
 * Project-context regression tests (phase 2 in specs/AI编程DSL优化Spec.md).
 *
 * The context the model receives with each message is now a text snapshot of the project:
 * every sprite's scripts as block DSL with an id in front of each block ([b12]), generated
 * by the editor (buildAiProjectSnapshot in desktop-hoc.jsx) and laid out by the AI assistant
 * page (buildProjectContext / formatProjectSnapshot in ai-assistant.html).
 *
 * It used to be JSON that showed neither values nor the blocks inside loops (B-1), and later
 * a complete JSON that was about 3.7 times larger than the same content as DSL (B-3).
 *
 * These tests build a project with the real DSL on a real scratch-vm, run the real snapshot
 * code of both sides and check what the model would get.
 *
 *   node scripts/test-ai-context.js
 */
const {
    loadDslHelpers, loadOperationsExecutor, loadProjectContextBuilder, makeTarget, addSprite,
    addScripts, blocksWithOpcode, makeChecker
} = require('./lib/ai-test-helpers');

const H = loadDslHelpers();
const runOperations = loadOperationsExecutor(H);
const { check, finish } = makeChecker();

const SCRIPT = [
    'event_whenkeypressed "up arrow"',
    'control_repeat (operator_add 5 5)',
    '  motion_movesteps 10',
    '  looks_switchcostumeto "costume2"',
    '  data_changevariableby $score 1',
    '  control_if (sensing_touchingobject "Apple")',
    '    sound_play "Pop"',
    'looks_say "done"'
].join('\n');

function buildProject () {
    const { vm, target, stage } = makeTarget();
    addScripts(H, stage, 'event_whenflagclicked\ndata_setvariableto $score 0');
    addScripts(H, stage, 'event_whenbroadcastreceived "game over"');
    addScripts(H, target, 'event_whenflagclicked\ndata_addtolist "apple" @fruit');
    addScripts(H, target, SCRIPT);
    return { vm, target, stage };
}

/** ids in the order they appear in a text, without the brackets */
const idsIn = text => (String(text).match(/\[b\d+\]/g) || []).map(id => id.slice(1, -1));
const estimate = text => Math.ceil(String(text).length / 4);

console.log('--- the snapshot lists every block with its id ---');
{
    const { vm } = buildProject();
    const snapshot = H.buildAiProjectSnapshot(vm);
    const cat = snapshot.sprites.find(sprite => sprite.name === 'Cat');
    check('the Stage comes first, then the sprites in order',
        snapshot.sprites.map(sprite => sprite.name).join(',') === 'Stage,Cat', JSON.stringify(snapshot.sprites.map(s => s.name)));
    check('nesting is shown by indentation, as in the DSL the model writes',
        /\[b\d+\] event_whenkeypressed "up arrow"\n\[b\d+\] control_repeat \(\[b\d+\] operator_add 5 5\)\n  \[b\d+\] motion_movesteps 10\n  \[b\d+\] looks_switchcostumeto "costume2"\n  \[b\d+\] data_changevariableby \$score 1\n  \[b\d+\] control_if \(\[b\d+\] sensing_touchingobject "Apple"\)\n    \[b\d+\] sound_play "Pop"\n\[b\d+\] looks_say "done"/.test(cat.dsl),
        cat.dsl);
    check('blocks inside loops and ifs are listed (they used to be missing)', (idsIn(cat.dsl).length === 12),
        String(idsIn(cat.dsl).length));
    check('a nested reporter carries its own id', /\[b\d+\] control_repeat \(\[b\d+\] operator_add 5 5\)/.test(cat.dsl), cat.dsl);
    check('scripts are separated by blank lines', (cat.dsl.match(/\n\n/g) || []).length === 1, cat.dsl);
    check('the first block of each script is reported on its own',
        cat.scriptHeads.length === 2 && /^\[b\d+\] event_whenflagclicked$/.test(cat.scriptHeads[0]), JSON.stringify(cat.scriptHeads));
}
{
    const { vm } = buildProject();
    const snapshot = H.buildAiProjectSnapshot(vm);
    check('the header lists variables with their value',
        /^Variables: score = 0$/m.test(snapshot.header), JSON.stringify(snapshot.header));
    check('the header lists lists with their length', /^Lists: fruit \(0 items\)$/m.test(snapshot.header), JSON.stringify(snapshot.header));
    check('the header lists broadcast messages', /^Broadcasts: "game over"$/m.test(snapshot.header), JSON.stringify(snapshot.header));
    check('the header names the sprite selected in the editor', snapshot.selected === 'Cat' &&
        /Selected in the editor: Cat/.test(snapshot.header), JSON.stringify(snapshot.header));
}
{
    // 局部变量：标明属于哪个角色
    const { vm, target } = buildProject();
    const lives = Object.values(vm.runtime.getTargetForStage().variables).find(variable => variable.name === 'fruit');
    void target;
    const local = vm.runtime.getTargetForStage().createVariable('local-1', 'lives', '');
    void local;
    vm.runtime.getTargetForStage().deleteVariable('local-1');
    target.createVariable('local-2', 'health', '');
    const snapshot = H.buildAiProjectSnapshot(vm);
    check('a sprite-local variable names its sprite', /health \(Cat\) = 0/.test(snapshot.header), snapshot.header);
    void lives;
}

console.log('--- ids ---');
{
    const { vm } = buildProject();
    const snapshot = H.buildAiProjectSnapshot(vm);
    const ids = idsIn(snapshot.sprites.map(sprite => sprite.dsl).join('\n'));
    check('every id in the snapshot is in the mapping', ids.every(id => snapshot.mapping[id]),
        ids.filter(id => !snapshot.mapping[id]).join(','));
    check('every mapping entry points at an existing block of the named sprite', ids.every(id => {
        const entry = snapshot.mapping[id];
        const sprite = vm.runtime.targets.find(t => t.getName() === entry.sprite);
        const block = sprite && sprite.blocks.getBlock(entry.blockId);
        return !!block && !block.shadow;
    }));
    check('the mapping covers blocks inside loops and nested reporters',
        ['motion_movesteps', 'sound_play', 'operator_add', 'sensing_touchingobject'].every(opcode => ids.some(id => {
            const entry = snapshot.mapping[id];
            const sprite = vm.runtime.targets.find(t => t.getName() === entry.sprite);
            return sprite.blocks.getBlock(entry.blockId).opcode === opcode;
        })));
}
{
    const { vm, target } = buildProject();
    const first = H.buildAiProjectSnapshot(vm);
    const second = H.buildAiProjectSnapshot(vm);
    check('ids do not change while the project does not', JSON.stringify(first) === JSON.stringify(second));
    const before = idsIn(first.sprites.map(sprite => sprite.dsl).join('\n')).map(id => Number(id.slice(1)));
    // 删掉一个脚本，再加一个新的：新积木得到新的编号，被删积木的编号不会再出现
    const keyHat = blocksWithOpcode(target, 'event_whenkeypressed')[0];
    runOperations(vm, [{ type: 'delete_script', targetId: keyHat.id }]);
    runOperations(vm, [{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "brand new"' }]);
    const third = H.buildAiProjectSnapshot(vm);
    const after = idsIn(third.sprites.map(sprite => sprite.dsl).join('\n'));
    const largestBefore = Math.max.apply(null, before);
    check('a new block gets an id that was never used before',
        after.some(id => Number(id.slice(1)) > largestBefore) && !/event_whenkeypressed/.test(third.sprites[1].dsl),
        JSON.stringify({ before: before, after: after }));
    const untouchedBefore = first.sprites[1].dsl.split('\n\n')[0];
    check('blocks that were not touched keep their ids',
        untouchedBefore === third.sprites[1].dsl.split('\n\n')[0] &&
        third.sprites[1].dsl.indexOf(untouchedBefore + '\n\n') === 0,
        third.sprites[1].dsl);
}

console.log('--- the snapshot is ordinary DSL ---');
{
    const { vm, target } = buildProject();
    const snapshot = H.buildAiProjectSnapshot(vm);
    const cat = snapshot.sprites.find(sprite => sprite.name === 'Cat');
    // 把快照里的脚本原样提交回去：编号应该被忽略
    const checked = H.parseAndValidateDslScripts(cat.dsl, target);
    check('a script copied from the snapshot, ids included, is accepted', checked.success, checked.error);
    const rebuilt = checked.success ? H.buildScriptBlocks(checked.parsedScripts[1], target).blocks : [];
    check('the ids are not mistaken for part of the blocks',
        rebuilt.filter(block => !block.shadow).every(block => String(block.opcode).indexOf('b') !== 0 ||
            ['event_whenkeypressed', 'control_repeat'].indexOf(block.opcode) >= 0),
        JSON.stringify(rebuilt.filter(block => !block.shadow).map(block => block.opcode)));
}

console.log('--- what the model receives ---');
{
    const { vm } = buildProject();
    const builder = loadProjectContextBuilder();
    builder.load(H.buildAiProjectSnapshot(vm), 'My Ext:\n  myext_do NUM:num');
    const ctx = builder.build('make it jump');
    check('the context is text, not JSON', typeof ctx.text === 'string' && ctx.json === undefined);
    check('it starts with a snapshot heading', ctx.text.indexOf('=== PROJECT SNAPSHOT ===\n') === 0, ctx.text.slice(0, 60));
    check('it carries the header, one section per sprite and the scripts',
        /Selected in the editor: Cat\n/.test(ctx.text) && /\n=== Stage ===\n\[b\d+\] event_whenflagclicked\n/.test(ctx.text) &&
        /\n=== Cat ===\n/.test(ctx.text) && /\[b\d+\] looks_say "done"/.test(ctx.text), ctx.text);
    check('it includes the dictionary of the loaded extensions',
        /Extension blocks \(same format as the block dictionary\):\nMy Ext:\n  myext_do NUM:num/.test(ctx.text), ctx.text);
    check('the ids shown in the text can all be resolved through the mapping',
        idsIn(ctx.text).every(id => builder.mapping()[id]), JSON.stringify(Object.keys(builder.mapping())));
}
{
    const { vm } = buildProject();
    const snapshot = H.buildAiProjectSnapshot(vm);
    const text = loadProjectContextBuilder().build ? null : null;
    void text;
    const tokens = estimate(snapshot.sprites.map(sprite => sprite.dsl).join('\n'));
    check('a project of about 20 blocks takes a few hundred tokens', tokens < 400, String(tokens));
}

console.log('--- a snapshot that is too large ---');
{
    const { vm, stage } = makeTarget();
    addScripts(H, stage, 'event_whenflagclicked\nlooks_say "stage"');
    addScripts(H, vm.runtime.targets.find(t => t.getName() === 'Cat'), 'event_whenflagclicked\nlooks_say "cat"');
    const longScript = 'event_whenflagclicked\n' + Array.from({ length: 50 }, (_, i) =>
        'looks_sayforsecs "line number ' + i + ' of a deliberately long script" 1').join('\n');
    const dogs = ['Dog1', 'Dog2', 'Dog3', 'Dog4'].map(name => {
        const dog = addSprite(vm, name);
        addScripts(H, dog, longScript);
        return dog;
    });
    vm.editingTarget = dogs[2]; // Dog3
    // 模型上下文 16000：快照上限 = 16000 × 12% = 1920 个 token，放不下四条长脚本
    const builder = loadProjectContextBuilder({ getContextLimit: () => 16000 });
    builder.load(H.buildAiProjectSnapshot(vm));
    builder.noteTouched({ data: { results: [{ change: { sprite: 'Dog2' } }] } });
    const text = builder.build('hello').text;
    const section = name => {
        const from = text.indexOf('\n=== ' + name + ' ===\n');
        const to = text.indexOf('\n=== ', from + 5);
        return text.slice(from, to < 0 ? undefined : to);
    };
    const full = name => section(name).length > 0 && !/only the first block of each is shown/.test(section(name));
    const summarized = name => /only the first block of each is shown because the snapshot is large/.test(section(name));
    check('the sprite selected in the editor is shown in full', full('Dog3') && /line number 49/.test(section('Dog3')), section('Dog3').slice(0, 160));
    check('a sprite the AI changed in this conversation is shown in full', full('Dog2'), section('Dog2').slice(0, 160));
    check('the small sprites are still shown in full', full('Stage') && full('Cat'));
    check('the remaining sprites are summarized', summarized('Dog1') && summarized('Dog4'), text.slice(-500));
    check('a summarized sprite lists the first block of each of its scripts',
        /\(1 scripts; only the first block of each is shown because the snapshot is large. Call get_sprite_scripts with sprite_name "Dog1" to read them\.\)\n\[b\d+\] event_whenflagclicked\n/.test(section('Dog1')),
        section('Dog1'));
    check('a summarized sprite keeps its ids in the mapping, so ids from get_sprite_scripts can be used',
        Object.keys(builder.mapping()).length > 4 * 51, String(Object.keys(builder.mapping()).length));
    check('the whole snapshot stays within the budget', estimate(text) < 2000, String(estimate(text)));
    // 上下文足够大时不做摘要
    const roomy = loadProjectContextBuilder({ getContextLimit: () => 128000 });
    roomy.load(H.buildAiProjectSnapshot(vm));
    const roomyText = roomy.build('hello').text;
    check('with a large enough context every sprite is shown in full',
        ['Dog1', 'Dog2', 'Dog3', 'Dog4'].every(name => /line number 49/.test(roomyText.split('\n=== ' + name + ' ===\n')[1].split('\n=== ')[0])),
        String(estimate(roomyText)));
}

console.log('--- other states ---');
{
    const builder = loadProjectContextBuilder();
    builder.unreadable();
    const unreadable = builder.build('add a sound');
    check('when the project cannot be read the model is told so instead of seeing an empty project',
        unreadable.json && unreadable.json.projectType === 'unreadable' && /Do NOT assume that it is empty/.test(unreadable.json.note),
        JSON.stringify(unreadable.json));
    builder.fail('Unexpected token < in JSON');
    const failed = builder.build('make a game');
    check('a project that failed to load is reported as such', failed.json && failed.json.projectType === 'loadFailed',
        JSON.stringify(failed.json));
    check('the note tells the model why and what to do', /could not be loaded \(Unexpected token < in JSON\)/.test(failed.json.note) &&
        /Do NOT try to rebuild the project/.test(failed.json.note), failed.json.note);
    check('the user request is kept', failed.json.userRequest === 'make a game');
}

console.log('--- blocks created in this turn can be addressed at once ---');
{
    const { vm } = makeTarget();
    const added = runOperations(vm, [{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "new one"' }]);
    const script = added.data.results[0].change.scripts[0].script;
    check('the change summary shows the new script with ids', /^\[b\d+\] event_whenflagclicked\n\[b\d+\] looks_say "new one"$/.test(script), script);
    const sayId = idsIn(script)[1];
    // 编号不在这次请求附带的映射表里（它是刚刚才创建的）：编辑器按自己的编号记录找到它
    const edited = runOperations(vm, [{ type: 'modify_input', sprite: 'Cat', targetId: sayId, inputName: 'MESSAGE', value: 'edited' }], {});
    check('an id from a change summary can be used in the next operation of the same turn',
        edited.data.results[0].success === true, JSON.stringify(edited.data.results[0]));
    const hatId = idsIn(script)[0];
    const inserted = runOperations(vm, [{ type: 'insert_blocks', targetId: hatId, position: 'after', blocks: 'control_wait 1' }], {});
    check('the same for insert_blocks', inserted.data.results[0].success === true, JSON.stringify(inserted.data.results[0]));
    check('the project ends up as intended', /event_whenflagclicked\n\[b\d+\] control_wait 1\n\[b\d+\] looks_say "edited"/.test(
        inserted.data.results[0].change.scripts[0].script), inserted.data.results[0].change.scripts[0].script);
}

finish('AI project context');
