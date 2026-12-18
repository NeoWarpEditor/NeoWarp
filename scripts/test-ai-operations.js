/**
 * execute_operations regression tests.
 *
 * Runs the real operation executor from desktop-hoc.jsx (add_script, insert_blocks,
 * delete_block, modify_input) against a real scratch-vm. Covers the executor-level
 * problems listed in specs/AI编程DSL优化Spec.md:
 *
 *   A-1  modify_input could not change dropdowns or variables but reported success
 *   A-2  replacing a loop body deleted the old body before parsing the new one
 *   A-3  replacing a loop body skipped validation
 *   A-4  a DSL expression in modify_input was stored as plain text
 *   A-5  several hats in one add_script were chained into a single script
 *   A-7  a failed modify_input on a boolean slot deleted the existing condition
 *   C-6  insert_blocks rejected content that started with event_broadcast
 *   S1-5 extension blocks were not checked for a valid inputName
 *
 * and phase 3 of the same spec:
 *   C-1  new scripts were placed at random positions and overlapped each other
 *   C-2  a batch kept applying after one operation had failed, and reported success
 *   C-4  there was no way to replace a whole script, wrap blocks in a loop,
 *        delete a script or copy it to another sprite
 *   plus dryRun and the per-operation change summary
 *
 *   node scripts/test-ai-operations.js
 */
const {
    loadDslHelpers, loadOperationsExecutor, makeTarget, addSprite, addScripts, blocksWithOpcode, shadowValue, makeChecker
} = require('./lib/ai-test-helpers');

const H = loadDslHelpers();
const runOperations = loadOperationsExecutor(H);
const { check, finish } = makeChecker();

/** Apply DSL, run one operation, return the single operation result. */
function run (dsl, op, prep) {
    const { vm, target } = makeTarget();
    if (prep) prep(target);
    if (dsl) addScripts(H, target, dsl);
    // targetId 可以写成 '@opcode' 或 '@opcode#n'，这里换成该角色里第 n 块这种积木的真实 id
    const resolved = Object.assign({}, op);
    if (typeof resolved.targetId === 'string' && resolved.targetId.charAt(0) === '@') {
        const parts = resolved.targetId.substring(1).split('#');
        const block = blocksWithOpcode(target, parts[0])[Number(parts[1] || 0)];
        resolved.targetId = block ? block.id : 'missing-block';
    }
    const results = runOperations(vm, [resolved]).data.results;
    return { vm, target, res: results[0] };
}

/** Text of a block's variable / dropdown field. */
function fieldValue (target, opcode, field, nth) {
    const block = blocksWithOpcode(target, opcode)[nth || 0];
    return block && block.fields && block.fields[field] ? block.fields[field].value : undefined;
}

/** Opcode of the block plugged into an input slot (null when the slot holds a literal or is empty). */
function pluggedOpcode (target, block, inputName) {
    const input = block && block.inputs && block.inputs[inputName];
    if (!input || !input.block) return null;
    const plugged = target.blocks.getBlock(input.block);
    return plugged && !plugged.shadow ? plugged.opcode : null;
}

function installFakeExt (target) {
    target.runtime._blockInfo = [{
        id: 'myext',
        name: 'My Ext',
        menuInfo: { modes: { items: ['on', 'off'], acceptReporters: false } },
        blocks: [{
            info: { blockType: 'command', arguments: { NUM: { type: 'number', defaultValue: 3 }, MODE: { type: 'number', menu: 'modes' } } },
            json: {
                type: 'myext_do',
                args0: [
                    { name: 'NUM', type: 'input_value' },
                    { name: 'MODE', type: 'field_dropdown' }
                ]
            }
        }]
    }];
}

