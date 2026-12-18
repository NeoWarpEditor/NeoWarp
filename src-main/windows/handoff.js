const path = require('path');
const {app, dialog, shell, nativeTheme} = require('electron');
const AbstractWindow = require('./abstract');
const {APP_NAME} = require('../brand');
const HandoffServer = require('../handoff-server');
const {getEffectiveTheme} = require('../effective-theme');
const {getLocale} = require('../l10n');
const settings = require('../settings');

const SAVE_DIR_NAME = 'NeoWarp Handoff';
// 与 handoff.html 里的 --bg 保持一致
const LIGHT_BACKGROUND = '#f5f5f7';
const DARK_BACKGROUND = '#1c1c1e';

/**
 * 多设备协同「接续」窗口：展示二维码，并承担接收确认 / 收发状态展示。
 * 同一个窗口既服务「手机 → 电脑」（receive），也服务「电脑 → 手机」（send），
 * 由 mode 决定。
 */
class HandoffWindow extends AbstractWindow {
  /**
   * @param {object} options
   * @param {'receive'|'send'} options.mode
   * @param {'home'|'editor'|'extension'} options.source
   * @param {import('./editor')} [options.editorWindow]
   * @param {import('./extension-editor')} [options.extensionWindow]
   */
  constructor (options) {
    super();

    this.mode = options.mode;
    this.source = options.source;
    this.editorWindow = options.editorWindow || null;
    this.extensionWindow = options.extensionWindow || null;

    this.window.setTitle(`${this.mode === 'receive' ? '接续' : '发送到手机'} - ${APP_NAME}`);
    this.window.on('page-title-updated', (event) => {
      event.preventDefault();
    });

    this.saveDir = path.join(app.getPath('downloads'), SAVE_DIR_NAME);
    this.server = new HandoffServer({
      mode: this.mode,
      saveDir: this.saveDir,
      getProjectInfo: () => this.getProjectInfo(),
      getProject: () => this.exportProject(),
      decideOffer: (offer) => this.confirmOffer(offer),
      decideDownload: (info) => this.confirmDownload(info),
      onFileSaved: ({filePath, offer}) => this.openReceivedFile(filePath, offer),
      onStatus: (status) => this.sendStatus(status)
    });

    this.window.on('closed', () => {
      this.server.stop();
    });

    // 源窗口（编辑器 / 扩展编辑器）关闭时，接续会话没有意义了，一并关掉
    const sourceWindow = this.editorWindow || this.extensionWindow;
    if (sourceWindow && sourceWindow.window && !sourceWindow.window.isDestroyed()) {
      sourceWindow.window.once('closed', () => {
        if (!this.window.isDestroyed()) this.window.close();
      });
    }

    this.ipc.handle('handoff-start', async () => this.startSession());
    this.ipc.handle('handoff-restart', async () => {
      await this.server.stop();
      return this.startSession();
    });
    this.ipc.handle('handoff-stop', async () => {
      await this.server.stop();
      return {success: true};
    });

    this.ipc.handle('handoff-get-qr', (event, url) => {
      const qrcode = require('qrcode-generator');
      const qr = qrcode(0, 'M');
      qr.addData(String(url || ''));
      qr.make();
      return qr.createSvgTag({
        cellSize: 8,
        margin: 0,
        scalable: true
      });
    });

    this.ipc.handle('handoff-open-folder', async () => {
      // shell.openPath 在目录不存在时返回错误字符串；创建一次兜底
      const fsPromises = require('fs/promises');
      await fsPromises.mkdir(this.saveDir, {recursive: true});
      const error = await shell.openPath(this.saveDir);
      return error ? {success: false, error} : {success: true};
    });

    this.ipc.handle('handoff-get-theme', async () => {
      const theme = await getEffectiveTheme();
      // 实际主题与首帧的推测不同时，窗口底色跟着页面一起切换
      if (!this.window.isDestroyed()) {
        this.window.setBackgroundColor(theme === 'dark' ? DARK_BACKGROUND : LIGHT_BACKGROUND);
      }
      return theme;
    });

    this.ipc.handle('handoff-close', () => {
      this.window.close();
      return {success: true};
    });

    // 模式 / 语言 / 主题初值随 URL 带给页面，首帧就显示正确的内容和配色。
    // 发送方向要先保存项目，可能等很久，这期间页面不能显示成「接收」或英文界面
    const query = new URLSearchParams({
      mode: this.mode,
      locale: getLocale() || 'en',
      theme: HandoffWindow.guessTheme()
    });
    this.loadURL(`tw-handoff://./handoff.html?${query}`);
    this.show();
  }

