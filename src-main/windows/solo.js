const path = require('path');
const fsPromises = require('fs/promises');
const {app, dialog, ipcMain} = require('electron');
const AbstractWindow = require('./abstract');
const AIAssistantWindow = require('./ai-assistant');
const SoloStageWindow = require('./solo-stage');
const settings = require('../settings');
const {hasViewSb3Magic} = require('../viewsb3-format');
const {createAtomicWriteStream, writeFileAtomic} = require('../atomic-write-stream');
const editorWindowEvents = require('../editor-window-events');
const {translate} = require('../l10n');
const {applyTextEdit, checkJsSyntax, sliceLines} = require('../neowarp-js-edit');
const {loadExtensionNotes} = require('../neowarp-extension-notes');

/**
 * SOLO 里 AI 自主新建 sb3 工程时用：scratch-gui 的默认素材（白背景 + 默认小猫），
 * 组装出一个与编辑器"新建工程"等效的空白 sb3，VM/积木工具都能直接用。
 */
const DEFAULT_BACKDROP_SVG = path.resolve(__dirname, '../../node_modules/scratch-gui/src/lib/default-project/cd21514d0531fdffb22204e0ec5ed84a.svg');
const DEFAULT_COSTUME_SVG = path.resolve(__dirname, '../../node_modules/scratch-gui/src/lib/default-project/dango-cat.svg');

const buildBlankSb3 = () => {
  // 打包后 node_modules 在 asar 里，fs 能照常读；读不到就退回纯 JSON 工程
  //（VM 会以空背景呈现，但工程结构完整，积木工具照常工作）
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  const projectJSON = {
    targets: [
      {
        isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {},
        blocks: {}, comments: {}, currentCostume: 0,
        costumes: [{
          name: 'backdrop1',
          assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
          md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
          dataFormat: 'svg',
          rotationCenterX: 240,
          rotationCenterY: 180
        }],
        sounds: [], volume: 100, layerOrder: 0, tempo: 60,
        videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null
      },
      {
        isStage: false, name: 'Sprite1', variables: {}, lists: {}, broadcasts: {},
        blocks: {}, comments: {}, currentCostume: 0,
        costumes: [{
          name: 'costume1',
          assetId: '927d672925e7b99f7813735c484c6922',
          md5ext: '927d672925e7b99f7813735c484c6922.svg',
          dataFormat: 'svg',
          bitmapResolution: 1,
          rotationCenterX: 30.74937882782359,
          rotationCenterY: 45.23841652903746
        }],
        sounds: [], volume: 100, layerOrder: 1, visible: true,
        x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'
      }
    ],
    monitors: [], extensions: [],
    meta: {semver: '3.0.0', vm: '2.3.0', agent: 'NeoWarp'}
  };
  zip.addFile('project.json', Buffer.from(JSON.stringify(projectJSON)));
  try {
    zip.addFile('cd21514d0531fdffb22204e0ec5ed84a.svg', require('fs').readFileSync(DEFAULT_BACKDROP_SVG));
    zip.addFile('927d672925e7b99f7813735c484c6922.svg', require('fs').readFileSync(DEFAULT_COSTUME_SVG));
  } catch (e) {
    // 素材缺失时只写 project.json，costume 加载失败由 Scratch 显示为空白，不阻塞流程
  }
  return zip.toBuffer();
};

/**
 * Windows 下阻止把文件写进应用安装目录 / userData（覆盖程序自身的风险），
 * 与 extension-editor.js 的防护逻辑一致。
 */
const getUnsafePaths = () => {
  if (process.platform !== 'win32') {
    return [];
  }
  return [
    path.dirname(app.getPath('exe')),
    app.getPath('userData')
  ];
};

const isChildPath = (parent, child) => {
  const relative = path.relative(parent, child);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/**
 * AI 给的工程名转成安全文件名：去掉各平台非法字符与首尾空白，限制长度。
 */
const sanitizeFileName = (name, fallback) => {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
};

const assertSafeWritePath = (filePath) => {
  const target = path.resolve(filePath);
  for (const unsafe of getUnsafePaths()) {
    if (target === unsafe || isChildPath(unsafe, target)) {
      throw new Error('Refusing to write inside the application directory');
    }
  }
  return target;
};

/**
 * .viewsb3 是只读分享格式，SOLO 的 AI 会直接改工程，不允许挂载为可编辑工程。
 */
const VIEW_SB3_NOT_EDITABLE = '.viewsb3 是只读分享格式，SOLO 不支持编辑，请选择 .sb3 / .np1 工程。';

const isViewSb3File = async (filePath) => {
  if (path.extname(filePath).toLowerCase() === '.viewsb3') {
    return true;
  }
  // 改名成 .sb3 的只读文件也要拦下：编辑器按文件头识别，只读工程不该进 SOLO
  const handle = await fsPromises.open(filePath, 'r');
  try {
    const head = Buffer.alloc(5);
    const {bytesRead} = await handle.read(head, 0, head.length, 0);
    return bytesRead === head.length && hasViewSb3Magic(head);
  } finally {
    await handle.close();
  }
};

/**
 * 读 js 工程时单次返回给模型的上限，避免几十 MB 文本把上下文撑爆
 */
const JS_READ_LIMIT = 200 * 1024;

/**
 * 从舞台帧 dataURL 的 PNG 头部解析像素尺寸。
 * scratch-render 的 requestSnapshot 输出的是舞台画布原尺寸的 PNG；
 * 只用它的宽高比（决定舞台窗口的形状），即便带 DPI 缩放也不影响结果。
 * @param {string} dataURL
 * @returns {{width: number, height: number}|null}
 */
const parseFrameSize = (dataURL) => {
  if (typeof dataURL !== 'string' || !dataURL.startsWith('data:image/png;base64,')) {
    return null;
  }
  // 只解码头部 64 个 base64 字符（= 48 字节），足够覆盖 PNG 签名 + IHDR
  const head = Buffer.from(dataURL.slice(22, 22 + 64), 'base64');
  if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47) return null;
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  return width > 0 && height > 0 ? {width, height} : null;
};

