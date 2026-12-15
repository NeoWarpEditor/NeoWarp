const {contextBridge, ipcRenderer} = require('electron');

let frameCallback = null;
let closeCallback = null;
let dimensionsCallback = null;

contextBridge.exposeInMainWorld('DetachedStagePreload', {
  onFrame: (callback) => {
    frameCallback = callback;
  },
  onClose: (callback) => {
    closeCallback = callback;
  },
  onDimensions: (callback) => {
    dimensionsCallback = callback;
  },
  // 舞台在分离窗口里实际占用的屏幕像素数；编辑器按这个尺寸出图
  sendFrameSize: (size) => {
    ipcRenderer.send('detached-stage-resize', size);
  },
  sendInput: (inputData) => {
    ipcRenderer.send('detached-stage-input', inputData);
  },
  ready: () => {
    ipcRenderer.send('detached-stage-ready');
  }
});

ipcRenderer.on('stage-frame', (event, frame) => {
  if (frameCallback) {
    frameCallback(frame);
  }
});

ipcRenderer.on('close-detached-stage', () => {
  if (closeCallback) {
    closeCallback();
  }
});

ipcRenderer.on('detached-stage-dimensions', (event, dimensions) => {
  if (dimensionsCallback) {
    dimensionsCallback(dimensions);
  }
});
