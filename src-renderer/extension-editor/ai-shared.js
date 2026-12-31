/* NeoWarp 扩展编辑器 —— AI 面板共享模块
 * 同一个面板工厂同时服务两个场景：
 *  - 停靠在扩展编辑器右侧的侧栏（extension-editor.html）
 *  - 弹出的独立 AI 窗口（ai-panel.html）
 * 调用方通过 options 注入差异点：取代码、插入代码、设置读写、状态变化上报。
 */
(function () {
  'use strict';

  var STRINGS = {
    zh: {
      aiTitle: 'AI 助手',
      saved: '已保存',
      aiSettings: 'AI 设置',
      clearChat: '清空对话',
      model: '模型',
      channel: '渠道',
      openSettings: '打开设置',
      manageHint: '模型与 API Key 在「设置 → AI 模型」中管理，与 AI 助手、NeoWarp SOLO 共用。',
      noConfigs: '还没有模型配置，点「打开设置」添加',
      freeModelsTitle: '免费模型',
      myModelsTitle: '我的模型',
      freeEnded: '免费使用活动已结束',
      inputPlaceholder: '询问关于代码的问题…',
      send: '发送',
      stop: '停止生成',
      noApiKey: '请先在设置中选择模型并填写 API Key',
      insertCode: '插入',
      replaceCode: '替换全文',
      confirmReplace: '确认替换？',
      copyCode: '复制',
      copied: '已复制到剪贴板',
      copiedShort: '已复制',
      inserted: '代码已插入编辑器',
      requestFailed: '请求失败：',
      reasoningTitle: '思考过程',
      noAnswer: '模型没有给出最终回答，可在上方「思考过程」中查看它的推理。',
      welcomeTitle: '扩展开发助手',
      welcome: '我会自动读取编辑器里的当前代码，并可直接把修改写入编辑器（Ctrl+Z 可撤销）。试试下面的快捷操作：',
      quickExplain: '解释当前代码',
      quickOptimize: '优化这段代码',
      quickAddBlock: '添加一个积木',
      quickFix: '检查并修复问题',
      quickEdit: '直接改代码',
      promptExplain: '请解释当前代码的功能和整体结构。',
      promptOptimize: '请审查当前代码，指出可以优化的地方，并直接修改代码。',
      promptAddBlock: '请基于当前扩展，再添加一个实用的积木，并直接写进当前代码。',
      promptFix: '请检查当前代码是否存在问题（语法、逻辑、API 用法），发现问题就直接修复。',
      promptEdit: '请帮我完善当前扩展：补充一个实用的积木并修复潜在问题，直接修改代码。',
      autoApplyLabel: '允许 AI 直接改代码',
      autoApplyHint: '开启后，AI 的修改会自动写入编辑器，随时可以 Ctrl+Z 撤销',
      editCard: '直接修改',
      editReplace: '替换全文',
      editInsert: '插入光标处',
      editPatch: '局部替换',
      editApplying: '正在应用…',
      editApplied: '已写入编辑器',
      editFailed: '应用失败',
      editDisabled: '自动修改已关闭',
      editApply: '应用此修改',
      systemPrompt: '你是 NeoWarp 扩展编辑器里的开发助手，帮助用户编写和调试 TurboWarp / Scratch 扩展。扩展是一个独立的 JavaScript 文件。\n' +
        '用简体中文回答，代码注释也用简体中文，回答保持简洁。解释或举例时的代码用 Markdown 代码块展示；真正修改文件时使用文末介绍的修改块。\n' +
        '\n' +
        '## 运行环境\n' +
        '- 扩展作为普通脚本加载：不能使用 import、export、require，顶层不能使用 await。\n' +
        '- 必须在文件顶层同步执行 Scratch.extensions.register(new MyExtension())，注册的是实例而不是类；不要等异步操作完成后再注册。\n' +
        '- getInfo() 必须同步返回纯数据，编辑器的积木预览也依赖它。\n' +
        '- 扩展有两种运行方式。「添加到项目」时不在沙盒中运行，可以使用全部接口；通过「我的扩展」加载时默认在沙盒中运行，此时 Scratch.vm、runtime 以及积木方法的第二个参数 util 都不存在。操作角色、舞台等依赖这些对象的功能，必须像下面的示例那样先判断再使用，并提醒用户在扩展库里为该扩展勾选「是否允许不在沙盒内运行」。写上 Scratch.extensions.unsandboxed = true 不会改变运行方式。\n' +
        '\n' +
        '## 完整示例\n' +
        '```javascript\n' +
        '(function (Scratch) {\n' +
        "  'use strict';\n" +
        '\n' +
        '  class MyExtension {\n' +
        '    constructor () {\n' +
        '      // 只有扩展不在沙盒中运行时才能拿到 runtime，否则为 null\n' +
        '      this.runtime = (Scratch.vm && Scratch.vm.runtime) || null;\n' +
        '      // 实例属性可以在积木之间保存状态\n' +
        '      this.score = 0;\n' +
        '    }\n' +
        '\n' +
        '    getInfo () {\n' +
        '      return {\n' +
        "        id: 'myExtension', // 只能包含英文字母和数字，不能与已有扩展重名\n" +
        "        name: '我的扩展',\n" +
        "        color1: '#4C97FF', // 积木主色\n" +
        "        color2: '#3373CC', // 积木描边色，可选\n" +
        '        blocks: [\n' +
        '          // 分隔线\n' +
        "          '---',\n" +
        '          // 文字标签，不是积木\n' +
        "          {blockType: Scratch.BlockType.LABEL, text: '分数'},\n" +
        '          // 命令块：[参数名] 对应 arguments 中的同名参数\n' +
        '          {\n' +
        "            opcode: 'setScore',\n" +
        '            blockType: Scratch.BlockType.COMMAND,\n' +
        "            text: '把分数设为 [AMOUNT]',\n" +
        '            arguments: {\n' +
        '              AMOUNT: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        '          // 返回块：必须返回 number、string 或 boolean\n' +
        "          {opcode: 'getScore', blockType: Scratch.BlockType.REPORTER, text: '分数'},\n" +
        '          // 带下拉菜单的布尔块：必须返回 true 或 false\n' +
        '          {\n' +
        "            opcode: 'compareScore',\n" +
        '            blockType: Scratch.BlockType.BOOLEAN,\n' +
        "            text: '分数 [COMPARE] [AMOUNT]',\n" +
        '            arguments: {\n' +
        "              COMPARE: {type: Scratch.ArgumentType.STRING, menu: 'comparisons', defaultValue: '>'},\n" +
        '              AMOUNT: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        '          // 帽子块：方法的返回值由 false 变为 true 时，启动它下面的脚本\n' +
        '          {\n' +
        "            opcode: 'whenScoreReaches',\n" +
        '            blockType: Scratch.BlockType.HAT,\n' +
        "            text: '当分数达到 [TARGET] 时',\n" +
        '            arguments: {\n' +
        '              TARGET: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        "          '---',\n" +
        "          {blockType: Scratch.BlockType.LABEL, text: '角色'},\n" +
        '          // 参数 util 只在扩展不在沙盒中运行时存在\n' +
        '          {\n' +
        "            opcode: 'moveSteps',\n" +
        '            blockType: Scratch.BlockType.COMMAND,\n' +
        "            text: '向右移动 [STEPS] 步',\n" +
        '            arguments: {\n' +
        '              STEPS: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        '          // NAME 使用动态菜单\n' +
        '          {\n' +
        "            opcode: 'hideSprite',\n" +
        '            blockType: Scratch.BlockType.COMMAND,\n' +
        "            text: '隐藏角色 [NAME]',\n" +
        '            arguments: {\n' +
        "              NAME: {type: Scratch.ArgumentType.STRING, menu: 'sprites', defaultValue: ''},\n" +
        '            }\n' +
        '          },\n' +
        '          // 返回块也可以是异步的\n' +
        "          {opcode: 'getFact', blockType: Scratch.BlockType.REPORTER, text: '随机冷知识'}\n" +
        '        ],\n' +
        '        menus: {\n' +
        '          // 固定选项：直接写数组\n' +
        "          comparisons: ['>', '<', '='],\n" +
        '          // 动态选项：items 填方法名的字符串；acceptReporters: true 时输入口里还可以放入返回块\n' +
        "          sprites: {items: 'getSpriteItems', acceptReporters: true}\n" +
        '        }\n' +
        '      };\n' +
        '    }\n' +
        '\n' +
        '    setScore (args) {\n' +
        '      // 参数的类型不固定，先转换再使用\n' +
        '      this.score = Scratch.Cast.toNumber(args.AMOUNT);\n' +
        '    }\n' +
        '\n' +
        '    getScore () {\n' +
        '      return this.score;\n' +
        '    }\n' +
        '\n' +
        '    compareScore (args) {\n' +
        '      const amount = Scratch.Cast.toNumber(args.AMOUNT);\n' +
        "      if (args.COMPARE === '>') return this.score > amount;\n" +
        "      if (args.COMPARE === '<') return this.score < amount;\n" +
        '      return this.score === amount;\n' +
        '    }\n' +
        '\n' +
        '    whenScoreReaches (args) {\n' +
        '      return this.score >= Scratch.Cast.toNumber(args.TARGET);\n' +
        '    }\n' +
        '\n' +
        '    moveSteps (args, util) {\n' +
        '      // 沙盒中没有 util，无法操作角色\n' +
        '      if (!util || !util.target) return;\n' +
        '      const target = util.target; // 正在运行这段脚本的角色\n' +
        '      const steps = Scratch.Cast.toNumber(args.STEPS);\n' +
        '      target.setXY(target.x + steps, target.y);\n' +
        '    }\n' +
        '\n' +
        '    // 修改其它角色：通过 runtime 按名称查找\n' +
        '    hideSprite (args) {\n' +
        '      if (!this.runtime) return;\n' +
        '      const target = this.runtime.getSpriteTargetByName(Scratch.Cast.toString(args.NAME));\n' +
        '      if (target) target.setVisible(false);\n' +
        '    }\n' +
        '\n' +
        '    // 动态菜单的方法：返回字符串数组或 {text, value} 对象数组，至少返回一项\n' +
        '    getSpriteItems () {\n' +
        "      if (!this.runtime) return ['角色1'];\n" +
        '      const names = this.runtime.targets\n' +
        '        .filter(target => !target.isStage)\n' +
        '        .map(target => target.sprite.name);\n' +
        '      return [...new Set(names)];\n' +
        '    }\n' +
        '\n' +
        '    // 需要等待的操作：写成 async 方法，或者返回 Promise\n' +
        '    async getFact () {\n' +
        '      try {\n' +
        '        // 接口地址只是示例，实际使用时请替换\n' +
        "        const response = await Scratch.fetch('https://api.example.com/fact');\n" +
        '        const data = await response.json();\n' +
        '        return data.fact;\n' +
        '      } catch (error) {\n' +
        "        return ''; // 请求失败时返回空字符串\n" +
        '      }\n' +
        '    }\n' +
        '  }\n' +
        '\n' +
        '  Scratch.extensions.register(new MyExtension());\n' +
        '})(Scratch);\n' +
        '```\n' +
        '\n' +
        '## 积木定义要点\n' +
        "- blocks 数组的每一项是一个积木对象，分隔线是字符串 '---'。不要使用 ['opcode', 'command', '文字'] 这样的数组写法，它在这里无效，会让积木全部加载失败。\n" +
        '- opcode 是实现积木的方法名，类中必须有同名方法。text 中的 [参数名] 必须与 arguments 中的键一一对应，布尔参数写作 <[FLAG]>。\n' +
        '- blockType（Scratch.BlockType）：COMMAND 命令块、REPORTER 返回块、BOOLEAN 布尔块、HAT 帽子块、EVENT（只能由代码启动的帽子块，没有实现方法）、CONDITIONAL 条件块、LOOP 循环块、LABEL 标签、BUTTON 按钮。\n' +
        '- 可选字段：isTerminal: true 表示下方不能继续接积木；filter: [Scratch.TargetType.SPRITE] 表示只在角色的积木区显示（STAGE 表示舞台）；hideFromPalette: true 表示不在积木区显示；disableMonitor: true 表示不为返回块显示监视器复选框；allowDropAnywhere: true 表示返回块可以放进任何输入口，包括布尔输入口。\n' +
        "- 参数类型（Scratch.ArgumentType）：NUMBER 数字、STRING 文本、BOOLEAN 布尔、ANGLE 角度、COLOR 颜色（'#rrggbb' 形式的字符串）、NOTE 音符（0–127，60 是中央 C）、MATRIX 点阵图案、COSTUME 造型名称、SOUND 声音名称、IMAGE 积木上的图片（需要提供 dataURI）。没有 BROADCAST 类型，广播用下拉菜单实现。\n" +
        "- menus 定义下拉菜单。固定选项直接写数组，例如 sizes: ['小', '大']，也可以写成 {items: [...], acceptReporters: true}；动态选项把 items 写成方法名的字符串，该方法返回字符串数组或 {text, value} 对象数组，并且至少返回一项。使用菜单的参数写成 {type: Scratch.ArgumentType.STRING, menu: 'sizes', defaultValue: '小'}。\n" +
        '- 条件块和循环块：方法返回数字表示进入第几个分支，不返回值（undefined）表示跳过。循环块靠不返回值来结束，不要用 false 表示结束。\n' +
        "- 用代码启动帽子块（包括 Scratch 自带的「当接收到」）：this.runtime.startHats('扩展ID_opcode', {参数名: 值})，opcode 前要带扩展 ID，例如 'event_whenbroadcastreceived'。列出项目中的广播消息：遍历 this.runtime.getTargetForStage().variables，取出其中 type 为 'broadcast_msg' 的变量。\n" +
        "- 积木定义在加载后发生变化时，调用 Scratch.vm.extensionManager.refreshBlocks('扩展ID') 刷新积木区。\n" +
        '\n' +
        '## 积木实现要点\n' +
        '- this 指向扩展实例，实例属性可以在积木之间保存状态。\n' +
        "- 参数值的类型不固定（数字参数也可能收到字符串），先用 Scratch.Cast.toNumber()、Scratch.Cast.toString() 或 Scratch.Cast.toBoolean() 转换。空的布尔输入口得到空字符串 ''。\n" +
        '- 返回块和布尔块必须返回 number、string 或 boolean；需要等待的操作写成 async 方法，或者返回 Promise。\n' +
        '- 代码风格与示例和编辑器模板保持一致：缩进 2 个空格，使用单引号，语句以分号结尾，方法名与括号之间留一个空格。不要使用 alert、confirm 等阻塞式弹窗。\n' +
        '\n' +
        '## 可用的 API\n' +
        "- 两种运行方式下都可用：Scratch.ArgumentType、Scratch.BlockType、Scratch.BlockShape（HEXAGONAL、ROUND、SQUARE）、Scratch.TargetType（SPRITE、STAGE）、Scratch.Cast（toNumber、toString、toBoolean、compare、isWhiteSpace、toListIndex），以及 Scratch.fetch(url, options)，它发送网络请求并返回 Promise<Response>，接口需要支持跨域。\n" +
        '- 以下接口仅当扩展不在沙盒中运行时可用：\n' +
        '  - Scratch.vm 是虚拟机，Scratch.renderer 是渲染器。\n' +
        "  - this.runtime：getTargetForStage() 返回舞台，getEditingTarget() 返回当前选中的角色，getSpriteTargetByName(名称) 按名称查找角色，targets 包含所有角色和舞台；此外还有 startHats()、emitProjectChanged()（修改了需要保存到项目中的数据后调用）、ioDevices.clock.projectTimer()（计时器）、ioDevices.mouse.getClientX() / getClientY() / getIsDown()（鼠标）、ioDevices.keyboard.getKeyIsDown(按键)（键盘）、stageWidth 和 stageHeight（舞台尺寸，默认 480 × 360），以及 on(事件名, 回调)，例如监听 'PROJECT_START'（点击绿旗）和 'PROJECT_STOP_ALL'（停止）。\n" +
        '  - util：util.target 是正在运行这段脚本的角色，util.yield() 让出当前这一帧，util.startHats() 用来启动帽子块，util.stackFrame 是用来保存循环进度等状态的普通对象。\n' +
        '  - 角色（target）：x、y（舞台中心是 0, 0）、direction、size、visible、isStage、sprite.name、setXY(x, y)、setDirection(角度)、setSize(大小)、setCostume(序号)、getCostumes()、setEffect(名称, 值)、clearEffects()、lookupVariableByNameAndType(名称, 类型)。\n' +
        '- 使用上面没有列出的接口之前，先确认它确实存在。\n' +
        '- 交付前检查：每个积木都有同名的实现方法，每个 [参数名] 都有对应的 arguments 定义，对 runtime、util、Scratch.vm 的访问都先做了判断。\n' +
        '\n' +
        '## 修改编辑器中的代码\n' +
        '当用户让你编写、补充、优化或修复扩展时，必须真正修改文件，而不是只给出建议。先用一两句话说明打算怎么改，再输出修改块。修改块直接写在回答正文里，不要把整个修改块再包进 Markdown 代码围栏，也不要用省略号或注释代替代码。编辑器会按顺序自动应用修改块（用户可以关闭自动应用），所以不必再把改动的代码重复贴出来。\n' +
        '\n' +
        '局部替换（patch）：修改或新增少量代码时优先使用。\n' +
        '<neowarp-edit action="patch">\n' +
        '<neowarp-find>\n' +
        '原文\n' +
        '</neowarp-find>\n' +
        '<neowarp-with>\n' +
        '新文\n' +
        '</neowarp-with>\n' +
        '</neowarp-edit>\n' +
        '- neowarp-find 中的内容必须与当前文件逐字符一致，包括缩进和空行，并且在文件中只出现一次；可能重复时多带几行上下文。\n' +
        '- 新增代码时，把插入位置之前的几行原文作为 find，把这几行原文加上新代码作为 with。例如添加一个积木需要两个 patch：一个把积木定义加进 getInfo() 的 blocks 数组，另一个在类中添加实现方法。\n' +
        '- 多个 patch 按顺序应用，后面的 patch 要以前面的 patch 应用之后的文件内容为准。\n' +
        '\n' +
        '替换整个文件（replace）：从零编写扩展、当前文件只有模板或者改动范围很大时使用，必须给出完整可运行的文件。\n' +
        '<neowarp-edit action="replace">\n' +
        '```javascript\n' +
        '完整文件\n' +
        '```\n' +
        '</neowarp-edit>\n' +
        '\n' +
        '插入到光标处（insert）：你看不到光标的位置，只在用户明确要求时使用。\n' +
        '<neowarp-edit action="insert">\n' +
        '```javascript\n' +
        '要插入的代码\n' +
        '```\n' +
        '</neowarp-edit>\n' +
        '\n' +
        '用户只是提问或者要求解释代码时，不要输出修改块。'
    },
    en: {
      aiTitle: 'AI Assistant',
      saved: 'Saved',
      aiSettings: 'AI Settings',
      clearChat: 'Clear chat',
      model: 'Model',
      channel: 'Channel',
      openSettings: 'Open settings',
      manageHint: 'Models and API keys live in Settings → AI Models, shared with the NeoWarp AI assistant and SOLO.',
      noConfigs: 'No model configs yet — open settings to add one',
      freeModelsTitle: 'Free models',
      myModelsTitle: 'My models',
      freeEnded: 'Free offer has ended',
      inputPlaceholder: 'Ask about your code…',
      send: 'Send',
      stop: 'Stop generating',
      noApiKey: 'Pick a model and set an API key in Settings first',
      insertCode: 'Insert',
      replaceCode: 'Replace file',
      confirmReplace: 'Confirm replace?',
      copyCode: 'Copy',
      copied: 'Copied to clipboard',
      copiedShort: 'Copied',
      inserted: 'Code inserted into editor',
      requestFailed: 'Request failed: ',
      reasoningTitle: 'Thinking',
      noAnswer: 'The model returned no final answer; its reasoning is shown above.',
      welcomeTitle: 'Extension Developer Assistant',
      welcome: 'I automatically read the code in the editor and can apply changes directly (undo with Ctrl+Z). Try a quick action:',
      quickExplain: 'Explain this code',
      quickOptimize: 'Optimize this code',
      quickAddBlock: 'Add a block',
      quickFix: 'Check & fix issues',
      quickEdit: 'Edit the code',
      promptExplain: 'Please explain what the current code does and how it is structured.',
      promptOptimize: 'Please review the current code, point out what can be improved, and edit the code directly.',
      promptAddBlock: 'Based on the current extension, please add one more useful block and write it into the current code.',
      promptFix: 'Please check the current code for problems (syntax, logic, API usage) and fix any that you find.',
      promptEdit: 'Improve the current extension: add a useful block, fix potential issues, and edit the code directly.',
      autoApplyLabel: 'Let AI edit code directly',
      autoApplyHint: 'When enabled, AI edits are applied to the editor automatically and can be undone with Ctrl+Z',
      editCard: 'Direct edit',
      editReplace: 'Replace file',
      editInsert: 'Insert at cursor',
      editPatch: 'Replace snippet',
      editApplying: 'Applying…',
      editApplied: 'Applied to editor',
      editFailed: 'Apply failed',
      editDisabled: 'Auto-apply is off',
      editApply: 'Apply this edit',
      systemPrompt: 'You are the development assistant in the NeoWarp extension editor. You help users write and debug TurboWarp / Scratch extensions. An extension is a single JavaScript file.\n' +
        'Reply in English and keep answers concise; write code comments in English. Show code in Markdown code blocks when explaining or giving examples, and use the edit blocks described at the end when you actually change the file.\n' +
        '\n' +
        '## Runtime environment\n' +
        '- An extension is loaded as a plain script: import, export and require are not available, and await cannot be used at the top level.\n' +
        '- Scratch.extensions.register(new MyExtension()) must run synchronously at the top level of the file, and it takes an instance rather than the class. Do not wait for asynchronous work before registering.\n' +
        '- getInfo() must synchronously return plain data; the block preview of the editor relies on it.\n' +
        '- An extension can run in two ways. When it is added to a project with "Add to Project", it runs without a sandbox and can use every API. When it is loaded through "My Extensions", it runs in a sandbox by default, where Scratch.vm, the runtime and util (the second parameter of a block method) do not exist. Features that depend on those objects must check for them first, as in the example below, and you should tell the user to enable the run-without-sandbox option for that extension in the extension library. Writing Scratch.extensions.unsandboxed = true does not change how an extension runs.\n' +
        '\n' +
        '## Complete example\n' +
        '```javascript\n' +
        '(function (Scratch) {\n' +
        "  'use strict';\n" +
        '\n' +
        '  class MyExtension {\n' +
        '    constructor () {\n' +
        '      // The runtime only exists when the extension runs without a sandbox; null otherwise\n' +
        '      this.runtime = (Scratch.vm && Scratch.vm.runtime) || null;\n' +
        '      // Instance properties can store state shared by blocks\n' +
        '      this.score = 0;\n' +
        '    }\n' +
        '\n' +
        '    getInfo () {\n' +
        '      return {\n' +
        "        id: 'myExtension', // Letters and digits only; must not match another extension\n" +
        "        name: 'My Extension',\n" +
        "        color1: '#4C97FF', // Main block color\n" +
        "        color2: '#3373CC', // Block border color, optional\n" +
        '        blocks: [\n' +
        '          // Separator\n' +
        "          '---',\n" +
        '          // Text label, not a block\n' +
        "          {blockType: Scratch.BlockType.LABEL, text: 'Score'},\n" +
        '          // Command block: each [NAME] matches an argument with the same name\n' +
        '          {\n' +
        "            opcode: 'setScore',\n" +
        '            blockType: Scratch.BlockType.COMMAND,\n' +
        "            text: 'set score to [AMOUNT]',\n" +
        '            arguments: {\n' +
        '              AMOUNT: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        '          // Reporter block: must return a number, string or boolean\n' +
        "          {opcode: 'getScore', blockType: Scratch.BlockType.REPORTER, text: 'score'},\n" +
        '          // Boolean block with a fixed menu: must return true or false\n' +
        '          {\n' +
        "            opcode: 'compareScore',\n" +
        '            blockType: Scratch.BlockType.BOOLEAN,\n' +
        "            text: 'score [COMPARE] [AMOUNT]',\n" +
        '            arguments: {\n' +
        "              COMPARE: {type: Scratch.ArgumentType.STRING, menu: 'comparisons', defaultValue: '>'},\n" +
        '              AMOUNT: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        '          // Hat block: its script starts when the return value of the method changes from false to true\n' +
        '          {\n' +
        "            opcode: 'whenScoreReaches',\n" +
        '            blockType: Scratch.BlockType.HAT,\n' +
        "            text: 'when score reaches [TARGET]',\n" +
        '            arguments: {\n' +
        '              TARGET: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        "          '---',\n" +
        "          {blockType: Scratch.BlockType.LABEL, text: 'Sprites'},\n" +
        '          // The parameter util only exists when the extension runs without a sandbox\n' +
        '          {\n' +
        "            opcode: 'moveSteps',\n" +
        '            blockType: Scratch.BlockType.COMMAND,\n' +
        "            text: 'move [STEPS] steps to the right',\n" +
        '            arguments: {\n' +
        '              STEPS: {type: Scratch.ArgumentType.NUMBER, defaultValue: 10}\n' +
        '            }\n' +
        '          },\n' +
        '          // NAME uses a dynamic menu\n' +
        '          {\n' +
        "            opcode: 'hideSprite',\n" +
        '            blockType: Scratch.BlockType.COMMAND,\n' +
        "            text: 'hide sprite [NAME]',\n" +
        '            arguments: {\n' +
        "              NAME: {type: Scratch.ArgumentType.STRING, menu: 'sprites', defaultValue: ''},\n" +
        '            }\n' +
        '          },\n' +
        '          // A reporter block can also be asynchronous\n' +
        "          {opcode: 'getFact', blockType: Scratch.BlockType.REPORTER, text: 'random fact'}\n" +
        '        ],\n' +
        '        menus: {\n' +
        '          // Fixed items: write the array directly\n' +
        "          comparisons: ['>', '<', '='],\n" +
        '          // Dynamic items: items is the name of a method; acceptReporters: true also lets reporters be dropped into the input\n' +
        "          sprites: {items: 'getSpriteItems', acceptReporters: true}\n" +
        '        }\n' +
        '      };\n' +
        '    }\n' +
        '\n' +
        '    setScore (args) {\n' +
        '      // Argument values do not have fixed types, so convert them first\n' +
        '      this.score = Scratch.Cast.toNumber(args.AMOUNT);\n' +
        '    }\n' +
        '\n' +
        '    getScore () {\n' +
        '      return this.score;\n' +
        '    }\n' +
        '\n' +
        '    compareScore (args) {\n' +
        '      const amount = Scratch.Cast.toNumber(args.AMOUNT);\n' +
        "      if (args.COMPARE === '>') return this.score > amount;\n" +
        "      if (args.COMPARE === '<') return this.score < amount;\n" +
        '      return this.score === amount;\n' +
        '    }\n' +
        '\n' +
        '    whenScoreReaches (args) {\n' +
        '      return this.score >= Scratch.Cast.toNumber(args.TARGET);\n' +
        '    }\n' +
        '\n' +
        '    moveSteps (args, util) {\n' +
        '      // There is no util in the sandbox, so sprites cannot be moved\n' +
        '      if (!util || !util.target) return;\n' +
        '      const target = util.target; // The sprite running this script\n' +
        '      const steps = Scratch.Cast.toNumber(args.STEPS);\n' +
        '      target.setXY(target.x + steps, target.y);\n' +
        '    }\n' +
        '\n' +
        '    // Changing another sprite: find it by name through the runtime\n' +
        '    hideSprite (args) {\n' +
        '      if (!this.runtime) return;\n' +
        '      const target = this.runtime.getSpriteTargetByName(Scratch.Cast.toString(args.NAME));\n' +
        '      if (target) target.setVisible(false);\n' +
        '    }\n' +
        '\n' +
        '    // Dynamic menu method: return an array of strings or {text, value} objects with at least one item\n' +
        '    getSpriteItems () {\n' +
        "      if (!this.runtime) return ['Sprite1'];\n" +
        '      const names = this.runtime.targets\n' +
        '        .filter(target => !target.isStage)\n' +
        '        .map(target => target.sprite.name);\n' +
        '      return [...new Set(names)];\n' +
        '    }\n' +
        '\n' +
        '    // For operations that need to wait, use an async method or return a Promise\n' +
        '    async getFact () {\n' +
        '      try {\n' +
        '        // The endpoint is only an example; replace it with a real one\n' +
        "        const response = await Scratch.fetch('https://api.example.com/fact');\n" +
        '        const data = await response.json();\n' +
        '        return data.fact;\n' +
        '      } catch (error) {\n' +
        "        return ''; // Return an empty string when the request fails\n" +
        '      }\n' +
        '    }\n' +
        '  }\n' +
        '\n' +
        '  Scratch.extensions.register(new MyExtension());\n' +
        '})(Scratch);\n' +
        '```\n' +
        '\n' +
        '## Block definitions\n' +
        "- Each item in the blocks array is a block object, and a separator is the string '---'. Do not use the array form ['opcode', 'command', 'text']: it is not supported here and makes every block fail to load.\n" +
        '- opcode is the name of the method that implements the block, so the class must contain a method with that name. Each [NAME] in text must match a key in arguments, and a Boolean argument is written as <[FLAG]>.\n' +
        '- blockType (Scratch.BlockType): COMMAND, REPORTER, BOOLEAN, HAT, EVENT (a hat block that only code can start and that has no implementation method), CONDITIONAL, LOOP, LABEL and BUTTON.\n' +
        '- Optional fields: isTerminal: true removes the connection below the block; filter: [Scratch.TargetType.SPRITE] shows the block only for sprites (use STAGE for the stage); hideFromPalette: true hides the block from the palette; disableMonitor: true hides the checkbox of a reporter; allowDropAnywhere: true lets a reporter be dropped into any input, including Boolean inputs.\n' +
        "- Argument types (Scratch.ArgumentType): NUMBER, STRING, BOOLEAN, ANGLE, COLOR (a string such as '#ff0000'), NOTE (a MIDI note from 0 to 127; 60 is middle C), MATRIX (a dot pattern), COSTUME (a costume name), SOUND (a sound name) and IMAGE (a picture on the block; needs dataURI). There is no BROADCAST type; use a dropdown menu instead.\n" +
        "- menus defines dropdown menus. Fixed items can be written as an array, for example sizes: ['small', 'large'], or as {items: [...], acceptReporters: true}. For dynamic items, set items to the name of a method that returns an array of strings or {text, value} objects with at least one item. An argument that uses a menu is written as {type: Scratch.ArgumentType.STRING, menu: 'sizes', defaultValue: 'small'}.\n" +
        '- CONDITIONAL and LOOP blocks: returning a number enters that branch, and returning nothing (undefined) skips it. A LOOP block ends by returning nothing, so never use false to end it.\n' +
        "- To start a hat block from code, including the broadcast hat of Scratch itself, call this.runtime.startHats('extensionId_opcode', {ARG: value}). The opcode must include the extension ID, for example 'event_whenbroadcastreceived'. To list the broadcasts in a project, iterate over this.runtime.getTargetForStage().variables and take the variables whose type is 'broadcast_msg'.\n" +
        "- When block definitions change after the extension has loaded, call Scratch.vm.extensionManager.refreshBlocks('extensionId') to update the palette.\n" +
        '\n' +
        '## Block implementations\n' +
        '- this is the extension instance, and instance properties can store state shared by blocks.\n' +
        "- Argument values do not have fixed types (a NUMBER argument can receive a string), so convert them first with Scratch.Cast.toNumber(), Scratch.Cast.toString() or Scratch.Cast.toBoolean(). An empty Boolean input gives an empty string, ''.\n" +
        '- Reporter and Boolean blocks must return a number, string or boolean. Write methods that need to wait as async methods or let them return a Promise.\n' +
        '- Use the same code style as the example and the editor template: 2-space indentation, single quotes, a semicolon at the end of each statement and a space between a method name and its parentheses. Do not use blocking dialogs such as alert or confirm.\n' +
        '\n' +
        '## Available APIs\n' +
        "- Available in both run modes: Scratch.ArgumentType, Scratch.BlockType, Scratch.BlockShape (HEXAGONAL, ROUND, SQUARE), Scratch.TargetType (SPRITE, STAGE), Scratch.Cast (toNumber, toString, toBoolean, compare, isWhiteSpace, toListIndex) and Scratch.fetch(url, options), which sends a network request and returns a Promise<Response>; the API must allow cross-origin requests.\n" +
        '- The following is available only when the extension runs without a sandbox:\n' +
        '  - Scratch.vm is the virtual machine and Scratch.renderer is the renderer.\n' +
        "  - this.runtime: getTargetForStage() returns the stage, getEditingTarget() returns the selected sprite and getSpriteTargetByName(name) finds a sprite by name; targets contains every sprite and the stage. It also offers startHats(), emitProjectChanged() (call it after changing data that should be saved in the project), ioDevices.clock.projectTimer(), ioDevices.mouse.getClientX() / getClientY() / getIsDown(), ioDevices.keyboard.getKeyIsDown(key), stageWidth and stageHeight (480 × 360 by default), and on(eventName, callback) for events such as 'PROJECT_START' (the green flag) and 'PROJECT_STOP_ALL'.\n" +
        '  - util: util.target is the sprite running the script, util.yield() yields the current frame, util.startHats() starts hat blocks, and util.stackFrame is a plain object for storing state such as loop progress.\n' +
        '  - A target has x, y (the center of the stage is 0, 0), direction, size, visible, isStage, sprite.name, setXY(x, y), setDirection(degrees), setSize(size), setCostume(index), getCostumes(), setEffect(name, value), clearEffects() and lookupVariableByNameAndType(name, type).\n' +
        '- Before using an API that is not listed above, make sure that it exists.\n' +
        '- Before finishing, check that every block has a method with the same name, that every [NAME] has a matching entry in arguments and that every access to runtime, util or Scratch.vm is guarded.\n' +
        '\n' +
        '## Editing the file in the editor\n' +
        'When the user asks you to write, extend, optimize or fix an extension, you must actually change the file instead of only giving advice. Start with one or two sentences describing what you will change, then output edit blocks. Write edit blocks directly in the answer: do not wrap a whole edit block in a Markdown code fence, and do not replace code with ellipses or comments. The editor applies edit blocks in order automatically (the user can turn auto-apply off), so you do not need to paste the changed code again.\n' +
        '\n' +
        'Patch: the preferred way to change or add a small amount of code.\n' +
        '<neowarp-edit action="patch">\n' +
        '<neowarp-find>\n' +
        'original code\n' +
        '</neowarp-find>\n' +
        '<neowarp-with>\n' +
        'new code\n' +
        '</neowarp-with>\n' +
        '</neowarp-edit>\n' +
        '- The content of neowarp-find must match the current file character for character, including indentation and blank lines, and it must appear exactly once; include a few more lines of context if it could repeat.\n' +
        '- To add code, use the lines just before the insertion point as find, and those same lines followed by the new code as with. For example, adding a block takes two patches: one adds the block definition to the blocks array in getInfo(), and the other adds the implementation method to the class.\n' +
        '- Patches are applied in order, so each patch must be written against the file as it will be after the previous patches.\n' +
        '\n' +
        'Replace: use it to write an extension from scratch, when the file only contains the template, or for large changes. It must contain a complete, runnable file.\n' +
        '<neowarp-edit action="replace">\n' +
        '```javascript\n' +
        'the complete file\n' +
        '```\n' +
        '</neowarp-edit>\n' +
        '\n' +
        'Insert at the cursor: you cannot see where the cursor is, so use this only when the user explicitly asks for it.\n' +
        '<neowarp-edit action="insert">\n' +
        '```javascript\n' +
        'code to insert\n' +
        '```\n' +
        '</neowarp-edit>\n' +
        '\n' +
        'Do not output edit blocks when the user only asks a question or wants the code explained.'
    }
  };

  // 与 NeoWarp AI 助手（ai-assistant.html）一致的完整服务商/模型表
  // 模型信息更新于 2026-12，来源：各厂商官方模型/定价文档；已停售/退役的
  // 旧模型不再列出（GPT-5.3 Codex、Kimi K2.6/K2.7、openPangu 2.0、
  // qwen3.8-max/qwen3.7-flash 等）。
  var PROVIDERS = {
    openai: {
      name: 'OpenAI',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      models: [
        {id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra'},
        {id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol'},
        {id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra'},
        {id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol'},
        {id: 'gpt-6-sol', name: 'GPT-6 Sol'},
        {id: 'gpt-6-luna', name: 'GPT-6 Luna'},
        {id: 'gpt-6-astra', name: 'GPT-6 Astra'},
        {id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol'},
        {id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra'},
        {id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna'},
        {id: 'gpt-5.5', name: 'GPT-5.5'},
        {id: 'gpt-5.4', name: 'GPT-5.4'},
        {id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini'},
        {id: 'gpt-5.4-nano', name: 'GPT-5.4 Nano'}
      ],
      defaultModel: 'gpt-6.3-astra'
    },
    deepseek: {
      name: 'DeepSeek',
      endpoint: 'https://api.deepseek.com/chat/completions',
      models: [
        {id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro'},
        {id: 'deepseek-flash', name: 'DeepSeek Flash'}
      ],
      defaultModel: 'deepseek-v4-pro'
    },
    glm: {
      name: 'Zhipu GLM',
      endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      models: [
        {id: 'glm-5.4', name: 'GLM-5.4'},
        {id: 'glm-5.3', name: 'GLM-5.3'},
        {id: 'glm-5.3-flash', name: 'GLM-5.3 Flash'},
        {id: 'glm-5.3-flashx', name: 'GLM-5.3 FlashX'},
        {id: 'glm-5.2', name: 'GLM-5.2'}
      ],
      defaultModel: 'glm-5.4'
    },
    kimi: {
      name: 'Kimi (Moonshot)',
      endpoint: 'https://api.moonshot.cn/v1/chat/completions',
      models: [
        {id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro'},
        {id: 'kimi-k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed'},
        {id: 'kimi-k3.2-flash', name: 'Kimi K3.2 Flash'},
        {id: 'kimi-k3', name: 'Kimi K3'}
      ],
      defaultModel: 'kimi-k3.1-pro'
    },
    gemini: {
      name: 'Google Gemini',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      models: [
        {id: 'gemini-4-carbon', name: 'Gemini 4 Carbon'},
        {id: 'gemini-4-neon', name: 'Gemini 4 Neon'},
        {id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen'},
        {id: 'gemini-4-argon', name: 'Gemini 4 Argon'},
        {id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash'}
      ],
      defaultModel: 'gemini-4-carbon'
    },
    huaweipangu: {
      name: 'Huawei Pangu',
      endpoint: 'https://api.modelarts-maas.com/v2/chat/completions',
      models: [
        {id: 'openpangu-2.1-pro', name: 'Pangu 2.1 Pro'}
      ],
      defaultModel: 'openpangu-2.1-pro'
    },
    qwen: {
      name: 'Qwen',
      endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      models: [
        {id: 'qwen4-max', name: 'Qwen4 Max'},
        {id: 'qwen3.7-plus', name: 'Qwen3.7 Plus'},
        {id: 'qwen3.8-flash', name: 'Qwen3.8 Flash'}
      ],
      defaultModel: 'qwen4-max'
    },
    // Anthropic 原生协议：请求体/鉴权头/流式事件都与 OpenAI 不同
    anthropic: {
      name: 'Anthropic',
      endpoint: 'https://api.anthropic.com/v1/messages',
      apiFormat: 'anthropic',
      models: [
        {id: 'claude-fable-5-2', name: 'Claude Fable 5.2'},
        {id: 'claude-opus-5-6', name: 'Claude Opus 5.6'},
        {id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6'},
        {id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5'}
      ],
      defaultModel: 'claude-sonnet-5-6'
    },
    // Ollama 本地推理（/api/chat）
    ollama: {
      name: 'Ollama',
      endpoint: 'http://localhost:11434/api/chat',
      apiFormat: 'ollama',
      models: [
        {id: 'qwen3.8', name: 'Qwen3.8'},
        {id: 'deepseek-r1', name: 'DeepSeek R1'},
        {id: 'gemma4', name: 'Gemma 4'},
        {id: 'gpt-oss', name: 'gpt-oss'},
        {id: 'llama4', name: 'Llama 4'}
      ],
      defaultModel: 'qwen3.8'
    },
    custom: {
      name: 'Custom',
      nameEn: 'Custom',
      nameZh: '自定义',
      endpoint: '',
      isCustom: true,
      models: [],
      defaultModel: ''
    }
  };

  /**
   * 创建 AI 面板。
   * @param {object} options
   * @param {'zh'|'en'} options.lang
   * @param {() => (Promise<{name: string, content: string}|null>|{name: string, content: string}|null)} options.getCode
   * @param {(code: string) => void} options.insertCode
   * @param {(code: string) => void} [options.replaceCode] 用代码替换编辑器整个文件内容（带二次确认）
   * @param {(edit: {action: string, code?: string, find?: string, with?: string}) => boolean|Promise<boolean>} [options.applyEdit]
   *   应用 AI 编辑指令（replace / insert / patch）；缺省时回退到 replaceCode / insertCode
   * @param {{getSettings: () => Promise<object>, saveSettings: (s: object) => Promise<any>, onChanged: (cb: (s: object) => void) => void}} [options.legacySettingsApi] 已废弃
   * @param {{getConfigs: () => Promise<{configs: Array, activeId: string|null}>, saveActive: (activeId: string, configs: Array) => Promise<any>, onChanged: (cb: (payload: object) => void) => void, openSettings: (section?: string) => void}} options.settingsApi
   *   统一模型配置存储的访问口（AI 助手 / SOLO / 桌面设置共用同一份）
   * @param {(state: {chatHistory: Array}) => void} [options.onStateChanged]
   * @param {() => Promise<string>} [options.getProxyToken] tw-ai-proxy 转发协议的
   *   能力令牌（主进程按窗口来源签发）；缺省走 ExtensionEditorPreload
   */
  function createNeoWarpAiPanel (options) {
    var strings = STRINGS[options.lang] || STRINGS.en;
    var lang = options.lang === 'zh' ? 'zh' : 'en';

    var aiConfig = {provider: 'openai', apiKey: '', model: '', customEndpoint: '', customModelId: '', apiFormat: 'openai'};
    // 统一存储里的全部模型配置与激活项 id
    var modelConfigs = [];
    var activeConfigId = null;
    // 渠道下拉当前选中的 key（会话内记忆，不持久化）
    var currentChannelKey = null;
    var chatHistory = [];
    var streaming = false;
    var abortController = null;

    function $ (id) {
      return document.getElementById(id);
    }

    // 「直接改代码」默认开启；关闭后 AI 仍会给出编辑块，但需手动点卡片上的按钮应用
    var AUTO_APPLY_KEY = 'neowarp.extensionEditor.ai.autoApply';
    function readAutoApply () {
      try {
        var value = window.localStorage.getItem(AUTO_APPLY_KEY);
        return value === null ? true : value === '1';
      } catch (error) {
        return true;
      }
    }
    function writeAutoApply (enabled) {
      try {
        window.localStorage.setItem(AUTO_APPLY_KEY, enabled ? '1' : '0');
      } catch (error) {
        // 隐私模式或自定义协议下 localStorage 不可用时仅保留会话内状态
      }
    }
    function autoApplyEnabled () {
      var checkbox = $('ai-auto-apply');
      return checkbox ? checkbox.checked : true;
    }

    function notifyStateChanged () {
      if (options.onStateChanged) {
        options.onStateChanged(getState());
      }
    }

    // ── Toast ─────────────────────────────────────────────────
    var toastTimer = null;
    function showToast (message) {
      var toast = $('toast');
      if (!toast) return;
      toast.textContent = message;
      toast.classList.add('visible');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () {
        toast.classList.remove('visible');
      }, 2600);
    }

    // ── 文案与表单初始化 ──────────────────────────────────────
    function applyStrings () {
      $('ai-title').textContent = strings.aiTitle;
      $('ai-settings-btn').title = strings.aiSettings;
      $('ai-clear-btn').title = strings.clearChat;
      $('ai-model-select-label').textContent = strings.model;
      var channelLabelEl = $('ai-channel-select-label');
      if (channelLabelEl) channelLabelEl.textContent = strings.channel;
      $('ai-open-settings').textContent = strings.openSettings;
      $('ai-settings-hint').textContent = strings.manageHint;
      var autoApplyLabel = $('ai-auto-apply-label');
      if (autoApplyLabel) autoApplyLabel.textContent = strings.autoApplyLabel;
      var autoApplyHint = $('ai-auto-apply-hint');
      if (autoApplyHint) autoApplyHint.textContent = strings.autoApplyHint;
      var autoApplyCheckbox = $('ai-auto-apply');
      if (autoApplyCheckbox) autoApplyCheckbox.checked = readAutoApply();
      $('ai-input').placeholder = strings.inputPlaceholder;
      $('ai-send').title = strings.send;
    }

    function init () {
      applyStrings();

      $('ai-settings-btn').addEventListener('click', toggleSettings);
      $('ai-model-chip').addEventListener('click', toggleSettings);
      $('ai-clear-btn').addEventListener('click', clearChat);
      $('ai-model-select').addEventListener('change', onModelSelectChanged);
      var channelSelectEl = $('ai-channel-select');
      if (channelSelectEl) channelSelectEl.addEventListener('change', onChannelSelectChanged);
      var autoApplyCheckbox = $('ai-auto-apply');
      if (autoApplyCheckbox) {
        autoApplyCheckbox.addEventListener('change', function () {
          writeAutoApply(autoApplyCheckbox.checked);
        });
      }
      $('ai-open-settings').addEventListener('click', openAppSettings);
      $('ai-send').addEventListener('click', onSendClicked);
      $('ai-input').addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          onSendClicked();
        }
      });
      $('ai-input').addEventListener('input', autoResizeInput);

      showWelcome();

      if (options.settingsApi.getConfigs) {
        options.settingsApi.getConfigs().then(applyModelConfigs);
      }
      if (options.settingsApi.onChanged) {
        options.settingsApi.onChanged(applyModelConfigs);
      }
    }

    // 模型与 API Key 的管理入口已移至应用设置（桌面设置窗口 → AI 模型）
    function openAppSettings () {
      if (options.settingsApi.openSettings) {
        // 'ai'：直达桌面设置的 AI 模型页
        options.settingsApi.openSettings('ai');
      }
    }

    function toggleSettings () {
      $('ai-settings').classList.toggle('open');
    }

    function clearChat () {
      chatHistory = [];
      $('ai-messages').innerHTML = '';
      showWelcome();
      notifyStateChanged();
    }

    // 采用统一存储发来的配置列表与激活项（初始化拉取与广播共用）
    function applyModelConfigs (payload) {
      modelConfigs = (payload && payload.configs) || [];
      activeConfigId = (payload && payload.activeId) || null;
      if (!modelConfigs.some(function (c) { return c.id === activeConfigId; })) {
        activeConfigId = modelConfigs.length ? modelConfigs[0].id : null;
      }
      applyActiveToAiConfig(activeConfig());
      fillChannelSelect();
      fillModelSelect();
      updateModelChip();
    }

    function activeConfig () {
      return modelConfigs.find(function (c) { return c.id === activeConfigId; }) ||
        modelConfigs[0] || null;
    }

    function applyActiveToAiConfig (cfg) {
      cfg = cfg || null;
      aiConfig.provider = cfg ? (cfg.provider || 'openai') : 'openai';
      aiConfig.apiKey = cfg ? (cfg.apiKey || '') : '';
      aiConfig.model = cfg ? (cfg.model || '') : '';
      aiConfig.customEndpoint = cfg ? (cfg.customEndpoint || '') : '';
      aiConfig.customModelId = cfg ? (cfg.customModelId || '') : '';
      aiConfig.apiFormat = cfg ? (cfg.apiFormat || 'openai') : 'openai';
    }

    function modelConfigLabel (cfg) {
      // 优先显示模型 ID（与顶部徽标一致），没有再回退渠道名 / 服务商名
      var provider = PROVIDERS[cfg.provider] || {};
      var modelId = provider.isCustom
        ? (cfg.customModelId || cfg.model)
        : cfg.model;
      var providerLabel = (lang === 'zh' ? (provider.nameZh || provider.name) : (provider.nameEn || provider.name)) || 'Model';
      return modelId || cfg.name || providerLabel;
    }

    // ── 免费模型活动 ──
    // 截止时间与主进程 ai-model-configs.js 的 FREE_MODEL_END_AT 一致：
    // 2026-11-30 12:00:00（UTC+8）＝ 04:00 UTC。过期后免费模型禁选。
    var FREE_MODEL_END_AT = Date.UTC(2026, 10, 30, 4, 0, 0);
    function isFreeModelConfig (cfg) {
      return !!cfg && (cfg.isFree === true || String(cfg.id || '').indexOf('free_') === 0);
    }
    function isFreeModelExpired (cfg) {
      return isFreeModelConfig(cfg) && (cfg.freeExpired === true || Date.now() >= FREE_MODEL_END_AT);
    }

    // ── 渠道分组（与 AI 助手选择器同口径）──
    // 渠道 = 同一服务商 / 同一接口地址下的一组模型配置：自定义或带自定义
    // 端点的配置按端点归一化后分组，预设厂商按 provider 分组。
    function normalizeCustomEndpoint (url, apiFormat) {
      var u = String(url || '').trim();
      if (!u) return u;
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      u = u.replace(/\/+$/, '');
      if (apiFormat === 'anthropic') {
        if (/\/v1\/messages$/i.test(u)) return u;
        if (/\/v1$/i.test(u)) return u + '/messages';
        return u + '/v1/messages';
      }
      if (apiFormat === 'ollama') {
        if (/\/api\/chat$/i.test(u)) return u;
        if (!/\/api$/i.test(u)) u += '/api';
        return u + '/chat';
      }
      if (/\/(v1\/messages|api\/chat)$/i.test(u)) return u;
      if (!/\/chat\/completions$/i.test(u)) u += '/chat/completions';
      return u;
    }

    function hostOfEndpoint (url) {
      return String(url || '').replace(/^https?:\/\//i, '').split('/')[0];
    }

    function providerLabel (provider) {
      return (lang === 'zh' ? (provider.nameZh || provider.name) : (provider.nameEn || provider.name)) || '';
    }

    function channelKeyOf (cfg) {
      var provider = PROVIDERS[cfg.provider] || {};
      if (provider.isCustom || cfg.customEndpoint) {
        var apiFormat = (provider.apiFormat === 'anthropic' || provider.apiFormat === 'ollama') ? provider.apiFormat : cfg.apiFormat;
        return 'ep:' + normalizeCustomEndpoint(cfg.customEndpoint || '', apiFormat);
      }
      return 'pr:' + cfg.provider;
    }

    function channelTitleOfGroup (group) {
      for (var i = 0; i < group.configs.length; i++) {
        if (group.configs[i].name) return group.configs[i].name;
      }
      var first = group.configs[0];
      var provider = PROVIDERS[first.provider] || {};
      if (provider.isCustom || first.customEndpoint) {
        var apiFormat = (provider.apiFormat === 'anthropic' || provider.apiFormat === 'ollama') ? provider.apiFormat : first.apiFormat;
        return hostOfEndpoint(normalizeCustomEndpoint(first.customEndpoint || '', apiFormat)) || providerLabel(provider) || 'API';
      }
      return providerLabel(provider) || 'API';
    }

    function buildChannelGroups () {
      var groups = [];
      var index = {};
      modelConfigs.forEach(function (cfg) {
        if (!cfg) return;
        var key = channelKeyOf(cfg);
        if (index[key] === undefined) {
          index[key] = groups.length;
          groups.push({key: key, configs: []});
        }
        groups[index[key]].configs.push(cfg);
      });
      return groups;
    }

    function configsOfChannel (key) {
      var group = buildChannelGroups().find(function (g) { return g.key === key; });
      return group ? group.configs : [];
    }

    function fillChannelSelect () {
      var select = $('ai-channel-select');
      if (!select) return;
      select.innerHTML = '';
      var groups = buildChannelGroups();
      if (!groups.length) {
        var empty = document.createElement('option');
        empty.value = '';
        empty.textContent = strings.noConfigs;
        select.appendChild(empty);
        select.value = '';
        select.disabled = true;
        return;
      }
      select.disabled = false;
      groups.forEach(function (group) {
        var option = document.createElement('option');
        option.value = group.key;
        option.textContent = channelTitleOfGroup(group);
        select.appendChild(option);
      });
      // 当前渠道失效（配置被删除 / 广播更新）时回退：优先激活配置所在渠道
      var valid = groups.some(function (group) { return group.key === currentChannelKey; });
      if (!valid) {
        var activeCfg = activeConfig();
        var activeKey = activeCfg ? channelKeyOf(activeCfg) : null;
        currentChannelKey = groups.some(function (group) { return group.key === activeKey; }) ? activeKey : groups[0].key;
      }
      select.value = currentChannelKey;
    }

    function fillModelSelect () {
      var select = $('ai-model-select');
      if (!select) return;
      select.innerHTML = '';
      var channelConfigs = configsOfChannel(currentChannelKey);
      if (!channelConfigs.length) {
        var empty = document.createElement('option');
        empty.value = '';
        empty.textContent = strings.noConfigs;
        select.appendChild(empty);
        select.value = '';
        select.disabled = true;
        return;
      }
      select.disabled = false;
      // 只列当前渠道下的模型；活动结束的免费模型禁用（无法选中）
      var usable = [];
      channelConfigs.forEach(function (cfg) {
        var option = document.createElement('option');
        option.value = cfg.id;
        var expired = isFreeModelExpired(cfg);
        option.textContent = modelConfigLabel(cfg) + (expired ? '（' + strings.freeEnded + '）' : '');
        option.disabled = expired;
        select.appendChild(option);
        if (!expired) usable.push(cfg);
      });
      // 优先选中激活配置；其不属于该渠道时选第一条可用项
      // （不在此处改激活项，由渠道切换逻辑负责）
      var activeInChannel = usable.some(function (cfg) { return cfg.id === activeConfigId; });
      select.value = activeInChannel ? activeConfigId : (usable.length ? usable[0].id : '');
    }

    // 把激活项写回统一存储（列表一并传回，避免漏传被当成清空）
    function persistActive () {
      if (!options.settingsApi.saveActive) return;
      options.settingsApi.saveActive(activeConfigId, modelConfigs).then(function () {
        showToast(strings.saved || 'Saved');
      });
    }

    // 切换模型：立即生效并写回统一存储
    function onModelSelectChanged () {
      var id = $('ai-model-select').value;
      if (!id || id === activeConfigId) return;
      activeConfigId = id;
      applyActiveToAiConfig(activeConfig());
      updateModelChip();
      persistActive();
    }

    // 切换渠道：若激活配置不属于该渠道，自动切到该渠道第一条可用模型
    function onChannelSelectChanged () {
      currentChannelKey = $('ai-channel-select').value;
      var usable = configsOfChannel(currentChannelKey).filter(function (cfg) {
        return !isFreeModelExpired(cfg);
      });
      var activeInChannel = usable.some(function (cfg) { return cfg.id === activeConfigId; });
      if (!activeInChannel && usable.length) {
        activeConfigId = usable[0].id;
        applyActiveToAiConfig(activeConfig());
        updateModelChip();
        persistActive();
      }
      fillModelSelect();
    }

    function getEffectiveModelId () {
      var provider = PROVIDERS[aiConfig.provider];
      if (!provider) return aiConfig.model || '';
      if (provider.isCustom) {
        return aiConfig.customModelId || aiConfig.model || '';
      }
      var listed = provider.models.some(function (m) { return m.id === aiConfig.model; });
      return listed ? aiConfig.model : provider.defaultModel;
    }

    function getModelDisplayName () {
      var provider = PROVIDERS[aiConfig.provider] || {name: aiConfig.provider};
      var modelId = getEffectiveModelId();
      var found = (provider.models || []).find(function (m) { return m.id === modelId; });
      return found ? found.name : (modelId || provider.name);
    }

    function updateModelChip () {
      var chip = $('ai-model-chip');
      chip.textContent = getModelDisplayName();
      chip.title = getEffectiveModelId();
    }

    // ── 对话 ──────────────────────────────────────────────────
    function onSendClicked () {
      if (streaming) {
        if (abortController) abortController.abort();
        return;
      }
      var input = $('ai-input');
      var text = input.value.trim();
      if (!text) return;
      input.value = '';
      autoResizeInput();
      sendChat(text);
    }

    function autoResizeInput () {
      var input = $('ai-input');
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 120) + 'px';
    }

    function buildApiProxyUrl (endpoint, headers, token) {
      var url = 'tw-ai-proxy://request/?u=' + encodeURIComponent(endpoint);
      // 能力令牌：主进程按窗口来源签发，没有令牌的转发请求一律 403
      if (token) url += '&k=' + encodeURIComponent(token);
      if (headers && Object.keys(headers).length) {
        url += '&h=' + encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(headers)))));
      }
      return url;
    }

    // 令牌由主进程签发（有有效期），这里缓存一份；forceRefresh 时重新取
    var proxyTokenCache = null;
    function getProxyToken (forceRefresh) {
      if (forceRefresh) proxyTokenCache = null;
      if (!proxyTokenCache) {
        var bridge = window.ExtensionEditorPreload;
        var getter = options.getProxyToken ||
          (bridge && bridge.getAiProxyToken ? function () { return bridge.getAiProxyToken(); } : null);
        if (!getter) return Promise.reject(new Error('AI proxy bridge unavailable'));
        proxyTokenCache = Promise.resolve(getter()).catch(function (error) {
          proxyTokenCache = null;
          throw error;
        });
      }
      return proxyTokenCache;
    }

    var aiProxyBroken = false;
    async function aiFetch (endpoint, options_) {
      if (aiProxyBroken) return fetch(endpoint, options_);
      try {
        var token = await getProxyToken(false);
        var resp = await fetch(buildApiProxyUrl(endpoint, options_.headers, token), options_);
        if (resp.status === 403) {
          // 令牌可能已过期：作废缓存重取一次再试
          token = await getProxyToken(true);
          resp = await fetch(buildApiProxyUrl(endpoint, options_.headers, token), options_);
        }
        return resp;
      } catch (error) {
        if (error && error.name === 'AbortError') throw error;
        aiProxyBroken = true;
        return fetch(endpoint, options_);
      }
    }

    /**
     * 端点规范化：补什么路径取决于 API 格式。OpenAI 兼容只补
     * /chat/completions（绝不补 /v1），Anthropic 补 /v1/messages，
     * Ollama 补 /api/chat；已带对应聊天路径的端点原样返回。
     * @param {string} url
     * @param {'openai'|'anthropic'|'ollama'} apiFormat
     * @returns {string}
     */
    function normalizeEndpoint (url, apiFormat) {
      var u = String(url || '').trim();
      if (!u) return u;
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      u = u.replace(/\/+$/, '');
      if (apiFormat === 'anthropic') {
        if (/\/v1\/messages$/i.test(u)) return u;
        if (/\/v1$/i.test(u)) return u + '/messages';
        return u + '/v1/messages';
      }
      if (apiFormat === 'ollama') {
        if (/\/api\/chat$/i.test(u)) return u;
        if (!/\/api$/i.test(u)) u += '/api';
        return u + '/chat';
      }
      if (/\/(v1\/messages|api\/chat)$/i.test(u)) return u;
      if (!/\/chat\/completions$/i.test(u)) u += '/chat/completions';
      return u;
    }

    function getRequestTarget () {
      var provider = PROVIDERS[aiConfig.provider] || {};
      // 服务商预设自带格式（Anthropic / Ollama）优先，其次是配置里选定的格式
      var apiFormat = provider.apiFormat === 'anthropic' || provider.apiFormat === 'ollama'
        ? provider.apiFormat
        : (aiConfig.apiFormat === 'anthropic' || aiConfig.apiFormat === 'ollama' ? aiConfig.apiFormat : 'openai');
      var rawEndpoint = aiConfig.customEndpoint || provider.endpoint || '';
      return {
        endpoint: normalizeEndpoint(rawEndpoint, apiFormat),
        model: getEffectiveModelId(),
        apiKey: aiConfig.apiKey,
        apiFormat: apiFormat
      };
    }

    /** 按格式生成鉴权头（Anthropic 用 x-api-key + anthropic-version） */
    function buildAuthHeaders (target) {
      var headers = {'Content-Type': 'application/json'};
      if (target.apiFormat === 'anthropic') {
        if (target.apiKey) headers['x-api-key'] = target.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        headers['anthropic-dangerous-direct-browser-access'] = 'true';
      } else if (target.apiKey) {
        headers['Authorization'] = 'Bearer ' + target.apiKey;
      }
      return headers;
    }

    /** 内部 OpenAI 风格消息 → Anthropic 的 {system, messages} */
    function toAnthropicPayload (apiMessages) {
      var systemParts = [];
      var messages = [];
      (apiMessages || []).forEach(function (m) {
        if (!m || !m.role) return;
        var text = typeof m.content === 'string' ? m.content : String(m.content == null ? '' : m.content);
        if (m.role === 'system') {
          if (text) systemParts.push(text);
          return;
        }
        if (!text) return;
        var role = m.role === 'assistant' ? 'assistant' : 'user';
        var last = messages[messages.length - 1];
        // Anthropic 要求 user / assistant 交替，相邻同角色合并
        if (last && last.role === role) last.content += '\n\n' + text;
        else messages.push({role: role, content: text});
      });
      if (messages.length && messages[0].role !== 'user') {
        messages.unshift({role: 'user', content: 'Continue.'});
      }
      return {system: systemParts.join('\n\n'), messages: messages};
    }

    function toOllamaMessages (apiMessages) {
      return (apiMessages || []).map(function (m) {
        return {
          role: m.role,
          content: typeof m.content === 'string' ? m.content : String(m.content == null ? '' : m.content)
        };
      });
    }

    /** 按格式组装请求体 */
    function buildRequestBody (target, apiMessages) {
      if (target.apiFormat === 'anthropic') {
        var payload = toAnthropicPayload(apiMessages);
        var body = {
          model: target.model,
          max_tokens: 4096,
          stream: true,
          messages: payload.messages
        };
        if (payload.system) body.system = payload.system;
        return body;
      }
      if (target.apiFormat === 'ollama') {
        return {
          model: target.model,
          messages: toOllamaMessages(apiMessages),
          stream: true,
          options: {num_predict: 4096}
        };
      }
      return {model: target.model, messages: apiMessages, stream: true};
    }

    function sendChat (text) {
      var provider = PROVIDERS[aiConfig.provider] || {};
      // Ollama 本地服务默认不校验 Key，不能因为没填 Key 就把对话拦住
      var needsKey = provider.apiFormat !== 'ollama' && aiConfig.apiFormat !== 'ollama';
      if (!aiConfig.apiKey && needsKey) {
        showToast(strings.noApiKey);
        $('ai-settings').classList.add('open');
        return;
      }

      chatHistory.push({role: 'user', content: text});
      addUserBubble(text);

      var target = getRequestTarget();
      var apiMessages = [{role: 'system', content: strings.systemPrompt}];

      var beginRequest = function (codeContext) {
        if (codeContext) {
          // 文件内容每轮都会重新读取：说明这是最新内容，之前对话里的修改已经包含在内
          var content = String(codeContext.content || '');
          var hasCode = content.trim() !== '';
          var contextText;
          if (hasCode) {
            contextText = (lang === 'zh'
              ? '这是编辑器中当前打开的文件 ' + codeContext.name + ' 的最新内容（之前对话里的修改都已包含在内）：\n'
              : 'Here is the latest content of ' + codeContext.name + ', the file currently open in the editor (edits from earlier in this conversation are already included):\n') +
              '```javascript\n' + content + '\n```';
          } else {
            contextText = lang === 'zh'
              ? '编辑器中当前打开的文件 ' + codeContext.name + ' 是空的，还没有任何代码。'
              : 'The file currently open in the editor, ' + codeContext.name + ', is empty.';
          }
          apiMessages.push({role: 'user', content: contextText});
          apiMessages.push({
            role: 'assistant',
            content: lang === 'zh'
              ? (hasCode ? '好的，我已经阅读了这份代码。' : '好的，我了解了。')
              : (hasCode ? 'Got it, I have read this code.' : 'Understood.')
          });
        } else {
          apiMessages.push({
            role: 'user',
            content: lang === 'zh' ? '编辑器中目前没有打开任何文件。' : 'No file is currently open in the editor.'
          });
        }
        chatHistory.slice(-10).forEach(function (message) {
          // 只有思考没有正文的历史项不发给模型（空 content 会被部分接口拒绝）
          if (!message.content) return;
          apiMessages.push({role: message.role, content: message.content});
        });
        runStream(target, apiMessages);
      };

      Promise.resolve(options.getCode()).then(beginRequest, function () {
        beginRequest(null);
      });
    }

    // ── AI 编辑指令 ──────────────────────────────────────────
    // 模型在回答里输出 <neowarp-edit> 块；流式结束后由这里解析并写入编辑器。
    // 用文本协议而不是 function calling，兼容 OpenAI / Anthropic / Ollama /
    // 各类中转网关，且不依赖模型是否支持工具调用。
    function stripCodeFence (text) {
      var value = String(text == null ? '' : text).replace(/^\s*\r?\n/, '').replace(/\r?\n\s*$/, '');
      var fenced = /^```[^\n]*\r?\n([\s\S]*?)```\s*$/.exec(value);
      if (fenced) return fenced[1].replace(/\r?\n$/, '');
      return value;
    }

    function parseEditBlock (raw) {
      var head = /<neowarp-edit\b([^>]*)>/i.exec(raw);
      if (!head) return null;
      var actionMatch = /\baction\s*=\s*["']?([a-z-]+)/i.exec(head[1] || '');
      var action = actionMatch ? actionMatch[1].toLowerCase() : 'replace';
      if (action !== 'replace' && action !== 'insert' && action !== 'patch') return null;
      var inner = raw.slice(head.index + head[0].length).replace(/<\/neowarp-edit>\s*$/i, '');
      if (action === 'patch') {
        var findMatch = /<neowarp-find>([\s\S]*?)<\/neowarp-find>/i.exec(inner);
        var withMatch = /<neowarp-with>([\s\S]*?)<\/neowarp-with>/i.exec(inner);
        if (!findMatch || !withMatch) return null;
        var find = stripCodeFence(findMatch[1]);
        if (!find) return null;
        return {action: action, find: find, with: stripCodeFence(withMatch[1])};
      }
      var fenced = /```[^\n]*\r?\n?([\s\S]*?)```/.exec(inner);
      var code = fenced ? fenced[1].replace(/\r?\n$/, '') : stripCodeFence(inner);
      if (!code) return null;
      return {action: action, code: code};
    }

    function parseEditBlocks (text) {
      var blocks = [];
      var regex = /<neowarp-edit\b[^>]*>[\s\S]*?<\/neowarp-edit>/gi;
      var match;
      while ((match = regex.exec(text || '')) !== null) {
        var block = parseEditBlock(match[0]);
        if (block) blocks.push(block);
      }
      return blocks;
    }

    function editStatusText (status) {
      if (status === 'applying') return strings.editApplying;
      if (status === 'applied') return strings.editApplied;
      if (status === 'failed') return strings.editFailed;
      if (status === 'disabled') return strings.editDisabled;
      return '';
    }

    function applyOneEdit (bubble, block, index) {
      var statuses = bubble._editStatuses || [];
      statuses[index] = 'applying';
      renderAssistantContent(bubble, bubble._fullText || '', null);

      var result;
      if (options.applyEdit) {
        result = options.applyEdit({
          action: block.action,
          code: block.code,
          find: block.find,
          with: block.with
        });
      } else if (block.action === 'replace' && options.replaceCode) {
        result = options.replaceCode(block.code);
      } else if (block.action === 'insert') {
        result = options.insertCode(block.code);
      } else {
        result = false;
      }

      return Promise.resolve(result).then(function (ok) {
        statuses[index] = ok === false ? 'failed' : 'applied';
      }, function () {
        statuses[index] = 'failed';
      }).then(function () {
        renderAssistantContent(bubble, bubble._fullText || '', null);
        notifyStateChanged();
        return statuses[index] === 'applied';
      });
    }

    function applyEditBlocks (bubble, blocks) {
      return blocks.reduce(function (chain, block, index) {
        return chain.then(function () {
          return applyOneEdit(bubble, block, index);
        });
      }, Promise.resolve(true));
    }

    /** 流式结束（含用户停止）：解析编辑块、渲染卡片并按需自动应用 */
    function finishAssistantText (bubble, text, reasoning) {
      var displayText = text || (reasoning ? strings.noAnswer : '');
      var blocks = parseEditBlocks(displayText);
      var enabled = autoApplyEnabled();
      bubble._editBlocks = blocks;
      bubble._editStatuses = blocks.map(function () { return enabled ? 'applying' : 'disabled'; });
      if (text || reasoning) {
        chatHistory.push({
          role: 'assistant',
          content: text,
          reasoning: reasoning || undefined,
          edits: bubble._editStatuses
        });
      }
      renderAssistantContent(bubble, displayText, null);
      scrollMessagesToBottom();
      return blocks.length && enabled ? applyEditBlocks(bubble, blocks) : Promise.resolve(false);
    }

    function runStream (target, apiMessages) {
      var bubble = addAssistantBubble('');
      // 首个 token 到达前显示「思考中」指示点
      bubble.classList.add('thinking');
      bubble.innerHTML = '<span class="ai-thinking"><i></i><i></i><i></i></span>';
      scrollMessagesToBottom(true);

      streaming = true;
      updateSendButton();
      abortController = new AbortController();

      var fullText = '';
      var fullReasoning = '';
      var cursor = null;
      var onFirstDelta = function () {
        bubble.classList.remove('thinking');
        cursor = document.createElement('span');
        cursor.className = 'ai-cursor';
      };
      var onReasoningDelta = function (delta) {
        if (!delta) return;
        fullReasoning += delta;
        bubble.classList.remove('thinking');
        clearThinkingDots(bubble);
        appendReasoningDelta(bubble, delta);
        scrollMessagesToBottom();
      };
      // 部分模型把 <think>…</think> 混在正文里，流式拆分后再分别渲染
      var inlineThink = createInlineThinkParser(function (delta) {
        fullText += delta;
        if (!cursor) onFirstDelta();
        renderAssistantContent(bubble, fullText, cursor);
        scrollMessagesToBottom();
      }, onReasoningDelta);
      aiFetch(target.endpoint, {
        method: 'POST',
        headers: buildAuthHeaders(target),
        body: JSON.stringify(buildRequestBody(target, apiMessages)),
        signal: abortController.signal
      }).then(function (response) {
        if (!response.ok) {
          return response.text().then(function (body) {
            throw new Error('HTTP ' + response.status + (body ? ' - ' + body.slice(0, 300) : ''));
          });
        }
        // 与 ai-assistant.html 同一套防护：个别网关用 HTTP 200 应答出错内容
        // （One API / New API 类中转对不带 /v1 的路径会回控制台 HTML），按流
        // 解析永远出不了对话分片，直接呈现原因而不是干等。
        var respCT = String((response.headers && response.headers.get('content-type')) || '');
        if (/text\/html/i.test(respCT)) {
          throw new Error(lang === 'zh'
            ? '端点返回了网页而非对话接口（HTTP 200 + text/html）。One API / New API 类中转的接口地址应带 /v1，例如 https://主机/v1/chat/completions'
            : 'Endpoint returned a webpage instead of a chat API (HTTP 200 + text/html). One API / New API relay endpoints need /v1, e.g. https://host/v1/chat/completions');
        }
        // Ollama 的流式响应是 application/x-ndjson，不能按 application/json 判错
        if (target.apiFormat !== 'ollama' && /^application\/json/i.test(respCT)) {
          return response.json().then(function (j) {
            var msg = (j && j.error && (j.error.message || j.error.type)) ||
              (lang === 'zh' ? '端点返回了 JSON 而非流式响应（HTTP 200），请核对接口地址与 API 格式' : 'Endpoint returned JSON instead of a stream (HTTP 200); check the endpoint and API format');
            throw new Error(msg);
          });
        }
        return readChatStream(response.body.getReader(), target.apiFormat, function (delta) {
          inlineThink.push(delta);
        }, onReasoningDelta).then(inlineThink.flush);
      }).then(function () {
        bubble.classList.remove('thinking');
        if (fullReasoning) finalizeReasoning(bubble);
        return finishAssistantText(bubble, fullText, fullReasoning);
      }).catch(function (error) {
        bubble.classList.remove('thinking');
        if (error && error.name === 'AbortError') {
          inlineThink.flush();
          if (fullReasoning) finalizeReasoning(bubble);
          return finishAssistantText(bubble, fullText, fullReasoning);
        }
        bubble.classList.add('error');
        if (fullReasoning) finalizeReasoning(bubble);
        // 保留已经收到的思考，方便看清失败发生在哪一步
        renderAssistantContent(bubble, strings.requestFailed + String((error && error.message) || error), null);
      }).then(function () {
        streaming = false;
        abortController = null;
        updateSendButton();
        scrollMessagesToBottom();
        notifyStateChanged();
      });
    }

    var OPEN_THINK_TAGS = ['<think>', '<thinking>'];
    var CLOSE_THINK_TAGS = ['</think>', '</thinking>'];

    function findTag (text, tags) {
      var lower = text.toLowerCase();
      var found = null;
      tags.forEach(function (tag) {
        var index = lower.indexOf(tag);
        if (index !== -1 && (!found || index < found.index)) found = {index: index, tag: tag};
      });
      return found;
    }

    function partialTagLength (text, tags) {
      var lower = text.toLowerCase();
      var longest = 0;
      tags.forEach(function (tag) {
        for (var n = Math.min(lower.length, tag.length - 1); n > longest; n--) {
          if (lower.slice(-n) === tag.slice(0, n)) longest = n;
        }
      });
      return longest;
    }

    /**
     * 把正文里混排的 <think>…</think> 拆成思考与回答两路增量。
     * 标签可能跨多个流分片，因此保留「可能是半个标签」的尾巴到下一次。
     */
    function createInlineThinkParser (onText, onReasoning) {
      var buffer = '';
      var inThink = false;
      return {
        push: function (delta) {
          if (!delta) return;
          buffer += delta;
          while (buffer) {
            if (!inThink) {
              var open = findTag(buffer, OPEN_THINK_TAGS);
              if (!open) {
                var keepOpen = partialTagLength(buffer, OPEN_THINK_TAGS);
                var textEnd = buffer.length - keepOpen;
                if (textEnd > 0) {
                  onText(buffer.slice(0, textEnd));
                  buffer = buffer.slice(textEnd);
                }
                break;
              }
              if (open.index > 0) {
                onText(buffer.slice(0, open.index));
                buffer = buffer.slice(open.index);
                continue;
              }
              inThink = true;
              buffer = buffer.slice(open.tag.length);
            } else {
              var close = findTag(buffer, CLOSE_THINK_TAGS);
              if (!close) {
                var keepClose = partialTagLength(buffer, CLOSE_THINK_TAGS);
                var thinkEnd = buffer.length - keepClose;
                if (thinkEnd > 0) {
                  onReasoning(buffer.slice(0, thinkEnd));
                  buffer = buffer.slice(thinkEnd);
                }
                break;
              }
              if (close.index > 0) onReasoning(buffer.slice(0, close.index));
              buffer = buffer.slice(close.index + close.tag.length);
              inThink = false;
            }
          }
        },
        flush: function () {
          if (!buffer) return;
          if (inThink) onReasoning(buffer);
          else onText(buffer);
          buffer = '';
          inThink = false;
        }
      };
    }

    /**
     * 读取流式响应，按格式取出正文与思考增量。
     * - OpenAI 兼容：SSE，choices[0].delta.content / reasoning_content
     * - Anthropic：SSE，content_block_delta 的 text_delta / thinking_delta
     * - Ollama：NDJSON，message.content / message.thinking
     * @param {ReadableStreamDefaultReader} reader
     * @param {'openai'|'anthropic'|'ollama'} apiFormat
     * @param {(delta: string) => void} onDelta
     * @param {(delta: string) => void} onReasoning
     */
    function readChatStream (reader, apiFormat, onDelta, onReasoning) {
      var decoder = new TextDecoder();
      var buffer = '';

      function pump () {
        return reader.read().then(function (result) {
          if (result.done) return;
          buffer += decoder.decode(result.value, {stream: true});
          var lines = buffer.split('\n');
          buffer = lines.pop();
          for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line) continue;
            if (apiFormat === 'ollama') {
              var chunk;
              try {
                chunk = JSON.parse(line);
              } catch (e) {
                continue;
              }
              if (chunk.error) throw new Error(String(chunk.error));
              if (chunk.message) {
                if (chunk.message.thinking) onReasoning(chunk.message.thinking);
                if (chunk.message.reasoning) onReasoning(chunk.message.reasoning);
                if (chunk.message.content) onDelta(chunk.message.content);
              }
              if (chunk.done) return;
              continue;
            }
            if (line.indexOf('data:') !== 0) continue;
            var data = line.slice(5).trim();
            if (!data) continue;
            if (data === '[DONE]') return;
            var json;
            try {
              json = JSON.parse(data);
            } catch (e) {
              // 半截 JSON 等下一批拼上再说（SSE 按行分割，容错跳过即可）
              continue;
            }
            if (apiFormat === 'anthropic') {
              if (json.type === 'error') {
                throw new Error((json.error && (json.error.message || json.error.type)) || 'Anthropic API error');
              }
              if (json.type === 'content_block_start' && json.content_block) {
                if (json.content_block.type === 'text' && json.content_block.text) onDelta(json.content_block.text);
                if (json.content_block.type === 'thinking' && json.content_block.thinking) onReasoning(json.content_block.thinking);
              } else if (json.type === 'content_block_delta' && json.delta) {
                if (json.delta.type === 'text_delta' && json.delta.text) onDelta(json.delta.text);
                else if (json.delta.type === 'thinking_delta' && json.delta.thinking) onReasoning(json.delta.thinking);
              } else if (json.type === 'message_stop') {
                return;
              }
              continue;
            }
            var delta = json.choices && json.choices[0] && json.choices[0].delta;
            if (delta) {
              // DeepSeek 等兼容渠道把推理放在 reasoning_content / reasoning 中
              var reasoning = delta.reasoning_content || delta.reasoning || delta.reasoning_text;
              if (reasoning) onReasoning(reasoning);
              if (delta.content) onDelta(delta.content);
            }
          }
          return pump();
        });
      }

      return pump();
    }

    function updateSendButton () {
      var button = $('ai-send');
      button.title = streaming ? strings.stop : strings.send;
      button.classList.toggle('streaming', streaming);
      $('ai-send-icon').classList.toggle('hidden', streaming);
      $('ai-stop-icon').classList.toggle('hidden', !streaming);
    }

    // ── 消息渲染 ──────────────────────────────────────────────
    var QUICK_ACTIONS = [
      {key: 'explain', icon: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z'},
      {key: 'optimize', icon: 'M7 2v11h3v9l7-12h-4l4-8H7z'},
      {key: 'addBlock', icon: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 11h4v-2h-4V7h-2v4H7v2h4v4h2v-4z'},
      {key: 'fix', icon: 'M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z'},
      {key: 'edit', icon: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 0 0 0-1.41l-2.34-2.34a.996.996 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z'}
    ];

    function showWelcome () {
      var wrap = document.createElement('div');
      wrap.className = 'ai-welcome';

      var avatar = document.createElement('div');
      avatar.className = 'ai-welcome-avatar';
      avatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2a1 1 0 0 1 .95.68l1.7 4.67 4.67 1.7a1 1 0 0 1 0 1.9l-4.67 1.7-1.7 4.67a1 1 0 0 1-1.9 0l-1.7-4.67-4.67-1.7a1 1 0 0 1 0-1.9l4.67-1.7 1.7-4.67A1 1 0 0 1 12 2zm7 12a.9.9 0 0 1 .86.61l.85 2.34 2.34.85a.9.9 0 0 1 0 1.71l-2.34.85-.85 2.34a.9.9 0 0 1-1.71 0l-.85-2.34-2.34-.85a.9.9 0 0 1 0-1.71l2.34-.85.85-2.34A.9.9 0 0 1 19 14z"/></svg>';
      wrap.appendChild(avatar);

      var title = document.createElement('div');
      title.className = 'ai-welcome-title';
      title.textContent = strings.welcomeTitle;
      wrap.appendChild(title);

      var desc = document.createElement('div');
      desc.className = 'ai-welcome-desc';
      desc.textContent = strings.welcome;
      wrap.appendChild(desc);

      var actions = document.createElement('div');
      actions.className = 'ai-welcome-actions';
      var prompts = {
        explain: strings.promptExplain,
        optimize: strings.promptOptimize,
        addBlock: strings.promptAddBlock,
        fix: strings.promptFix,
        edit: strings.promptEdit
      };
      var labels = {
        explain: strings.quickExplain,
        optimize: strings.quickOptimize,
        addBlock: strings.quickAddBlock,
        fix: strings.quickFix,
        edit: strings.quickEdit
      };
      QUICK_ACTIONS.forEach(function (action) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'ai-quick-btn' + (action.key === 'edit' ? ' wide' : '');
        button.innerHTML = '<svg viewBox="0 0 24 24"><path d="' + action.icon + '"/></svg>';
        var label = document.createElement('span');
        label.textContent = labels[action.key];
        button.appendChild(label);
        button.addEventListener('click', function () {
          if (streaming) return;
          sendChat(prompts[action.key]);
        });
        actions.appendChild(button);
      });
      wrap.appendChild(actions);
      $('ai-messages').appendChild(wrap);
      scrollMessagesToBottom(true);
    }

    function addUserBubble (text) {
      var bubble = document.createElement('div');
      bubble.className = 'ai-msg user';
      bubble.textContent = text;
      $('ai-messages').appendChild(bubble);
      scrollMessagesToBottom(true);
    }

    // 首个思考/正文增量到来前，气泡里只有「思考中」动画点
    function clearThinkingDots (bubble) {
      if (bubble.querySelector('.ai-reasoning')) return;
      var body = bubble.querySelector('.ai-msg-body');
      if (!body || !body.childNodes.length) bubble.innerHTML = '';
    }

    function ensureAssistantBody (bubble) {
      var body = bubble.querySelector('.ai-msg-body');
      if (!body) {
        body = document.createElement('div');
        body.className = 'ai-msg-body';
        bubble.appendChild(body);
      }
      return body;
    }

    function ensureReasoningBox (bubble) {
      var box = bubble.querySelector('.ai-reasoning');
      if (!box) {
        box = document.createElement('details');
        box.className = 'ai-reasoning';
        box.open = true;
        var summary = document.createElement('summary');
        summary.textContent = strings.reasoningTitle;
        var content = document.createElement('div');
        content.className = 'ai-reasoning-text';
        box.appendChild(summary);
        box.appendChild(content);
        var body = bubble.querySelector('.ai-msg-body');
        if (body) bubble.insertBefore(box, body);
        else bubble.appendChild(box);
      }
      return box;
    }

    function appendReasoningDelta (bubble, delta) {
      var content = ensureReasoningBox(bubble).querySelector('.ai-reasoning-text');
      content.textContent += delta;
    }

    function finalizeReasoning (bubble) {
      var box = bubble.querySelector('.ai-reasoning');
      if (box) box.open = false;
    }

    function addAssistantBubble (text, reasoning, edits) {
      var bubble = document.createElement('div');
      bubble.className = 'ai-msg assistant';
      // 恢复聊天记录时按存档里的状态显示编辑卡片；旧记录默认视为已应用
      bubble._editBlocks = text ? parseEditBlocks(text) : [];
      bubble._editStatuses = (edits && Array.isArray(edits))
        ? edits.slice()
        : bubble._editBlocks.map(function () { return 'applied'; });
      $('ai-messages').appendChild(bubble);
      if (reasoning) {
        appendReasoningDelta(bubble, reasoning);
        finalizeReasoning(bubble);
      }
      if (text) renderAssistantContent(bubble, text, null);
      else if (reasoning) renderAssistantContent(bubble, strings.noAnswer, null);
      scrollMessagesToBottom(true);
      return bubble;
    }

    function scrollMessagesToBottom (smooth) {
      var box = $('ai-messages');
      // 流式输出期间用即时滚动避免抖动；新消息用平滑滚动
      if (smooth) {
        box.scrollTo({top: box.scrollHeight, behavior: 'smooth'});
      } else {
        box.scrollTop = box.scrollHeight;
      }
    }

    function escapeHtml (text) {
      return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function renderAssistantContent (bubble, text, cursor) {
      // 只重绘正文区域，保留旁边的思考折叠框
      var body = ensureAssistantBody(bubble);
      body.innerHTML = '';
      bubble._fullText = text;

      // 编辑块不按普通 Markdown 代码块渲染，而是显示成可追踪状态的卡片
      var editRegex = /<neowarp-edit\b[^>]*>[\s\S]*?<\/neowarp-edit>/gi;
      var lastIndex = 0;
      var editIndex = 0;
      var match;
      while ((match = editRegex.exec(text)) !== null) {
        appendRichText(body, text.slice(lastIndex, match.index));
        var block = parseEditBlock(match[0]);
        if (block) {
          appendEditCard(body, bubble, block, editIndex);
          // 索引需与 parseEditBlocks / 应用状态数组保持一致，跳过无效块
          editIndex++;
        }
        lastIndex = editRegex.lastIndex;
      }
      var tail = text.slice(lastIndex);
      // 流式输出中尚未闭合的编辑块先隐藏，避免把半截代码刷到界面上
      var openIndex = tail.lastIndexOf('<neowarp-edit');
      if (openIndex !== -1 && tail.indexOf('</neowarp-edit>', openIndex) === -1) {
        tail = tail.slice(0, openIndex);
      }
      appendRichText(body, tail);
      if (cursor) body.appendChild(cursor);
    }

    function appendRichText (body, text) {
      var blockRegex = /```(\w*)\n?([\s\S]*?)(?:```|$)/g;
      var lastIndex = 0;
      var match;
      while ((match = blockRegex.exec(text)) !== null) {
        appendTextSegment(body, text.slice(lastIndex, match.index));
        appendCodeBlock(body, match[1], match[2]);
        lastIndex = blockRegex.lastIndex;
      }
      appendTextSegment(body, text.slice(lastIndex));
    }

    function editActionLabel (action) {
      if (action === 'insert') return strings.editInsert;
      if (action === 'patch') return strings.editPatch;
      return strings.editReplace;
    }

    function appendEditCard (body, bubble, block, index) {
      var statuses = bubble._editStatuses || [];
      // 流式中编辑块已完整但尚未到应用阶段；恢复的历史记录默认视为已应用
      var status = statuses[index] || (streaming
        ? (autoApplyEnabled() ? 'applying' : 'disabled')
        : 'applied');

      var card = document.createElement('div');
      card.className = 'ai-edit-card status-' + status;

      var head = document.createElement('div');
      head.className = 'ai-edit-head';
      head.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 0 0 0-1.41l-2.34-2.34a.996.996 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
      var label = document.createElement('span');
      label.className = 'ai-edit-label';
      label.textContent = strings.editCard + ' · ' + editActionLabel(block.action);
      var statusEl = document.createElement('span');
      statusEl.className = 'ai-edit-status';
      statusEl.textContent = editStatusText(status);
      head.appendChild(label);
      head.appendChild(statusEl);
      card.appendChild(head);

      if (status !== 'applied' && status !== 'applying') {
        var applyButton = document.createElement('button');
        applyButton.type = 'button';
        applyButton.className = 'ai-edit-apply';
        applyButton.textContent = strings.editApply;
        applyButton.addEventListener('click', function () {
          if (streaming) return;
          applyOneEdit(bubble, block, index);
        });
        card.appendChild(applyButton);
      }
      body.appendChild(card);
    }

    function renderInlineMarkdown (text) {
      var html = escapeHtml(text);
      html = html.replace(/`([^`\n]+)`/g, '<code class="md-inline">$1</code>');
      html = html.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
      return html;
    }

    // ── Markdown 表格 ─────────────────────────────────────────
    // 分隔行：| --- | :---: | ---: | 这类
    function isTableSeparatorLine (line) {
      var t = line.trim();
      if (t.indexOf('|') === -1) return false;
      var parts = t.replace(/^\|/, '').replace(/\|$/, '').split('|');
      return parts.length > 0 && parts.every(function (part) {
        return /^\s*:?-+:?\s*$/.test(part);
      });
    }

    // 数据行/表头行：非空、含 '|'、且不是分隔行
    function isTableRowLine (line) {
      var t = line.trim();
      return t.length > 0 && t.indexOf('|') !== -1 && !isTableSeparatorLine(t);
    }

    function parseTableRowCells (line) {
      var t = line.trim();
      if (t.charAt(0) === '|') t = t.slice(1);
      if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
      return t.split(/(?<!\\)\|/).map(function (cell) {
        return cell.trim().replace(/\\\|/g, '|');
      });
    }

    function appendTableNode (container, tableLines) {
      var wrapper = document.createElement('div');
      wrapper.className = 'md-table-wrap';
      var table = document.createElement('table');
      table.className = 'md-table';

      var aligns = parseTableRowCells(tableLines[1]).map(function (cell) {
        if (/^:-+:$/.test(cell)) return 'center';
        if (/^-+:$/.test(cell)) return 'right';
        return 'left';
      });

      var thead = document.createElement('thead');
      var headRow = document.createElement('tr');
      parseTableRowCells(tableLines[0]).forEach(function (cell, index) {
        var th = document.createElement('th');
        th.innerHTML = renderInlineMarkdown(cell);
        th.style.textAlign = aligns[index] || 'left';
        headRow.appendChild(th);
      });
      thead.appendChild(headRow);
      table.appendChild(thead);

      var tbody = document.createElement('tbody');
      tableLines.slice(2).forEach(function (line) {
        if (!line.trim()) return;
        var tr = document.createElement('tr');
        parseTableRowCells(line).forEach(function (cell, index) {
          var td = document.createElement('td');
          td.innerHTML = renderInlineMarkdown(cell);
          td.style.textAlign = aligns[index] || 'left';
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);

      wrapper.appendChild(table);
      container.appendChild(wrapper);
    }

    function appendTextSegment (bubble, segment) {
      if (!segment) return;
      var lines = segment.split('\n');
      var container = document.createElement('span');
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        // 表格块：表头行 + 分隔行 + 连续的数据行，整体渲染为 <table>
        if (i + 1 < lines.length &&
            isTableRowLine(line) &&
            isTableSeparatorLine(lines[i + 1])) {
          var tableLines = [line, lines[i + 1]];
          var j = i + 2;
          while (j < lines.length &&
              lines[j].trim() !== '' &&
              isTableRowLine(lines[j])) {
            tableLines.push(lines[j]);
            j++;
          }
          if (container.childNodes.length) {
            container.appendChild(document.createElement('br'));
          }
          appendTableNode(container, tableLines);
          i = j - 1;
          continue;
        }
        if (container.childNodes.length) {
          container.appendChild(document.createElement('br'));
        }
        var trimmed = line.trim();
        var node;
        var headingMatch = /^(#{1,3})\s+(.*)$/.exec(trimmed);
        var ulMatch = /^[-*]\s+(.*)$/.exec(trimmed);
        var olMatch = /^(\d+)[.)]\s+(.*)$/.exec(trimmed);
        if (headingMatch) {
          node = document.createElement('div');
          node.className = 'md-h md-h' + headingMatch[1].length;
          node.innerHTML = renderInlineMarkdown(headingMatch[2]);
        } else if (ulMatch) {
          node = document.createElement('span');
          node.className = 'md-li';
          node.innerHTML = renderInlineMarkdown(ulMatch[1]);
        } else if (olMatch) {
          node = document.createElement('span');
          node.className = 'md-li md-ol';
          node.setAttribute('data-index', olMatch[1]);
          node.innerHTML = renderInlineMarkdown(olMatch[2]);
        } else {
          node = document.createElement('span');
          node.innerHTML = renderInlineMarkdown(line);
        }
        container.appendChild(node);
      }
      bubble.appendChild(container);
    }

    function appendCodeBlock (bubble, language, code) {
      var wrapper = document.createElement('div');
      wrapper.className = 'code-block';

      var header = document.createElement('div');
      header.className = 'code-block-header';
      var langLabel = document.createElement('span');
      langLabel.className = 'lang-label';
      langLabel.textContent = language || 'code';
      var spacer = document.createElement('span');
      spacer.className = 'spacer';

      var codeText = code.replace(/\n$/, '');

      var copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'code-action-btn';
      copyButton.innerHTML = '<svg viewBox="0 0 24 24"><path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z"/></svg>' + strings.copyCode;
      copyButton.addEventListener('click', function () {
        copyToClipboard(codeText);
        // 按钮短暂变为「已复制」反馈
        copyButton.classList.add('success');
        copyButton.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>' + strings.copiedShort;
        setTimeout(function () {
          copyButton.classList.remove('success');
          copyButton.innerHTML = '<svg viewBox="0 0 24 24"><path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z"/></svg>' + strings.copyCode;
        }, 1500);
      });

      var insertButton = document.createElement('button');
      insertButton.type = 'button';
      insertButton.className = 'code-action-btn';
      insertButton.innerHTML = '<svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>' + strings.insertCode;
      insertButton.addEventListener('click', function () {
        options.insertCode(codeText);
      });

      header.appendChild(langLabel);
      header.appendChild(spacer);
      header.appendChild(copyButton);
      header.appendChild(insertButton);

      // 一键替换整个编辑器文件（二次确认，防止误点覆盖）
      if (options.replaceCode) {
        var replaceButton = document.createElement('button');
        replaceButton.type = 'button';
        replaceButton.className = 'code-action-btn replace';
        var replaceIcon = '<svg viewBox="0 0 24 24"><path d="M17 1h6v6h-2V4.4L14.4 11 13 9.6 19.6 3H17V1zM7 23H1v-6h2v2.6L9.6 13 11 14.4 4.4 21H7v2z"/></svg>';
        var replaceHtml = replaceIcon + strings.replaceCode;
        replaceButton.innerHTML = replaceHtml;
        var confirmTimer = null;
        var resetReplaceButton = function () {
          clearTimeout(confirmTimer);
          replaceButton.classList.remove('confirming');
          replaceButton.innerHTML = replaceHtml;
        };
        replaceButton.addEventListener('click', function () {
          if (replaceButton.classList.contains('confirming')) {
            resetReplaceButton();
            options.replaceCode(codeText);
          } else {
            replaceButton.classList.add('confirming');
            replaceButton.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2 1 21h22L12 2zm1 14h-2v2h2v-2zm0-6h-2v4h2v-4z"/></svg>' + strings.confirmReplace;
            confirmTimer = setTimeout(resetReplaceButton, 3000);
          }
        });
        header.appendChild(replaceButton);
      }

      var pre = document.createElement('pre');
      var codeEl = document.createElement('code');
      codeEl.textContent = codeText;
      pre.appendChild(codeEl);

      wrapper.appendChild(header);
      wrapper.appendChild(pre);
      bubble.appendChild(wrapper);
    }

    function copyToClipboard (text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          showToast(strings.copied);
        }, function () {
          fallbackCopy(text);
        });
      } else {
        fallbackCopy(text);
      }
    }

    function fallbackCopy (text) {
      var textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(textarea);
      showToast(strings.copied);
    }

    // ── 状态交接（弹出 / 恢复时搬运聊天记录） ─────────────────
    function getState () {
      return {
        chatHistory: chatHistory
      };
    }

    function setState (state) {
      chatHistory = (state && Array.isArray(state.chatHistory)) ? state.chatHistory : [];
      $('ai-messages').innerHTML = '';
      if (!chatHistory.length) {
        showWelcome();
        return;
      }
      chatHistory.forEach(function (message) {
        if (message.role === 'user') {
          addUserBubble(message.content);
        } else {
          addAssistantBubble(message.content, message.reasoning, message.edits);
        }
      });
    }

    init();

    return {
      getState: getState,
      setState: setState,
      isStreaming: function () { return streaming; }
    };
  }

  window.createNeoWarpAiPanel = createNeoWarpAiPanel;
  window.NEO_WARP_AI_PROVIDERS = PROVIDERS;
})();
