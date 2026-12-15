/**
 * SOLO 的 JS 工程工具用到的纯函数：按原文替换、语法检查、按行读取。
 * 不依赖 Electron，可以直接在 Node 中运行测试（scripts/test-solo-js-edit.js）。
 */
const vm = require('vm');

/** 把换行符统一成 \n，并记住原来的风格，写回时还原。 */
function normalizeEol (text) {
    const crlf = text.indexOf('\r\n') !== -1;
    return { text: crlf ? text.replace(/\r\n/g, '\n') : text, crlf: crlf };
}

/** needle 在 text 中出现的位置（不重叠）。 */
function findOccurrences (text, needle) {
    const positions = [];
    let index = text.indexOf(needle);
    while (index !== -1) {
        positions.push(index);
        index = text.indexOf(needle, index + Math.max(1, needle.length));
    }
    return positions;
}

/** 第 index 个字符所在的行号（从 1 开始）。 */
function lineNumberOf (text, index) {
    let line = 1;
    for (let i = 0; i < index && i < text.length; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

/**
 * 把 content 中的一段原文替换成新文字（edit_js_file 工具）。
 *
 * 匹配顺序：先按原样匹配；找不到时忽略每行首尾的空白再匹配一次（模型引用的代码
 * 缩进常与文件里的不同）。两种都找不到时返回错误，并说明原文的第一行是什么。
 *
 * @param {string} content 文件当前内容
 * @param {string} oldText 要被替换的原文（必须能在文件中找到）
 * @param {string} newText 替换后的文字
 * @param {{replaceAll?: boolean}} [options] replaceAll 为 true 时替换每一处，
 *   否则原文出现多次就报错，让模型提供更长的上下文
 * @returns {{content: string, replacements: number, line: number}|{error: string}}
 */
function applyTextEdit (content, oldText, newText, options) {
    const opts = options || {};
    if (typeof content !== 'string') return { error: 'The project file could not be read.' };
    if (typeof oldText !== 'string' || oldText.trim() === '') {
        return { error: 'old_text is required: paste the exact code you want to replace.' };
    }
    if (typeof newText !== 'string') {
        return { error: 'new_text must be text. Pass an empty string to delete the old code.' };
    }
    const file = normalizeEol(content);
    const needle = normalizeEol(oldText).text;
    const replacement = normalizeEol(newText).text;

    let positions = findOccurrences(file.text, needle);
    let matchedLength = needle.length;
    if (positions.length === 0) {
        // 忽略行首尾空白后的匹配：逐行比较
        const fileLines = file.text.split('\n');
        const needleLines = needle.split('\n');
        const wanted = needleLines.map(line => line.trim());
        const starts = [];
        for (let i = 0; i + wanted.length <= fileLines.length; i++) {
            let same = true;
            for (let j = 0; j < wanted.length; j++) {
                if (fileLines[i + j].trim() !== wanted[j]) {
                    same = false;
                    break;
                }
            }
            if (same) starts.push(i);
        }
        if (starts.length === 0) {
            const firstLine = needleLines[0].trim();
            return {
                error: 'old_text was not found in the file. Copy the text exactly from read_js_file (its first line was: "' +
                    firstLine.substring(0, 80) + '"). The file has ' + fileLines.length + ' lines.'
            };
        }
        if (starts.length > 1 && !opts.replaceAll) {
            return {
                error: 'old_text appears ' + starts.length + ' times in the file (lines ' +
                    starts.slice(0, 5).map(n => n + 1).join(', ') + (starts.length > 5 ? ', …' : '') +
                    '). Include a few more surrounding lines so that it matches exactly one place, or pass replace_all: true.'
            };
        }
        const chosen = starts[0];
        const from = fileLines.slice(0, chosen).join('\n').length;
        const span = fileLines.slice(chosen, chosen + wanted.length).join('\n');
        const start = chosen === 0 ? 0 : from + 1;
        // 模型给出的代码没有缩进时，按文件里原来那一行的缩进放回去
        const fileIndent = (/^[ \t]*/.exec(fileLines[chosen]) || [''])[0];
        const needleIndent = (/^[ \t]*/.exec(needleLines[0]) || [''])[0];
        let replacementText = replacement;
        if (fileIndent && !needleIndent && replacement) {
            replacementText = replacement.split('\n')
                .map(line => (line ? fileIndent + line : line))
                .join('\n');
        }
        const content = file.text.slice(0, start) + replacementText + file.text.slice(start + span.length);
        return finish(content, file, starts.length, lineNumberOf(file.text, start));
    }
    if (positions.length > 1 && !opts.replaceAll) {
        return {
            error: 'old_text appears ' + positions.length + ' times in the file (lines ' +
                positions.slice(0, 5).map(p => lineNumberOf(file.text, p)).join(', ') +
                (positions.length > 5 ? ', …' : '') +
                '). Include a few more surrounding lines so that it matches exactly one place, or pass replace_all: true.'
        };
    }
    const start = positions[0];
    const text = positions.length > 1
        ? file.text.split(needle).join(replacement)
        : file.text.slice(0, start) + replacement + file.text.slice(start + matchedLength);
    return finish(text, file, positions.length, lineNumberOf(file.text, start));
}

function finish (text, file, replacements, line) {
    return {
        content: file.crlf ? text.replace(/\n/g, '\r\n') : text,
        replacements: replacements,
        line: line
    };
}

/**
 * 只检查 JavaScript 的语法，不执行代码。
 * @returns {{ok: true}|{ok: false, error: string, line: ?number}}
 */
function checkJsSyntax (code, filename) {
    if (typeof code !== 'string') return { ok: false, error: 'The file is not text.', line: null };
    try {
        // 编译成脚本（顶层可以有 return 之外的任何语句），不会运行
        new vm.Script(code, { filename: filename || 'extension.js' });
        return { ok: true };
    } catch (e) {
        if (e instanceof SyntaxError) {
            // 语法错误的位置在堆栈里：形如 "<文件名>:行号"
            let line = null;
            const locationLine = String(e.stack || '').split('\n').find(l => l.indexOf(filename || 'extension.js') !== -1);
            const match = locationLine && /:(\d+)\s*$/.exec(locationLine);
            if (match) line = Number(match[1]);
            return { ok: false, error: e.message, line: line };
        }
        return { ok: false, error: String((e && e.message) || e), line: null };
    }
}

/**
 * 按行号取出文件的一段（行号从 1 开始，包含两端）。
 * @returns {{text: string, startLine: number, endLine: number, totalLines: number}}
 */
function sliceLines (content, startLine, endLine) {
    const file = normalizeEol(String(content == null ? '' : content));
    const lines = file.text.split('\n');
    const total = lines.length;
    let start = Math.trunc(Number(startLine));
    let end = Math.trunc(Number(endLine));
    if (!isFinite(start)) start = 1;
    if (!isFinite(end)) end = total;
    start = Math.max(1, start);
    end = Math.min(total, Math.max(start, end));
    const text = lines.slice(start - 1, end).join('\n');
    return { text: file.crlf ? text.replace(/\n/g, '\r\n') : text, startLine: start, endLine: end, totalLines: total };
}

module.exports = { applyTextEdit, checkJsSyntax, sliceLines, findOccurrences };
