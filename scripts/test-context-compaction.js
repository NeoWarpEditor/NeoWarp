/**
 * Regression tests for context compaction (上下文压缩) in NeoWarp AI / SOLO.
 *
 * Like test-stream-retry.js, these tests do NOT reimplement the logic. They slice the REAL
 * code out of src-renderer/ai-assistant/ai-assistant.html — the token estimators, the
 * 「上下文压缩」 block (buildApiMessages, the background recap job, overflow detection) and
 * computeContextBreakdown — and drive it in a harness with stubbed externals and a virtual
 * clock. Whatever is currently written in the HTML is exactly what gets exercised.
 *
 * Covered behaviour:
 *   - short conversations are sent verbatim; tool_result records are never sent
 *   - base64 blobs in old tool results are never sent as text; the stored message is untouched
 *   - reasoning_content is only sent back for the current turn
 *   - tier 1 (瘦身): old tool results are trimmed, the most recent ones stay in full (wide, then tight);
 *     the current turn's tool results are never trimmed at this tier
 *   - tier 2 (压缩): earlier turns become one memory message with anchors; the boundary never
 *     splits a turn; the current turn is always kept verbatim
 *   - a stored recap replaces the anchors for the range it covers; stale recaps are ignored;
 *     a recap is dropped again once the whole history fits
 *   - tier 3 (兜底): when the current turn alone is too big, earlier turns give way first, then
 *     the user's request survives and the oldest tool results of the turn are cleared;
 *     tool-call pairs stay intact
 *   - images of earlier turns are dropped under pressure; images are counted in the budget
 *   - the budget subtracts the system prompt, tool definitions and the project-context reserve
 *   - token estimation treats kana / hangul / emoji as heavy characters
 *   - the background recap job: non-streaming requests without tools, stored on the conversation,
 *     incremental, chunked with a per-job cap, gated while a turn is running, yields to the main
 *     request, backs off after failures, ignores stale ranges, one request body per API format
 *   - overflow errors are recognised and shrink the budget step by step
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src-renderer/ai-assistant/ai-assistant.html'), 'utf8');

// ── slice the code under test out of the html ──────────────────────────────
function slice(startMarker, endMarker) {
    const start = HTML.indexOf(startMarker);
    if (start < 0) throw new Error('marker not found: ' + startMarker);
    const end = HTML.indexOf(endMarker, start);
    if (end < 0) throw new Error('end marker not found: ' + endMarker);
    return HTML.slice(start, end);
}
const tokenCode = slice('var HEAVY_CHAR_RE', 'function getContextLimit');
const stripCode = slice('function stripBase64Data', '// 序列化前清理消息');
const sanitizeCode = slice('function sanitizeToolCallPairs', 'function formatContextUsageHtml');
const blockCode = slice('// ── 上下文压缩 ──', '// ── 上下文压缩结束 ──');
const breakdownCode = slice('function computeContextBreakdown', '/** 把一组「模型 -> bucket」合并成一个总 bucket */');

// ── virtual clock ──────────────────────────────────────────────────────────
function makeClock() {
    let now = 1700000000000;
    let seq = 0;
    const timers = new Map();
    function nextDue() {
        let best = null;
        timers.forEach(function(t) { if (best === null || t.fireAt < best.fireAt) best = t; });
        return best;
    }
    return {
        setTimeout: function(fn, ms) { const id = ++seq; timers.set(id, { id, fireAt: now + (ms || 0), fn }); return id; },
        clearTimeout: function(id) { timers.delete(id); },
        tick: function(ms) {
            const end = now + ms;
            for (;;) {
                const t = nextDue();
                if (!t || t.fireAt > end) break;
                now = t.fireAt;
                timers.delete(t.id);
                t.fn();
            }
            now = end;
        },
        pending: function() { return timers.size; },
        Date: { now: function() { return now; } }
    };
}
const flush = () => new Promise(function(r) { setImmediate(function() { setImmediate(r); }); });

// ── harness ────────────────────────────────────────────────────────────────
// 填充文本都带空格：一长串不带空格的字母会被当成 base64 清理掉，估出来的 Token 就不对了
const SYSTEM_PROMPT = 'sys '.repeat(1000);     // 4000 字符 ≈ 1000 Token
const TOOL_DESC = 'tool '.repeat(400);         // 2000 字符 = 500 Token
const filler = (words) => 'ab '.repeat(words); // 3 × words 字符 = 0.75 × words Token