console.log('--- A-1 modify_input on fields ---');
{
    const { target, res } = run('event_whenkeypressed "space"\nlooks_say "hi"',
        { type: 'modify_input', sprite: 'Cat', targetId: '@event_whenkeypressed', inputName: 'KEY_OPTION', value: 'up arrow' });
    const hat = blocksWithOpcode(target, 'event_whenkeypressed')[0];
    check('the key is changed', res.success === true && fieldValue(target, 'event_whenkeypressed', 'KEY_OPTION') === 'up arrow',
        JSON.stringify(res));
    check('no stray input is left on the block', !hat.inputs.KEY_OPTION, JSON.stringify(hat.inputs));
}
{
    const { target, res } = run('event_whenkeypressed "space"\nlooks_say "hi"',
        { type: 'modify_input', sprite: 'Cat', targetId: '@event_whenkeypressed', inputName: 'KEY_OPTION', value: 'uparrow' });
    check('an invalid key is rejected', res.success === false && /not a valid option/.test(res.error || ''), JSON.stringify(res));
    check('the rejection suggests the closest option', /Did you mean "up arrow"\?/.test(res.error || ''), res.error);
    check('the field is left unchanged', fieldValue(target, 'event_whenkeypressed', 'KEY_OPTION') === 'space');
}
{
    const dsl = 'event_whenflagclicked\ndata_setvariableto $lives 3';
    const { target, res } = run(dsl + '\ndata_setvariableto $score 0',
        { type: 'modify_input', sprite: 'Cat', targetId: '@data_setvariableto', inputName: 'VARIABLE', value: 'score' });
    check('the block is re-pointed to another existing variable',
        res.success === true && fieldValue(target, 'data_setvariableto', 'VARIABLE', 0) === 'score', JSON.stringify(res));
}
{
    const { target, res } = run('event_whenflagclicked\ndata_setvariableto $score 0',
        { type: 'modify_input', sprite: 'Cat', targetId: '@data_setvariableto', inputName: 'VARIABLE', value: 'scroe' });
    check('a misspelled variable name is not silently created',
        res.success === false && /was not changed/.test(res.error || ''), JSON.stringify(res));
    check('the error lists the variables in scope', /In scope: .*score/.test(res.error || ''), res.error);
    check('the field is left unchanged', fieldValue(target, 'data_setvariableto', 'VARIABLE') === 'score');
    check('no stray variable was created', !Object.values(target.runtime.getTargetForStage().variables)
        .some(v => v.name === 'scroe'));
}
{
    const { target, res } = run('event_whenflagclicked\ndata_setvariableto $score 0',
        { type: 'modify_input', sprite: 'Cat', targetId: '@data_setvariableto', inputName: 'VARIABLE', value: '$health' });
    const stage = target.runtime.getTargetForStage();
    check('"$name" creates the variable, like the DSL does', res.success === true &&
        fieldValue(target, 'data_setvariableto', 'VARIABLE') === 'health' &&
        Object.values(stage.variables).some(v => v.name === 'health'), JSON.stringify(res));
    check('creating it is reported in the warnings', /"health" did not exist and was created/.test((res.warnings || []).join(' | ')),
        JSON.stringify(res));
}
{
    const { target, res } = run('event_whenflagclicked\nmotion_setrotationstyle "left-right"',
        { type: 'modify_input', sprite: 'Cat', targetId: '@motion_setrotationstyle', inputName: 'STYLE', value: "don't rotate" });
    check('a dropdown field is changed', res.success === true &&
        fieldValue(target, 'motion_setrotationstyle', 'STYLE') === "don't rotate", JSON.stringify(res));
}