/**
 * NeoWarp SOLO：纯 AI 界面的编程工作区，不显示 Scratch 编辑器。
 * 复用 AI 助手的全部 IPC（继承），并额外提供：
 *  - 选择 .sb3 工程：挂一个隐藏的 EditorWindow 作为 VM/工具宿主，AI 照常改工程
 *  - 选择 .js 工程：主进程直接提供文件读写工具，AI 直接改源码
 *  - 保存：把后台工程打包成 sb3 写回源文件（js 则是写工具即存即改）
 */
class SoloWindow extends AIAssistantWindow {
  constructor () {
    // 初始不带编辑器；用户选择 sb3 后才挂隐藏编辑器
    super(null);
    // NeoWarp AI 的按工程分项目聊天记录功能不作用于 SOLO
    this.isSoloWindow = true;

    /**
     * 当前选中的工程
     * @type {{type: 'sb3'|'js', name: string, path: string}|null}
     */
    this.soloProject = null;

    /**
     * SOLO 舞台窗口（由侧边栏预览点击弹出）；null 表示没开
     * @type {SoloStageWindow|null}
     */
    this.stageWindow = null;
    /** 舞台窗口显示区（画面部分）的设备像素尺寸，由舞台页面上报 */
    this.stageAreaSize = null;
    /** 舞台窗口当前是否可见（未被最小化/隐藏） */
    this.stageWindowVisible = false;
    /** 舞台画面流是否已开启（出图档位更新的前提） */
    this.stageStreamActive = false;
    // 用户手动暂停状态（与 VM 帧循环是否在跑区分开：stopAll 后帧循环还转着，
    // 但工程不再运行；这里只记录"暂停按钮按下过"）
    this.stagePaused = false;
    // 后台 VM 是否在运行（绿旗按下过且没被停止/暂停）
    this.stageRunning = false;
    // 最近一帧舞台画面的像素尺寸（来自帧 PNG 头），决定弹出的舞台窗口比例
    this.stageFrameSize = null;

    /**
     * js 工程的 AI 写盘日志，用于「仅撤销 AI 的修改」：
     * 每次写文件记下改动前后的完整内容；撤销时只回退「当前内容仍等于 AI 写完的版本」
     * 的那些步骤，用户自己后来改过的内容原样保留。
     * @type {Array<{sessionId: string, at: number, before: ?string, after: string}>}
     */
    this.jsWriteLog = [];

    /**
     * 当前 sb3 工程在隐藏编辑器里是否加载失败（失败原因；null 表示没有失败）。
     * 失败后 VM 里是默认/空工程，保存会把默认工程写回用户的源文件，
     * 所以此时拒绝保存。编辑器窗口是隐藏的，报错弹窗没人看得到，这个状态要由这里
     * 告诉 SOLO 页面显示出来。
     * @type {?string}
     */
    this.loadError = null;
    // 当前工程有没有未保存的修改：页面在 AI 改动工程后、以及保存后通过 IPC 同步过来，
    // 关闭窗口时主进程据此弹出"修改将丢失"的确认
    this.unsavedChanges = false;
    // 本次打开期间为源文件留的备份路径；null 表示还没留过
    this.backupPath = null;

    this.window.setTitle('NeoWarp SOLO');

    this.ipc.handle('solo-get-state', () => ({
      project: this.soloProject,
      loadError: this.loadError,
      unsaved: this.unsavedChanges
    }));

    // 页面同步"有没有未保存的修改"
    this.ipc.handle('solo-set-unsaved', (event, unsaved) => {
      this.unsavedChanges = unsaved === true;
      return {success: true};
    });

    this.ipc.handle('solo-pick-project', (event, type) => this.pickProject(type));

    // 会话切换：渲染层按对话记录的工程路径恢复 / 清空工作区
    this.ipc.handle('solo-adopt-project', (event, payload) => this.adoptProjectByPath(payload));
    this.ipc.handle('solo-clear-project', () => this.clearProject());

    this.ipc.handle('solo-save-project', () => this.saveSb3Project());

    // JS 模式的提示词要附上"扩展怎么写"的说明：与扩展编辑器共用同一份内容
    this.ipc.handle('solo-get-extension-api-notes', () => loadExtensionNotes());

    // 侧边栏预览区域点击 → 弹出舞台窗口
    this.ipc.handle('solo-open-stage-window', () => this.openStageWindow());

    // 后台编辑器推来的舞台帧 → 广播给 SOLO 页面（预览）和舞台窗口（大画面）
    this.onSoloStageFrame = (event, dataURL) => {
      // 发送方必须是当前隐藏编辑器（别的窗口不该有 solo-stage-frame，防御一下）
      if (!this.editorWindow || this.editorWindow.window.isDestroyed() ||
          event.sender !== this.editorWindow.window.webContents) {
        return;
      }
      // 帧尺寸即舞台画布尺寸：记下来给舞台窗口算比例，比例变了就地调整窗口
      const frameSize = parseFrameSize(dataURL);
      if (frameSize) {
        this.stageFrameSize = frameSize;
        if (this.stageWindow) {
          this.stageWindow.fitToStage(frameSize);
        }
      }
      try {
        this.window.webContents.send('solo-stage-frame', dataURL);
      } catch (e) {
        // Window might be closing
      }
      if (this.stageWindow) {
        this.stageWindow.sendFrame(dataURL);
      }
    };
    ipcMain.on('solo-stage-frame', this.onSoloStageFrame);

    // 后台编辑器上报的运行状态（RUNTIME_STARTED/STOPPED）→ 舞台窗口按钮亮灭
    this.onSoloStageRunStatus = (event, status) => {
      if (!this.editorWindow || this.editorWindow.window.isDestroyed() ||
          event.sender !== this.editorWindow.window.webContents) {
        return;
      }
      if (status && status.running) {
        // 绿旗起跑：之前若是手动暂停挡着，现在解除
        this.stagePaused = false;
        this.stageRunning = true;
      }
      if (this.stageWindow) {
        this.stageWindow.sendRunStatus({
          running: this.stageRunning,
          paused: this.stagePaused
        });
      }
    };
    ipcMain.on('solo-stage-run-status', this.onSoloStageRunStatus);

    // 后台编辑器推来的舞台 DOM 覆盖层（变量监视器 + 提问框）→ 舞台窗口渲染。
    // 这些元素在 scratch-gui 里是 DOM，canvas 快照拍不到，需要单独转发
    this.onSoloStageOverlays = (event, data) => {
      if (!this.editorWindow || this.editorWindow.window.isDestroyed() ||
          event.sender !== this.editorWindow.window.webContents) {
        return;
      }
      if (this.stageWindow) {
        this.stageWindow.sendOverlays(data);
      }
    };
    ipcMain.on('solo-stage-overlays', this.onSoloStageOverlays);

    // 舞台窗口提问框提交的"回答" → 转发给后台编辑器交给 VM
    this.onSoloStageWindowAnswer = (event, data) => {
      if (!this.stageWindow || this.stageWindow.window.isDestroyed() ||
          event.sender !== this.stageWindow.window.webContents) {
        return;
      }
      if (!this.editorWindow || this.editorWindow.window.isDestroyed()) {
        return;
      }
      try {
        this.editorWindow.window.webContents.send('solo-stage-answer', {
          text: String((data && data.text) ?? '')
        });
      } catch (e) {
        // Window might be closing
      }
    };
    ipcMain.on('solo-stage-window-answer', this.onSoloStageWindowAnswer);

    // 舞台窗口按钮（绿旗/暂停/继续/停止）→ 后台编辑器
    this.onSoloStageControl = (event, action) => {
      // 只接受自己舞台窗口发来的指令
      if (!this.stageWindow || this.stageWindow.window.isDestroyed() ||
          event.sender !== this.stageWindow.window.webContents) {
        return;
      }
      this.controlStage(action);
    };
    ipcMain.on('solo-stage-window-control', this.onSoloStageControl);

    this.window.on('closed', () => {
      editorWindowEvents.removeListener('load-failed', this.onEditorLoadFailed);
      this.disposeEditor();
      this.removeStageIPC();
    });

    // 隐藏编辑器加载工程失败：记下原因，并通知 SOLO 页面显示出来。
    // 以前这种情况下页面毫无提示，之后的保存会把默认工程写回用户的源文件。
    this.onEditorLoadFailed = (editor) => {
      if (editor !== this.editorWindow) return;
      this.loadError = editor.projectLoadError || 'Unknown error';
      this.notifyProjectState();
    };
    editorWindowEvents.on('load-failed', this.onEditorLoadFailed);
  }