function makeEnv(opts) {
    const o = opts || {};
    const clock = makeClock();
    const env = {
        clock: clock,
        chatHistory: [],
        conversations: [],
        remote: !!o.remote,
        locale: o.locale || 'zh-CN',
        ctxLimit: o.ctxLimit || 32000,
        apiFormat: o.apiFormat || 'openai',
        currentConfig: { provider: 'custom', apiKey: 'secret', apiFormat: o.apiFormat || 'openai', thinkingLevel: 'high' },
        modelInfo: o.modelInfo || { supportsReasoning: true, reasoningLevels: ['low', 'high'] },
        systemPrompt: o.systemPrompt || SYSTEM_PROMPT,
        tools: [{ type: 'function', function: { name: 'list_sprites', description: TOOL_DESC, parameters: { type: 'object', properties: {} } } }],
        saved: 0,
        usage: [],
        fetches: [],
        endpoint: o.endpoint,
        // 默认：成功返回一段可辨认的摘要
        aiFetch: o.aiFetch || function(endpoint, options) {
            const body = JSON.parse(options.body);
            const n = env.fetches.push({ endpoint, options, body });
            return Promise.resolve({
                ok: true,
                json: function() {
                    return Promise.resolve({ choices: [{ message: { content: 'RECAP#' + n } }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
                }
            });
        }
    };
    const factory = new Function('env',
        'var chatHistory = env.chatHistory, conversations = env.conversations, IS_REMOTE = !!env.remote;' +
        'var currentLocale = env.locale, currentConfig = env.currentConfig, isLoading = false;' +
        'var setTimeout = env.clock.setTimeout, clearTimeout = env.clock.clearTimeout, Date = env.clock.Date;' +
        'function getActiveConv() { return conversations[0] || null; }' +
        'function normalizeWorkflow(w) { return w || null; }' +
        'function buildSystemPrompt() { return env.systemPrompt; }' +
        'function getContextLimit() { return env.ctxLimit; }' +
        'function getActiveTools() { return env.tools; }' +
        'function getApiFormat() { return env.apiFormat; }' +
        'function resolveEndpoint() { return env.endpoint === undefined ? "https://example.test/v1/chat/completions" : env.endpoint; }' +
        'function getEffectiveModelId() { return "test-model"; }' +
        'function getModelInfo() { return env.modelInfo; }' +
        'function thinkingParamStyleFor(provider, apiFormat) { return apiFormat === "openai" ? "reasoning_effort" : null; }' +
        'function buildAuthHeaders(apiFormat, apiKey) { return apiFormat === "anthropic" ? { "x-api-key": apiKey } : { Authorization: "Bearer " + apiKey }; }' +
        'function aiFetch(endpoint, options) { return env.aiFetch(endpoint, options); }' +
        'function saveConversations() { env.saved++; }' +
        'function recordUsage(usage, fallback) { env.usage.push({ usage: usage, fallback: fallback }); }' +
        stripCode + tokenCode + sanitizeCode + breakdownCode + blockCode +
        '; return {' +
        'buildApiMessages: buildApiMessages, scheduleContextSummary: scheduleContextSummary, abortContextSummaryJob: abortContextSummaryJob,' +
        'isContextOverflowError: isContextOverflowError, shrinkContextBudget: shrinkContextBudget, resetContextBudget: resetContextBudget,' +
        'messageFingerprint: messageFingerprint, contextSummaryOf: contextSummaryOf, renderRecapChunks: renderRecapChunks,' +
        'estimateTokens: estimateTokens, apiMessageTokens: apiMessageTokens, computeContextBreakdown: computeContextBreakdown,' +
        'get budgetRatio() { return contextBudgetRatio; },' +
        'get pendingSummary() { return summaryPending; },' +
        'set loading(v) { isLoading = !!v; },' +
        'get loading() { return isLoading; },' +
        'set projectContextTokens(v) { projectContextTokens = v; }' +
        '};');
    const api = factory(env);
    api.conv = env.conversations[0];
    api.env = env;
    api.clock = clock;
    return api;
}

// ── conversation builders ──────────────────────────────────────────────────
let stamp = 0;
function time() { stamp++; return ('0' + Math.floor(stamp / 60) % 24).slice(-2) + ':' + ('0' + stamp % 60).slice(-2); }
function user(content, extra) { return Object.assign({ role: 'user', content: content, time: time() }, extra || {}); }
function reply(content, reasoning) {
    const m = { role: 'assistant', content: content, time: time() };
    if (reasoning) m.reasoning = reasoning;
    return m;
}
/** 一轮工具调用：assistant(tool_calls) + tool（发给模型的原文）+ tool_result（只用于界面） */
function toolRound(name, resultChars, id) {
    const t = time();
    const args = { sprite: 'Cat' };
    const result = { success: true, data: filler(Math.ceil(resultChars / 3)) };
    return [
        { role: 'assistant', content: '', time: t, tool_calls: [{ id: id, type: 'function', function: { name: name, arguments: JSON.stringify(args) } }], toolCalls: [{ name: name, args: args }] },
        { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
        { role: 'tool_result', name: name, result: result, tool_call_id: id, time: t }
    ];
}
let toolSeq = 0;
/** 一轮完整对话：用户提问 → n 次工具调用 → 最终回复 */
function chatTurn(n, ask, toolChars) {
    const out = [user(ask)];
    for (let i = 0; i < n; i++) out.push.apply(out, toolRound('list_sprites', toolChars, 'call_' + (++toolSeq)));
    out.push(reply(filler(200)));
    return out;
}
/** 纯聊天的一轮（没有工具），提问和回答都比较长 */
function talkTurn(n) {
    return [user('ASK-' + n + ' ' + filler(3000)), reply('ANS-' + n + ' ' + filler(6000))];
}
/** n 轮纯聊天，最后一条是新的用户提问 */
function talkHistory(n) {
    const msgs = [];
    for (let i = 0; i < n; i++) msgs.push.apply(msgs, talkTurn(i));
    msgs.push(user('NEWEST 请求'));
    return msgs;
}
/** 装入会话：conversations[0].messages 与 chatHistory 装着同一批消息对象 */
function load(api, messages) {
    const conv = { id: 'conv_1', title: 't', messages: messages, createdAt: 1, updatedAt: 1 };
    api.env.conversations.push(conv);
    messages.forEach(function(m) { api.env.chatHistory.push(m); });
    api.conv = conv;
    api.hist = messages;
    return conv;
}

var failures = 0;
function check(name, cond, extra) {
    if (cond) { console.log('  ✓ ' + name); }
    else { failures++; console.error('  ✗ ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
function toolsTokens(api) { return api.estimateTokens(JSON.stringify(api.env.tools)); }
function budget(api) { return Math.floor(api.env.ctxLimit * 0.8); }
/** 对话历史（含对话记忆）可用的窗口 */
function available(api) { return Math.max(1024, budget(api) - api.estimateTokens(api.env.systemPrompt) - toolsTokens(api) - 8); }
/** 发给模型的对话消息（去掉首条系统提示词） */
function sent(built) { return built.messages.slice(1); }
function memoryOf(built) { return sent(built).length && sent(built)[0].role === 'system' ? sent(built)[0] : null; }
const isFullTool = (m) => m.role === 'tool' && m.content.length > 5000;
const isTrimmedTool = (m) => m.role === 'tool' && m.content.indexOf('工具结果已截断') !== -1;
/** 工具调用与其结果必须成对出现，不能有落单的工具结果 */
function pairsIntact(messages) {
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length) {
            const need = m.tool_calls.map(function(tc) { return tc.id; });
            let j = i + 1;
            const got = [];
            while (j < messages.length && messages[j].role === 'tool') { got.push(messages[j].tool_call_id); j++; }
            if (!need.every(function(id) { return got.indexOf(id) !== -1; })) return false;
            i = j - 1;
        } else if (m.role === 'tool') {
            return false;
        }
    }
    return true;
}

async function main() {
    // ── A: 短对话原样发送 ──
    console.log('A: 放得下的对话原样发送');
    {
        const api = makeEnv();
        load(api, [user('你好'), reply('你好！有什么可以帮你？', '思考'.repeat(50)), user('加一个方块'), reply('好的。', '再想想'.repeat(30))]);
        const built = api.buildApiMessages();
        check('没有对话记忆消息', !memoryOf(built) && built.summaryTo === 0);
        check('条数与顺序一致', sent(built).map(function(m) { return m.role; }).join(',') === 'user,assistant,user,assistant');
        check('内容原样', sent(built)[1].content === '你好！有什么可以帮你？');
        check('首条是系统提示词', built.messages[0].role === 'system' && built.messages[0].content === SYSTEM_PROMPT);
    }
    {
        // 工程快照只加在"发给模型的消息副本"上（assembleRequest 的做法），不写回对话历史：
        // 每次请求里只有当前这一份，旧快照不会随对话轮数累积
        const api = makeEnv();
        const history = [user('第一问'), reply('答一'), user('第二问')];
        load(api, history);
        const SNAPSHOT = '=== PROJECT SNAPSHOT ===\n[b1] event_whenflagclicked';
        const snapshots = messages => messages.filter(function(m) { return String(m.content).indexOf('=== PROJECT SNAPSHOT ===') !== -1; }).length;
        function inject() {
            const out = api.buildApiMessages().messages;
            for (let uj = out.length - 1; uj >= 0; uj--) {
                if (out[uj].role === 'user') { out[uj].content = SNAPSHOT + '\n\n' + out[uj].content; break; }
            }
            return out;
        }
        check('本轮请求里有一份工程快照', snapshots(inject()) === 1);
        check('加入快照没有改动对话历史', snapshots(history) === 0);
        history.push(reply('答二'), user('第三问'));
        check('下一轮请求里仍然只有一份工程快照', snapshots(inject()) === 1);
    }
    {
        // 「本轮」从最后一条用户消息算起：它之后的回复属于本轮，推理照常回传；之前的都不回传
        const api = makeEnv();
        load(api, [user('一'), reply('答一', 'r1'.repeat(30)), user('二'), reply('答二', 'r2'.repeat(30))]);
        const reasoning = sent(api.buildApiMessages()).filter(function(m) { return 'reasoning_content' in m; }).map(function(m) { return m.content; });
        check('只回传最后一条用户消息之后的推理', reasoning.length === 1 && reasoning[0] === '答二', reasoning);
    }
    {
        // 上一轮的工具调用带着推理，本轮刚提问：只有本轮的推理回传
        const api = makeEnv();
        const shot = toolRound('get_stage_screenshot', 60, 's1');
        shot[0].reasoning = '旧推理'.repeat(30);
        load(api, [user('看看舞台')].concat(shot, [reply('舞台上是小猫。', '旧结论'.repeat(20)), user('现在呢？')]));
        const built = api.buildApiMessages();
        check('tool_result（界面记录）不发给模型', sent(built).every(function(m) { return m.role !== 'tool_result'; }));
        check('已完成轮次的推理内容（含工具调用那一条）都不再回传', !sent(built).some(function(m) { return 'reasoning_content' in m; }));
    }
    {
        // 本轮的工具循环里，推理内容照常回传（部分接口要求多轮工具调用时带回）
        const api = makeEnv();
        const shot = toolRound('get_stage_screenshot', 60, 's1');
        shot[0].reasoning = '本轮推理'.repeat(30);
        load(api, [user('上一轮'), reply('上一轮回复', '旧推理'.repeat(30)), user('看看舞台')].concat(shot));
        const reasoning = sent(api.buildApiMessages()).filter(function(m) { return 'reasoning_content' in m; }).map(function(m) { return m.reasoning_content; });
        check('本轮工具循环里的推理照常回传，上一轮的不回传', reasoning.length === 1 && reasoning[0] === '本轮推理'.repeat(30), reasoning.length);
    }

    // ── B: 旧工具结果里的 base64 ──
    console.log('B: 工具结果里的 base64 不再当正文发送');
    {
        const api = makeEnv();
        const shot = { success: true, data: { image: 'Q'.repeat(120000), format: 'png', mimeType: 'image/png' } };
        const toolMsg = { role: 'tool', tool_call_id: 'shot_1', content: JSON.stringify(shot) };
        const small = { role: 'tool', tool_call_id: 'shot_2', content: JSON.stringify({ success: true, data: { image: 'data:image/png;base64,' + 'Zz'.repeat(100) } }) };
        const plain = { role: 'tool', tool_call_id: 'read_1', content: JSON.stringify({ success: true, data: filler(3000) }) };
        const call = (id, name) => ({ role: 'assistant', content: '', tool_calls: [{ id: id, type: 'function', function: { name: name, arguments: '{}' } }] });
        load(api, [user('截图'), call('shot_1', 'get_stage_screenshot'), toolMsg, call('shot_2', 'get_stage_screenshot'), small,
            call('read_1', 'get_sprite_scripts'), plain, reply('好的')]);
        const built = api.buildApiMessages();
        const byId = {};
        sent(built).forEach(function(m) { if (m.role === 'tool') byId[m.tool_call_id] = m.content; });
        check('大块 base64 被清掉', !/[A-Za-z0-9+/=]{2048,}/.test(byId.shot_1) && byId.shot_1.indexOf('[base64 data omitted]') !== -1);
        check('小图的 data URL 同样清掉', byId.shot_2.indexOf('base64,') === -1 && byId.shot_2.indexOf('[base64 image data omitted]') !== -1, byId.shot_2);
        check('普通工具结果原样保留', byId.read_1 === plain.content);
        check('会话里存的消息不被改动', toolMsg.content === JSON.stringify(shot) && plain.content.length > 8000);
        check('清理后的占用很小', api.apiMessageTokens({ role: 'tool', content: byId.shot_1 }) < 200);
        check('工具调用与结果成对', pairsIntact(built.messages));
        // 清理前的快速判断必须与「2048 个连续 base64 字符」的判定一致
        const edge = makeEnv();
        const near = { role: 'tool', tool_call_id: 'e1', content: JSON.stringify({ success: true, data: 'x'.repeat(2047) }) };
        const exact = { role: 'tool', tool_call_id: 'e2', content: JSON.stringify({ success: true, data: 'x'.repeat(2048) }) };
        load(edge, [user('一'), call('e1', 'list_sprites'), near, call('e2', 'list_sprites'), exact, reply('好')]);
        const edgeById = {};
        sent(edge.buildApiMessages()).forEach(function(m) { if (m.role === 'tool') edgeById[m.tool_call_id] = m.content; });
        check('不足 2048 个连续字符的内容原样保留', edgeById.e1 === near.content, edgeById.e1.length);
        check('正好 2048 个连续字符即被清理', edgeById.e2 !== exact.content && edgeById.e2.indexOf('[base64 data omitted]') !== -1, edgeById.e2);
    }

    // ── C / D: 瘦身两档 ──
    console.log('C: 瘦身一档——旧工具结果只留开头，最近的保留全文');
    {
        const api = makeEnv();
        const msgs = [];
        for (let i = 0; i < 5; i++) msgs.push.apply(msgs, chatTurn(3, '第' + i + '次', 6000));
        msgs.push(user('继续'));
        load(api, msgs);
        const built = api.buildApiMessages();
        const tools = sent(built).filter(function(m) { return m.role === 'tool'; });
        const full = tools.filter(isFullTool);
        const trimmed = tools.filter(isTrimmedTool);
        check('确实启用了瘦身（既有全文也有截断）', full.length === 8 && trimmed.length === 7, { full: full.length, trimmed: trimmed.length });
        check('最近的 8 条保留全文，且都在末尾', tools.slice(0, 7).every(isTrimmedTool) && tools.slice(7).every(isFullTool));
        check('截断的只留 1500 字符开头 + 说明', trimmed.every(function(m) { return m.content.length < 1600 && m.content.slice(0, 1500) === full[0].content.slice(0, 1500); }));
        check('瘦身后不再压缩轮次', !memoryOf(built) && built.summaryTo === 0);
        check('对话原文一字不改', sent(built).filter(function(m) { return m.role === 'user' || (m.role === 'assistant' && m.content); }).every(function(m) { return msgs.some(function(h) { return h.content === m.content; }); }));
        check('总量在预算内', built.tokenCount + toolsTokens(api) <= budget(api));
        check('工具调用与结果成对', pairsIntact(built.messages));
    }
    console.log('D: 瘦身二档——放不下时旧工具结果截得更短；本轮的工具结果不参与瘦身');
    {
        const api = makeEnv();
        const msgs = [];
        for (let i = 0; i < 12; i++) msgs.push.apply(msgs, chatTurn(3, '第' + i + '次', 6000));
        msgs.push(user('继续'));
        for (let i = 0; i < 3; i++) msgs.push.apply(msgs, toolRound('list_sprites', 6000, 'cur_' + i));
        load(api, msgs);
        const built = api.buildApiMessages();
        const tools = sent(built).filter(function(m) { return m.role === 'tool'; });
        const full = tools.filter(isFullTool);
        check('最近的 4 条保留全文', full.length === 4 && tools.slice(-4).every(isFullTool), full.length);
        check('其余只留 400 字符开头', tools.slice(0, -4).every(function(m) { return m.content.length < 520 && m.content.slice(0, 400) === full[0].content.slice(0, 400); }));
        check('本轮的工具结果都是全文', tools.slice(-3).every(isFullTool));
        check('仍未到压缩轮次的地步', !memoryOf(built));
        check('工具调用与结果成对', pairsIntact(built.messages));
    }

    // ── E: 压缩更早的轮次 ──
    console.log('E: 瘦身也放不下——更早的轮次换成对话记忆');
    const compact = {};
    {
        const api = makeEnv();
        const msgs = talkHistory(40);
        load(api, msgs);
        const built = api.buildApiMessages();
        const mem = memoryOf(built);
        Object.assign(compact, { api, built, msgs });
        const keep = built.summaryTo;
        check('有对话记忆消息', !!mem && mem.content.indexOf('[对话记忆]') === 0);
        check('summaryTo 是一个轮次的起点（用户消息）', keep > 0 && msgs[keep].role === 'user', keep);
        const first = sent(built)[1];
        check('记忆之后的第一条是保留下来的那轮用户消息', first.role === 'user' && first.content === msgs[keep].content);
        check('保留部分与原消息逐条一致', sent(built).slice(1).every(function(m, i) { return m.content === msgs[keep + i].content && m.role === msgs[keep + i].role; }));
        check('本轮的用户请求在原文里', sent(built).some(function(m) { return m.role === 'user' && m.content === 'NEWEST 请求'; }));
        const lastDropped = msgs.slice(0, keep).filter(function(m) { return m.role === 'user'; }).pop();
        check('要点里有最早的用户要求', mem.content.indexOf('[用户] ASK-0 ') !== -1);
        check('要点里也有最新的被压缩的用户要求', mem.content.indexOf('[用户] ' + lastDropped.content.slice(0, 8)) !== -1, lastDropped.content.slice(0, 12));
        check('中间的要求在配额之外（两头优先）', mem.content.indexOf('ASK-15 ') === -1, mem.content.match(/ASK-\d+ /g));
        check('被压缩的消息数写明在记忆里', new RegExp('更早的 ' + keep + ' 条消息已压缩').test(mem.content));
        check('压缩后留有余量（约 65% 以内）', built.tokenCount - api.estimateTokens(SYSTEM_PROMPT) - 8 <= available(api) * 0.65 + 150,
            { used: built.tokenCount - api.estimateTokens(SYSTEM_PROMPT) - 8, target: available(api) * 0.65 });
        check('不发送记忆之前的任何原文', sent(built).every(function(m) { return !msgs.slice(0, keep).some(function(h) { return h.content === m.content && h.role === m.role; }); }));
        check('工具调用与结果成对', pairsIntact(built.messages));
    }

    // ── F / G / H: 已有摘要 ──
    console.log('F: 已有摘要时用摘要取代那一段要点');
    {
        const api = makeEnv();
        const msgs = talkHistory(40);
        load(api, msgs);
        const cursor = msgs.findIndex(function(m) { return m.role === 'user' && m.content.indexOf('ASK-10 ') === 0; });
        api.conv.contextSummary = { text: 'OLDRECAP ' + 'recap text '.repeat(100), cursor: cursor, fp: api.messageFingerprint(msgs[cursor - 1]) };
        const built = api.buildApiMessages();
        const mem = memoryOf(built);
        check('对话记忆里有摘要', !!mem && mem.content.indexOf('【摘要】\nOLDRECAP') !== -1);
        check('摘要覆盖的范围不再出现要点', mem.content.indexOf('[用户] ASK-0 ') === -1 && mem.content.indexOf('[用户] ASK-9 ') === -1);
        check('摘要之后的压缩范围仍留要点', mem.content.indexOf('[用户] ASK-10 ') !== -1);
        check('需要补摘要的范围从摘要边界之后开始', built.summaryTo > cursor, built.summaryTo);
        check('摘要之前的原文不再回填', sent(built).slice(1).every(function(m) { return !msgs.slice(0, cursor).some(function(h) { return h.content === m.content; }); }));
    }
    console.log('G: 对不上消息的旧摘要不使用');
    {
        const api = makeEnv();
        const msgs = talkHistory(40);
        load(api, msgs);
        api.conv.contextSummary = { text: 'STALE', cursor: 20, fp: 'user|99:99|1' };
        check('特征对不上：按没有摘要处理', memoryOf(api.buildApiMessages()).content.indexOf('STALE') === -1 &&
            memoryOf(api.buildApiMessages()).content.indexOf('[用户] ASK-0 ') !== -1);
        api.conv.contextSummary = { text: 'STALE', cursor: msgs.length + 5, fp: 'x' };
        check('范围超出消息数：按没有摘要处理', api.contextSummaryOf(api.conv, msgs) === null);
        api.conv.contextSummary = { text: '   ', cursor: 20, fp: api.messageFingerprint(msgs[19]) };
        check('空摘要不使用', api.contextSummaryOf(api.conv, msgs) === null);
        api.conv.contextSummary = { text: 'STALE', cursor: 20, fp: api.messageFingerprint(msgs[19]) };
        msgs[19] = Object.assign({}, msgs[19], { content: '被改过的消息' });
        check('边界消息被改动：按没有摘要处理', api.contextSummaryOf(api.conv, msgs) === null);
    }
    console.log('H: 全部原文放得下时不再使用摘要');
    {
        const api = makeEnv({ ctxLimit: 4000000 });
        const msgs = talkHistory(40);
        load(api, msgs);
        api.conv.contextSummary = { text: 'OLDRECAP', cursor: 20, fp: api.messageFingerprint(msgs[19]) };
        const built = api.buildApiMessages();
        check('不再有对话记忆消息', !memoryOf(built) && built.summaryTo === 0);
        check('全部原文都在', sent(built).length === msgs.length);
        check('会话上的摘要被移除', api.conv.contextSummary === undefined);
    }

    // ── I / J: 本轮自己就超限 ──
    console.log('I: 本轮自己就超限——保住用户请求，清掉较早的工具结果');
    {
        const api = makeEnv();
        const msgs = [user('FIX-REQUEST 请把小猫的移动速度改成 10')];
        for (let i = 0; i < 40; i++) msgs.push.apply(msgs, toolRound('get_sprite_scripts', 12000, 'big_' + i));
        load(api, msgs);
        const built = api.buildApiMessages();
        const tools = sent(built).filter(function(m) { return m.role === 'tool'; });
        check('系统提示词之后第一条就是用户本轮的请求', sent(built)[0].role === 'user' && sent(built)[0].content.indexOf('FIX-REQUEST') === 0);
        check('最早的工具结果被清掉（只留开头）', tools[0].content.length < 600 && tools[0].content.indexOf('工具结果已截断，省略 ') !== -1, tools[0].content.length);
        check('最新的工具结果保留全文', tools[tools.length - 1].content.length > 11000);
        check('清掉的从最早开始，保留的在末尾（单调）', (function() {
            let seenFull = false;
            return tools.every(function(m) { const isFull = m.content.length > 600; if (seenFull && !isFull) return false; seenFull = isFull; return true; });
        })());
        check('压缩后放得下', built.tokenCount + toolsTokens(api) <= budget(api), { tokens: built.tokenCount, budget: budget(api) });
        check('工具调用与结果仍成对', pairsIntact(built.messages));
        check('没有更早的轮次，所以没有对话记忆', !memoryOf(built) && built.summaryTo === 0);
    }
    console.log('J: 本轮超限且之前还有轮次——先让旧轮次让位');
    {
        const api = makeEnv();
        const msgs = [user('最早的要求'), reply('好的'), user('第二个要求'), reply('完成')];
        msgs.push(user('GIANT 本轮请求'));
        for (let i = 0; i < 40; i++) msgs.push.apply(msgs, toolRound('list_sprites', 12000, 'g_' + i));
        load(api, msgs);
        const built = api.buildApiMessages();
        const rest = sent(built);
        check('更早的轮次变成对话记忆', rest[0].role === 'system' && rest[0].content.indexOf('[用户] 最早的要求') !== -1 && rest[0].content.indexOf('[用户] 第二个要求') !== -1);
        check('记忆之后第一条是本轮的用户请求', rest[1].role === 'user' && rest[1].content.indexOf('GIANT') === 0);
        check('总量放得下', built.tokenCount + toolsTokens(api) <= budget(api));
        check('工具调用与结果成对', pairsIntact(built.messages));
        check('需要为旧轮次补摘要', built.summaryTo === 4, built.summaryTo);
    }

    console.log('I2: 本轮仍在可用额度内时不清理工具结果（固定开销不能扣两次）');
    {
        // 系统提示词占去预算的三成多。本轮 8 条工具结果约 1.2 万 Token，在可用额度之内
        const big = 'sys '.repeat(8000);      // 32000 字符 ≈ 8000 Token
        const api = makeEnv({ systemPrompt: big });
        const msgs = [user('做点事情')];
        for (let i = 0; i < 8; i++) msgs.push.apply(msgs, toolRound('list_sprites', 6000, 'fit_' + i));
        load(api, msgs);
        const built = api.buildApiMessages();
        const tools = sent(built).filter(function(m) { return m.role === 'tool'; });
        check('本轮的占用在可用额度内', built.tokenCount - api.estimateTokens(big) - 8 < available(api), { used: built.tokenCount - api.estimateTokens(big) - 8, available: available(api) });
        check('工具结果全部保留全文', tools.length === 8 && tools.every(isFullTool), tools.map(function(t) { return t.content.length; }));
        // 再加几条就超出可用额度：这时才从最早的一条开始清理
        // （应用里会话账本与 chatHistory 同步追加，这里照样两处都加）
        for (let i = 8; i < 13; i++) {
            const round = toolRound('list_sprites', 6000, 'fit_' + i);
            msgs.push.apply(msgs, round);
            api.env.chatHistory.push.apply(api.env.chatHistory, round);
        }
        const over = sent(api.buildApiMessages()).filter(function(m) { return m.role === 'tool'; });
        check('超出可用额度后才开始清理，且只清理到刚好放得下（13 条里最早的 3 条）', over.length === 13 && isTrimmedTool(over[0]) && isFullTool(over[over.length - 1]) && over.filter(isTrimmedTool).length === 3, over.map(function(t) { return t.content.length; }));
    }

    // ── K: 图片 ──
    console.log('K: 往轮消息里的图片');
    const IMG = 'data:image/png;base64,' + 'AAAA'.repeat(40);
    {
        const api = makeEnv();
        load(api, [user('看这张图', { images: [IMG] }), reply('是一只猫'), user('谢谢')]);
        const built = api.buildApiMessages();
        const first = sent(built)[0];
        check('放得下时图片照发', Array.isArray(first.content) && first.content.length === 2 && first.content[1].type === 'image_url');
        const withImg = api.apiMessageTokens(first);
        const noImg = api.apiMessageTokens({ role: 'user', content: '看这张图' });
        check('图片按固定占用计入预算', withImg - noImg === 1100, withImg - noImg);
    }
    {
        const api = makeEnv();
        const msgs = [user('看这张图', { images: [IMG] }), reply('是一只猫')];
        for (let i = 0; i < 12; i++) msgs.push.apply(msgs, chatTurn(3, '第' + i + '次', 6000));
        msgs.push(user('继续'));
        load(api, msgs);
        const built = api.buildApiMessages();
        const first = sent(built)[0];
        check('空间紧张时往轮的图片省略、文字保留', typeof first.content === 'string' && first.content.indexOf('看这张图') === 0 && first.content.indexOf('[图片已省略') !== -1, first.content);
        check('没有图片部件', sent(built).every(function(m) { return !Array.isArray(m.content); }));
    }

    // ── L: 预算扣除固定内容 ──
    console.log('L: 预算先扣除系统提示词、工具定义和工程上下文');
    {
        const plain = makeEnv();
        load(plain, compact.msgs.slice());
        const without = plain.buildApiMessages();
        const reserved = makeEnv();
        load(reserved, compact.msgs.slice());
        reserved.projectContextTokens = 6000;
        const kept = reserved.buildApiMessages();
        check('为工程上下文留位后保留的原文更少', kept.summaryTo > without.summaryTo, { without: without.summaryTo, with: kept.summaryTo });
        const hugeTools = makeEnv();
        load(hugeTools, compact.msgs.slice());
        hugeTools.env.tools = [{ type: 'function', function: { name: 'x', description: 'tool '.repeat(8000), parameters: {} } }];
        check('工具定义更大时保留的原文更少', hugeTools.buildApiMessages().summaryTo > without.summaryTo);
        check('ctxReserve 参数优先于上一次的工程上下文大小', (function() {
            const a = makeEnv();
            load(a, compact.msgs.slice());
            a.projectContextTokens = 20000;
            return a.buildApiMessages(null, null, 0).summaryTo === without.summaryTo;
        })());
        check('传入 ctxReserve 时按它留位', (function() {
            const a = makeEnv();
            load(a, compact.msgs.slice());
            return a.buildApiMessages(null, null, 6000).summaryTo === kept.summaryTo;
        })());
    }

    // ── M / N: 超限识别与预算收紧 ──
    console.log('M: 识别「超出上下文」的报错');
    {
        const api = makeEnv();
        [
            "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens. Try reducing the length of the messages.",
            "This model's maximum context length is 128000 tokens. However, you requested 140000 tokens (120000 in the messages, 20000 in the completion). Please reduce the length of the messages or completion.",
            'prompt is too long: 210000 tokens > 200000 maximum',
            'The input token count (1234567) exceeds the maximum number of tokens allowed (1048576).',
            "1214 > 114347, your input exceeds the model's maximum context length",
            'Your request exceeded model token limit: 262144, please reduce your prompt or max_tokens size',
            'the input length exceeds the context length',
            'context_length_exceeded',
            'Requested too many tokens (200 > 100)',
            '请求的 tokens 超出模型最大上下文长度',
            '输入超长，已超出模型上下文限制'
        ].forEach(function(msg) { check('超限：' + msg.slice(0, 46), api.isContextOverflowError(new Error(msg)) === true); });
        [
            'bad request',
            'Invalid API key',
            'HTTP 401',
            'HTTP 404',
            'max_tokens is too large: 50000. This model supports at most 16384 completion tokens, whereas you provided 50000',
            'Rate limit reached for gpt-4o in organization org-x on tokens per min (TPM): Used 100K, Requested 20K. Please try again in 6s.',
            'You exceeded your current quota, please check your plan and billing details',
            'The output token limit has been reached',
            '请求超时',
            '余额不足',
            'tool_calls must be followed by tool messages',
            ''
        ].forEach(function(msg) { check('不误判：' + (msg.slice(0, 46) || '(空)'), api.isContextOverflowError(new Error(msg)) === false); });
        check('空错误不算超限', api.isContextOverflowError(null) === false && api.isContextOverflowError(undefined) === false);
    }
    console.log('N: 预算逐档收紧，换模型后恢复');
    {
        const api = makeEnv();
        check('默认 0.8', api.budgetRatio === 0.8);
        check('收紧到 0.65', api.shrinkContextBudget() === true && api.budgetRatio === 0.65);
        check('再收到 0.5', api.shrinkContextBudget() && api.budgetRatio === 0.5);
        check('再收到 0.35', api.shrinkContextBudget() && api.budgetRatio === 0.35);
        check('下限 0.3，之后不再收紧', api.shrinkContextBudget() && api.budgetRatio === 0.3 && api.shrinkContextBudget() === false && api.budgetRatio === 0.3);
        api.resetContextBudget();
        check('恢复为 0.8', api.budgetRatio === 0.8);
        load(api, compact.msgs.slice());
        const wide = api.buildApiMessages();
        api.shrinkContextBudget();
        const narrow = api.buildApiMessages();
        check('预算收紧后压缩得更多', narrow.summaryTo > wide.summaryTo, { wide: wide.summaryTo, narrow: narrow.summaryTo });
        check('收紧后的总量在新预算内', narrow.tokenCount + toolsTokens(api) <= Math.floor(api.env.ctxLimit * 0.65));
    }

    // ── O: 后台摘要 ──
    // 128K 档的模型 + 60 轮长对话：压缩范围分成几块，一次任务即可全部处理
    function jobApi(extra) {
        const api = makeEnv(Object.assign({ ctxLimit: 131072 }, extra || {}));
        load(api, talkHistory(60));
        api.to = api.buildApiMessages().summaryTo;
        return api;
    }
    console.log('O1: 摘要在空闲时后台生成，并随会话保存');
    {
        const api = jobApi();
        const msgs = api.hist;
        const conv = api.conv;
        check('这段历史需要压缩', api.to > 0);
        api.scheduleContextSummary(conv, api.to);
        check('排队后等 1.5 秒再发起', api.env.fetches.length === 0 && api.clock.pending() === 1);
        api.clock.tick(1499);
        check('等待期间不发请求', api.env.fetches.length === 0);
        api.clock.tick(2);
        check('空闲时发起请求', api.env.fetches.length > 0);
        await flush();
        const n = api.env.fetches.length;
        const body = api.env.fetches[0].body;
        check('非流式、不带工具', body.stream === false && body.tools === undefined && body.max_tokens === 2048);
        check('思考调到最低', body.reasoning_effort === 'low');
        check('系统提示词要求按固定标题输出摘要', /## User goals and requirements/.test(body.messages[0].content) && /## Open items and next steps/.test(body.messages[0].content));
        check('第一块从压缩范围的起点开始', body.messages[1].content.indexOf('Transcript (oldest first):\n[user] ASK-0 ') === 0);
        check('压缩范围之外的内容不进记录', api.env.fetches.every(function(f) { return f.body.messages[1].content.indexOf('NEWEST') === -1 && f.body.messages[1].content.indexOf('ASK-59 ') === -1; }));
        check('后面的块带着前面的摘要逐块并入', api.env.fetches.slice(1).every(function(f, i) { return f.body.messages[1].content.indexOf('Previous recap:\nRECAP#' + (i + 1) + '\n') === 0; }));
        check('一次任务就覆盖了整个压缩范围', conv.contextSummary && conv.contextSummary.cursor === api.to && conv.contextSummary.text === 'RECAP#' + n, { cursor: conv.contextSummary && conv.contextSummary.cursor, to: api.to });
        check('摘要边界记下了边界消息的特征', conv.contextSummary.fp === api.messageFingerprint(msgs[api.to - 1]));
        check('摘要随会话保存（每处理完一块保存一次）', api.env.saved === n, api.env.saved);
        check('每次请求的用量都记入统计', api.env.usage.length === n && api.env.usage.every(function(u) { return u.usage && u.usage.prompt_tokens === 100; }));
        check('带鉴权头与可取消的信号', api.env.fetches[0].options.headers.Authorization === 'Bearer secret' && api.env.fetches[0].options.signal && typeof api.env.fetches[0].options.signal.aborted === 'boolean');
        check('任务结束后不再有定时器', api.clock.pending() === 0);
        const built = api.buildApiMessages();
        check('下次构建直接用上摘要', memoryOf(built).content.indexOf('【摘要】\nRECAP#' + n) !== -1);
        check('摘要已覆盖整个压缩范围，不再排队', built.summaryTo === 0);
        check('工具调用与结果成对', pairsIntact(built.messages));
    }
    console.log('O2: 历史继续变长时在旧摘要上续写');
    {
        const api = jobApi();
        const msgs = api.hist;
        api.scheduleContextSummary(api.conv, api.to);
        api.clock.tick(1500);
        await flush();
        const firstCount = api.env.fetches.length;
        const firstText = api.conv.contextSummary.text;
        // 再聊 90 轮（压缩后留有约 35% 的余量，要超出余量才会再次压缩）。
        // 应用里会话账本与当前视图的 chatHistory 同步追加，这里照样两处都加
        for (let i = 100; i < 190; i++) {
            const turn = talkTurn(i);
            msgs.push.apply(msgs, turn);
            api.env.chatHistory.push.apply(api.env.chatHistory, turn);
        }
        msgs.push(user('再往后'));
        api.env.chatHistory.push(msgs[msgs.length - 1]);
        const second = api.buildApiMessages().summaryTo;
        check('新的压缩范围更远', second > api.to, { first: api.to, second });
        api.scheduleContextSummary(api.conv, second);
        api.clock.tick(1500);
        await flush();
        check('只为新增的那一段发请求', api.env.fetches.length > firstCount);
        const next = api.env.fetches[firstCount].body.messages[1].content;
        check('新请求带着上一版摘要', next.indexOf('Previous recap:\n' + firstText) === 0);
        check('新请求只含新增的那一段（从上次摘要的边界开始）', next.indexOf('ASK-0 ') === -1 && next.indexOf('[user] ' + msgs[api.to].content.slice(0, 12)) !== -1);
        check('摘要覆盖到新的范围', api.conv.contextSummary.cursor === second);
        check('同一会话排队时取更大的范围', (function() {
            api.scheduleContextSummary(api.conv, 10);
            api.scheduleContextSummary(api.conv, second - 4);
            return !!api.pendingSummary && api.pendingSummary.to === second - 4;
        })());
    }
    console.log('O3: 回合进行中不发摘要请求');
    {
        const api = jobApi();
        api.loading = true;
        api.scheduleContextSummary(api.conv, api.to);
        api.clock.tick(1500);
        check('生成中：不发请求，改为每 3 秒查看一次', api.env.fetches.length === 0 && api.clock.pending() === 1);
        api.clock.tick(3000);
        check('仍在生成：继续等', api.env.fetches.length === 0);
        api.loading = false;
        api.clock.tick(3000);
        check('空闲后补跑', api.env.fetches.length > 0);
        await flush();
    }
    console.log('O4: 失败后按次数退避');
    {
        let n = 0;
        const api = jobApi({ aiFetch: function() {
            n++;
            return n <= 2 ? Promise.resolve({ ok: false, status: 500, json: function() { return Promise.resolve({ error: { message: 'server exploded' } }); } })
                : Promise.resolve({ ok: true, json: function() { return Promise.resolve({ choices: [{ message: { content: 'RECAP-LATE' } }] }); } });
        } });
        api.scheduleContextSummary(api.conv, api.to);
        api.clock.tick(1500);
        await flush();
        check('失败不落库', !api.conv.contextSummary);
        check('失败后重新排队', api.clock.pending() === 1);
        api.clock.tick(59999);
        await flush();
        check('第一次失败后等 60 秒', n === 1);
        api.clock.tick(2);
        await flush();
        check('60 秒后重试', n === 2);
        api.clock.tick(119999);
        await flush();
        check('第二次失败后等 120 秒', n === 2);
        api.clock.tick(2);
        await flush();
        check('之后重试成功，并接着处理完剩下的分块', n > 3 && api.conv.contextSummary && api.conv.contextSummary.text === 'RECAP-LATE' && api.conv.contextSummary.cursor === api.to, n);
        check('成功后没有遗留定时器', api.clock.pending() === 0);
    }
    console.log('O5: 主请求开始时摘要任务让位');
    {
        const api = jobApi({ aiFetch: function(endpoint, options) {
            api.env.fetches.push({ options });
            return new Promise(function(resolve, reject) {
                options.signal.addEventListener('abort', function() { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
            });
        } });
        api.scheduleContextSummary(api.conv, api.to);
        api.clock.tick(1500);
        check('任务进行中', api.env.fetches.length === 1);
        api.abortContextSummaryJob();
        await flush();
        check('让位不算失败：8 秒后即可重试', api.clock.pending() === 1);
        api.clock.tick(7999);
        check('退避时间内不重发', api.env.fetches.length === 1);
        api.clock.tick(2);
        check('退避后重新发起', api.env.fetches.length === 2);
        api.abortContextSummaryJob();
        await flush();
        check('没有摘要任务时调用让位无副作用', (api.abortContextSummaryJob(), api.clock.pending() === 1));
    }
    console.log('O6: 排队后会话变了');
    {
        const api = jobApi();
        api.scheduleContextSummary(api.conv, api.to);
        api.conv.messages = [];
        api.clock.tick(1500);
        check('会话被清空：不再发请求', api.env.fetches.length === 0 && api.clock.pending() === 0);
    }
    console.log('O7: 三种接口格式的摘要请求');
    {
        const anth = jobApi({ apiFormat: 'anthropic', aiFetch: function(endpoint, options) {
            anth.env.fetches.push({ body: JSON.parse(options.body), headers: options.headers });
            return Promise.resolve({ ok: true, json: function() { return Promise.resolve({ content: [{ type: 'text', text: 'RECAP-A' }], usage: { input_tokens: 12, output_tokens: 6 } }); } });
        } });
        anth.scheduleContextSummary(anth.conv, anth.to);
        anth.clock.tick(1500);
        await flush();
        const a = anth.env.fetches[0];
        check('Anthropic：system 在顶层、必带 max_tokens、不带 stream', !!a.body.system && a.body.max_tokens === 2048 && a.body.messages.length === 1 && a.body.messages[0].role === 'user' && a.body.stream === undefined);
        check('Anthropic：不带思考参数', !('thinking' in a.body) && !('reasoning_effort' in a.body) && a.headers['x-api-key'] === 'secret');
        check('Anthropic：从 content 块里取摘要', anth.conv.contextSummary && anth.conv.contextSummary.text.indexOf('RECAP-A') === 0);
        const oll = jobApi({ apiFormat: 'ollama', aiFetch: function(endpoint, options) {
            oll.env.fetches.push({ body: JSON.parse(options.body) });
            return Promise.resolve({ ok: true, json: function() { return Promise.resolve({ message: { content: 'RECAP-O' } }); } });
        } });
        oll.scheduleContextSummary(oll.conv, oll.to);
        oll.clock.tick(1500);
        await flush();
        const o = oll.env.fetches[0];
        check('Ollama：num_predict 限制输出、非流式', o.body.options.num_predict === 2048 && o.body.stream === false && o.body.messages.length === 2);
        check('Ollama：不带思考参数', !('thinking' in o.body) && !('reasoning_effort' in o.body));
        check('Ollama：从 message.content 取摘要', oll.conv.contextSummary && oll.conv.contextSummary.text.indexOf('RECAP-O') === 0);
        check('Ollama 不回报用量时按估算记账', oll.env.usage.length === oll.env.fetches.length && oll.env.usage.every(function(u) { return u.fallback > 0; }));
        // 模型不支持调节思考强度时不带思考参数
        const fixed = makeEnv({ ctxLimit: 131072, modelInfo: { supportsReasoning: false } });
        load(fixed, talkHistory(60));
        fixed.scheduleContextSummary(fixed.conv, fixed.buildApiMessages().summaryTo);
        fixed.clock.tick(1500);
        await flush();
        check('模型不支持推理时不带思考参数', !('reasoning_effort' in fixed.env.fetches[0].body) && !('thinking' in fixed.env.fetches[0].body));
        // 自定义了推理等级名的模型：用最低的一档
        const leveled = makeEnv({ ctxLimit: 131072, modelInfo: { supportsReasoning: true, reasoningLevels: ['minimal', 'standard'] } });
        load(leveled, talkHistory(60));
        leveled.scheduleContextSummary(leveled.conv, leveled.buildApiMessages().summaryTo);
        leveled.clock.tick(1500);
        await flush();
        check('有自定义推理等级时取最低一档', leveled.env.fetches[0].body.reasoning_effort === 'minimal', leveled.env.fetches[0].body.reasoning_effort);
    }
    console.log('O8: 范围太长时分多次任务处理，每次任务的请求数有上限');
    {
        const api = makeEnv();
        load(api, talkHistory(40));
        const to = api.buildApiMessages().summaryTo;
        api.scheduleContextSummary(api.conv, to);
        api.clock.tick(1500);
        await flush();
        const firstRun = api.env.fetches.length;
        check('一次任务最多 12 次请求', firstRun === 12, firstRun);
        check('每次请求的记录都不超过块上限（估算）', api.env.fetches.every(function(f) { return api.estimateTokens(f.body.messages[1].content) < 5200; }));
        check('先覆盖到前面一部分', api.conv.contextSummary && api.conv.contextSummary.cursor > 0 && api.conv.contextSummary.cursor < to);
        const nextTo = api.buildApiMessages().summaryTo;
        check('剩下的范围留给下一次', nextTo > api.conv.contextSummary.cursor && nextTo <= to, { cursor: api.conv.contextSummary.cursor, nextTo, to });
        api.scheduleContextSummary(api.conv, nextTo);
        api.clock.tick(1500);
        await flush();
        check('下一次任务从上次停下的地方继续，直至覆盖完', api.conv.contextSummary.cursor === to && api.env.fetches.slice(firstRun).every(function(f) { return f.body.messages[1].content.indexOf('[user] ASK-0 ') === -1; }));
        check('最终不再需要补摘要', api.buildApiMessages().summaryTo === 0);
    }
    console.log('O9: 摘要为空算失败');
    {
        const api = jobApi({ aiFetch: function() {
            return Promise.resolve({ ok: true, json: function() { return Promise.resolve({ choices: [{ message: { content: '   ' } }] }); } });
        } });
        api.scheduleContextSummary(api.conv, api.to);
        api.clock.tick(1500);
        await flush();
        check('空摘要不落库，稍后重试', !api.conv.contextSummary && api.clock.pending() === 1);
    }
    console.log('O11: 多块任务中途被打断——已处理的部分保留，下次从停下的地方继续');
    {
        const pending = [];
        const api = jobApi({ aiFetch: function(endpoint, options) {
            return new Promise(function(resolve, reject) {
                options.signal.addEventListener('abort', function() { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
                pending.push({ resolve, body: JSON.parse(options.body), done: false });
            });
        } });
        const ok = (p, text) => { p.done = true; p.resolve({ ok: true, json: function() { return Promise.resolve({ choices: [{ message: { content: text } }] }); } }); };
        api.scheduleContextSummary(api.conv, api.to);
        api.clock.tick(1500);
        check('任务已发出第一块请求', pending.length === 1, pending.length);
        for (let i = 1; i <= 3; i++) {
            ok(pending[pending.length - 1], 'PART' + i);
            await flush();
        }
        const stoppedAt = api.conv.contextSummary ? api.conv.contextSummary.cursor : 0;
        check('每处理完一块就落库', api.conv.contextSummary && api.conv.contextSummary.text === 'PART3' && stoppedAt > 0 && stoppedAt < api.to, api.conv.contextSummary && api.conv.contextSummary.cursor);
        api.abortContextSummaryJob();
        await flush();
        check('打断后已处理的部分仍在', api.conv.contextSummary && api.conv.contextSummary.cursor === stoppedAt);
        api.clock.tick(8000);
        check('恢复后接着处理剩下的部分：带着已落库的摘要', pending.length === 5 && pending[4].body.messages[1].content.indexOf('Previous recap:\nPART3') === 0, pending.length);
        for (let guard = 0; guard < 20; guard++) {
            const open = pending.filter(function(p) { return !p.done; })[0];
            if (!open) break;
            ok(open, 'PART-N');
            await flush();
        }
        check('最终覆盖整个范围', api.conv.contextSummary && api.conv.contextSummary.cursor === api.to && api.clock.pending() === 0, api.conv.contextSummary && api.conv.contextSummary.cursor);
    }
    console.log('O10: 远程端不生成摘要');
    {
        const api = makeEnv({ remote: true });
        load(api, compact.msgs.slice());
        api.scheduleContextSummary(api.conv, api.buildApiMessages().summaryTo);
        api.clock.tick(60000);
        check('手机远程端只是桌面状态的镜像，不发请求', api.env.fetches.length === 0);
    }

    // ── P: Token 估算 ──
    console.log('P: 日文、韩文、表情按重字符估算');
    {
        const api = makeEnv();
        check('平假名', api.estimateTokens('こんにちは') === 8, api.estimateTokens('こんにちは'));
        check('谚文', api.estimateTokens('안녕하세요') === 8, api.estimateTokens('안녕하세요'));
        check('表情', api.estimateTokens('😀😀') === 3, api.estimateTokens('😀😀'));
        check('汉字', api.estimateTokens('你好') === 3);
        check('英文仍按四字符一个 Token', api.estimateTokens('abcd') === 1 && api.estimateTokens('abcd '.repeat(100)) === 125);
        check('空值', api.estimateTokens('') === 0 && api.estimateTokens(null) === 0);
    }

    // ── Q: 上下文构成与摘要记录 ──
    console.log('Q: 上下文构成里单列「对话记忆」');
    {
        const api = makeEnv();
        load(api, compact.msgs.slice());
        const messages = api.buildApiMessages().messages;
        const b = api.computeContextBreakdown(messages);
        check('摘要有自己的一项', b.memory > 0);
        check('系统提示词只算首条', b.system === api.estimateTokens(SYSTEM_PROMPT));
        const total = messages.reduce(function(s, m) { return s + api.estimateTokens(typeof m.content === 'string' ? m.content : ''); }, 0);
        check('各项相加等于全部消息', b.system + b.memory + b.messages + b.project === total, { sum: b.system + b.memory + b.messages, total });
        const plain = makeEnv();
        load(plain, [user('你好'), reply('你好')]);
        check('没有对话记忆时该项为 0', plain.computeContextBreakdown(plain.buildApiMessages().messages).memory === 0);
    }
    {
        const api = makeEnv({ locale: 'en' });
        load(api, compact.msgs.slice());
        check('英文界面用英文的记忆说明', memoryOf(api.buildApiMessages()).content.indexOf('[Conversation memory]') === 0);
    }
    {
        const api = makeEnv();
        const chunks = api.renderRecapChunks([
            user('读一下这个文件'),
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ success: true, data: 'line\n'.repeat(2000) }) },
            { role: 'tool_result', name: 'read_file', tool_call_id: 'c1' },
            reply('文件有 2000 行。')
        ], 0, 5, 100000);
        check('给摘要模型的记录：工具调用与结果各一行', chunks.length === 1 && /\[assistant called tool\] read_file/.test(chunks[0].text) && /\[tool result read_file\] \{"success"/.test(chunks[0].text));
        check('结果只留首尾', chunks[0].text.indexOf('…') !== -1);
        const many = api.renderRecapChunks(compact.msgs.slice(0, 30), 0, 30, 1000);
        check('超过上限时分块，且覆盖到末尾', many.length > 1 && many[many.length - 1].to === 30 && many[0].to < 30);
        const empty = api.renderRecapChunks([{ role: 'tool_result', name: 'x' }], 0, 1, 1000);
        check('没有可摘要的内容时不产生分块', empty.length === 0);
    }

    console.log(failures === 0 ? '\n全部通过 ✓' : '\n失败 ' + failures + ' 项 ✗');
    process.exit(failures === 0 ? 0 : 1);
}

main().catch(function(e) { console.error(e); process.exit(1); });