console.log('--- A-2 / A-3 replacing a loop body ---');
const loopDsl = 'event_whenflagclicked\ncontrol_repeat 10\n  motion_movesteps 10\n  looks_say "x"\nlooks_say "after"';
{
    const { target, res } = run(loopDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_repeat', inputName: 'SUBSTACK', value: 'control_wait 0.5\nlooks_say "oops' });
    const text = H.collectTargetDsl(target)[0].dsl;
    check('malformed body text is rejected', res.success === false && /Unclosed string/.test(res.error || ''), JSON.stringify(res));
    check('the old body is kept', /motion_movesteps 10/.test(text) && /looks_say "x"/.test(text), text);
}
{
    const { target, res } = run(loopDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_repeat', inputName: 'SUBSTACK', value: 'motion_move_steps 5' });
    check('a misspelled opcode in the body is rejected', res.success === false && /Did you mean "motion_movesteps"/.test(res.error || ''),
        JSON.stringify(res));
    check('no block with the misspelled opcode was created', !Object.keys(target.blocks._blocks)
        .some(id => target.blocks._blocks[id].opcode === 'motion_move_steps'));
    check('the old body is kept', /motion_movesteps 10/.test(H.collectTargetDsl(target)[0].dsl));
}
{
    const { target, res } = run(loopDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_repeat', inputName: 'SUBSTACK', value: 'event_whenflagclicked\nmotion_movesteps 5' });
    check('body text that starts with a hat is rejected', res.success === false && /cannot start with a hat block/.test(res.error || ''),
        JSON.stringify(res));
    check('the old body is kept', /motion_movesteps 10/.test(H.collectTargetDsl(target)[0].dsl));
}
{
    const { target, res } = run(loopDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_repeat', inputName: 'SUBSTACK', value: 'control_wait 0.5\nlooks_say "new"' });
    const text = H.collectTargetDsl(target)[0].dsl;
    check('a valid body replaces the old one', res.success === true && /control_wait 0\.5/.test(text) && /looks_say "new"/.test(text),
        JSON.stringify(res));
    check('the blocks after the loop are untouched', /looks_say "after"/.test(text), text);
}
{
    const { target, res } = run(loopDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_repeat', inputName: 'SUBSTACK', value: null });
    const loop = blocksWithOpcode(target, 'control_repeat')[0];
    check('null clears the body', res.success === true && !loop.inputs.SUBSTACK, JSON.stringify(res));
}

console.log('--- A-4 valueDsl ---');
{
    const { target, res } = run('event_whenflagclicked\nmotion_movesteps 10',
        { type: 'modify_input', sprite: 'Cat', targetId: '@motion_movesteps', inputName: 'STEPS', valueDsl: '(operator_add 5 5)' });
    check('a reporter given as DSL is plugged into the slot', res.success === true &&
        pluggedOpcode(target, blocksWithOpcode(target, 'motion_movesteps')[0], 'STEPS') === 'operator_add', JSON.stringify(res));
}
{
    const { target, res } = run('event_whenflagclicked\ndata_setvariableto $score 0\nmotion_movesteps 10',
        { type: 'modify_input', sprite: 'Cat', targetId: '@motion_movesteps', inputName: 'STEPS', valueDsl: '$score' });
    const move = blocksWithOpcode(target, 'motion_movesteps')[0];
    const input = move.inputs.STEPS;
    const variableBlock = input && target.blocks.getBlock(input.block);
    check('a variable reference given as DSL is plugged in', res.success === true &&
        variableBlock && variableBlock.opcode === 'data_variable' && variableBlock.fields.VARIABLE.value === 'score',
        JSON.stringify(res));
}
{
    const { target, res } = run('event_whenflagclicked\nmotion_movesteps 10',
        { type: 'modify_input', sprite: 'Cat', targetId: '@motion_movesteps', inputName: 'STEPS', valueDsl: '(operator_add 5 5) (operator_add 1 1)' });
    check('valueDsl with more than one expression is rejected', res.success === false && /exactly one expression/.test(res.error || ''),
        JSON.stringify(res));
    check('the slot is left unchanged', shadowValue(target, blocksWithOpcode(target, 'motion_movesteps')[0], 'STEPS') === 10);
}
{
    const { target, res } = run('event_whenflagclicked\nmotion_movesteps 10',
        { type: 'modify_input', sprite: 'Cat', targetId: '@motion_movesteps', inputName: 'STEPS', value: '(operator_add 5 5)' });
    check('a plain value is still a literal (use valueDsl for reporters)', res.success === true &&
        pluggedOpcode(target, blocksWithOpcode(target, 'motion_movesteps')[0], 'STEPS') === null, JSON.stringify(res));
}

console.log('--- A-7 boolean slots ---');
const ifDsl = 'event_whenflagclicked\ncontrol_if (sensing_mousedown)\n  looks_say "x"';
{
    const { target, res } = run(ifDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_if', inputName: 'CONDITION', value: '(operator_not (sensing_mousedown))' });
    check('a literal in a boolean slot is rejected', res.success === false && /is a boolean slot/.test(res.error || ''), JSON.stringify(res));
    check('the existing condition is kept', pluggedOpcode(target, blocksWithOpcode(target, 'control_if')[0], 'CONDITION') === 'sensing_mousedown');
}
{
    const { target, res } = run(ifDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_if', inputName: 'CONDITION', valueDsl: '(operator_not (sensing_mousedown))' });
    check('a boolean reporter given as DSL replaces the condition', res.success === true &&
        pluggedOpcode(target, blocksWithOpcode(target, 'control_if')[0], 'CONDITION') === 'operator_not', JSON.stringify(res));
}
{
    const { target, res } = run(ifDsl, { type: 'modify_input', sprite: 'Cat', targetId: '@control_if', inputName: 'CONDITION', value: null });
    check('null clears a boolean slot', res.success === true && !blocksWithOpcode(target, 'control_if')[0].inputs.CONDITION,
        JSON.stringify(res));
}

console.log('--- A-5 add_script with several scripts ---');
{
    const { target, res } = run('', { type: 'add_script', sprite: 'Cat',
        script: 'event_whenflagclicked\nlooks_say "a"\n\nevent_whenkeypressed "space"\nlooks_say "b"' });
    check('blank-line separated scripts are added as separate stacks', res.success === true && res.scriptsCreated === 2,
        JSON.stringify(res));
    check('two top-level scripts exist', H.collectTargetDsl(target).length === 2, JSON.stringify(H.collectTargetDsl(target)));
    const keyHat = blocksWithOpcode(target, 'event_whenkeypressed')[0];
    check('the second hat is top-level, not chained into the first script', keyHat && keyHat.topLevel === true && keyHat.parent === null);
}
{
    const { target, res } = run('', { type: 'add_script', sprite: 'Cat',
        script: 'event_whenflagclicked\nlooks_say "a"\nevent_whenkeypressed "space"\nlooks_say "b"' });
    check('two hats without a blank line are rejected', res.success === false && /a hat block can only be the first line/.test(res.error || ''),
        JSON.stringify(res));
    check('nothing was added', H.collectTargetDsl(target).length === 0);
}
{
    const { target, res } = run('', { type: 'add_script', sprite: 'Cat',
        script: 'define walk (steps)\n  motion_movesteps %steps\n\nevent_whenflagclicked\ncall "walk %s" 10' });
    check('a define and its call can be submitted in one add_script', res.success === true, JSON.stringify(res));
    check('the call references the definition', res.success === true && blocksWithOpcode(target, 'procedures_call').length === 1 &&
        blocksWithOpcode(target, 'procedures_definition').length === 1);
}
{
    const { target, res } = run('', { type: 'add_script', sprite: 'Cat',
        script: 'event_whenflagclicked\nlooks_say "a"\n\nbogus_block 1' });
    check('when one script of a batch is invalid the whole text is rejected', res.success === false, JSON.stringify(res));
    check('the valid script of that batch was not added either', H.collectTargetDsl(target).length === 0);
}

console.log('--- C-6 insert_blocks ---');
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "hi"');
    const sayId = Object.keys(target.blocks._blocks).find(id => target.blocks._blocks[id].opcode === 'looks_say');
    const res = runOperations(vm, [{ type: 'insert_blocks', targetId: sayId, position: 'after', blocks: 'event_broadcast "go"\ncontrol_wait 1' }])
        .data.results[0];
    check('insert_blocks accepts a broadcast block as the first inserted block', res.success === true, JSON.stringify(res));
    check('the broadcast and the wait were inserted',
        blocksWithOpcode(target, 'event_broadcast').length === 1 && blocksWithOpcode(target, 'control_wait').length === 1);
}
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "hi"');
    const sayId = Object.keys(target.blocks._blocks).find(id => target.blocks._blocks[id].opcode === 'looks_say');
    const res = runOperations(vm, [{ type: 'insert_blocks', targetId: sayId, position: 'after', blocks: 'event_whenkeypressed "space"\nlooks_say "x"' }])
        .data.results[0];
    check('insert_blocks still rejects content that starts with a real hat', res.success === false && /is a hat block/.test(res.error || ''),
        JSON.stringify(res));
}

console.log('--- S1-5 inputName checks ---');
{
    const { vm, target } = makeTarget();
    installFakeExt(target);
    addScripts(H, target, 'event_whenflagclicked\nmyext_do 1 "on"');
    const ext = blocksWithOpcode(target, 'myext_do')[0];
    const res = runOperations(vm, [{ type: 'modify_input', targetId: ext.id, inputName: 'NO_SUCH_INPUT', value: 5 }]).data.results[0];
    check('an unknown inputName on an extension block is rejected', res.success === false && /has no input named "NO_SUCH_INPUT"/.test(res.error || ''),
        JSON.stringify(res));
    check('no stray input was attached to the extension block', !ext.inputs.NO_SUCH_INPUT, JSON.stringify(ext.inputs));
}
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nmotion_movesteps 10');
    const move = blocksWithOpcode(target, 'motion_movesteps')[0];
    const res = runOperations(vm, [{ type: 'modify_input', sprite: 'Cat', targetId: move.id, value: 5 }]).data.results[0];
    check('a missing inputName is rejected', res.success === false && /inputName is required/.test(res.error || ''), JSON.stringify(res));
    check('the slot is left unchanged', shadowValue(target, move, 'STEPS') === 10);
}

console.log('--- C-1 new scripts are placed in free space ---');
/** 估算尺寸下互相重叠的脚本对数 */
function countOverlappingPairs (target) {
    const blockMap = target.blocks._blocks;
    const boxes = Object.keys(blockMap).map(id => blockMap[id])
        .filter(b => b.topLevel && !b.shadow)
        .map(b => H.estimateScriptBox(H.dslLinesFromBlocks(blockMap, b.id, target.runtime), b.x, b.y));
    let overlaps = 0;
    for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i];
            const b = boxes[j];
            if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) overlaps++;
        }
    }
    return { overlaps, boxes };
}
{
    const { vm, target } = makeTarget();
    const res = runOperations(vm, [1, 2, 3, 4, 5].map(i => ({
        type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "script number ' + i + '"'
    })));
    const { overlaps, boxes } = countOverlappingPairs(target);
    check('five added scripts are five separate stacks', boxes.length === 5 && res.data.applied === 5,
        JSON.stringify({ boxes: boxes.length, applied: res.data.applied }));
    check('no two of them overlap', overlaps === 0, overlaps + ' overlapping pair(s)');
    check('they are laid out in a row from the top left', boxes[0].x === 100 && boxes[0].y === 100 &&
        boxes.every(b => b.y === 100), JSON.stringify(boxes.map(b => [b.x, b.y])));
}
{
    const { vm, target } = makeTarget();
    runOperations(vm, [{ type: 'add_script', sprite: 'Cat',
        script: 'event_whenflagclicked\nlooks_say "one"\n\nevent_whenflagclicked\nlooks_say "two"' }]);
    const { overlaps } = countOverlappingPairs(target);
    check('several scripts from one add_script do not overlap either', overlaps === 0, overlaps + ' overlapping pair(s)');
}
{
    const { vm, target } = makeTarget();
    // 一个已经摆在很右边的脚本：新脚本不应该和它重叠
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "existing"');
    const existing = Object.keys(target.blocks._blocks).map(id => target.blocks._blocks[id]).find(b => b.topLevel);
    existing.x = 1800;
    existing.y = 500;
    runOperations(vm, [{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "new"' }]);
    const { overlaps } = countOverlappingPairs(target);
    check('a new script avoids a script the user placed elsewhere', overlaps === 0, overlaps + ' overlapping pair(s)');
}

console.log('--- replace_script ---');
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "old"\nlooks_say "older"');
    const topId = Object.keys(target.blocks._blocks).find(id => target.blocks._blocks[id].topLevel);
    target.blocks.getBlock(topId).x = 777;
    target.blocks.getBlock(topId).y = 333;
    const res = runOperations(vm, [{ type: 'replace_script', sprite: 'Cat', targetId: topId,
        script: 'event_whenflagclicked\ncontrol_repeat 5\n  looks_say "new"' }]).data.results[0];
    const top = target.blocks.getBlock(topId);
    check('the script is replaced', res.success === true && /control_repeat 5/.test(H.serializeScriptDsl(target, topId)),
        JSON.stringify(res));
    check('it keeps its top block id', !!top && top.topLevel === true);
    check('it keeps its place on the workspace', top && top.x === 777 && top.y === 333, top && JSON.stringify([top.x, top.y]));
    check('the old blocks are gone', H.collectTargetDsl(target).length === 1 &&
        !H.collectTargetDsl(target)[0].dsl.includes('older'));
    check('the change summary shows one changed script with before and after',
        res.change && res.change.changed === 1 && res.change.scripts[0].status === 'changed' &&
        /looks_say "old"/.test(res.change.scripts[0].before) && /control_repeat 5/.test(res.change.scripts[0].script),
        JSON.stringify(res.change));
}
{
    // 被替换的是自定义积木的定义：已有的调用按参数 id 对齐，必须继续有效
    const { vm, target } = makeTarget();
    addScripts(H, target, 'define walk (steps)\n  motion_movesteps %steps\n\nevent_whenflagclicked\ncall "walk %s" 10');
    const call = blocksWithOpcode(target, 'procedures_call')[0];
    const oldArgId = Object.keys(call.inputs)[0];
    const defineTop = Object.keys(target.blocks._blocks).find(id => target.blocks._blocks[id].opcode === 'procedures_definition');
    const res = runOperations(vm, [{ type: 'replace_script', sprite: 'Cat', targetId: defineTop,
        script: 'define walk (steps)\n  motion_movesteps %steps\n  looks_say %steps' }]).data.results[0];
    const prototype = blocksWithOpcode(target, 'procedures_definition')[0];
    const prototypeBlock = target.blocks.getBlock(prototype.inputs.custom_block.block);
    check('a replaced definition is rebuilt', res.success === true && /looks_say %steps/.test(H.serializeScriptDsl(target, defineTop)),
        JSON.stringify(res));
    check('the existing call still matches the definition (same argument id)',
        prototypeBlock.mutation.argumentids === JSON.stringify([oldArgId]),
        prototypeBlock.mutation.argumentids + ' vs ' + JSON.stringify([oldArgId]));
}
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "keep me"');
    const topId = Object.keys(target.blocks._blocks).find(id => target.blocks._blocks[id].topLevel);
    const res = runOperations(vm, [{ type: 'replace_script', sprite: 'Cat', targetId: topId, script: 'event_whenflagclicked\nbogus_block 1' }]);
    check('invalid replacement text is rejected', res.success === false && res.data.applied === 0, JSON.stringify(res));
    check('the old script is untouched', /looks_say "keep me"/.test(H.serializeScriptDsl(target, topId)));
}

console.log('--- wrap_blocks ---');
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nmotion_movesteps 10\nlooks_say "hi"\nlooks_nextcostume');
    const move = blocksWithOpcode(target, 'motion_movesteps')[0];
    const say = blocksWithOpcode(target, 'looks_say')[0];
    const res = runOperations(vm, [{ type: 'wrap_blocks', sprite: 'Cat', firstId: move.id, lastId: say.id, wrapper: 'control_forever' }]).data.results[0];
    check('the blocks are wrapped', res.success === true && res.blocksWrapped === 2, JSON.stringify(res));
    check('the script reads as expected', H.collectTargetDsl(target)[0].dsl ===
        'event_whenflagclicked\ncontrol_forever\n  motion_movesteps 10\n  looks_say "hi"\nlooks_nextcostume',
        H.collectTargetDsl(target)[0].dsl);
    const loop = blocksWithOpcode(target, 'control_forever')[0];
    check('the loop has exactly the two wrapped blocks inside',
        loop.inputs.SUBSTACK.block === move.id && target.blocks.getBlock(say.id).next === null);
}
{
    // 不写 lastId：从 firstId 包到这条链的末尾
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "a"\nmotion_movesteps 10\nlooks_nextcostume');
    const say = blocksWithOpcode(target, 'looks_say')[0];
    const res = runOperations(vm, [{ type: 'wrap_blocks', sprite: 'Cat', firstId: say.id, wrapper: 'control_if (sensing_mousedown)' }]).data.results[0];
    check('without lastId everything to the end of the stack is wrapped', res.success === true &&
        H.collectTargetDsl(target)[0].dsl === 'event_whenflagclicked\ncontrol_if (sensing_mousedown)\n  looks_say "a"\n  motion_movesteps 10\n  looks_nextcostume',
        H.collectTargetDsl(target)[0].dsl);
}
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "a"');
    const hat = blocksWithOpcode(target, 'event_whenflagclicked')[0];
    const say = blocksWithOpcode(target, 'looks_say')[0];
    const res = runOperations(vm, [{ type: 'wrap_blocks', sprite: 'Cat', firstId: hat.id, wrapper: 'control_forever' }]).data.results[0];
    check('a hat block cannot be wrapped', res.success === false && /cannot be a hat block/.test(res.error || ''), JSON.stringify(res));
    const res2 = runOperations(vm, [{ type: 'wrap_blocks', sprite: 'Cat', firstId: say.id, wrapper: 'looks_say "x"' }]).data.results[0];
    check('the wrapper must be a C-block', res2.success === false && /wrapper must be a single C-block/.test(res2.error || ''),
        JSON.stringify(res2));
    check('the script is untouched after the rejected wraps', H.collectTargetDsl(target)[0].dsl === 'event_whenflagclicked\nlooks_say "a"');
}