  /**
   * 把当前的工程状态（选中的工程、加载是否失败、是否有未保存的修改）推送给 SOLO 页面。
   */
  notifyProjectState () {
    try {
      this.window.webContents.send('solo-project-changed', {
        project: this.soloProject ? {...this.soloProject} : null,
        loadError: this.loadError,
        unsaved: this.unsavedChanges
      });
    } catch (e) {
      // Window might be closing
    }
  }

  /**
   * 关闭窗口时拦截卸载的提示文字：有未保存的修改时提示修改会丢失
   * （AI 还在生成时由父类给出"AI 仍在生成"的提示）。
   */
  getUnloadWarning () {
    if (!this.unsavedChanges) return null;
    return {
      stay: translate('unload.stay'),
      leave: translate('unload.leave'),
      message: translate('unload.message'),
      detail: translate('unload.detail')
    };
  }

  /**
   * 弹出文件选择框并装载工程。
   * @param {'sb3'|'js'} type
   * @returns {Promise<object|null>} 选中的工程信息；取消返回 null
   */
  async pickProject (type) {
    const isJs = type === 'js';
    const result = await dialog.showOpenDialog(this.window, {
      properties: ['openFile'],
      defaultPath: settings.lastDirectory,
      filters: [
        isJs
          ? {name: 'JavaScript', extensions: ['js']}
          : {name: 'Scratch Project', extensions: ['sb3', 'np1']}
      ]
    });
    if (result.canceled || !result.filePaths.length) {
      return null;
    }

    const filePath = result.filePaths[0];
    settings.lastDirectory = path.dirname(filePath);
    await settings.save();

    if (await isViewSb3File(filePath)) {
      await dialog.showMessageBox(this.window, {
        type: 'warning',
        title: 'NeoWarp SOLO',
        message: VIEW_SB3_NOT_EDITABLE,
        noLink: true
      });
      return null;
    }

    await this.adoptProject(filePath, isJs ? 'js' : 'sb3');
    return this.soloProject;
  }

  /**
   * 让后台编辑器把当前工程打包成字节流并写回源文件（.sb3 或 .np1，按源文件的扩展名）。
   *
   * 三种情况下不保存，并把原因返回给页面：
   *   - 工程还在加载中：此时导出的是空工程
   *   - 工程加载失败：VM 里是默认/空工程，保存会把用户的文件覆盖成它
   *   - 导出失败或超时
   *
   * 第一次覆盖源文件之前，先在同目录留一份原文件的备份（<文件名>.bak，已存在时不覆盖）。
   * @returns {Promise<object>}
   */
  async saveSb3Project () {
    if (!this.soloProject || this.soloProject.type !== 'sb3') {
      return {success: false, error: 'No sb3 project selected'};
    }
    if (!this.editorWindow || this.editorWindow.window.isDestroyed()) {
      return {success: false, error: 'Project is not loaded'};
    }
    // 工程还在加载时导出会把空工程写回源文件（覆盖用户数据），必须等初始加载流程结束
    if (this.editorWindow.projectLoadComplete !== true) {
      await Promise.race([
        this.editorWindow.projectLoadedPromise,
        new Promise(resolve => setTimeout(resolve, 90000))
      ]);
      if (!this.editorWindow || this.editorWindow.window.isDestroyed()) {
        return {success: false, error: 'Project is not loaded'};
      }
      // 等满 90 秒仍未加载完：以前会继续导出，写回的是不完整的工程
      if (this.editorWindow.projectLoadComplete !== true) {
        return {success: false, code: 'STILL_LOADING', error: 'The project is still loading, so it was not saved. Try again in a moment.'};
      }
    }
    // 加载失败：编辑器窗口是隐藏的，用户看不到报错弹窗；不拦下来的话，
    // 用户的文件会被 VM 里的默认工程覆盖
    if (this.editorWindow.projectLoadFailed || this.loadError) {
      return {
        success: false, code: 'LOAD_FAILED', loadFailed: true,
        error: 'The project file could not be loaded (' +
          (this.editorWindow.projectLoadError || this.loadError) +
          '), so it was not saved. Open a project file that loads correctly.'
      };
    }
    // .np1 是未压缩工程，必须按 np1 格式导出；以前一律按 sb3 导出
    const format = path.extname(this.soloProject.path).toLowerCase() === '.np1' ? 'np1' : 'sb3';

    const exported = await new Promise((resolve) => {
      const requestId = Date.now().toString() + Math.random().toString(16).slice(2);
      let timer = null;
      const handler = (event, data) => {
        if (data && data.requestId === requestId) {
          ipcMain.removeListener('solo-export-project-response', handler);
          if (timer) clearTimeout(timer);
          resolve(data);
        }
      };
      ipcMain.on('solo-export-project-response', handler);
      this.editorWindow.window.webContents.send('solo-export-project', {requestId, format});
      // 大工程压缩全部素材可能要很久，给足时间
      timer = setTimeout(() => {
        ipcMain.removeListener('solo-export-project-response', handler);
        resolve(null);
      }, 180000);
    });

    if (!exported) {
      return {success: false, error: 'Export timeout: the project could not be saved. Nothing was written.'};
    }
    if (exported.error) {
      return {success: false, error: exported.error};
    }

    try {
      const target = assertSafeWritePath(this.soloProject.path);
      const backup = await this.backupOriginalFile(target);
      await this.writeBinaryAtomic(target, Buffer.from(exported.data));
      this.unsavedChanges = false;
      this.notifyProjectState();
      return {
        success: true, bytes: exported.data.byteLength, path: target, format: format,
        backup: backup || undefined
      };
    } catch (error) {
      return {success: false, error: String((error && error.message) || error)};
    }
  }

