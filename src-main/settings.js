const fs = require('fs');
const path = require('path');
const {app} = require('electron');
const {writeFileAtomic} = require('./atomic-write-stream');

const PATH = path.resolve(app.getPath('userData'), 'tw_config.json');

/**
 * Migrates settings from before v1.9.0.
 * @param {unknown} legacyData
 * @returns {object}
 */
const migrateLegacyData = (legacyData) => {
  const options = {};
  if (typeof legacyData.locale === 'string') {
    options.locale = legacyData.locale;
  }
  if (legacyData.disable_update_checker === true) {
    options.updateChecker = 'never';
  }
  if (legacyData.bypass_cors === true) {
    options.bypassCORS = true;
  }
  if (legacyData.hardware_acceleration === false) {
    options.hardwareAcceleration = false;
  }
  if (legacyData.background_throttling === false) {
    options.backgroundThrottling = false;
  }
  if (typeof legacyData.last_accessed_directory === 'string') {
    options.lastDirectory = legacyData.last_accessed_directory;
  }
  return options;
};

class Settings {
  constructor () {
    try {
      const parsedFile = JSON.parse(fs.readFileSync(PATH, 'utf-8'));
      if (!parsedFile) throw new Error('data is null');

      if (parsedFile.v2) {
        this.data = parsedFile.v2;
      } else {
        this.data = migrateLegacyData(parsedFile);
      }
    } catch (e) {
      // File does not exist or is corrupted
      this.data = {};
    }
  }

  async save () {
    const serialized = {
      v2: this.data
    };
    await writeFileAtomic(PATH, JSON.stringify(serialized, null, 2));
  }

  /**
   * Tracks which manual data migration was most recently have been performed.
   */
  get dataVersion () {
    return this.data.dataVersion || 0;
  }
  set dataVersion (dataVersion) {
    this.data.dataVersion = dataVersion;
  }

  /**
   * Contains the version of the desktop app that was run previously.
   */
  get desktopVersion() {
    return this.data.desktopVersion || '0.0.0';
  }
  set desktopVersion (desktopVersion) {
    this.data.desktopVersion = desktopVersion;
  }

  /**
   * Contains the Electron version used by the version of the desktop app that was run previously.
   */
  get electronVersion() {
    return this.data.electronVersion || '0.0.0';
  }
  set electronVersion(electronVersion) {
    this.data.electronVersion = electronVersion;
  }

  get locale () {
    const locale = this.data.locale || 'en';
    // 引导页旧版本曾写入基础码 "zh"：l10n 与 scratch-gui 都只认 zh-cn/zh-tw，
    // 读取时统一归一化，保证已存在的 "zh" 配置也能加载到中文翻译
    return locale === 'zh' ? 'zh-cn' : locale;
  }
  set locale (locale) {
    this.data.locale = locale === 'zh' ? 'zh-cn' : (locale || 'en');
  }

  /**
   * 是否已保存过界面语言偏好（首次安装尚无该字段，引导页据此默认简体中文）。
   * @returns {boolean}
   */
  get localeConfigured () {
    return typeof this.data.locale === 'string' && this.data.locale.length > 0;
  }

  get updateChecker () {
    return this.data.updateChecker || 'stable';
  }
  set updateChecker (updateChecker) {
    this.data.updateChecker = updateChecker;
  }

  get crashDumps () {
    return this.data.crashDumps || 'none';
  }
  set crashDumps (crashDumps) {
    this.data.crashDumps = crashDumps;
  }

  // 全局 UI 主题：system（跟随系统/编辑器自身设置）、light、dark
  get uiTheme () {
    return this.data.uiTheme || 'system';
  }
  set uiTheme (uiTheme) {
    this.data.uiTheme = uiTheme;
  }

  // 编辑器顶部工具栏高度：normal（默认，3rem）/ narrow（2.25rem）
  // 只影响编辑器窗口的顶栏，不影响其它子窗口。
  get toolbarHeight () {
    // 「Windows 窗口样式」开启时顶栏兼作标题栏，高度必须与系统按钮
    // 覆盖层一致（窄档）；设置页在此期间也会锁定高度选项。
    if (process.platform === 'win32' && this.compactWindowStyle) return 'narrow';
    const value = this.data.toolbarHeight;
    return value === 'narrow' ? 'narrow' : 'normal';
  }
  set toolbarHeight (toolbarHeight) {
    this.data.toolbarHeight = toolbarHeight === 'narrow' ? 'narrow' : 'normal';
  }