console.log('--- delete_script and duplicate_script ---');
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "a"\n\nevent_whenkeypressed "x"\nlooks_say "b"');
    const keyHat = blocksWithOpcode(target, 'event_whenkeypressed')[0];
    const sayInside = blocksWithOpcode(target, 'looks_say')[1];
    const res = runOperations(vm, [{ type: 'delete_script', sprite: 'Cat', targetId: sayInside.id }]).data.results[0];
    check('delete_script removes the whole script from any block inside it', res.success === true &&
        H.collectTargetDsl(target).length === 1 && !target.blocks.getBlock(keyHat.id), JSON.stringify(res));
    check('the other script is untouched', /looks_say "a"/.test(H.collectTargetDsl(target)[0].dsl));
}
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'define walk (steps)\n  motion_movesteps %steps\n\nevent_whenflagclicked\ncall "walk %s" 10');
    const defineTop = Object.keys(target.blocks._blocks).find(id => target.blocks._blocks[id].opcode === 'procedures_definition');
    const res = runOperations(vm, [{ type: 'delete_script', sprite: 'Cat', targetId: defineTop }]).data.results[0];
    check('deleting a definition warns that it is still called', res.success === true &&
        /still called by 1 block/.test((res.warnings || []).join(' | ')), JSON.stringify(res));
}
{
    const { vm, target } = makeTarget();
    const dog = addSprite(vm, 'Dog');
    addScripts(H, target, 'event_whenkeypressed "space"\nmotion_movesteps 10\nlooks_say "woof"');
    const keyHat = blocksWithOpcode(target, 'event_whenkeypressed')[0];
    const res = runOperations(vm, [{ type: 'duplicate_script', sprite: 'Cat', targetId: keyHat.id, to_sprite: 'Dog' }]).data.results[0];
    check('the script is copied to the other sprite', res.success === true && H.collectTargetDsl(dog).length === 1 &&
        H.collectTargetDsl(dog)[0].dsl === 'event_whenkeypressed "space"\nmotion_movesteps 10\nlooks_say "woof"', JSON.stringify(res));
    check('the original script stays where it was', H.collectTargetDsl(target).length === 1);
    check('the summary attributes the change to the destination sprite',
        res.change && res.change.sprite === 'Dog' && res.change.added === 1, JSON.stringify(res.change));
}
{
    // 调用了另一个角色里的自定义积木：那个角色没有定义，复制应当被拒绝并说明原因
    const { vm, target } = makeTarget();
    const dog = addSprite(vm, 'Dog');
    addScripts(H, target, 'define walk (steps)\n  motion_movesteps %steps\n\nevent_whenflagclicked\ncall "walk %s" 10');
    const flagHat = blocksWithOpcode(target, 'event_whenflagclicked')[0];
    const res = runOperations(vm, [{ type: 'duplicate_script', sprite: 'Cat', targetId: flagHat.id, to_sprite: 'Dog' }]).data.results[0];
    check('a script calling an undefined custom block is not copied', res.success === false && H.collectTargetDsl(dog).length === 0,
        JSON.stringify(res));
    check('the error says how to fix it', /copy the "define" script as well/.test(res.error || ''), res.error);
    const missing = runOperations(vm, [{ type: 'duplicate_script', sprite: 'Cat', targetId: flagHat.id, to_sprite: 'Nobody' }]).data.results[0];
    check('an unknown destination sprite is rejected', missing.success === false && /Sprite not found: Nobody/.test(missing.error || ''));
}