  /**
   * 覆盖源文件之前留一份备份：与源文件同目录、同名加 .bak（例如 game.sb3.bak）。
   * 本次打开期间只留一次；备份文件已经存在（上一次打开时留的）就不覆盖，
   * 这样备份里始终是 AI 第一次改动之前的版本。备份失败不影响保存。
   * @param {string} target 源文件路径
   * @returns {Promise<?string>} 备份文件的路径；没有可备份的内容或备份失败时为 null
   */
  async backupOriginalFile (target) {
    try {
      const backupPath = target + '.bak';
      if (this.backupPath === backupPath) return backupPath;
      try {
        await fsPromises.access(backupPath);
        // 已经有备份：保留更早的那一份
        this.backupPath = backupPath;
        return backupPath;
      } catch (e) {
        // 还没有备份，继续
      }
      await fsPromises.copyFile(target, backupPath);
      this.backupPath = backupPath;
      return backupPath;
    } catch (error) {
      // 源文件不存在（AI 新建的工程）或没有写权限：不留备份
      return null;
    }
  }

  /**
   * @param {string} filePath
   * @param {Buffer} buffer
   */
  async writeBinaryAtomic (filePath, buffer) {
    const stream = await createAtomicWriteStream(filePath);
    return new Promise((resolve, reject) => {
      stream.on('atomic-error', reject);
      stream.once('atomic-finish', resolve);
      // 不能直接把 buffer 塞给 end()：新版 Node 的 end(chunk) 不再经过被
      // createAtomicWriteStream 重写过的 write()，完整性哈希会漏算这段数据
      stream.write(buffer);
      stream.end();
    });
  }

  /**
   * AI 工具分发：js 工程的文件工具在主进程本地处理，其余走父类的编辑器转发。
   * 未选工程时只提供 create_project：AI 自行判断工程类型后在桌面新建。
   * @param {string} toolName
   * @param {object} params
   * @returns {Promise<object>}
   */
  async handleAIToolCall (toolName, params, meta) {
    const sessionId = (meta && meta.sessionId) || 'default';
    if (!this.soloProject) {
      if (toolName === 'createProject') {
        return this.createAiProject(params);
      }
      return {success: false, error: 'No project is loaded. Analyze the user request, then call create_project (type "sb3" for Scratch projects, "js" for JavaScript) to create one on the Desktop.'};
    }
    if (this.soloProject.type === 'js') {
      if (toolName === 'readJsFile') {
        return this.jsReadFile(params);
      }
      if (toolName === 'writeJsFile') {
        return this.jsWriteFileTracked(params && params.content, sessionId);
      }
      if (toolName === 'editJsFile') {
        return this.jsEditFileTracked(params, sessionId);
      }
      // js 工程没有 Scratch VM，撤销走主进程本地维护的写盘日志
      if (toolName === 'getAIChangeStatus') {
        return this.jsChangeStatus(sessionId);
      }
      if (toolName === 'undoAIChanges') {
        return this.jsUndoChanges(sessionId);
      }
      if (toolName === 'dropAIChanges') {
        const before = this.jsWriteLog.length;
        this.jsWriteLog = this.jsWriteLog.filter(entry => entry.sessionId !== sessionId);
        return {success: true, data: {dropped: this.jsWriteLog.length !== before}};
      }
      // js 工程没有 Scratch VM，积木类工具必然失败，给个说得明白的错误
      return {success: false, error: 'Current project is a JavaScript file. Use read_js_file, edit_js_file and write_js_file to work with it.'};
    }
    return super.handleAIToolCall(toolName, params, meta);
  }

  /**
   * 读工程文件的完整内容（不截断）。撤销要拿它做「用户有没有再改过」的比对，
   * jsReadFile 的截断版本不能用。
   * @returns {Promise<?string>} 文件内容；读不到时 null
   */
  async jsReadRawContent () {
    try {
      return await fsPromises.readFile(this.soloProject.path, 'utf8');
    } catch (error) {
      return null;
    }
  }

  /**
   * 写文件并记账：记下改动前后内容，供「仅撤销 AI 的修改」使用。
   * @param {string} content 新内容
   * @param {string} sessionId 会话 id
   * @returns {Promise<object>} 工具结果
   */
  async jsWriteFileTracked (content, sessionId) {
    const before = await this.jsReadRawContent();
    const result = await this.jsWriteFile(content);
    if (result.success) {
      this.jsWriteLog.push({sessionId, at: Date.now(), before, after: String(content)});
      // 只留最近若干次写入，长对话不至于把源码攒满内存
      if (this.jsWriteLog.length > 100) this.jsWriteLog.shift();
    }
    return result;
  }

