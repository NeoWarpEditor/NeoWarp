const {app, shell, ipcMain} = require('electron');
const fs = require('fs');
const fsPromises = require('fs/promises');
const path = require('path');
const AbstractWindow = require('./abstract');
const {translate, getStrings, getLocale, updateLocale} = require('../l10n');
const {APP_NAME} = require('../brand');
const settings = require('../settings');
const fileAssociations = require('../file-associations');
const {registerAiModelConfigIpc} = require('../ai-model-configs');
const {getEffectiveTheme} = require('../effective-theme');
const {manualCheck} = require('../update-checker');
const RichPresence = require('../rich-presence');
// app.getVersion() returns the Electron version when started via `electron src-main/entrypoint.js`,
// so read the app version from package.json like update-checker does
const {version: APP_VERSION} = require('../../package.json');

class DesktopSettingsWindow extends AbstractWindow {
  constructor () {
    super();

    this.window.setTitle(`${translate('desktop-settings.title')} - ${APP_NAME}`);
    this.window.setMinimizable(false);
    this.window.setMaximizable(false);

    this.ipc.handle('ds-get-theme', () => getEffectiveTheme());

    // 统一的 AI 模型配置存储（与 AI 助手 / SOLO / 扩展编辑器共用）：
    // 读取/保存/广播 + 打开桌面设置窗口
    registerAiModelConfigIpc(this.ipc);

    this.ipc.on('init', (event) => {
      // 以持久化配置为准：l10n 当前语言与配置不一致时先纠正，
      // 保证设置页渲染语言与配置同步（自愈历史遗留的不同步状态）
      if (getLocale() !== settings.locale) {
        updateLocale(settings.locale);
      }
      event.returnValue = {
        locale: settings.locale,
        strings: getStrings(),
        version: APP_VERSION,
        settings: {
          updateCheckerAllowed: true,
          updateChecker: settings.updateChecker,
          uiTheme: settings.uiTheme,
          toolbarHeight: settings.toolbarHeight,
          compactWindowStyle: settings.compactWindowStyle,
          compactWindowStyleSupported: process.platform === 'win32',
          topBarDeviceStats: settings.topBarDeviceStats,
          contextMenuGlass: settings.contextMenuGlass,
          closeHomeToTray: settings.closeHomeToTray,
          closeHomeToTraySupported: true,
          microphone: settings.microphone,
          camera: settings.camera,
          hardwareAcceleration: settings.hardwareAcceleration,
          backgroundThrottling: settings.backgroundThrottling,
          bypassCORS: settings.bypassCORS,
          spellchecker: settings.spellchecker,
          exitFullscreenOnEscape: settings.exitFullscreenOnEscape,
          richPresenceAvailable: RichPresence.isAvailable(),
          richPresence: settings.richPresence,
          crashDumps: settings.crashDumps,
          codeAreaBackgroundImage: settings.codeAreaBackgroundImage,
          stageAreaBackgroundImage: settings.stageAreaBackgroundImage,
          homeLogo: settings.homeLogo,
          homeLogoText: settings.homeLogoText,
          homeBackground: settings.homeBackground,
          showRecentProjects: settings.showRecentProjects,
          fileAssociationsSupported: fileAssociations.isSupported()
        }
      };
    });

    // 文件关联状态与修改（仅 Windows 安装版可用，见 file-associations.js）
    this.ipc.handle('get-file-associations', () => fileAssociations.getAssociations());

    this.ipc.handle('set-file-association', async (event, ext, enabled) => {
      if (typeof enabled !== 'boolean') {
        throw new Error('enabled must be a boolean');
      }
      return fileAssociations.setAssociation(ext, enabled);
    });

    this.ipc.handle('set-update-checker', async (event, updateChecker) => {
      settings.updateChecker = updateChecker;
      await settings.save();
    });

    this.ipc.handle('set-ui-theme', async (event, uiTheme) => {
      if (uiTheme !== 'light' && uiTheme !== 'dark' && uiTheme !== 'system') {
        return;
      }
      settings.uiTheme = uiTheme;
      await settings.save();
      // 推送给编辑器：写入 tw:theme 并经 Redux 即时切换；
      // 编辑器随后通过 theme-changed 广播带动 SOLO、AI 助手等子窗口
      const EditorWindow = require('./editor');
      for (const editorWindow of AbstractWindow.getWindowsByClass(EditorWindow)) {
        if (!editorWindow.window.isDestroyed()) {
          editorWindow.window.webContents.send('global-ui-theme-changed', uiTheme);
        }
      }
      // 固定浅/深色时本窗口立即跟随；跟随系统时由编辑器的主题广播带回实际主题
      if (uiTheme !== 'system') {
        for (const dsWindow of AbstractWindow.getWindowsByClass(DesktopSettingsWindow)) {
          if (!dsWindow.window.isDestroyed()) {
            dsWindow.window.webContents.send('ds-theme-changed', { theme: uiTheme });
          }
        }
      }
      // 主页窗口：固定浅/深色直接生效；跟随系统时若没有编辑器在广播主题，
      // 则按系统外观推送（有编辑器时由编辑器的 theme-changed 广播带动）
      const HomeWindow = require('./home');
      if (uiTheme !== 'system') {
        HomeWindow.broadcastTheme(uiTheme);
      } else {
        const EditorWindow = require('./editor');
        if (AbstractWindow.getWindowsByClass(EditorWindow).length === 0) {
          const {nativeTheme} = require('electron');
          HomeWindow.broadcastTheme(nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
        }
      }
      // AI 助手与 SOLO：同样固定浅/深色直接生效；跟随系统且没有编辑器广播
      // 主题时按系统外观推送（有编辑器时由编辑器的 theme-changed 广播带动）
      const AIAssistantWindow = require('./ai-assistant');
      if (uiTheme !== 'system') {
        AIAssistantWindow.broadcastTheme(uiTheme);
      } else {
        const EditorWindow = require('./editor');
        if (AbstractWindow.getWindowsByClass(EditorWindow).length === 0) {
          const {nativeTheme} = require('electron');
          AIAssistantWindow.broadcastTheme(nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
        }
      }
    });

    // 编辑器顶栏高度：normal / narrow。
    // 保存后立刻广播给所有编辑器窗口，编辑器据此在 <html> 上打
    // data-toolbar-height 属性，顶栏样式随之切换（无需重启编辑器）。
    this.ipc.handle('set-toolbar-height', async (event, toolbarHeight) => {
      if (toolbarHeight !== 'normal' && toolbarHeight !== 'narrow') {
        return;
      }
      // NeoWarp: 开启紧凑窗口样式时顶栏固定为窄档（高度须与窗口控制
      // 覆盖层一致）。设置页会把其他档位禁用，这里再兜底拦一次。
      if (settings.compactWindowStyle && toolbarHeight !== 'narrow') {
        return;
      }
      settings.toolbarHeight = toolbarHeight;
      await settings.save();
      const EditorWindow = require('./editor');
      for (const editorWindow of AbstractWindow.getWindowsByClass(EditorWindow)) {
        if (!editorWindow.window.isDestroyed()) {
          editorWindow.window.webContents.send('toolbar-height-changed', toolbarHeight);
        }
      }
    });

    // NeoWarp: Windows 窗口样式（紧凑窗口样式，仅 Windows 提供开关）。
    // 开启后编辑器右上角系统按钮与顶栏合并为一行，此时顶栏高度固定使用
    // 窄档：若当前不是窄档则强制写入并广播联动；最后统一更新所有编辑器
    // 窗口的覆盖层并广播渲染层切换标题栏布局（无需重启编辑器）。
    this.ipc.handle('set-compact-window-style', async (event, compact) => {
      if (typeof compact !== 'boolean') {
        return;
      }
      // 先取旧状态下的有效高度：compact 开启后读取会被强制为窄档，
      // 需要旧值判断是否要补发 toolbar-height-changed 广播。
      const previousToolbarHeight = settings.toolbarHeight;
      settings.compactWindowStyle = compact;
      // 关闭时设置页仍停留在窄档选择上（紧凑样式期间高度被锁定），
      // 把该值落盘，避免设置页显示与实际应用高度不一致。
      if (!compact) settings.toolbarHeight = 'narrow';
      await settings.save();
      const EditorWindow = require('./editor');
      if (compact && previousToolbarHeight !== 'narrow') {
        settings.toolbarHeight = 'narrow';
        await settings.save();
        for (const editorWindow of AbstractWindow.getWindowsByClass(EditorWindow)) {
          if (!editorWindow.window.isDestroyed()) {
            editorWindow.window.webContents.send('toolbar-height-changed', 'narrow');
          }
        }
      }
      EditorWindow.applyCompactWindowStyle();
    });

    this.ipc.handle('set-locale', async (event, locale) => {
      if (typeof locale !== 'string' || !locale) return;
      if (settings.locale !== locale) {
        settings.locale = locale;
        updateLocale(locale);
        try {
          const rebuildMenuBar = require('../menu-bar');
          rebuildMenuBar();
        } catch (e) {
          // menu-bar 不可用时忽略
        }
        await settings.save();
        // 广播给已打开的 AI 助手 / SOLO 窗口，让其切换界面语言
        const AIAssistantWindow = require('./ai-assistant');
        for (const w of AbstractWindow.getWindowsByClass(AIAssistantWindow)) {
          if (!w.window.isDestroyed()) {
            w.window.webContents.send('ai-locale-changed', { locale });
          }
        }
        // 主页界面文案随语言变化：重载主页窗口使其以新 locale 重新渲染
        const HomeWindow = require('./home');
        // 托盘菜单文案同步切换（主页隐藏到托盘时可能正处于打开状态）
        HomeWindow.refreshTrayMenu();
        for (const w of AbstractWindow.getWindowsByClass(HomeWindow)) {
          if (!w.window.isDestroyed()) {
            w.reload();
          }
        }
      }
      return { locale };
    });

    this.ipc.handle('check-for-updates', async () => {
      try {
        const result = await manualCheck();
        return result;
      } catch (error) {
        console.error('Error checking for updates:', error);
        return {
          hasUpdate: false,
          error: error.message
        };
      }
    });

    this.ipc.handle('enumerate-media-devices', async () => {
      // Imported late due to circular dependencies
      const EditorWindow = require('./editor');
      const anEditorWindow = AbstractWindow.getWindowsByClass(EditorWindow)[0];
      if (!anEditorWindow) {
        // If you change this error message, please make sure to update desktop settings' error handling
        throw new Error('Editor must be open');
      }
      return anEditorWindow.enumerateMediaDevices();
    });

    this.ipc.handle('set-microphone', async (event, microphone) => {
      settings.microphone = microphone;
      await settings.save();
    });

    this.ipc.handle('set-camera', async (event, camera) => {
      settings.camera = camera;
      await settings.save();
    });

    this.ipc.handle('set-hardware-acceleration', async (event, hardwareAcceleration) => {
      settings.hardwareAcceleration = hardwareAcceleration;
      await settings.save();
    });

    this.ipc.handle('set-background-throttling', async (event, backgroundThrottling) => {
      settings.backgroundThrottling = backgroundThrottling;
      AbstractWindow.settingsChanged();
      await settings.save();
    });

    this.ipc.handle('set-bypass-cors', async (event, bypassCORS) => {
      settings.bypassCORS = bypassCORS;
      await settings.save();
    });

    this.ipc.handle('set-spellchecker', async (event, spellchecker) => {
      settings.spellchecker = spellchecker;
      AbstractWindow.settingsChanged();
      await settings.save();
    });

    this.ipc.handle('set-exit-fullscreen-on-escape', async (event, exitFullscreenOnEscape) => {
      settings.exitFullscreenOnEscape = exitFullscreenOnEscape;
      await settings.save();
    });

    this.ipc.handle('set-rich-presence', async (event, richPresence) => {
      settings.richPresence = richPresence;
      if (richPresence) {
        RichPresence.enable();
      } else {
        RichPresence.disable();
      }
      await settings.save();
    });

    this.ipc.handle('set-crash-dumps', async (event, crashDumps) => {
      settings.crashDumps = crashDumps;
      await settings.save();
    });

    this.ipc.handle('open-user-data', async () => {
      shell.showItemInFolder(app.getPath('userData'));
    });

    this.ipc.handle('open-crash-dumps', async () => {
      const crashDumps = app.getPath('crashDumps');
      // folder may not exist yet if setting was just turned on but app not restarted yet
      await fsPromises.mkdir(crashDumps, {
        recursive: true
      });
      shell.showItemInFolder(crashDumps);
    });

    this.ipc.handle('set-code-area-background-image', async (event, imageData) => {
      settings.codeAreaBackgroundImage = imageData;
      AbstractWindow.settingsChanged();
      await settings.save();
    });

    this.ipc.handle('set-stage-area-background-image', async (event, imageData) => {
      settings.stageAreaBackgroundImage = imageData;
      AbstractWindow.settingsChanged();
      await settings.save();
    });

    // NeoWarp: 顶栏设备占用（CPU/内存）显示开关（桌面设置 → UI 设置）。
    // 保存后立即广播给所有编辑器窗口：顶栏（menu-bar）订阅
    // top-bar-device-stats-changed 实时显隐，flex 布局自动重新居中，
    // 无需重启编辑器。
    this.ipc.handle('set-top-bar-device-stats', async (event, topBarDeviceStats) => {
      if (typeof topBarDeviceStats !== 'boolean') {
        return;
      }
      settings.topBarDeviceStats = topBarDeviceStats;
      AbstractWindow.settingsChanged();
      await settings.save();
      const EditorWindow = require('./editor');
      for (const editorWindow of AbstractWindow.getWindowsByClass(EditorWindow)) {
        if (!editorWindow.window.isDestroyed()) {
          editorWindow.window.webContents.send('top-bar-device-stats-changed', topBarDeviceStats);
        }
      }
    });

    // NeoWarp: 编辑器右键菜单毛玻璃效果开关（桌面设置 → UI 设置）。
    // 保存后立即广播给所有编辑器窗口：编辑器在 <html> 上写
    // data-ctx-menu-glass 属性，右键菜单样式实时切换，无需重启。
    this.ipc.handle('set-context-menu-glass', async (event, contextMenuGlass) => {
      if (typeof contextMenuGlass !== 'boolean') {
        return;
      }
      settings.contextMenuGlass = contextMenuGlass;
      AbstractWindow.settingsChanged();
      await settings.save();
      const EditorWindow = require('./editor');
      for (const editorWindow of AbstractWindow.getWindowsByClass(EditorWindow)) {
        if (!editorWindow.window.isDestroyed()) {
          editorWindow.window.webContents.send('context-menu-glass-changed', contextMenuGlass);
        }
      }
    });

    // NeoWarp: 关闭主页时最小化到托盘（桌面设置 → UI 设置）。
    // 开启后关闭主页窗口只隐藏到托盘，其它窗口不受影响；开关即时生效，
    // 由主页窗口关闭时读取当前配置决定隐藏或正常关闭。
    this.ipc.handle('set-close-home-to-tray', async (event, closeHomeToTray) => {
      if (typeof closeHomeToTray !== 'boolean') {
        return;
      }
      settings.closeHomeToTray = closeHomeToTray;
      await settings.save();
    });

    this.ipc.handle('set-home-logo', async (event, homeLogo) => {
      if (homeLogo !== null && typeof homeLogo !== 'string') {
        return;
      }
      settings.homeLogo = homeLogo || null;
      await settings.save();
      const HomeWindow = require('./home');
      HomeWindow.broadcastBranding();
    });

    this.ipc.handle('set-home-logo-text', async (event, homeLogoText) => {
      if (homeLogoText !== null && typeof homeLogoText !== 'string') {
        return;
      }
      settings.homeLogoText = homeLogoText || null;
      await settings.save();
      const HomeWindow = require('./home');
      HomeWindow.broadcastBranding();
    });

    // 主页自定义背景图：null 表示恢复默认环境光背景
    this.ipc.handle('set-home-background', async (event, homeBackground) => {
      if (homeBackground !== null && typeof homeBackground !== 'string') {
        return;
      }
      settings.homeBackground = homeBackground || null;
      await settings.save();
      const HomeWindow = require('./home');
      HomeWindow.broadcastBranding();
    });

    this.ipc.handle('reset-home-branding', async () => {
      settings.homeLogo = null;
      settings.homeLogoText = null;
      settings.homeBackground = null;
      await settings.save();
      const HomeWindow = require('./home');
      HomeWindow.broadcastBranding();
    });

    // 是否在主页显示"最近项目"：保存后广播主页刷新
    this.ipc.handle('set-show-recent-projects', async (event, showRecentProjects) => {
      settings.showRecentProjects = showRecentProjects === true;
      await settings.save();
      const HomeWindow = require('./home');
      HomeWindow.broadcastRecentProjects();
    });

    // 默认主页 Logo 的 data URL，用于设置页预览（tw-desktop-settings 协议
    // 根目录之外无法直接引用主页的 logo.png）
    this.ipc.handle('home-get-default-logo', () => {
      try {
        const file = path.resolve(__dirname, '../../src-renderer/home/logo.png');
        return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
      } catch (e) {
        return null;
      }
    });

    // 分区跳转：其他窗口（如 AI 助手 / SOLO 的“在应用设置中管理模型”）会
    // 以 show(section) 打开本窗口的指定分区。窗口首次加载完成前推送无人
    // 接收，故先记录 pendingSection，待 did-finish-load 后统一推送。
    this.ready = false;
    this.window.webContents.on('did-start-loading', () => {
      this.ready = false;
    });
    this.window.webContents.on('did-finish-load', () => {
      this.ready = true;
      DesktopSettingsWindow.flushPendingSection();
    });

    this.loadURL('tw-desktop-settings://./desktop-settings.html');
  }

  getDimensions () {
    return {
      width: 800,
      height: 560
    };
  }

  getPreload () {
    return 'desktop-settings';
  }

  isPopup () {
    return true;
  }

  // 待跳转的设置分区（如 'ai' = AI 模型页）：show(section) 记录，
  // 窗口就绪（did-finish-load）后经 ds-navigate-to 推送给渲染层
  static pendingSection = null;

  static show (section) {
    const window = AbstractWindow.singleton(DesktopSettingsWindow);
    if (typeof section === 'string' && section) {
      DesktopSettingsWindow.pendingSection = section;
      // 窗口已就绪立即推送；否则由 did-finish-load 兜底推送
      if (window.ready) {
        DesktopSettingsWindow.flushPendingSection();
      }
    }
    window.show();
  }

  /**
   * 把待跳转的分区推送给渲染层并清除记录。
   * 渲染层收到 ds-navigate-to 后切换到对应分区（见 desktop-settings.html）。
   */
  static flushPendingSection () {
    if (!DesktopSettingsWindow.pendingSection) return;
    const section = DesktopSettingsWindow.pendingSection;
    DesktopSettingsWindow.pendingSection = null;
    for (const w of AbstractWindow.getWindowsByClass(DesktopSettingsWindow)) {
      if (!w.window.isDestroyed() && w.ready) {
        w.window.webContents.send('ds-navigate-to', { section });
      }
    }
  }

  /**
   * 重载所有桌面设置窗口。设置窗口是单例且不会自动感知别处发生的
   * 语言切换（编辑器 / 引导页），重载使其渲染语言与配置保持同步。
   */
  static reloadAll () {
    for (const w of AbstractWindow.getWindowsByClass(DesktopSettingsWindow)) {
      if (!w.window.isDestroyed()) {
        w.reload();
      }
    }
  }
}

module.exports = DesktopSettingsWindow;
