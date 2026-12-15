/**
 * DSL parser and validator regression tests.
 *
 * Covers the fixes for the parser-level problems listed in specs/AI编程DSL优化Spec.md:
 * omitted arguments, invalid dropdown values, misspelled opcodes, custom-block arguments,
 * the "()" empty slot, indentation, field positions, line numbers and the hat predicate.
 *
 * Every check runs the real parser, validator and builder from desktop-hoc.jsx against a
 * real scratch-vm target.
 *
 *   node scripts/test-dsl-validation.js
 */
const {
    loadDslHelpers, makeTarget, addScript, blocksWithOpcode, shadowValue, makeChecker
} = require('./lib/ai-test-helpers');

const H = loadDslHelpers();
const { check, finish } = makeChecker();

/** parse + validate; builds the blocks too when validation passes */
function run (dsl, prep) {
    const { target } = makeTarget();
    if (prep) prep(target);
    const parsed = H.parseScratchDSL(dsl, target);
    const validation = H.validateParsedScript(parsed, target);
    const out = {
        target, parsed,
        errors: validation.errors,
        warnings: (parsed.warnings || []).concat(validation.warnings)
    };
    if (!validation.errors.length) {
        H.buildScriptBlocks(parsed, target).blocks.forEach(b => target.blocks.createBlock(b));
    }
    return out;
}

const hasError = (out, pattern) => out.errors.some(e => pattern.test(e));
const hasWarning = (out, pattern) => out.warnings.some(w => pattern.test(w));

