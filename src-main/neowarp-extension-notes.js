/**
 * SOLO 的 JS 模式与扩展编辑器共用同一份"扩展怎么写"的说明。
 *
 * 这份说明写在扩展编辑器的系统提示词里（src-renderer/extension-editor/ai-shared.js
 * 的 STRINGS.zh / STRINGS.en）。两个页面由不同的协议加载、互不可见，所以由主进程
 * 把那份提示词读出来，截取其中讲扩展写法的部分，通过 IPC 交给 SOLO 的提示词使用。
 * 说明只需要维护一处：改了扩展编辑器的提示词，SOLO 也跟着更新。
 *
 * 读取或解析失败时返回 null，SOLO 会退回到自带的简短说明。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE_FILE = path.resolve(__dirname, '../src-renderer/extension-editor/ai-shared.js');

// 提示词的最后一个章节讲的是"怎么在扩展编辑器里输出修改块"，与 SOLO 无关，从这里截断
const STOP_AT = {
    zh: '## 修改编辑器中的代码',
    en: '## Editing the file in the editor'
};

let cached;

/**
 * @returns {?{zh: string, en: string}} 扩展写法的说明（中英文各一份）；读不到时为 null
 */
function loadExtensionNotes () {
    if (cached !== undefined) return cached;
    cached = null;
    try {
        let source = fs.readFileSync(SOURCE_FILE, 'utf8');
        // STRINGS 是文件内部一个立即执行函数里的局部变量，外面取不到。
        // 只在内存里的函数末尾加一行把它交出来，不改动文件本身。
        const tail = source.lastIndexOf('})();');
        if (tail < 0) return null;
        source = source.slice(0, tail) + '\n  window.__NEOWARP_AI_STRINGS = STRINGS;\n' + source.slice(tail);
        const sandbox = { window: {} };
        vm.runInNewContext(source, sandbox, { filename: 'ai-shared.js', timeout: 1000 });
        const strings = sandbox.window.__NEOWARP_AI_STRINGS;
        const result = {};
        ['zh', 'en'].forEach(language => {
            const prompt = strings && strings[language] && strings[language].systemPrompt;
            if (typeof prompt !== 'string') return;
            const stop = prompt.indexOf(STOP_AT[language]);
            const notes = (stop >= 0 ? prompt.slice(0, stop) : prompt).trim();
            if (notes) result[language] = notes;
        });
        if (result.zh || result.en) cached = result;
    } catch (e) {
        // 读不到说明不影响 SOLO 的其它功能
        cached = null;
    }
    return cached;
}

module.exports = { loadExtensionNotes };
