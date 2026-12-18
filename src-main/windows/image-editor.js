const path = require('path');
const fs = require('fs');
const {app, dialog} = require('electron');
const AbstractWindow = require('./abstract');
const {getEffectiveTheme} = require('../effective-theme');
const {registerAiModelConfigIpc} = require('../ai-model-configs');
const fsPromises = require('fs/promises');
const settings = require('../settings');
const editorWindowEvents = require('../editor-window-events');

const LIGHT_BACKGROUND = '#f2f2f7';
const DARK_BACKGROUND = '#0a0a0d';

class ImageEditorWindow extends AbstractWindow {
  constructor () {
    super();

    this.window.on('page-title-updated', event => {
      event.preventDefault();
    });
    this.window.setTitle('图片编辑器');

    // 渲染层是否已开始运行（决定关闭窗口前能不能询问未保存的修改）
    this.rendererReady = false;
    // 渲染层确认可以关闭后置位，放行下一次 close 事件
    this.forceClose = false;
    this.ipc.handle('image-editor-get-theme', () => {
      // 渲染层第一次调用 IPC：页面脚本已经在运行了
      this.rendererReady = true;
      return getEffectiveTheme();
    });

    // 统一的 AI 模型配置 / 转发令牌通道（与 AI 助手、SOLO、扩展编辑器共用）
    registerAiModelConfigIpc(this.ipc);

    // 渲染进程应用主题后回带，用于同步窗口背景色，避免边缘露底
    this.ipc.on('image-editor-theme-applied', (event, theme) => {
      try {
        this.window.setBackgroundColor(theme === 'light' ? LIGHT_BACKGROUND : DARK_BACKGROUND);
      } catch (e) {
        // window destroyed
      }
    });

    // 打开图片：弹文件对话框，读取为 base64 返回给渲染层
    this.ipc.handle('image-editor-open-file', async () => {
      const result = await dialog.showOpenDialog(this.window, {
        properties: ['openFile'],
        filters: [
          {
            name: 'Image',
            extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']
          }
        ]
      });
      if (result.canceled || !result.filePaths.length) {
        return null;
      }
      const filePath = result.filePaths[0];
      const data = await fsPromises.readFile(filePath);
      return {
        path: filePath,
        name: path.basename(filePath),
        mime: ImageEditorWindow.mimeForExtension(path.extname(filePath)),
        data: data.toString('base64')
      };
    });

    // 保存/导出：弹保存对话框，写入渲染层传来的二进制数据
    this.ipc.handle('image-editor-save-file', async (event, payload) => {
      const {defaultName, mime, data} = payload || {};
      const extension = ImageEditorWindow.extensionForMime(mime) || 'png';
      const result = await dialog.showSaveDialog(this.window, {
        defaultPath: defaultName || `image.${extension}`,
        filters: [
          {
            name: extension.toUpperCase(),
            extensions: [extension]
          }
        ]
      });
      if (result.canceled || !result.filePath) {
        return 'cancelled';
      }
      let target = result.filePath;
      if (path.extname(target).toLowerCase() !== `.${extension}`) {
        target = `${target}.${extension}`;
      }
      const buffer = Buffer.from(String(data), 'base64');
      await fsPromises.writeFile(target, buffer);
      return 'saved';
    });

    // ===== 未保存修改：关闭确认 =====
    // 用户关闭窗口时先问渲染层有没有未保存的修改（渲染层弹出「保存并关闭 / 不保存 / 取消」）。
    // 渲染层尚未就绪（页面加载中）或已崩溃时直接放行，避免窗口关不掉。
    this.window.on('close', (event) => {
      if (this.forceClose) return;
      if (!this.rendererReady || this.window.webContents.isCrashed()) return;
      event.preventDefault();
      this.window.webContents.send('image-editor-request-close');
    });
    this.ipc.on('image-editor-confirm-close', () => {
      this.forceClose = true;
      if (!this.window.isDestroyed()) this.window.close();
    });

    // ===== 崩溃恢复 =====
    // 渲染层把整份文档序列化成 JSON 交给我们落盘（编辑期间防抖写入）。
    // 文件存在 = 上次会话没有正常收尾（断电 / 进程被杀）；正常关闭（保存、放弃修改
    // 或本来就没有修改）时渲染层会通知我们删掉它。下次启动据此自动恢复。
    this.ipc.handle('image-editor-autosave-save', async (event, payload) => {
      try {
        const target = ImageEditorWindow.autosavePath();
        await fsPromises.mkdir(path.dirname(target), {recursive: true});
        await fsPromises.writeFile(target, String((payload && payload.json) || ''), 'utf8');
        return 'saved';
      } catch (error) {
        return 'failed';
      }
    });
    this.ipc.handle('image-editor-autosave-load', async () => {
      try {
        return await fsPromises.readFile(ImageEditorWindow.autosavePath(), 'utf8');
      } catch (error) {
        return null;
      }
    });
    this.ipc.handle('image-editor-autosave-clear', async () => {
      try {
        await fsPromises.unlink(ImageEditorWindow.autosavePath());
      } catch (error) {
        // 文件本来就不存在等情况：视为已清理
      }
      return 'cleared';
    });

    // ===== 「导出到 Scratch 项目」 =====
    // 列出所有已打开的编辑器项目及其角色（隐藏的 SOLO 后台宿主不参与）
    this.ipc.handle('image-editor-list-projects', async () => {
      // 延迟 require，避免 editor <-> image-editor 循环依赖
      const EditorWindow = require('./editor');
      const editors = AbstractWindow.getWindowsByClass(EditorWindow)
        .filter(w => !w.window.isDestroyed() && !w.isHiddenHost);
      return Promise.all(editors.map(async w => ({
        id: w.window.id,
        title: w.getProjectTitle() || '未命名项目',
        sprites: await w.getSpriteList()
      })));
    });

    // 把图片导入到指定项目的指定角色（spriteId 为空则新建角色）
    this.ipc.handle('image-editor-import', async (event, payload) => {
      const EditorWindow = require('./editor');
      const target = AbstractWindow.getWindowsByClass(EditorWindow)
        .find(w => !w.window.isDestroyed() && w.window.id === payload.projectId);
      if (!target) return {success: false, error: '目标项目已关闭'};
      return target.importCostume(payload);
    });

    // 编辑器窗口开/关 → 让渲染层实时刷新入口显隐
    this._onEditorsChanged = () => {
      if (!this.window.isDestroyed()) this.window.webContents.send('image-editor-projects-changed');
    };
    editorWindowEvents.on('changed', this._onEditorsChanged);
    this.window.on('closed', () => editorWindowEvents.removeListener('changed', this._onEditorsChanged));

    this.loadURL('tw-image-editor://./index.html');
  }