  async startSession () {
    // 传输前必须先保存：手机拿到的是磁盘上的项目文件，不保存就可能拿到旧内容
    const saved = await this.ensureSavedBeforeTransfer();
    if (!saved.ok) {
      return {
        success: false,
        mode: this.mode,
        locale: getLocale() || 'en',
        needSave: true,
        cancelled: !!saved.cancelled,
        error: saved.error || (saved.cancelled ? '已取消保存' : '需要先保存项目')
      };
    }
    const result = await this.server.start();
    if (this.window.isDestroyed()) {
      // 窗口在启动过程中被关闭：不要让服务悬空
      await this.server.stop();
      return {
        success: false,
        mode: this.mode,
        locale: getLocale() || 'en',
        error: '窗口已关闭'
      };
    }
    if (!result.success) {
      return {
        success: false,
        mode: this.mode,
        locale: getLocale() || 'en',
        error: result.error || '接续服务启动失败'
      };
    }
    return {
      success: true,
      mode: this.mode,
      locale: getLocale() || 'en',
      port: result.port,
      urls: result.urls,
      expiresAt: this.server.getExpiresAt(),
      project: this.getProjectInfo(),
      saveDir: this.saveDir
    };
  }

  /**
   * 发送方向开二维码会话前，确保源工程已保存。
   * - 已有未保存修改 / 尚未关联文件 → 弹确认框，用户同意后由源窗口执行保存
   * - 用户取消保存或保存失败 → 不启动会话
   * @returns {Promise<{ok: boolean, cancelled?: boolean, error?: string}>}
   */
  async ensureSavedBeforeTransfer () {
    if (this.mode !== 'send') return {ok: true};
    if (this.extensionWindow) return this.ensureExtensionSaved();
    return this.ensureEditorSaved();
  }

  async ensureEditorSaved () {
    const state = await this.requestFromEditor('handoff-query-save-state', 'handoff-save-state-response');
    if (!state) {
      return {ok: false, error: '编辑器窗口没有响应，无法确认项目是否已保存'};
    }
    // 只读工程没有可保存的内容；已保存且已关联文件则直接放行
    if (state.readOnly || (!state.changed && state.hasFile)) {
      return {ok: true};
    }
    const approved = await this.confirmSaveRequired(state);
    if (!approved) return {ok: false, cancelled: true};
    const result = await this.requestFromEditor(
      'handoff-save-project', 'handoff-save-project-response', {}, 10 * 60 * 1000);
    if (!result) {
      return {ok: false, error: '保存超时，请在编辑器里确认保存是否完成'};
    }
    if (!result.success) {
      return {
        ok: false,
        cancelled: !!result.cancelled,
        error: result.cancelled ? null : (result.error || '保存失败')
      };
    }
    return {ok: true};
  }

  async ensureExtensionSaved () {
    const extensionWindow = this.extensionWindow;
    if (!extensionWindow || !extensionWindow.window ||
        extensionWindow.window.isDestroyed()) {
      return {ok: false, error: '扩展编辑器窗口已关闭'};
    }
    const state = await extensionWindow.requestFromRenderer('handoff-state');
    if (!state) {
      return {ok: false, error: '扩展编辑器里没有可发送的标签页'};
    }
    if (!state.dirty && state.hasPath) {
      return {ok: true};
    }
    const approved = await this.confirmSaveRequired({
      name: state.name,
      hasFile: !!state.hasPath
    });
    if (!approved) return {ok: false, cancelled: true};
    // 另存为对话框要等用户操作，超时放宽到 10 分钟
    const saved = await extensionWindow.requestFromRenderer('save-code', null, 10 * 60 * 1000);
    if (saved === null) {
      return {ok: false, error: '保存超时，请在扩展编辑器里确认保存是否完成'};
    }
    if (saved !== true) {
      return {ok: false, cancelled: true, error: null};
    }
    return {ok: true};
  }

