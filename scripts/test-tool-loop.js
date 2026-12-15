/**
 * Tests for the way the AI assistant executes the tool calls of one model reply
 * (phase 4, S11 in specs/AI编程DSL优化Spec.md).
 *
 * The code under test is the block inside sendMessage() in ai-assistant.html that runs
 * result.toolCalls. It is sliced out of the real file and driven with stubbed tools, so
 * the order of execution can be observed without a model or an editor:
 *
 *   - tools run in the order the model gave them; only neighbouring read-only tools run at
 *     the same time (F-1: everything used to be fired at once, so "click the flag, wait 2
 *     seconds, read a variable" read the variable before the wait was over)
 *   - a tool call whose arguments are not valid JSON gets an error result that says so,
 *     instead of being run with empty arguments (F-2)
 *   - a call that fails twice in a row unchanged gets a hint to change approach (F-3)
 *   - the number of tool rounds per turn is limited (F-3)
 *
 *   node scripts/test-tool-loop.js
 */
const fs = require('fs');
const path = require('path');
const { makeChecker } = require('./lib/ai-test-helpers');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'src-renderer/ai-assistant/ai-assistant.html'), 'utf8');
const { check, finish } = makeChecker();

/* ── slice the code under test out of the html ── */
const start = HTML.indexOf('var runOneToolCall = function(tc) {');
const forEachStart = HTML.indexOf('result.toolCalls.forEach(function(tc) {', start);
// the closing call sits on its own line after the forEach; the same statement also appears
// inside the callback, so look for the one at the outer indentation
const end = HTML.indexOf('\n                    flushReadBatch();', forEachStart);
if (start < 0 || forEachStart < 0 || end < 0) throw new Error('tool execution block not found in ai-assistant.html');
const block = HTML.slice(start, end + '\n                    flushReadBatch();'.length);

// The real list of read-only tools, read out of the page
const roStart = HTML.indexOf('var READ_ONLY_TOOLS = {');
const roEnd = HTML.indexOf('};', roStart);
const READ_ONLY_TOOLS = new Function(HTML.slice(roStart, roEnd + 2) + '; return READ_ONLY_TOOLS;')();
const MAX_ROUNDS = Number((HTML.match(/var MAX_TOOL_ROUNDS_PER_TURN = (\d+);/) || [0, 0])[1]);