  /**
   * 崩溃恢复文件的路径。文件存在 = 上次会话异常结束且当时有未保存的编辑内容
   */
  static autosavePath () {
    return path.join(app.getPath('userData'), 'image-editor-autosave.json');
  }

  /**
   * 上次会话是否异常结束并遗留了图片编辑器的恢复文件（启动时用于自动恢复打开）
   */
  static hasPendingRecovery () {
    try {
      return fs.existsSync(ImageEditorWindow.autosavePath());
    } catch (error) {
      return false;
    }
  }

  /**
   * @param {string} extension including the dot, e.g. ".png"
   */
  static mimeForExtension (extension) {
    const map = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif'
    };
    return map[String(extension).toLowerCase()] || 'image/png';
  }

  /**
   * @param {string} mime e.g. "image/png"
   */
  static extensionForMime (mime) {
    const map = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp'
    };
    return map[mime] || null;
  }

  /**
   * Esc 不关闭窗口：页面内用 Esc 取消当前操作（裁剪、变换、选区等），
   * 此时把按键交给页面处理，不再走基类「Esc 关闭弹窗」的逻辑。
   * @param {Electron.Event} event
   * @param {Electron.Input} input
   */
  handleInput (event, input) {
    const isPlainEscape = input.type === 'keyDown' && input.key === 'Escape' &&
      !input.isAutoRepeat && !input.isComposing && !input.meta;
    if (isPlainEscape) {
      // 全屏时沿用基类的行为：按设置决定 Esc 是否退出全屏
      if (this.window.isFullScreen() && settings.exitFullscreenOnEscape) {
        event.preventDefault();
        this.window.setFullScreen(false);
      }
      return;
    }
    super.handleInput(event, input);
  }

  getPreload () {
    return 'image-editor';
  }

  getDimensions () {
    return {
      width: 1240,
      height: 800
    };
  }

  isPopup () {
    return true;
  }

  getBackgroundColor () {
    return DARK_BACKGROUND;
  }

  static show () {
    const existing = AbstractWindow.getWindowsByClass(ImageEditorWindow);
    if (existing.length) {
      existing[0].show();
      return existing[0];
    }
    const window = new ImageEditorWindow();
    window.show();
    return window;
  }
}

module.exports = ImageEditorWindow;