  // Windows 紧凑窗口样式（桌面设置 → UI 设置，仅 Windows 提供）：
  // 开启后编辑器右上角的最小化/最大化/关闭按钮与顶部工具栏合并为同一行，
  // 同时顶部工具栏固定使用窄高度。只影响编辑器窗口的标题栏布局，
  // 不影响其它窗口，也不会改变任何窗口按钮/拖动/关闭行为本身。
  get compactWindowStyle () {
    // 默认开启；仅 Windows 提供该样式，其它平台始终视为关闭，
    // 避免默认值影响工具栏高度等关联设置。
    if (process.platform !== 'win32') return false;
    return this.data.compactWindowStyle !== false;
  }
  set compactWindowStyle (compactWindowStyle) {
    this.data.compactWindowStyle = compactWindowStyle === true;
  }

  get ignoredUpdate () {
    return this.data.ignoredUpdate || null;
  }
  set ignoredUpdate (ignoredUpdate) {
    this.data.ignoredUpdate = ignoredUpdate;
  }

  get ignoredUpdateUntil () {
    return this.data.ignoredUpdateUntil || 0;
  }
  set ignoredUpdateUntil (ignoredUpdateUntil) {
    this.data.ignoredUpdateUntil = ignoredUpdateUntil;
  }

  /**
   * Home page update capsule: the latest detected available update
   * ({version, url}) or null.
   */
  get availableUpdate () {
    return this.data.availableUpdate || null;
  }
  set availableUpdate (availableUpdate) {
    this.data.availableUpdate = availableUpdate;
  }

  get camera () {
    return this.data.camera || null;
  }
  set camera (camera) {
    this.data.camera = camera;
  }

  get microphone () {
    return this.data.microphone || null;
  }
  set microphone (microphone) {
    this.data.microphone = microphone;
  }

  /**
   * 允许项目 / 扩展脚本读取任意 http(s) 站点的跨域响应。
   * 这是一个高风险开关：打开后渲染层能拿到任何网站的响应体。实际生效点
   * 在 windows/project-running-window.js —— 只作用于项目窗口、只注入脚本可
   * 读取的资源类型，且带 Cookie（用户登录态）的请求一律不放行，避免被用来
   * 静默外传用户在各站点已登录的数据。
   */
  get bypassCORS () {
    return this.data.bypassCORS === true;
  }
  set bypassCORS (bypassCORS) {
    this.data.bypassCORS = bypassCORS === true;
  }

  get hardwareAcceleration () {
    return this.data.hardwareAcceleration !== false;
  }
  set hardwareAcceleration (hardwareAcceleration) {
    this.data.hardwareAcceleration = hardwareAcceleration;
  }

  get backgroundThrottling () {
    return this.data.backgroundThrottling !== false;
  }
  set backgroundThrottling (backgroundThrottling) {
    this.data.backgroundThrottling = backgroundThrottling;
  }

  get lastDirectory () {
    return this.data.lastDirectory || app.getPath('downloads');
  }
  set lastDirectory (lastDirectory) {
    this.data.lastDirectory = lastDirectory;
  }

  // AI 助手 / SOLO 的默认工作流：none（不使用）/ plan / spec / goal。
  // 仅决定新消息的默认选择；聊天里输入 / 仍可临时切换。
  get aiWorkflow () {
    const v = this.data.aiWorkflow;
    return v === 'plan' || v === 'spec' || v === 'goal' ? v : 'none';
  }
  set aiWorkflow (aiWorkflow) {
    this.data.aiWorkflow = aiWorkflow === 'plan' || aiWorkflow === 'spec' || aiWorkflow === 'goal'
      ? aiWorkflow
      : 'none';
  }