console.log('--- C-2 the whole batch is validated before anything is applied ---');
{
    const { vm, target } = makeTarget();
    const res = runOperations(vm, [
        { type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "first"' },
        { type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nmotion_move_steps 5' },
        { type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "third"' }
    ]);
    check('nothing is applied when one operation is invalid', res.data.applied === 0 && H.collectTargetDsl(target).length === 0,
        JSON.stringify(res.data));
    check('the result reports 1 failed and 2 not executed', res.data.failed === 1 && res.data.skipped === 2,
        JSON.stringify({ failed: res.data.failed, skipped: res.data.skipped }));
    check('the top-level result is not reported as a success', res.success === false);
    check('the invalid operation carries the validation error',
        /Did you mean "motion_movesteps"/.test(res.data.results[1].error || ''), JSON.stringify(res.data.results[1]));
    check('the valid operations say they were not executed', res.data.results[0].skipped === true &&
        /Not executed/.test(res.data.results[0].error || ''), JSON.stringify(res.data.results[0]));
}
{
    // 执行到一半失败：后面的操作不再执行
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "hi"');
    const say = blocksWithOpcode(target, 'looks_say')[0];
    const res = runOperations(vm, [
        { type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "added"' },
        { type: 'insert_blocks', targetId: say.id, position: 'body_start', blocks: 'control_wait 1' },
        { type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "never"' }
    ]);
    check('the operations before the failing one were applied', res.data.applied === 1 && /looks_say "added"/.test(
        H.collectTargetDsl(target).map(s => s.dsl).join('\n')), JSON.stringify(res.data));
    check('the failing operation is reported', res.data.failed === 1 && /has no body slot/.test(res.data.results[1].error || ''),
        JSON.stringify(res.data.results[1]));
    check('the operations after it are not executed', res.data.skipped === 1 && !/looks_say "never"/.test(
        H.collectTargetDsl(target).map(s => s.dsl).join('\n')), JSON.stringify(res.data.results[2]));
}
{
    const { vm, target } = makeTarget();
    const res = runOperations(vm, [{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "fine"' },
        { type: 'fly_to_the_moon' }]);
    check('an unknown operation type stops the whole batch', res.data.applied === 0 &&
        /Unknown operation type/.test(res.data.results[1].error || ''), JSON.stringify(res.data));
}

console.log('--- dryRun ---');
{
    const { vm, target } = makeTarget();
    addScripts(H, target, 'event_whenflagclicked\nlooks_say "keep"');
    const say = blocksWithOpcode(target, 'looks_say')[0];
    const res = runOperations(vm, [
        { type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nmotion_movesteps 10' },
        { type: 'modify_input', targetId: say.id, inputName: 'MESSAGE', value: 'changed' }
    ], {}, { dryRun: true });
    check('a dry run changes nothing', H.collectTargetDsl(target)[0].dsl === 'event_whenflagclicked\nlooks_say "keep"' &&
        H.collectTargetDsl(target).length === 1, H.collectTargetDsl(target).map(s => s.dsl).join(' / '));
    check('it reports that it was a dry run', res.data.dryRun === true && res.data.results.every(r => r.dryRun === true),
        JSON.stringify(res.data));
    check('it shows the script that would be written', /motion_movesteps 10/.test(res.data.results[0].script || ''),
        JSON.stringify(res.data.results[0]));
    const bad = runOperations(vm, [{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nbogus_block' }], {}, { dryRun: true });
    check('a dry run still reports invalid operations', bad.success === false && /unknown opcode "bogus_block"/.test(bad.data.results[0].error || ''),
        JSON.stringify(bad.data));
}

console.log('--- change summaries ---');
{
    const { vm, target } = makeTarget();
    const res = runOperations(vm, [{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_sayforsecs "hello" 2' }]);
    const change = res.data.results[0].change;
    check('add_script reports one added script with its text', change && change.sprite === 'Cat' && change.added === 1 &&
        change.scripts[0].status === 'added' && /looks_sayforsecs "hello" 2/.test(change.scripts[0].script), JSON.stringify(change));
    const say = blocksWithOpcode(target, 'looks_sayforsecs')[0];
    const modified = runOperations(vm, [{ type: 'modify_input', targetId: say.id, inputName: 'SECS', value: 5 }]).data.results[0].change;
    check('modify_input reports the script before and after', modified && modified.changed === 1 &&
        /"hello" 2/.test(modified.scripts[0].before) && /"hello" 5/.test(modified.scripts[0].script), JSON.stringify(modified));
}


console.log('--- tolerant operations parsing ---');
{
    const { vm, target } = makeTarget();
    // 模型偶发把完整 JSON 数组后跟一段重发内容：第一个完整值应被救回，尾部忽略并给出警告
    const good = JSON.stringify([{ type: 'add_script', sprite: 'Cat', script: 'event_whenflagclicked\nlooks_say "hi"' }]);
    const res = runOperations(vm, good + good);
    check('operations string with trailing duplicated content recovers the first complete value',
        res.success === true && res.data.applied === 1 && blocksWithOpcode(target, 'looks_say').length === 1,
        JSON.stringify(res.data));
    check('the recovery is reported as a warning', Array.isArray(res.data.warnings) &&
        /extra characters after a complete JSON value/.test(res.data.warnings[0] || ''), JSON.stringify(res.data.warnings));

    const { vm: vm2, target: target2 } = makeTarget();
    // 双层编码的字符串也要能解开
    const res2 = runOperations(vm2, JSON.stringify(good));
    check('double-encoded operations string still applies', res2.success === true &&
        blocksWithOpcode(target2, 'looks_say').length === 1, JSON.stringify(res2.data));

    // 截断的 JSON 无法救回：报错要明说截断并建议拆小批次
    const res3 = runOperations(vm2, good.slice(0, good.length - 6));
    check('truncated operations string fails with a truncation hint', res3.success === false &&
        /truncated/i.test(res3.error || ''), res3.error);
}

finish('AI operations');