  /**
   * 询问用户是否先保存再接续。
   * @returns {Promise<boolean>} true = 用户选择「保存并继续」
   */
  async confirmSaveRequired (state) {
    if (this.window.isDestroyed()) return false;
    const isZh = (getLocale() || 'en').toLowerCase().startsWith('zh');
    const name = (state && state.name) || (isZh ? '当前项目' : 'the current project');
    const reason = state && !state.hasFile ?
      (isZh ? '还没有保存到文件' : 'has not been saved to a file yet') :
      (isZh ? '有未保存的修改' : 'has unsaved changes');
    this.window.show();
    this.window.focus();
    const result = await dialog.showMessageBox(this.window, {
      type: 'question',
      title: isZh ? '接续前需要保存' : 'Save before handoff',
      message: isZh ? `「${name}」${reason}` : `"${name}" ${reason}`,
      detail: isZh ?
        '接续发送的是磁盘上的项目文件，请先保存，避免手机端拿到旧版本。' :
        'Handoff sends the project file on disk. Save first so the phone does not receive an outdated copy.',
      buttons: isZh ? ['保存并继续', '取消'] : ['Save and continue', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    return result.response === 0;
  }

  /** 向编辑器渲染层发请求并等回执（渲染层回包需带相同 requestId） */
  requestFromEditor (sendChannel, replyChannel, payload = {}, timeoutMs = 30000) {
    return new Promise((resolve) => {
      const editorWindow = this.editorWindow;
      if (!editorWindow || !editorWindow.window || editorWindow.window.isDestroyed()) {
        resolve(null);
        return;
      }
      const requestId = `handoff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const handler = (event, data) => {
        if (data && data.requestId === requestId) {
          clearTimeout(timer);
          try { editorWindow.ipc.removeListener(replyChannel, handler); } catch (e) { /* 窗口已销毁 */ }
          resolve(data);
        }
      };
      const timer = setTimeout(() => {
        try { editorWindow.ipc.removeListener(replyChannel, handler); } catch (e) { /* 窗口已销毁 */ }
        resolve(null);
      }, timeoutMs);
      editorWindow.ipc.on(replyChannel, handler);
      try {
        editorWindow.window.webContents.send(sendChannel, {...payload, requestId});
      } catch (e) {
        clearTimeout(timer);
        try { editorWindow.ipc.removeListener(replyChannel, handler); } catch (e2) { /* 窗口已销毁 */ }
        resolve(null);
      }
    });
  }

  getProjectInfo () {
    if (this.mode !== 'send') return null;
    if (this.extensionWindow) {
      return {
        name: this.extensionProjectName() || 'extension.js',
        kind: 'extension'
      };
    }
    return {
      name: this.editorWindow ? (this.editorWindow.getProjectTitle() || '未命名项目') : '未命名项目',
      kind: 'scratch'
    };
  }

  extensionProjectName () {
    if (!this.extensionWindow || !this.extensionWindow.window ||
        this.extensionWindow.window.isDestroyed()) {
      return '';
    }
    const title = this.extensionWindow.window.getTitle() || '';
    const suffix = ` - ${APP_NAME}`;
    const base = title.endsWith(suffix) ? title.slice(0, -suffix.length) : title;
    return base.replace(/\s*•\s*$/, '').trim();
  }

  /**
   * 导出当前项目。Scratch 走与打包器 / 手机预览相同的 MessagePort 通道，
   * 扩展直接把编辑器当前标签（含未保存修改）的代码作为文本发送。
   */
  exportProject () {
    if (this.extensionWindow) {
      return this.extensionWindow.requestFromRenderer('get-code').then((data) => {
        if (!data || typeof data.content !== 'string' || !data.content.trim()) {
          throw new Error('当前没有可发送的扩展代码');
        }
        return {
          name: data.name || 'extension.js',
          data: data.content,
          kind: 'extension'
        };
      });
    }

    const editorWindow = this.editorWindow;
    if (!editorWindow || !editorWindow.window || editorWindow.window.isDestroyed()) {
      return Promise.reject(new Error('编辑器窗口已关闭'));
    }

    return new Promise((resolve, reject) => {
      const {MessageChannelMain} = require('electron');
      const {port1, port2} = new MessageChannelMain();

      const timeout = setTimeout(() => {
        port1.close();
        reject(new Error('导出项目超时'));
      }, 120000);

      port1.on('message', (event) => {
        clearTimeout(timeout);
        const data = event.data;
        port1.close();
        if (!data || data.error) {
          reject(new Error('导出项目失败'));
          return;
        }
        resolve({
          name: data.name,
          data: data.data,
          kind: 'scratch'
        });
      });
      port1.start();

      editorWindow.window.webContents.postMessage('export-project-to-port', null, [port2]);
    });
  }

  /**
   * 接收确认框：手机端发来接续请求后，桌面端必须明确同意才允许落盘。
   * @returns {Promise<boolean>}
   */
  async confirmOffer (offer) {
    if (this.window.isDestroyed()) return false;
    const isZh = (getLocale() || 'en').toLowerCase().startsWith('zh');
    const kindLabel = offer.kind === 'extension' ?
      (isZh ? '扩展代码' : 'Extension code') :
      (isZh ? 'Scratch 项目' : 'Scratch project');
    const size = HandoffWindow.formatBytes(offer.sizeBytes);
    this.window.show();
    this.window.focus();
    const result = await dialog.showMessageBox(this.window, {
      type: 'question',
      title: isZh ? '接续请求' : 'Handoff request',
      message: isZh ?
        `手机端请求接续「${offer.fileName}」` :
        `A phone wants to hand off "${offer.fileName}"`,
      detail: isZh ?
        `来源：${offer.peer}\n类型：${kindLabel}\n大小：${size}\n\n` +
          `接收后会保存到「下载/${SAVE_DIR_NAME}」，并自动用对应编辑器打开。` :
        `From: ${offer.peer}\nType: ${kindLabel}\nSize: ${size}\n\n` +
          `It will be saved to Downloads/${SAVE_DIR_NAME} and opened in the matching editor.`,
      buttons: isZh ? ['接收', '拒绝'] : ['Accept', 'Decline'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    return result.response === 0;
  }

  /**
   * send 模式下载确认框：每台设备每个会话只需确认一次，之后静默放行。
   * @returns {Promise<boolean>}
   */
  async confirmDownload (info) {
    if (this.window.isDestroyed()) return false;
    const isZh = (getLocale() || 'en').toLowerCase().startsWith('zh');
    const kindLabel = info.kind === 'extension' ?
      (isZh ? '扩展代码' : 'Extension code') :
      (isZh ? 'Scratch 项目' : 'Scratch project');
    const name = info.fileName || (isZh ? '未命名项目' : 'Untitled project');
    this.window.show();
    this.window.focus();
    const result = await dialog.showMessageBox(this.window, {
      type: 'question',
      title: isZh ? '发送请求' : 'Send request',
      message: isZh ?
        `手机端请求下载「${name}」` :
        `A phone wants to download "${name}"`,
      detail: isZh ?
        `来源：${info.peer}\n类型：${kindLabel}\n\n` +
          `发送的是当前项目的实时副本（包含未保存修改），不会改动电脑上的文件。\n` +
          `同一设备本次会话内再次下载不会再询问。` :
        `From: ${info.peer}\nType: ${kindLabel}\n\n` +
          `The live copy (including unsaved changes) is sent; files on this computer are not modified.\n` +
          `The same device will not be asked again within this session.`,
      buttons: isZh ? ['允许下载', '拒绝'] : ['Allow', 'Decline'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    return result.response === 0;
  }

  openReceivedFile (filePath, offer) {
    if (offer.kind === 'extension') {
      // Imported late due to circular dependencies
      const ExtensionEditorWindow = require('./extension-editor');
      ExtensionEditorWindow.openFile(filePath);
      this.sendStatus({
        type: 'opened',
        fileName: path.basename(filePath),
        kind: 'extension'
      });
      return;
    }
    // Imported late due to circular dependencies
    const EditorWindow = require('./editor');
    EditorWindow.openFiles([filePath], false, '');
    this.sendStatus({
      type: 'opened',
      fileName: path.basename(filePath),
      kind: 'scratch'
    });
  }

  sendStatus (status) {
    if (this.window.isDestroyed()) return;
    try {
      this.window.webContents.send('handoff-status', status);
    } catch (e) {
      // window closing
    }
  }

  static formatBytes (bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1024 / 1024).toFixed(1)} MB`;
  }

  getDimensions () {
    return {
      width: 520,
      height: 720
    };
  }

  getPreload () {
    return 'handoff';
  }

  isPopup () {
    return true;
  }

  getBackgroundColor () {
    return HandoffWindow.guessTheme() === 'dark' ? DARK_BACKGROUND : LIGHT_BACKGROUND;
  }

  /**
   * 页面首帧用的主题：固定主题直接取设置，跟随系统时取系统外观。
   * 编辑器自身的主题只能异步询问，页面拿到 handoff-get-theme 的结果后会再校正。
   * @returns {'light'|'dark'}
   */
  static guessTheme () {
    if (settings.uiTheme === 'light' || settings.uiTheme === 'dark') {
      return settings.uiTheme;
    }
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  }

  /**
   * 复用同一个接续窗口：同来源同模式直接聚焦；否则关掉旧会话再开新的。
   * @param {object} options
   */
  static show (options) {
    const existing = AbstractWindow.getWindowsByClass(HandoffWindow)[0];
    if (existing) {
      const sameTarget = existing.mode === options.mode &&
        existing.editorWindow === (options.editorWindow || null) &&
        existing.extensionWindow === (options.extensionWindow || null);
      if (sameTarget) {
        existing.show();
        return existing;
      }
      existing.window.close();
    }
    return new HandoffWindow(options);
  }

  /** Scratch 编辑器「接续」：把当前项目发送到手机 */
  static showSend (editorWindow) {
    return HandoffWindow.show({mode: 'send', source: 'editor', editorWindow});
  }

  /** 扩展编辑器「接续」：把当前扩展代码发送到手机 */
  static showSendExtension (extensionWindow) {
    return HandoffWindow.show({mode: 'send', source: 'extension', extensionWindow});
  }
}

module.exports = HandoffWindow;
