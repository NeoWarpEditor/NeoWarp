const path = require('path');
const fsPromises = require('fs/promises');
const {app, dialog, Menu, nativeImage, nativeTheme, shell, Tray} = require('electron');
const AbstractWindow = require('./abstract');
const DesktopSettingsWindow = require('./desktop-settings');
const settings = require('../settings');
const {getEffectiveTheme} = require('../effective-theme');
const {getRecentProjects} = require('../recent-projects');
const {APP_NAME} = require('../brand');
const {getLocale, translate} = require('../l10n');
const HandoffServer = require('../handoff-server');
const packageJSON = require('../../package.json');

const LIGHT_BACKGROUND = '#f2f2f7';
const DARK_BACKGROUND = '#0a0a0d';
const HANDOFF_DIR_NAME = 'NeoWarp Handoff';

class HomeWindow extends AbstractWindow {
  constructor () {
    super();

    this.window.setTitle(APP_NAME);

    // NeoWarp: 开启「关闭主页时最小化到托盘」后，关闭窗口只隐藏主页，
    // 其它窗口与应用状态保持不变；托盘菜单可重新显示主页或退出。
    this.window.on('close', (event) => {
      if (this.shouldHideToTray()) {
        event.preventDefault();
        this.window.hide();
      }
    });
    // 主页重新显示（托盘菜单 / 再次启动 / mac 激活）时移除托盘图标
    this.window.on('show', () => {
      HomeWindow.destroyTray();
    });
    // Windows 关机/注销时不会触发 before-quit，直接放行关闭
    this.window.on('query-session-end', () => {
      HomeWindow.isQuitting = true;
    });

    // 主页内嵌的接续会话：面板打开时运行，关闭面板/窗口即停止
    this.handoffServer = null;
    this.handoffStarting = null;
    this.handoffSaveDir = path.join(app.getPath('downloads'), HANDOFF_DIR_NAME);
    this.window.on('closed', () => {
      // 窗口已销毁，stop 只负责关闭服务与清理临时文件
      this.stopHandoffSession().catch(() => {});
      HomeWindow.destroyTray();
    });
    // 主页重载（切换语言 / Ctrl+R）时旧面板随页面一起消失，服务必须一并作废，
    // 否则旧二维码在后台仍然可用
    this.window.webContents.on('did-start-loading', () => {
      this.stopHandoffSession().catch(() => {});
    });

    this.ipc.on('home-get-info', (event) => {
      event.returnValue = {
        locale: settings.locale,
        version: packageJSON.version,
        homeLogo: settings.homeLogo,
        homeLogoText: settings.homeLogoText,
        homeBackground: settings.homeBackground
      };
    });

    this.ipc.handle('home-get-theme', () => getEffectiveTheme());

    // 渲染进程应用主题后回带，用于同步窗口背景色，避免边缘露底
    this.ipc.on('home-theme-applied', (event, theme) => {
      try {
        this.window.setBackgroundColor(theme === 'light' ? LIGHT_BACKGROUND : DARK_BACKGROUND);
      } catch (e) {
        // window destroyed
      }
    });

    this.ipc.handle('home-new-scratch-project', () => {
      // Imported late due to circular dependencies
      const EditorWindow = require('./editor');
      EditorWindow.newWindow();
    });

    this.ipc.handle('home-new-extension', () => {
      // Imported late due to circular dependencies
      const ExtensionEditorWindow = require('./extension-editor');
      ExtensionEditorWindow.newWindow();
    });

    this.ipc.handle('home-open-solo', () => {
      // Imported late due to circular dependencies
      const SoloWindow = require('./solo');
      SoloWindow.show();
    });

    this.ipc.handle('home-open-file', async () => {
      const result = await dialog.showOpenDialog(this.window, {
        properties: ['openFile'],
        defaultPath: settings.lastDirectory,
        filters: [
          {
            name: 'NeoWarp',
            extensions: ['sb3', 'js', 'np1', 'npnp', 'viewsb3']
          },
          {
            name: 'Scratch Project',
            extensions: ['sb3', 'np1', 'npnp', 'viewsb3']
          },
          {
            name: 'JavaScript',
            extensions: ['js']
          }
        ]
      });
      if (result.canceled) {
        return 'cancelled';
      }

      const filePath = result.filePaths[0];
      settings.lastDirectory = path.dirname(filePath);
      await settings.save();

      if (path.extname(filePath).toLowerCase() === '.js') {
        // .js 文件由扩展项目编辑器打开
        const ExtensionEditorWindow = require('./extension-editor');
        ExtensionEditorWindow.openFile(filePath);
        return 'opened';
      }

      // Imported late due to circular dependencies
      const EditorWindow = require('./editor');
      EditorWindow.openFiles([filePath], false, '');
      return 'opened';
    });

    this.ipc.handle('home-open-image-editor', () => {
      // Imported late due to circular dependencies
      const ImageEditorWindow = require('./image-editor');
      ImageEditorWindow.show();
    });

    // 主页「多设备协同」：在主页内嵌面板里开接收会话（不再新建窗口）
    this.ipc.handle('home-handoff-start', () => this.startHandoffSession());
    this.ipc.handle('home-handoff-restart', async () => {
      await this.stopHandoffSession();
      return this.startHandoffSession();
    });
    this.ipc.handle('home-handoff-stop', async () => {
      await this.stopHandoffSession();
      return {success: true};
    });
    this.ipc.handle('home-handoff-get-qr', (event, url) => {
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
    this.ipc.handle('home-handoff-open-folder', async () => {
      await fsPromises.mkdir(this.handoffSaveDir, {recursive: true});
      const error = await shell.openPath(this.handoffSaveDir);
      return error ? {success: false, error} : {success: true};
    });

    // 主页「加入协作」：弹出加入表单（局域网搜索 + 手动填写），
    // 连接成功后由协作窗口创建并挂载编辑器
    this.ipc.handle('home-open-collab-join', () => {
      const CollaborationWindow = require('./collaboration');
      CollaborationWindow.showJoinFromHome();
    });

    // 主页「发起协作」：新建空白项目并打开协作发起面板
    this.ipc.handle('home-open-collab-host-new', () => {
      const EditorWindow = require('./editor');
      const editorWindow = EditorWindow.newWindow(false);
      const CollaborationWindow = require('./collaboration');
      const win = CollaborationWindow.showHost(editorWindow);
      if (win && win.markEditorPending) {
        win.markEditorPending();
      }
    });

    // 主页「发起协作」：选择 sb3 等项目文件并打开协作发起面板
    this.ipc.handle('home-open-collab-host-file', async () => {
      const result = await dialog.showOpenDialog(this.window, {
        properties: ['openFile'],
        defaultPath: settings.lastDirectory,
        filters: [
          {
            name: 'Scratch Project',
            extensions: ['sb3', 'np1', 'npnp', 'viewsb3']
          }
        ]
      });
      if (result.canceled) {
        return 'cancelled';
      }

      const filePath = result.filePaths[0];
      settings.lastDirectory = path.dirname(filePath);
      await settings.save();

      const EditorWindow = require('./editor');
      const windows = EditorWindow.openFiles([filePath], false, '');
      const CollaborationWindow = require('./collaboration');
      const win = CollaborationWindow.showHost(windows[0]);
      if (win && win.markEditorPending) {
        win.markEditorPending();
      }
      return 'opened';
    });

    this.ipc.handle('home-open-settings', () => {
      DesktopSettingsWindow.show();
    });

    // 主页"最近项目"：读取列表（已过滤不存在的文件）
    this.ipc.handle('home-get-recent-projects', () => ({
      show: settings.showRecentProjects,
      projects: getRecentProjects()
    }));

    // 主页"检测到新版本"胶囊：读取检测到的可用更新
    this.ipc.handle('home-get-available-update', () => {
      // Imported late due to circular dependencies
      const updateChecker = require('../update-checker');
      return updateChecker.getAvailableUpdate();
    });

    // 点击最近项目直接打开，按类型分流
    this.ipc.handle('home-open-recent', async (event, filePath) => {
      const resolved = path.resolve(String(filePath));
      const projects = getRecentProjects();
      if (!projects.some((i) => i.path === resolved)) {
        return 'not-found';
      }
      settings.lastDirectory = path.dirname(resolved);
      await settings.save();

      if (path.extname(resolved).toLowerCase() === '.js') {
        const ExtensionEditorWindow = require('./extension-editor');
        ExtensionEditorWindow.openFile(resolved);
        return 'opened';
      }

      const EditorWindow = require('./editor');
      EditorWindow.openFiles([resolved], false, '');
      return 'opened';
    });

    // 回到主页（窗口重新聚焦）时刷新最近项目列表
    this.window.on('focus', () => {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('home-recent-changed');
      }
    });

    this.loadURL('tw-home://./home.html');
  }

  getPreload () {
    return 'home';
  }

  getDimensions () {
    return {
      width: 1280,
      height: 800
    };
  }

  getBackgroundColor () {
    if (settings.uiTheme === 'light') {
      return LIGHT_BACKGROUND;
    }
    if (settings.uiTheme === 'dark') {
      return DARK_BACKGROUND;
    }
    return nativeTheme.shouldUseDarkColors ? DARK_BACKGROUND : LIGHT_BACKGROUND;
  }

  /**
   * 向所有主页窗口广播品牌自定义设置（Logo、标题文字与背景图）。
   */
  static broadcastBranding () {
    for (const homeWindow of AbstractWindow.getWindowsByClass(HomeWindow)) {
      if (!homeWindow.window.isDestroyed()) {
        homeWindow.window.webContents.send('home-branding-changed', {
          logo: settings.homeLogo,
          text: settings.homeLogoText,
          background: settings.homeBackground
        });
      }
    }
  }

  /**
   * 向所有主页窗口广播检测到的可用更新（{version,url} 或 null），
   * 渲染层收到后显示/隐藏"检测到新版本"胶囊。
   * @param {{version: string, url?: string}|null} available
   */
  static broadcastAvailableUpdate (available) {
    for (const homeWindow of AbstractWindow.getWindowsByClass(HomeWindow)) {
      if (!homeWindow.window.isDestroyed()) {
        homeWindow.window.webContents.send('home-update-available', available);
      }
    }
  }

  /**
   * 向所有主页窗口广播"最近项目"有变化（或可见性开关变化），
   * 渲染层收到后重新拉取列表。
   */
  static broadcastRecentProjects () {
    for (const homeWindow of AbstractWindow.getWindowsByClass(HomeWindow)) {
      if (!homeWindow.window.isDestroyed()) {
        homeWindow.window.webContents.send('home-recent-changed');
      }
    }
  }

  /**
   * 向所有主页窗口广播主题变化。
   * @param {'light'|'dark'} theme
   */
  static broadcastTheme (theme) {
    for (const homeWindow of AbstractWindow.getWindowsByClass(HomeWindow)) {
      if (!homeWindow.window.isDestroyed()) {
        homeWindow.window.webContents.send('home-theme-changed', { theme });
      }
    }
  }

  /**
   * 启动主页内嵌的接续接收会话。重复调用复用已有服务。
   * @returns {Promise<object>}
   */
  async startHandoffSession () {
    if (this.handoffServer) {
      return this.buildHandoffSessionInfo();
    }
    if (this.handoffStarting) {
      return this.handoffStarting;
    }
    this.handoffStarting = (async () => {
      const server = new HandoffServer({
        mode: 'receive',
        saveDir: this.handoffSaveDir,
        getProjectInfo: () => null,
        getProject: () => Promise.reject(new Error('receive mode')),
        decideOffer: (offer) => this.confirmHandoffOffer(offer),
        onFileSaved: ({filePath, offer}) => this.openReceivedHandoffFile(filePath, offer),
        onStatus: (status) => this.sendHandoffStatus(status)
      });
      this.handoffServer = server;
      const result = await server.start();
      if (!result.success) {
        // 只清理自己，避免把中途新启动的会话误伤成 null
        if (this.handoffServer === server) this.handoffServer = null;
        return {
          success: false,
          mode: 'receive',
          locale: getLocale() || 'en',
          error: result.error || '接续服务启动失败'
        };
      }
      // 启动期间被 stop / 新会话替换：本次结果作废
      if (this.handoffServer !== server) {
        return {
          success: false,
          mode: 'receive',
          locale: getLocale() || 'en',
          error: '接续会话已取消'
        };
      }
      return this.buildHandoffSessionInfo();
    })();
    try {
      return await this.handoffStarting;
    } finally {
      this.handoffStarting = null;
    }
  }

  buildHandoffSessionInfo () {
    const server = this.handoffServer;
    if (!server) {
      return {
        success: false,
        mode: 'receive',
        locale: getLocale() || 'en',
        error: '接续服务未启动'
      };
    }
    return {
      success: true,
      mode: 'receive',
      locale: getLocale() || 'en',
      port: server.port,
      urls: server.getUrls(),
      expiresAt: server.getExpiresAt(),
      saveDir: this.handoffSaveDir
    };
  }

  async stopHandoffSession () {
    const server = this.handoffServer;
    this.handoffServer = null;
    if (!server) return;
    try {
      await server.stop();
    } catch (error) {
      console.error('[home-handoff] stop failed:', error);
    }
  }

  sendHandoffStatus (status) {
    if (this.window.isDestroyed()) return;
    try {
      this.window.webContents.send('home-handoff-status', status);
    } catch (e) {
      // window closing
    }
  }

  /**
   * 接收确认框：手机端发来接续请求后，桌面端必须明确同意才允许落盘。
   * @returns {Promise<boolean>}
   */
  async confirmHandoffOffer (offer) {
    if (this.window.isDestroyed()) return false;
    const isZh = (getLocale() || 'en').toLowerCase().startsWith('zh');
    const kindLabel = offer.kind === 'extension' ?
      (isZh ? '扩展代码' : 'Extension code') :
      (isZh ? 'Scratch 项目' : 'Scratch project');
    const size = HomeWindow.formatBytes(offer.sizeBytes);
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
          `接收后会保存到「下载/${HANDOFF_DIR_NAME}」，并自动用对应编辑器打开。` :
        `From: ${offer.peer}\nType: ${kindLabel}\nSize: ${size}\n\n` +
          `It will be saved to Downloads/${HANDOFF_DIR_NAME} and opened in the matching editor.`,
      buttons: isZh ? ['接收', '拒绝'] : ['Accept', 'Decline'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    return result.response === 0;
  }

  openReceivedHandoffFile (filePath, offer) {
    if (offer.kind === 'extension') {
      // Imported late due to circular dependencies
      const ExtensionEditorWindow = require('./extension-editor');
      ExtensionEditorWindow.openFile(filePath);
    } else {
      // Imported late due to circular dependencies
      const EditorWindow = require('./editor');
      EditorWindow.openFiles([filePath], false, '');
    }
    this.sendHandoffStatus({
      type: 'opened',
      fileName: path.basename(filePath),
      kind: offer.kind
    });
  }

  static formatBytes (bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1024 / 1024).toFixed(1)} MB`;
  }

  /**
   * 当前关闭主页时是否应隐藏到托盘。
   * 托盘创建失败（如系统不支持托盘）时返回 false，退回正常关闭，
   * 避免窗口被隐藏后用户无法找回。
   * @returns {boolean}
   */
  shouldHideToTray () {
    if (HomeWindow.isQuitting || !settings.closeHomeToTray) {
      return false;
    }
    return HomeWindow.ensureTray();
  }

  static tray = null;

  static isQuitting = false;

  static buildTrayMenu () {
    return Menu.buildFromTemplate([
      {
        label: translate('tray.show-home'),
        click: () => {
          HomeWindow.show();
        }
      },
      {
        type: 'separator'
      },
      {
        label: translate('tray.quit').replace('{APP_NAME}', APP_NAME),
        click: () => {
          HomeWindow.isQuitting = true;
          app.quit();
        }
      }
    ]);
  }

  /**
   * 确保托盘图标存在（仅在主页隐藏到托盘期间显示）。
   * @returns {boolean} 托盘是否可用
   */
  static ensureTray () {
    if (HomeWindow.tray && !HomeWindow.tray.isDestroyed()) {
      return true;
    }
    let tray = null;
    try {
      const iconPath = AbstractWindow.getIconPath();
      if (!iconPath) {
        return false;
      }
      let icon = nativeImage.createFromPath(iconPath);
      if (icon.isEmpty()) {
        return false;
      }
      const iconSize = process.platform === 'darwin' ? 18 : 32;
      icon = icon.resize({width: iconSize, height: iconSize});
      tray = new Tray(icon);
      tray.setToolTip(APP_NAME);
      tray.setContextMenu(HomeWindow.buildTrayMenu());
      tray.on('click', () => {
        HomeWindow.show();
      });
      tray.on('double-click', () => {
        HomeWindow.show();
      });
      HomeWindow.tray = tray;
      return true;
    } catch (error) {
      console.error('Failed to create home tray icon:', error);
      if (tray) {
        try {
          tray.destroy();
        } catch (destroyError) {
          // ignore
        }
      }
      HomeWindow.tray = null;
      return false;
    }
  }

  static refreshTrayMenu () {
    if (!HomeWindow.tray || HomeWindow.tray.isDestroyed()) {
      return;
    }
    HomeWindow.tray.setToolTip(APP_NAME);
    HomeWindow.tray.setContextMenu(HomeWindow.buildTrayMenu());
  }

  static destroyTray () {
    if (!HomeWindow.tray) {
      return;
    }
    try {
      HomeWindow.tray.destroy();
    } catch (error) {
      // 托盘已被销毁时忽略
    }
    HomeWindow.tray = null;
  }

  static show () {
    // 任何显式显示主页都说明应用不在退出流程中
    HomeWindow.isQuitting = false;
    const window = AbstractWindow.singleton(HomeWindow);
    if (window.window.isMinimized()) {
      window.window.restore();
    }
    window.show();
  }
}

app.on('before-quit', () => {
  HomeWindow.isQuitting = true;
});

app.on('will-quit', () => {
  HomeWindow.destroyTray();
});

module.exports = HomeWindow;