/** Run one batch of tool calls through the real code with a stubbed executeToolCall. */
function runBatch (toolCalls, behaviour) {
    const events = [];
    let failureStreak = {};
    const executeToolCall = (name, args) => {
        events.push('start ' + name);
        const step = (behaviour && behaviour[name]) || {};
        return new Promise(resolve => {
            setTimeout(() => {
                events.push('end ' + name);
                resolve(step.result || { success: true, data: { name: name, args: args } });
            }, step.delay || 5);
        });
    };
    // eslint-disable-next-line no-new-func
    const run = new Function('result', 'executeToolCall', 'turnFailureStreak', 'READ_ONLY_TOOLS', 'noteTouchedSprites',
        block + '\nreturn lane.then(function() { return orderedResults; });');
    return run({ toolCalls: toolCalls }, executeToolCall, failureStreak, READ_ONLY_TOOLS, function() {})
        .then(results => ({ events: events, results: results }));
}
const call = (id, name, args) => ({ id: id, function: { name: name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });

console.log('--- order of execution ---');
runBatch([
    call('1', 'click_green_flag'),
    call('2', 'pause_output', { seconds: 2 }),
    call('3', 'get_variable', { variable_name: 'score' }),
    call('4', 'list_sprites'),
    call('5', 'execute_operations', { operations: [] })
], {
    click_green_flag: { delay: 20 },
    list_sprites: { delay: 5 }
}).then(out => {
    check('the flag is clicked, then the wait, before the variable is read',
        out.events.indexOf('end click_green_flag') < out.events.indexOf('start pause_output') &&
        out.events.indexOf('end pause_output') < out.events.indexOf('start get_variable'),
        JSON.stringify(out.events));
    check('neighbouring read-only tools start together',
        Math.abs(out.events.indexOf('start get_variable') - out.events.indexOf('start list_sprites')) === 1,
        JSON.stringify(out.events));
    check('a tool that changes the project waits for the reads before it',
        out.events.indexOf('end list_sprites') < out.events.indexOf('start execute_operations') &&
        out.events.indexOf('end get_variable') < out.events.indexOf('start execute_operations'),
        JSON.stringify(out.events));
    check('results come back in the order of the calls, whatever the timing',
        out.results.map(r => r.tool_call_id).join(',') === '1,2,3,4,5',
        JSON.stringify(out.results.map(r => r.tool_call_id)));
    return runBatch([
        call('1', 'add_sprite', { sprite_name: 'Apple' }),
        call('2', 'execute_operations', { operations: [{ type: 'add_script', sprite: 'Apple', script: 'event_whenflagclicked' }] })
    ], { add_sprite: { delay: 30 } });
}).then(out => {
    check('"add a sprite, then write its script" runs in that order',
        out.events.join(',') === 'start add_sprite,end add_sprite,start execute_operations,end execute_operations',
        JSON.stringify(out.events));
    return runBatch([call('1', 'get_list', { list_name: 'fruit' }), call('2', 'get_variable', { variable_name: 'x' })],
        { get_list: { delay: 30 }, get_variable: { delay: 5 } });
}).then(out => {
    check('a slow read does not hold up a fast one when both are read-only',
        out.events.indexOf('end get_variable') < out.events.indexOf('end get_list'), JSON.stringify(out.events));
    check('their results are still in call order', out.results.map(r => r.tool_call_id).join(',') === '1,2');

    console.log('--- arguments that are not valid JSON (F-2) ---');
    return runBatch([call('1', 'execute_operations', '{"operations":[{"type":"add_script","script":"line one\nline two"}]}')]);
}).then(out => {
    const result = out.results[0].result;
    check('the tool is not run when its arguments cannot be parsed', out.events.length === 0, JSON.stringify(out.events));
    check('the error says the arguments are not valid JSON', result.success === false &&
        /not valid JSON/.test(result.error), JSON.stringify(result));
    check('the error tells the model how to write line breaks and quotes', /\\n for line breaks/.test(result.error), result.error);
    return runBatch([call('1', 'list_sprites', '[1,2,3]')]);
}).then(out => {
    check('arguments that are not an object are refused', /must be a JSON object/.test(out.results[0].result.error || ''),
        JSON.stringify(out.results[0].result));

    console.log('--- repeated failures and limits (F-3) ---');
    return runBatch([failingCall]);
}).then(out => {
    check('the first failure carries no hint', out.results[0].result.hint === undefined, JSON.stringify(out.results[0].result));
    // two more rounds with one shared streak table, the way a turn keeps it between model replies
    return runBatchTwice(failingCall);
}).then(out => {
    check('the second identical failure gets a hint to change approach',
        /failed 2 times in a row/.test(out.results[0].result.hint || ''), JSON.stringify(out.results[0].result));
    check('the first of those two rounds still had no hint', out.firstHint === undefined, String(out.firstHint));
    check('the tool was actually called every time', out.calls === 2, String(out.calls));
    check('the number of tool rounds per turn is limited', MAX_ROUNDS >= 10 && MAX_ROUNDS <= 100,
        'MAX_TOOL_ROUNDS_PER_TURN = ' + MAX_ROUNDS);
    check('tools that change the project or wait are not treated as read-only',
        !READ_ONLY_TOOLS.click_green_flag && !READ_ONLY_TOOLS.execute_operations &&
        !READ_ONLY_TOOLS.pause_output && !READ_ONLY_TOOLS.add_sprite,
        JSON.stringify(Object.keys(READ_ONLY_TOOLS)));
    finish('AI tool loop');
}).catch(err => {
    console.error(err);
    process.exit(1);
});

let failureStreakForSecondRound = {};
const failingCall = call('1', 'get_variable', { variable_name: 'nope' });
/** Two rounds with the same streak table, the way one turn keeps it between model replies. */
function runBatchTwice (toolCall) {
    const events = [];
    const executeToolCall = () => {
        events.push('call');
        return Promise.resolve({ success: false, error: 'Variable "nope" not found' });
    };
    // eslint-disable-next-line no-new-func
    const run = new Function('result', 'executeToolCall', 'turnFailureStreak', 'READ_ONLY_TOOLS', 'noteTouchedSprites',
        block + '\nreturn lane.then(function() { return orderedResults; });');
    let firstHint;
    return run({ toolCalls: [toolCall] }, executeToolCall, failureStreakForSecondRound, READ_ONLY_TOOLS, function() {})
        .then(first => {
            firstHint = first[0].result.hint;
            return run({ toolCalls: [toolCall] }, executeToolCall, failureStreakForSecondRound, READ_ONLY_TOOLS, function() {});
        })
        .then(results => ({ results: results, calls: events.length, firstHint: firstHint }));
}
