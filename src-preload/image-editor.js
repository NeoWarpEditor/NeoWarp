const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('ImageEditorPreload', {
  getTheme: () => ipcRenderer.invoke('image-editor-get-theme'),
  themeApplied: (theme) => ipcRenderer.send('image-editor-theme-applied', theme),
  openFile: () => ipcRenderer.invoke('image-editor-open-file'),
  saveFile: (payload) => ipcRenderer.invoke('image-editor-save-file', payload),
  // 「导出到 Scratch 项目」：列出已打开的项目 / 导入图片 / 项目开关通知
  listProjects: () => ipcRenderer.invoke('image-editor-list-projects'),
  importToProject: (payload) => ipcRenderer.invoke('image-editor-import', payload),
  onProjectsChanged: (callback) => {
    ipcRenderer.on('image-editor-projects-changed', () => callback());
  },
  // 未保存修改：自动保存 / 读取恢复数据 / 清理恢复文件，以及主进程发起的关闭确认
  autosaveSave: (payload) => ipcRenderer.invoke('image-editor-autosave-save', payload),
  autosaveLoad: () => ipcRenderer.invoke('image-editor-autosave-load'),
  autosaveClear: () => ipcRenderer.invoke('image-editor-autosave-clear'),
  confirmClose: () => ipcRenderer.send('image-editor-confirm-close'),
  onRequestClose: (callback) => {
    ipcRenderer.on('image-editor-request-close', () => callback());
  },
  // 统一的 AI 模型配置存储（与 AI 助手、SOLO、扩展编辑器共用）
  getAiModelConfigs: () => ipcRenderer.invoke('ai-get-model-configs'),
  // 在图片编辑器内切换当前使用的模型（activeId），并写回统一存储
  saveAiModelConfigs: (payload) => ipcRenderer.invoke('ai-save-model-configs', payload),
  // tw-ai-proxy 转发协议的能力令牌（主进程按窗口来源签发）
  getAiProxyToken: (targets) => ipcRenderer.invoke('ai-get-proxy-token', {targets}),
  onAiModelConfigsChanged: (callback) => {
    ipcRenderer.on('ai-model-configs-changed', (event, data) => callback(data));
  },
  // section: 打开后直达的设置分区（'ai' = 桌面设置的 AI 模型页）
  openDesktopSettings: (section) => ipcRenderer.invoke('open-desktop-settings', section)
});