  /**
   * 可撤销的 AI 写文件次数。
   * @param {string} sessionId 会话 id
   * @returns {object} 工具结果
   */
  jsChangeStatus (sessionId) {
    const entries = this.jsWriteLog.filter(entry => entry.sessionId === sessionId);
    return {success: true, data: {
      count: entries.length,
      toolCount: entries.length,
      tools: entries.length ? ['write_js_file', 'edit_js_file'] : [],
      updatedAt: entries.length ? entries[entries.length - 1].at : 0
    }};
  }

  /**
   * 撤销 AI 对这个 js 文件的修改：从最新一次写入往回退，只有在文件内容仍然
   * 等于「AI 写完的那一版」时才回退到写入前的内容；用户自己改过就停下并如实上报。
   * @param {string} sessionId 会话 id
   * @returns {Promise<object>} 工具结果
   */
  async jsUndoChanges (sessionId) {
    const entries = this.jsWriteLog.filter(entry => entry.sessionId === sessionId);
    if (!entries.length) {
      return {success: false, error: 'No AI changes to undo in this chat'};
    }
    const current = await this.jsReadRawContent();
    if (current === null) {
      return {success: false, error: 'Cannot read the project file'};
    }

    let working = current;
    let reverted = 0;
    const conflicts = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.before === null) {
        // 文件原本不存在：删掉用户磁盘上的文件太危险，交给用户自己处理
        conflicts.push({unit: this.soloProject.name, tool: 'write_js_file'});
        continue;
      }
      if (working !== entry.after) {
        conflicts.push({unit: this.soloProject.name, tool: 'write_js_file'});
        continue;
      }
      // 撤销时写回的是原来的内容，不再做语法检查
      const result = await this.jsWriteFile(entry.before, {skipSyntaxCheck: true});
      if (!result.success) return result;
      working = entry.before;
      reverted++;
    }

    this.jsWriteLog = this.jsWriteLog.filter(entry => entry.sessionId !== sessionId);
    return {success: true, data: {
      reverted,
      conflicts: conflicts.length,
      conflictDetails: conflicts.slice(0, 20),
      tools: reverted ? ['write_js_file', 'edit_js_file'] : []
    }};
  }

  /**
   * create_project：AI 判断好类型后，在桌面新建工程文件并挂载为当前工程。
   * sb3 → 写一个空白工程（默认小猫），挂隐藏编辑器；js → 写源码文件即可。
   * @param {object} params {type: 'sb3'|'js', name?: string, content?: string}
   * @returns {Promise<object>} data.project 为新工程信息（渲染层据此同步 UI）
   */
  async createAiProject (params) {
    const type = params && params.type === 'js' ? 'js' : params && params.type === 'sb3' ? 'sb3' : null;
    if (!type) {
      return {success: false, error: 'type must be "sb3" or "js"'};
    }

    // 桌面路径：个别系统取不到时退回用户主目录
    let desktop;
    try {
      desktop = app.getPath('desktop');
    } catch (e) {
      desktop = app.getPath('home');
    }

    // 文件名：去掉非法字符，重名自动追加序号，绝不覆盖已有文件
    const base = sanitizeFileName(params && params.name, 'Untitled');
    let candidate = `${base}.${type}`;
    let counter = 2;
    for (;;) {
      try {
        await fsPromises.access(path.join(desktop, candidate));
        candidate = `${base} (${counter}).${type}`;
        counter++;
      } catch (e) {
        break;
      }
    }
    const target = path.join(desktop, candidate);

    try {
      if (type === 'js') {
        const content = typeof (params && params.content) === 'string' && params.content.trim() ?
          params.content :
          `// ${candidate} — NeoWarp SOLO\n// Describe what this extension should do to the AI and it will write the code here.\n`;
        await writeFileAtomic(target, content);
      } else {
        await this.writeBinaryAtomic(target, buildBlankSb3());
      }
    } catch (error) {
      return {success: false, error: 'Failed to create project on Desktop: ' + String((error && error.message) || error)};
    }

    // 挂载为新工程（复用 pickProject 的编辑器挂载逻辑，但不再弹文件对话框）
    await this.adoptProject(target, type);

    return {
      success: true,
      data: {
        project: {...this.soloProject},
        message: `Project created at ${target}. It is now the active project — continue with the regular tools.`
      }
    };
  }

  /**
   * 把一个已存在的工程文件挂为当前工程（选工程与 AI 新建共用）。
   * @param {string} filePath
   * @param {'sb3'|'js'} type
   */
  async adoptProject (filePath, type) {
    // 拦在 disposeEditor 之前：拒绝挂载时当前工程保持原样
    if (await isViewSb3File(filePath)) {
      throw new Error(VIEW_SB3_NOT_EDITABLE);
    }

    // 换工程前清掉旧的隐藏编辑器，避免多个后台 VM 互相抢响应
    this.disposeEditor();
    this.stageRunning = false;
    this.stagePaused = false;
    // 新工程的舞台比例还未知，等帧来了再更新
    this.stageFrameSize = null;

    const isJs = type === 'js';
    if (!isJs) {
      // Imported late due to circular dependencies
      const EditorWindow = require('./editor');
      const editor = EditorWindow.openHidden(filePath);
      this.editorWindow = editor;
      // 隐藏编辑器若意外销毁（渲染进程崩溃等），引用一并清掉，
      // 后续工具调用会得到明确的 "Editor window not available" 而不是打去死窗口
      editor.window.on('closed', () => {
        if (this.editorWindow === editor) {
          this.editorWindow = null;
          this.stopStageStream();
        }
      });
      // 编辑器页面就绪（did-finish-load）后开始转发舞台帧；
      // 太早发指令页面还没挂监听，会白等一轮。
      // 兜底：个别机器上页面挂监听可能晚于 did-finish-load，帧流建立不起来
      // 时侧边栏预览/舞台窗口就一直空白。编辑器侧 startSoloStream 幂等，
      // 这里延迟重发几次开启指令补上；换工程或关闭编辑器后由身份检查作废。
      editor.window.webContents.once('did-finish-load', () => {
        this.startStageStream();
      });
      for (const resendDelay of [3000, 8000, 15000]) {
        setTimeout(() => {
          if (this.editorWindow === editor && !editor.window.isDestroyed()) {
            this.startStageStream();
          }
        }, resendDelay);
      }
    } else {
      // js 工程没有后台 VM，停掉可能残留的舞台帧流并关掉舞台窗口
      this.stopStageStream();
      this.closeStageWindow();
    }

    this.soloProject = {
      type: isJs ? 'js' : 'sb3',
      name: path.basename(filePath),
      path: filePath
    };
    // 换了工程，上一份文件的改动日志、加载失败状态和备份记录都不再适用
    this.loadError = null;
    this.unsavedChanges = false;
    this.backupPath = null;
    // 换了工程，上一份文件的改动日志不再适用
    this.jsWriteLog = [];

    // 页面（以及已连接的手机）立刻同步新工程状态：chip、舞台预览等
    try {
      this.window.webContents.send('solo-project-changed', {project: this.soloProject});
    } catch (e) {
      // Window might be closing
    }
  }

  /**
   * 会话切换：按对话记录的工程路径把工程换回来。
   * 换走之前把当前 sb3 工程的 VM 状态尽力落盘一次——AI 在 VM 里的积木改动
   * 只存在于隐藏编辑器，若不保存，切走再切回来会从磁盘旧版本重载，改动全丢。
   * 落盘限时且失败不阻塞（fail-open），工程文件缺失时返回明确错误。
   * @param {{path: string, type: 'sb3'|'js'}} payload
   */
  async adoptProjectByPath (payload) {
    const filePath = payload && typeof payload.path === 'string' ? payload.path : '';
    const type = payload && payload.type === 'js' ? 'js' : 'sb3';
    if (!filePath) {
      return {success: false, error: 'Missing project path'};
    }
    try {
      await fsPromises.access(filePath, fsPromises.constants.R_OK);
    } catch (error) {
      return {success: false, error: 'Project file not found: ' + filePath};
    }
    // 同一工程不重复挂载（窗口重载后渲染层状态为空时会请求一次恢复）
    if (this.soloProject && this.soloProject.type === type && this.soloProject.path === filePath &&
        (type === 'js' || this.editorWindow)) {
      return {success: true, project: {...this.soloProject}};
    }
    // 当前工程保存不下来时不切换：隐藏编辑器一旦被替换，没保存的改动就没了
    const persisted = await this.persistCurrentProjectBeforeSwitch();
    if (!persisted.ok) {
      return {
        success: false, unsaved: true,
        error: 'The current project has changes that could not be saved (' + persisted.error + '). Save it, then switch again.'
      };
    }
    try {
      await this.adoptProject(filePath, type);
      return {success: true, project: {...this.soloProject}};
    } catch (error) {
      return {success: false, error: String((error && error.message) || error)};
    }
  }

  /**
   * 会话切换到“没绑工程的对话”：清空工作区。
   * 同样先落盘 sb3 的 VM 状态，然后关编辑器、停帧流并广播空工程。
   * 保存不下来时不清空，并把原因返回给页面。
   */
  async clearProject () {
    const persisted = await this.persistCurrentProjectBeforeSwitch();
    if (!persisted.ok) {
      return {
        success: false, unsaved: true,
        error: 'The current project has changes that could not be saved (' + persisted.error + '). Save it, then switch again.'
      };
    }
    this.disposeEditor();
    this.stageRunning = false;
    this.stagePaused = false;
    this.stageFrameSize = null;
    this.soloProject = null;
    this.loadError = null;
    this.unsavedChanges = false;
    this.backupPath = null;
    this.jsWriteLog = [];
    this.notifyProjectState();
    return {success: true};
  }

  /**
   * 换工程前把当前 sb3 的 VM 状态写回源文件（与保存按钮同一套导出逻辑）。
   *
   * 以前最多等 8 秒、也不看结果：大工程的导出超过 8 秒时，切换会继续进行，
   * 隐藏编辑器被销毁，没保存的改动随之丢失。现在等保存结束；
   * 保存失败时把原因交给调用方，由调用方决定是否继续切换。
   * 工程没加载成功（没有可保存的内容）时不阻塞切换。
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async persistCurrentProjectBeforeSwitch () {
    if (!this.soloProject || this.soloProject.type !== 'sb3') return {ok: true};
    if (!this.editorWindow || this.editorWindow.window.isDestroyed()) return {ok: true};
    if (this.editorWindow.projectLoadComplete !== true) return {ok: true};
    if (this.editorWindow.projectLoadFailed || this.loadError) return {ok: true};
    const saved = await this.saveSb3Project();
    if (saved.success) return {ok: true};
    // 没有可保存的内容（保存被拒绝）时不阻塞切换
    if (saved.code === 'LOAD_FAILED' || saved.code === 'STILL_LOADING') return {ok: true};
    return {ok: false, error: saved.error || 'Save failed'};
  }

  /**
   * edit_js_file：把文件中的一段原文替换成新文字，只改这一处、不动其余代码。
   * 以前只能用 write_js_file 提交整个文件，文件较大时既费 token，也容易改丢内容。
   * 写入前检查语法；改动同样记入写盘日志，可以用"撤销 AI 的修改"回退。
   * @param {object} params {oldText, newText, replaceAll}
   * @param {string} sessionId 会话 id
   * @returns {Promise<object>} 工具结果
   */
  async jsEditFileTracked (params, sessionId) {
    const p = params || {};
    const before = await this.jsReadRawContent();
    if (before === null) {
      return {success: false, error: 'Cannot read the project file'};
    }
    const edited = applyTextEdit(before, p.oldText !== undefined ? p.oldText : p.old_text,
      p.newText !== undefined ? p.newText : p.new_text, {replaceAll: p.replaceAll === true || p.replace_all === true});
    if (edited.error) {
      return {success: false, error: edited.error};
    }
    const syntax = checkJsSyntax(edited.content, this.soloProject.name);
    if (!syntax.ok) {
      return {
        success: false,
        error: 'The edit would leave a syntax error in the file, so it was NOT written: ' +
          syntax.error + (syntax.line ? ' (line ' + syntax.line + ')' : '') +
          '. Fix the new_text and try again; the file is unchanged.'
      };
    }
    const result = await this.jsWriteFile(edited.content);
    if (result.success) {
      this.jsWriteLog.push({sessionId, at: Date.now(), before, after: edited.content});
      // 只留最近若干次写入，长对话不至于把源码攒满内存
      if (this.jsWriteLog.length > 100) this.jsWriteLog.shift();
      result.data = Object.assign({}, result.data, {
        replacements: edited.replacements, line: edited.line, lines: edited.content.split(/\r\n|\r|\n/).length
      });
    }
    return result;
  }

  /**
   * 读工程文件：默认读全文；给了 start_line / end_line（从 1 开始，含两端）时只读这一段。
   * 文件超过长度上限时只返回开头部分并标明截断，模型可以按行分段读取其余内容。
   * @param {object} [params] {startLine, endLine}
   * @returns {Promise<object>}
   */
  async jsReadFile (params) {
    try {
      const full = await fsPromises.readFile(this.soloProject.path, 'utf8');
      const p = params || {};
      const startLine = p.startLine !== undefined ? p.startLine : p.start_line;
      const endLine = p.endLine !== undefined ? p.endLine : p.end_line;
      const wantsRange = startLine !== undefined || endLine !== undefined;
      let content = full;
      let truncated = false;
      let range = null;
      if (wantsRange) {
        range = sliceLines(full, startLine === undefined ? 1 : startLine, endLine);
        content = range.text;
        // 单段也有上限，防止一次要来半个文件
        if (content.length > JS_READ_LIMIT) {
          content = content.substring(0, JS_READ_LIMIT);
          truncated = true;
        }
      } else if (full.length > JS_READ_LIMIT) {
        // 以前只标一个 truncated，模型不知道后面还有多少、也没法只读后面的部分
        content = full.substring(0, JS_READ_LIMIT);
        truncated = true;
      }
      const totalLines = full.split(/\r\n|\r|\n/).length;
      return {
        success: true,
        data: {
          name: this.soloProject.name,
          path: this.soloProject.path,
          content,
          truncated,
          totalLines: totalLines,
          startLine: wantsRange ? range.startLine : 1,
          endLine: wantsRange ? range.endLine : totalLines,
          hint: truncated && wantsRange === false
            ? 'The file is longer than the limit, so only the beginning was returned. Pass start_line and end_line to read other parts.'
            : undefined
        }
      };
    } catch (error) {
      return {success: false, error: String((error && error.message) || error)};
    }
  }

  async jsWriteFile (content, options) {
    if (typeof content !== 'string' || !content.length) {
      return {success: false, error: 'content must be a non-empty string'};
    }
    // 写入前检查语法：有语法错误的代码写进文件后，扩展会加载失败。
    // 以前要到加载时才会暴露，模型看不到原因。
    const syntax = (options && options.skipSyntaxCheck) ? {ok: true} : checkJsSyntax(content, this.soloProject.name);
    if (!syntax.ok) {
      return {
        success: false,
        error: 'The code has a syntax error and was NOT written: ' + syntax.error +
          (syntax.line ? ' (line ' + syntax.line + ')' : '') + '. Fix it and send the complete file again.'
      };
    }
    try {
      const target = assertSafeWritePath(this.soloProject.path);
      await writeFileAtomic(target, content);
      return {success: true, data: {path: target, bytes: Buffer.byteLength(content, 'utf8')}};
    } catch (error) {
      return {success: false, error: String((error && error.message) || error)};
    }
  }

  /**
   * SOLO 主窗口持有后台隐藏编辑器，而不是编辑器的子窗口：
   * 隐藏编辑器关闭（换工程、进程崩溃等）时不能反过来关闭 SOLO。
   * @returns {boolean}
   */
  shouldCloseWithEditor () {
    return false;
  }

  disposeEditor () {
    if (this.editorWindow && !this.editorWindow.window.isDestroyed()) {
      // destroy 绕过 will-prevent-unload 的未保存确认：
      // SOLO 里保存是用户显式触发的，关窗口不该再弹确认框
      this.stopStageStream();
      this.editorWindow.window.destroy();
    }
    this.editorWindow = null;
    this.closeStageWindow();
  }

  /* ── SOLO 舞台：帧流转发、舞台窗口、控制指令 ── */

  /**
   * 让后台编辑器开始把舞台画面帧发给本窗口。幂等：重复调用没有副作用。
   */
  startStageStream () {
    if (this.editorWindow && !this.editorWindow.window.isDestroyed()) {
      this.stageStreamActive = true;
      try {
        // size = 舞台窗口显示区的设备像素：有它编辑器就按高分辨率出图；
        // 没有可见的舞台窗口时为 null，编辑器退回舞台原生分辨率（预览档）
        this.editorWindow.window.webContents.send('solo-stage-stream', {
          active: true,
          size: this.isStageWindowVisible() ? this.stageAreaSize : null
        });
      } catch (e) {
        // Window might be closing
      }
    }
  }

  stopStageStream () {
    this.stageStreamActive = false;
    if (this.editorWindow && !this.editorWindow.window.isDestroyed()) {
      try {
        this.editorWindow.window.webContents.send('solo-stage-stream', {active: false});
      } catch (e) {
        // Window might be closing
      }
    }
  }

  /** 舞台窗口当前是否可见（存在且未被最小化/隐藏） */
  isStageWindowVisible () {
    return !!this.stageWindow && !this.stageWindow.window.isDestroyed() && this.stageWindowVisible;
  }

  /**
   * 舞台窗口的可见性或显示区尺寸变化 → 更新编辑器的出图档位。
   * 重复发送没有副作用（编辑器侧 startSoloStream 幂等，参数即时生效）。
   */
  updateStageStreamMode () {
    if (!this.stageStreamActive) return;
    if (this.editorWindow && !this.editorWindow.window.isDestroyed()) {
      try {
        this.editorWindow.window.webContents.send('solo-stage-stream', {
          active: true,
          size: this.isStageWindowVisible() ? this.stageAreaSize : null
        });
      } catch (e) {
        // Window might be closing
      }
    }
  }

  /** 舞台页面上报的显示区（画面部分）设备像素尺寸 */
  handleStageAreaSize (size) {
    if (!size || !(size.width > 0) || !(size.height > 0)) return;
    this.stageAreaSize = {width: Math.round(size.width), height: Math.round(size.height)};
    this.updateStageStreamMode();
  }

  /** 舞台窗口可见性变化（最小化/还原/显示/隐藏） */
  handleStageWindowVisibility (visible) {
    this.stageWindowVisible = !!visible;
    this.updateStageStreamMode();
  }

  /** 请求编辑器立刻补一帧并重发覆盖层（舞台窗口刚打开时，静止工程也要有画面） */
  requestStageRefresh () {
    if (!this.stageStreamActive) return;
    if (this.editorWindow && !this.editorWindow.window.isDestroyed()) {
      try {
        this.editorWindow.window.webContents.send('solo-stage-refresh', {});
      } catch (e) {
        // Window might be closing
      }
    }
  }

  /**
   * 侧边栏预览被点击：弹出（或聚焦已有的）舞台窗口。
   * @returns {{success: boolean, error?: string}}
   */
  openStageWindow () {
    if (!this.soloProject || this.soloProject.type !== 'sb3') {
      return {success: false, error: 'No sb3 project selected'};
    }
    if (!this.editorWindow || this.editorWindow.window.isDestroyed()) {
      return {success: false, error: 'Project is not loaded'};
    }
    this.stageWindow = SoloStageWindow.show(this.window, this);
    return {success: true};
  }

  closeStageWindow () {
    if (this.stageWindow && !this.stageWindow.window.isDestroyed()) {
      this.stageWindow.window.destroy();
    }
    this.stageWindow = null;
  }

  handleStageWindowClosed () {
    this.stageWindow = null;
    this.stageWindowVisible = false;
    this.updateStageStreamMode();
  }

  /**
   * 最近一帧舞台画面的像素尺寸；还没收到帧（或刚换工程）时为 null，
   * 舞台窗口会退回默认 4:3。
   * @returns {{width: number, height: number}|null}
   */
  getStageFrameSize () {
    return this.stageFrameSize;
  }

  /**
   * 把绿旗/暂停/继续/停止指令发给后台编辑器的 VM，并等待结果。
   * @param {'greenFlag'|'pause'|'resume'|'stop'} action
   * @returns {Promise<object>}
   */
  controlStage (action) {
    if (!this.editorWindow || this.editorWindow.window.isDestroyed()) {
      return Promise.resolve({success: false, error: 'Project is not loaded'});
    }
    if (action === 'pause') this.stagePaused = true;
    if (action === 'resume' || action === 'greenFlag' || action === 'stop') this.stagePaused = false;
    return new Promise((resolve) => {
      const requestId = Date.now().toString() + Math.random().toString(16).slice(2);
      let timer = null;
      const handler = (event, data) => {
        if (data && data.requestId === requestId) {
          ipcMain.removeListener('solo-stage-control-response', handler);
          if (timer) clearTimeout(timer);
          const result = data.result || {success: false, error: 'No response'};
          this.stageRunning = !!(result.data && result.data.running);
          if (this.stageWindow) {
            this.stageWindow.sendRunStatus({
              running: this.stageRunning,
              paused: this.stagePaused
            });
          }
          resolve(result);
        }
      };
      ipcMain.on('solo-stage-control-response', handler);
      this.editorWindow.window.webContents.send('solo-stage-control', {requestId, action});
      timer = setTimeout(() => {
        ipcMain.removeListener('solo-stage-control-response', handler);
        resolve({success: false, error: 'Stage control timeout'});
      }, 5000);
    });
  }

  /**
   * 舞台窗口就绪后主动问一次 VM 运行状态，让按钮摆到正确的档位。
   */
  queryStageRunState () {
    const stageWindow = this.stageWindow;
    if (!stageWindow || stageWindow.window.isDestroyed()) return;
    if (!this.editorWindow || this.editorWindow.window.isDestroyed()) return;
    const requestId = Date.now().toString() + Math.random().toString(16).slice(2);
    let timer = null;
    const handler = (event, data) => {
      if (data && data.requestId === requestId) {
        ipcMain.removeListener('solo-stage-control-response', handler);
        if (timer) clearTimeout(timer);
        const result = data.result || {};
        this.stageRunning = !!(result.data && result.data.running);
        // 等待响应期间舞台窗口可能已被关闭（换工程或用户手动关窗），
        // 此时 this.stageWindow 已置空，不能再往旧引用发状态
        if (this.stageWindow === stageWindow && !stageWindow.window.isDestroyed()) {
          stageWindow.sendState({
            running: this.stageRunning,
            paused: this.stagePaused
          });
        }
      }
    };
    ipcMain.on('solo-stage-control-response', handler);
    this.editorWindow.window.webContents.send('solo-stage-control', {requestId, action: 'getState'});
    timer = setTimeout(() => {
      ipcMain.removeListener('solo-stage-control-response', handler);
      // 超时也把已知状态发过去，窗口至少能正常显示
      if (this.stageWindow === stageWindow && !stageWindow.window.isDestroyed()) {
        stageWindow.sendState({running: !!this.stageRunning, paused: this.stagePaused});
      }
    }, 3000);
  }

  removeStageIPC () {
    ipcMain.removeListener('solo-stage-frame', this.onSoloStageFrame);
    ipcMain.removeListener('solo-stage-run-status', this.onSoloStageRunStatus);
    ipcMain.removeListener('solo-stage-overlays', this.onSoloStageOverlays);
    ipcMain.removeListener('solo-stage-window-answer', this.onSoloStageWindowAnswer);
    ipcMain.removeListener('solo-stage-window-control', this.onSoloStageControl);
    this.closeStageWindow();
  }

  getPageURL () {
    return 'tw-solo://./ai-assistant.html';
  }

  getPreload () {
    return 'solo';
  }

  getDimensions () {
    return {
      width: 1200,
      height: 760
    };
  }

  isPopup () {
    // SOLO 是独立工作区，Esc 不应直接关窗（页面里的 Esc 仍用于中断生成）
    return false;
  }

  static show () {
    const existing = AbstractWindow.getWindowsByClass(SoloWindow);
    if (existing.length) {
      existing[0].show();
      return existing[0];
    }
    return new SoloWindow();
  }
}

module.exports = SoloWindow;
