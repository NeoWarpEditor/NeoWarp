/**
 * SOLO 舞台画面流的纯策略函数（无 DOM / 无 React / 无 IPC）。
 *
 * desktop-hoc.jsx 里的流循环和回归测试 scripts/test-solo-stage-stream.js
 * 共用这一份逻辑，保证「脏检查、自适应出帧间隔、出图分辨率」的行为
 * 被测试钉住，不被后续改动悄悄破坏。
 */

// 整体节奏：
// - 舞台窗口可见：按显示区设备像素出图，最快 10fps，最慢 4fps 自适应
//   （出图耗时 × 3.5 决定下一帧间隔，与分离舞台的同一套思路）；
// - 只剩聊天页预览：固定 ~2fps，按舞台原生分辨率出图；
// - 画面没重绘（stageDrawCount 没变）且分辨率没变：完全不出帧。
const SOLO_STREAM_POLICY = Object.freeze({
  // 舞台窗口可见时的出帧间隔下限（最快约 10fps）
  MIN_INTERVAL_MS: 100,
  // 出帧间隔上限（最慢约 4fps；再慢画面会有明显跳变）
  MAX_INTERVAL_MS: 250,
  // 自适应系数：出图（readPixels + PNG 编码）耗时 × 该系数 = 下一帧间隔，
  // 让出图在每轮周期里占比不到三成，慢机器自动降帧率而不是拖慢 VM
  CAPTURE_COST_FACTOR: 3.5,
  // 预览模式（没有可见的舞台窗口）的固定出帧间隔（约 2fps）
  PREVIEW_INTERVAL_MS: 500,
  // 出图单边像素上限：1280×960 已覆盖常见 DPR 下的舞台窗口，
  // 再大会让隐藏宿主进程的 PNG 编码明显挤占 VM 步进
  MAX_FRAME_SIDE_PX: 1280
});

const DEFAULT_NATIVE_SIZE = [480, 360];

// 取整到偶数并夹在 [min, max]：偶数边长避免某些编码器/缩放路径的奇数尺寸分支
const evenClamp = (value, min, max) => {
  let v = Math.min(Math.max(Math.round(value), min), max);
  if (v % 2 === 1) v -= 1;
  return Math.max(min, v);
};

/**
 * 计算这一帧的出图像素尺寸。
 *
 * @param {number[]|null} nativeSize 舞台原生尺寸 [w, h]（renderer.getNativeSize()）；
 *   空值按默认 480×360
 * @param {{width: number, height: number}|null} deviceArea 舞台窗口显示区
 *   （画布部分）的设备像素尺寸；null 表示没有可见的舞台窗口（预览模式）
 * @returns {{width: number, height: number}} 出图尺寸，始终保持舞台比例
 */
const computeSoloFrameTarget = (nativeSize, deviceArea) => {
  const nativeW = nativeSize && nativeSize[0] > 0 ? nativeSize[0] : DEFAULT_NATIVE_SIZE[0];
  const nativeH = nativeSize && nativeSize[1] > 0 ? nativeSize[1] : DEFAULT_NATIVE_SIZE[1];
  let scale = 1;
  if (deviceArea && deviceArea.width > 0 && deviceArea.height > 0) {
    // 在显示区里等比放下：不会因为窗口比例和舞台不同而拉伸
    scale = Math.min(deviceArea.width / nativeW, deviceArea.height / nativeH);
  }
  // 分辨率上限：按长边收敛，保持比例
  if (scale * nativeW > SOLO_STREAM_POLICY.MAX_FRAME_SIDE_PX ||
      scale * nativeH > SOLO_STREAM_POLICY.MAX_FRAME_SIDE_PX) {
    scale = SOLO_STREAM_POLICY.MAX_FRAME_SIDE_PX / Math.max(nativeW, nativeH);
  }
  return {
    width: evenClamp(nativeW * scale, 2, SOLO_STREAM_POLICY.MAX_FRAME_SIDE_PX),
    height: evenClamp(nativeH * scale, 2, SOLO_STREAM_POLICY.MAX_FRAME_SIDE_PX)
  };
};

/**
 * 这一轮 tick 要不要重新出图。
 *
 * @param {object} state
 * @param {boolean} state.forced 外部要求立刻出一帧（舞台窗口刚打开/重新可见）
 * @param {boolean} state.hasLast 已有上一帧的记录
 * @param {boolean} state.keyMatches 上一帧的分辨率与当前目标一致
 * @param {boolean} state.drawsChanged 舞台重绘计数变了（画面内容有变化）
 * @param {boolean} state.rendererDirty 渲染器有待重绘的内容（VM 停着也可能置脏）
 * @returns {boolean}
 */
const shouldCaptureSoloFrame = (state) => {
  if (!state) return false;
  if (state.forced) return true;
  if (!state.hasLast) return true;
  if (!state.keyMatches) return true;
  if (state.drawsChanged) return true;
  return state.rendererDirty === true;
};

/**
 * 下一轮 tick 的调度间隔。
 *
 * @param {number|null} averageCaptureMs 最近几次出图（含编码）耗时的滑动平均
 * @param {boolean} previewOnly 没有可见舞台窗口，只喂聊天页预览
 * @returns {number} 毫秒
 */
const nextSoloInterval = (averageCaptureMs, previewOnly) => {
  if (previewOnly) return SOLO_STREAM_POLICY.PREVIEW_INTERVAL_MS;
  const desired = (typeof averageCaptureMs === 'number' && averageCaptureMs > 0
    ? averageCaptureMs : 0) * SOLO_STREAM_POLICY.CAPTURE_COST_FACTOR;
  return Math.min(SOLO_STREAM_POLICY.MAX_INTERVAL_MS,
    Math.max(SOLO_STREAM_POLICY.MIN_INTERVAL_MS, desired));
};

export {
  SOLO_STREAM_POLICY,
  computeSoloFrameTarget,
  shouldCaptureSoloFrame,
  nextSoloInterval
};