console.log('--- omitted arguments use the palette default ---');
{
    const out = run('event_whenflagclicked\ncontrol_repeat\n  motion_movesteps 10');
    check('repeat without a count is accepted', out.errors.length === 0, out.errors.join(' | '));
    check('repeat without a count uses 10, not an empty slot',
        shadowValue(out.target, blocksWithOpcode(out.target, 'control_repeat')[0], 'TIMES') === 10,
        'errors: ' + out.errors.join(' | '));
    check('the warning states the value that was used', hasWarning(out, /TIMES was omitted; using Scratch's default \(10\)/),
        out.warnings.join(' | '));
}
{
    const out = run('event_whenflagclicked\nlooks_sayforsecs "hi"');
    const say = blocksWithOpcode(out.target, 'looks_sayforsecs')[0];
    check('say for secs without a duration uses 2', !out.errors.length && shadowValue(out.target, say, 'SECS') === 2);
    check('say for secs keeps the message', shadowValue(out.target, say, 'MESSAGE') === 'hi');
}
{
    const out = run('event_whenflagclicked\nmotion_setrotationstyle');
    check('set rotation style without an option is accepted', out.errors.length === 0, out.errors.join(' | '));
    check('set rotation style without an option falls back to the first option',
        blocksWithOpcode(out.target, 'motion_setrotationstyle')[0].fields.STYLE.value === 'left-right');
    check('a field without a default is an error, not a warning',
        hasError(run('event_whenbroadcastreceived'), /BROADCAST_OPTION is required and has no default/));
}

console.log('--- dropdown options are validated ---');
{
    const out = run('event_whenflagclicked\nmotion_setrotationstyle "sideways"');
    check('an invalid rotation style is rejected', hasError(out, /STYLE "sideways" is not a valid option/), out.errors.join(' | '));
    check('the rejection lists the legal options', hasError(out, /"left-right" \| "don't rotate" \| "all around"/), out.errors.join(' | '));
}
check('operator_mathop rejects "squareroot"',
    hasError(run('event_whenflagclicked\noperator_mathop "squareroot" 9'), /OPERATOR "squareroot" is not a valid option/));
check('operator_mathop accepts "sqrt"',
    run('event_whenflagclicked\noperator_mathop "sqrt" 9').errors.length === 0);
check('control_stop rejects "everything"',
    hasError(run('event_whenflagclicked\ncontrol_stop "everything"'), /STOP_OPTION "everything" is not a valid option/));
{
    const out = run('event_whenflagclicked\nlooks_changeeffectby "color" 25');
    check('a differently-cased option is applied with the canonical spelling',
        out.errors.length === 0 && hasWarning(out, /EFFECT "color" was applied as "COLOR"/), out.warnings.join(' | '));
    check('the block stores the canonical option',
        blocksWithOpcode(out.target, 'looks_changeeffectby')[0].fields.EFFECT.value === 'COLOR');
}
{
    const out = run('event_whenkeypressed "up arrow"\nlooks_say "x"');
    check('a valid key is accepted', out.errors.length === 0, out.errors.join(' | '));
}

console.log('--- misspelled opcodes ---');
check('a typo gets the closest opcode suggested',
    hasError(run('event_whenflagclicked\nmotion_move_steps 5'), /unknown opcode "motion_move_steps"\. Did you mean "motion_movesteps"\?/),
    'expected a suggestion');
{
    const out = run('event_whenflagclicked\nMotion_MoveSteps 5');
    check('wrong case is applied as the canonical opcode',
        out.errors.length === 0 && blocksWithOpcode(out.target, 'motion_movesteps').length === 1, out.errors.join(' | '));
    check('wrong case produces a warning, not silence', hasWarning(out, /was written as "motion_movesteps"/), out.warnings.join(' | '));
}
{
    const errors = run('event_whenflagclicked\nzzz_qqq 1').errors.join(' | ');
    check('an opcode with no close match is reported without a misleading suggestion',
        /unknown opcode "zzz_qqq"/.test(errors) && !/Did you mean/.test(errors), errors);
    check('the hint no longer sends the model to the extension library for a typo',
        !/未加载或未知的扩展积木/.test(errors), errors);
}

console.log('--- custom blocks ---');
{
    const dsl = [
        'define inner (n)',
        '  looks_say %n',
        '',
        'define outer (m)',
        '  call "inner %s" %m',
        '',
        'event_whenflagclicked',
        'call "outer %s" 5'
    ].join('\n');
    const { target } = makeTarget();
    const checked = H.parseAndValidateDslScripts(dsl, target);
    check('forwarding an argument to another custom block validates', checked.success, checked.error);
    if (checked.success) {
        checked.parsedScripts.forEach(parsed => {
            H.buildScriptBlocks(parsed, target).blocks.forEach(b => target.blocks.createBlock(b));
        });
        const innerCalls = blocksWithOpcode(target, 'procedures_call')
            .filter(b => b.mutation && b.mutation.proccode === 'inner %s');
        const call = innerCalls[0];
        const argInput = call && call.inputs[Object.keys(call.inputs)[0]];
        const argBlock = argInput && target.blocks.getBlock(argInput.block);
        check('the forwarded argument becomes an argument reporter',
            !!argBlock && argBlock.opcode === 'argument_reporter_string_number' && argBlock.fields.VALUE.value === 'm',
            argBlock ? argBlock.opcode : 'no argument block');
        check('it is no longer the text "[object Object]"', !(argBlock && argBlock.opcode === 'text'));
    }
}
{
    const dsl = [
        'define inner <flag>',
        '  looks_say "x"',
        '',
        'define outer <g>',
        '  call "inner %b" %g',
        '',
        'event_whenflagclicked',
        'call "outer %b" (sensing_mousedown)'
    ].join('\n');
    const { target } = makeTarget();
    const checked = H.parseAndValidateDslScripts(dsl, target);
    check('forwarding a boolean argument validates', checked.success, checked.error);
    if (checked.success) {
        checked.parsedScripts.forEach(parsed => {
            H.buildScriptBlocks(parsed, target).blocks.forEach(b => target.blocks.createBlock(b));
        });
        const call = blocksWithOpcode(target, 'procedures_call')
            .filter(b => b.mutation && b.mutation.proccode === 'inner %b')[0];
        const argInput = call && call.inputs[Object.keys(call.inputs)[0]];
        const argBlock = argInput && target.blocks.getBlock(argInput.block);
        check('the forwarded boolean becomes a boolean argument reporter',
            !!argBlock && argBlock.opcode === 'argument_reporter_boolean',
            argBlock ? argBlock.opcode : 'no argument block');
    }
}
{
    const dsl = 'define jump (how high)\n  motion_movesteps %"how high"\n\nevent_whenflagclicked\ncall "jump %s" 10';
    const { target } = makeTarget();
    const checked = H.parseAndValidateDslScripts(dsl, target);
    check('an argument name with a space can be quoted', checked.success, checked.error);
    const bare = H.parseAndValidateDslScripts('define jump (how high)\n  motion_movesteps %how high', target);
    check('the unquoted form still reports the problem at the argument name',
        !bare.success && /%how 不在最近的 define 参数列表中/.test(bare.error || ''), bare.error);
    if (checked.success) {
        checked.parsedScripts.forEach(parsed => {
            H.buildScriptBlocks(parsed, target).blocks.forEach(b => target.blocks.createBlock(b));
        });
        const scripts = H.collectTargetDsl(target);
        const define = scripts.map(s => s.dsl).find(text => text.indexOf('define') === 0);
        check('the define is read back with the quoted argument name', /%"how high"/.test(define), define);
    }
}
{
    const dsl = 'define walk (steps)\n  motion_movesteps %steps\n\nevent_whenflagclicked\ncall "walk %s" ""';
    const { target } = makeTarget();
    const checked = H.parseAndValidateDslScripts(dsl, target);
    check('an empty string is a valid call argument', checked.success, checked.error);
    if (checked.success) {
        checked.parsedScripts.forEach(parsed => {
            H.buildScriptBlocks(parsed, target).blocks.forEach(b => target.blocks.createBlock(b));
        });
        const text = H.collectTargetDsl(target).map(s => s.dsl).find(dslText => dslText.indexOf('call') >= 0);
        check('the empty argument survives a read-back', /call "walk %s" ""/.test(text), text);
    }
}

console.log('--- the "()" empty slot ---');
{
    const out = run('event_whenflagclicked\ncontrol_if (operator_and () (operator_lt 1 2))\n  looks_say "x"');
    const and = blocksWithOpcode(out.target, 'operator_and')[0];
    check('() leaves the first operand empty',
        out.errors.length === 0 && !!and && !and.inputs.OPERAND1, out.errors.join(' | '));
    check('the second operand stays in the second slot',
        !!and && !!and.inputs.OPERAND2 && target_op(and.inputs.OPERAND2.block, out.target) === 'operator_lt');
}
function target_op (id, target) {
    const block = target.blocks.getBlock(id);
    return block ? block.opcode : null;
}
{
    // an `and` whose first operand is empty and whose second is filled
    const { target } = makeTarget();
    addScript(H, target, 'event_whenflagclicked\ncontrol_if (operator_and () (operator_lt 1 2))\n  looks_say "x"');
    const text = H.collectTargetDsl(target)[0].dsl;
    check('an empty boolean slot followed by a value is written as ()',
        /\(operator_and \(\) \(operator_lt 1 2\)\)/.test(text), text);
    const round = run(text);
    check('that text applies again with the operands in the same slots', round.errors.length === 0, round.errors.join(' | '));
    const and = blocksWithOpcode(round.target, 'operator_and')[0];
    check('after the round trip the first operand is still empty', !!and && !and.inputs.OPERAND1);
}
{
    const out = run('event_whenflagclicked\ncontrol_if (operator_and (sensing_mousedown))\n  looks_say "x"');
    const text = H.collectTargetDsl(out.target)[0].dsl;
    check('a trailing empty boolean slot is still omitted', /\(operator_and \(sensing_mousedown\)\)/.test(text), text);
}

console.log('--- indentation ---');
{
    const out = run('event_whenflagclicked\ncontrol_repeat 10\n  control_repeat 10\n    motion_movesteps 10\n looks_say "x"');
    const outer = blocksWithOpcode(out.target, 'control_repeat')[0];
    const inner = blocksWithOpcode(out.target, 'control_repeat')[1];
    check('a block indented by one space stays inside the loop',
        out.errors.length === 0 && !!outer && outer.inputs.SUBSTACK && outer.inputs.SUBSTACK.block === inner.id,
        out.errors.join(' | '));
    check('the odd indentation is pointed out', hasWarning(out, /indented by 1 space/), out.warnings.join(' | '));
}
{
    const out = run('event_whenflagclicked\ncontrol_if_else (sensing_mousedown)\n  looks_say "a"\nelse\nlooks_say "b"');
    check('an unindented block under "else" is an error', hasError(out, /is not indented under "else"/), out.errors.join(' | '));
    check('the error says the block would run unconditionally', hasError(out, /run after the control_if_else block/),
        out.errors.join(' | '));
}
{
    const out = run('event_whenflagclicked\ncontrol_if_else (sensing_mousedown)\n  looks_say "a"\nelse\n  looks_say "b"');
    const ifElse = blocksWithOpcode(out.target, 'control_if_else')[0];
    const says = blocksWithOpcode(out.target, 'looks_say');
    const elseFirst = target_op(ifElse.inputs.SUBSTACK2.block, out.target);
    check('a correctly indented else branch is accepted', out.errors.length === 0, out.errors.join(' | '));
    check('both blocks are in the script', says.length === 2 && elseFirst === 'looks_say');
}
{
    const out = run('event_whenflagclicked\ncontrol_repeat 10\n    motion_movesteps 10');
    const repeat = blocksWithOpcode(out.target, 'control_repeat')[0];
    check('indenting two levels at once goes into the nearest C-block', out.errors.length === 0 &&
        !!repeat.inputs.SUBSTACK, out.errors.join(' | '));
}
check('a second "else" for the same block is an error',
    hasError(run('event_whenflagclicked\ncontrol_if_else (sensing_mousedown)\n  looks_say "a"\nelse\n  looks_say "b"\nelse\n  looks_say "c"'),
        /两个 "else"/));
check('indenting under a block without a body slot is still an error',
    hasError(run('event_whenflagclicked\nlooks_say "x"\n  motion_movesteps 1'), /no body slot/));

console.log('--- error line numbers ---');
{
    const out = run('event_whenflagclicked\nlooks_say "a"\ncontrol_wait 1\nbogus_opcode 5');
    check('an error reports the real line', hasError(out, /line 4 \(bogus_opcode\)/), out.errors.join(' | '));
}
{
    const out = run('event_whenflagclicked\ncontrol_repeat 10\n  looks_say "a"\n  looks_sayforsecs "b" "c" "d"');
    check('an error inside a loop reports the real line', hasError(out, /line 4/), out.errors.join(' | '));
}

console.log('--- values in field positions ---');
{
    const out = run('event_whenflagclicked\ndata_setvariableto (sensing_timer) 5');
    check('a reporter in the variable position is rejected', hasError(out, /VARIABLE cannot be a reporter/), out.errors.join(' | '));
    check('the error names the argument order', hasError(out, /arguments of this block, in order, are: VARIABLE, VALUE/),
        out.errors.join(' | '));
}
check('an empty variable name is rejected',
    hasError(run('event_whenflagclicked\ndata_setvariableto $"" 5'), /VARIABLE is empty/));
{
    const out = run('event_whenflagclicked\ndata_setvariableto 5');
    check('a number in the variable position is flagged', hasWarning(out, /VARIABLE is the number "5"/), out.warnings.join(' | '));
}
check('a variable reference in a dropdown position is rejected',
    hasError(run('event_whenflagclicked\nmotion_setrotationstyle $x'), /STYLE cannot be a variable reference/));
{
    const out = run('event_whenflagclicked\nmotion_setrotationstyle $x');
    check('nothing named "[object Object]" is created', out.errors.length > 0 &&
        !JSON.stringify(out.target.blocks._blocks).includes('[object Object]'));
}

console.log('--- silently rewritten values are reported ---');
{
    const out = run('event_whenflagclicked\nmotion_movesteps (math_number abc)');
    const move = blocksWithOpcode(out.target, 'motion_movesteps')[0];
    check('a non-numeric math_number becomes 0', out.errors.length === 0 &&
        shadowValue(out.target, move, 'STEPS') === 0, out.errors.join(' | '));
    check('and the rewrite is reported', hasWarning(out, /is not a number and was changed to 0/), out.warnings.join(' | '));
}
{
    const out = run('event_whenflagclicked\nsensing_touchingcolor "red"');
    check('a colour word is reported', hasWarning(out, /"red" is not a colour/), out.warnings.join(' | '));
}

console.log('--- hat predicate ---');
{
    const parsed = H.parseScratchDSL('event_broadcast "go"\nlooks_say "x"', makeTarget().target);
    check('event_broadcast is not treated as a hat', parsed.hatExplicit === false);
    check('it stays the first body block', parsed.blocks.length === 2 && parsed.blocks[0].opcode === 'event_broadcast');
}
{
    const parsed = H.parseScratchDSL('event_whenkeypressed "space"\nlooks_say "x"', makeTarget().target);
    check('event_whenkeypressed is a hat', parsed.hatExplicit === true && parsed.hat.opcode === 'event_whenkeypressed');
    check('the body does not include the hat', parsed.blocks.length === 1);
}
check('a hat in the middle of a script is rejected',
    hasError(run('event_whenflagclicked\nlooks_say "a"\nevent_whenkeypressed "space"'), /line 3 \(event_whenkeypressed\): a hat block can only be the first line/));

console.log('--- splitting a text into scripts ---');
{
    const chunks = H.splitDslScripts('event_whenflagclicked\nlooks_say "a"\r\n\r\nevent_whenkeypressed "space"\r\nlooks_say "b"');
    check('blank lines split scripts with Windows line endings too', chunks.length === 2, JSON.stringify(chunks));
    const withComment = H.splitDslScripts('# setup\n\nevent_whenflagclicked\nlooks_say "a"');
    check('a comment-only fragment is skipped', withComment.length === 1 && withComment[0].indexOf('event_whenflagclicked') === 0,
        JSON.stringify(withComment));
}

console.log('--- block ids copied from the project snapshot are ignored ---');
{
    const plain = run('event_whenflagclicked\nlooks_say "hi"\ncontrol_repeat (operator_add 5 5)\n  motion_movesteps 10');
    const withIds = run('[b1] event_whenflagclicked\n[b2] looks_say "hi"\n[b3] control_repeat ([b5] operator_add 5 5)\n  [b6] motion_movesteps 10');
    check('a script with ids in front of its blocks is accepted', withIds.errors.length === 0, withIds.errors.join(' | '));
    check('it builds exactly the same blocks as the same script without ids',
        plain.errors.length === 0 && H.collectTargetDsl(withIds.target)[0].dsl === H.collectTargetDsl(plain.target)[0].dsl,
        H.collectTargetDsl(withIds.target).map(s => s.dsl).join(' / '));
    check('no id ends up inside a block', !/\[b\d+\]/.test(JSON.stringify(withIds.target.blocks._blocks)));
    const customText = '[b1] define walk (steps)\n  [b3] motion_movesteps %steps';
    const customCall = '[b4] event_whenflagclicked\n[b5] call "walk %s" [b9] 10';
    const customDefine = H.parseAndValidateDslScripts(customText, makeTarget().target);
    const defineTarget = makeTarget().target;
    addScript(H, defineTarget, 'define walk (steps)\n  motion_movesteps %steps');
    const customCallCheck = H.parseAndValidateDslScripts(customCall, defineTarget);
    check('ids are also accepted on define lines', customDefine.success, customDefine.error);
    check('ids are also accepted on call lines and in front of arguments', customCallCheck.success, customCallCheck.error);
    const asText = run('event_whenflagclicked\nlooks_say "[b7] is just text here"');
    check('an id-like text inside a string is kept as text',
        asText.errors.length === 0 && /"\[b7\] is just text here"/.test(H.collectTargetDsl(asText.target)[0].dsl),
        H.collectTargetDsl(asText.target).map(s => s.dsl).join(' / '));
}

finish('DSL validation');