  // 工作流文档（plan.md / spec.md / tasks.md / checklist.md）的保存目录。
  // 空字符串表示不落盘，文档只保留在会话里。
  get aiWorkflowDocsDir () {
    return typeof this.data.aiWorkflowDocsDir === 'string' ? this.data.aiWorkflowDocsDir : '';
  }
  set aiWorkflowDocsDir (aiWorkflowDocsDir) {
    this.data.aiWorkflowDocsDir = typeof aiWorkflowDocsDir === 'string' ? aiWorkflowDocsDir : '';
  }

  get spellchecker () {
    return this.data.spellchecker !== false;
  }
  set spellchecker (spellchecker) {
    this.data.spellchecker = spellchecker;
  }

  get exitFullscreenOnEscape () {
    return this.data.exitFullscreenOnEscape !== false;
  }
  set exitFullscreenOnEscape(exitFullscreenOnEscape) {
    this.data.exitFullscreenOnEscape = exitFullscreenOnEscape;
  }

  get richPresence () {
    return this.data.richPresence === true;
  }
  set richPresence (richPresence) {
    this.data.richPresence = richPresence;
  }

  get codeAreaBackgroundImage () {
    return this.data.codeAreaBackgroundImage || null;
  }
  set codeAreaBackgroundImage (codeAreaBackgroundImage) {
    this.data.codeAreaBackgroundImage = codeAreaBackgroundImage;
  }

  get stageAreaBackgroundImage () {
    return this.data.stageAreaBackgroundImage || null;
  }
  set stageAreaBackgroundImage (stageAreaBackgroundImage) {
    this.data.stageAreaBackgroundImage = stageAreaBackgroundImage;
  }

  // NeoWarp: 编辑器标签栏右侧「源代码Beta」按钮显隐开关（编辑器设置模态框
  // → 外观）。默认显示，仅在用户显式保存过 false 后隐藏。
  get showSourceCodeButton () {
    return this.data.showSourceCodeButton !== false;
  }
  set showSourceCodeButton (showSourceCodeButton) {
    this.data.showSourceCodeButton = showSourceCodeButton === true;
  }

  get aiProviders () {
    return this.data.aiProviders || {};
  }
  set aiProviders (aiProviders) {
    this.data.aiProviders = aiProviders;
  }

  /**
   * 统一的 AI 模型配置列表（AI 助手 / SOLO / 扩展编辑器 / 桌面设置共用）。
   * 每项形状：{id, name, provider, model, apiKey, apiFormat, customEndpoint,
   * customModelId, customContextLimit, contextLimit, maxOutput, thinkingLevel}，
   * 与 AI 助手原有 savedConfigs 一致。
   */
  get aiModelConfigs () {
    return Array.isArray(this.data.aiModelConfigs) ? this.data.aiModelConfigs : [];
  }
  set aiModelConfigs (aiModelConfigs) {
    this.data.aiModelConfigs = Array.isArray(aiModelConfigs) ? aiModelConfigs : [];
  }

  /**
   * 生图扩散模型配置列表（桌面设置里以「扩散模型」添加，图片编辑器 AI 中按条开关）。
   * 每项形状：{id, name, provider, model, apiKey, apiFormat, customEndpoint,
   * customModelId, enabled}，与对话模型配置分开存储、互不影响。
   */
  get aiImageModelConfigs () {
    return Array.isArray(this.data.aiImageModelConfigs) ? this.data.aiImageModelConfigs : [];
  }
  set aiImageModelConfigs (aiImageModelConfigs) {
    this.data.aiImageModelConfigs = Array.isArray(aiImageModelConfigs) ? aiImageModelConfigs : [];
  }

  /**
   * 统一 AI 模型配置存储是否已被写入过。用于区分「旧版本首次迁移」
   * 与「用户主动删光了全部配置」，避免本地旧缓存把已删除的配置迁回来。
   */
  get aiModelConfigsInitialized () {
    return this.data.aiModelConfigsInitialized === true;
  }
  set aiModelConfigsInitialized (aiModelConfigsInitialized) {
    this.data.aiModelConfigsInitialized = aiModelConfigsInitialized === true;
  }

  /**
   * 当前激活的 AI 模型配置 id（所有 AI 界面共用同一激活项）。
   */
  get activeAiModelConfigId () {
    return this.data.activeAiModelConfigId || null;
  }
  set activeAiModelConfigId (activeAiModelConfigId) {
    this.data.activeAiModelConfigId = activeAiModelConfigId || null;
  }

