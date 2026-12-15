/**
 * Tests for the plain functions behind SOLO's JavaScript project tools
 * (src-main/neowarp-js-edit.js) and for sharing the extension notes with the
 * extension editor (src-main/neowarp-extension-notes.js).
 *
 * Covers S14 in specs/AI编程DSL优化Spec.md: partial edits with an exact-match check,
 * a syntax check before writing, and reading a file one range of lines at a time.
 *
 *   node scripts/test-solo-js-edit.js
 */
const path = require('path');
const { applyTextEdit, checkJsSyntax, sliceLines } = require(path.join(__dirname, '..', 'src-main/neowarp-js-edit.js'));
const { loadExtensionNotes } = require(path.join(__dirname, '..', 'src-main/neowarp-extension-notes.js'));
const { makeChecker } = require('./lib/ai-test-helpers');

const { check, finish } = makeChecker();

console.log('--- applyTextEdit ---');
{
    const file = 'class A {\n  getInfo() {\n    return {};\n  }\n}\n';
    const out = applyTextEdit(file, 'return {};', "return {id: 'a'};");
    check('a unique passage is replaced', !out.error && out.content === "class A {\n  getInfo() {\n    return {id: 'a'};\n  }\n}\n" &&
        out.replacements === 1, JSON.stringify(out));
    check('the line of the edit is reported', out.line === 3, JSON.stringify(out));
}
{
    const file = 'f();\nconst x = 1;\nf();\n';
    const out = applyTextEdit(file, 'f();', 'g();');
    check('an ambiguous passage is refused', out.error && /appears 2 times/.test(out.error) && /lines 1, 3/.test(out.error),
        JSON.stringify(out));
    check('the file is not changed when the edit is refused', file === 'f();\nconst x = 1;\nf();\n');
    const all = applyTextEdit(file, 'f();', 'g();', { replaceAll: true });
    check('replace_all replaces every occurrence', !all.error && all.content === 'g();\nconst x = 1;\ng();\n' && all.replacements === 2,
        JSON.stringify(all));
}
{
    const out = applyTextEdit('a;\nb;\n', 'const missing = 1;', 'x');
    check('a passage that is not in the file is refused', out.error && /was not found/.test(out.error) &&
        /const missing = 1;/.test(out.error), JSON.stringify(out));
    check('an empty old_text is refused', applyTextEdit('a;', '  ', 'b').error !== undefined);
}
{
    // 模型引用代码时缩进常与文件不同：忽略行首尾空白后仍能对上，并保留文件原有的缩进
    const file = '  if (a) {\n    b();\n  }\n';
    const out = applyTextEdit(file, 'if (a) {\n  b();\n}', 'if (a) {\n  c();\n}');
    check('a passage with different indentation still matches', !out.error && /c\(\);/.test(out.content), JSON.stringify(out));
    check('the indentation of the file is kept', out.content === '  if (a) {\n    c();\n  }\n', JSON.stringify(out.content));
}
{
    const out = applyTextEdit('a;\r\nb;\r\n', 'b;', 'c;');
    check('Windows line endings are kept', out.content === 'a;\r\nc;\r\n', JSON.stringify(out.content));
}
{
    const out = applyTextEdit('a;\n// old comment\nb;\n', '// old comment\n', '');
    check('an empty new_text deletes the passage', !out.error && out.content === 'a;\nb;\n', JSON.stringify(out.content));
}

console.log('--- checkJsSyntax ---');
check('valid code passes', checkJsSyntax('class A { getInfo() { return {}; } }\n').ok === true);
{
    const out = checkJsSyntax('class A {\n  getInfo( { return {}; }\n}\n', 'ext.js');
    check('a syntax error is reported with its line', out.ok === false && out.line === 2, JSON.stringify(out));
    check('nothing is executed by the check', checkJsSyntax('throw new Error("must not run");').ok === true);
}

console.log('--- sliceLines ---');
check('a range of lines is returned with its bounds',
    JSON.stringify(sliceLines('1\n2\n3\n4\n5', 2, 4)) === JSON.stringify({ text: '2\n3\n4', startLine: 2, endLine: 4, totalLines: 5 }),
    JSON.stringify(sliceLines('1\n2\n3\n4\n5', 2, 4)));
check('out-of-range bounds are clamped',
    sliceLines('1\n2\n3', 2, 99).endLine === 3 && sliceLines('1\n2\n3', 0, 2).startLine === 1);

console.log('--- extension notes shared with the extension editor ---');
{
    const notes = loadExtensionNotes();
    check('the notes are read from the extension editor prompt', !!notes && typeof notes.zh === 'string' && typeof notes.en === 'string',
        JSON.stringify(notes && { zh: notes.zh && notes.zh.length, en: notes.en && notes.en.length }));
    check('the Chinese notes cover block definitions and the API', /积木定义要点/.test(notes.zh) && /可用的 API/.test(notes.zh));
    check('the English notes cover block definitions and the API', /Block definitions/.test(notes.en) && /Available APIs/.test(notes.en));
    check('the part about the editor\'s own patch protocol is left out',
        !/修改编辑器中的代码/.test(notes.zh) && !/Editing the file in the editor/.test(notes.en));
}

finish('SOLO JavaScript tools');