  /**
   * 顶栏设备占用（CPU/内存）显示开关。默认关闭，仅在用户显式开启后显示。
   */
  get topBarDeviceStats () {
    return this.data.topBarDeviceStats === true;
  }
  set topBarDeviceStats (topBarDeviceStats) {
    this.data.topBarDeviceStats = topBarDeviceStats;
  }

  // NeoWarp: 编辑器右键菜单毛玻璃效果（桌面设置 → UI 设置）。
  // 开启后积木区右键菜单使用半透明背景 + backdrop-filter 模糊，
  // 由编辑器渲染层在 <html> 上写 data-ctx-menu-glass 属性驱动。
  // 默认开启，仅在用户显式保存过 false 后关闭。
  get contextMenuGlass () {
    return this.data.contextMenuGlass !== false;
  }
  set contextMenuGlass (contextMenuGlass) {
    this.data.contextMenuGlass = contextMenuGlass === true;
  }

  // NeoWarp: 关闭主页时最小化到系统托盘（桌面设置 → UI 设置）。
  // 开启后关闭主页窗口仅隐藏到托盘，其它窗口保持不变，应用继续运行；
  // 可通过托盘菜单重新显示主页或退出 NeoWarp。默认关闭。
  get closeHomeToTray () {
    return this.data.closeHomeToTray === true;
  }
  set closeHomeToTray (closeHomeToTray) {
    this.data.closeHomeToTray = closeHomeToTray === true;
  }

  // 默认文件关联（sb3/viewsb3/np1/npnp 自动关联、不自动关联 js）已初始化版本
  get fileAssociationsAutoVersion () {
    return this.data.fileAssociationsAutoVersion || 0;
  }
  set fileAssociationsAutoVersion (fileAssociationsAutoVersion) {
    this.data.fileAssociationsAutoVersion = fileAssociationsAutoVersion || 0;
  }

  get lastUpdateCheckDate () {
    return this.data.lastUpdateCheckDate || null;
  }
  set lastUpdateCheckDate (lastUpdateCheckDate) {
    this.data.lastUpdateCheckDate = lastUpdateCheckDate;
  }

  /**
   * 主页自定义 Logo：null 表示默认；以 data:image 开头时视为图片，
   * 否则视为自定义 HTML 片段。
   */
  get homeLogo () {
    return this.data.homeLogo || null;
  }
  set homeLogo (homeLogo) {
    this.data.homeLogo = homeLogo;
  }

  /**
   * 主页标题文字：null 表示默认的 "NeoWarp"。
   */
  get homeLogoText () {
    return this.data.homeLogoText || null;
  }
  set homeLogoText (homeLogoText) {
    this.data.homeLogoText = homeLogoText;
  }

  /**
   * 主页自定义背景图：null 表示默认的环境光背景；
   * 以 data:image 开头时视为图片，主页按钮随之切换为液态玻璃效果。
   */
  get homeBackground () {
    return this.data.homeBackground || null;
  }
  set homeBackground (homeBackground) {
    this.data.homeBackground = homeBackground;
  }

  /**
   * 最近打开的本地项目（Scratch 工程与 .js 扩展工程）。
   */
  get recentProjects () {
    return Array.isArray(this.data.recentProjects) ? this.data.recentProjects : [];
  }
  set recentProjects (recentProjects) {
    this.data.recentProjects = recentProjects;
  }

  /**
   * 是否在主页显示"最近项目"。
   */
  get showRecentProjects () {
    return this.data.showRecentProjects !== false;
  }
  set showRecentProjects (showRecentProjects) {
    this.data.showRecentProjects = showRecentProjects === true;
  }

  /**
   * 已完成安装引导的版本（用于判断是否需要展示引导页）。
   * 未设置或低于当前目标版本时，启动时展示引导；完成后写入当前版本。
   */
  get onboardingCompletedVersion () {
    return this.data.onboardingCompletedVersion || '';
  }
  set onboardingCompletedVersion (version) {
    this.data.onboardingCompletedVersion = version || '';
  }
}

module.exports = new Settings();
