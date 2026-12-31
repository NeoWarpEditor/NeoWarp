import React from 'react';
import {connect} from 'react-redux';
import PropTypes from 'prop-types';
import {
  openLoadingProject,
  closeLoadingProject,
  openInvalidProjectModal
} from 'scratch-gui/src/reducers/modals';
import {
  requestProjectUpload,
  setProjectId,
  defaultProjectId,
  onFetchedProjectData,
  onLoadedProject,
  requestNewProject,
  LoadingState
} from 'scratch-gui/src/reducers/project-state';
import {
  setFileHandle,
  setUsername,
  setProjectError
} from 'scratch-gui/src/reducers/tw';
import {setProjectChanged, setProjectUnchanged} from 'scratch-gui/src/reducers/project-changed';
import {
  setViewOnly,
  setFullScreen
} from 'scratch-gui/src/reducers/mode';
import {setTheme} from 'scratch-gui/src/reducers/theme';
import {BLOCKS_CUSTOM} from 'scratch-gui/src/lib/themes';
import {detectTheme} from 'scratch-gui/src/lib/themes/themePersistance';
import {getAutoAddExtensions, addMyExtension, updateMyExtension, getMyExtensionById, generateId} from 'scratch-gui/src/lib/tw-my-extensions';
import {manuallyTrustExtension} from 'scratch-gui/src/containers/tw-security-manager.jsx';
import {WrappedFileHandle} from './filesystem-api.js';
import {
  computeSoloFrameTarget,
  shouldCaptureSoloFrame,
  nextSoloInterval
} from './solo-stream-policy.js';
import {setStrings} from '../prompt/prompt.js';
import {showEncryptedSaveDialog, showPasswordDialog, setStrings as setEncryptedSaveStrings} from '../encrypted-save-dialog/encrypted-save-dialog.js';
import JSZip from '@turbowarp/jszip';
import sb3 from 'scratch-vm/src/serialization/sb3';
import StageLayering from 'scratch-vm/src/engine/stage-layering';
import Runtime from 'scratch-vm/src/engine/runtime';
import AddonHooks from 'scratch-gui/src/addons/hooks';
import {
  captureProjectState,
  recordAIChange,
  getAIChangeStatus,
  dropAIChanges,
  undoAIChanges
} from './ai-undo-journal.js';
// 协作权限的语义判定与主进程共用：服务端会在广播前检查，这里在真正写入
// 本机 VM 之前再核对一次本地工程状态。
import {evaluateProjectUpdate} from '../../../src-main/collaboration-project-policy';

let mountedOnce = false;
let isStageDetached = false;
let frameStreamingActive = false;
let frameAnimationId = null;
// 分离舞台里舞台实际占用的屏幕像素数；还没收到时，按编辑器舞台画布现有的像素数出图
let stageFrameTarget = null;
// 单帧画面的最大边长（像素），与主进程 src-main/windows/editor.js 里的上限一致
const MAX_STAGE_FRAME_SIDE = 4096;
let aiListenersRegistered = false;
// SOLO：后台编辑器把舞台画面流转发给 SOLO 窗口的开关（独立于 detach 舞台）
let soloStreamActive = false;
let soloStreamTimer = null;

/**
 * 初始工程加载完成信号（成功/失败/取消都算结束）：主进程在收到信号前
 * 不派发读工程请求、AI 工具与导出保存，避免读到/改到加载中的空 VM。
 * 加载失败时带上 {failed: true, error}：主进程据此拒绝保存和 AI 的修改，
 * 否则 VM 里的默认/空工程会被写回用户的源文件。
 */
const notifyProjectLoadComplete = (detail) => {
  if (typeof EditorPreload.sendProjectLoadComplete === 'function') {
    EditorPreload.sendProjectLoadComplete(detail);
  }
};

/**
 * @param {string} filename
 * @returns {string}
 */
const getDefaultProjectTitle = (filename) => {
  const match = filename.match(/([^/\\]+)\.(?:sb[2|3]?|np1|npnp|viewsb3)$/);
  if (!match) return filename;
  return match[1];
};

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return hash;
}

// NeoWarp: Collaboration — a project's JSON only references costumes, backdrops
// and sounds by md5. A peer that loads that JSON cannot resolve the host's
// uploaded assets (they are not on the public asset CDN), so every asset shows
// up empty. Collaborators therefore exchange payloads in two tiers:
// - 'sb3': the full archive, embedding every asset, base64-encoded inside the
//   existing JSON message. Used when assets change and when a peer joins.
// - 'json': a plain project snapshot, no zip and no base64. Used for ordinary
//   edits (code, position, monitors…): every referenced asset has already
//   traveled to the room earlier, so peers resolve them from assets loaded
//   locally (tracked by the asset fingerprint below). This keeps per-edit
//   payloads at a few KB instead of MBs and removes the whole
//   zip + base64 + IPC round-trip from the editing hot path.
const COLLAB_PROJECT_FORMAT = 'sb3';
const COLLAB_JSON_FORMAT = 'json';

const arrayBufferToBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

const base64ToArrayBuffer = (base64) => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
};

// md5 asset ids (hex) referenced by a serialized project: costume/backdrop,
// sound and sb2 text-layer entries. Returns null when the JSON cannot be
// walked safely, so callers fall back to the conservative full-archive path.
const collabCollectAssetIds = projectJSON => {
  const ids = {};
  let count = 0;
  try {
    for (const target of (projectJSON && projectJSON.targets) || []) {
      if (!target) continue;
      const items = (target.costumes || []).concat(target.sounds || []);
      for (const asset of items) {
        if (!asset) continue;
        if (asset.assetId) {
          ids[asset.assetId] = true;
          count++;
        } else if (typeof asset.md5 === 'string' && asset.md5) {
          ids[asset.md5.split('.')[0]] = true;
          count++;
        }
        if (typeof asset.textLayerMD5 === 'string' && asset.textLayerMD5) {
          ids[asset.textLayerMD5.split('.')[0]] = true;
          count++;
        }
      }
    }
  } catch (e) {
    return null;
  }
  return count > 0 ? ids : {};
};

// True when the fingerprint (assets known to have traveled to the room) covers
// every asset the project snapshot references.
const collabAssetIdsCovered = (fingerprint, jsonIds) => {
  if (!fingerprint || !jsonIds) return false;
  for (const id of Object.keys(jsonIds)) {
    if (!Object.prototype.hasOwnProperty.call(fingerprint, id)) return false;
  }
  return true;
};

const collabMergeAssetIds = (fingerprint, jsonIds) => {
  if (!jsonIds) return fingerprint || null;
  const merged = Object.assign({}, fingerprint || {});
  for (const id of Object.keys(jsonIds)) merged[id] = true;
  return merged;
};

// A plain JSON snapshot can only be applied incrementally when nothing that
// forces a full reload changed since the last payload. The receiver decides
// via collabBuildApplyPlan; this mirrors those conditions on the sender, so a
// change that would degrade into a bare-JSON full reload (which cannot carry
// assets) is sent as a full archive instead.
const collabStageCompatibleForJSON = (lastProject, currentProject) => {
  if (!lastProject || !currentProject) return false;
  const stageOf = project => (project.targets || []).find(target => target && target.isStage);
  const lastStage = stageOf(lastProject);
  const currentStage = stageOf(currentProject);
  if (!lastStage || !currentStage) return false;
  const structural = stageJson => {
    const copy = collabNormalizeTarget(stageJson, true);
    delete copy.variables;
    delete copy.lists;
    delete copy.broadcasts;
    return collabStableStringify(copy);
  };
  if (structural(lastStage) !== structural(currentStage)) return false;
  const equal = key => collabStableStringify(currentProject[key] || null) ===
    collabStableStringify(lastProject[key] || null);
  return equal('extensionURLs') && equal('customFonts') && equal('extensionStorage');
};

// ===== Collaboration: incremental project sync helpers =====
//
// Remote updates used to be applied with vm.loadProject(), which tears down
// and rebuilds every target: the whole editor visibly "reloads", all running
// scripts stop and the editing target resets on every single edit any peer
// makes. Instead, received projects are diffed against the local state and
// applied per sprite: only changed sprites are rebuilt in place, pure
// position/pose changes are merged onto the live target, monitors are synced
// through the runtime's monitor API, and a full reload remains only for
// stage-level/global changes. When a rebuild of the script workspace is
// needed, it is deferred while the user is dragging or editing a field, so
// remote updates land without visible flashes and without interrupting.

// Target fields that change while scripts run (dragging on stage, switching
// costume tabs, volume). They are synced, but must not be treated as a
// structural edit that requires rebuilding the target.
const COLLAB_SPRITE_RUNTIME_PROPS = [
  'x', 'y', 'size', 'direction', 'visible', 'draggable',
  'rotationStyle', 'currentCostume', 'volume'
];

const collabStableStringify = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(collabStableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${collabStableStringify(value[key])}`).join(',')}}`;
};

// Strip runtime-only data from sb3 target JSON: variable/list values are
// written by running scripts all the time and are not part of a structural
// edit, so they must not make two structurally identical sprites differ.
const collabNormalizeTarget = (targetJson, isStage) => {
  const normalized = JSON.parse(collabStableStringify(targetJson));
  const stripValues = record => {
    const copy = {};
    for (const id of Object.keys(record || {})) {
      const entry = record[id];
      // [name, value, ...flags] — keep the name and flags, drop the value
      copy[id] = Array.isArray(entry) ? entry.slice(0, 1).concat(entry.slice(2)) : entry;
    }
    return copy;
  };
  normalized.variables = stripValues(normalized.variables);
  normalized.lists = stripValues(normalized.lists);
  if (isStage) {
    // Stage fields scripts mutate while running (tempo, video settings…)
    for (const key of ['tempo', 'videoState', 'videoTransparency', 'textToSpeechLanguage', 'volume']) {
      delete normalized[key];
    }
  }
  return normalized;
};

const collabSpritesEqual = (localJson, remoteJson) =>
  collabStableStringify(collabNormalizeTarget(localJson, localJson.isStage)) ===
  collabStableStringify(collabNormalizeTarget(remoteJson, remoteJson.isStage));

// True when the two sprites differ only in runtime props (drag, costume tab,
// volume…): those can be merged onto the live target without rebuilding it.
const collabSpriteRuntimePropsOnly = (localJson, remoteJson) => {
  const stripProps = json => {
    const copy = collabNormalizeTarget(json, json.isStage);
    for (const prop of COLLAB_SPRITE_RUNTIME_PROPS) delete copy[prop];
    return copy;
  };
  if (collabStableStringify(stripProps(localJson)) !== collabStableStringify(stripProps(remoteJson))) {
    return false;
  }
  return COLLAB_SPRITE_RUNTIME_PROPS.some(prop =>
    JSON.stringify(localJson[prop]) !== JSON.stringify(remoteJson[prop]));
};

// Monitors diff. Every serialized monitor field maps onto a MonitorRecord
// property, so monitor differences never require a full project reload; this
// returns the per-record operations to apply to the runtime monitor state.
// The serialized `value` is a placeholder, so it is ignored when comparing.
const collabMonitorRecordShape = record => {
  const copy = {...record};
  delete copy.value;
  return copy;
};

const collabMonitorChanges = (localMonitors, remoteMonitors) => {
  const localById = new Map((localMonitors || []).map(record => [record.id, record]));
  const remoteById = new Map((remoteMonitors || []).map(record => [record.id, record]));
  const additions = [];
  const updates = [];
  const deletions = [];
  for (const [id, remote] of remoteById) {
    const local = localById.get(id);
    if (!local) {
      additions.push(remote);
      continue;
    }
    if (collabStableStringify(collabMonitorRecordShape(local)) !==
        collabStableStringify(collabMonitorRecordShape(remote))) {
      updates.push(remote);
    }
  }
  for (const [id] of localById) {
    if (!remoteById.has(id)) deletions.push(id);
  }
  return {additions, updates, deletions};
};

// Stage structural diff. Peers create variables, lists and broadcast messages
// all the time while editing; when that is the ONLY stage change it is applied
// in place: {additions, deletions}. Any other stage change (backdrops, stage
// blocks, comments, renames, cloud variable removal…) needs a full reload and
// returns null.
const collabStageChanges = (localStageJson, remoteStageJson) => {
  // Any difference outside the variable records cannot be applied in place
  const stripVariables = stageJson => {
    const copy = collabNormalizeTarget(stageJson, true);
    delete copy.variables;
    delete copy.lists;
    delete copy.broadcasts;
    return copy;
  };
  if (collabStableStringify(stripVariables(localStageJson)) !==
      collabStableStringify(stripVariables(remoteStageJson))) {
    return null;
  }
  const kinds = [
    ['variables', ''],
    ['lists', 'list'],
    ['broadcasts', 'broadcast_msg']
  ];
  const additions = [];
  const deletions = [];
  for (const [field, type] of kinds) {
    const localRecord = localStageJson[field] || {};
    const remoteRecord = remoteStageJson[field] || {};
    for (const id of Object.keys(remoteRecord)) {
      const entry = remoteRecord[id];
      if (Object.prototype.hasOwnProperty.call(localRecord, id)) {
        const localEntry = Array.isArray(localRecord[id])
          ? localRecord[id].slice(0, 1).concat(localRecord[id].slice(2))
          : localRecord[id];
        const remoteEntry = Array.isArray(entry) ? entry.slice(0, 1).concat(entry.slice(2)) : entry;
        if (JSON.stringify(localEntry) !== JSON.stringify(remoteEntry)) return null; // renamed
      } else {
        additions.push({
          id,
          field,
          name: Array.isArray(entry) ? entry[0] : entry,
          type,
          isCloud: Array.isArray(entry) && entry[2] === true
        });
      }
    }
    for (const id of Object.keys(localRecord)) {
      if (Object.prototype.hasOwnProperty.call(remoteRecord, id)) continue;
      const entry = localRecord[id];
      if (field === 'variables' && Array.isArray(entry) && entry[2] === true) {
        // Cloud variable bookkeeping lives in the runtime; don't remove here
        return null;
      }
      deletions.push({id, field});
    }
  }
  return {additions, deletions};
};

const handleClickAddonSettings = (search) => {
  EditorPreload.openAddonSettings(typeof search === 'string' ? search : null);
};

const handleClickNewWindow = () => {
  EditorPreload.openNewWindow();
};

const handleClickPackager = () => {
  EditorPreload.openPackager();
};

const handleClickDesktopSettings = () => {
  EditorPreload.openDesktopSettings();
};

const handleClickPrivacy = () => {
  EditorPreload.openPrivacy();
};

const handleClickAbout = () => {
  EditorPreload.openAbout();
};

const handleClickContact = () => {
  EditorPreload.openContact();
};

const handleClickAI = () => {
  EditorPreload.openAI();
};

const handleClickTodoList = () => {
  EditorPreload.openTodoList();
};

const handleClickProjectAnalysis = () => {
  EditorPreload.openProjectAnalysis();
};

const handleClickMobilePreview = () => {
  EditorPreload.openMobilePreview();
};

const handleClickHandoff = () => {
  EditorPreload.openHandoff();
};

const handleClickSourceCode = () => {
  window.open('https://github.com/NeoWarpEditor/NeoWarp');
};

const handleClickFeedback = () => {
  window.open('https://github.com/NeoWarpEditor/NeoWarp/issues');
};

const handleDetachStage = (vm) => {
  let stageWidth = 480;
  let stageHeight = 360;
  try {
    if (vm && vm.runtime && vm.runtime.renderer) {
      const nativeSize = vm.runtime.renderer.getNativeSize();
      stageWidth = nativeSize[0] || stageWidth;
      stageHeight = nativeSize[1] || stageHeight;
    }
  } catch (e) {
    // ignore - fall back to defaults
  }
  EditorPreload.detachStage(stageWidth, stageHeight);
};

const handleReattachStage = () => {
  EditorPreload.reattachStage();
};

const handleClickCollaborationHost = () => {
  EditorPreload.openCollaborationHost();
};

const handleClickCollaborationJoin = () => {
  EditorPreload.openCollaborationJoin();
};

const handleClickCollaborationChat = () => {
  EditorPreload.openCollaborationChat();
};

const handleClickEndCollaboration = () => {
  EditorPreload.endCollaboration();
};

const handleClickLeaveCollaboration = () => {
  EditorPreload.leaveCollaboration();
};

/**
 * 分离舞台这一帧应有的像素数：舞台在分离窗口里占用的屏幕像素数。
 *
 * 还没有收到分离窗口的尺寸时返回 null，此时按编辑器画布现有的像素数出图。
 * 目标尺寸的宽高比必须与舞台一致，否则画面会被拉伸变形；对不上时同样返回 null，
 * 分离窗口会根据帧里附带的舞台尺寸纠正布局，之后就能按目标尺寸出图。
 *
 * @param {object} renderer scratch-render 的渲染器
 * @returns {?{width: number, height: number}}
 */
const getStageFrameSize = (renderer) => {
  const target = stageFrameTarget;
  if (!(target && target.width > 0 && target.height > 0)) return null;
  const width = Math.min(Math.round(target.width), MAX_STAGE_FRAME_SIDE);
  const height = Math.min(Math.round(target.height), MAX_STAGE_FRAME_SIDE);
  const aspect = renderer.canvas.width / renderer.canvas.height;
  if (Math.abs(width / height - aspect) >= aspect * 0.005) return null;
  return {width, height};
};

// 为分离舞台 / SOLO 出帧准备的离屏缓冲区，按 renderer 分槽缓存（SOLO 的隐藏
// 编辑器和主编辑器的分离舞台可能同时出帧，单槽缓存会让两者互相挤掉对方）；
// 尺寸变化时重新分配
const stageFrameBuffers = new Map();

/**
 * 能否把舞台画到离屏缓冲区。这要用到 scratch-render 的几个内部成员；如果将来它的
 * 内部结构变了，这里会返回 false，出帧改走只用公开接口的后备方式。
 *
 * @param {object} renderer scratch-render 的渲染器
 * @returns {boolean}
 */
const canRenderStageOffscreen = (renderer) => {
  const api = renderer.exports;
  return Boolean(api && api.twgl && api.ShaderManager && api.ShaderManager.DRAW_MODE &&
    typeof renderer._doExitDrawRegion === 'function' &&
    typeof renderer._drawThese === 'function' &&
    Array.isArray(renderer._drawList) &&
    renderer._projection &&
    Array.isArray(renderer._backgroundColor4f));
};

const releaseStageFrameBuffer = (renderer) => {
  const entry = stageFrameBuffers.get(renderer);
  if (!entry) return;
  entry.gl.deleteFramebuffer(entry.info.framebuffer);
  entry.gl.deleteTexture(entry.info.attachments[0]);
  stageFrameBuffers.delete(renderer);
};

// 复用的像素读回缓冲。两个出帧方（分离舞台的 IPC、SOLO 的 PNG 编码）都只在
// 同步路径上立即消费、不持有引用，因此可以按尺寸复用，避免每帧几 MB 的分配。
// 约定：captureStageFrame* 返回的 pixels 只在下一次出图之前有效。
let stageFramePixels = null;
const acquireStageFramePixels = (width, height) => {
  if (!stageFramePixels || stageFramePixels.length !== width * height * 4) {
    stageFramePixels = new Uint8Array(width * height * 4);
  }
  return stageFramePixels;
};

const getStageFrameBuffer = (renderer, width, height) => {
  const entry = stageFrameBuffers.get(renderer);
  if (entry && (entry.width !== width || entry.height !== height)) {
    releaseStageFrameBuffer(renderer);
  }
  if (!stageFrameBuffers.has(renderer)) {
    const gl = renderer.gl;
    const info = renderer.exports.twgl.createFramebufferInfo(gl, [{
      format: gl.RGBA,
      type: gl.UNSIGNED_BYTE,
      min: gl.NEAREST,
      mag: gl.NEAREST,
      wrap: gl.CLAMP_TO_EDGE
    }], width, height);
    stageFrameBuffers.set(renderer, {gl, info, width, height});
  }
  return stageFrameBuffers.get(renderer).info;
};

/**
 * 把舞台画到离屏缓冲区并读回像素，编辑器自己的画布不受影响。
 * 绘制步骤与 RenderWebGL.draw() 相同，只是绘制目标不同。
 *
 * @param {object} vm
 * @param {{width: number, height: number}} size 这一帧的像素数
 * @returns {?object} {width, height, pixels, stageWidth, stageHeight}
 */
const captureStageFrameOffscreen = (vm, size, options) => {
  const renderer = vm.runtime.renderer;
  const gl = renderer.gl;
  const background = renderer._backgroundColor4f;
  const framebuffer = getStageFrameBuffer(renderer, size.width, size.height).framebuffer;
  try {
    renderer._doExitDrawRegion();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.viewport(0, 0, size.width, size.height);
    gl.clearColor(background[0], background[1], background[2], background[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
    renderer._drawThese(renderer._drawList, renderer.exports.ShaderManager.DRAW_MODE.default, renderer._projection, {
      framebufferWidth: size.width,
      framebufferHeight: size.height,
      skipPrivateSkins: !!(options && options.skipPrivateSkins)
    });
    const pixels = acquireStageFramePixels(size.width, size.height);
    gl.readPixels(0, 0, size.width, size.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const nativeSize = renderer.getNativeSize();
    return {
      width: size.width,
      height: size.height,
      pixels,
      stageWidth: nativeSize[0],
      stageHeight: nativeSize[1]
    };
  } finally {
    // 把绘制目标换回编辑器自己的画布
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, renderer.canvas.width, renderer.canvas.height);
  }
};

/**
 * 后备的出图方式：只用渲染器的公开接口。
 *
 * 把画布的像素数临时改成目标尺寸，重绘并读回，再立刻改回去。整个过程在一次同步调用里
 * 完成，中间状态不会被显示。每帧都要重新分配绘图缓冲区，明显慢于离屏方式，
 * 所以只在离屏方式不可用时使用。
 *
 * 这里不调用 renderer.resize()：它会连带调整画笔图层的分辨率，把已有的画笔内容反复
 * 重采样，而这里只需要改变画布的像素数。
 *
 * @param {object} vm
 * @param {{width: number, height: number}} size 这一帧的像素数
 * @returns {?object} {width, height, pixels, stageWidth, stageHeight}
 */
const captureStageFrameViaCanvas = (vm, size) => {
  const renderer = vm.runtime.renderer;
  const gl = renderer.gl;
  const canvas = renderer.canvas;
  const originalWidth = canvas.width;
  const originalHeight = canvas.height;
  const resize = size.width !== originalWidth || size.height !== originalHeight;
  try {
    if (resize) {
      canvas.width = size.width;
      canvas.height = size.height;
    }
    renderer.dirty = true;
    renderer.draw();
    const pixels = new Uint8Array(size.width * size.height * 4);
    gl.readPixels(0, 0, size.width, size.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const nativeSize = renderer.getNativeSize();
    return {
      width: size.width,
      height: size.height,
      pixels,
      stageWidth: nativeSize[0],
      stageHeight: nativeSize[1]
    };
  } finally {
    if (resize) {
      canvas.width = originalWidth;
      canvas.height = originalHeight;
      renderer.dirty = true;
      renderer.draw();
    }
  }
};

/**
 * 渲染一帧舞台画面并读回像素，供分离舞台窗口显示。
 *
 * scratch-render 只会把舞台画到它自己的画布上，而画布的像素数取决于舞台在编辑器里的
 * 显示大小，直接截图的话分辨率跟不上分离窗口，所以这里按分离窗口的尺寸另外渲染一帧。
 *
 * pixels 是 RGBA，第一行对应画面最底部（WebGL readPixels 的行序）。舞台背景是不透明的，
 * 所以这些像素不需要做透明度换算，可以直接交给 2D 画布显示。
 *
 * @param {object} vm
 * @returns {?object} {width, height, pixels, stageWidth, stageHeight}
 */
const captureStageFrame = (vm) => {
  const renderer = vm && vm.runtime && vm.runtime.renderer;
  if (!renderer || typeof renderer.draw !== 'function') return null;
  const gl = renderer.gl;
  const canvas = renderer.canvas;
  if (!gl || !canvas || canvas.width < 1 || canvas.height < 1) return null;

  const size = getStageFrameSize(renderer) || {width: canvas.width, height: canvas.height};
  if (canRenderStageOffscreen(renderer)) {
    return captureStageFrameOffscreen(vm, size);
  }
  return captureStageFrameViaCanvas(vm, size);
};

/**
 * 观察舞台是否被重新绘制过。虚拟机每次因为画面有变化而重绘舞台时都会调用
 * renderer.draw()，这里给它计数，出帧时据此判断要不要重新出图。
 */
let drawCountRenderer = null;
let stageDrawCount = 0;

const trackStageDraws = (renderer) => {
  if (drawCountRenderer === renderer) return;
  stopTrackingStageDraws();
  const originalDraw = renderer.draw;
  renderer.draw = function () {
    // 画面没有变化时 draw() 会直接返回，不算一次重绘
    const shouldDraw = this.dirty;
    const result = originalDraw.apply(this, arguments);
    if (shouldDraw) stageDrawCount++;
    return result;
  };
  drawCountRenderer = renderer;
};

// 撤销计数，让 renderer.draw 恢复为原型上的方法
const stopTrackingStageDraws = () => {
  if (!drawCountRenderer) return;
  delete drawCountRenderer.draw;
  drawCountRenderer = null;
};

// 分离舞台相邻两次出图的最短间隔：最快约每秒 30 帧，最慢不低于每秒 10 帧
const STAGE_FRAME_MIN_INTERVAL = 33;
const STAGE_FRAME_MAX_INTERVAL = 100;
// 出图（主要是把像素从显卡读回内存）要占用编辑器的主线程，画面越大越慢。
// 让出图在每轮出图周期里占的时间不到三成，与旧做法相当；读回较慢的机器上会自动降低出帧频率，
// 而不是拖慢编辑器本身
const STAGE_FRAME_INTERVAL_FACTOR = 3.5;

const startFrameStreaming = (vm) => {
  if (frameStreamingActive) return;
  frameStreamingActive = true;

  let lastFrame = null; // 上一帧发出时对应的显示尺寸、时间和舞台重绘次数
  let errorReported = false;
  let averageCaptureTime = null; // 最近几次出图耗时的平均值
  const streamFrame = () => {
    if (!frameStreamingActive || !isStageDetached) return;
    const started = Date.now();
    try {
      const renderer = vm.runtime && vm.runtime.renderer;
      if (renderer && typeof renderer.draw === 'function') {
        trackStageDraws(renderer);
      }
      const targetKey = stageFrameTarget ? `${stageFrameTarget.width}x${stageFrameTarget.height}` : '';
      // 舞台被重新绘制过（说明画面有变化）、显示尺寸变了，或者距上一帧已超过 1 秒时才需要
      // 重新出图。不能只看 renderer.dirty：它在虚拟机重绘后就被清除，会漏掉两次出图之间的变化
      const unchanged = lastFrame && lastFrame.targetKey === targetKey &&
        lastFrame.draws === stageDrawCount && Date.now() - lastFrame.time < 1000;
      if (!unchanged) {
        const frame = captureStageFrame(vm);
        if (frame) {
          lastFrame = {targetKey, time: Date.now(), draws: stageDrawCount};
          EditorPreload.sendStageFrame(frame);
          // 出图耗时取最近几次的平均值，避免偶发的慢帧引起抖动
          const elapsed = Date.now() - started;
          averageCaptureTime = averageCaptureTime === null ? elapsed : (averageCaptureTime * 3 + elapsed) / 4;
        }
      }
    } catch (e) {
      // 出帧失败不影响编辑器本身的运行。只报告第一次，避免每帧刷屏
      if (!errorReported) {
        errorReported = true;
        console.error('Detached stage: failed to capture frame', e);
      }
    }
    // 以本次检查的开始时刻为基准安排下一次：出图本身花的时间算在周期之内，定时器被页面的
    // 其他工作耽搁时，出图也不会越等越久
    const interval = Math.min(STAGE_FRAME_MAX_INTERVAL, Math.max(STAGE_FRAME_MIN_INTERVAL,
      (averageCaptureTime || 0) * STAGE_FRAME_INTERVAL_FACTOR));
    frameAnimationId = setTimeout(streamFrame, Math.max(0, started + interval - Date.now()));
  };
  streamFrame();
};

const stopFrameStreaming = () => {
  frameStreamingActive = false;
  if (frameAnimationId !== null) {
    clearTimeout(frameAnimationId);
    frameAnimationId = null;
  }
  const renderer = drawCountRenderer;
  stopTrackingStageDraws();
  releaseStageFrameBuffer(renderer);
};

/* ── SOLO 舞台画面流 ──
   与 detach 舞台的流式推送相互独立：SOLO 只要求画面（预览缩略图 + 弹出的
   舞台窗口），编辑器本体隐藏与否都不影响。

   出帧策略（纯函数在 solo-stream-policy.js，回归测试 scripts/test-solo-stage-stream.js）：
   - 分辨率不再跟随隐藏编辑器里舞台画布的 480×360（旧实现 requestSnapshot
     拿到的就是编辑器画布的位图，放大到舞台窗口后全是像素格），改为按舞台
     窗口显示区的设备像素离屏出图（上限 1280），没有舞台窗口时按舞台原生分辨率；
   - 画面没重绘（renderer.draw 计数未变）且分辨率没变时不出帧；
   - 舞台窗口可见时最快 10fps、最慢 4fps，出帧间隔随出图耗时自适应；
   - 覆盖层（监视器/提问框）与画面解耦：内容变化才发，不跟随帧率。 */
let soloQuestion = null; // 当前待回答的提问文本；null 表示没有提问
let soloVm = null; // 流绑定的 VM（换工程会换实例）
let soloLastFrame = null; // 上一帧的 {key, draws, time}
let soloAverageCaptureMs = null; // 最近几次出图（含编码）耗时的滑动平均
let soloLastOverlaysJSON = null; // 上一次发出的覆盖层序列化，用于变化检测
const soloStreamMode = {
  deviceArea: null, // 舞台窗口显示区的设备像素；null = 预览模式
  force: false // 外部要求立刻出一帧（舞台窗口打开/重新可见）
};
let soloEncodeCanvas = null; // PNG 编码复用的 2D 画布
let soloEncodeImage = null; // 与画布同尺寸的 ImageData，避免每帧分配
let soloErrorReported = false;

// 常用非变量类监视器的标签（与 Scratch 界面用词一致），不在表内的用 opcode 兜底
const SOLO_MONITOR_LABELS = {
  motion_xposition: 'x position',
  motion_yposition: 'y position',
  motion_direction: 'direction',
  looks_costumenumbername: 'costume #',
  looks_backdropnumbername: 'backdrop #',
  looks_size: 'size',
  sensing_timer: 'timer',
  sensing_loudness: 'loudness',
  sensing_dayssince2000: 'days since 2000',
  sensing_username: 'username',
  sound_volume: 'volume'
};

// 列表监视器最多推送的条目数（防超大列表每帧序列化撑爆 IPC）
const SOLO_LIST_MAX_ITEMS = 50;
// 单个值字符串的推送上限
const SOLO_VALUE_MAX_CHARS = 200;

const soloClipValue = (value) => {
  const str = String(value);
  return str.length > SOLO_VALUE_MAX_CHARS ? str.slice(0, SOLO_VALUE_MAX_CHARS) + '…' : str;
};

/**
 * 收集舞台上的变量/列表监视器与提问框状态。
 * 这些是 scratch-gui 的 DOM 覆盖层，canvas 快照拍不到，必须单独序列化。
 */
const getSoloStageOverlays = (vm) => {
  const monitors = [];
  try {
    const state = vm.runtime && vm.runtime._monitorState;
    if (state && state.map) {
      state.map.forEach((rec, id) => {
        if (!rec || rec.visible === false) return;
        const params = rec.params || {};
        let label;
        const isListOpcode = rec.opcode === 'data_listcontents' || rec.opcode === 'data_list';
        if (rec.opcode === 'data_variable') {
          label = (rec.spriteName ? rec.spriteName + ': ' : '') + (params.VARIABLE || '');
        } else if (isListOpcode) {
          label = (rec.spriteName ? rec.spriteName + ': ' : '') + (params.LIST || '');
        } else if (rec.opcode === 'sensing_current') {
          label = String(params.CURRENTMENU || '').toLowerCase();
        } else if (SOLO_MONITOR_LABELS[rec.opcode]) {
          label = SOLO_MONITOR_LABELS[rec.opcode];
        } else if (params.PROPERTY && rec.opcode === 'sensing_of') {
          label = (params.OBJECT && params.OBJECT !== '_stage_' ? params.OBJECT + ': ' : '') + params.PROPERTY;
        } else {
          label = String(rec.opcode || '').replace(/^[a-z]+_/, '').replace(/_/g, ' ');
        }
        const isList = (rec.mode || 'default') === 'list' || isListOpcode;
        let value = rec.value;
        let listTotal = 0;
        if (isList && Array.isArray(value)) {
          listTotal = value.length;
          value = value.slice(0, SOLO_LIST_MAX_ITEMS).map(soloClipValue);
        } else if (isList) {
          value = [];
        } else {
          value = soloClipValue(value);
        }
        // 只在内容变化时整条重发（变化检测在流循环里做），接收端按 id 复用 DOM
        monitors.push({
          id,
          mode: isList ? 'list' : (rec.mode || 'default'),
          label,
          name: rec.opcode === 'data_variable' ? (params.VARIABLE || '') : (isListOpcode ? (params.LIST || '') : label),
          type: isList ? 'list' : (rec.opcode === 'data_variable' ? 'variable' : 'monitor'),
          owner: rec.spriteName || 'Stage',
          opcode: rec.opcode || '',
          value,
          listTotal,
          x: typeof rec.x === 'number' ? rec.x : null,
          y: typeof rec.y === 'number' ? rec.y : null,
          width: rec.width || 0,
          height: rec.height || 0,
          sliderMin: typeof rec.sliderMin === 'number' ? rec.sliderMin : 0,
          sliderMax: typeof rec.sliderMax === 'number' ? rec.sliderMax : 100,
          isDiscrete: rec.isDiscrete !== false
        });
      });
    }
  } catch (e) {
    // 监视器状态读取失败不阻塞画面流
  }
  // 舞台原生尺寸随覆盖层一起发：出图分辨率不再等于舞台尺寸后，接收端
  // 需要它换算监视器的舞台坐标系（以前直接拿帧位图尺寸当坐标系）
  let stageWidth = 480;
  let stageHeight = 360;
  try {
    const renderer = vm && vm.runtime && vm.runtime.renderer;
    if (renderer && typeof renderer.getNativeSize === 'function') {
      const native = renderer.getNativeSize();
      if (native && native[0] > 0 && native[1] > 0) {
        stageWidth = native[0];
        stageHeight = native[1];
      }
    }
  } catch (e) {
    // ignore - 尺寸读不到就用默认值
  }
  return {
    stageWidth,
    stageHeight,
    monitors,
    prompt: soloQuestion === null ? null : { question: soloQuestion }
  };
};

/* ══════════════════════════════════════════════════════════════════════
   变量 / 列表显示框（监视器）操作 + 含覆盖层的舞台完整截图
   ══════════════════════════════════════════════════════════════════════ */

const MONITOR_MODE_ALIASES = {
  default: 'default', normal: 'default', 正常: 'default',
  large: 'large', 大字: 'large',
  slider: 'slider', 滑杆: 'slider'
};

// 按名字在作用域里查找变量或列表；forcedType 为空时自动识别（同作用域内变量与列表不同名）
const findMonitorVariable = (vm, target, name, forcedType) => {
  if (forcedType === 'list' || forcedType === 'variable') {
    return findDataVariable(vm, target, name, forcedType === 'list' ? 'list' : '');
  }
  const stage = vm.runtime.getTargetForStage();
  const matchIn = (owner, scope) => {
    const found = Object.values(owner.variables || {})
      .find(v => v && v.name === name && v.type !== 'broadcast_msg');
    return found ? { variable: found, owner, scope, error: null } : null;
  };
  const local = matchIn(target, target.isStage ? 'global' : 'local');
  if (local) return local;
  if (!target.isStage && stage) {
    const global = matchIn(stage, 'global');
    if (global) return global;
  }
  const inScope = target.getAllVariableNamesInScopeByType('')
    .concat(target.getAllVariableNamesInScopeByType('list'));
  const suggestion = closestName(name, inScope);
  return {
    variable: null, owner: null, scope: '',
    error: 'Variable or list "' + name + '" not found on ' +
      (target.isStage ? 'the Stage' : target.getName() + ' or the Stage') + '.' +
      (suggestion ? ' Did you mean "' + suggestion + '"?' : '') +
      ' In scope: ' + (inScope.length ? inScope.join(', ') : '(none)') + '.'
  };
};

// 确保 monitorBlocks 里有该变量/列表的监视积木，运行时才会持续刷新显示框的值
const ensureMonitorBlockForVariable = (runtime, ownerTarget, variable, isList) => {
  try {
    const monitorBlocks = runtime && runtime.monitorBlocks;
    if (!monitorBlocks || typeof monitorBlocks.getBlock !== 'function') return;
    const fieldName = isList ? 'LIST' : 'VARIABLE';
    const targetId = ownerTarget.isStage ? null : ownerTarget.id;
    const existing = monitorBlocks.getBlock(variable.id);
    if (existing) {
      existing.isMonitored = true;
      if (!existing.fields) existing.fields = {};
      if (!existing.fields[fieldName]) {
        existing.fields[fieldName] = { name: fieldName, value: variable.name };
      }
      existing.fields[fieldName].value = variable.name;
      existing.fields[fieldName].id = variable.id;
      existing.fields[fieldName].variableType = isList ? 'list' : '';
      if (typeof existing.targetId === 'undefined') existing.targetId = targetId;
      if (typeof monitorBlocks.resetCache === 'function') monitorBlocks.resetCache();
      return;
    }
    if (typeof monitorBlocks.createBlock !== 'function') return;
    const field = { name: fieldName, value: variable.name, id: variable.id, variableType: isList ? 'list' : '' };
    monitorBlocks.createBlock({
      id: variable.id,
      opcode: isList ? 'data_listcontents' : 'data_variable',
      inputs: {},
      fields: { [fieldName]: field },
      topLevel: true,
      next: null,
      parent: null,
      shadow: false,
      x: 0,
      y: 0,
      isMonitored: true,
      targetId: targetId
    });
  } catch (e) {
    // 监视积木创建失败时显示框仍可渲染，只是运行中数值不会自动刷新
  }
};

// 确保变量/列表在 VM 的监视器状态里有记录并且可见（隐藏状态会被显示出来）
const syncVariableMonitor = (vm, ownerTarget, variable) => {
  const runtime = vm.runtime;
  const isList = variable.type === 'list';
  const monitorState = runtime && runtime._monitorState;
  if (!monitorState) return null;
  const existing = monitorState.get ? monitorState.get(variable.id) : null;
  const baseParams = isList ? { LIST: variable.name } : { VARIABLE: variable.name };
  const baseValue = isList
    ? (Array.isArray(variable.value) ? variable.value.slice() : [])
    : variable.value;
  if (!existing) {
    runtime.requestAddMonitor({
      id: variable.id,
      targetId: ownerTarget.isStage ? null : ownerTarget.id,
      spriteName: ownerTarget.isStage ? null : ownerTarget.getName(),
      opcode: isList ? 'data_listcontents' : 'data_variable',
      params: baseParams,
      value: baseValue,
      mode: isList ? 'list' : 'default',
      visible: true
    });
  } else {
    const update = {
      id: variable.id,
      targetId: ownerTarget.isStage ? null : ownerTarget.id,
      spriteName: ownerTarget.isStage ? null : ownerTarget.getName(),
      opcode: isList ? 'data_listcontents' : 'data_variable',
      params: baseParams,
      value: baseValue,
      visible: true
    };
    if (isList) update.mode = 'list';
    runtime.requestUpdateMonitor(update);
  }
  ensureMonitorBlockForVariable(runtime, ownerTarget, variable, isList);
  return monitorState.get ? monitorState.get(variable.id) : null;
};

// 主动广播一次 MONITORS_UPDATE：工程不在运行时帧循环不会派发，界面看不到改动
const flushMonitorUpdates = (vm) => {
  try {
    const runtime = vm.runtime;
    const monitorState = runtime && runtime._monitorState;
    if (!monitorState) return;
    monitorState.dirty = false;
    runtime.emit(Runtime.MONITORS_UPDATE, monitorState.shallowClone());
    runtime.emitProjectChanged();
  } catch (e) {
    // ignore
  }
};

// 捕获舞台画布快照（后备：窗口被遮挡/最小化时同步驱动一帧渲染，避免 rAF 停摆超时）
const captureStageSnapshotDataUrl = (vm) => {
  if (!vm.renderer || !vm.renderer.requestSnapshot) {
    return Promise.reject(new Error('Renderer snapshot not available'));
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Screenshot timeout: the renderer did not return a frame. If the editor window is minimized or hidden, bring it back and try again.')), 8000);
    vm.renderer.requestSnapshot((dataURL) => {
      clearTimeout(timeout);
      resolve(dataURL);
    });
    // 关键：立即手动驱动一次渲染。编辑器窗口被其它窗口完全遮挡或最小化时，
    // Chromium 会暂停 requestAnimationFrame，渲染循环停摆，快照回调要等到
    // 下一次 draw 才触发 —— 表现就是稳定的 Screenshot timeout。draw() 同步
    // 画一帧并顺带取走快照，不依赖 rAF。
    try { if (typeof vm.renderer.draw === 'function') vm.renderer.draw(); } catch (drawErr) { /* 交给 rAF 路径兜底 */ }
  });
};

/** 当前等待回答的提问文本；null 表示没有提问。角色可见时问题由气泡显示，输入框标签为空串 */
const getActiveStageQuestion = (vm) => {
  try {
    const runtime = vm.runtime;
    const sensing = runtime && (runtime.ext_scratch3_sensing ||
      (runtime._primitives && runtime._primitives.sensing));
    const list = sensing && sensing._questionList;
    if (!Array.isArray(list) || list.length === 0) return null;
    const current = list[0];
    const questionText = current[0] === null || typeof current[0] === 'undefined' ? '' : String(current[0]);
    const wasVisible = !!current[3];
    const wasStage = !!current[4];
    return (wasVisible && !wasStage) ? '' : questionText;
  } catch (e) {
    return null;
  }
};

const MONITOR_CATEGORY_COLORS = {
  motion: '#4c97ff',
  looks: '#9966ff',
  sound: '#cf63cf',
  sensing: '#5cb1d6',
  data: '#ff8c1a',
  extension: '#ff8c1a'
};
const STAGE_FONT_FAMILY = '"Helvetica Neue", Helvetica, Arial, "Microsoft YaHei", sans-serif';

const monitorAccentColor = (monitor) => {
  if (!monitor) return MONITOR_CATEGORY_COLORS.extension;
  if (monitor.type === 'list' || monitor.opcode === 'data_listcontents' || monitor.opcode === 'data_list') {
    return MONITOR_CATEGORY_COLORS.data;
  }
  const category = String(monitor.opcode || '').split('_')[0];
  return MONITOR_CATEGORY_COLORS[category] || MONITOR_CATEGORY_COLORS.extension;
};

// 圆角矩形路径 / 填充（Chromium 支持 roundRect，这里手写兼容离线环境）
const traceCanvasRoundRect = (ctx, x, y, w, h, radius) => {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
};

const paintCanvasRoundRect = (ctx, x, y, w, h, radius, fill, stroke, strokeWidth) => {
  traceCanvasRoundRect(ctx, x, y, w, h, radius);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.lineWidth = strokeWidth || 1;
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }
};

// 单行文字超宽时截断并加省略号
const fitCanvasText = (ctx, text, maxWidth) => {
  const str = String(text === null || typeof text === 'undefined' ? '' : text);
  if (!str || ctx.measureText(str).width <= maxWidth) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(str.slice(0, mid) + '…').width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo) + '…';
};

// 按宽度折行（中英文逐字符折行），超出行数时末行加省略号
const splitCanvasLines = (ctx, text, maxWidth, maxLines) => {
  const str = String(text === null || typeof text === 'undefined' ? '' : text);
  if (!str) return [''];
  const lines = [];
  let line = '';
  let overflow = false;
  const chars = Array.from(str);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') {
      lines.push(line);
      line = '';
      if (lines.length >= maxLines) {
        overflow = i < chars.length - 1;
        break;
      }
      continue;
    }
    const candidate = line + ch;
    if (line && ctx.measureText(candidate).width > maxWidth) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) {
        overflow = true;
        break;
      }
    } else {
      line = candidate;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (!lines.length) lines.push('');
  if (overflow) {
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = last + '…';
  }
  return lines;
};

/**
 * 把一个监视器画到 2D 画布上（位置与尺寸都在画布像素坐标系）。
 * @returns {{width: number, height: number}} 实际占用的画布像素尺寸
 */
const drawStageMonitorOnCanvas = (ctx, monitor, left, top, scale) => {
  const isList = monitor.type === 'list' || monitor.mode === 'list' ||
    monitor.opcode === 'data_listcontents' || monitor.opcode === 'data_list';
  const mode = isList ? 'list' : (monitor.mode === 'large' ? 'large'
    : (monitor.mode === 'slider' ? 'slider' : 'default'));
  const accent = monitorAccentColor(monitor);
  const border = 'rgba(0, 0, 0, 0.15)';
  const textColor = '#575e75';
  const panelBg = '#e5f0ff';
  const labelText = String(monitor.label === null || typeof monitor.label === 'undefined' ? '' : monitor.label);

  if (mode === 'list') {
    const width = Math.max(90 * scale, (monitor.width > 0 ? monitor.width : 110) * scale);
    const items = Array.isArray(monitor.value) ? monitor.value : [];
    const listTotal = Math.max(items.length, typeof monitor.listTotal === 'number' ? monitor.listTotal : 0);
    const maxRows = 10;
    const visibleItems = items.slice(0, maxRows);
    const headerH = 20 * scale;
    const footerH = 18 * scale;
    const rowH = 22 * scale;
    const moreCount = listTotal - visibleItems.length;
    const moreH = moreCount > 0 ? 16 * scale : 0;
    const bodyH = Math.max(24 * scale, visibleItems.length * rowH + moreH + 4 * scale);
    const height = headerH + bodyH + footerH;

    paintCanvasRoundRect(ctx, left, top, width, height, 4 * scale, panelBg, border, Math.max(1, scale));
    // 标题栏
    paintCanvasRoundRect(ctx, left, top + 1, width - 2, headerH, 3 * scale, '#ffffff');
    ctx.fillStyle = border;
    ctx.fillRect(left + 1, top + headerH - 1, width - 2, Math.max(1, scale));
    ctx.fillStyle = textColor;
    ctx.font = 'bold ' + Math.max(8, 11 * scale) + 'px ' + STAGE_FONT_FAMILY;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(fitCanvasText(ctx, labelText, width - 8 * scale), left + width / 2, top + headerH / 2);

    // 列表行
    let cursorY = top + headerH;
    visibleItems.forEach((item, index) => {
      const rowTop = cursorY + index * rowH;
      ctx.fillStyle = textColor;
      ctx.font = 'bold ' + Math.max(8, 10 * scale) + 'px ' + STAGE_FONT_FAMILY;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(index + 1), left + 18 * scale, rowTop + rowH / 2);
      const boxX = left + 22 * scale;
      const boxW = Math.max(20 * scale, width - 28 * scale);
      const boxH = 18 * scale;
      const boxY = rowTop + (rowH - boxH) / 2;
      paintCanvasRoundRect(ctx, boxX, boxY, boxW, boxH, 3 * scale, '#ffffff', border, Math.max(1, 0.75 * scale));
      ctx.fillStyle = textColor;
      ctx.font = Math.max(8, 10 * scale) + 'px ' + STAGE_FONT_FAMILY;
      ctx.textAlign = 'left';
      const itemText = String(item === null || typeof item === 'undefined' ? '' : item).replace(/\r?\n/g, ' ');
      ctx.fillText(fitCanvasText(ctx, itemText, boxW - 8 * scale), boxX + 4 * scale, boxY + boxH / 2);
    });
    if (moreCount > 0) {
      const moreTop = cursorY + visibleItems.length * rowH;
      ctx.fillStyle = textColor;
      ctx.globalAlpha = 0.75;
      ctx.font = Math.max(8, 9 * scale) + 'px ' + STAGE_FONT_FAMILY;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('… +' + moreCount + ' more', left + width / 2, moreTop + moreH / 2);
      ctx.globalAlpha = 1;
    }
    // 底部条目数
    paintCanvasRoundRect(ctx, left + 1, top + height - footerH, width - 2, footerH - 1, 3 * scale, '#ffffff');
    ctx.fillStyle = border;
    ctx.fillRect(left + 1, top + height - footerH, width - 2, Math.max(1, scale));
    ctx.fillStyle = textColor;
    ctx.font = 'bold ' + Math.max(8, 10 * scale) + 'px ' + STAGE_FONT_FAMILY;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('length ' + listTotal, left + width / 2, top + height - footerH / 2);
    return { width, height };
  }

  const valueText = String(monitor.value === null || typeof monitor.value === 'undefined' ? '' : monitor.value);

  if (mode === 'large') {
    const fontSize = Math.max(10, 16 * scale);
    ctx.font = 'bold ' + fontSize + 'px ' + STAGE_FONT_FAMILY;
    const lines = splitCanvasLines(ctx, valueText, 180 * scale, 2);
    let textW = 0;
    lines.forEach(line => { textW = Math.max(textW, ctx.measureText(line).width); });
    const lineH = 19 * scale;
    const width = Math.max(48 * scale, textW + 12 * scale);
    const height = Math.max(28 * scale, lines.length * lineH + 8 * scale);
    paintCanvasRoundRect(ctx, left, top, width, height, 4 * scale, accent, border, Math.max(1, scale));
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const startY = top + height / 2 - (lines.length - 1) * lineH / 2;
    lines.forEach((line, i) => ctx.fillText(line, left + width / 2, startY + i * lineH));
    return { width, height };
  }

  // default / slider：标签 + 值框
  ctx.font = Math.max(8, 12 * scale) + 'px ' + STAGE_FONT_FAMILY;
  const valueLines = splitCanvasLines(ctx, valueText, 150 * scale, 2);
  let valueTextW = 0;
  valueLines.forEach(line => { valueTextW = Math.max(valueTextW, ctx.measureText(line).width); });
  const valueBoxW = Math.max(40 * scale, valueTextW + 10 * scale);
  ctx.font = 'bold ' + Math.max(8, 12 * scale) + 'px ' + STAGE_FONT_FAMILY;
  const labelW = Math.min(140 * scale, ctx.measureText(labelText).width);
  const pad = 5 * scale;
  const width = Math.max(72 * scale, pad + labelW + 5 * scale + valueBoxW + pad);
  const valueLineH = 15 * scale;
  const rowH = Math.max(22 * scale, valueLines.length * valueLineH + 6 * scale);
  const sliderH = mode === 'slider' ? 20 * scale : 0;
  const height = rowH + 6 * scale + sliderH;

  paintCanvasRoundRect(ctx, left, top, width, height, 4 * scale, panelBg, border, Math.max(1, scale));
  const rowTop = top + 3 * scale;
  ctx.fillStyle = textColor;
  ctx.font = 'bold ' + Math.max(8, 12 * scale) + 'px ' + STAGE_FONT_FAMILY;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(fitCanvasText(ctx, labelText, Math.max(10, width - valueBoxW - pad * 2 - 5 * scale)),
    left + pad, rowTop + rowH / 2);

  const valueBoxX = left + width - pad - valueBoxW;
  paintCanvasRoundRect(ctx, valueBoxX, rowTop, valueBoxW, rowH, 4 * scale, accent);
  ctx.fillStyle = '#ffffff';
  ctx.font = Math.max(8, 12 * scale) + 'px ' + STAGE_FONT_FAMILY;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const valueStartY = rowTop + rowH / 2 - (valueLines.length - 1) * valueLineH / 2;
  valueLines.forEach((line, i) => {
    ctx.fillText(fitCanvasText(ctx, line, valueBoxW - 8 * scale), valueBoxX + valueBoxW / 2, valueStartY + i * valueLineH);
  });

  if (mode === 'slider') {
    const min = typeof monitor.sliderMin === 'number' ? monitor.sliderMin : 0;
    const max = typeof monitor.sliderMax === 'number' && monitor.sliderMax > min ? monitor.sliderMax : min + 100;
    const numeric = parseFloat(valueText);
    const ratio = isNaN(numeric) ? 0 : Math.max(0, Math.min(1, (numeric - min) / (max - min)));
    const trackX = left + 10 * scale;
    const trackW = Math.max(10, width - 20 * scale);
    const trackY = top + 3 * scale + rowH + 7 * scale;
    const trackH = 4 * scale;
    paintCanvasRoundRect(ctx, trackX, trackY, trackW, trackH, trackH / 2, '#c6c6c6');
    if (ratio > 0) {
      paintCanvasRoundRect(ctx, trackX, trackY, Math.max(trackH, trackW * ratio), trackH, trackH / 2, '#4c97ff');
    }
    const knobX = trackX + trackW * ratio;
    const knobY = trackY + trackH / 2;
    ctx.beginPath();
    ctx.arc(knobX, knobY, 7 * scale, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = Math.max(1, 2 * scale);
    ctx.strokeStyle = '#4c97ff';
    ctx.stroke();
  }
  return { width, height };
};

// 把 ask-and-wait 的提问输入框画到舞台底部（与 scratch-gui 的底部浮层位置一致）
const drawStageQuestionOnCanvas = (ctx, question, width, height, scale) => {
  const margin = 8 * scale;
  const pad = 12 * scale;
  const boxW = Math.max(80 * scale, width - margin * 2);
  const questionText = question === null || typeof question === 'undefined' ? '' : String(question);
  const labelFont = 'bold ' + Math.max(8, 12 * scale) + 'px ' + STAGE_FONT_FAMILY;
  ctx.font = labelFont;
  const questionLines = questionText ? splitCanvasLines(ctx, questionText, boxW - pad * 2, 2) : [];
  const lineH = 17 * scale;
  const labelH = questionLines.length ? questionLines.length * lineH + 4 * scale : 0;
  const inputH = 28 * scale;
  const boxH = pad * 2 + labelH + inputH;
  const boxX = margin;
  const boxY = Math.max(0, height - margin - boxH);

  paintCanvasRoundRect(ctx, boxX, boxY, boxW, boxH, 8 * scale, '#ffffff', 'rgba(0, 0, 0, 0.15)', Math.max(1, 2 * scale));
  let cursorY = boxY + pad;
  if (questionLines.length) {
    ctx.fillStyle = '#575e75';
    ctx.font = labelFont;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    questionLines.forEach((line, i) => ctx.fillText(line, boxX + pad, cursorY + i * lineH));
    cursorY += labelH;
  }
  const inputX = boxX + pad;
  const inputW = boxW - pad * 2;
  const inputY = cursorY;
  paintCanvasRoundRect(ctx, inputX, inputY, inputW, inputH, 4 * scale, '#ffffff', 'rgba(0, 0, 0, 0.25)', Math.max(1, 1.5 * scale));
  const btnR = inputH * 0.36;
  const btnX = inputX + inputW - btnR - 5 * scale;
  const btnY = inputY + inputH / 2;
  ctx.beginPath();
  ctx.arc(btnX, btnY, btnR, 0, Math.PI * 2);
  ctx.fillStyle = '#4c97ff';
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold ' + Math.max(8, 12 * scale) + 'px ' + STAGE_FONT_FAMILY;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('✓', btnX, btnY + 0.5 * scale);
};

// 舞台快照 + 显示框 + 提问输入框合成一张 PNG dataURL
const composeStageAllScreenshot = (vm, stageDataUrl) => new Promise((resolve, reject) => {
  const image = new Image();
  image.onload = () => {
    try {
      const overlays = getSoloStageOverlays(vm);
      const width = image.naturalWidth || overlays.stageWidth || 480;
      const height = image.naturalHeight || overlays.stageHeight || 360;
      const stageWidth = overlays.stageWidth || width;
      const stageHeight = overlays.stageHeight || height;
      const sx = width / stageWidth;
      const sy = height / stageHeight;
      const scale = Math.max(0.01, Math.min(sx, sy));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width));
      canvas.height = Math.max(1, Math.round(height));
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Canvas 2D context not available'));
        return;
      }
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      let autoTopStagePx = 5;
      overlays.monitors.forEach((monitor) => {
        const hasPosition = typeof monitor.x === 'number' && typeof monitor.y === 'number';
        const drawX = hasPosition ? monitor.x * sx : 5 * sx;
        const drawY = hasPosition ? monitor.y * sy : autoTopStagePx * sy;
        const bounds = drawStageMonitorOnCanvas(ctx, monitor, drawX, drawY, scale);
        if (!hasPosition) autoTopStagePx += Math.ceil(bounds.height / scale) + 5;
      });
      const question = getActiveStageQuestion(vm);
      if (question !== null) {
        drawStageQuestionOnCanvas(ctx, question, canvas.width, canvas.height, scale);
      }
      resolve(canvas.toDataURL('image/png'));
    } catch (e) {
      reject(e);
    }
  };
  image.onerror = () => reject(new Error('Failed to decode stage snapshot'));
  image.src = stageDataUrl;
});

// PNG 编码：readPixels 的行序自底向上，翻转入 ImageData（与分离舞台接收端同一套路）
const encodeSoloFramePNG = (frame) => {
  if (!soloEncodeCanvas) soloEncodeCanvas = document.createElement('canvas');
  if (soloEncodeCanvas.width !== frame.width || soloEncodeCanvas.height !== frame.height) {
    soloEncodeCanvas.width = frame.width;
    soloEncodeCanvas.height = frame.height;
    soloEncodeImage = null;
  }
  const ctx = soloEncodeCanvas.getContext('2d');
  if (!ctx) return null;
  if (!soloEncodeImage) {
    soloEncodeImage = ctx.createImageData(frame.width, frame.height);
  }
  const rowBytes = frame.width * 4;
  const source = frame.pixels;
  const target = soloEncodeImage.data;
  for (let y = 0; y < frame.height; y++) {
    target.set(source.subarray((frame.height - 1 - y) * rowBytes, (frame.height - y) * rowBytes), y * rowBytes);
  }
  ctx.putImageData(soloEncodeImage, 0, 0);
  return soloEncodeCanvas.toDataURL('image/png');
};

// 渲染一帧并编码成 dataURL。优先离屏 FBO（不打扰编辑器画布，分辨率自主可控）；
// scratch-render 内部结构变化导致离屏不可用时退回画布直出（同步，同样可用）
const captureSoloFrame = (vm, target) => {
  const renderer = vm.runtime && vm.runtime.renderer;
  if (!renderer || typeof renderer.draw !== 'function' || !renderer.canvas ||
      renderer.canvas.width < 1 || renderer.canvas.height < 1) return null;
  const size = {width: target.width, height: target.height};
  let frame = null;
  try {
    if (canRenderStageOffscreen(renderer)) {
      // skipPrivateSkins 与旧实现 requestSnapshot 的快照语义一致
      frame = captureStageFrameOffscreen(vm, size, {skipPrivateSkins: true});
    } else {
      frame = captureStageFrameViaCanvas(vm, size);
    }
  } catch (e) {
    return null;
  }
  if (!frame) return null;
  // 出图即已渲染当前状态：清掉脏标记，否则「有待重绘」会变成每轮都重发
  if (renderer.dirty) renderer.dirty = false;
  return encodeSoloFramePNG(frame);
};

const scheduleSoloTick = (delay) => {
  if (soloStreamTimer !== null) return;
  soloStreamTimer = setTimeout(() => {
    soloStreamTimer = null;
    soloStreamTick();
  }, Math.max(0, delay));
};

// 立刻排一轮 tick：置 force 标记（强制出一帧）；已挂起的定时器让它自然到期
const forceSoloTick = () => {
  if (!soloStreamActive) return;
  soloStreamMode.force = true;
  scheduleSoloTick(0);
};

const soloStreamTick = () => {
  if (!soloStreamActive) return;
  const vm = soloVm;
  const started = Date.now();
  try {
    const renderer = vm && vm.runtime && vm.runtime.renderer;

    // 覆盖层与画面解耦：提问框出现/消失、监视器值变化都不依赖舞台重绘
    const overlays = getSoloStageOverlays(vm);
    const overlaysJSON = JSON.stringify(overlays);
    if (overlaysJSON !== soloLastOverlaysJSON) {
      soloLastOverlaysJSON = overlaysJSON;
      EditorPreload.sendSoloStageOverlays(overlays);
    }

    if (renderer && typeof renderer.draw === 'function') {
      trackStageDraws(renderer);
    }
    const target = computeSoloFrameTarget(
      renderer && typeof renderer.getNativeSize === 'function' ? renderer.getNativeSize() : null,
      soloStreamMode.deviceArea
    );
    const key = target.width + 'x' + target.height;
    const capture = shouldCaptureSoloFrame({
      forced: soloStreamMode.force,
      hasLast: !!soloLastFrame,
      keyMatches: !!soloLastFrame && soloLastFrame.key === key,
      drawsChanged: !soloLastFrame || soloLastFrame.draws !== stageDrawCount,
      rendererDirty: !!(renderer && renderer.dirty)
    });
    if (capture) {
      const dataURL = captureSoloFrame(vm, target);
      if (dataURL) {
        // draws 在出图之后记录：后备路径内部会调 renderer.draw（计数自增），
        // 若先记后出，下一轮会永远判定「画面有变化」
        soloLastFrame = {key, draws: stageDrawCount, time: Date.now()};
        EditorPreload.sendSoloStageFrame(dataURL);
        const elapsed = Date.now() - started;
        soloAverageCaptureMs = soloAverageCaptureMs === null
          ? elapsed : (soloAverageCaptureMs * 3 + elapsed) / 4;
      }
    }
  } catch (e) {
    // 出帧失败不影响编辑器本身。只报告第一次，避免每帧刷屏
    if (!soloErrorReported) {
      soloErrorReported = true;
      console.error('SOLO stage: failed to capture frame', e);
    }
  }
  soloStreamMode.force = false;
  scheduleSoloTick(nextSoloInterval(soloAverageCaptureMs, !soloStreamMode.deviceArea));
};

// 主进程发来的流参数：size = 舞台窗口显示区的设备像素（null/缺省 = 预览模式）
const applySoloStreamParams = (params) => {
  const size = params && params.size;
  if (size && size.width > 0 && size.height > 0) {
    soloStreamMode.deviceArea = {width: size.width, height: size.height};
  } else {
    soloStreamMode.deviceArea = null;
  }
};

const startSoloStream = (vm, params) => {
  soloVm = vm || null;
  applySoloStreamParams(params);
  if (soloStreamActive) return;
  soloStreamActive = true;
  soloErrorReported = false;
  // 监视器/提问是 DOM 覆盖层，canvas 快照拍不到；在这里顺带监听并随帧推送。
  // VM 换工程后会换实例，绑定标记挂在 runtime 上保证每个实例只绑一次
  try {
    if (vm && vm.runtime && !vm.runtime.__soloOverlaysBound) {
      vm.runtime.__soloOverlaysBound = true;
      vm.runtime.on('QUESTION', (question) => {
        soloQuestion = question === null || typeof question === 'undefined' ? null : String(question);
      });
      vm.runtime.on('PROJECT_STOP_ALL', () => {
        soloQuestion = null;
      });
    }
  } catch (e) {
    // ignore - 事件绑定失败只影响监视器/提问显示
  }
  scheduleSoloTick(0);
};

const stopSoloStream = () => {
  soloStreamActive = false;
  soloQuestion = null;
  if (soloStreamTimer !== null) {
    clearTimeout(soloStreamTimer);
    soloStreamTimer = null;
  }
  // 状态全部归零：下一次 start 重新发首帧/覆盖层（换工程、重开舞台窗口都靠它）。
  // 先取到 renderer 再清 soloVm，否则 FBO 缓存释放不到正确的槽
  const soloRenderer = soloVm && soloVm.runtime && soloVm.runtime.renderer;
  soloVm = null;
  soloLastFrame = null;
  soloLastOverlaysJSON = null;
  soloAverageCaptureMs = null;
  soloStreamMode.deviceArea = null;
  soloStreamMode.force = false;
  stopTrackingStageDraws();
  releaseStageFrameBuffer(soloRenderer);
};

/* AI 工具的「工程就绪」门：SOLO 用隐藏编辑器作工程宿主，create_project/
   adoptProject 刚挂上工程那几秒里，页面虽已挂载、VM 却还在异步加载（实测
   3~8 秒）。这期间工具要么"立即成功但读到空工程"（AI 误判新工程为空），
   要么干等主进程 30 秒超时（AI 读不到新项目）。因此 VM 类工具执行前先等
   runtime 出现原始 target：deserializeProject 一开始就清空 targets，
   全部装完才发 PROJECT_LOADED，所以"有 isOriginal 的 target"⇔ 已加载完。 */
const AI_TOOLS_NOT_REQUIRING_PROJECT = [
  // 这些工具不读工程数据（宿主信息 / 撤销日志登记 / 联网搜索），不用等加载
  'getSystemTime',
  'getSystemInfo',
  'searchExtensions',
  'getSpriteLibrary',
  'getAIChangeStatus',
  'dropAIChanges'
];

/* 会改动工程状态的 AI 工具。只有这些工具才需要在执行前后各抓一次工程状态，
   让 ai-undo-journal 记账；读类工具（get_ 与 list_ 系列）抓了也是白抓，纯属浪费。
   注意不含 clickGreenFlag 这类「跑工程」的动作：脚本运行带来的变化是临时的，
   记账只会让撤销时满屏「你后来改过」的假冲突。 */
const AI_UNDO_TRACKED_TOOLS = [
  'setSpriteProperty',
  'setVariable',
  'createVariable',
  'deleteVariable',
  'renameVariable',
  'createList',
  'addToList',
  'insertToList',
  'setListItem',
  'deleteFromList',
  'clearList',
  'deleteSprite',
  'renameSprite',
  'addSprite',
  'addSpriteFromLibrary',
  'addSpriteFromUrl',
  'addCostumeFromLibrary',
  'addCostumeFromUrl',
  'searchAndAddCostume',
  'addBackdrop',
  'addSvg',
  'addScript',
  'executeOperations',
  'changeCostume',
  'changeBackdrop',
  'developExtension',
  'installExtension',
  'deleteExtension',
  'renameProject',
  'setStageSize',
  'setMonitorPosition',
  'setVariableMonitorMode',
  'duplicateSprite'
];

/**
 * 等 VM 把工程真正加载完。返回 null 表示已就绪、调用方可继续执行工具；
 * 返回对象则代表放弃等待（超时），调用方应把它作为工具结果直接回给主进程，
 * 给 AI 一个明确的"工程还没加载好"信号而不是空数据或哑超时。
 * @param {VM} vm
 * @param {number} timeoutMs 最长等待毫秒数
 * @returns {Promise<{success: boolean, error: string}|null>}
 */
const waitProjectReadyForTools = (vm, timeoutMs) => new Promise(resolve => {
  const isReady = () => {
    try {
      const targets = vm.runtime && vm.runtime.targets;
      return Array.isArray(targets) && targets.some(t => t && t.isOriginal);
    } catch (e) {
      // 状态读不出来就不拦工具，保持原有行为
      return true;
    }
  };
  if (isReady()) {
    resolve(null);
    return;
  }
  let finished = false;
  let pollTimer = null;
  let loadedHandler = null;
  const finish = result => {
    if (finished) return;
    finished = true;
    if (pollTimer) clearTimeout(pollTimer);
    try {
      if (loadedHandler) vm.runtime.off('PROJECT_LOADED', loadedHandler);
    } catch (e) {
      // ignore - 监听器解绑失败不影响结果
    }
    resolve(result);
  };
  // PROJECT_LOADED 恰在 targets 安装完时发出，事件到达比轮询更及时
  try {
    loadedHandler = () => finish(null);
    vm.runtime.on('PROJECT_LOADED', loadedHandler);
  } catch (e) {
    loadedHandler = null; // 挂不上监听就纯靠轮询
  }
  const deadline = Date.now() + timeoutMs;
  const poll = () => {
    if (finished) return;
    if (isReady()) {
      finish(null);
      return;
    }
    if (Date.now() >= deadline) {
      finish({
        success: false,
        error: 'Project is still loading (or failed to load). Please wait a few seconds and retry.'
      });
      return;
    }
    pollTimer = setTimeout(poll, 200);
  };
  poll();
});

/* ── AI 工具的扩展加载容错 ────────────────────────────────────────────────
   scratch-vm 的 vm.addSprite → installTargets 会先 await
   extensionManager.allAsyncExtensionsLoaded()。只要有一个扩展加载挂起
   （网络不可达，或扩展脚本没有调用 Scratch.extensions.register），
   loadingAsyncExtensions 就永远 > 0，之后所有「新建角色」工具都会一直
   挂在这里，主进程 30 秒后报 Tool call timeout。
   扩展安装/开发工具自身超时后也要把挂起的计数释放掉，避免把 VM 拖死。 */

/** 给扩展管理器的计数递减方法加保护：被放弃的加载晚些结束时不能再改计数 */
const ensureExtensionManagerGuard = extensionManager => {
  if (!extensionManager || extensionManager.__nwExtensionGuardInstalled) return;
  extensionManager.__nwExtensionGuardInstalled = true;
  extensionManager.__nwAbandonedExtensionLoads = extensionManager.__nwAbandonedExtensionLoads || 0;
  const originalFinished = extensionManager._finishedLoadingExtensionScript;
  const originalFailed = extensionManager._failedLoadingExtensionScript;
  extensionManager._finishedLoadingExtensionScript = function () {
    if (this.__nwAbandonedExtensionLoads > 0) {
      this.__nwAbandonedExtensionLoads--;
      return undefined;
    }
    if (typeof this.loadingAsyncExtensions === 'number' && this.loadingAsyncExtensions <= 0) return undefined;
    return originalFinished.call(this);
  };
  extensionManager._failedLoadingExtensionScript = function (error) {
    if (this.__nwAbandonedExtensionLoads > 0) {
      this.__nwAbandonedExtensionLoads--;
      return Promise.reject(error);
    }
    if (typeof this.loadingAsyncExtensions === 'number' && this.loadingAsyncExtensions <= 0) return Promise.reject(error);
    return originalFailed.call(this, error);
  };
};

/** 超时放弃的加载：把 loadingAsyncExtensions 退回尝试前的值，并让等待队列 settle */
const releaseAbandonedExtensionLoads = (extensionManager, loadingBefore, pendingBefore, workerIdsBefore) => {
  ensureExtensionManagerGuard(extensionManager);
  const current = typeof extensionManager.loadingAsyncExtensions === 'number' ? extensionManager.loadingAsyncExtensions : 0;
  const stuck = current - loadingBefore;
  if (stuck <= 0) return;
  extensionManager.__nwAbandonedExtensionLoads = (extensionManager.__nwAbandonedExtensionLoads || 0) + stuck;
  extensionManager.loadingAsyncExtensions = loadingBefore;
  // 还没分到 worker 的条目：摘掉并 reject，其 catch 链会消耗上面的 abandoned 计数
  if (Array.isArray(extensionManager.pendingExtensions) && extensionManager.pendingExtensions.length > pendingBefore) {
    const removed = extensionManager.pendingExtensions.splice(pendingBefore);
    removed.forEach(entry => {
      try {
        if (entry && typeof entry.reject === 'function') entry.reject(new Error('Extension loading abandoned after timeout'));
      } catch (e) {
        // ignore
      }
    });
  }
  // 已分到 worker 的条目：让它们的 Promise settle；worker 晚到时的 onWorkerInit 再次调用 resolve/reject 是 no-op
  if (extensionManager.pendingWorkers) {
    const before = new Set(workerIdsBefore || []);
    Object.keys(extensionManager.pendingWorkers).forEach(id => {
      if (before.has(id)) return;
      const info = extensionManager.pendingWorkers[id];
      try {
        if (info && typeof info.reject === 'function') info.reject(new Error('Extension loading abandoned after timeout'));
      } catch (e) {
        // ignore
      }
    });
  }
  if (extensionManager.loadingAsyncExtensions === 0 &&
      Array.isArray(extensionManager.asyncExtensionsLoadedCallbacks) &&
      extensionManager.asyncExtensionsLoadedCallbacks.length) {
    const callbacks = extensionManager.asyncExtensionsLoadedCallbacks;
    extensionManager.asyncExtensionsLoadedCallbacks = [];
    callbacks.forEach(cb => {
      try { cb.resolve(); } catch (e) { /* ignore */ }
    });
  }
};

/**
 * 带超时的扩展加载：超时后释放挂起的加载计数并抛错，保证调用方能及时拿到
 * 失败结果、VM 也不会因为 loadingAsyncExtensions 卡在 > 0 而拖死 vm.addSprite。
 * @param {VM} vm
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
const loadExtensionWithTimeout = async (vm, url, timeoutMs) => {
  const extensionManager = vm && vm.extensionManager;
  if (!extensionManager || typeof extensionManager.loadExtensionURL !== 'function') {
    throw new Error('Extension manager not available');
  }
  ensureExtensionManagerGuard(extensionManager);
  const loadingBefore = typeof extensionManager.loadingAsyncExtensions === 'number' ? extensionManager.loadingAsyncExtensions : 0;
  const pendingBefore = Array.isArray(extensionManager.pendingExtensions) ? extensionManager.pendingExtensions.length : 0;
  const workerIdsBefore = extensionManager.pendingWorkers ? Object.keys(extensionManager.pendingWorkers) : [];
  let timer = null;
  let timedOut = false;
  const loadPromise = extensionManager.loadExtensionURL(url);
  if (loadPromise && typeof loadPromise.catch === 'function') {
    // 超时后底层加载才失败时不能变成 unhandled rejection
    loadPromise.catch(() => {});
  }
  try {
    await Promise.race([
      loadPromise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Extension loading timed out after ' + Math.round(timeoutMs / 1000) + 's'));
        }, timeoutMs);
      })
    ]);
  } catch (error) {
    if (timedOut) {
      releaseAbandonedExtensionLoads(extensionManager, loadingBefore, pendingBefore, workerIdsBefore);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * 新建角色不走 allAsyncExtensionsLoaded 的无限等待（见上方注释）。
 * 新角色本身没有任何扩展积木，不需要等其它扩展加载完。
 * @param {VM} vm
 * @param {string|object} spriteInput
 * @returns {Promise<void>}
 */
const addSpriteWithoutPendingExtensionWait = async (vm, spriteInput) => {
  const extensionManager = vm && vm.extensionManager;
  const hasPending = extensionManager &&
    typeof extensionManager.loadingAsyncExtensions === 'number' &&
    extensionManager.loadingAsyncExtensions > 0 &&
    typeof extensionManager.allAsyncExtensionsLoaded === 'function';
  if (!hasPending) {
    return vm.addSprite(spriteInput);
  }
  const original = extensionManager.allAsyncExtensionsLoaded;
  extensionManager.allAsyncExtensionsLoaded = () => undefined;
  try {
    return await vm.addSprite(spriteInput);
  } finally {
    extensionManager.allAsyncExtensionsLoaded = original;
  }
};

/* SOLO 舞台控制：绿旗 = 重头运行；暂停/继续 = 直接停/启 VM 的帧循环
   （scratch-vm 的 FrameLoop，stop 后所有线程原样冻结，start 后接着跑）。 */
const handleSoloStageControl = (vm, action) => {
  try {
    if (action === 'greenFlag') {
      if (vm.runtime && vm.runtime.frameLoop && vm.runtime.frameLoop.running === false) {
        vm.runtime.start();
      }
      vm.greenFlag();
      return { success: true, running: true };
    }
    if (action === 'pause') {
      if (vm.runtime && vm.runtime.frameLoop && vm.runtime.frameLoop.running) {
        vm.runtime.frameLoop.stop();
      }
      return { success: true, running: false };
    }
    if (action === 'resume') {
      if (vm.runtime && vm.runtime.frameLoop && vm.runtime.frameLoop.running === false) {
        vm.runtime.start();
      }
      return { success: true, running: true };
    }
    if (action === 'stop') {
      if (vm.runtime && vm.runtime.frameLoop && vm.runtime.frameLoop.running === false) {
        vm.runtime.start();
      }
      vm.stopAll();
      return { success: true, running: false };
    }
    if (action === 'getState') {
      // "在运行" = 帧循环转着且还有活线程；stopAll 后线程清空，
      // 按此判断按钮能正确回到"未运行"档位
      const loopRunning = !!(vm.runtime && vm.runtime.frameLoop && vm.runtime.frameLoop.running);
      const hasThreads = !!(vm.runtime && vm.runtime.threads && vm.runtime.threads.length > 0);
      return { success: true, running: loopRunning && hasThreads };
    }
    return { success: false, error: 'Unknown action: ' + action };
  } catch (e) {
    return { success: false, error: (e && e.message) || String(e) };
  }
};

const handleDetachedStageInput = (vm, inputData) => {
  try {
    if (inputData.type === 'mousedown' || inputData.type === 'mouseup' || inputData.type === 'mousemove') {
      const data = {
        x: inputData.x,
        y: inputData.y,
        canvasWidth: inputData.canvasWidth || 480,
        canvasHeight: inputData.canvasHeight || 360
      };
      if (inputData.type === 'mousedown') {
        data.isDown = true;
        data.button = inputData.button || 0;
      } else if (inputData.type === 'mouseup') {
        data.isDown = false;
        data.button = inputData.button || 0;
      }
      vm.postIOData('mouse', data);
    } else if (inputData.type === 'wheel') {
      vm.postIOData('mouseWheel', {
        deltaX: inputData.deltaX,
        deltaY: inputData.deltaY
      });
    } else if (inputData.type === 'keydown') {
      vm.postIOData('keyboard', {
        key: inputData.key,
        code: inputData.code,
        isDown: true
      });
    } else if (inputData.type === 'keyup') {
      vm.postIOData('keyboard', {
        key: inputData.key,
        code: inputData.code,
        isDown: false
      });
    }
  } catch (e) {
    // ignore
  }
};

const securityManager = {
  // Everything not specified here falls back to the scratch-gui security manager

  // Managed by Electron main process:
  canReadClipboard: () => true,
  canNotify: () => true,

  // Does not work in Electron:
  canGeolocate: () => false
};

// 宽容地解析模型发来的 JSON 参数。模型在长参数上偶发「完整 JSON 之后又跟了一段
// 重发内容」（输出自纠错重启），JSON.parse 会报 "Unexpected non-whitespace character
// after JSON at position N"。N 恰好是第一个完整 JSON 值的结束位置：截取前缀重新解析
// 就能救回这次调用，被忽略的尾部作为 warning 返回，模型也能据此修正自己的输出格式。
// 截断（"Unexpected end of JSON input"）无法救回，返回带提示的 error。
const parseJsonTolerantly = text => {
  const raw = String(text);
  try {
    return { value: JSON.parse(raw) };
  } catch (e) {
    const msg = String((e && e.message) || e);
    const afterMatch = msg.match(/after JSON at position (\d+)/i);
    if (afterMatch) {
      const end = Number(afterMatch[1]);
      try {
        const value = JSON.parse(raw.slice(0, end));
        const trailing = raw.slice(end).trim();
        return {
          value,
          warning: 'The text contained extra characters after a complete JSON value (at position ' + end +
            '); they were ignored. Trailing content: "' + (trailing.slice(0, 120) + (trailing.length > 120 ? '…' : '')) +
            '". Emit each JSON value exactly once.'
        };
      } catch (e2) { /* 前缀也解析不了：按原始错误处理 */ }
    }
    if (/end of JSON input|unterminated/i.test(msg)) {
      return { error: new Error(msg + '. The JSON looks truncated — if the parameters are very long, split the work into several smaller calls.') };
    }
    throw e;
  }
};

const USERNAME_KEY = 'tw:username';
const DEFAULT_USERNAME = 'player';

// Schema mapping each Scratch opcode to its parameter layout.
// args: array of {name, kind} where kind is 'input' or 'field', in visual order.
// substack: true for C-shaped blocks; substack2: true for control_if_else.
// 每个 opcode 的参数布局，直接对齐 scratch-blocks 的 args0 定义（顺序、名称、字段/输入类型）。
// DSL 是位置式的：parseDslLine 产出的 token 按下标落到这里声明的槽位上，所以顺序错一位
// 就会把值写进相邻参数（例如 data_addtolist 真实顺序是 ITEM,LIST，写成 LIST,ITEM 会把
// 数字当成列表名）。这张表由 scripts/gen-opcode-schema.js 从 scratch-blocks 生成，勿手改；
// 需要调整时改生成器，再执行 node scripts/gen-opcode-schema.js --write 重新写入。
//   kind: input  普通输入槽，shadow 指明 Scratch 给它的默认影子块类型
//   kind: field  下拉/变量字段，值直接写进 block.fields
//   kind: menu   看着像下拉、实际是带菜单影子块的输入槽（可插入 reporter）
//   bool: true   布尔（六边形）输入，没有影子块
//   default     从积木区拖出这块积木时该参数的默认值；DSL 省略它时填入这个值，
//               与用户拖出积木时的表现一致（以前会留下空槽，例如 repeat 不写次数就不执行）
//   options     固定选项下拉框的全部合法取值；不在其中的值会被校验拒绝，
//               因为 Scratch 对不认识的选项什么都不做
//   optionalBody: true  C 形块允许空 body（如单独的 control_stop "all"），不发 empty body 警告
//   hat: true   hat 积木，只能写在脚本的第一行
// argument_reporter_* 是自定义积木的参数报告器：VALUE 是字段（参数名），不是输入槽。
const OPCODE_SCHEMA = {
  argument_reporter_boolean: { args: [{ name: 'VALUE', kind: 'field' }] },
  argument_reporter_string_number: { args: [{ name: 'VALUE', kind: 'field' }] },
  control_all_at_once: { args: [], substack: true },
  control_clear_counter: { args: [] },
  control_create_clone_of: { args: [{ name: 'CLONE_OPTION', kind: 'menu', shadow: 'control_create_clone_of_menu', menuField: 'CLONE_OPTION' }] },
  control_delete_this_clone: { args: [] },
  control_for_each: { args: [{ name: 'VARIABLE', kind: 'field' }, { name: 'VALUE', kind: 'input', shadow: 'math_whole_number', default: 10 }], substack: true },
  control_forever: { args: [], substack: true },
  control_get_counter: { args: [] },
  control_if: { args: [{ name: 'CONDITION', kind: 'input', bool: true }], substack: true },
  control_if_else: { args: [{ name: 'CONDITION', kind: 'input', bool: true }], substack: true, substack2: true },
  control_incr_counter: { args: [] },
  control_repeat: { args: [{ name: 'TIMES', kind: 'input', shadow: 'math_whole_number', default: 10 }], substack: true },
  control_repeat_until: { args: [{ name: 'CONDITION', kind: 'input', bool: true }], substack: true },
  control_start_as_clone: { args: [], hat: true },
  control_stop: { args: [{ name: 'STOP_OPTION', kind: 'field', default: "all", options: ["all", "this script", "other scripts in sprite"] }], substack: true, optionalBody: true },
  control_wait: { args: [{ name: 'DURATION', kind: 'input', shadow: 'math_positive_number', default: 1 }] },
  control_wait_until: { args: [{ name: 'CONDITION', kind: 'input', bool: true }] },
  control_while: { args: [{ name: 'CONDITION', kind: 'input', bool: true }], substack: true },
  data_addtolist: { args: [{ name: 'ITEM', kind: 'input', shadow: 'text', default: "thing" }, { name: 'LIST', kind: 'field' }] },
  data_changevariableby: { args: [{ name: 'VARIABLE', kind: 'field' }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 1 }] },
  data_deletealloflist: { args: [{ name: 'LIST', kind: 'field' }] },
  data_deleteoflist: { args: [{ name: 'INDEX', kind: 'input', shadow: 'math_integer', default: 1 }, { name: 'LIST', kind: 'field' }] },
  data_hidelist: { args: [{ name: 'LIST', kind: 'field' }] },
  data_hidevariable: { args: [{ name: 'VARIABLE', kind: 'field' }] },
  data_insertatlist: { args: [{ name: 'ITEM', kind: 'input', shadow: 'text', default: "thing" }, { name: 'INDEX', kind: 'input', shadow: 'math_integer', default: 1 }, { name: 'LIST', kind: 'field' }] },
  data_itemnumoflist: { args: [{ name: 'ITEM', kind: 'input', shadow: 'text', default: "thing" }, { name: 'LIST', kind: 'field' }] },
  data_itemoflist: { args: [{ name: 'INDEX', kind: 'input', shadow: 'math_integer', default: 1 }, { name: 'LIST', kind: 'field' }] },
  data_lengthoflist: { args: [{ name: 'LIST', kind: 'field' }] },
  data_listcontainsitem: { args: [{ name: 'LIST', kind: 'field' }, { name: 'ITEM', kind: 'input', shadow: 'text', default: "thing" }] },
  data_replaceitemoflist: { args: [{ name: 'INDEX', kind: 'input', shadow: 'math_integer', default: 1 }, { name: 'LIST', kind: 'field' }, { name: 'ITEM', kind: 'input', shadow: 'text', default: "thing" }] },
  data_setvariableto: { args: [{ name: 'VARIABLE', kind: 'field' }, { name: 'VALUE', kind: 'input', shadow: 'text', default: 0 }] },
  data_showlist: { args: [{ name: 'LIST', kind: 'field' }] },
  data_showvariable: { args: [{ name: 'VARIABLE', kind: 'field' }] },
  event_broadcast: { args: [{ name: 'BROADCAST_INPUT', kind: 'menu', shadow: 'event_broadcast_menu', menuField: 'BROADCAST_OPTION' }] },
  event_broadcastandwait: { args: [{ name: 'BROADCAST_INPUT', kind: 'menu', shadow: 'event_broadcast_menu', menuField: 'BROADCAST_OPTION' }] },
  event_whenbackdropswitchesto: { args: [{ name: 'BACKDROP', kind: 'field' }], hat: true },
  event_whenbroadcastreceived: { args: [{ name: 'BROADCAST_OPTION', kind: 'field' }], hat: true },
  event_whenflagclicked: { args: [], hat: true },
  event_whengreaterthan: { args: [{ name: 'WHENGREATERTHANMENU', kind: 'field', default: "LOUDNESS", options: ["LOUDNESS", "TIMER"] }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 10 }], hat: true },
  event_whenkeypressed: { args: [{ name: 'KEY_OPTION', kind: 'field', default: "space", options: ["space", "up arrow", "down arrow", "right arrow", "left arrow", "any", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] }], hat: true },
  event_whenstageclicked: { args: [], hat: true },
  event_whenthisspriteclicked: { args: [], hat: true },
  looks_backdropnumbername: { args: [{ name: 'NUMBER_NAME', kind: 'field', default: "number", options: ["number", "name"] }] },
  looks_changeeffectby: { args: [{ name: 'EFFECT', kind: 'field', default: "COLOR", options: ["COLOR", "FISHEYE", "WHIRL", "PIXELATE", "MOSAIC", "BRIGHTNESS", "GHOST"] }, { name: 'CHANGE', kind: 'input', shadow: 'math_number', default: 10 }] },
  looks_changesizeby: { args: [{ name: 'CHANGE', kind: 'input', shadow: 'math_number', default: 10 }] },
  looks_changestretchby: { args: [{ name: 'CHANGE', kind: 'input', shadow: 'math_number', default: 10 }] },
  looks_cleargraphiceffects: { args: [] },
  looks_costumenumbername: { args: [{ name: 'NUMBER_NAME', kind: 'field', default: "number", options: ["number", "name"] }] },
  looks_goforwardbackwardlayers: { args: [{ name: 'FORWARD_BACKWARD', kind: 'field', default: "forward", options: ["forward", "backward"] }, { name: 'NUM', kind: 'input', shadow: 'math_integer', default: 1 }] },
  looks_gotofrontback: { args: [{ name: 'FRONT_BACK', kind: 'field', default: "front", options: ["front", "back"] }] },
  looks_hide: { args: [] },
  looks_nextbackdrop: { args: [] },
  looks_nextcostume: { args: [] },
  looks_say: { args: [{ name: 'MESSAGE', kind: 'input', shadow: 'text', default: "Hello!" }] },
  looks_sayforsecs: { args: [{ name: 'MESSAGE', kind: 'input', shadow: 'text', default: "Hello!" }, { name: 'SECS', kind: 'input', shadow: 'math_number', default: 2 }] },
  looks_seteffectto: { args: [{ name: 'EFFECT', kind: 'field', default: "COLOR", options: ["COLOR", "FISHEYE", "WHIRL", "PIXELATE", "MOSAIC", "BRIGHTNESS", "GHOST"] }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 10 }] },
  looks_setsizeto: { args: [{ name: 'SIZE', kind: 'input', shadow: 'math_number', default: 100 }] },
  looks_setstretchto: { args: [{ name: 'STRETCH', kind: 'input', shadow: 'math_number', default: 100 }] },
  looks_show: { args: [] },
  looks_size: { args: [] },
  looks_switchbackdropto: { args: [{ name: 'BACKDROP', kind: 'menu', shadow: 'looks_backdrops', menuField: 'BACKDROP' }] },
  looks_switchbackdroptoandwait: { args: [{ name: 'BACKDROP', kind: 'menu', shadow: 'looks_backdrops', menuField: 'BACKDROP' }] },
  looks_switchcostumeto: { args: [{ name: 'COSTUME', kind: 'menu', shadow: 'looks_costume', menuField: 'COSTUME' }] },
  looks_think: { args: [{ name: 'MESSAGE', kind: 'input', shadow: 'text', default: "Hmm..." }] },
  looks_thinkforsecs: { args: [{ name: 'MESSAGE', kind: 'input', shadow: 'text', default: "Hmm..." }, { name: 'SECS', kind: 'input', shadow: 'math_number', default: 2 }] },
  motion_changexby: { args: [{ name: 'DX', kind: 'input', shadow: 'math_number', default: 10 }] },
  motion_changeyby: { args: [{ name: 'DY', kind: 'input', shadow: 'math_number', default: 10 }] },
  motion_direction: { args: [] },
  motion_glidesecstoxy: { args: [{ name: 'SECS', kind: 'input', shadow: 'math_number', default: 1 }, { name: 'X', kind: 'input', shadow: 'math_number', default: 0 }, { name: 'Y', kind: 'input', shadow: 'math_number', default: 0 }] },
  motion_glideto: { args: [{ name: 'SECS', kind: 'input', shadow: 'math_number', default: 1 }, { name: 'TO', kind: 'menu', shadow: 'motion_glideto_menu', menuField: 'TO' }] },
  motion_goto: { args: [{ name: 'TO', kind: 'menu', shadow: 'motion_goto_menu', menuField: 'TO' }] },
  motion_gotoxy: { args: [{ name: 'X', kind: 'input', shadow: 'math_number', default: 0 }, { name: 'Y', kind: 'input', shadow: 'math_number', default: 0 }] },
  motion_ifonedgebounce: { args: [] },
  motion_movesteps: { args: [{ name: 'STEPS', kind: 'input', shadow: 'math_number', default: 10 }] },
  motion_pointindirection: { args: [{ name: 'DIRECTION', kind: 'input', shadow: 'math_angle', default: 90 }] },
  motion_pointtowards: { args: [{ name: 'TOWARDS', kind: 'menu', shadow: 'motion_pointtowards_menu', menuField: 'TOWARDS' }] },
  motion_setrotationstyle: { args: [{ name: 'STYLE', kind: 'field', default: "left-right", options: ["left-right", "don't rotate", "all around"] }] },
  motion_setx: { args: [{ name: 'X', kind: 'input', shadow: 'math_number', default: 0 }] },
  motion_sety: { args: [{ name: 'Y', kind: 'input', shadow: 'math_number', default: 0 }] },
  motion_turnleft: { args: [{ name: 'DEGREES', kind: 'input', shadow: 'math_number', default: 15 }] },
  motion_turnright: { args: [{ name: 'DEGREES', kind: 'input', shadow: 'math_number', default: 15 }] },
  motion_xposition: { args: [] },
  motion_yposition: { args: [] },
  operator_add: { args: [{ name: 'NUM1', kind: 'input', shadow: 'math_number', default: "" }, { name: 'NUM2', kind: 'input', shadow: 'math_number', default: "" }] },
  operator_and: { args: [{ name: 'OPERAND1', kind: 'input', bool: true }, { name: 'OPERAND2', kind: 'input', bool: true }] },
  operator_contains: { args: [{ name: 'STRING1', kind: 'input', shadow: 'text', default: "hello" }, { name: 'STRING2', kind: 'input', shadow: 'text', default: "world" }] },
  operator_divide: { args: [{ name: 'NUM1', kind: 'input', shadow: 'math_number', default: "" }, { name: 'NUM2', kind: 'input', shadow: 'math_number', default: "" }] },
  operator_equals: { args: [{ name: 'OPERAND1', kind: 'input', shadow: 'text', default: "" }, { name: 'OPERAND2', kind: 'input', shadow: 'text', default: "" }] },
  operator_gt: { args: [{ name: 'OPERAND1', kind: 'input', shadow: 'text', default: "" }, { name: 'OPERAND2', kind: 'input', shadow: 'text', default: "" }] },
  operator_join: { args: [{ name: 'STRING1', kind: 'input', shadow: 'text', default: "hello" }, { name: 'STRING2', kind: 'input', shadow: 'text', default: "world" }] },
  operator_length: { args: [{ name: 'STRING', kind: 'input', shadow: 'text', default: "world" }] },
  operator_letter_of: { args: [{ name: 'LETTER', kind: 'input', shadow: 'math_whole_number', default: 1 }, { name: 'STRING', kind: 'input', shadow: 'text', default: "world" }] },
  operator_lt: { args: [{ name: 'OPERAND1', kind: 'input', shadow: 'text', default: "" }, { name: 'OPERAND2', kind: 'input', shadow: 'text', default: "" }] },
  operator_mathop: { args: [{ name: 'OPERATOR', kind: 'field', default: "abs", options: ["abs", "floor", "ceiling", "sqrt", "sin", "cos", "tan", "asin", "acos", "atan", "ln", "log", "e ^", "10 ^"] }, { name: 'NUM', kind: 'input', shadow: 'math_number', default: "" }] },
  operator_mod: { args: [{ name: 'NUM1', kind: 'input', shadow: 'math_number', default: "" }, { name: 'NUM2', kind: 'input', shadow: 'math_number', default: "" }] },
  operator_multiply: { args: [{ name: 'NUM1', kind: 'input', shadow: 'math_number', default: "" }, { name: 'NUM2', kind: 'input', shadow: 'math_number', default: "" }] },
  operator_not: { args: [{ name: 'OPERAND', kind: 'input', bool: true }] },
  operator_or: { args: [{ name: 'OPERAND1', kind: 'input', bool: true }, { name: 'OPERAND2', kind: 'input', bool: true }] },
  operator_random: { args: [{ name: 'FROM', kind: 'input', shadow: 'math_number', default: 1 }, { name: 'TO', kind: 'input', shadow: 'math_number', default: 10 }] },
  operator_round: { args: [{ name: 'NUM', kind: 'input', shadow: 'math_number', default: "" }] },
  operator_subtract: { args: [{ name: 'NUM1', kind: 'input', shadow: 'math_number', default: "" }, { name: 'NUM2', kind: 'input', shadow: 'math_number', default: "" }] },
  pen_changePenColorParamBy: { args: [{ name: 'COLOR_PARAM', kind: 'menu', shadow: 'pen_menu_colorParam', menuField: 'colorParam', default: "color", options: ["color", "saturation", "brightness", "transparency"] }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 10 }] },
  pen_changePenSizeBy: { args: [{ name: 'SIZE', kind: 'input', shadow: 'math_number', default: 1 }] },
  pen_clear: { args: [] },
  pen_penDown: { args: [] },
  pen_penUp: { args: [] },
  pen_setPenColorParamTo: { args: [{ name: 'COLOR_PARAM', kind: 'menu', shadow: 'pen_menu_colorParam', menuField: 'colorParam', default: "color", options: ["color", "saturation", "brightness", "transparency"] }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 50 }] },
  pen_setPenColorToColor: { args: [{ name: 'COLOR', kind: 'input', shadow: 'colour_picker' }] },
  pen_setPenSizeTo: { args: [{ name: 'SIZE', kind: 'input', shadow: 'math_number', default: 1 }] },
  pen_stamp: { args: [] },
  sensing_answer: { args: [] },
  sensing_askandwait: { args: [{ name: 'QUESTION', kind: 'input', shadow: 'text', default: "What's your name?" }] },
  sensing_coloristouchingcolor: { args: [{ name: 'COLOR', kind: 'input', shadow: 'colour_picker' }, { name: 'COLOR2', kind: 'input', shadow: 'colour_picker' }] },
  sensing_current: { args: [{ name: 'CURRENTMENU', kind: 'field', default: "YEAR", options: ["YEAR", "MONTH", "DATE", "DAYOFWEEK", "HOUR", "MINUTE", "SECOND"] }] },
  sensing_dayssince2000: { args: [] },
  sensing_distanceto: { args: [{ name: 'DISTANCETOMENU', kind: 'menu', shadow: 'sensing_distancetomenu', menuField: 'DISTANCETOMENU' }] },
  sensing_keypressed: { args: [{ name: 'KEY_OPTION', kind: 'menu', shadow: 'sensing_keyoptions', menuField: 'KEY_OPTION', default: "space", options: ["space", "up arrow", "down arrow", "right arrow", "left arrow", "any", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] }] },
  sensing_loudness: { args: [] },
  sensing_mousedown: { args: [] },
  sensing_mousex: { args: [] },
  sensing_mousey: { args: [] },
  sensing_of: { args: [{ name: 'PROPERTY', kind: 'field', default: "x position", options: ["x position", "y position", "direction", "costume #", "costume name", "size", "volume", "backdrop #", "backdrop name"] }, { name: 'OBJECT', kind: 'menu', shadow: 'sensing_of_object_menu', menuField: 'OBJECT' }] },
  sensing_resettimer: { args: [] },
  sensing_setdragmode: { args: [{ name: 'DRAG_MODE', kind: 'field', default: "draggable", options: ["draggable", "not draggable"] }] },
  sensing_timer: { args: [] },
  sensing_touchingcolor: { args: [{ name: 'COLOR', kind: 'input', shadow: 'colour_picker' }] },
  sensing_touchingobject: { args: [{ name: 'TOUCHINGOBJECTMENU', kind: 'menu', shadow: 'sensing_touchingobjectmenu', menuField: 'TOUCHINGOBJECTMENU' }] },
  sensing_username: { args: [] },
  sound_changeeffectby: { args: [{ name: 'EFFECT', kind: 'field', default: "PITCH", options: ["PITCH", "PAN"] }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 10 }] },
  sound_changevolumeby: { args: [{ name: 'VOLUME', kind: 'input', shadow: 'math_number', default: -10 }] },
  sound_cleareffects: { args: [] },
  sound_play: { args: [{ name: 'SOUND_MENU', kind: 'menu', shadow: 'sound_sounds_menu', menuField: 'SOUND_MENU' }] },
  sound_playuntildone: { args: [{ name: 'SOUND_MENU', kind: 'menu', shadow: 'sound_sounds_menu', menuField: 'SOUND_MENU' }] },
  sound_seteffectto: { args: [{ name: 'EFFECT', kind: 'field', default: "PITCH", options: ["PITCH", "PAN"] }, { name: 'VALUE', kind: 'input', shadow: 'math_number', default: 100 }] },
  sound_setvolumeto: { args: [{ name: 'VOLUME', kind: 'input', shadow: 'math_number', default: 100 }] },
  sound_stopallsounds: { args: [] },
  sound_volume: { args: [] },
};

/**
 * hat 积木只能写在脚本的第一行。核心 hat 看 schema 上的 hat 标记，自定义积木的定义
 * （procedures_definition）本身就是 hat，扩展的 hat 看动态 schema 的 hat 标记。
 *
 * 不能按 opcode 是否以 "event_" 开头来判断：event_broadcast、event_broadcastandwait
 * 只是普通的堆叠积木，以前 insert_blocks 因此拒绝过以广播开头的插入内容。
 */
const isHatOpcode = (opcode, runtime) => {
  if (opcode === 'procedures_definition') return true;
  const schema = resolveBlockSchema(opcode, runtime);
  return !!(schema && schema.hat);
};

/** 已加载积木的全部 opcode：核心积木加上当前工程里已加载扩展的积木。 */
function knownOpcodes (runtime) {
  const names = Object.keys(OPCODE_SCHEMA);
  if (runtime && Array.isArray(runtime._blockInfo)) {
    runtime._blockInfo.forEach(category => {
      const blocks = category && Array.isArray(category.blocks) ? category.blocks : [];
      blocks.forEach(entry => {
        const name = entry && entry.json && (entry.json.opcode || entry.json.type);
        if (typeof name === 'string' && names.indexOf(name) === -1) names.push(name);
      });
    });
  }
  return names;
}

/**
 * 大小写写错的 opcode（Motion_MoveSteps）对应的标准写法；没有则为 null。
 * 只做大小写无关的匹配，拼错的字母不在这里纠正——那种情况交给 closestOpcode 给出建议。
 */
function canonicalOpcode (opcode, runtime) {
  const lower = String(opcode || '').toLowerCase();
  const match = knownOpcodes(runtime).find(name => name.toLowerCase() === lower);
  return match || null;
}

function editDistance (a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d = [];
  for (let r = 0; r < rows; r++) {
    d.push([r]);
    for (let c = 1; c < cols; c++) d[r][c] = r === 0 ? c : 0;
  }
  for (let r = 1; r < rows; r++) {
    for (let c = 1; c < cols; c++) {
      d[r][c] = Math.min(d[r - 1][c] + 1, d[r][c - 1] + 1,
        d[r - 1][c - 1] + (a[r - 1] === b[c - 1] ? 0 : 1));
    }
  }
  return d[rows - 1][cols - 1];
}

/** opcode 写错时最接近的积木名；差得太远时返回 null，免得给出误导性的建议。 */
function closestOpcode (opcode, runtime) {
  const lower = String(opcode || '').toLowerCase();
  if (!lower) return null;
  let best = null;
  let bestDistance = Infinity;
  knownOpcodes(runtime).forEach(name => {
    const distance = editDistance(lower, name.toLowerCase());
    if (distance < bestDistance) {
      bestDistance = distance;
      best = name;
    }
  });
  return best && bestDistance <= Math.max(2, Math.floor(lower.length / 3)) ? best : null;
}

/**
 * 把 DSL 文本按空行拆成多个脚本。源代码面板和 add_script 共用这一规则：模型经常在
 * 一次提交里写同一个角色的多个脚本，空行是它们的分隔。换行符兼容 LF 和 CRLF。
 * 只含注释和空白的片段不生成积木，直接跳过。
 */
function splitDslScripts (text) {
  return String(text == null ? '' : text)
    .split(/(?:\r?\n)[ \t]*(?:\r?\n)+/)
    .map(chunk => chunk.replace(/^\s+|\s+$/g, ''))
    .filter(chunk => chunk.split(/\r?\n/).some(line => {
      const trimmed = line.trim();
      return trimmed.length > 0 && trimmed.charAt(0) !== '#';
    }));
}

// 值原语（value primitive）：这些 opcode 本质是字面量/变量/列表取值器，只能出现在
// 参数槽里，不是可独立执行的积木。出现在 DSL 行首会被 validateParsedScript 拒绝；
// 出现在参数位置（如 (math_number 5)、(data_variable $x)）会被 argToInputValue 折叠成字面量。
const VALUE_PRIMITIVE_OPCODES = { math_number:1, math_integer:1, math_whole_number:1, math_positive_number:1, math_angle:1, text:1, colour_picker:1, note:1, matrix:1, data_variable:1, data_listcontents:1 };

// 工程快照里每块积木前面的编号，例如 "[b12] "。模型可能把快照里的脚本原样提交，
// 或者在自己的脚本里带上编号，解析时把编号去掉：它只用于引用积木，不是脚本的内容。
const DSL_BLOCK_ID_RE = /^\[[a-z]+\d+\]\s*/;

// Tokenize a string of positional arguments into parsed values.
// Handles: numbers, double-quoted strings, $variables, @lists, and (opcode args...) nested reporters.
function tokenizeArgs(argsStr) {
  const args = [];
  const s = String(argsStr == null ? '' : argsStr);
  const n = s.length;
  let i = 0;
  const isWhitespace = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  // Read a double-quoted string starting at s[i] === '"'; returns [value, nextIndex].
  // Escapes: \" \\ \n \r \t. Unknown escapes keep the backslash literally.
  const readString = (s, i) => {
    let j = i + 1; // skip opening quote
    let str = '';
    while (j < n) {
      if (s[j] === '\\' && j + 1 < n) {
        const esc = s[j + 1];
        if (esc === '"' || esc === '\\') {
          str += esc; // unescape \" -> " and \\ -> \
          j += 2;
          continue;
        }
        if (esc === 'n') { str += '\n'; j += 2; continue; }
        if (esc === 'r') { str += '\r'; j += 2; continue; }
        if (esc === 't') { str += '\t'; j += 2; continue; }
      }
      if (s[j] === '"') break;
      str += s[j];
      j++;
    }
    if (j >= n) {
      throw new Error('Unclosed string literal: "' + str + '"');
    }
    return [str, j + 1]; // past the closing quote
  };
  while (i < n) {
    while (i < n && isWhitespace(s[i])) i++;
    if (i >= n) break;
    const ch = s[i];
    if (ch === '"') {
      let str;
      [str, i] = readString(s, i);
      args.push(str);
    } else if (ch === '(') {
      i++; // skip opening paren
      let depth = 1;
      let inner = '';
      while (i < n && depth > 0) {
        if (s[i] === '"') {
          // consume a quoted string verbatim so parens inside it don't affect depth
          inner += s[i]; i++;
          while (i < n) {
            if (s[i] === '\\' && i + 1 < n && (s[i+1] === '"' || s[i+1] === '\\')) {
              inner += s[i]; inner += s[i+1]; i += 2; continue;
            }
            if (s[i] === '"') break;
            inner += s[i]; i++;
          }
          if (i < n) { inner += s[i]; i++; } // closing quote
        } else if (s[i] === '(') {
          depth++; inner += s[i]; i++;
        } else if (s[i] === ')') {
          depth--;
          if (depth === 0) { i++; break; }
          inner += s[i]; i++;
        } else {
          inner += s[i]; i++;
        }
      }
      if (depth > 0) {
        throw new Error('Unbalanced parentheses in: ' + s.substring(Math.max(0, i - 20), i));
      }
      // 去掉嵌套 reporter 前面的编号：([b7] opcode args...)
      inner = inner.replace(DSL_BLOCK_ID_RE, '');
      if (inner.replace(/\s+/g, '') === '') {
        // () 表示故意留空的槽位，例如 operator_and 的第一个操作数为空、第二个有值。
        // 以前没有这种写法，空布尔槽在序列化时会被跳过，后面的实参于是左移一格。
        args.push({ empty: true });
        continue;
      }
      // inner = "opcode args..."
      let subOpcode, subArgsStr;
      const wsMatch = inner.match(/\s/);
      if (wsMatch === null) {
        subOpcode = inner;
        subArgsStr = '';
      } else {
        const wsIdx = wsMatch.index;
        subOpcode = inner.substring(0, wsIdx);
        subArgsStr = inner.substring(wsIdx + 1);
      }
      args.push({ opcode: subOpcode, args: tokenizeArgs(subArgsStr) });
    } else if (ch === '$') {
      i++; // skip $
      if (s[i] === '"') {
        let name;
        [name, i] = readString(s, i);
        args.push({ variable: name });
      } else {
        let name = '';
        while (i < n && !isWhitespace(s[i])) name += s[i], i++;
        args.push({ variable: name });
      }
    } else if (ch === '@') {
      i++; // skip @
      if (s[i] === '"') {
        let name;
        [name, i] = readString(s, i);
        args.push({ list: name });
      } else {
        let name = '';
        while (i < n && !isWhitespace(s[i])) name += s[i], i++;
        args.push({ list: name });
      }
    } else if (ch === '%') {
      // define 体内的参数引用：%名称 → {argument: 名称}，由 argToInputValue
      // 折叠成 argument_reporter_* 描述符（类型按最近 define 的参数表翻转）。
      // 参数名含空白时写成带引号的形式：%"how high"。以前 % 只读到第一个空白，
      // 读回的 define jump (how high) 体内的 %how high 会在空格处断开，无法再应用。
      i++; // skip %
      while (i < n && isWhitespace(s[i])) i++;
      if (s[i] === '"') {
        let name;
        [name, i] = readString(s, i);
        args.push({ argument: name });
      } else {
        let name = '';
        while (i < n && !isWhitespace(s[i])) name += s[i], i++;
        args.push({ argument: name });
      }
    } else {
      // number or bareword: read until whitespace
      let token = '';
      while (i < n && !isWhitespace(s[i])) token += s[i], i++;
      // 单独成一项的积木编号（[b12]）不是参数：模型可能在某个参数前面也带上编号
      if (/^\[[a-z]+\d+\]$/.test(token)) continue;
      // 整数、小数和科学计数法（1e3）都按数字处理
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) {
        args.push(Number(token));
      } else {
        args.push(token);
      }
    }
  }
  return args;
}

// Convert a raw token (from tokenizeArgs) into an input value, applying variable/list/nested-reporter rules.
// `warnings` 是可选的数组：取值被自动改写时，原因记在这里反馈给模型，不再静默处理。
function argToInputValue(val, runtime, warnings) {
  if (val && typeof val === 'object') {
    if (val.empty === true) return val; // () 留空：由 createInputShadow 生成空槽
    if (val.variable !== undefined) {
      return { opcode: 'data_variable', fields: { VARIABLE: val.variable } };
    }
    if (val.list !== undefined) {
      return { opcode: 'data_listcontents', fields: { LIST: val.list } };
    }
    if (val.argument !== undefined) {
      // %参数：默认按字符串/数字报告器产出；类型翻转（bool → argument_reporter_boolean）
      // 与越界引用报错由 parseScratchDSL 的树遍历（applyArgumentRefs）完成。
      return { opcode: 'argument_reporter_string_number', fields: { VALUE: val.argument } };
    }
    if (val.opcode && VALUE_PRIMITIVE_OPCODES[val.opcode]) {
      // 值原语出现在参数位置：折叠成字面量（{variable}/{list} 简写、字符串或数字）
      // 直接返回，走常规 shadow 构建；不能保留 opcode 形态，否则会被
      // validateParsedScript 当成"值原语不是积木"拒绝，也会展开成残缺积木。
      const primArgs = Array.isArray(val.args) ? val.args : [];
      const prim0 = primArgs.length > 0 ? primArgs[0] : undefined;
      if (val.opcode === 'data_variable') {
        if (prim0 && typeof prim0 === 'object' && prim0.variable !== undefined) return prim0;
        return { variable: prim0 == null ? '' : String(prim0) };
      }
      if (val.opcode === 'data_listcontents') {
        if (prim0 && typeof prim0 === 'object' && prim0.list !== undefined) return prim0;
        return { list: prim0 == null ? '' : String(prim0) };
      }
      if (val.opcode === 'text' || val.opcode === 'colour_picker' ||
          val.opcode === 'note' || val.opcode === 'matrix') {
        return prim0 == null ? '' : String(prim0);
      }
      // math_*：trim 后可解析为数字则取数字，否则归 0（并说明原因）
      const trimmed = String(prim0 == null ? '' : prim0).trim();
      const num = Number(trimmed);
      if (trimmed !== '' && !isNaN(num)) return num;
      if (Array.isArray(warnings)) {
        warnings.push('(' + val.opcode + ' ' + trimmed + ') is not a number and was changed to 0.');
      }
      return 0;
    }
    if (val.opcode) {
      // 已经是描述符（带 fields、没有原始 token）的积木原样返回：参数报告器
      // （argument_reporter_*，%参数 传给自定义积木时生成）的参数在 fields 里，
      // 再按 token 解析一遍会把它的参数名丢掉。
      if (!Array.isArray(val.args) && val.fields) return val;
      return mapArgsToDescriptor(val.opcode, val.args, runtime, warnings);
    }
  }
  return val; // number or string
}

// Map an opcode + positional raw args to a block descriptor {opcode, inputs, fields}.
// 省略的参数填入 schema 记录的默认值（积木区拖出积木时的取值），不再留下空槽。
function mapArgsToDescriptor(opcode, rawArgs, runtime, warnings) {
  const schema = resolveBlockSchema(opcode, runtime);
  const inputs = {};
  const fields = {};
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  if (schema) {
    for (let i = 0; i < args.length; i++) {
      const argDef = schema.args[i];
      const val = args[i];
      if (!argDef) {
        inputs['ARG' + (i + 1)] = argToInputValue(val, runtime, warnings);
        continue;
      }
      if (argDef.kind === 'field') {
        if (val && typeof val === 'object') {
          if (val.variable !== undefined) {
            // $name 落在变量字段上就是"选这个变量"；落在别的字段上不成字符串
            // （那会得到 "[object Object]"），原样留给校验器报错。
            fields[argDef.name] = argDef.name === 'VARIABLE' ? val.variable : val;
          } else if (val.list !== undefined) {
            fields[argDef.name] = argDef.name === 'LIST' ? val.list : val;
          } else {
            inputs[argDef.name] = argToInputValue(val, runtime, warnings);
          }
        } else {
          fields[argDef.name] = String(val);
        }
      } else {
        inputs[argDef.name] = argToInputValue(val, runtime, warnings);
      }
    }
    const omitted = [];
    schema.args.forEach((argDef, i) => {
      if (i < args.length || argDef.bool || argDef.default === undefined) return;
      if (argDef.kind === 'field') fields[argDef.name] = argDef.default;
      else inputs[argDef.name] = argDef.default;
      omitted.push(argDef.name);
    });
    // 记下哪些参数是用默认值补上的，校验时如实告诉模型，而不是声称"Scratch 会用默认值"
    if (omitted.length) return { opcode, inputs, fields, omitted };
  } else {
    for (let i = 0; i < args.length; i++) {
      inputs['ARG' + (i + 1)] = argToInputValue(args[i], runtime, warnings);
    }
  }
  return { opcode, inputs, fields };
}

// Parse a single DSL line (already trimmed) into {opcode, args} where args is the raw token array.
// runtime 仅用于调用链统一透传（词法解析本身不依赖 schema）。
function parseDslLine(content, runtime) {
  void runtime;
  const wsMatch = content.match(/\s/);
  if (wsMatch === null) {
    return { opcode: content, args: [] };
  }
  const wsIdx = wsMatch.index;
  const opcode = content.substring(0, wsIdx);
  const argsStr = content.substring(wsIdx + 1);
  return { opcode, args: tokenizeArgs(argsStr) };
}

const isDefineLine = content => content === 'define' || content.indexOf('define ') === 0;
const isCallLine = content => content === 'call' || content.indexOf('call ') === 0;

// Parse a define hat line: `define walk (steps) <fast> warp=true`.
// 扫描规则：bareword → proccode 字面词；(名) → 文本参数（%s）；<名> → 布尔参数（%b）；
// warp=true|false 是标记，不进 proccode。proccode 按出现顺序用单空格连接。
// 返回树节点形态（与 body 节点同构），解析错误直接抛出（applyDslTextToTarget 统一捕获）。
function parseDefineLine(content, lineNo) {
  const rest = content.substring('define'.length);
  const proccodeParts = [];
  const argNames = [];
  const argTypes = [];
  let warp = false;
  let i = 0;
  const n = rest.length;
  const fail = msg => { throw new Error('line ' + lineNo + ': ' + msg); };
  while (i < n) {
    while (i < n && /\s/.test(rest[i])) i++;
    if (i >= n) break;
    const ch = rest[i];
    if (ch === '(' || ch === '<') {
      const isBool = ch === '<';
      const close = isBool ? '>' : ')';
      i++;
      let name = '';
      while (i < n && rest[i] !== close) { name += rest[i]; i++; }
      if (i >= n) fail('define 参数括号未闭合：' + ch + name);
      i++; // skip close
      if (name.trim() === '') fail('define 参数名不能为空：' + (isBool ? '<名称>' : '(名称)'));
      argNames.push(name);
      argTypes.push(isBool ? 'bool' : 'string');
      proccodeParts.push(isBool ? '%b' : '%s');
    } else {
      let word = '';
      while (i < n && !/\s/.test(rest[i])) { word += rest[i]; i++; }
      const warpMatch = word.match(/^warp=(true|false)$/);
      if (warpMatch) {
        warp = warpMatch[1] === 'true';
      } else {
        proccodeParts.push(word);
      }
    }
  }
  if (proccodeParts.length === 0) {
    fail('define 后必须有过程名（例如 define walk (steps) <fast>）');
  }
  return {
    opcode: 'procedures_definition',
    proc: { proccode: proccodeParts.join(' '), argNames, argTypes, warp },
    rawArgs: [],
    indent: 0,
    substack: [],
    substack2: [],
    lineNo
  };
}

// Parse a call line: `call "walk %s %b" 10 (operator_gt (sensing_timer) 5)`.
// call 后第一个 token 必须是加引号的原始 proccode（含 %s/%b 占位符）；
// 其余 token 按占位符顺序填充参数，原样保留到构建阶段再解析。
function parseCallLine(content, lineNo) {
  const rest = content.substring('call'.length);
  const firstChar = rest.match(/\S/);
  if (!firstChar || firstChar[0] !== '"') {
    throw new Error('line ' + lineNo + ': call 后第一个参数必须是加引号的 proccode（例如 call "walk %s" 10）');
  }
  const tokens = tokenizeArgs(rest);
  if (tokens.length === 0 || typeof tokens[0] !== 'string') {
    throw new Error('line ' + lineNo + ': call 后第一个参数必须是加引号的 proccode（例如 call "walk %s" 10）');
  }
  return {
    opcode: 'procedures_call',
    proccode: tokens[0],
    callArgs: tokens.slice(1),
    rawArgs: [],
    indent: 0,
    substack: [],
    substack2: [],
    lineNo
  };
}

// Convert a tree node (with rawArgs and child node arrays) into a block descriptor with substack/substack2.
function convertNode(node, runtime, warnings) {
  let descriptor;
  if (node.opcode === 'procedures_definition') {
    descriptor = { opcode: node.opcode, inputs: {}, fields: {}, proc: node.proc };
  } else if (node.opcode === 'procedures_call') {
    // callArgs 原样保留（原始 token），procedures_call 的输入在构建阶段按注册表解析
    descriptor = { opcode: node.opcode, inputs: {}, fields: {}, proccode: node.proccode, callArgs: node.callArgs };
  } else {
    descriptor = mapArgsToDescriptor(node.opcode, node.rawArgs, runtime, warnings);
  }
  if (node.lineNo !== undefined) descriptor.lineNo = node.lineNo;
  if (node.substack && node.substack.length > 0) {
    descriptor.substack = node.substack.map(child => convertNode(child, runtime, warnings));
  }
  if (node.substack2 && node.substack2.length > 0) {
    descriptor.substack2 = node.substack2.map(child => convertNode(child, runtime, warnings));
  }
  return descriptor;
}

// define 参数表 → {参数名: 'string'|'bool'}，供 %参数 类型翻转使用。
function procParamMap(proc) {
  const map = {};
  const names = (proc && proc.argNames) || [];
  const types = (proc && proc.argTypes) || [];
  names.forEach((nm, idx) => { map[nm] = types[idx] === 'bool' ? 'bool' : 'string'; });
  return map;
}

// 遍历描述符树（含 substack/substack2 与嵌套 reporter 描述符）：把 {argument} 生成的
// argument_reporter_string_number 按最近 define 的参数类型翻转成 boolean；不在任何
// define 参数表里的 %引用 记错误（仍保留 string_number 描述符，让构建有据可依）。
function applyArgumentRefs(desc, procMap, errors) {
  if (!desc || typeof desc !== 'object' || !desc.opcode) return;
  let map = procMap;
  if (desc.opcode === 'procedures_definition') {
    map = procParamMap(desc.proc);
  }
  const lineNo = desc.lineNo;
  if (desc.opcode === 'procedures_call' && Array.isArray(desc.callArgs)) {
    // call 的实参不放在 inputs 里，要单独处理：把 %参数 换成参数报告器描述符，类型按
    // 被调用积木的占位符和所在 define 的参数表决定。以前这里没有处理，%参数 被当成
    // 字面量传给另一个自定义积木，对方收到的是文字 "[object Object]"，布尔参数则变成空槽。
    const placeholders = String(desc.proccode || '').match(/%[sb]/g) || [];
    desc.callArgs = desc.callArgs.map((token, index) => {
      if (!token || typeof token !== 'object' || token.argument === undefined) return token;
      const nm = token.argument;
      if (!map || !Object.prototype.hasOwnProperty.call(map, nm)) {
        errors.push('line ' + (lineNo === undefined ? '?' : lineNo) + ': %' + nm +
          ' 不在最近的 define 参数列表中（%参数只能在 define 体内引用）');
        return token;
      }
      const asBoolean = placeholders[index] === '%b' || map[nm] === 'bool';
      return {
        opcode: asBoolean ? 'argument_reporter_boolean' : 'argument_reporter_string_number',
        fields: { VALUE: nm }
      };
    });
  }
  Object.keys(desc.inputs || {}).forEach(key => {
    const v = desc.inputs[key];
    if (!v || typeof v !== 'object' || !v.opcode) return;
    if (v.opcode === 'argument_reporter_string_number' || v.opcode === 'argument_reporter_boolean') {
      const f = v.fields && v.fields.VALUE;
      // argToInputValue 产出的是裸字符串（{VALUE: 'steps'}），构建期才展开成字段对象
      const nm = f && typeof f === 'object' ? f.value : f;
      if (map && Object.prototype.hasOwnProperty.call(map, nm)) {
        if (map[nm] === 'bool' && v.opcode !== 'argument_reporter_boolean') {
          desc.inputs[key] = { opcode: 'argument_reporter_boolean', fields: { VALUE: nm } };
        }
      } else {
        errors.push('line ' + (lineNo === undefined ? '?' : lineNo) + ': %' + nm +
          ' 不在最近的 define 参数列表中（%参数只能在 define 体内引用）');
      }
      return;
    }
    applyArgumentRefs(v, map, errors);
  });
  (desc.substack || []).forEach(s => applyArgumentRefs(s, map, errors));
  (desc.substack2 || []).forEach(s => applyArgumentRefs(s, map, errors));
}

// Convert a JSON block object (e.g. {"opcode":"...","inputs":{},"next":{...}}) to DSL text lines.
// IMPORTANT: the DSL is positional — parseDslLine/mapArgsToDescriptor map tokens onto
// OPCODE_SCHEMA[opcode].args by index. So arguments must be emitted in schema order,
// not "all inputs then all fields". Emitting them out of order silently swaps values
// between slots (e.g. data_setvariableto would take the number as VARIABLE and the
// variable name as VALUE, creating a bogus variable named after the value).
// Resolve a VARIABLE / LIST field to a real VM variable descriptor.
// The VM binds a block's variable field by ID: if the id is missing/unknown, Scratch
// auto-creates a *local* variable on the sprite named after whatever it finds, which is
// how a stray variable named after a value ends up on the sprite. So look the name up
// (local first, then stage) and create the variable when it genuinely does not exist,
// always returning a concrete id.
function resolveVariableField(target, key, rawName) {
  const isList = key === 'LIST';
  const type = isList ? 'list' : '';
  const name = String(rawName == null ? '' : rawName);
  let variable = target.lookupVariableByNameAndType(name, type);
  if (!variable) {
    // Prefer creating globals on the stage so every sprite can see them, matching
    // how users normally declare variables in the editor.
    const stage = target.runtime && target.runtime.getTargetForStage ? target.runtime.getTargetForStage() : null;
    const owner = stage || target;
    const newId = 'aivar_' + Math.random().toString(36).slice(2, 10);
    if (isList) {
      owner.createVariable(newId, name, 'list');
    } else {
      owner.createVariable(newId, name, '');
    }
    variable = owner.lookupVariableByNameAndType(name, type) || { id: newId, name: name };
  }
  return { name: key, value: variable.name, id: variable.id, variableType: type };
}

// Resolve a broadcast message name to a real broadcast variable descriptor.
// Broadcast blocks bind by id just like variables; an id-less BROADCAST_OPTION renders
// blank and never fires, so create the message when it is genuinely new.
function resolveBroadcastField(target, rawName) {
  const name = String(rawName == null ? '' : rawName) || 'message1';
  const stage = target.runtime && target.runtime.getTargetForStage
    ? target.runtime.getTargetForStage()
    : null;
  const owner = stage || target;
  let msg = owner.lookupBroadcastByInputValue ? owner.lookupBroadcastByInputValue(name) : null;
  if (!msg) {
    const newId = 'aibcast_' + Math.random().toString(36).slice(2, 10);
    owner.createVariable(newId, name, 'broadcast_msg');
    msg = (owner.lookupBroadcastByInputValue && owner.lookupBroadcastByInputValue(name)) ||
      { id: newId, name: name };
  }
  return { name: 'BROADCAST_OPTION', value: msg.name, id: msg.id, variableType: 'broadcast_msg' };
}

// Which field carries the literal value inside each primitive shadow block.
const SHADOW_VALUE_FIELD = {
  math_number: 'NUM',
  math_integer: 'NUM',
  math_whole_number: 'NUM',
  math_positive_number: 'NUM',
  math_angle: 'NUM',
  text: 'TEXT',
  colour_picker: 'COLOUR',
  note: 'NOTE',
  matrix: 'MATRIX'
};

// 扩展积木动态 schema：OPCODE_SCHEMA 只覆盖核心积木，音乐/翻译等扩展积木的参数
// 布局要从 runtime._blockInfo（scratch-vm 注册扩展时生成的 scratch-blocks JSON）
// 现场推导。按 runtime 缓存命中结果（WeakMap<runtime, Map<opcode, schema>>）；
// 只缓存命中的 opcode——扩展可能稍后加载，未命中的下次必须重查。
const dynamicSchemaCache = new WeakMap();

// 把 runtime._blockInfo 里的一项块定义（{info, json}）转成与 OPCODE_SCHEMA 同构的
// schema：args 按 json.args0 的视觉顺序排列，substack/substack2 对齐 C 形分支。
function buildSchemaFromExtensionEntry(entry, category) {
  const args0 = Array.isArray(entry.json.args0) ? entry.json.args0 : [];
  const argInfoMap = (entry.info && entry.info.arguments) || {};
  const args = [];
  const schema = { args: args, dynamic: true };
  if (entry.info && entry.info.blockType === 'hat') schema.hat = true;
  // 扩展菜单的固定选项（全是字符串时才算固定），供校验和默认值使用
  const menuItems = menuName => {
    const menu = menuName && category && category.menuInfo && category.menuInfo[menuName];
    if (!menu || !Array.isArray(menu.items)) return null;
    return menu.items.every(item => typeof item === 'string') ? menu.items : null;
  };
  for (let i = 0; i < args0.length; i++) {
    const argJson = args0[i];
    const name = argJson && argJson.name;
    const type = argJson && argJson.type;
    if (!name) continue; // field_image / field_vertical_separator 等图标项没有 name
    if (type === 'input_value') {
      const argInfo = argInfoMap[name] || {};
      const argDef = { name: name, kind: 'input' };
      if (argInfo.menu && category && category.menuInfo && category.menuInfo[argInfo.menu] &&
          category.menuInfo[argInfo.menu].acceptReporters) {
        // 扩展菜单且接受报告器：输入槽 + 菜单影子块，与核心积木的 menu 形态一致
        // （影子块 id 与 scratch-vm _makeExtensionMenuId 的 `${id}_menu_${name}` 对齐）。
        argDef.kind = 'menu';
        argDef.shadow = (category.id || '') + '_menu_' + argInfo.menu;
        argDef.menuField = argInfo.menu;
        const menuOptions = menuItems(argInfo.menu);
        if (menuOptions && menuOptions.length) {
          argDef.options = menuOptions;
          argDef.default = argDef.options.indexOf(argInfo.defaultValue) >= 0 ? argInfo.defaultValue : menuOptions[0];
        }
      } else {
        switch (argInfo.type) {
          case 'Boolean':
            argDef.bool = true;
            break;
          case 'color':
            argDef.shadow = 'colour_picker';
            break;
          case 'angle':
            argDef.shadow = 'math_angle';
            break;
          case 'number':
            argDef.shadow = 'math_number';
            break;
          default:
            // 'string'、'note'、'matrix'、缺省都按文本影子处理
            argDef.shadow = 'text';
            break;
        }
        if (!argInfo.type && argJson.check === 'Boolean') {
          // info.arguments 缺失时退回 args0 的 check 标记（六边形布尔输入）
          delete argDef.shadow;
          argDef.bool = true;
        }
        // 扩展声明的默认值（getInfo 里的 defaultValue），省略参数时填入
        if (!argDef.bool && argInfo.defaultValue !== undefined &&
            (typeof argInfo.defaultValue === 'number' || typeof argInfo.defaultValue === 'string')) {
          argDef.default = argInfo.defaultValue;
        }
      }
      args.push(argDef);
    } else if (type === 'input_boolean') {
      args.push({ name: name, kind: 'input', bool: true });
    } else if (type === 'input_statement') {
      if (name === 'SUBSTACK') schema.substack = true;
      else if (name === 'SUBSTACK2') schema.substack2 = true;
      // 其它名字的子栈 DSL 无法表示，忽略
    } else if (type === 'field_dropdown' || type === 'field_number' || type === 'field_angle' ||
               type === 'field_colour' || type === 'field_text' || type === 'field_checkbox') {
      // 扩展的下拉/数值等字段直接存值（没有独立菜单块），走 block.fields
      const argInfo = argInfoMap[name] || {};
      const argDef = { name: name, kind: 'field' };
      const menuOptions = type === 'field_dropdown' ? menuItems(argInfo.menu) : null;
      if (menuOptions && menuOptions.length) {
        argDef.options = menuOptions;
        argDef.default = menuOptions.indexOf(argInfo.defaultValue) >= 0 ? argInfo.defaultValue : menuOptions[0];
      } else if (typeof argInfo.defaultValue === 'number' || typeof argInfo.defaultValue === 'string') {
        argDef.default = argInfo.defaultValue;
      }
      args.push(argDef);
    }
    // field_image / field_variable 等其它类型 → 忽略
  }
  return schema;
}

/**
 * Resolve a block's parameter schema: OPCODE_SCHEMA for core blocks, or a schema
 * derived on demand from runtime._blockInfo for loaded extension blocks.
 * Returns null when the opcode is unknown (no runtime, or extension not loaded).
 */
function resolveBlockSchema(opcode, runtime) {
  if (OPCODE_SCHEMA[opcode]) return OPCODE_SCHEMA[opcode];
  if (!runtime || !Array.isArray(runtime._blockInfo)) return null;
  let cache = dynamicSchemaCache.get(runtime);
  if (cache && cache.has(opcode)) return cache.get(opcode);
  let derived = null;
  for (let ci = 0; ci < runtime._blockInfo.length && !derived; ci++) {
    const category = runtime._blockInfo[ci];
    const blocks = category && category.blocks;
    if (!Array.isArray(blocks)) continue;
    for (let bi = 0; bi < blocks.length; bi++) {
      const entry = blocks[bi];
      // 按钮/分隔线等项没有 json；scratch-vm 把 opcode 放在 json.type（容错 json.opcode）
      if (!entry || !entry.json) continue;
      if ((entry.json.opcode || entry.json.type) !== opcode) continue;
      derived = buildSchemaFromExtensionEntry(entry, category);
      break;
    }
  }
  if (!derived) return null; // 未命中不缓存：扩展可能稍后加载
  if (!cache) {
    cache = new Map();
    dynamicSchemaCache.set(runtime, cache);
  }
  cache.set(opcode, derived);
  return derived;
}

function schemaArgFor(opcode, inputName, runtime) {
  const schema = resolveBlockSchema(opcode, runtime);
  if (!schema || !Array.isArray(schema.args)) return null;
  for (let i = 0; i < schema.args.length; i++) {
    if (schema.args[i].name === inputName) return schema.args[i];
  }
  return null;
}

/** 一个积木全部可以修改的参数名，modify_input 报错时用它提示模型。 */
function describeBlockArgs (opcode, runtime) {
  const schema = resolveBlockSchema(opcode, runtime);
  if (!schema) return 'unknown block, any input name is accepted';
  const names = schema.args.map(a => a.name);
  if (schema.substack) names.push('SUBSTACK');
  if (schema.substack2) names.push('SUBSTACK2');
  return names.join(', ') || 'none';
}

/**
 * modify_input 修改字段（下拉框、变量、列表、广播）时解析新值。返回 {field, warnings} 或 {error}。
 *
 * 以前 modify_input 只会往槽里放影子输入，字段原样不变，操作却返回成功——"换成上移键"
 * "把这个积木改成用 score 变量"这类常见修改因此全部无效。
 *
 * 取值规则：
 *   VARIABLE / LIST      "$name" 或 "name"。不带 $ 的名字必须已经存在，拼错时列出作用域内的名字；
 *                        带 $ 的与 DSL 一致，不存在时创建。
 *   BROADCAST_OPTION     广播名；不存在时创建并给出警告。
 *   固定选项的下拉框      必须是选项之一（只是大小写不同的按正确写法应用）。
 */
function resolveFieldValue (vm, target, argDef, text) {
  const warnings = [];
  const fieldName = argDef.name;
  const trimmed = String(text == null ? '' : text).trim();
  if (fieldName === 'VARIABLE' || fieldName === 'LIST') {
    const label = fieldName === 'LIST' ? 'List' : 'Variable';
    let variableName = trimmed;
    let allowCreate = false;
    if (variableName.charAt(0) === '$' || variableName.charAt(0) === '@') {
      allowCreate = true;
      variableName = variableName.substring(1).trim();
    }
    if (!variableName) return { error: fieldName + ' needs a ' + label.toLowerCase() + ' name.' };
    const type = fieldName === 'LIST' ? 'list' : '';
    const found = findDataVariable(vm, target, variableName, type);
    if (found.variable) {
      return {
        field: { name: fieldName, value: found.variable.name, id: found.variable.id, variableType: type },
        warnings: warnings
      };
    }
    if (!allowCreate) {
      return { error: 'The ' + label.toLowerCase() + ' was not changed. ' + found.error +
        ' Write "$' + variableName + '" instead if you want to create it.' };
    }
    warnings.push(label + ' "' + variableName + '" did not exist and was created.');
    return { field: resolveVariableField(target, fieldName, variableName), warnings: warnings };
  }
  if (fieldName === 'BROADCAST_OPTION') {
    const stage = target.runtime && target.runtime.getTargetForStage ? target.runtime.getTargetForStage() : null;
    const owner = stage || target;
    const existing = owner.lookupBroadcastByInputValue && owner.lookupBroadcastByInputValue(trimmed);
    if (!existing) warnings.push('Broadcast message "' + trimmed + '" did not exist and was created.');
    return { field: resolveBroadcastField(target, trimmed), warnings: warnings };
  }
  if (argDef.options && argDef.options.indexOf(trimmed) < 0) {
    const match = argDef.options.find(option => option.toLowerCase() === trimmed.toLowerCase());
    if (match) {
      warnings.push(fieldName + ' "' + trimmed + '" was applied as "' + match + '".');
      return { value: match, warnings: warnings };
    }
    let hint = null;
    let best = Infinity;
    argDef.options.forEach(option => {
      const distance = editDistance(trimmed.toLowerCase(), option.toLowerCase());
      if (distance < best) {
        best = distance;
        hint = option;
      }
    });
    if (hint && best > Math.max(2, Math.floor(trimmed.length / 3))) hint = null;
    return { error: fieldName + ' "' + trimmed + '" is not a valid option; Scratch would ignore it. Use one of: ' +
      argDef.options.slice(0, 12).map(option => '"' + option + '"').join(' | ') +
      (argDef.options.length > 12 ? ' | …' : '') + (hint ? ' Did you mean "' + hint + '"?' : '') };
  }
  return { field: { name: fieldName, value: trimmed, id: undefined }, warnings: warnings };
}

// Scratch's colour_picker field stores '#rrggbb'. Models often pass the decimal form
// used by the sb3 format (16711680), which would otherwise render as literal text.
function toHexColor(value) {
  if (typeof value === 'number' && isFinite(value)) {
    const n = Math.max(0, Math.min(0xffffff, Math.round(value)));
    return '#' + ('000000' + n.toString(16)).slice(-6);
  }
  const str = String(value == null ? '' : value).trim();
  if (/^#[0-9a-fA-F]{6}$/.test(str)) return str.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(str)) {
    return '#' + str[1] + str[1] + str[2] + str[2] + str[3] + str[3];
  }
  if (/^[0-9a-fA-F]{6}$/.test(str)) return '#' + str.toLowerCase();
  const asNum = Number(str);
  if (str !== '' && !isNaN(asNum)) return toHexColor(asNum);
  return '#0000ff';
}

function newAiBlockId() {
  return '_ai_' + Math.random().toString(36).substr(2, 9);
}

// ── 自定义积木（procedures_definition / procedures_call）注册表 ──
// proccode → {argIds, argNames, argTypes, warp}。call 与 define 之间的参数槽
// 靠 argumentids 对齐，构建时必须用注册表里的 id，不能两边各自生成。

/**
 * 扫描 target 现有积木中的 procedures_prototype，解析 mutation 组成注册表。
 * mutation 里的三个数组字段（argumentids/argumentnames/argumentdefaults）是
 * JSON 字符串；%s/%b 顺序无法从字段直接得知，用 proccode 中占位符出现顺序与
 * argumentnames 按下标对齐推导 argTypes。
 */
function collectProcRegistry(target) {
  const registry = new Map();
  const blocks = target && target.blocks && target.blocks._blocks ? target.blocks._blocks : {};
  Object.keys(blocks).forEach(id => {
    const b = blocks[id];
    if (!b || b.opcode !== 'procedures_prototype' || !b.mutation) return;
    const proccode = b.mutation.proccode;
    if (typeof proccode !== 'string') return;
    let argIds = [];
    let argNames = [];
    try { argIds = JSON.parse(b.mutation.argumentids || '[]'); } catch (e) { argIds = []; }
    try { argNames = JSON.parse(b.mutation.argumentnames || '[]'); } catch (e) { argNames = []; }
    if (!Array.isArray(argIds)) argIds = [];
    if (!Array.isArray(argNames)) argNames = [];
    const placeholders = proccode.match(/%[sb]/g) || [];
    registry.set(proccode, {
      argIds,
      argNames,
      argTypes: placeholders.map(ph => (ph === '%b' ? 'bool' : 'string')),
      warp: b.mutation.warp === 'true' || b.mutation.warp === true
    });
  });
  return registry;
}

/** 把解析得到的文本 define 登记进注册表：每个参数分配一个新 id。 */
function registerTextDefines(registry, defines) {
  (defines || []).forEach(proc => {
    registry.set(proc.proccode, {
      argIds: (proc.argNames || []).map(() => newAiBlockId()),
      argNames: proc.argNames || [],
      argTypes: proc.argTypes || [],
      warp: !!proc.warp
    });
  });
}

/**
 * 构建用的注册表：优先 parsed.procRegistry（applyDslTextToTarget 已把文本 define
 * 合并进去）；否则 fallback 到 VM 现有 define + 本段 parsed.defines——保证 AI 助手
 * 单脚本路径（parseScratchDSL → validateParsedScript → buildScriptBlocks）可用。
 */
function procRegistryForParsed(parsed, target) {
  if (parsed && parsed.procRegistry) return parsed.procRegistry;
  const registry = collectProcRegistry(target);
  registerTextDefines(registry, parsed ? parsed.defines : null);
  return registry;
}

/**
 * Create the shadow block occupying one input slot, choosing its type from OPCODE_SCHEMA
 * rather than from the JavaScript type of the value.
 *
 * The distinction is not cosmetic: `motion_pointindirection` needs a math_angle dial,
 * `sensing_touchingcolor` a colour_picker, `control_repeat` a whole-number field,
 * `sound_play` a sound dropdown, and `event_broadcast` a broadcast menu bound to a real
 * message id. Filling every slot with math_number/text yields blocks that look wrong and,
 * for menus and broadcasts, do not work at all.
 *
 * @returns {[object|null, object]} [shadow block to create (or null), input reference]
 */
function createInputShadow(target, parentId, opcode, inputName, value) {
  const argDef = schemaArgFor(opcode, inputName, target && target.runtime);

  // 用 () 故意留空的槽位：不创建影子积木，输入保持为空
  if (value && typeof value === 'object' && value.empty === true) {
    return [null, { name: inputName, block: null, shadow: null }];
  }

  const mkShadow = (shadowOpcode, fields) => {
    const sid = newAiBlockId();
    return [
      {
        id: sid, opcode: shadowOpcode, fields: fields, inputs: {},
        next: null, parent: parentId, shadow: true, topLevel: false, x: 0, y: 0
      },
      { name: inputName, block: sid, shadow: sid }
    ];
  };

  // Variable / list reporters requested explicitly as {VARIABLE: n} / {LIST: n}
  if (value && typeof value === 'object' && value.VARIABLE !== undefined) {
    return mkShadow('data_variable', { VARIABLE: resolveVariableField(target, 'VARIABLE', value.VARIABLE) });
  }
  if (value && typeof value === 'object' && value.LIST !== undefined) {
    return mkShadow('data_listcontents', { LIST: resolveVariableField(target, 'LIST', value.LIST) });
  }
  // 同上的小写形态：argToInputValue 把嵌套的值原语（如 (data_variable $x)）折叠成的字面量简写
  if (value && typeof value === 'object' && value.variable !== undefined) {
    return mkShadow('data_variable', { VARIABLE: resolveVariableField(target, 'VARIABLE', value.variable) });
  }
  if (value && typeof value === 'object' && value.list !== undefined) {
    return mkShadow('data_listcontents', { LIST: resolveVariableField(target, 'LIST', value.list) });
  }

  // Boolean (hexagonal) slots hold no shadow in Scratch; an empty condition is legal and
  // reads as false. A text shadow there breaks the block's shape.
  if (argDef && argDef.bool) {
    return [null, { name: inputName, block: null, shadow: null }];
  }

  // Menu-backed input: dropdown appearance, real input slot underneath.
  if (argDef && argDef.kind === 'menu') {
    if (argDef.shadow === 'event_broadcast_menu') {
      return mkShadow('event_broadcast_menu', { BROADCAST_OPTION: resolveBroadcastField(target, value) });
    }
    const menuField = argDef.menuField || inputName;
    return mkShadow(argDef.shadow, {
      [menuField]: { name: menuField, value: String(value == null ? '' : value), id: undefined }
    });
  }

  const shadowType = (argDef && argDef.shadow) || null;
  if (shadowType === 'colour_picker') {
    return mkShadow('colour_picker', { COLOUR: { name: 'COLOUR', value: toHexColor(value), id: undefined } });
  }
  if (shadowType && SHADOW_VALUE_FIELD[shadowType] && shadowType !== 'text') {
    const fieldName = SHADOW_VALUE_FIELD[shadowType];
    const num = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
    // A numeric slot given non-numeric text means the model put a string where Scratch
    // expects a number; keep it visible in a text shadow instead of silently zeroing it.
    if (isFinite(num) && String(value).trim() !== '') {
      return mkShadow(shadowType, { [fieldName]: { name: fieldName, value: num, id: undefined } });
    }
    return mkShadow('text', { TEXT: { name: 'TEXT', value: String(value == null ? '' : value), id: undefined } });
  }

  if (typeof value === 'number') {
    return mkShadow('math_number', { NUM: { name: 'NUM', value: value, id: undefined } });
  }
  if (typeof value === 'boolean') {
    return mkShadow('text', { TEXT: { name: 'TEXT', value: value ? 'true' : 'false', id: undefined } });
  }
  if (value === null || value === undefined) {
    return [null, { name: inputName, block: null, shadow: null }];
  }
  return mkShadow('text', { TEXT: { name: 'TEXT', value: String(value), id: undefined } });
}

/**
 * Turn a block descriptor tree into flat VM block records appended to `allBlocks`.
 * Handles nested reporters, SUBSTACK/SUBSTACK2 (array or single descriptor), `next`
 * chaining, menu/variable/broadcast fields, and parent wiring.
 * @param {object} procRegistry optional custom-procedure registry (proccode → {argIds,...});
 *        required when the tree contains procedures_definition / procedures_call
 * @returns {string|null} id of the created block
 */
function buildBlockStructure(scriptObj, target, allBlocks, procRegistry) {
  if (!scriptObj || !scriptObj.opcode) return null;
  const blockId = newAiBlockId();
  const inputs = {};
  const rawInputs = scriptObj.inputs || {};

  if (scriptObj.opcode === 'procedures_call') {
    // call 的输入键是 argumentid、带 mutation，构建形态与普通块差异太大，单独走。
    return buildProcedureCall(scriptObj, target, allBlocks, procRegistry);
  }

  if (scriptObj.opcode === 'procedures_definition') {
    // define hat：prototype shadow 挂在 custom_block 输入上（shadow:true, parent=definition），
    // 参数槽 id 用注册表里的，不得重新生成；身体由 buildScriptBlocks 的 next 链处理。
    const proc = scriptObj.proc || {};
    const entry = procRegistry ? procRegistry.get(proc.proccode) : null;
    if (!entry) return null;
    const protoId = newAiBlockId();
    const argDefaults = (entry.argTypes || []).map(t => (t === 'bool' ? 'false' : ''));
    allBlocks.push({
      id: protoId,
      opcode: 'procedures_prototype',
      inputs: {},
      fields: {},
      next: null,
      parent: blockId,
      shadow: true,
      topLevel: false,
      x: 0,
      y: 0,
      // mutation 的三个数组字段是 JSON 字符串；children 必须存在（mutationToXML 会遍历）
      mutation: {
        tagName: 'mutation',
        children: [],
        proccode: proc.proccode,
        argumentids: JSON.stringify(entry.argIds || []),
        argumentnames: JSON.stringify(entry.argNames || []),
        argumentdefaults: JSON.stringify(argDefaults),
        warp: entry.warp ? 'true' : 'false'
      }
    });
    inputs.custom_block = { name: 'custom_block', block: protoId, shadow: protoId };
  }

  Object.keys(rawInputs).forEach(key => {
    if (key === 'SUBSTACK' || key === 'SUBSTACK2') return; // handled after the block exists
    const slotDef = schemaArgFor(scriptObj.opcode, key, target && target.runtime);
    // 字段位置（下拉框、变量名）上不放输入：reporter 或 $x 写到了那里时由校验器报错，
    // 构建阶段直接忽略，不再往积木上挂一个它没有的输入
    if (slotDef && slotDef.kind === 'field') return;
    const val = rawInputs[key];
    if (val && typeof val === 'object' && val.opcode) {
      const nestedId = buildBlockStructure(val, target, allBlocks, procRegistry);
      if (nestedId) {
        inputs[key] = { name: key, block: nestedId, shadow: null };
        const nestedDef = allBlocks.find(ab => ab.id === nestedId);
        if (nestedDef) nestedDef.parent = blockId;
      }
      return;
    }
    const [shadowBlock, inputRef] = createInputShadow(target, blockId, scriptObj.opcode, key, val);
    if (shadowBlock) allBlocks.push(shadowBlock);
    if (inputRef && inputRef.block) inputs[key] = inputRef;
  });

  const fields = {};
  if (scriptObj.fields) {
    Object.keys(scriptObj.fields).forEach(key => {
      const argDef = schemaArgFor(scriptObj.opcode, key, target && target.runtime);
      // $x / @x 落在了别的字段上时值是对象：取出名字，不要把 "[object Object]" 写进积木
      let raw = scriptObj.fields[key];
      if (raw && typeof raw === 'object') {
        raw = raw.variable !== undefined ? raw.variable : (raw.list !== undefined ? raw.list : '');
      }
      // A model may place a menu value under `fields` even though Scratch models it as an
      // input slot; route it through the shadow path so the block still renders correctly.
      if (argDef && argDef.kind === 'menu') {
        const [shadowBlock, inputRef] = createInputShadow(target, blockId, scriptObj.opcode, key, raw);
        if (shadowBlock) allBlocks.push(shadowBlock);
        if (inputRef && inputRef.block) inputs[key] = inputRef;
        return;
      }
      if (key === 'VARIABLE') { fields[key] = resolveVariableField(target, 'VARIABLE', raw); return; }
      if (key === 'LIST') { fields[key] = resolveVariableField(target, 'LIST', raw); return; }
      if (key === 'BROADCAST_OPTION') { fields[key] = resolveBroadcastField(target, raw); return; }
      fields[key] = { name: key, value: String(raw), id: undefined };
    });
  }

  const blockDef = {
    id: blockId, opcode: scriptObj.opcode, next: null, parent: null,
    inputs: inputs, fields: fields, shadow: false, topLevel: false, x: 0, y: 0
  };
  allBlocks.push(blockDef);

  const subSource = scriptObj.substack || rawInputs.SUBSTACK;
  if (subSource) {
    const arr = Array.isArray(subSource) ? subSource : [subSource];
    const substackId = buildSubstackChain(arr, target, allBlocks, blockId, procRegistry);
    if (substackId) blockDef.inputs.SUBSTACK = { name: 'SUBSTACK', block: substackId, shadow: null };
  }
  const sub2Source = scriptObj.substack2 || rawInputs.SUBSTACK2;
  if (sub2Source) {
    const arr2 = Array.isArray(sub2Source) ? sub2Source : [sub2Source];
    const substack2Id = buildSubstackChain(arr2, target, allBlocks, blockId, procRegistry);
    if (substack2Id) blockDef.inputs.SUBSTACK2 = { name: 'SUBSTACK2', block: substack2Id, shadow: null };
  }

  if (scriptObj.next) {
    const nextId = buildBlockStructure(scriptObj.next, target, allBlocks, procRegistry);
    if (nextId) {
      blockDef.next = nextId;
      const nextDef = allBlocks.find(ab => ab.id === nextId);
      if (nextDef) nextDef.parent = blockId;
    }
  }

  return blockId;
}

/**
 * Build a procedures_call block: inputs keyed by argumentid（与 prototype 的
 * argumentids 对齐），mutation 记录 proccode + argumentids。
 * 参数槽规则：bool 槽接受嵌套报告器（走嵌套构建），裸 true/false 留空；
 * 其余值走 createInputShadow（数字/字符串 shadow），{variable}/{list} 简写转成
 * data_variable/data_listcontents 描述符走嵌套（与 argToInputValue 一致）。
 * 注册表查不到 proccode 时跳过创建（返回 null），校验阶段已报错。
 * @returns {string|null} id of the created call block
 */
function buildProcedureCall(scriptObj, target, allBlocks, procRegistry) {
  const entry = procRegistry ? procRegistry.get(scriptObj.proccode) : null;
  if (!entry) return null;
  const callId = newAiBlockId();
  const inputs = {};
  const placeholders = String(scriptObj.proccode).match(/%[sb]/g) || [];
  const callArgs = Array.isArray(scriptObj.callArgs) ? scriptObj.callArgs : [];
  const argIds = entry.argIds || [];
  const argTypes = entry.argTypes || [];
  for (let i = 0; i < placeholders.length && i < callArgs.length; i++) {
    const argId = argIds[i];
    if (!argId) break;
    let val = callArgs[i];
    // 原始 token 形态（{variable}/{list} 简写、{opcode, args} 嵌套 token）统一折叠：
    // 值原语变字面量/简写，其余变描述符——与普通积木参数走 argToInputValue 的规则一致。
    if (val && typeof val === 'object' && (val.variable !== undefined || val.list !== undefined ||
        (val.opcode && Array.isArray(val.args)))) {
      val = argToInputValue(val, target && target.runtime);
    }
    if (argTypes[i] === 'bool') {
      if (val && typeof val === 'object' && val.opcode) {
        const nestedId = buildBlockStructure(val, target, allBlocks, procRegistry);
        if (nestedId) {
          inputs[argId] = { name: argId, block: nestedId, shadow: null };
          const nestedDef = allBlocks.find(ab => ab.id === nestedId);
          if (nestedDef) nestedDef.parent = callId;
        }
      }
      // 裸 true/false（或布尔）与折叠后的字面量：布尔槽留空（Scratch 里即 false）
    } else if (val && typeof val === 'object' && val.opcode) {
      const nestedId = buildBlockStructure(val, target, allBlocks, procRegistry);
      if (nestedId) {
        inputs[argId] = { name: argId, block: nestedId, shadow: null };
        const nestedDef = allBlocks.find(ab => ab.id === nestedId);
        if (nestedDef) nestedDef.parent = callId;
      }
    } else if (val && typeof val === 'object' && (val.variable !== undefined || val.list !== undefined)) {
      // 折叠出的 {variable}/{list} 简写：转成 data_variable/data_listcontents 描述符走嵌套
      const nestedId = buildBlockStructure(argToInputValue(val, target && target.runtime), target, allBlocks, procRegistry);
      if (nestedId) {
        inputs[argId] = { name: argId, block: nestedId, shadow: null };
        const nestedDef = allBlocks.find(ab => ab.id === nestedId);
        if (nestedDef) nestedDef.parent = callId;
      }
    } else {
      const [shadowBlock, inputRef] = createInputShadow(target, callId, 'procedures_call', argId, val);
      if (shadowBlock) allBlocks.push(shadowBlock);
      if (inputRef && inputRef.block) inputs[argId] = inputRef;
    }
  }
  const callBlock = {
    id: callId,
    opcode: 'procedures_call',
    inputs,
    fields: {},
    next: null,
    parent: null,
    shadow: false,
    topLevel: false,
    x: 0,
    y: 0,
    mutation: {
      tagName: 'mutation',
      children: [],
      proccode: scriptObj.proccode,
      argumentids: JSON.stringify(argIds)
    }
  };
  allBlocks.push(callBlock);
  if (scriptObj.next) {
    const nextId = buildBlockStructure(scriptObj.next, target, allBlocks, procRegistry);
    if (nextId) {
      callBlock.next = nextId;
      const nextDef = allBlocks.find(ab => ab.id === nextId);
      if (nextDef) nextDef.parent = callId;
    }
  }
  return callId;
}

/** Build a vertical chain of blocks; returns the first block's id. */
function buildSubstackChain(substackArray, target, allBlocks, parentBlockId, procRegistry) {
  if (!Array.isArray(substackArray) || substackArray.length === 0) return null;
  let firstId = null;
  let prevId = null;
  for (let si = 0; si < substackArray.length; si++) {
    const subId = buildBlockStructure(substackArray[si], target, allBlocks, procRegistry);
    if (!subId) continue;
    if (firstId === null) firstId = subId;
    const curDef = allBlocks.find(ab => ab.id === subId);
    if (curDef) curDef.parent = prevId || parentBlockId;
    if (prevId) {
      const prevDef = allBlocks.find(ab => ab.id === prevId);
      if (prevDef) prevDef.next = subId;
    }
    prevId = subId;
  }
  return firstId;
}

/**
 * Build a complete top-level script (hat + body chain) from a parsed DSL result.
 * @returns {{blocks: Array, hatId: ?string, lastId: ?string}}
 */
/**
 * Splice a freshly built chain of blocks into an existing script.
 *
 * Scratch stores a stack as a singly linked list (`next`) plus a `parent` pointer, and
 * C-blocks hold their body under `inputs.SUBSTACK`. Inserting therefore means rewiring
 * exactly three links — predecessor→new, new tail→successor, successor→new tail — and
 * getting any of them wrong detaches the rest of the script into a floating stack.
 * Centralizing that here keeps every insert position consistent.
 *
 * @param {object} target the sprite/stage whose blocks are being edited
 * @param {Array} newBlocks flat block records to create (already linked among themselves)
 * @param {string} firstId id of the first block of the new chain
 * @param {string} lastId id of the last block of the new chain
 * @param {object} anchor {position, blockId} describing where to splice
 * @returns {{ok: boolean, error: ?string}}
 */
function spliceBlocksIntoScript(target, newBlocks, firstId, lastId, anchor) {
  const blocks = target.blocks;
  const position = anchor.position;
  const anchorBlock = anchor.blockId ? blocks.getBlock(anchor.blockId) : null;

  if (position !== 'body_start' && position !== 'body_end' && !anchorBlock) {
    return { ok: false, error: 'Anchor block not found' };
  }

  const create = () => newBlocks.forEach(b => blocks.createBlock(b));
  const firstDef = newBlocks.find(b => b.id === firstId);
  const lastDef = newBlocks.find(b => b.id === lastId);
  if (!firstDef || !lastDef) return { ok: false, error: 'New blocks were not built' };
  // Spliced blocks always live inside a script, never as their own stack.
  firstDef.topLevel = false;
  firstDef.x = 0;
  firstDef.y = 0;

  if (position === 'after') {
    const successorId = anchorBlock.next;
    create();
    blocks.getBlock(anchor.blockId).next = firstId;
    blocks.getBlock(firstId).parent = anchor.blockId;
    if (successorId) {
      blocks.getBlock(lastId).next = successorId;
      const successor = blocks.getBlock(successorId);
      if (successor) successor.parent = lastId;
    }
    return { ok: true };
  }

  if (position === 'before') {
    const parentId = anchorBlock.parent;
    const wasTopLevel = anchorBlock.topLevel;
    // Which link points at the anchor: a previous block's `next`, or a C-block's SUBSTACK?
    let parentBlock = parentId ? blocks.getBlock(parentId) : null;
    let branchInput = null;
    if (parentBlock) {
      if (parentBlock.next === anchor.blockId) {
        branchInput = null;
      } else if (parentBlock.inputs) {
        ['SUBSTACK', 'SUBSTACK2'].forEach(key => {
          if (parentBlock.inputs[key] && parentBlock.inputs[key].block === anchor.blockId) branchInput = key;
        });
      }
    }
    // Inserting before a hat block is meaningless — nothing can precede it.
    if (!parentBlock && !wasTopLevel) {
      return { ok: false, error: 'Anchor block has no parent and is not top level; cannot insert before it' };
    }
    if (isHatOpcode(anchorBlock.opcode, target && target.runtime)) {
      return { ok: false, error: 'Cannot insert before a hat block (' + anchorBlock.opcode +
        '). Use position "after" to put blocks under the hat.' };
    }
    create();
    const anchorNow = blocks.getBlock(anchor.blockId);
    blocks.getBlock(lastId).next = anchor.blockId;
    anchorNow.parent = lastId;
    if (parentBlock) {
      const parentNow = blocks.getBlock(parentId);
      if (branchInput) {
        parentNow.inputs[branchInput] = { name: branchInput, block: firstId, shadow: null };
      } else {
        parentNow.next = firstId;
      }
      blocks.getBlock(firstId).parent = parentId;
    } else {
      // The anchor was the top of its own stack; the new chain takes that role.
      const firstNow = blocks.getBlock(firstId);
      firstNow.topLevel = true;
      firstNow.x = anchorBlock.x || 0;
      firstNow.y = anchorBlock.y || 0;
      firstNow.parent = null;
      anchorNow.topLevel = false;
      blocks._addScript(firstId);
      blocks._deleteScript(anchor.blockId);
    }
    return { ok: true };
  }

  if (position === 'body_start' || position === 'body_end') {
    const cBlock = blocks.getBlock(anchor.blockId);
    if (!cBlock) return { ok: false, error: 'C-block not found' };
    const schema = resolveBlockSchema(cBlock.opcode, target && target.runtime);
    const branch = anchor.branch === 'else' ? 'SUBSTACK2' : 'SUBSTACK';
    if (!schema || (branch === 'SUBSTACK' && !schema.substack) || (branch === 'SUBSTACK2' && !schema.substack2)) {
      return { ok: false, error: cBlock.opcode + ' has no ' + (branch === 'SUBSTACK2' ? 'else branch' : 'body slot') +
        ', so it cannot receive blocks inside it. Use position "after" instead.' };
    }
    const existingFirstId = cBlock.inputs[branch] && cBlock.inputs[branch].block;
    create();
    if (!existingFirstId) {
      blocks.getBlock(anchor.blockId).inputs[branch] = { name: branch, block: firstId, shadow: null };
      blocks.getBlock(firstId).parent = anchor.blockId;
      return { ok: true };
    }
    if (position === 'body_start') {
      blocks.getBlock(anchor.blockId).inputs[branch] = { name: branch, block: firstId, shadow: null };
      blocks.getBlock(firstId).parent = anchor.blockId;
      blocks.getBlock(lastId).next = existingFirstId;
      const oldFirst = blocks.getBlock(existingFirstId);
      if (oldFirst) oldFirst.parent = lastId;
    } else {
      let tailId = existingFirstId;
      let guard = 0;
      while (blocks.getBlock(tailId) && blocks.getBlock(tailId).next && guard++ < 10000) {
        tailId = blocks.getBlock(tailId).next;
      }
      blocks.getBlock(tailId).next = firstId;
      blocks.getBlock(firstId).parent = tailId;
    }
    return { ok: true };
  }

  return { ok: false, error: 'Unknown position "' + position + '"' };
}

function buildScriptBlocks(parsed, target, options) {
  const opts = options || {};
  const procRegistry = procRegistryForParsed(parsed, target);
  const allBlocks = [];
  const hatId = parsed.hat ? buildBlockStructure(parsed.hat, target, allBlocks, procRegistry) : null;
  let prevId = hatId;
  let topId = hatId;
  (parsed.blocks || []).forEach(block => {
    const blockId = buildBlockStructure(block, target, allBlocks, procRegistry);
    if (!blockId) return;
    if (prevId) {
      const prevDef = allBlocks.find(b => b.id === prevId);
      if (prevDef) prevDef.next = blockId;
      const curDef = allBlocks.find(b => b.id === blockId);
      if (curDef) curDef.parent = prevId;
    } else if (opts.topLevel !== false) {
      // Body-only script (no hat): the first block becomes the top-level one
      if (!topId) topId = blockId;
    }
    prevId = blockId;
  });
  // 顶层积木的位置：调用方指定了就用它；否则摆到积木区的空白处。
  // 以前是在 (100–300, 100–300) 里随机取值，几个新脚本会全部叠在同一小块区域里。
  if (opts.topLevel !== false && topId) {
    const topDef = allBlocks.find(b => b.id === topId);
    if (topDef) {
      topDef.topLevel = true;
      const position = (typeof opts.x === 'number' && typeof opts.y === 'number')
        ? { x: opts.x, y: opts.y }
        : findFreeScriptPosition(target,
          dslLinesFromBlocks(recordsById(allBlocks), topId, target && target.runtime), opts.reserved, opts.ignoreExisting);
      topDef.x = Math.round(position.x);
      topDef.y = Math.round(position.y);
    }
  }
  return { blocks: allBlocks, hatId: hatId, lastId: prevId, topId: topId };
}

/**
 * Validate a parsed DSL tree before touching the workspace.
 *
 * The point is to fail with a message the model can act on, and to fail *before* any
 * block is created — a half-applied script leaves the user's project in a state they
 * have to clean up by hand. Checks: unknown opcodes, hat blocks nested in a body,
 * C-blocks used without a body, argument counts, and non-numeric values in numeric slots.
 *
 * @returns {{errors: string[], warnings: string[]}}
 */
function validateParsedScript(parsed, target) {
  const errors = (parsed.errors || []).slice();
  const warnings = [];
  const spriteName = target && target.getName ? target.getName() : '';
  // 扩展积木动态 schema 的来源；无 target/runtime 时只能覆盖 OPCODE_SCHEMA 核心积木
  const runtime = target && target.runtime;

  const costumeNames = target && target.getCostumes
    ? target.getCostumes().map(c => c.name)
    : [];
  const soundNames = target && target.getSounds
    ? target.getSounds().map(s => s.name)
    : [];
  const spriteNames = target && target.runtime
    ? target.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName())
    : [];

  const isHat = opcode => isHatOpcode(opcode, runtime);

  // 字段写错或缺失时，告诉模型这个字段该怎么写
  const fieldHint = argDef => {
    if (argDef.name === 'VARIABLE') return 'Write it as a variable reference: $name (for example data_setvariableto $score 0).';
    if (argDef.name === 'LIST') return 'Write it as a list reference: @name.';
    if (argDef.name === 'BROADCAST_OPTION') return 'Write the name of a broadcast message in quotes.';
    if (argDef.options && argDef.options.length) return 'Use one of: ' + optionList(argDef.options) + '.';
    return 'Write the name in quotes.';
  };
  const optionList = options => {
    const quoted = options.slice(0, 8).map(option => '"' + option + '"');
    const text = quoted.join(' | ');
    return options.length > 8 ? text + ' | … (' + (options.length - 8) + ' more, see the block dictionary)' : text;
  };
  // 选项写错时最接近的一项；差得太远就不给建议，免得误导
  const bestOption = (text, options) => {
    let best = null;
    let bestDistance = Infinity;
    options.forEach(option => {
      const distance = editDistance(text.toLowerCase(), option.toLowerCase());
      if (distance < bestDistance) {
        bestDistance = distance;
        best = option;
      }
    });
    return best && bestDistance <= Math.max(2, Math.floor(text.length / 3)) ? best : null;
  };

  function checkDescriptor(desc, path, depth) {
    if (!desc || !desc.opcode) return;
    const opcode = desc.opcode;
    const schema = resolveBlockSchema(opcode, runtime);
    // 出错位置写积木所在的真实行号。以前嵌套在循环里的积木报的是"最外层第几块"，
    // 写在第 4 行的积木会被报成 line 2，模型按行号找不到要改的地方。
    const where = desc.lineNo !== undefined ? 'line ' + desc.lineNo + ' (' + opcode + ')' : path + ' (' + opcode + ')';

    /**
     * 固定选项的下拉框。Scratch 对不认识的选项什么都不做，积木看起来正常却不起作用，
     * 所以写错的值直接拒绝。只是大小写不同的按正确写法应用并给出警告。
     */
    function checkFixedOption (argDef, raw, store) {
      const text = String(raw);
      if (argDef.options.indexOf(text) >= 0) return;
      const match = argDef.options.find(option => option.toLowerCase() === text.toLowerCase());
      if (match) {
        if (store === 'fields') desc.fields[argDef.name] = match;
        else desc.inputs[argDef.name] = match;
        warnings.push(where + ': ' + argDef.name + ' "' + text + '" was applied as "' + match + '".');
        return;
      }
      const hint = bestOption(text, argDef.options);
      errors.push(where + ': ' + argDef.name + ' "' + text + '" is not a valid option; Scratch would ignore it. Use ' +
        optionList(argDef.options) + (hint ? ' Did you mean "' + hint + '"?' : ''));
    }

    // 字段类型的参数（下拉框、变量、列表、广播）：值直接写进积木的字段
    function checkFieldArg (argDef, raw) {
      const fieldName = argDef.name;
      if (raw && typeof raw === 'object') {
        const what = raw.variable !== undefined ? ('a variable reference ($' + raw.variable + ')') :
          (raw.list !== undefined ? ('a list reference (@' + raw.list + ')') : 'a reporter');
        errors.push(where + ': ' + fieldName + ' cannot be ' + what + '. ' + fieldHint(argDef) +
          ' The arguments of this block, in order, are: ' +
          (schema.args.map(a => a.name).join(', ') || 'none') + '.');
        return;
      }
      const text = String(raw).trim();
      if (text === '') {
        errors.push(where + ': ' + fieldName + ' is empty. ' + fieldHint(argDef));
        return;
      }
      if (argDef.options) {
        checkFixedOption(argDef, text, 'fields');
        return;
      }
      if ((fieldName === 'VARIABLE' || fieldName === 'LIST') && /^-?\d+(\.\d+)?$/.test(text)) {
        warnings.push(where + ': ' + fieldName + ' is the number "' + text + '", which looks like a value rather than a ' +
          (fieldName === 'VARIABLE' ? 'variable' : 'list') + ' name. The arguments of this block, in order, are: ' +
          schema.args.map(a => a.name).join(', ') + '.');
      }
    }

    if (opcode === 'procedures_definition' || opcode === 'procedures_call') {
      // 自定义积木不在 OPCODE_SCHEMA 里，先于 unknown-opcode 检查单独处理。
      if (opcode === 'procedures_definition') {
        if (depth > 0) {
          errors.push(where + ': hat blocks can only be the first line of a script, never nested ' +
            'inside a body or a C-block. Split this into a separate add_script operation.');
        }
        (desc.substack || []).forEach((s, i) => checkDescriptor(s, where + ' body[' + (i + 1) + ']', depth + 1));
        (desc.substack2 || []).forEach((s, i) => checkDescriptor(s, where + ' else[' + (i + 1) + ']', depth + 1));
        return;
      }
      // procedures_call：注册表查 define，占位符数与 callArgs 数对齐。
      const registry = procRegistryForParsed(parsed, target);
      const entry = desc.proccode ? registry.get(desc.proccode) : null;
      if (!entry) {
        const available = [];
        registry.forEach((value, proccode) => available.push('"' + proccode + '"'));
        errors.push(where + ': call 引用的自定义积木 "' + desc.proccode +
          '" 不存在：本批文本与当前角色中都没有该 define。' +
          (available.length ? '当前角色已有的自定义积木：' + available.join('、') + '。' : ''));
        return;
      }
      const placeholders = String(desc.proccode).match(/%[sb]/g) || [];
      const callArgs = Array.isArray(desc.callArgs) ? desc.callArgs : [];
      if (callArgs.length > placeholders.length) {
        errors.push(where + ': call 参数过多："' + desc.proccode + '" 只有 ' + placeholders.length +
          ' 个占位符，但提供了 ' + callArgs.length + ' 个参数。');
      }
      for (let pi = 0; pi < placeholders.length; pi++) {
        const ph = placeholders[pi];
        const val = pi < callArgs.length ? callArgs[pi] : undefined;
        // 空字符串 "" 是一个合法的实参（以前被当成"缺少参数"拒绝，面板读回的
        // call "walk %s" "" 于是无法再应用）；只有没给、或用 () 留空才算缺少。
        const isEmptySlot = val === undefined || val === null ||
          (val && typeof val === 'object' && val.empty === true);
        if (isEmptySlot) {
          if (ph === '%s') {
            errors.push(where + ': call 缺少参数：第 ' + (pi + 1) + ' 个占位符 %s 没有对应的实参。');
          } else {
            warnings.push(where + ': call 缺少参数：第 ' + (pi + 1) + ' 个占位符 %b 没有对应的实参，布尔槽留空。');
          }
          continue;
        }
        if (ph === '%b' && (val === true || val === false || val === 'true' || val === 'false')) {
          warnings.push(where + ': 布尔参数用 true/false 留空处理，建议放括号内布尔报告器');
        }
        if (val && typeof val === 'object' && val.opcode) {
          const converted = argToInputValue(val, runtime);
          // {variable}/{list} 折叠出的 data_variable/data_listcontents 是值原语形态，
          // 构建时会成为嵌套变量报告器，不按「值原语不是积木」报错。
          if (converted && typeof converted === 'object' && converted.opcode &&
              !VALUE_PRIMITIVE_OPCODES[converted.opcode]) {
            checkDescriptor(converted, where + ' → ' + ph, depth + 1);
          }
        }
      }
      (desc.substack || []).forEach((s, i) => checkDescriptor(s, where + ' body[' + (i + 1) + ']', depth + 1));
      (desc.substack2 || []).forEach((s, i) => checkDescriptor(s, where + ' else[' + (i + 1) + ']', depth + 1));
      return;
    }

    if (VALUE_PRIMITIVE_OPCODES[opcode]) {
      errors.push(where + ': 「' + opcode + '」是值原语（value primitive），不是积木。数值/文本应直接写在参数里（例如 motion_movesteps 10），或放进对应积木的参数槽。');
      return;
    }
    if (!schema) {
      // 写错 opcode 时给出能直接照做的提示：大小写写错的指出标准写法，拼错的给出最接近的积木。
      // 以前一律提示"来自未加载的扩展"，会把模型引去扩展库。
      const suggestion = closestOpcode(opcode, runtime);
      if (suggestion) {
        errors.push(where + ': unknown opcode "' + opcode + '". Did you mean "' + suggestion + '"?');
      } else {
        errors.push(where + ': unknown opcode "' + opcode + '". It is not a built-in block. Check the spelling ' +
          'against the block dictionary; if the block comes from an extension, load that extension first ' +
          '(install_extension), or create it with develop_extension.');
      }
      return;
    }
    if (depth > 0 && isHat(opcode)) {
      errors.push(where + ': hat blocks can only be the first line of a script, never nested ' +
        'inside a body or a C-block. Split this into a separate add_script operation.');
    }
    if ((schema.substack || schema.substack2) && !schema.optionalBody &&
        (!desc.substack || desc.substack.length === 0) &&
        (!desc.substack2 || desc.substack2.length === 0)) {
      warnings.push(where + ': C-block has an empty body. Indent the blocks that belong inside it by two spaces.');
    }
    if (!schema.substack && desc.substack && desc.substack.length > 0) {
      errors.push(where + ': this block has no body slot, but ' + desc.substack.length +
        ' block(s) were indented under it. Remove the indentation.');
    }
    if (!schema.substack2 && desc.substack2 && desc.substack2.length > 0) {
      errors.push(where + ': this block has no else branch, so "else" is not valid here.');
    }

    // Extra positional tokens land in ARG1/ARG2… which Scratch cannot render.
    Object.keys(desc.inputs || {}).forEach(key => {
      if (/^ARG\d+$/.test(key)) {
        errors.push(where + ': too many arguments. This block takes ' + schema.args.length +
          ' (' + (schema.args.map(a => a.name).join(', ') || 'none') + ').');
      }
    });

    const hasInput = argDef => Object.prototype.hasOwnProperty.call(desc.inputs || {}, argDef.name);
    const hasField = argDef => Object.prototype.hasOwnProperty.call(desc.fields || {}, argDef.name);

    schema.args.forEach(argDef => {
      if (!hasInput(argDef) && !hasField(argDef)) {
        if (argDef.bool) return; // 布尔槽留空是合法的
        if (argDef.kind === 'field') {
          // 变量、列表、广播、造型这类字段没有默认值，缺了积木就是不完整的
          errors.push(where + ': argument ' + argDef.name + ' is required and has no default. ' + fieldHint(argDef));
        } else {
          warnings.push(where + ': argument ' + argDef.name + ' is omitted and has no default; the slot is left empty.');
        }
        return;
      }
      if ((desc.omitted || []).indexOf(argDef.name) !== -1) {
        // 参数被省略，已经按积木区的默认值补上：如实说明用的是哪个值
        const filled = hasField(argDef) ? desc.fields[argDef.name] : desc.inputs[argDef.name];
        warnings.push(where + ': argument ' + argDef.name + ' was omitted; using Scratch\'s default (' +
          JSON.stringify(filled) + ').');
        return;
      }
      const raw = hasField(argDef) ? desc.fields[argDef.name] : desc.inputs[argDef.name];
      if (raw === undefined || raw === null) return;
      if (argDef.kind === 'field') {
        checkFieldArg(argDef, raw);
        return;
      }
      if (typeof raw === 'object' && raw.opcode) {
        // $var/@list 简写经 argToInputValue 展开成的 data_variable/data_listcontents
        // 描述符是合法取值器（序列化端会还原成 $x/@x），与 call 参数路径一致放行；
        // 其内部没有可再嵌套的输入，无需递归校验。
        if (!VALUE_PRIMITIVE_OPCODES[raw.opcode]) {
          checkDescriptor(raw, where + ' → ' + argDef.name, depth + 1);
        }
        return;
      }
      if (typeof raw === 'object') return; // () 留空，或 {VARIABLE}/{LIST} 简写
      if (argDef.kind === 'menu' && argDef.options) {
        checkFixedOption(argDef, raw, 'inputs');
        return;
      }
      if (argDef.shadow === 'colour_picker' && typeof raw === 'string' &&
          !/^#?[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(raw.trim())) {
        // toHexColor 会把它改成蓝色；不说明的话，模型以为自己设置的颜色生效了
        warnings.push(where + ': ' + argDef.name + ' "' + raw + '" is not a colour. Write it as "#rrggbb"; ' +
          'this value was changed to "#0000ff".');
        return;
      }
      const shadow = argDef.shadow;
      if (shadow && SHADOW_VALUE_FIELD[shadow] && shadow !== 'text' && shadow !== 'colour_picker') {
        const num = Number(String(raw).trim());
        if (String(raw).trim() === '' || isNaN(num)) {
          warnings.push(where + ': ' + argDef.name + ' expects a number but got "' + raw +
            '". It will be kept as text, which Scratch reads as 0 in arithmetic.');
        }
      }
    });

    // Dropdown values that reference project assets: a typo produces a block that
    // silently does nothing, so surface it while the model can still fix it.
    const menuChecks = [
      { opcodes: ['looks_switchcostumeto'], arg: 'COSTUME', pool: costumeNames, label: 'costume' },
      { opcodes: ['sound_play', 'sound_playuntildone'], arg: 'SOUND_MENU', pool: soundNames, label: 'sound' }
    ];
    menuChecks.forEach(check => {
      if (check.opcodes.indexOf(opcode) < 0 || check.pool.length === 0) return;
      const val = (desc.inputs || {})[check.arg] !== undefined
        ? (desc.inputs || {})[check.arg]
        : (desc.fields || {})[check.arg];
      if (val === undefined || val === null || typeof val === 'object') return;
      if (check.pool.indexOf(String(val)) < 0) {
        warnings.push(where + ': ' + check.label + ' "' + val + '" does not exist on ' +
          (spriteName || 'this sprite') + '. Available: ' + check.pool.join(', '));
      }
    });
    if (opcode === 'control_create_clone_of' || opcode === 'sensing_touchingobject' ||
        opcode === 'motion_goto' || opcode === 'motion_glideto' || opcode === 'motion_pointtowards') {
      const argName = schema.args.filter(a => a.kind === 'menu').map(a => a.name)[0];
      const val = argName ? (desc.inputs || {})[argName] : undefined;
      if (typeof val === 'string' && val.charAt(0) !== '_' && spriteNames.length &&
          spriteNames.indexOf(val) < 0) {
        warnings.push(where + ': "' + val + '" is neither a special value (_myself_, _mouse_, ' +
          '_edge_, _random_) nor an existing sprite. Available sprites: ' + spriteNames.join(', '));
      }
    }

    (desc.substack || []).forEach((s, i) => checkDescriptor(s, where + ' body[' + (i + 1) + ']', depth + 1));
    (desc.substack2 || []).forEach((s, i) => checkDescriptor(s, where + ' else[' + (i + 1) + ']', depth + 1));
  }

  if (parsed.hat) checkDescriptor(parsed.hat, 'line ' + (parsed.hat.lineNo || 1), 0);
  (parsed.blocks || []).forEach(b => {
    if (!b || !b.opcode) return;
    // parsed.blocks 是首行之后的全部积木，其中的 hat 一定不在脚本的第一行。以前只在
    // 嵌套层级大于 0 时才拒绝 hat，两个 hat 写在同一段文本里时会悄悄连成一条链，
    // 第二个脚本的积木改由第一个 hat 触发。
    if (isHat(b.opcode)) {
      errors.push('line ' + (b.lineNo || '?') + ' (' + b.opcode + '): a hat block can only be the first line of a ' +
        'script. Put each script in its own add_script operation, or separate the scripts with a blank line.');
      return;
    }
    checkDescriptor(b, 'line ' + (b.lineNo || '?'), 0);
  });
  return { errors: errors, warnings: warnings };
}

/** One place to phrase "nothing was changed" rejections so every caller reads alike. */
function formatValidationError(errors, scriptText) {
  const head = 'Script rejected before applying — the project was NOT modified. Fix these and retry:';
  const body = errors.map(e => '  - ' + e).join('\n');
  const tail = scriptText ? '\nScript text:\n' + String(scriptText).substring(0, 600) : '';
  return head + '\n' + body + tail;
}

/**
 * Serialize one live VM block back into a DSL line, walking OPCODE_SCHEMA in order.
 *
 * Emitting "all inputs then all fields" (the previous approach) breaks the round trip:
 * `data_addtolist` stores ITEM as an input and LIST as a field, so that order produced
 * `data_addtolist 100 @scores`, which parses back as list="100", item="scores". Walking
 * the schema keeps every token in the slot the parser will read it from.
 *
 * @param {object} blk block record from target.blocks._blocks
 * @param {object} blocks the whole _blocks map, for following input references
 * @param {number} depth recursion guard for nested reporters
 * @param {object} [runtime] VM runtime，用于扩展积木的动态 schema 解析
 * @returns {string} one DSL line without indentation
 */
function serializeBlockToDsl(blk, blocks, depth, runtime, idOf) {
  depth = depth || 0;
  if (!blk || !blk.opcode) return '';
  const escapeDsl = v => String(v)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  const quote = v => '"' + escapeDsl(v) + '"';
  // 变量/列表名：含空白、引号或反斜杠时用带引号形式（$"my var" / @"my list"）
  const nameToken = (prefix, name) => /[\s"\\]/.test(String(name))
    ? prefix + '"' + escapeDsl(name) + '"'
    : prefix + name;
  // %参数名：名称含空白、引号或反斜杠时用带引号的形式（%"how high"），解析端才能原样读回
  const argToken = name => /[\s"\\]/.test(String(name))
    ? '%"' + escapeDsl(name) + '"'
    : '%' + name;

  // Value of whatever sits in one input slot, as a DSL token.
  const tokenForInput = (inputName) => {
    const inp = blk.inputs && blk.inputs[inputName];
    if (!inp || !inp.block) return null;
    const sub = blocks[inp.block];
    if (!sub) return null;
    const isShadow = inp.block === inp.shadow;
    if (isShadow) {
      const valueField = SHADOW_VALUE_FIELD[sub.opcode];
      if (valueField && sub.fields && sub.fields[valueField]) {
        const raw = sub.fields[valueField].value;
        if (sub.opcode === 'text' || sub.opcode === 'colour_picker') return quote(raw);
        return String(raw);
      }
      if (sub.opcode === 'data_variable') return nameToken('$', sub.fields.VARIABLE.value);
      if (sub.opcode === 'data_listcontents') return nameToken('@', sub.fields.LIST.value);
      // Menu shadow (sound_sounds_menu, motion_goto_menu, event_broadcast_menu, …)
      const menuKeys = sub.fields ? Object.keys(sub.fields) : [];
      for (let i = 0; i < menuKeys.length; i++) {
        const mf = sub.fields[menuKeys[i]];
        const mfv = mf && typeof mf === 'object' ? mf.value : mf;
        if (mfv !== null && mfv !== undefined) return quote(mfv);
      }
      return null;
    }
    // A real reporter is plugged in
    if (sub.opcode === 'data_variable' && sub.fields && sub.fields.VARIABLE) {
      return nameToken('$', sub.fields.VARIABLE.value);
    }
    if (sub.opcode === 'data_listcontents' && sub.fields && sub.fields.LIST) {
      return nameToken('@', sub.fields.LIST.value);
    }
    // %参数 引用：还原成裸 %名称（不是括号包裹的报告器），与解析端的 %名称 token 对应
    if (sub.opcode === 'argument_reporter_string_number' || sub.opcode === 'argument_reporter_boolean') {
      const f = sub.fields && sub.fields.VALUE;
      const nm = f ? (typeof f === 'object' ? f.value : f) : '';
      return argToken(nm == null ? '' : nm);
    }
    if (depth > 6) return '(' + sub.opcode + ')'; // pathological nesting guard
    // idOf：给嵌套的 reporter 标上编号时使用，写成 ([b12] opcode …)；不传则与原来一样
    return '(' + (idOf ? '[' + idOf(sub.id) + '] ' : '') +
      serializeBlockToDsl(sub, blocks, depth + 1, runtime, idOf) + ')';
  };

  const tokenForField = (fieldName) => {
    const f = blk.fields && blk.fields[fieldName];
    if (!f) return null;
    const value = typeof f === 'object' ? f.value : f;
    if (value === null || value === undefined) return null;
    if (fieldName === 'VARIABLE') return nameToken('$', value);
    if (fieldName === 'LIST') return nameToken('@', value);
    return quote(value);
  };

  // 自定义积木三类块在 generic 分支前拦截（procedures_* 不在 OPCODE_SCHEMA，
  // argument_reporter 要还原成 %参数）。
  if (blk.opcode === 'procedures_definition') {
    const cb = blk.inputs && blk.inputs.custom_block ? blocks[blk.inputs.custom_block.block] : null;
    const mutation = (cb && cb.mutation) || {};
    const proccode = String(mutation.proccode == null ? '' : mutation.proccode);
    let argNames = [];
    try { argNames = JSON.parse(mutation.argumentnames || '[]'); } catch (e) { argNames = []; }
    if (!Array.isArray(argNames)) argNames = [];
    // argumentnames 与 proccode 占位符按下标 zip，还原 (名)/<名> 显示形式
    let ai = 0;
    const display = proccode.replace(/%[sb]/g, ph => {
      const nm = ai < argNames.length && argNames[ai] != null ? String(argNames[ai]) : 'arg' + (ai + 1);
      ai++;
      return ph === '%b' ? '<' + nm + '>' : '(' + nm + ')';
    });
    return 'define ' + display + (String(mutation.warp) === 'true' ? ' warp=true' : '');
  }
  if (blk.opcode === 'procedures_call') {
    const mutation = blk.mutation || {};
    const proccode = String(mutation.proccode == null ? '' : mutation.proccode);
    let argIds = [];
    try { argIds = JSON.parse(mutation.argumentids || '[]'); } catch (e) { argIds = []; }
    if (!Array.isArray(argIds)) argIds = [];
    const callParts = ['call', quote(proccode)];
    // 空的参数槽如果后面还有实参，必须写成 () 占位，否则后面的实参会在解析时左移一格
    let pendingEmpty = 0;
    argIds.forEach(argId => {
      const token = tokenForInput(argId);
      if (token === null) {
        pendingEmpty++;
        return;
      }
      while (pendingEmpty > 0) {
        callParts.push('()');
        pendingEmpty--;
      }
      callParts.push(token);
    });
    return callParts.join(' ');
  }
  if (blk.opcode === 'argument_reporter_string_number' || blk.opcode === 'argument_reporter_boolean') {
    const f = blk.fields && blk.fields.VALUE;
    const nm = f ? (typeof f === 'object' ? f.value : f) : '';
    return argToken(nm == null ? '' : nm);
  }

  const parts = [blk.opcode];
  // 核心积木直接命中 OPCODE_SCHEMA；扩展积木带 runtime 时走 _blockInfo 推导的动态 schema，
  // 无 runtime 且不在 OPCODE_SCHEMA → 走后面的 unknown best-effort 分支。
  const schema = resolveBlockSchema(blk.opcode, runtime);
  const usedInputs = {};
  const usedFields = {};

  if (schema && Array.isArray(schema.args)) {
    // 空的布尔槽如果后面还有实参，要写成 () 占位：以前直接跳过，读回的
    // (operator_and (operator_lt 1 2)) 再应用时，operator_lt 会落到第一个操作数的位置
    let pendingEmpty = 0;
    const flushEmpty = () => {
      while (pendingEmpty > 0) {
        parts.push('()');
        pendingEmpty--;
      }
    };
    for (let i = 0; i < schema.args.length; i++) {
      const argDef = schema.args[i];
      let token = null;
      if (argDef.kind === 'field') {
        token = tokenForField(argDef.name);
        if (token !== null) usedFields[argDef.name] = true;
      } else {
        token = tokenForInput(argDef.name);
        if (token !== null) {
          usedInputs[argDef.name] = true;
        } else {
          token = tokenForField(argDef.name);
          if (token !== null) usedFields[argDef.name] = true;
        }
      }
      // A boolean slot is legitimately empty; anything else needs a placeholder or
      // every later token would shift one slot left when parsed back.
      if (token === null) {
        if (argDef.bool) {
          pendingEmpty++;
          continue;
        }
        token = argDef.kind === 'field' || argDef.shadow === 'text' ? '""' : '0';
      }
      flushEmpty();
      parts.push(token);
    }
  } else {
    // Unknown opcode (extension block): best effort, inputs then fields.
    Object.keys(blk.inputs || {}).forEach(function(key) {
      if (key === 'SUBSTACK' || key === 'SUBSTACK2') return;
      const token = tokenForInput(key);
      if (token !== null) parts.push(token);
    });
    Object.keys(blk.fields || {}).forEach(function(key) {
      const token = tokenForField(key);
      if (token !== null) parts.push(token);
    });
  }
  return parts.join(' ');
}

/**
 * NeoWarp: 把一个 target（角色或舞台）的全部顶层脚本序列化为 DSL 文本。
 * 遍历 blocks._blocks 中的 topLevel 脚本，处理 SUBSTACK/SUBSTACK2 的 2 空格
 * 缩进与 else 行，输出与 AI 助手 getSpriteScripts 工具完全一致。
 *
 * @param {object} target VM target（vm.editingTarget 或按名查找的结果）
 * @returns {Array<{blockId: string, dsl: string}>}
 */
function collectTargetDsl(target) {
  const runtime = target && target.runtime; // 扩展积木序列化需要动态 schema
  const scripts = [];
  const allBlocks = target.blocks._blocks;
  Object.keys(allBlocks).forEach(function(blockId) {
    const b = allBlocks[blockId];
    if (!b.topLevel || b.parent !== null) return;
    // 漂浮值块（拖到画布上的独立 shadow/reporter）：不是可执行语句，序列化成注释行。
    // 解析端忽略 # 开头的行，这样面板自产文本重新应用时始终可用、不会校验失败。
    if (b.shadow === true || VALUE_PRIMITIVE_OPCODES[b.opcode] ||
        (b.opcode && b.opcode.indexOf('argument_reporter_') === 0)) {
      scripts.push({ blockId: blockId, dsl: '# 漂浮值块: ' + serializeBlockToDsl(b, allBlocks, 0, runtime) });
      return;
    }
    const dslLines = [];
    const emitBlock = (blk, ind) => {
      dslLines.push('  '.repeat(ind) + serializeBlockToDsl(blk, allBlocks, 0, runtime));
      if (blk.inputs && blk.inputs.SUBSTACK && blk.inputs.SUBSTACK.block) {
        let sub = allBlocks[blk.inputs.SUBSTACK.block];
        while (sub) {
          emitBlock(sub, ind + 1);
          sub = sub.next ? allBlocks[sub.next] : null;
        }
      }
      if (blk.inputs && blk.inputs.SUBSTACK2 && blk.inputs.SUBSTACK2.block) {
        dslLines.push('  '.repeat(ind) + 'else');
        let sub2 = allBlocks[blk.inputs.SUBSTACK2.block];
        while (sub2) {
          emitBlock(sub2, ind + 1);
          sub2 = sub2.next ? allBlocks[sub2.next] : null;
        }
      }
      if (blk.next) {
        if (blk.opcode === 'procedures_definition') {
          // define hat 的身体是 next 链：以 ind+1 缩进输出，重解析时才能回到 define 体内
          let sub = allBlocks[blk.next];
          while (sub) {
            emitBlock(sub, ind + 1);
            sub = sub.next ? allBlocks[sub.next] : null;
          }
        } else if (ind === 0) {
          emitBlock(allBlocks[blk.next], 0);
        }
      }
    };
    emitBlock(b, 0);
    scripts.push({ blockId: blockId, dsl: dslLines.join('\n') });
  });
  return scripts;
}

function convertBlockObjToDsl(obj, indent, runtime) {
  indent = indent || 0;
  var pad = '  '.repeat(indent);
  if (!obj || !obj.opcode) return [];

  var rawInputs = obj.inputs || {};
  var rawFields = obj.fields || {};

  var fieldValue = function(key) {
    var fv = rawFields[key];
    if (fv && typeof fv === 'object') fv = fv.value;
    return fv;
  };
  var escapeDslText = function(v) {
    return String(v)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
  };
  var nameToken = function(prefix, name) {
    return /[\s"\\]/.test(String(name)) ? prefix + '"' + escapeDslText(name) + '"' : prefix + name;
  };
  var encodeInput = function(val) {
    if (typeof val === 'number') return String(val);
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (typeof val === 'string') return '"' + escapeDslText(val) + '"';
    if (val && typeof val === 'object') {
      if (val.opcode) return '(' + convertBlockObjToDsl(val, 0, runtime).join(' ') + ')';
      // Variable/list reporter shorthand used by some callers
      if (val.VARIABLE) return '$' + val.VARIABLE;
      if (val.LIST) return '@' + val.LIST;
    }
    return null;
  };
  var encodeField = function(key) {
    var fv = fieldValue(key);
    if (fv === undefined || fv === null) return null;
    if (key === 'VARIABLE') return nameToken('$', fv);
    if (key === 'LIST') return nameToken('@', fv);
    return '"' + escapeDslText(fv) + '"';
  };

  var parts = [obj.opcode];
  // 扩展积木带 runtime 时走 _blockInfo 推导的动态 schema；否则只认 OPCODE_SCHEMA
  var schema = resolveBlockSchema(obj.opcode, runtime);
  var usedInputs = {};
  var usedFields = {};

  if (schema && Array.isArray(schema.args)) {
    // Walk the schema in order so each token lands in its declared slot.
    for (var ai = 0; ai < schema.args.length; ai++) {
      var argDef = schema.args[ai];
      var token = null;
      if (argDef.kind === 'field') {
        if (Object.prototype.hasOwnProperty.call(rawFields, argDef.name)) {
          token = encodeField(argDef.name);
          usedFields[argDef.name] = true;
        } else if (Object.prototype.hasOwnProperty.call(rawInputs, argDef.name)) {
          // Tolerate models that put a menu value under inputs
          token = encodeInput(rawInputs[argDef.name]);
          usedInputs[argDef.name] = true;
        }
      } else {
        if (Object.prototype.hasOwnProperty.call(rawInputs, argDef.name)) {
          token = encodeInput(rawInputs[argDef.name]);
          usedInputs[argDef.name] = true;
        } else if (Object.prototype.hasOwnProperty.call(rawFields, argDef.name)) {
          token = encodeField(argDef.name);
          usedFields[argDef.name] = true;
        }
      }
      // A missing middle argument would shift every later token, so emit a
      // placeholder to keep positions aligned.
      parts.push(token === null ? (argDef.kind === 'field' ? '""' : '0') : token);
    }
  }

  // Anything the schema didn't cover (unknown opcode, extra args) keeps the old
  // inputs-then-fields order as a best effort.
  Object.keys(rawInputs).forEach(function(key) {
    if (key === 'SUBSTACK' || key === 'SUBSTACK2' || usedInputs[key]) return;
    var token = encodeInput(rawInputs[key]);
    if (token !== null) parts.push(token);
  });
  Object.keys(rawFields).forEach(function(key) {
    if (usedFields[key]) return;
    var token = encodeField(key);
    if (token !== null) parts.push(token);
  });

  var lines = [pad + parts.join(' ')];
  // Substacks may arrive either under inputs.SUBSTACK or as obj.substack
  var subSource = (obj.inputs && obj.inputs.SUBSTACK) || obj.substack;
  if (subSource) {
    var subArr = Array.isArray(subSource) ? subSource : [subSource];
    subArr.forEach(function(b) {
      convertBlockObjToDsl(b, indent + 1, runtime).forEach(function(l) { lines.push(l); });
    });
  }
  var sub2Source = (obj.inputs && obj.inputs.SUBSTACK2) || obj.substack2;
  if (sub2Source) {
    lines.push(pad + 'else');
    var sub2Arr = Array.isArray(sub2Source) ? sub2Source : [sub2Source];
    sub2Arr.forEach(function(b) {
      convertBlockObjToDsl(b, indent + 1, runtime).forEach(function(l) { lines.push(l); });
    });
  }
  if (obj.next) {
    convertBlockObjToDsl(obj.next, indent, runtime).forEach(function(l) { lines.push(l); });
  }
  return lines;
}

// Parse Scratch block DSL text into {hat: descriptor, blocks: [descriptor, ...]}.
function parseScratchDSL(scriptText, target) {
  // 扩展积木动态 schema 来源（target.runtime）；变量/列表 id 解析仍在 buildBlockStructure
  const runtime = target && target.runtime;
  const warnings = [];
  const errors = [];
  const defines = []; // 本段文本中的自定义积木定义（proc 对象）
  const rawLines = String(scriptText == null ? '' : scriptText).split('\n');
  const parsedLines = [];
  for (let li = 0; li < rawLines.length; li++) {
    const line = rawLines[li];
    // 缩进按"列数"记录（tab 算两个空格）。层级不在这里折算，而是在建树时按相对关系
    // 确定：只要比 C 形积木缩进得更深，就算作它的内部。以前按"缩进列数 ÷ 2 取整"折算，
    // 缩进 1 格的积木会被挪到循环外面，一次缩进两级也会悄悄改变归属。
    const indentMatch = line.match(/^[\t ]*/);
    const indent = indentMatch ? indentMatch[0].replace(/\t/g, '  ').length : 0;
    const trimmed = line.replace(/^[\t ]+/, '').replace(DSL_BLOCK_ID_RE, '').replace(/\s+$/, '');
    if (trimmed.length === 0 || trimmed.charAt(0) === '#') continue;
    parsedLines.push({ indent, content: trimmed, lineNo: li + 1 });
  }

  if (parsedLines.length === 0) {
    return { hat: { opcode: 'event_whenflagclicked', inputs: {}, fields: {} }, hatExplicit: false, blocks: [], defines, warnings, errors };
  }

  // Determine hat. First line (indent 0) is the hat if it looks like one.
  // hatExplicit 区分"文本第一行就是 hat"和"没写 hat、自动补绿旗"：insert_blocks 和
  // 替换循环体只接受前一种情况之外的普通积木，以前靠文本是否以 "event_" 开头来猜。
  const firstLine = parsedLines[0];
  let hatDescriptor;
  let hatExplicit;
  let bodyStartIdx;
  if (isDefineLine(firstLine.content)) {
    // define 行是自定义积木的 hat：proccode/参数表由 parseDefineLine 扫描得出，
    // 身体从下一行开始（bodyStartIdx=1）。
    const node = parseDefineLine(firstLine.content, firstLine.lineNo);
    hatDescriptor = { opcode: 'procedures_definition', inputs: {}, fields: {}, proc: node.proc, lineNo: firstLine.lineNo };
    defines.push(node.proc);
    bodyStartIdx = 1;
    hatExplicit = true;
  } else {
    let firstParsed;
    try {
      firstParsed = parseDslLine(firstLine.content, runtime);
    } catch (e) {
      throw new Error('line ' + firstLine.lineNo + ': ' + e.message + ' (near: "' + firstLine.content.substring(0, 60) + '")');
    }
    const canonical = canonicalOpcode(firstParsed.opcode, runtime);
    if (canonical && canonical !== firstParsed.opcode) {
      warnings.push('line ' + firstLine.lineNo + ': opcode "' + firstParsed.opcode + '" was written as "' + canonical + '".');
      firstParsed.opcode = canonical;
    }
    // 是不是 hat 由积木定义决定：event_ 开头的并不都是 hat（event_broadcast 是普通积木）
    hatExplicit = isHatOpcode(firstParsed.opcode, runtime);
    if (hatExplicit) {
      hatDescriptor = mapArgsToDescriptor(firstParsed.opcode, firstParsed.args, runtime, warnings);
      hatDescriptor.lineNo = firstLine.lineNo;
      bodyStartIdx = 1;
    } else {
      hatDescriptor = { opcode: 'event_whenflagclicked', inputs: {}, fields: {} };
      bodyStartIdx = 0;
    }
  }

  // Build the body tree using a stack.
  const rootNodes = [];
  const stack = []; // entries: {node, indent, inElse}；indent 是该 C 形积木自己的缩进列数
  let prevNode = null;
  let prevIndent = 0;
  let prevHadSubstack = false;
  // 刚出现的 "else" 所属的 C 形积木：用来检查它下面的第一块积木有没有缩进
  let pendingElse = null;
  for (let bi = bodyStartIdx; bi < parsedLines.length; bi++) {
    const { indent, content, lineNo } = parsedLines[bi];

    if (content === 'else') {
      // Mark the matching C-block entry (same indent) as being in its else branch.
      // 只接受「同缩进且支持 else 分支（substack2）」的栈项；栈空、缩进对不上、
      // 或匹配项不支持 else 时报错，避免 else 被静默吞掉或错误归入其它积木。
      let elseMatched = false;
      for (let sj = stack.length - 1; sj >= 0; sj--) {
        const entrySchema = resolveBlockSchema(stack[sj].node.opcode, runtime);
        if (stack[sj].indent === indent && entrySchema && entrySchema.substack2) {
          if (stack[sj].inElse) {
            errors.push('line ' + lineNo + ': 同一个积木出现了两个 "else"，一个 if-else 只能有一个 else 分支。');
          } else {
            stack[sj].inElse = true;
          }
          pendingElse = stack[sj];
          elseMatched = true;
          break;
        }
      }
      if (!elseMatched) {
        errors.push('line ' + lineNo + ': "else" 没有匹配到同缩进的 if/if_else 积木。');
      }
      if (elseMatched) {
        // 把"前一块积木"视为这个 C 形积木本身，下一行缩进得更深时不会被误判为"缩进在没有内部空间的积木下"
        prevNode = pendingElse.node;
        prevIndent = pendingElse.indent;
        prevHadSubstack = true;
      }
      continue;
    }

    // define/call 行在 parseDslLine 之前拦截：它们的语法不是「opcode + 位置参数」。
    let node;
    let hasSubstack = false;
    if (isDefineLine(content)) {
      node = parseDefineLine(content, lineNo);
      defines.push(node.proc);
    } else if (isCallLine(content)) {
      node = parseCallLine(content, lineNo);
    } else {
      let parsed;
      try {
        parsed = parseDslLine(content, runtime);
      } catch (e) {
        throw new Error('line ' + lineNo + ': ' + e.message + ' (near: "' + content.substring(0, 60) + '")');
      }
      // 大小写写错的 opcode 按标准写法应用（Motion_MoveSteps → motion_movesteps）并说明
      const canonical = canonicalOpcode(parsed.opcode, runtime);
      if (canonical && canonical !== parsed.opcode) {
        warnings.push('line ' + lineNo + ': opcode "' + parsed.opcode + '" was written as "' + canonical + '".');
        parsed.opcode = canonical;
      }
      const schema = resolveBlockSchema(parsed.opcode, runtime);
      hasSubstack = !!(schema && (schema.substack === true || schema.substack2 === true));
      node = {
        opcode: parsed.opcode,
        rawArgs: parsed.args,
        indent,
        substack: [],
        substack2: []
      };
    }
    node.indent = indent;
    node.lineNo = lineNo;

    // "else" 下面的第一块积木必须比 else 缩进得更深。不缩进的话它会成为 if 之后的
    // 顶层积木、无条件执行——积木看起来在 else 里，实际完全不是。
    if (pendingElse && indent <= pendingElse.indent) {
      errors.push('line ' + lineNo + ': "' + node.opcode + '" is not indented under "else", so it would run after the ' +
        pendingElse.node.opcode + ' block instead of inside its else branch. Indent it by two more spaces, or remove ' +
        'the "else" line if it should run unconditionally.');
    }
    pendingElse = null;

    // Indenting under a block with no body slot would otherwise be silently dropped:
    // the line just becomes a sibling and the model never learns its nesting was lost.
    if (prevNode && indent > prevIndent && !prevHadSubstack) {
      errors.push('line ' + lineNo + ': "' + node.opcode + '" is indented under "' +
        prevNode.opcode + '", which has no body slot. Only C-blocks (repeat, forever, if, ...) ' +
        'can contain blocks. Remove the indentation.');
    }
    prevNode = node;
    prevIndent = indent;
    prevHadSubstack = hasSubstack;

    // 弹出所有缩进不小于当前行的 C 形积木：它们的内部到此结束
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    if (stack.length === 0) {
      rootNodes.push(node);
    } else {
      const top = stack[stack.length - 1];
      // 缩进不是两个空格的整数倍时提示一下；积木仍按"更深的缩进属于内部"归位
      if ((indent - top.indent) % 2 !== 0) {
        warnings.push('line ' + lineNo + ': "' + node.opcode + '" is indented by ' + (indent - top.indent) +
          ' space(s) inside "' + top.node.opcode + '"; use two spaces per level.');
      }
      if (top.inElse) {
        top.node.substack2.push(node);
      } else {
        top.node.substack.push(node);
      }
    }

    if (hasSubstack) {
      stack.push({ node, indent, inElse: false });
    }
  }

  const blocks = rootNodes.map(node => convertNode(node, runtime, warnings));
  // %参数 引用：按最近 define 的参数类型翻转 reporter 类型；define 体外引用记错误。
  // define hat 的身体是根节点列表，因此用它的参数表遍历全部根块。
  let hatProcMap = null;
  if (hatDescriptor && hatDescriptor.opcode === 'procedures_definition' && hatDescriptor.proc) {
    hatProcMap = procParamMap(hatDescriptor.proc);
  }
  applyArgumentRefs(hatDescriptor, null, errors);
  blocks.forEach(b => applyArgumentRefs(b, hatProcMap, errors));
  return { hat: hatDescriptor, hatExplicit, blocks, defines, warnings, errors };
}

/* ══════════════════════════════════════════════════════════════════════════
   角色 / 变量 / 列表工具的共用辅助
   这些工具原来各自内联解析目标与变量，导致三类问题：
     1. 变量查找用 Object.values(target.variables).find(byName)，不会像 Scratch
        那样回退到舞台，于是"给了 sprite_name 就改不到全局变量"；
     2. 查找不带类型，set_variable 传一个列表名会把数组覆盖成字符串；
     3. 报错只有 "Variable not found"，模型不知道有哪些名字可用、也不知道拼错了。
   统一到这里之后，作用域、类型、报错措辞在所有工具里保持一致。
   ══════════════════════════════════════════════════════════════════════════ */

/** 把数字形态的字符串转成数字，与 Scratch 自身的宽松类型一致。 */
function coerceScratchValue(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed === '') return value;
  const num = Number(trimmed);
  return isNaN(num) ? value : num;
}

const STAGE_ALIASES = ['stage', '_stage_', '舞台', 'background', 'backdrop'];

/**
 * 解析变量/列表所属的目标。
 * 不传 sprite_name（或写成 Stage）表示全局，落在舞台上。
 * @returns {{target: ?object, error: ?string}}
 */
function resolveDataTarget(vm, params) {
  const raw = params.spriteName || params.sprite_name || params.targetName;
  const stage = vm.runtime.getTargetForStage();
  if (params.targetId) {
    const byId = vm.runtime.getTargetById(params.targetId);
    if (byId) return { target: byId, error: null };
  }
  if (!raw || STAGE_ALIASES.indexOf(String(raw).trim().toLowerCase()) >= 0) {
    return { target: stage, error: null };
  }
  const name = String(raw);
  const found = vm.runtime.targets.find(t => !t.isStage && t.getName() === name);
  if (found) return { target: found, error: null };
  const available = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName());
  return {
    target: null,
    error: 'Sprite "' + name + '" not found. Available sprites: ' +
      (available.length ? available.join(', ') : '(none)') +
      '. Omit sprite_name to use the Stage (global scope).'
  };
}

/** 名字打错时给出最接近的候选，比单纯罗列全部更有用。 */
function closestName(name, candidates) {
  const lower = String(name).toLowerCase();
  let best = null;
  let bestScore = 0;
  candidates.forEach(candidate => {
    const c = candidate.toLowerCase();
    let score = 0;
    if (c === lower) score = 100;
    else if (c.indexOf(lower) >= 0 || lower.indexOf(c) >= 0) score = 60 + Math.min(20, c.length);
    else {
      // 共同前缀长度，够简单也够用
      let i = 0;
      while (i < c.length && i < lower.length && c[i] === lower[i]) i++;
      score = i * 4;
    }
    if (score > bestScore) { bestScore = score; best = candidate; }
  });
  return bestScore >= 8 ? best : null;
}

/**
 * 校验并整理 AI 手写（add_svg 工具）的 SVG：解析 XML、补齐 xmlns/width/height/viewBox、
 * 去掉脚本与事件属性，并按 viewBox 中心算出造型/背景的旋转中心。
 * @param {*} rawSvg AI 传入的 SVG 字符串
 * @returns {{ok: boolean, error?: string, svg?: string, width?: number, height?: number, centerX?: number, centerY?: number}}
 */
function prepareSvgArtwork(rawSvg) {
  if (typeof rawSvg !== 'string') {
    return { ok: false, error: 'svg must be a string of complete SVG markup.' };
  }
  let svgText = rawSvg.replace(/^\uFEFF/, '').trim();
  if (!svgText) {
    return { ok: false, error: 'svg is empty. Provide complete SVG markup, e.g. <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">...</svg>.' };
  }
  // 容忍模型把 SVG 包在 markdown 代码块里
  const fenced = svgText.match(/^```(?:svg|xml)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) svgText = fenced[1].trim();
  svgText = svgText.replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, '').trim();
  if (!/^<svg[\s>]/i.test(svgText)) {
    return { ok: false, error: 'svg must be complete SVG markup starting with <svg ...> with no extra text before or after it.' };
  }
  // 先补 xmlns 再解析：否则解析出的子元素没有 SVG 命名空间，序列化时可能被改写
  if (!/^<svg[^>]*\sxmlns\s*=/i.test(svgText)) {
    svgText = svgText.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  let doc;
  try {
    doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  } catch (e) {
    return { ok: false, error: 'svg could not be parsed as XML: ' + ((e && e.message) || String(e)) };
  }
  const root = doc.documentElement;
  const parserError = doc.getElementsByTagName('parsererror')[0] ||
    (root && String(root.localName).toLowerCase() === 'parsererror' ? root : null);
  if (parserError || !root || String(root.localName).toLowerCase() !== 'svg') {
    const detail = parserError ? String(parserError.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    return { ok: false, error: 'svg is not valid XML/SVG markup' + (detail ? ': ' + detail : '. Check that all tags are closed and quotes are balanced.') };
  }
  if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

  const toNumbers = value => String(value).trim().split(/[\s,]+/).map(Number);
  let viewBox = null;
  const rawViewBox = root.getAttribute('viewBox');
  if (rawViewBox) {
    const nums = toNumbers(rawViewBox);
    if (nums.length !== 4 || nums.some(n => !isFinite(n)) || nums[2] <= 0 || nums[3] <= 0) {
      return { ok: false, error: 'svg has an invalid viewBox="' + rawViewBox + '". Use four numbers "minX minY width height" with positive width and height, e.g. viewBox="0 0 100 100".' };
    }
    viewBox = { minX: nums[0], minY: nums[1], width: nums[2], height: nums[3] };
  } else {
    const parseLength = value => {
      if (value == null) return null;
      const match = String(value).trim().match(/^(-?\d*\.?\d+)(?:px)?$/i);
      if (!match) return null;
      const n = Number(match[1]);
      return isFinite(n) && n > 0 ? n : null;
    };
    const width = parseLength(root.getAttribute('width'));
    const height = parseLength(root.getAttribute('height'));
    if (!width || !height) {
      return { ok: false, error: 'svg needs a viewBox (recommended, e.g. viewBox="0 0 100 100", or viewBox="0 0 480 360" for a backdrop), or numeric width and height attributes.' };
    }
    viewBox = { minX: 0, minY: 0, width, height };
    root.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  }
  root.setAttribute('width', String(viewBox.width));
  root.setAttribute('height', String(viewBox.height));

  // 去掉脚本、事件处理器和 javascript: 链接
  const scripts = Array.prototype.slice.call(root.getElementsByTagName('script'));
  scripts.forEach(el => {
    if (el.parentNode) el.parentNode.removeChild(el);
  });
  const elements = [root].concat(Array.prototype.slice.call(root.getElementsByTagName('*')));
  elements.forEach(el => {
    const attrs = Array.prototype.slice.call(el.attributes || []);
    attrs.forEach(attr => {
      const attrName = String(attr.name || '').toLowerCase();
      const attrValue = String(attr.value || '');
      if (attrName.indexOf('on') === 0 ||
          ((attrName === 'href' || attrName === 'xlink:href') && /^\s*javascript:/i.test(attrValue))) {
        el.removeAttributeNode(attr);
      }
    });
  });

  let svg;
  try {
    svg = new XMLSerializer().serializeToString(doc);
  } catch (e) {
    svg = svgText;
  }
  if (!/^<svg[\s>]/i.test(svg.trim())) {
    return { ok: false, error: 'svg could not be serialized as an <svg> document.' };
  }
  return {
    ok: true,
    svg: svg,
    width: viewBox.width,
    height: viewBox.height,
    centerX: viewBox.minX + viewBox.width / 2,
    centerY: viewBox.minY + viewBox.height / 2
  };
}

/**
 * 在作用域内查找变量或列表：先找目标自己的，再回退到舞台，与 Scratch 一致。
 * @param {string} type '' 表示普通变量，'list' 表示列表
 * @returns {{variable: ?object, owner: ?object, scope: string, error: ?string}}
 */
function findDataVariable(vm, target, name, type) {
  const label = type === 'list' ? 'List' : 'Variable';
  if (!name) return { variable: null, owner: null, scope: '', error: 'No ' + label.toLowerCase() + ' name provided' };
  const stage = vm.runtime.getTargetForStage();

  const local = Object.values(target.variables).find(v => v.name === name && v.type === type);
  if (local) {
    return { variable: local, owner: target, scope: target.isStage ? 'global' : 'local', error: null };
  }
  if (!target.isStage && stage) {
    const global = Object.values(stage.variables).find(v => v.name === name && v.type === type);
    if (global) return { variable: global, owner: stage, scope: 'global', error: null };
  }

  // 同名但类型不对：这是最容易踩的坑，单独说清楚，别报 "not found"
  const wrongType = Object.values(target.variables).find(v => v.name === name) ||
    (!target.isStage && stage ? Object.values(stage.variables).find(v => v.name === name) : null);
  if (wrongType) {
    const actual = wrongType.type === 'list' ? 'a list' : 'a variable';
    const wanted = type === 'list' ? 'a list' : 'a variable';
    return {
      variable: null, owner: null, scope: '',
      error: '"' + name + '" is ' + actual + ', not ' + wanted +
        '. Use the ' + (wrongType.type === 'list' ? 'list' : 'variable') + ' tools for it.'
    };
  }

  const inScope = target.getAllVariableNamesInScopeByType(type);
  const suggestion = closestName(name, inScope);
  return {
    variable: null, owner: null, scope: '',
    error: label + ' "' + name + '" not found on ' +
      (target.isStage ? 'the Stage' : target.getName() + ' or the Stage') + '.' +
      (suggestion ? ' Did you mean "' + suggestion + '"?' : '') +
      ' In scope: ' + (inScope.length ? inScope.join(', ') : '(none)') + '.'
  };
}

/** 列表内容摘要：给模型看结果，避免它为了确认再读一次。 */
function listPreview(items, limit) {
  const max = limit || 20;
  const arr = Array.isArray(items) ? items : [];
  const shown = arr.slice(0, max);
  return {
    length: arr.length,
    items: shown,
    truncated: arr.length > shown.length ? arr.length - shown.length : 0
  };
}

/** 把 1 基下标（含 'first'/'last'/'all' 别名）解析成 0 基数组下标。 */
function resolveListIndex(raw, length, opts) {
  const allowAppend = !!(opts && opts.allowAppend);
  const upper = allowAppend ? length + 1 : length;
  if (raw === undefined || raw === null || raw === '') {
    return allowAppend ? { index: length, error: null } : { index: -1, error: 'No index provided' };
  }
  const token = String(raw).trim().toLowerCase();
  if (token === 'last') return { index: allowAppend ? length : length - 1, error: null };
  if (token === 'first') return { index: 0, error: null };
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) {
    return { index: -1, error: 'Index must be a number (1 = first), or "first"/"last". Got: ' + raw };
  }
  if (parsed < 1 || parsed > upper) {
    return {
      index: -1,
      error: 'Index ' + parsed + ' is out of range. The list has ' + length + ' item(s), so valid values are 1' +
        (upper >= 1 ? '–' + upper : '') + (allowAppend ? ' (' + upper + ' appends to the end)' : '') + '.'
    };
  }
  return { index: parsed - 1, error: null };
}

/* ── AI 改动日志 ──
   撤销功能的存储层见 ai-undo-journal.js：不再保存整包工程备份，而是把 AI 每次
   改动按「积木脚本 / 变量 / 角色属性」等单元记账，撤销时只回退 AI 改过、且用户
   没有再次修改的部分。日志同样只活在编辑器渲染进程内存里，随对话失效。 */

/**
 * 抓一份工程状态用于记账；工程还没加载好或序列化失败时返回 null（不记账，
 * 撤销按钮自然不会出现，好过摆一个点了报错的按钮）。
 * @param {object} vm VirtualMachine
 * @returns {?{raw: string, state: object}}
 */
const captureUndoState = vm => {
  try {
    return captureProjectState(vm);
  } catch (e) {
    console.warn('AI undo: failed to capture project state', e);
    return null;
  }
};

// NeoWarp: 「源代码Beta」标签页面板 —— 内嵌在编辑器第 4 个 TabPanel 中，
// 与造型/声音同级的完整区域：左侧行号、可编辑 DSL 文本、应用到积木。
// 序列化复用 collectTargetDsl（与 AI 助手 getSpriteScripts 输出一致），
// 应用复用 parseScratchDSL/validateParsedScript/buildScriptBlocks（与
// AI 助手 addScript 同一条链路）。样式见 editor/gui/gui.css。
const SOURCE_CODE_REFRESH_DELAY = 300;

/**
 * 把一段 DSL 文本按空行拆成多个脚本，全部解析并校验。任何一段有问题都返回失败，
 * 调用方据此保证"出错时工程不被改动"。源代码面板的"应用到积木"和 AI 的 add_script
 * 共用这一入口，两边对"一段文本里有多个脚本"的理解保持一致。
 *
 * @param {string} text DSL 文本，空行分隔多个脚本
 * @param {object} target 目标（角色或舞台）
 * @param {object} [options] replacesExisting: true 表示应用后会替换该角色已有的全部
 *   脚本（源代码面板），此时 call 引用了文本之外的 define 要给出"调用将悬空"的警告
 * @returns {{success: boolean, parsedScripts?: object[], chunks?: string[],
 *            warnings: string[], error?: string, scriptIndex?: number}}
 */
function parseAndValidateDslScripts (text, target, options) {
  const opts = options || {};
  const chunks = splitDslScripts(text);
  const warnings = [];

  // 1. 解析全部脚本（define/call 的行级解析错误在这里抛出）
  const parsedScripts = [];
  for (let i = 0; i < chunks.length; i++) {
    let parsed;
    try {
      parsed = parseScratchDSL(chunks[i], target);
    } catch (e) {
      return {
        success: false, warnings, scriptIndex: i + 1,
        error: 'DSL parse error: ' + (e.message || String(e)) + '\nScript text (first 500 chars):\n' + chunks[i].substring(0, 500)
      };
    }
    parsedScripts.push(parsed);
  }

  // 2. 组装自定义积木注册表：VM 现有 define 为底，本批文本 define 覆盖（先查重）。
  //    call 与 define 之间的参数槽靠 argumentids 对齐，构建时必须用同一套 id。
  const vmRegistry = collectProcRegistry(target);
  const registry = new Map(vmRegistry);
  const textDefineProccodes = [];
  for (let i = 0; i < parsedScripts.length; i++) {
    const defines = parsedScripts[i].defines || [];
    for (let di = 0; di < defines.length; di++) {
      const proc = defines[di];
      if (textDefineProccodes.indexOf(proc.proccode) >= 0) {
        return {
          success: false, warnings, scriptIndex: i + 1,
          error: '重复定义自定义积木 "' + proc.proccode + '"：同一批文本中 define 了两次。'
        };
      }
      textDefineProccodes.push(proc.proccode);
    }
  }
  if (textDefineProccodes.length > 0) {
    parsedScripts.forEach(parsed => registerTextDefines(registry, parsed.defines));
  }
  // registry 挂到每个 parsed，校验与构建共用同一套参数 id。
  parsedScripts.forEach(parsed => { parsed.procRegistry = registry; });

  // 3. call 悬空警告：define 只存在于 VM（本批文本没有）时，替换全部脚本会把它删掉。
  if (opts.replacesExisting) {
    parsedScripts.forEach(parsed => {
      const walkCalls = desc => {
        if (!desc || typeof desc !== 'object' || !desc.opcode) return;
        if (desc.opcode === 'procedures_call' &&
            textDefineProccodes.indexOf(desc.proccode) < 0 &&
            vmRegistry.has(desc.proccode)) {
          warnings.push('call 引用 "' + desc.proccode +
            '"：其 define 不在本次文本中，应用（替换全部脚本）后该定义会被删除，调用将悬空。');
        }
        (desc.substack || []).forEach(walkCalls);
        (desc.substack2 || []).forEach(walkCalls);
      };
      if (parsed.hat) walkCalls(parsed.hat);
      (descs => descs.forEach(walkCalls))(parsed.blocks || []);
    });
  }

  // 4. 校验全部通过后才返回成功，避免留下半套脚本。
  for (let i = 0; i < parsedScripts.length; i++) {
    const validation = validateParsedScript(parsedScripts[i], target);
    if (validation.errors.length > 0) {
      return {
        success: false, warnings, scriptIndex: i + 1,
        error: formatValidationError(validation.errors, chunks[i])
      };
    }
    warnings.push(...(parsedScripts[i].warnings || []), ...(validation.warnings || []));
  }
  return { success: true, parsedScripts, chunks, warnings };
}

/**
 * 把「源代码Beta」面板的文本应用到 target：按空行拆成多个脚本段，逐段
 * 解析（parseScratchDSL）并校验（validateParsedScript），全部通过后一次性
 * 替换 target 的全部顶层脚本（先删后建，与 AI 助手 addScript 相同的构建
 * 链路）。任何一段失败都不会改动 VM，避免留下半套脚本。
 *
 * @param {object} vm VirtualMachine
 * @param {object} target 目标（角色或舞台）
 * @param {string} text 面板中的 DSL 文本
 * @returns {{success: boolean, scripts?: number, blocks?: number,
 *            warnings?: string[], error?: string}}
 */
function applyDslTextToTarget(vm, target, text) {
  const checked = parseAndValidateDslScripts(text, target, { replacesExisting: true });
  const chunks = checked.chunks || [];
  const warnings = checked.warnings;
  if (!checked.success) {
    return {
      success: false,
      error: '第 ' + checked.scriptIndex + ' 个脚本：' + checked.error
    };
  }
  const parsedScripts = checked.parsedScripts;

  // 全部构建成功后再动 VM：删除现有顶层脚本（Blocks.deleteBlock 会递归
  // 删除子积木与 shadow），再创建新积木。
  const allBlocks = [];
  // 旧脚本马上会被全部替换，摆放新脚本时不用避开它们；同一批的脚本之间互相避开
  const reserved = [];
  parsedScripts.forEach(parsed => {
    buildScriptBlocks(parsed, target, { reserved: reserved, ignoreExisting: true }).blocks.forEach(b => allBlocks.push(b));
  });
  const topLevelIds = Object.keys(target.blocks._blocks).filter(id => {
    const b = target.blocks._blocks[id];
    return b && b.topLevel && b.parent === null;
  });
  topLevelIds.forEach(id => target.blocks.deleteBlock(id));
  allBlocks.forEach(b => target.blocks.createBlock(b));
  vm.runtime.emitProjectChanged();
  vm.emitWorkspaceUpdate();
  vm.emitTargetsUpdate();
  return {
    success: true,
    scripts: parsedScripts.length,
    blocks: allBlocks.length,
    warnings: warnings.length ? warnings : undefined
  };
}

/** 把积木记录数组变成 {id: 积木} 的映射，供 dslLinesFromBlocks 使用。 */
function recordsById (records) {
  const map = {};
  (records || []).forEach(record => { if (record && record.id) map[record.id] = record; });
  return map;
}

/**
 * 把一段脚本（从顶层积木开始的整条链，含 C 形积木的各个分支）序列化成 DSL 行。
 * 输出与 collectTargetDsl 中的单个脚本一致。blockMap 既可以是 VM 里的
 * target.blocks._blocks，也可以是刚构建、尚未创建的积木记录。
 * idOf：可选，传入时每块积木（含嵌套的 reporter）前面带上它的编号，写成 "[b12] opcode …"。
 */
function dslLinesFromBlocks (blockMap, topId, runtime, idOf) {
  const lines = [];
  const visited = {};
  const emit = (blk, ind) => {
    if (!blk || !blk.opcode || visited[blk.id]) return;
    visited[blk.id] = true;
    lines.push('  '.repeat(ind) + (idOf ? '[' + idOf(blk.id) + '] ' : '') +
      serializeBlockToDsl(blk, blockMap, 0, runtime, idOf));
    ['SUBSTACK', 'SUBSTACK2'].forEach((key, index) => {
      const input = blk.inputs && blk.inputs[key];
      if (!input || !input.block || !blockMap[input.block]) return;
      if (index === 1) lines.push('  '.repeat(ind) + 'else');
      let sub = blockMap[input.block];
      while (sub) {
        emit(sub, ind + 1);
        sub = sub.next ? blockMap[sub.next] : null;
      }
    });
    if (blk.next && blockMap[blk.next]) {
      if (blk.opcode === 'procedures_definition') {
        // define 的身体挂在 next 链上，按缩进一级输出，重新解析时才能回到 define 体内
        let sub = blockMap[blk.next];
        while (sub) {
          emit(sub, ind + 1);
          sub = sub.next ? blockMap[sub.next] : null;
        }
      } else {
        emit(blockMap[blk.next], ind);
      }
    }
  };
  emit(blockMap[topId], 0);
  return lines;
}

/** 一个角色里某个脚本的 DSL 文本；topId 是这个脚本的顶层积木。 */
function serializeScriptDsl (target, topId, withIds) {
  const runtime = target && target.runtime;
  return dslLinesFromBlocks(target.blocks._blocks, topId, runtime, withIds ? blockId => tidOfBlock(runtime, blockId) : undefined)
    .join('\n');
}

/* ── 积木编号与工程快照（AI 助手每轮对话拿到的工程上下文） ── */

/**
 * 积木编号（tid）的分配记录。编号按积木在 VM 里的真实 id 分配：同一个 id 在这个编辑器里
 * 始终得到同一个编号，模型引用过的编号在后续对话里保持有效；编号只增不减，
 * 被删除的积木的编号不会再分配给别的积木。
 *
 * 记录按 runtime 分开保存（WeakMap），换一个 VM 实例就从头开始。
 */
const aiTidRegistries = new WeakMap();

function aiTidRegistry (runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  let registry = aiTidRegistries.get(runtime);
  if (!registry) {
    registry = { byBlockId: new Map(), byTid: new Map(), next: 1 };
    aiTidRegistries.set(runtime, registry);
  }
  return registry;
}

/** 积木的编号；第一次见到这块积木时分配一个新编号。 */
function tidOfBlock (runtime, blockId) {
  const registry = aiTidRegistry(runtime);
  if (!registry || !blockId) return null;
  let tid = registry.byBlockId.get(blockId);
  if (!tid) {
    tid = 'b' + registry.next;
    registry.next++;
    registry.byBlockId.set(blockId, tid);
    registry.byTid.set(tid, blockId);
  }
  return tid;
}

/** 编号对应的积木 id。 */
function blockIdOfTid (runtime, tid) {
  const registry = aiTidRegistry(runtime);
  return registry ? (registry.byTid.get(tid) || null) : null;
}

const SNAPSHOT_VALUE_MAX_CHARS = 80;
const SNAPSHOT_LIST_PREVIEW_ITEMS = 5;

/**
 * 生成 AI 助手用的工程快照：每个角色的全部脚本，写成与模型提交脚本时相同的 DSL，
 * 每块积木前面带它的编号（[b12]）。模型读到的格式和它要写的格式一致，比原来的 JSON
 * 形式小得多，并且可以照着快照直接引用某一块积木。
 *
 * @param {object} vm
 * @returns {?{header: string, selected: string,
 *             sprites: Array<{name: string, dsl: string, scriptCount: number, scriptHeads: string[]}>,
 *             mapping: Object<string, {blockId: string, sprite: string}>}}
 *   mapping：编号 → 积木。每个角色单独一段，由 AI 助手按体积决定给模型看全文还是只看摘要。
 */
function buildAiProjectSnapshot (vm) {
  const runtime = vm && vm.runtime;
  if (!runtime) return null;
  const clip = value => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > SNAPSHOT_VALUE_MAX_CHARS ? text.slice(0, SNAPSHOT_VALUE_MAX_CHARS) + '…' : text;
  };
  const targets = (runtime.targets || []).filter(t => t.isOriginal);
  const stage = targets.find(t => t.isStage) || null;
  const ordered = stage ? [stage].concat(targets.filter(t => t !== stage)) : targets.slice();

  // ── 开头：当前选中的角色、变量、列表、广播、扩展 ──
  const variables = [];
  const lists = [];
  const broadcasts = [];
  ordered.forEach(target => {
    const owner = target.isStage ? null : target.getName();
    const where = owner ? ' (' + owner + ')' : '';
    Object.keys(target.variables || {}).forEach(id => {
      const variable = target.variables[id];
      if (!variable) return;
      if (variable.type === 'list') {
        lists.push(variable.name + where + ' (' + ((Array.isArray(variable.value) ? variable.value.length : 0)) + ' items)');
      } else if (variable.type === 'broadcast_msg') {
        if (broadcasts.indexOf(variable.name) === -1) broadcasts.push(variable.name);
      } else {
        variables.push(variable.name + where + ' = ' + clip(variable.value));
      }
    });
  });
  const headerLines = [];
  let selected = '';
  try {
    // vm.editingTarget 是编辑器里当前选中的角色；runtime 那份只在挂上渲染器之后才会同步
    const editing = vm.editingTarget || runtime.getEditingTarget();
    selected = editing ? editing.getName() : '';
  } catch (e) {
    selected = '';
  }
  if (selected) headerLines.push('Selected in the editor: ' + selected);
  if (variables.length) headerLines.push('Variables: ' + variables.join(', '));
  if (lists.length) headerLines.push('Lists: ' + lists.join(', '));
  if (broadcasts.length) headerLines.push('Broadcasts: ' + broadcasts.map(name => '"' + name + '"').join(', '));
  try {
    const loaded = vm.extensionManager && vm.extensionManager._loadedExtensions;
    const ids = loaded ? Array.from(loaded.keys()) : [];
    if (ids.length) headerLines.push('Extensions: ' + ids.join(', '));
  } catch (e) {
    // 读不到已加载的扩展不影响快照的其余部分
  }

  // ── 每个角色的脚本 ──
  const sprites = [];
  const mapping = {};
  ordered.forEach(target => {
    const name = target.isStage ? 'Stage' : target.getName();
    const blockMap = target.blocks._blocks;
    const topIds = Object.keys(blockMap).filter(id => {
      const block = blockMap[id];
      return block && block.topLevel && block.parent === null && !block.shadow;
    });
    const parts = [];
    const scriptHeads = [];
    topIds.forEach(topId => {
      const lines = dslLinesFromBlocks(blockMap, topId, runtime, blockId => tidOfBlock(runtime, blockId));
      if (!lines.length) return;
      parts.push(lines.join('\n'));
      scriptHeads.push(lines[0].replace(/^ */, ''));
    });
    sprites.push({
      name: name,
      dsl: parts.join('\n\n'),
      scriptCount: scriptHeads.length,
      scriptHeads: scriptHeads
    });
    // 这次的编号 → 积木的对应关系（只收录出现在快照里的积木）
    const registry = aiTidRegistry(runtime);
    Object.keys(blockMap).forEach(blockId => {
      const tid = registry.byBlockId.get(blockId);
      if (tid) mapping[tid] = { blockId: blockId, sprite: name };
    });
  });
  return {
    header: headerLines.join('\n'),
    selected: selected,
    sprites: sprites,
    mapping: mapping
  };
}

/** 某块积木所在脚本的顶层积木 id（沿 parent 向上，直到顶层积木）。 */
function scriptTopId (target, blockId) {
  const blocks = target.blocks;
  let id = blockId;
  let guard = 0;
  while (id && guard++ < 10000) {
    const block = blocks.getBlock(id);
    if (!block) return null;
    if (block.topLevel) return id;
    id = block.parent;
  }
  return null;
}

/**
 * 让原本指向 oldId 的位置改指向 newId：上一块的 next、C 形积木的分支或输入槽，
 * 或者（被替换的本来就是顶层积木时）由 newId 接替它的顶层身份和画布位置。
 * newId 为 null 表示断开引用。
 */
function relinkParent (target, oldId, newId) {
  const blocks = target.blocks;
  const old = blocks.getBlock(oldId);
  if (!old) return;
  const parent = old.parent ? blocks.getBlock(old.parent) : null;
  if (parent) {
    if (parent.next === oldId) {
      parent.next = newId;
      return;
    }
    const keys = Object.keys(parent.inputs || {});
    for (let i = 0; i < keys.length; i++) {
      const input = parent.inputs[keys[i]];
      if (input && input.block === oldId) {
        input.block = newId;
        return;
      }
    }
    return;
  }
  if (newId && old.topLevel) {
    const replacement = blocks.getBlock(newId);
    if (replacement) {
      replacement.topLevel = true;
      replacement.x = old.x;
      replacement.y = old.y;
      if (blocks._scripts.indexOf(newId) < 0) blocks._scripts.push(newId);
    }
  }
}

/**
 * 估算一段脚本在积木区占用的矩形。积木的真实尺寸要等 Blockly 渲染后才知道，
 * 这里按 DSL 文本估算：宽度取最长的一行，高度按行数。宁可估大一点，重叠比留白更糟。
 */
function estimateScriptBox (lines, x, y) {
  let maxUnits = 8;
  (lines || []).forEach(line => {
    // 中日韩文字在积木上大约占两个拉丁字符的宽度
    const units = Array.from(line).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e7f ? 1.8 : 1), 0);
    if (units > maxUnits) maxUnits = units;
  });
  return {
    x: x || 0,
    y: y || 0,
    width: Math.min(1400, Math.max(110, maxUnits * 7.6 + 44)),
    height: Math.max(44, (lines || []).length * 37 + 14)
  };
}

/**
 * 给新脚本找一个不与已有脚本重叠的位置。候选位置是各个已占矩形的左侧或右侧、
 * 上沿或下沿，按"越靠上、越靠左越优先"取第一个不重叠的。
 *
 * @param {object} target 角色（它的现有脚本都要避开）
 * @param {string[]} lines 新脚本的 DSL 行，用来估算尺寸
 * @param {Array<object>} [reserved] 同一批里已经安排好位置、但还没创建的脚本（源代码面板
 *   会先构建全部脚本再创建，它们此刻还不在 target 里）；本函数会把新脚本加进去
 * @param {boolean} [ignoreExisting] true 时不考虑 target 里已有的脚本（调用方马上要把它们
 *   全部替换掉的时候使用）
 * @returns {{x: number, y: number}}
 */
function findFreeScriptPosition (target, lines, reserved, ignoreExisting) {
  const box = estimateScriptBox(lines);
  const GAP = 40;
  const taken = Array.isArray(reserved) ? reserved.slice() : [];
  const blockMap = !ignoreExisting && target && target.blocks ? target.blocks._blocks : {};
  Object.keys(blockMap).forEach(id => {
    const block = blockMap[id];
    if (!block || !block.topLevel || block.parent !== null || block.shadow) return;
    taken.push(estimateScriptBox(dslLinesFromBlocks(blockMap, id, target.runtime), block.x, block.y));
  });
  const xs = [100];
  const ys = [100];
  taken.forEach(occupied => {
    xs.push(Math.round(occupied.x + occupied.width + GAP));
    ys.push(Math.round(occupied.y + occupied.height + GAP));
  });
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  const overlaps = (x, y) => taken.some(occupied =>
    x < occupied.x + occupied.width + GAP / 2 && x + box.width + GAP / 2 > occupied.x &&
    y < occupied.y + occupied.height + GAP / 2 && y + box.height + GAP / 2 > occupied.y);
  let fallback = null;
  for (let yi = 0; yi < ys.length; yi++) {
    for (let xi = 0; xi < xs.length; xi++) {
      if (overlaps(xs[xi], ys[yi])) continue;
      // 一排排到很右边之后就换行：优先取 x 不超过 2400 的位置，实在没有再退回最靠上的
      if (xs[xi] <= 2400 || !fallback) fallback = { x: xs[xi], y: ys[yi] };
      if (xs[xi] <= 2400) {
        box.x = fallback.x;
        box.y = fallback.y;
        if (Array.isArray(reserved)) reserved.push(box);
        return fallback;
      }
    }
  }
  const position = fallback || { x: xs[xs.length - 1] + 400, y: ys[ys.length - 1] + 300 };
  box.x = position.x;
  box.y = position.y;
  if (Array.isArray(reserved)) reserved.push(box);
  return position;
}

/* ── 运行状态与扩展积木词典（运行反馈工具使用） ── */

const RUNTIME_LIST_PREVIEW_ITEMS = 8;
const RUNTIME_VALUE_MAX_CHARS = 100;

/**
 * 读取工程此刻的运行状态：变量的值、列表的长度和前几项、每个角色的位置等属性、
 * 计时器、问答、是否仍在运行，以及舞台上显示着的监视器。
 * 模型修改完工程后用它来核对结果，不必为了读几个值调用多次工具。
 */
function collectRuntimeState (vm) {
  const runtime = vm && vm.runtime;
  if (!runtime) return { running: false, error: 'VM runtime is not available' };
  const clip = value => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > RUNTIME_VALUE_MAX_CHARS ? text.slice(0, RUNTIME_VALUE_MAX_CHARS) + '…' : text;
  };
  const variables = [];
  const lists = [];
  const sprites = [];
  const targets = (runtime.targets || []).filter(t => t.isOriginal);
  targets.forEach(target => {
    const scope = target.isStage ? 'global' : target.getName();
    Object.keys(target.variables || {}).forEach(id => {
      const variable = target.variables[id];
      if (!variable) return;
      if (variable.type === 'list') {
        const items = Array.isArray(variable.value) ? variable.value : [];
        lists.push({
          name: variable.name,
          owner: scope,
          length: items.length,
          items: items.slice(0, RUNTIME_LIST_PREVIEW_ITEMS).map(clip),
          moreItems: Math.max(0, items.length - RUNTIME_LIST_PREVIEW_ITEMS)
        });
      } else if (variable.type !== 'broadcast_msg') {
        variables.push({ name: variable.name, owner: scope, value: clip(variable.value) });
      }
    });
    const costumes = target.getCostumes ? target.getCostumes() : [];
    const costume = costumes[target.currentCostume];
    const info = { name: target.isStage ? 'Stage' : target.getName() };
    if (target.isStage) {
      info.backdrop = costume ? costume.name : null;
    } else {
      info.x = Math.round(target.x);
      info.y = Math.round(target.y);
      info.direction = Math.round(target.direction);
      info.size = Math.round(target.size);
      info.visible = target.visible;
      info.costume = costume ? costume.name : null;
    }
    sprites.push(info);
  });
  // "在运行" = 帧循环在转，并且还有没执行完的线程（与 SOLO 舞台按钮的判断一致）
  const threads = runtime.threads || [];
  const statusDone = threads.length ? threads[0].constructor.STATUS_DONE : undefined;
  const loopRunning = !!(runtime.frameLoop && runtime.frameLoop.running);
  const running = loopRunning && threads.some(thread => !thread.isKilled && thread.status !== statusDone);

  let monitors = [];
  try {
    monitors = getSoloStageOverlays(vm).monitors.map(monitor => ({
      label: monitor.label,
      name: monitor.name,
      type: monitor.type,
      mode: monitor.mode,
      value: monitor.value,
      x: monitor.x,
      y: monitor.y
    }));
  } catch (e) {
    // 监视器状态读不到不影响其余信息
  }
  const sensing = runtime._primitives && runtime._primitives.sensing;
  let answer = '';
  let question = null;
  try {
    answer = sensing && typeof sensing.getAnswer === 'function' ? String(sensing.getAnswer()) : '';
    question = sensing && Array.isArray(sensing._questionList) && sensing._questionList.length
      ? String(sensing._questionList[0][0]) : null;
  } catch (e) {
    // 问答状态读不到就留空
  }
  let timer = null;
  try {
    timer = Math.round(runtime.ioDevices.clock.projectTimer() * 100) / 100;
  } catch (e) {
    // 计时器读不到就留空
  }
  return {
    running: running,
    question: question,
    answer: answer,
    timer: timer,
    variables: variables,
    lists: lists,
    sprites: sprites,
    monitors: monitors
  };
}

/** 扩展积木一个参数的写法提示，格式与系统提示词里的积木词典一致。 */
function extensionArgHint (arg) {
  if (arg.bool) return arg.name + ':bool';
  if (arg.options && arg.options.length) return arg.name + ':' + arg.options.map(option => '"' + option + '"').join('|');
  if (arg.kind === 'field') return arg.name + ':"name"';
  if (arg.shadow === 'colour_picker') return arg.name + ':"#rrggbb"';
  if (arg.shadow === 'text' || arg.kind === 'menu') return arg.name + ':text';
  return arg.name + ':num';
}

/**
 * 已加载扩展的积木词典：每个积木一行，格式与系统提示词里核心积木的词典相同
 * （opcode 参数1 参数2 …，C 形积木带 [C]）。核心积木已经在词典里，这里不重复。
 * onlyIds 给定时只列出这些扩展，否则列出全部已加载的扩展。
 */
function extensionBlockDictionary (vm, onlyIds) {
  const runtime = vm && vm.runtime;
  const info = runtime && Array.isArray(runtime._blockInfo) ? runtime._blockInfo : [];
  const lines = [];
  info.forEach(category => {
    const categoryId = String((category && category.id) || '');
    if (onlyIds && onlyIds.indexOf(categoryId) === -1) return;
    const group = [];
    (category && Array.isArray(category.blocks) ? category.blocks : []).forEach(entry => {
      if (!entry || !entry.json) return;
      const opcode = entry.json.opcode || entry.json.type;
      if (typeof opcode !== 'string' || OPCODE_SCHEMA[opcode]) return;
      const schema = buildSchemaFromExtensionEntry(entry, category);
      const hints = schema.args.map(extensionArgHint);
      let line = '  ' + opcode + (hints.length ? ' ' + hints.join(' ') : '');
      if (schema.substack && schema.substack2) line += '  [C + else]';
      else if (schema.substack) line += '  [C]';
      group.push(line);
    });
    if (group.length) {
      lines.push(((category && category.name) || categoryId || 'extension') + ':');
      group.forEach(line => lines.push(line));
      lines.push('');
    }
  });
  return lines.join('\n').replace(/\n$/, '');
}

/** 从某块积木沿 next 走到这条链的末尾，返回末尾积木的 id。 */
function endOfStack (blocks, blockId) {
  let id = blockId;
  let guard = 0;
  while (guard++ < 10000) {
    const block = blocks.getBlock(id);
    if (!block || !block.next || !blocks.getBlock(block.next)) return id;
    id = block.next;
  }
  return id;
}

/** firstId 到 lastId 之间（含两端）沿 next 链上的积木数量。 */
function countBlocksInSpan (blocks, firstId, lastId) {
  let id = firstId;
  let count = 0;
  let guard = 0;
  while (id && guard++ < 10000) {
    count++;
    if (id === lastId) break;
    const block = blocks.getBlock(id);
    id = block ? block.next : null;
  }
  return count;
}

/**
 * 用一批已经解析、校验过的脚本替换 target 里的一个脚本（replace_script 操作）。
 *
 * - 新脚本沿用旧脚本在积木区的位置；第一个新脚本的顶层积木沿用旧的积木 id，
 *   这样工程上下文里的编号保持稳定，改动摘要也能显示为"修改"而不是"删一个、加一个"。
 * - 全部新积木先在数组里构建，构建成功后才删除旧脚本，构建失败不会丢掉原有的内容。
 * - 被替换的是自定义积木的定义、且参数个数没变时，沿用原来的参数 id：工程里已有的
 *   调用是按参数 id 对齐的，换了 id 它们就会传不进参数。
 *
 * @returns {number} 创建的积木数
 */
function replaceScriptBlocks (target, topId, checked) {
  const blocks = target.blocks;
  const oldTop = blocks.getBlock(topId);
  if (!oldTop) return 0;
  const runtime = target.runtime;
  const warnings = [];
  const oldRegistry = collectProcRegistry(target);
  const registry = checked.parsedScripts.length ? checked.parsedScripts[0].procRegistry : null;
  if (oldTop.opcode === 'procedures_definition' && registry) {
    const oldProccode = oldTop.inputs && oldTop.inputs.custom_block && blocks.getBlock(oldTop.inputs.custom_block.block);
    const oldProccodeText = oldProccode && oldProccode.mutation ? oldProccode.mutation.proccode : null;
    checked.parsedScripts.forEach(parsed => {
      (parsed.defines || []).forEach(proc => {
        const oldEntry = oldProccodeText === proc.proccode ? oldRegistry.get(proc.proccode) : null;
        const entry = registry.get(proc.proccode);
        if (!oldEntry || !entry) return;
        if (oldEntry.argIds.length === entry.argIds.length) {
          entry.argIds = oldEntry.argIds.slice();
        } else {
          warnings.push('The definition of "' + proc.proccode + '" now has ' + entry.argIds.length +
            ' argument(s) instead of ' + oldEntry.argIds.length + '. Existing call blocks still pass the old number of arguments; update them too.');
        }
      });
    });
  }
  const allBlocks = [];
  const reserved = [];
  let firstTopId = null;
  checked.parsedScripts.forEach((parsed, index) => {
    const built = buildScriptBlocks(parsed, target, index === 0 ? { x: oldTop.x, y: oldTop.y } : { reserved: reserved });
    if (index === 0) {
      firstTopId = built.topId;
      if (firstTopId) {
        reserved.push(estimateScriptBox(
          dslLinesFromBlocks(recordsById(built.blocks), firstTopId, runtime), oldTop.x, oldTop.y));
      }
    }
    built.blocks.forEach(block => allBlocks.push(block));
  });
  blocks.deleteBlock(topId);
  if (firstTopId && firstTopId !== topId) {
    allBlocks.forEach(block => {
      if (block.id === firstTopId) block.id = topId;
      if (block.parent === firstTopId) block.parent = topId;
    });
  }
  allBlocks.forEach(block => blocks.createBlock(block));
  if (warnings.length) {
    if (!checked.warnings) checked.warnings = [];
    checked.warnings.push(...warnings);
  }
  return allBlocks.length;
}

// ── NeoWarp AI 工程编号（工程压缩包内的 NeoWarpAI 文件）──
// 每个使用过 NeoWarp AI 的 sb3 / np1 工程都在压缩包里带一个名为 NeoWarpAI 的文件，
// 内容是该工程的随机编号。NeoWarp AI 按这个编号分项目保存聊天记录；工程首次被
// NeoWarp AI 使用时若还没有编号，就在这里生成一个，保存工程时自动写进压缩包。
const NEOWARP_AI_PROJECT_FILE = 'NeoWarpAI';
const NEOWARP_AI_PROJECT_FILE_VERSION = 1;
const NEOWARP_AI_ZIP_FILE_DATE = new Date(1591657163000);
let neowarpAIProjectId = null;
// 由 DesktopComponent 挂载时设置：编号首次生成时把工程标记为已修改（提示保存）
let neowarpAIProjectChangedNotifier = null;

const normalizeNeoWarpAIProjectId = (value) => {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) return null;
  return id;
};

const generateNeoWarpAIProjectId = () => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'nw-' + crypto.randomUUID();
    }
  } catch (e) { /* fall through to Math.random */ }
  const hex = [];
  for (let i = 0; i < 32; i++) hex.push(Math.floor(Math.random() * 16).toString(16));
  return 'nw-' + hex.slice(0, 8).join('') + '-' + hex.slice(8, 12).join('') + '-' +
    hex.slice(12, 16).join('') + '-' + hex.slice(16, 20).join('') + '-' + hex.slice(20).join('');
};

const parseNeoWarpAIProjectFile = (text) => {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') return normalizeNeoWarpAIProjectId(parsed);
    if (parsed && typeof parsed === 'object') {
      return normalizeNeoWarpAIProjectId(parsed.projectId || parsed.id || '');
    }
  } catch (e) { /* 不是 JSON，按纯文本编号解析 */ }
  return normalizeNeoWarpAIProjectId(trimmed);
};

const serializeNeoWarpAIProjectFile = (id) => JSON.stringify({
  version: NEOWARP_AI_PROJECT_FILE_VERSION,
  projectId: id
});

/** 从 JSZip 压缩包对象里读 NeoWarpAI 文件；返回 {isArchive, projectId} */
const readNeoWarpAIProjectIdFromZip = (zip) => {
  if (!zip || typeof zip.file !== 'function') {
    return Promise.resolve({ isArchive: false, projectId: null });
  }
  try {
    let entry = null;
    try {
      const matches = zip.file(new RegExp('^([^/]*\\/)?' + NEOWARP_AI_PROJECT_FILE + '$'));
      if (Array.isArray(matches) && matches.length) entry = matches[0];
    } catch (e) { /* fall back to exact lookup */ }
    if (!entry) entry = zip.file(NEOWARP_AI_PROJECT_FILE);
    if (!entry || typeof entry.async !== 'function') {
      return Promise.resolve({ isArchive: true, projectId: null });
    }
    return entry.async('string')
      .then(text => ({ isArchive: true, projectId: parseNeoWarpAIProjectFile(text) }))
      .catch(() => ({ isArchive: true, projectId: null }));
  } catch (e) {
    return Promise.resolve({ isArchive: true, projectId: null });
  }
};

const addNeoWarpAIProjectFileToZip = (zip, id) => {
  const normalized = normalizeNeoWarpAIProjectId(id);
  if (!zip || typeof zip.file !== 'function' || !normalized) return;
  try {
    zip.file(NEOWARP_AI_PROJECT_FILE, serializeNeoWarpAIProjectFile(normalized));
    const file = zip.files && zip.files[NEOWARP_AI_PROJECT_FILE];
    if (file) {
      file.date = NEOWARP_AI_ZIP_FILE_DATE;
      if (file.options) file.options.compression = 'STORE';
    }
  } catch (e) { /* 加不进标记文件时不阻断保存 */ }
};

const reportNeoWarpAIProjectId = (id) => {
  if (typeof EditorPreload === 'undefined' || !EditorPreload ||
      typeof EditorPreload.reportNeoWarpAIProjectId !== 'function') return;
  try { EditorPreload.reportNeoWarpAIProjectId(id || null); } catch (e) { /* ignore */ }
};

const getNeoWarpAIProjectId = () => neowarpAIProjectId;

const setNeoWarpAIProjectId = (id, options) => {
  const next = normalizeNeoWarpAIProjectId(id);
  const changed = next !== neowarpAIProjectId;
  neowarpAIProjectId = next;
  if (changed || (options && options.forceReport)) {
    reportNeoWarpAIProjectId(next);
  }
  return next;
};

/** 当前工程还没有编号时生成一个，并把工程标记为已修改（保存时写入 NeoWarpAI 文件） */
const ensureNeoWarpAIProjectId = () => {
  if (!neowarpAIProjectId) {
    setNeoWarpAIProjectId(generateNeoWarpAIProjectId());
    if (typeof neowarpAIProjectChangedNotifier === 'function') {
      try { neowarpAIProjectChangedNotifier(); } catch (e) { /* ignore */ }
    }
  }
  return neowarpAIProjectId;
};

/**
 * 给 VM 装上工程编号读写钩子（只装一次）：
 *  - 加载压缩包（sb3 / np1 等）时从 NeoWarpAI 文件读出编号（没有该文件则清空）
 *  - 保存 sb3 / np1 时把当前编号写回压缩包内的 NeoWarpAI 文件
 */
const installNeoWarpAIProjectHooks = (vm) => {
  if (!vm || vm.__neowarpAIProjectHooksInstalled) return;
  vm.__neowarpAIProjectHooksInstalled = true;
  if (typeof vm.deserializeProject === 'function') {
    const originalDeserializeProject = vm.deserializeProject.bind(vm);
    vm.deserializeProject = function (projectJSON, zip) {
      return readNeoWarpAIProjectIdFromZip(zip).then((info) =>
        originalDeserializeProject(projectJSON, zip).then((result) => {
          // 协作同步时的整包重载沿用本机工程编号，不被对方压缩包里的编号覆盖
          if (info.isArchive && !vm.__neowarpAISuppressProjectIdFromArchive) {
            setNeoWarpAIProjectId(info.projectId);
          }
          return result;
        })
      );
    };
  }
  if (typeof vm._saveProjectZip === 'function') {
    const originalSaveProjectZip = vm._saveProjectZip.bind(vm);
    vm._saveProjectZip = function () {
      const zip = originalSaveProjectZip();
      addNeoWarpAIProjectFileToZip(zip, neowarpAIProjectId);
      return zip;
    };
  }
  if (typeof vm._saveProjectNp1Zip === 'function') {
    const originalSaveProjectNp1Zip = vm._saveProjectNp1Zip.bind(vm);
    vm._saveProjectNp1Zip = function () {
      const zip = originalSaveProjectNp1Zip();
      addNeoWarpAIProjectFileToZip(zip, neowarpAIProjectId);
      return zip;
    };
  }
};

const DesktopHOC = function (WrappedComponent) {
  class DesktopComponent extends React.Component {
    constructor (props) {
      super(props);
      this.state = {
        title: '',
        collaborationState: { isCollaborating: false, role: null, onlineCount: 0, permissions: null },
        // NeoWarp: 标签栏「源代码Beta」标签页显隐
        showSourceCodeButton: true
      };
      this.handleUpdateProjectTitle = this.handleUpdateProjectTitle.bind(this);
      this.handleRuntimeDisposed = this.handleRuntimeDisposed.bind(this);
      this.handleClickEncryptedSave = this.handleClickEncryptedSave.bind(this);
      this.handleSaveAsViewsb3 = this.handleSaveAsViewsb3.bind(this);

      // NeoWarp: 「源代码Beta」按钮显隐（编辑器设置模态框 → 外观），
      // 构造期同步读一次，避免按钮先显示再隐藏的闪烁
      try {
        if (typeof EditorPreload !== 'undefined' && EditorPreload.getShowSourceCodeButton) {
          this.state.showSourceCodeButton = EditorPreload.getShowSourceCodeButton() !== false;
        }
      } catch (e) { /* 读不到用默认值（显示） */ }

      // Changing locale always re-mounts this component
      const stateFromMain = EditorPreload.setLocale(this.props.locale);
      this.messages = stateFromMain.strings;
      setStrings({
        ok: this.messages['prompt.ok'],
        cancel: this.messages['prompt.cancel']
      });
      setEncryptedSaveStrings({
        title: this.messages['encrypted-save.title'],
        titleLabel: this.messages['encrypted-save.title-label'],
        passwordLabel: this.messages['encrypted-save.password-label'],
        confirmPasswordLabel: this.messages['encrypted-save.confirm-password-label'],
        saveButton: this.messages['encrypted-save.save-button'],
        cancelButton: this.messages['encrypted-save.cancel-button'],
        passwordMismatch: this.messages['encrypted-save.password-mismatch'],
        emptyPassword: this.messages['encrypted-save.empty-password'],
        emptyTitle: this.messages['encrypted-save.empty-title'],
        wrongPassword: this.messages['encrypted-save.wrong-password'],
        okButton: this.messages['encrypted-save.ok-button']
      });

      const storedUsername = localStorage.getItem(USERNAME_KEY);
      if (typeof storedUsername === 'string') {
        this.props.onSetReduxUsername(storedUsername);
      } else {
        this.props.onSetReduxUsername(DEFAULT_USERNAME);
      }
    }
    componentDidMount () {
      // NeoWarp AI：给 VM 装工程编号读写钩子（NeoWarpAI 文件）；编号首次生成时标记工程已修改
      neowarpAIProjectChangedNotifier = () => {
        if (this.props.onMarkProjectChanged) this.props.onMarkProjectChanged();
      };
      installNeoWarpAIProjectHooks(this.props.vm);
      // 页面重载后把模块里的编号同步回主进程（避免主进程残留上一次的旧编号）
      reportNeoWarpAIProjectId(neowarpAIProjectId);

      // NeoWarp: 「源代码Beta」按钮显隐变更推送（本窗口保存后主进程也会
      // 回推一次，因此同窗口与其他编辑器窗口都走同一条实时更新通道）
      if (typeof EditorPreload !== 'undefined' && EditorPreload.onShowSourceCodeButtonChanged) {
        EditorPreload.onShowSourceCodeButtonChanged(enabled => {
          this.setState({ showSourceCodeButton: enabled !== false });
        });
      }

      EditorPreload.setExportForPackager(() => this.props.vm.saveProjectSb3('arraybuffer')
        .then((buffer) => ({
          name: this.state.title,
          data: buffer
        })));

      // 接续（多设备协同）：主进程在开二维码会话前先问工程状态，必要时让这里保存
      if (typeof EditorPreload.onHandoffQuerySaveState === 'function') {
        EditorPreload.onHandoffQuerySaveState((data) => {
          EditorPreload.sendHandoffSaveState({
            requestId: data && data.requestId,
            changed: !!this.props.projectChanged,
            hasFile: !!this.props.fileHandle,
            readOnly: !!this.props.isViewOnly,
            name: this.state.title || ''
          });
        });
      }
      if (typeof EditorPreload.onHandoffSaveProject === 'function') {
        EditorPreload.onHandoffSaveProject(async (data) => {
          let result;
          try {
            result = await this.saveProjectForHandoff();
          } catch (error) {
            result = {success: false, error: String((error && error.message) || error)};
          }
          EditorPreload.sendHandoffSaveProjectResult({
            requestId: data && data.requestId,
            ...result
          });
        });
      }

      // TurboWarp 1.17.1: 运行时被销毁（切换/关闭工程）时丢弃该工程已获得的
      // 剪贴板读取与通知授权，避免上一个工程的授权泄漏给下一个工程。
      if (this.props.vm.runtime && typeof this.props.vm.runtime.on === 'function') {
        this.props.vm.runtime.on('RUNTIME_DISPOSED', this.handleRuntimeDisposed);
      }

      EditorPreload.onStageDetached(() => {
        isStageDetached = true;
        startFrameStreaming(this.props.vm);
      });

      EditorPreload.onStageReattached(() => {
        isStageDetached = false;
        stopFrameStreaming();
      });

      if (typeof EditorPreload.onStageFrameSize === 'function') {
        EditorPreload.onStageFrameSize((size) => {
          stageFrameTarget = size;
        });
      }

      EditorPreload.onDetachedStageInput((inputData) => {
        handleDetachedStageInput(this.props.vm, inputData);
      });

      // NeoWarp: Listen for collaboration state changes
      EditorPreload.onCollaborationStateChange((data) => {
        this.setState({ collaborationState: data }, () => {
          // A new session starts with nothing synced: the first broadcast
          // must be a full sb3 archive so peers receive every asset.
          // Mid-session roster/permission updates keep the fingerprint.
          const starting = data && data.isCollaborating && !this._collabWasCollaborating;
          if (!data || !data.isCollaborating || starting) {
            this._collabAssetFingerprint = null;
            this._collabLastSentProject = null;
          }
          this._collabWasCollaborating = Boolean(data && data.isCollaborating);
          this.wrapVMWithPermissions();
        });
      });

      // NeoWarp: Collaboration - Host receives request for project JSON
      EditorPreload.onCollabRequestProjectJSON((data) => {
        this.buildCollabProjectPayload(true).then((payload) => {
          EditorPreload.sendCollabProjectJSON(payload, data.targetUsername);
        });
      });

      // NeoWarp: Collaboration - Receive project update from host/other participant
      this._collabLoadingProject = false;
      this._collabPendingProject = null;
      this._collabApplyingRemote = false;
      this._collabMissedLocalChange = false;
      // Assets known to have traveled to the room (md5 -> true): plain JSON
      // snapshots are only sent while the project needs nothing beyond them.
      this._collabAssetFingerprint = null;
      // Parsed snapshot of the last payload this editor sent; used to detect
      // changes that a plain JSON snapshot could not express incrementally.
      this._collabLastSentProject = null;
      this._collabWasCollaborating = false;
      EditorPreload.onCollabProjectUpdate((data) => {
        // 非协作状态（例如恶意/伪造房间在认证完成前推送的 project-update）
        // 一律不应用，避免未认证数据覆盖正在编辑的工程。
        const collabState = this.state.collaborationState;
        if (!collabState || !collabState.isCollaborating) return;
        if (this._collabLoadingProject) {
          // Keep only the latest remote state; it is applied once the
          // current load and its echo-guard cooldown have settled
          this._collabPendingProject = data;
          return;
        }
        this.applyCollabProjectUpdate(data);
      });

      // NeoWarp: Collaboration - Broadcast project changes to others (debounced).
      // Building the archive is async, so guard against overlapping builds: a
      // change arriving mid-build just queues one more send.
      this._collabSyncTimer = null;
      this._collabWorkspaceRefreshTimer = null;
      this._collabWorkspaceRefreshAttempts = 0;
      this._collabLastWorkspaceRefresh = 0;
      this._collabBuildInFlight = false;
      this._collabBuildQueued = false;
      this._collabBuildQueuedForce = false;
      // force=true rebuilds the full archive even when the fingerprint says
      // peers already have every asset (join requests, manual resyncs).
      this._collabSendProjectPayload = (force) => {
        const collabState = this.state.collaborationState;
        if (!collabState || !collabState.isCollaborating) return;
        if (this._collabBuildInFlight) {
          this._collabBuildQueued = true;
          if (force) this._collabBuildQueuedForce = true;
          return;
        }
        this._collabBuildInFlight = true;
        this.buildCollabProjectPayload(force === true).then((payload) => {
          this._collabBuildInFlight = false;
          // The session may have ended while the payload was being built
          const current = this.state.collaborationState;
          if (current && current.isCollaborating) {
            if (current.role === 'host') {
              EditorPreload.sendCollabProjectJSON(payload, null);
            } else {
              EditorPreload.sendCollabProjectUpdate(payload);
            }
          }
          if (this._collabBuildQueued) {
            this._collabBuildQueued = false;
            const queuedForce = this._collabBuildQueuedForce;
            this._collabBuildQueuedForce = false;
            this._collabSendProjectPayload(queuedForce);
          }
        });
      };
      // The fast JSON path makes each broadcast cheap, so the debounce stays
      // short enough to keep edits feeling live on peers.
      this._collabBroadcastProject = (force) => {
        if (this._collabSyncTimer) clearTimeout(this._collabSyncTimer);
        this._collabSyncTimer = setTimeout(() => {
          this._collabSendProjectPayload(force === true);
        }, 300);
      };

      // Listen for VM PROJECT_CHANGED events to trigger collaboration sync
      if (this.props.vm) {
        this.props.vm.on('PROJECT_CHANGED', () => {
          if (this._collabLoadingProject) {
            // Events our own apply produces are swallowed; genuine local
            // edits made in this window must not be lost, so remember to
            // re-broadcast once the apply and its cooldown have settled
            if (!this._collabApplyingRemote) this._collabMissedLocalChange = true;
            return;
          }
          const collabState = this.state.collaborationState;
          if (collabState && collabState.isCollaborating) {
            this._collabBroadcastProject();
          }
        });
      }

      // Wrap VM methods for permission control
      this._originalDeleteSprite = null;
      this._originalLoadExtensionURL = null;
      this._vmWrapped = false;
      setTimeout(() => this.wrapVMWithPermissions(), 500);

      // Apply code area background image
      const codeBackgroundImage = EditorPreload.getCodeAreaBackgroundImage();
      if (codeBackgroundImage) {
        this.applyCodeAreaBackground(codeBackgroundImage);
      }

      // Apply stage area background image
      if (EditorPreload.getStageAreaBackgroundImage) {
        const stageBackgroundImage = EditorPreload.getStageAreaBackgroundImage();
        if (stageBackgroundImage) {
          this.applyStageAreaBackground(stageBackgroundImage);
        }
      }

      // Setup frosted glass flyout overlay (delay to ensure Blockly is ready)
      setTimeout(() => this.setupFlyoutFrostedGlass(), 1000);
      setTimeout(() => this.setupFlyoutFrostedGlass(), 3000);

      // Listen for settings changes
      window.addEventListener('focus', () => {
        const newCodeBackgroundImage = EditorPreload.getCodeAreaBackgroundImage();
        this.applyCodeAreaBackground(newCodeBackgroundImage);
        if (EditorPreload.getStageAreaBackgroundImage) {
          const newStageBackgroundImage = EditorPreload.getStageAreaBackgroundImage();
          this.applyStageAreaBackground(newStageBackgroundImage);
        }
      });

      // NeoWarp: Task Manager - per-sprite stats collection
      // (顶栏 CPU/内存显示由菜单栏内统一实现，见 scratch-gui menu-bar.jsx，
      // 这里不再额外创建 fixed 覆盖层，避免重复)
      // Must be registered before removeAllAIListeners to avoid being cleared
      EditorPreload.onRequestSpriteStats((data) => {
        try {
          var vm = this.props.vm;
          if (!vm || !vm.runtime) {
            EditorPreload.sendSpriteStats({ requestId: data.requestId, sprites: [], totalThreads: 0 });
            return;
          }
          var runtime = vm.runtime;
          var targets = runtime.targets || [];
          var threads = runtime.threads || [];

          // Count threads per target
          // Thread status constants: 0=RUNNING, 1=PROMISE_WAIT, 2=YIELD, 3=YIELD_TICK
          // For clones, attribute threads to their parent original sprite
          var spriteToOriginalId = new Map();
          for (var oi = 0; oi < targets.length; oi++) {
            var origTarget = targets[oi];
            if (origTarget && origTarget.isOriginal && origTarget.sprite) {
              spriteToOriginalId.set(origTarget.sprite, origTarget.id);
            }
          }
          var threadCounts = {};
          var threadTimes = {};
          for (var i = 0; i < threads.length; i++) {
            var t = threads[i];
            if (t && t.target) {
              var tid = t.target.id;
              // 克隆的线程归属到其父原始角色
              if (!t.target.isOriginal && t.target.sprite && spriteToOriginalId.has(t.target.sprite)) {
                tid = spriteToOriginalId.get(t.target.sprite);
              }
              threadCounts[tid] = (threadCounts[tid] || 0) + 1;
              if (t.status === 0) { // STATUS_RUNNING
                threadTimes[tid] = (threadTimes[tid] || 0) + 1;
              } else if (t.status === 1) { // STATUS_PROMISE_WAIT
                threadTimes[tid] = (threadTimes[tid] || 0) + 0.3;
              } else if (t.status === 2) { // STATUS_YIELD
                threadTimes[tid] = (threadTimes[tid] || 0) + 0.2;
              } else if (t.status === 3) { // STATUS_YIELD_TICK
                threadTimes[tid] = (threadTimes[tid] || 0) + 0.5;
              }
            }
          }

          // Calculate total active time for percentage distribution
          var totalActiveTime = 0;
          for (var key in threadTimes) {
            totalActiveTime += threadTimes[key];
          }

          var sprites = targets.filter(function(target) {
            return !Object.prototype.hasOwnProperty.call(target, 'isOriginal') || target.isOriginal;
          }).map(function(target) {
            var tid = target.id;
            var threadCount = threadCounts[tid] || 0;
            var activeTime = threadTimes[tid] || 0;
            var cpuPercent = totalActiveTime > 0 ? (activeTime / totalActiveTime) * 100 : 0;

            // Estimate memory usage from asset data
            var memKB = 0;
            // Costumes - use asset.data.length for actual byte size
            var costumes = target.getCostumes ? target.getCostumes() : [];
            for (var ci = 0; ci < costumes.length; ci++) {
              var costume = costumes[ci];
              if (costume.asset && costume.asset.data) {
                memKB += Math.round(costume.asset.data.length / 1024);
              } else if (costume.width && costume.height) {
                // Fallback: estimate from dimensions for bitmap costumes
                memKB += Math.round(costume.width * costume.height * 4 / 1024);
              } else {
                memKB += 10;
              }
            }
            // Sounds - use asset.data.length for actual byte size
            var sounds = target.getSounds ? target.getSounds() : [];
            for (var si = 0; si < sounds.length; si++) {
              var sound = sounds[si];
              if (sound.asset && sound.asset.data) {
                memKB += Math.round(sound.asset.data.length / 1024);
              } else {
                memKB += 10;
              }
            }
            // Variables and lists overhead
            var varCount = target.variables ? Object.values(target.variables).filter(v => v.type !== 'list').length : 0;
            var listCount = target.variables ? Object.values(target.variables).filter(v => v.type === 'list').length : 0;
            memKB += varCount * 0.5 + listCount * 2;

            // Block count
            var blockCount = 0;
            if (target.blocks && target.blocks._blocks) {
              blockCount = Object.keys(target.blocks._blocks).length;
            }

            return {
              id: tid,
              name: target.getName ? target.getName() : 'Unknown',
              isStage: !!target.isStage,
              threads: threadCount,
              cpuPercent: Math.round(cpuPercent * 10) / 10,
              memEstimateKB: Math.max(memKB, 1),
              blockCount: blockCount,
              costumeCount: costumes.length,
              soundCount: sounds.length,
              visible: target.visible !== undefined ? target.visible : true,
              x: target.x || 0,
              y: target.y || 0
            };
          });

          EditorPreload.sendSpriteStats({
            requestId: data.requestId,
            sprites: sprites,
            totalThreads: threads.length
          });
        } catch (e) {
          EditorPreload.sendSpriteStats({ requestId: data.requestId, sprites: [], totalThreads: 0 });
        }
      });

      // NeoWarp: AI Assistant IPC listeners
      // Always re-register listeners on mount to ensure they are active
      // Remove old listeners first to avoid duplicates
      if (typeof EditorPreload.removeAllAIListeners === 'function') {
        EditorPreload.removeAllAIListeners();
      }

      // 图片编辑器「导出到 Scratch 项目」：把一张 PNG 导入为造型（或新建角色）
      if (typeof EditorPreload.onImportCostume === 'function') {
        EditorPreload.onImportCostume((data) => {
          const { requestId, targetId, name, dataUrl, asNewSprite } = data || {};
          const finish = (success, error) => {
            try {
              EditorPreload.sendImportCostumeResult({
                requestId,
                success: !!success,
                error: error ? String(error) : null
              });
            } catch (e) { /* 忽略 */ }
          };
          try {
            if (!dataUrl) { finish(false, '缺少图片数据'); return; }
            const raw = String(dataUrl);
            const commaIndex = raw.indexOf(',');
            const binary = atob(commaIndex >= 0 ? raw.slice(commaIndex + 1) : raw);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const vm = this.props.vm;
            if (!vm || !vm.runtime) { finish(false, '编辑器尚未就绪'); return; }
            // onError 必须在 import 之前声明：末尾 `.catch(onError)` 在外层作用域求值它，
            // 若定义在 .then 回调内会同步抛 "onError is not defined"（而导入其实已成功）
            const onError = (err) => finish(false, err);
            import(
              /* webpackChunkName: "file-uploader" */
              'scratch-gui/src/lib/file-uploader'
            ).then(({ costumeUpload, spriteUpload }) => {
              if (asNewSprite || !targetId) {
                // 新建角色：spriteUpload 会把图片作为造型生成一个精灵 JSON
                spriteUpload(bytes.buffer, 'image/png', name || 'Sprite', vm, (spriteJSON) => {
                  addSpriteWithoutPendingExtensionWait(vm, spriteJSON).then(() => finish(true)).catch(onError);
                }, onError);
              } else {
                // 追加到已有角色的造型列表
                costumeUpload(bytes.buffer, 'image/png', vm, (costumes) => {
                  const list = Array.isArray(costumes) ? costumes : [costumes];
                  if (name) list.forEach((c, i) => { c.name = i ? `${name}${i + 1}` : name; });
                  Promise.all(list.map((c) => vm.addCostume(c.md5, c, targetId)))
                    .then(() => finish(true))
                    .catch(onError);
                }, onError);
              }
            }).catch(onError);
          } catch (e) {
            finish(false, (e && e.message) || e);
          }
        });
      }

      EditorPreload.onRequestProjectJSON((data) => {
        try {
          // AI 助手现在用的是下面随响应附带的工程快照（带编号的 DSL），不再需要整份工程 JSON。
          // 大工程的 toJSON 要同步序列化几秒，所以它的请求带 needJson: false 时跳过这一步；
          // 其它调用方（项目分析等）不带这个标记，照旧拿到 JSON。
          const needJson = !(data && data.needJson === false);
          // NeoWarp AI 首次使用当前工程时分配随机编号（并标记工程已修改，保存时写入工程文件）
          const projectId = data && data.ensureProjectId ?
            ensureNeoWarpAIProjectId() : getNeoWarpAIProjectId();
          const json = needJson ? this.props.vm.toJSON(null, { allowOptimization: false }) : null;
          // Calculate total asset size from runtime VM objects
          let assetSize = 0;
          let assetCostumeSize = 0;
          let assetSoundSize = 0;
          // asset.data 是二进制（Uint8Array/Buffer），仅文本取 base64 长度折算
          const assetByteCount = function (asset) {
            if (!asset) return 0;
            const data = asset.data;
            if (!data) return 0;
            if (typeof data === 'string') return Math.round(data.length * 0.75);
            if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return data.byteLength || 0;
            return data.length || 0;
          };
          // 按 assetId 去重，多角色共用素材只计一次，与导出的 sb3 占用一致
          const seenAssetIds = new Set();
          const runtimeTargets = this.props.vm.runtime.targets;
          if (runtimeTargets) {
            runtimeTargets.forEach(function(target) {
              var costumes = target.getCostumes ? target.getCostumes() : [];
              for (var ci = 0; ci < costumes.length; ci++) {
                var costume = costumes[ci];
                if (costume.asset) {
                  var costumeBytes = assetByteCount(costume.asset);
                  if (costumeBytes > 0) {
                    var costumeId = costume.assetId || costume.asset.assetId;
                    if (!seenAssetIds.has(costumeId)) {
                      seenAssetIds.add(costumeId);
                      assetSize += costumeBytes;
                      assetCostumeSize += costumeBytes;
                    }
                  } else if (costume.width && costume.height) {
                    assetSize += costume.width * costume.height * 4;
                    assetCostumeSize += costume.width * costume.height * 4;
                  }
                } else if (costume.width && costume.height) {
                  assetSize += costume.width * costume.height * 4;
                  assetCostumeSize += costume.width * costume.height * 4;
                }
              }
              var sounds = target.getSounds ? target.getSounds() : [];
              for (var si = 0; si < sounds.length; si++) {
                var sound = sounds[si];
                var soundBytes = assetByteCount(sound.asset);
                if (soundBytes > 0) {
                  var soundId = sound.assetId || (sound.asset && sound.asset.assetId);
                  if (!seenAssetIds.has(soundId)) {
                    seenAssetIds.add(soundId);
                    assetSize += soundBytes;
                    assetSoundSize += soundBytes;
                  }
                }
              }
            });
          }
          EditorPreload.sendProjectJSON({
            requestId: data.requestId,
            projectJSON: json,
            // 已加载扩展的积木写法，AI 助手把它放进工程上下文（核心积木的词典在系统提示词里）
            extensionBlocks: extensionBlockDictionary(this.props.vm),
            // 工程快照：各角色的脚本（带编号的 DSL）、变量等概览、编号与积木的对应关系
            snapshot: buildAiProjectSnapshot(this.props.vm),
            // NeoWarp AI：当前工程编号，页面据此把聊天记录归到对应项目
            projectId: projectId || null,
            assetSize: assetSize,
            assetCostumeSize: assetCostumeSize,
            assetSoundSize: assetSoundSize
          });
        } catch (e) {
          EditorPreload.sendProjectJSON({
            requestId: data ? data.requestId : null,
            projectJSON: null,
            projectId: getNeoWarpAIProjectId() || null,
            assetSize: 0,
            assetCostumeSize: 0,
            assetSoundSize: 0
          });
        }
      });

      EditorPreload.onApplyProject(async (data) => {
        const vm = this.props.vm;
        // 手点 Apply 也是把 AI 的产物落进工程，同样要记进改动日志才撤得掉
        const undoBefore = captureUndoState(vm);
        try {
          const projectData = typeof data.projectJSON === 'string' ? data.projectJSON : JSON.stringify(data.projectJSON);
          await vm.loadProject(projectData);
        } catch (e) {
          console.error('Failed to apply project:', e);
        }
        if (undoBefore) {
          const undoAfter = captureUndoState(vm);
          if (undoAfter) recordAIChange(data.sessionId || 'default', 'apply_project', undoBefore, undoAfter);
        }
      });

      // 扩展编辑器「添加到项目」：把扩展脚本加载进当前项目的 VM
      if (typeof EditorPreload.onAddExtension === 'function') {
        EditorPreload.onAddExtension(async (data) => {
          const { requestId, name, code } = data || {};
          const vm = this.props.vm;
          let response;
          try {
            if (!vm || !vm.extensionManager || !vm.extensionManager.loadExtensionURL) {
              response = { success: false, error: 'Extension manager not available' };
            } else if (!code || String(code).trim().length < 10) {
              response = { success: false, error: 'Extension code is empty' };
            } else {
              const dataUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(code);
              // 与 AI 助手 developExtension 相同：把该 data: URL 判为 unsandboxed，
              // 沙箱 worker 里拿不到 Scratch 全局，注册回调不会回传；加载完恢复原策略
              const secMgr = vm.extensionManager.securityManager;
              const prevGetSandboxMode = secMgr.getSandboxMode;
              secMgr.getSandboxMode = function (url) {
                if (url === dataUrl) return Promise.resolve('unsandboxed');
                return prevGetSandboxMode.call(secMgr, url);
              };
              const prevExtKeys = new Set(vm.extensionManager._loadedExtensions.keys());
              try {
                // 注册回调迟迟不来会一直挂着，加超时避免扩展编辑器侧白等；
                // 超时后同时释放挂起的加载计数，否则后续 vm.addSprite 会一直等待
                await loadExtensionWithTimeout(vm, dataUrl, 20000);
              } finally {
                secMgr.getSandboxMode = prevGetSandboxMode;
              }
              let newIds = [];
              try {
                newIds = Array.from(vm.extensionManager._loadedExtensions.keys())
                  .filter(id => !prevExtKeys.has(id));
              } catch (e) { void e; }
              response = { success: true, data: { name, extensionIds: newIds } };
            }
          } catch (e) {
            response = { success: false, error: (e && e.message) || String(e) };
          }
          EditorPreload.sendAddExtensionResult({ requestId, ...response });
        });
      }

      // 扩展编辑器「添加到/更新我的扩展」：写入本渲染层 localStorage 的我的扩展列表。
      // id 为空新增；否则只更新代码，名称/图标/沙盒等元数据仍由扩展库「设置」弹窗管理
      if (typeof EditorPreload.onMyExtensionsUpsert === 'function') {
        EditorPreload.onMyExtensionsUpsert(async (data) => {
          const { requestId, id, name, code } = data || {};
          let response;
          try {
            if (!code || String(code).trim().length < 10) {
              response = { success: false, error: 'Extension code is empty' };
            } else if (id) {
              const existing = getMyExtensionById(id);
              if (!existing) {
                response = { success: false, error: 'Extension not found in My Extensions' };
              } else {
                updateMyExtension(id, {
                  extensionURL: 'data:text/javascript;charset=utf-8,' + encodeURIComponent(code),
                  extensionFileName: name || existing.extensionFileName
                });
                response = { success: true, data: { id, updated: true } };
              }
            } else {
              const newId = generateId();
              addMyExtension({
                id: newId,
                name: name || 'My Extension',
                extensionURL: 'data:text/javascript;charset=utf-8,' + encodeURIComponent(code),
                extensionFileName: name || null,
                iconURL: '',
                unsandboxed: false,
                autoAddToNewProjects: false
              });
              response = { success: true, data: { id: newId, updated: false } };
            }
          } catch (e) {
            response = { success: false, error: (e && e.message) || String(e) };
          }
          EditorPreload.sendMyExtensionsUpsertResult({ requestId, ...response });
        });
      }

      // SOLO：窗口隐藏在后台时，主进程从这里拿完整 sb3 字节流写回源文件
      if (typeof EditorPreload.onSoloExportProject === 'function') {
        EditorPreload.onSoloExportProject(async (data) => {
          try {
            // 按源文件的扩展名选择格式：.np1 是未压缩工程，必须按 np1 导出。
            // 以前一律导出 sb3，.np1 文件里会被写进 sb3 的压缩内容。
            const format = data && data.format === 'np1' ? 'np1' : 'sb3';
            const buffer = format === 'np1'
              ? await this.props.vm.saveProjectNp1('arraybuffer')
              : await this.props.vm.saveProjectSb3('arraybuffer');
            EditorPreload.sendSoloExportProject({
              requestId: data && data.requestId,
              format: format,
              data: buffer
            });
          } catch (e) {
            EditorPreload.sendSoloExportProject({
              requestId: data && data.requestId,
              error: (e && e.message) || String(e)
            });
          }
        });
      }

      // SOLO：主进程发来"开始/停止转发舞台画面"的指令（选了 sb3 工程即开始）
      if (typeof EditorPreload.onSoloStageStream === 'function') {
        EditorPreload.onSoloStageStream((data) => {
          if (data && data.active) {
            startSoloStream(this.props.vm, data);
          } else {
            stopSoloStream();
          }
        });
      }

      // SOLO：舞台窗口打开/重新可见时主进程要求补一帧：强制出图并重发覆盖层，
      // 静止的工程也能立刻看到画面（旧实现里快照要等下一次舞台重绘才有）
      if (typeof EditorPreload.onSoloStageRefresh === 'function') {
        EditorPreload.onSoloStageRefresh(() => {
          if (!soloStreamActive) return;
          soloLastOverlaysJSON = null;
          forceSoloTick();
        });
      }

      // SOLO：舞台窗口上的绿旗/暂停/继续/停止按钮走这里控制后台 VM
      if (typeof EditorPreload.onSoloStageControl === 'function') {
        EditorPreload.onSoloStageControl((data) => {
          const result = handleSoloStageControl(this.props.vm, data && data.action);
          EditorPreload.sendSoloStageControl({
            requestId: data && data.requestId,
            result
          });
        });
      }

      // SOLO：舞台窗口提问框提交的"回答"，交给 VM 结束 ask and wait
      // （与 scratch-gui 自己的提问框回答方式一致：runtime emit ANSWER）
      if (typeof EditorPreload.onSoloStageAnswer === 'function') {
        EditorPreload.onSoloStageAnswer((data) => {
          try {
            this.props.vm.runtime.emit('ANSWER', String((data && data.text) ?? ''));
          } catch (e) {
            console.error('Failed to deliver solo stage answer:', e);
          }
        });
      }

      // SOLO：VM 运行状态变化时推给主进程（frameLoop 由我们的暂停/继续直接
      // start/stop，只有 RUNTIME_STARTED/STOPPED 事件会跟着发）
      if (typeof EditorPreload.onSoloStageRunStatus === 'function') {
        this.props.vm.on('RUNTIME_STARTED', () => {
          if (soloStreamActive) EditorPreload.sendSoloStageRunStatus({ running: true });
        });
        this.props.vm.on('RUNTIME_STOPPED', () => {
          if (soloStreamActive) EditorPreload.sendSoloStageRunStatus({ running: false });
        });
      }

      EditorPreload.onApplySprite(async (data) => {
        const vm = this.props.vm;
        const undoBefore = captureUndoState(vm);
        try {
          if (data.targetId) {
            vm.deleteSprite(data.targetId);
          }
          const spriteData = typeof data.spriteJSON === 'string' ? data.spriteJSON : JSON.stringify(data.spriteJSON);
          await addSpriteWithoutPendingExtensionWait(vm, spriteData);
        } catch (e) {
          console.error('Failed to apply sprite:', e);
        }
        if (undoBefore) {
          const undoAfter = captureUndoState(vm);
          if (undoAfter) recordAIChange(data.sessionId || 'default', 'apply_sprite', undoBefore, undoAfter);
        }
      });

      EditorPreload.onAIToolCall(async (data) => {
        const { requestId, toolName, params } = data;
        const undoSessionId = (data.meta && data.meta.sessionId) || 'default';
        if (params) {
          // Generic snake_case → camelCase mapping for all params
          Object.keys(params).forEach(function(key) {
            if (key.indexOf('_') === -1) return;
            var camelKey = key.replace(/_([a-z])/g, function(_, c) { return c.toUpperCase(); });
            if (!params[camelKey]) params[camelKey] = params[key];
          });
        }
        const vm = this.props.vm;
        // 工程还没加载完时不执行 VM 类工具：等就绪或给明确报错（见 helper 注释）。
        // 撤销要整体重载工程，主进程给了 180s 预算，等待预算也放宽到 170s。
        if (AI_TOOLS_NOT_REQUIRING_PROJECT.indexOf(toolName) === -1) {
          const waitBudgetMs = (toolName === 'undoAIChanges') ? 170000 : 25000;
          const gateResult = await waitProjectReadyForTools(vm, waitBudgetMs);
          if (gateResult) {
            EditorPreload.sendAIToolResponse({ requestId, result: gateResult });
            return;
          }
        }
        // 改动类工具在执行前后各抓一次工程状态，交给 ai-undo-journal 记账。
        // 失败的工具也可能已经改了一半，所以不看 result.success，只看前后是否真有差异。
        const undoBefore = AI_UNDO_TRACKED_TOOLS.indexOf(toolName) !== -1
          ? captureUndoState(vm)
          : null;
        let result = { success: false, error: 'Unknown tool' };
        try {
          switch (toolName) {
            case 'setSpriteProperty': {
              const propName = String(params.spriteName || params.sprite_name || '').trim();
              const propTarget = (params.targetId && vm.runtime.getTargetById(params.targetId)) ||
                vm.runtime.targets.find(t => !t.isStage && t.getName() === propName);
              if (!propTarget) {
                const names = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName());
                const hint = closestName(propName, names);
                result = { success: false, error: 'Sprite "' + propName + '" not found.' +
                  (hint ? ' Did you mean "' + hint + '"?' : '') +
                  ' Available: ' + (names.length ? names.join(', ') : '(none)') };
                break;
              }
              const propBefore = {
                x: Math.round(propTarget.x), y: Math.round(propTarget.y), size: propTarget.size,
                direction: propTarget.direction, visible: propTarget.visible
              };
              const propWarnings = [];
              const asNumber = (raw, label, min, max) => {
                const num = Number(raw);
                if (isNaN(num)) { propWarnings.push(label + ' "' + raw + '" is not a number and was ignored.'); return null; }
                // Scratch 自己会夹紧，但静默夹紧会让模型以为设成功了，说明一下
                if (num < min || num > max) {
                  propWarnings.push(label + ' ' + num + ' is outside ' + min + '–' + max + ' and was clamped by Scratch.');
                }
                return num;
              };
              if (params.x !== undefined) {
                const nx = asNumber(params.x, 'x', -240, 240);
                if (nx !== null) propTarget.setXY(nx, propTarget.y);
              }
              if (params.y !== undefined) {
                const ny = asNumber(params.y, 'y', -180, 180);
                if (ny !== null) propTarget.setXY(propTarget.x, ny);
              }
              if (params.size !== undefined) {
                const ns = asNumber(params.size, 'size', 5, 535);
                if (ns !== null) propTarget.setSize(ns);
              }
              if (params.direction !== undefined) {
                const nd = Number(params.direction);
                if (isNaN(nd)) propWarnings.push('direction "' + params.direction + '" is not a number and was ignored.');
                else propTarget.setDirection(nd);
              }
              if (params.visible !== undefined) {
                propTarget.setVisible(params.visible === true || params.visible === 'true');
              }
              if (params.draggable !== undefined) {
                propTarget.setDraggable(params.draggable === true || params.draggable === 'true');
              }
              if (params.rotationStyle !== undefined) {
                const STYLES = ['all around', 'left-right', "don't rotate"];
                const style = String(params.rotationStyle);
                if (STYLES.indexOf(style) < 0) {
                  propWarnings.push('rotationStyle must be one of: ' + STYLES.join(' / ') + '. Got "' + style + '", ignored.');
                } else {
                  propTarget.setRotationStyle(style);
                }
              }
              vm.runtime.emitProjectChanged();
              vm.emitTargetsUpdate();
              result = { success: true, data: {
                name: propTarget.getName(),
                before: propBefore,
                after: {
                  x: Math.round(propTarget.x), y: Math.round(propTarget.y), size: propTarget.size,
                  direction: propTarget.direction, visible: propTarget.visible,
                  draggable: propTarget.draggable, rotationStyle: propTarget.rotationStyle
                },
                warnings: propWarnings.length ? propWarnings : undefined
              } };
              break;
            }
            case 'getSpriteProperty': {
              const target = vm.runtime.getTargetById(params.targetId) || vm.runtime.targets.find(t => t.getName() === params.spriteName);
              if (!target) { result = { success: false, error: 'Sprite not found' }; break; }
              result = { success: true, data: { name: target.getName(), x: target.x, y: target.y, size: target.size, direction: target.direction, visible: target.visible, draggable: target.draggable, rotationStyle: target.rotationStyle, currentCostume: target.currentCostume, costumeCount: target.getCostumes().length } };
              break;
            }
            case 'getSpriteScripts': {
              // The AI tool sends sprite_name; older internal callers send spriteName.
              const scriptsTargetName = params.spriteName || params.sprite_name || 'Stage';
              const target = vm.runtime.targets.find(t => t.getName() === scriptsTargetName);
              if (!target) {
                const available = vm.runtime.targets.filter(t => t.isOriginal).map(t => t.getName()).join(', ');
                result = { success: false, error: 'Sprite "' + scriptsTargetName + '" not found. Available: ' + available };
                break;
              }
              // 带编号的 DSL：与工程快照同一格式，模型可以直接用返回的编号指定其中的积木
              const annotatedScripts = collectTargetDsl(target).map(script => ({
                blockId: script.blockId,
                dsl: dslLinesFromBlocks(target.blocks._blocks, script.blockId, vm.runtime,
                  blockId => tidOfBlock(vm.runtime, blockId)).join('\n')
              }));
              result = { success: true, data: { spriteName: scriptsTargetName, scriptCount: annotatedScripts.length, scripts: annotatedScripts } };
              break;
            }
            case 'setVariable': {
              const varTargetInfo = resolveDataTarget(vm, params);
              if (!varTargetInfo.target) { result = { success: false, error: varTargetInfo.error }; break; }
              const varName = params.variableName || params.variable_name;
              const found = findDataVariable(vm, varTargetInfo.target, varName, '');
              if (!found.variable) { result = { success: false, error: found.error }; break; }
              if (params.value === undefined) {
                result = { success: false, error: 'No value provided. Pass value (number or text).' };
                break;
              }
              const previous = found.variable.value;
              // 走 VM 的 setVariableValue：云变量需要同步，直接改字段会漏掉
              const applied = vm.setVariableValue(found.owner.id, found.variable.id, coerceScratchValue(params.value));
              if (!applied) { result = { success: false, error: 'Failed to set variable "' + varName + '"' }; break; }
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: {
                name: found.variable.name, value: found.variable.value, previousValue: previous,
                scope: found.scope, owner: found.owner.getName()
              } };
              break;
            }
            case 'createVariable': {
              const newVarTargetInfo = resolveDataTarget(vm, params);
              if (!newVarTargetInfo.target) { result = { success: false, error: newVarTargetInfo.error }; break; }
              const newVarTarget = newVarTargetInfo.target;
              const newVarName = String(params.variableName || params.variable_name || '').trim();
              if (!newVarName) { result = { success: false, error: 'No variable name provided' }; break; }
              // 同名列表已存在：Scratch 允许，但模型几乎总是搞错了工具，先拦下来
              const clashingList = newVarTarget.lookupVariableByNameAndType(newVarName, 'list');
              if (clashingList) {
                result = { success: false, error: 'A list named "' + newVarName + '" already exists in this scope. Pick a different name, or use create_list if you meant a list.' };
                break;
              }
              const alreadyThere = findDataVariable(vm, newVarTarget, newVarName, '');
              if (alreadyThere.variable) {
                // 已存在就返回它，并把作用域说清楚（避免"我建了但代码里读不到"）
                result = { success: true, data: {
                  name: alreadyThere.variable.name, value: alreadyThere.variable.value,
                  existed: true, scope: alreadyThere.scope, owner: alreadyThere.owner.getName()
                } };
                break;
              }
              const newVarId = '_ai_var_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
              newVarTarget.createVariable(newVarId, newVarName, '', false);
              const createdVar = newVarTarget.variables[newVarId];
              if (createdVar) {
                const initial = params.initialValue !== undefined ? params.initialValue : params.initial_value;
                createdVar.value = initial !== undefined ? coerceScratchValue(initial) : 0;
              }
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: {
                name: newVarName, value: createdVar ? createdVar.value : 0, existed: false,
                scope: newVarTarget.isStage ? 'global' : 'local', owner: newVarTarget.getName()
              } };
              break;
            }
            case 'deleteVariable': {
              const delVarTargetInfo = resolveDataTarget(vm, params);
              if (!delVarTargetInfo.target) { result = { success: false, error: delVarTargetInfo.error }; break; }
              const delVarName = params.variableName || params.variable_name || params.listName || params.list_name;
              const delType = params.isList || params.is_list ? 'list' : '';
              const toDelete = findDataVariable(vm, delVarTargetInfo.target, delVarName, delType);
              if (!toDelete.variable) { result = { success: false, error: toDelete.error }; break; }
              // 仍被积木引用时删掉会留下空槽的积木，先告诉模型而不是默默破坏工程
              const referencing = [];
              vm.runtime.targets.forEach(t => {
                Object.keys(t.blocks._blocks).forEach(bid => {
                  const b = t.blocks._blocks[bid];
                  const f = b.fields && (b.fields.VARIABLE || b.fields.LIST);
                  if (f && f.id === toDelete.variable.id && referencing.indexOf(t.getName()) < 0) {
                    referencing.push(t.getName());
                  }
                });
              });
              if (referencing.length && !(params.force === true || params.force === 'true')) {
                result = { success: false, error: 'Still used by blocks in: ' + referencing.join(', ') +
                  '. Remove those blocks first, or pass force: true to delete anyway (the blocks will be left with an empty slot).' };
                break;
              }
              toDelete.owner.deleteVariable(toDelete.variable.id);
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: {
                name: delVarName, type: delType === 'list' ? 'list' : 'variable',
                owner: toDelete.owner.getName(), wasReferencedBy: referencing
              } };
              break;
            }
            case 'renameVariable': {
              const renVarTargetInfo = resolveDataTarget(vm, params);
              if (!renVarTargetInfo.target) { result = { success: false, error: renVarTargetInfo.error }; break; }
              const oldVarName = params.variableName || params.variable_name || params.listName || params.list_name;
              const newVarLabel = String(params.newName || params.new_name || '').trim();
              const renType = params.isList || params.is_list ? 'list' : '';
              if (!newVarLabel) { result = { success: false, error: 'No new name provided' }; break; }
              const toRename = findDataVariable(vm, renVarTargetInfo.target, oldVarName, renType);
              if (!toRename.variable) { result = { success: false, error: toRename.error }; break; }
              const taken = toRename.owner.lookupVariableByNameAndType(newVarLabel, renType);
              if (taken) { result = { success: false, error: 'A ' + (renType === 'list' ? 'list' : 'variable') + ' named "' + newVarLabel + '" already exists in that scope.' }; break; }
              // renameVariable 会顺带更新引用它的积木字段
              toRename.owner.renameVariable(toRename.variable.id, newVarLabel);
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: { oldName: oldVarName, newName: newVarLabel, owner: toRename.owner.getName() } };
              break;
            }
            case 'createList': {
              const newListTargetInfo = resolveDataTarget(vm, params);
              if (!newListTargetInfo.target) { result = { success: false, error: newListTargetInfo.error }; break; }
              const newListTarget = newListTargetInfo.target;
              const newListName = String(params.listName || params.list_name || '').trim();
              if (!newListName) { result = { success: false, error: 'No list name provided' }; break; }
              const clashingVar = newListTarget.lookupVariableByNameAndType(newListName, '');
              if (clashingVar) {
                result = { success: false, error: 'A variable named "' + newListName + '" already exists in this scope. Pick a different name, or use create_variable if you meant a variable.' };
                break;
              }
              const listExists = findDataVariable(vm, newListTarget, newListName, 'list');
              if (listExists.variable) {
                const existingItems = Array.isArray(listExists.variable.value) ? listExists.variable.value : [];
                result = { success: true, data: Object.assign({
                  name: listExists.variable.name, existed: true,
                  scope: listExists.scope, owner: listExists.owner.getName()
                }, listPreview(existingItems)) };
                break;
              }
              const newListId = '_ai_list_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
              newListTarget.createVariable(newListId, newListName, 'list', false);
              const createdList = newListTarget.variables[newListId];
              if (createdList) {
                const seedItems = params.items !== undefined ? params.items : params.initialItems;
                createdList.value = Array.isArray(seedItems) ? seedItems.map(coerceScratchValue) : [];
              }
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: Object.assign({
                name: newListName, existed: false,
                scope: newListTarget.isStage ? 'global' : 'local', owner: newListTarget.getName()
              }, listPreview(createdList ? createdList.value : [])) };
              break;
            }
            case 'getVariable': {
              const getVarTargetInfo = resolveDataTarget(vm, params);
              if (!getVarTargetInfo.target) { result = { success: false, error: getVarTargetInfo.error }; break; }
              const getVarName = params.variableName || params.variable_name;
              const gotVar = findDataVariable(vm, getVarTargetInfo.target, getVarName, '');
              if (!gotVar.variable) { result = { success: false, error: gotVar.error }; break; }
              result = { success: true, data: {
                name: gotVar.variable.name, value: gotVar.variable.value,
                scope: gotVar.scope, owner: gotVar.owner.getName(), isCloud: !!gotVar.variable.isCloud
              } };
              break;
            }
            case 'addToList': {
              const addListTargetInfo = resolveDataTarget(vm, params);
              if (!addListTargetInfo.target) { result = { success: false, error: addListTargetInfo.error }; break; }
              const addListTarget = addListTargetInfo.target;
              const addListName = String(params.listName || params.list_name || '').trim();
              if (!addListName) { result = { success: false, error: 'No list name provided' }; break; }
              // 支持一次追加多项：模型常需要填一整批数据
              const rawItems = params.items !== undefined ? params.items : params.item;
              if (rawItems === undefined || rawItems === null) {
                result = { success: false, error: 'No item provided. Pass item (one value) or items (an array).' };
                break;
              }
              const toAppend = (Array.isArray(rawItems) ? rawItems : [rawItems]).map(coerceScratchValue);
              let addList = null;
              let addCreated = false;
              const addFound = findDataVariable(vm, addListTarget, addListName, 'list');
              if (addFound.variable) {
                addList = addFound.variable;
              } else {
                // 同名变量存在时不要静默建列表，那会造出两个同名东西
                if (addListTarget.lookupVariableByNameAndType(addListName, '')) {
                  result = { success: false, error: 'A variable named "' + addListName + '" already exists in this scope, so a list cannot share that name.' };
                  break;
                }
                const autoId = '_ai_list_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
                addListTarget.createVariable(autoId, addListName, 'list', false);
                addList = addListTarget.variables[autoId];
                addCreated = true;
              }
              if (!Array.isArray(addList.value)) addList.value = [];
              toAppend.forEach(function(v) { addList.value.push(v); });
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: Object.assign({
                listName: addListName, added: toAppend.length, createdList: addCreated,
                owner: (addFound.owner || addListTarget).getName()
              }, listPreview(addList.value)) };
              break;
            }
            case 'deleteFromList': {
              const delItemTargetInfo = resolveDataTarget(vm, params);
              if (!delItemTargetInfo.target) { result = { success: false, error: delItemTargetInfo.error }; break; }
              const delItemName = params.listName || params.list_name;
              const delItemFound = findDataVariable(vm, delItemTargetInfo.target, delItemName, 'list');
              if (!delItemFound.variable) { result = { success: false, error: delItemFound.error }; break; }
              const delItemList = delItemFound.variable;
              if (!Array.isArray(delItemList.value)) delItemList.value = [];
              const delToken = String(params.index === undefined ? '' : params.index).trim().toLowerCase();
              let removed = null;
              if (delToken === 'all') {
                removed = delItemList.value.length;
                delItemList.value = [];
              } else {
                if (delItemList.value.length === 0) {
                  result = { success: false, error: 'List "' + delItemName + '" is already empty.' };
                  break;
                }
                const delIdx = resolveListIndex(params.index, delItemList.value.length, {});
                if (delIdx.error) { result = { success: false, error: delIdx.error }; break; }
                removed = delItemList.value.splice(delIdx.index, 1)[0];
              }
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: Object.assign({
                listName: delItemName,
                removed: delToken === 'all' ? undefined : removed,
                removedCount: delToken === 'all' ? removed : 1,
                owner: delItemFound.owner.getName()
              }, listPreview(delItemList.value)) };
              break;
            }
            case 'getList': {
              const getListTargetInfo = resolveDataTarget(vm, params);
              if (!getListTargetInfo.target) { result = { success: false, error: getListTargetInfo.error }; break; }
              const getListName = params.listName || params.list_name;
              const gotList = findDataVariable(vm, getListTargetInfo.target, getListName, 'list');
              if (!gotList.variable) { result = { success: false, error: gotList.error }; break; }
              const allItems = Array.isArray(gotList.variable.value) ? gotList.variable.value : [];
              // 默认给完整内容；超长时按 limit 截断并说明还剩多少
              const limit = params.limit !== undefined ? Math.max(1, parseInt(params.limit, 10) || 100) : 200;
              result = { success: true, data: Object.assign({
                name: gotList.variable.name, scope: gotList.scope, owner: gotList.owner.getName()
              }, listPreview(allItems, limit)) };
              break;
            }
            case 'deleteSprite': {
              const delSpriteName = String(params.spriteName || params.sprite_name || '').trim();
              const delSprite = (params.targetId && vm.runtime.getTargetById(params.targetId)) ||
                vm.runtime.targets.find(t => !t.isStage && t.getName() === delSpriteName);
              if (!delSprite) {
                const names = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName());
                const hint = closestName(delSpriteName, names);
                result = { success: false, error: 'Sprite "' + delSpriteName + '" not found.' +
                  (hint ? ' Did you mean "' + hint + '"?' : '') +
                  ' Available: ' + (names.length ? names.join(', ') : '(none)') };
                break;
              }
              if (delSprite.isStage) { result = { success: false, error: 'The Stage cannot be deleted.' }; break; }
              // 删角色会一并丢掉它的脚本/造型/局部变量，先把这些数出来放进返回值，
              // 让模型（和用户）看到代价，而不是只回一个 success。
              const lostScripts = Object.keys(delSprite.blocks._blocks)
                .filter(id => delSprite.blocks._blocks[id].topLevel).length;
              const lostVars = Object.values(delSprite.variables).filter(v => v.type !== 'list').map(v => v.name);
              const lostLists = Object.values(delSprite.variables).filter(v => v.type === 'list').map(v => v.name);
              const removedName = delSprite.getName();
              vm.deleteSprite(delSprite.id);
              vm.runtime.emitProjectChanged();
              vm.emitTargetsUpdate();
              result = { success: true, data: {
                name: removedName, deletedScripts: lostScripts,
                deletedVariables: lostVars, deletedLists: lostLists,
                remainingSprites: vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName())
              } };
              break;
            }
            case 'renameSprite': {
              const renOldName = String(params.spriteName || params.sprite_name || params.sourceName || params.source_name || '').trim();
              const renNewName = String(params.newName || params.new_name || '').trim();
              if (!renNewName) { result = { success: false, error: 'No new name provided' }; break; }
              const renSprite = vm.runtime.targets.find(t => !t.isStage && t.getName() === renOldName);
              if (!renSprite) {
                const names = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName());
                result = { success: false, error: 'Sprite "' + renOldName + '" not found. Available: ' +
                  (names.length ? names.join(', ') : '(none)') };
                break;
              }
              const nameTaken = vm.runtime.targets.some(t => !t.isStage && t.id !== renSprite.id && t.getName() === renNewName);
              if (nameTaken) { result = { success: false, error: 'A sprite named "' + renNewName + '" already exists.' }; break; }
              vm.renameSprite(renSprite.id, renNewName);
              // renameSprite 遇到保留字或重名会静默改成别的名字，回报实际结果
              const actualName = renSprite.getName();
              vm.runtime.emitProjectChanged();
              vm.emitTargetsUpdate();
              result = { success: true, data: {
                oldName: renOldName, newName: actualName,
                renamedAsRequested: actualName === renNewName
              } };
              break;
            }
            case 'getAllSprites': {
              const spriteInfos = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => ({
                name: t.getName(), x: Math.round(t.x), y: Math.round(t.y), size: t.size,
                direction: t.direction, visible: t.visible, draggable: t.draggable,
                rotationStyle: t.rotationStyle,
                currentCostume: t.currentCostume + 1,
                costumes: t.getCostumes().map(c => c.name),
                sounds: t.getSounds().map(s => s.name),
                scriptCount: Object.keys(t.blocks._blocks).filter(id => t.blocks._blocks[id].topLevel).length,
                variables: Object.values(t.variables).filter(v => v.type !== 'list').map(v => v.name),
                lists: Object.values(t.variables).filter(v => v.type === 'list').map(v => v.name)
              }));
              const stageTarget = vm.runtime.getTargetForStage();
              result = { success: true, data: {
                spriteCount: spriteInfos.length,
                sprites: spriteInfos,
                stage: stageTarget ? {
                  backdrops: stageTarget.getCostumes().map(c => c.name),
                  currentBackdrop: stageTarget.currentCostume + 1,
                  globalVariables: Object.values(stageTarget.variables).filter(v => v.type !== 'list').map(v => v.name),
                  globalLists: Object.values(stageTarget.variables).filter(v => v.type === 'list').map(v => v.name)
                } : null
              } };
              break;
            }
            case 'getAllVariables': {
              const varRows = [];
              vm.runtime.targets.filter(t => t.isStage || t.isOriginal).forEach(t => {
                Object.values(t.variables).filter(v => v.type !== 'list').forEach(v => {
                  varRows.push({
                    name: v.name, value: v.value,
                    owner: t.getName(), scope: t.isStage ? 'global' : 'local',
                    isCloud: !!v.isCloud
                  });
                });
              });
              result = { success: true, data: { count: varRows.length, variables: varRows } };
              break;
            }
            case 'getAllLists': {
              const listRows = [];
              vm.runtime.targets.filter(t => t.isStage || t.isOriginal).forEach(t => {
                Object.values(t.variables).filter(v => v.type === 'list').forEach(l => {
                  const items = Array.isArray(l.value) ? l.value : [];
                  listRows.push(Object.assign({
                    name: l.name, owner: t.getName(), scope: t.isStage ? 'global' : 'local'
                  }, listPreview(items, 10)));
                });
              });
              result = { success: true, data: { count: listRows.length, lists: listRows } };
              break;
            }
            case 'getProjectSummary': {
              const targets = vm.runtime.targets;
              const stage = targets.find(t => t.isStage);
              function getScriptInfo(t) {
                var blks = t.blocks._blocks;
                var topBlocks = [];
                Object.keys(blks).forEach(function(bId) {
                  var b = blks[bId];
                  if (b.topLevel && b.parent === null) topBlocks.push(b.opcode);
                });
                return { scriptCount: topBlocks.length, scripts: topBlocks };
              }
              const spriteList = targets.filter(t => !t.isStage).map(t => ({
                name: t.getName(), x: t.x, y: t.y, size: t.size, direction: t.direction,
                visible: t.visible, costumeCount: t.getCostumes().length,
                variables: Object.values(t.variables).filter(v => v.type !== 'list').map(v => ({ name: v.name, value: v.value })),
                lists: Object.values(t.variables).filter(v => v.type === 'list').map(v => ({ name: v.name, length: v.value.length })),
                scriptCount: getScriptInfo(t).scriptCount, scripts: getScriptInfo(t).scripts
              }));
              var stageScriptInfo = stage ? getScriptInfo(stage) : { scriptCount: 0, scripts: [] };
              result = { success: true, data: {
                spriteCount: spriteList.length, sprites: spriteList,
                stageVariables: stage ? Object.values(stage.variables).filter(v => v.type !== 'list').map(v => ({ name: v.name, value: v.value })) : [],
                stageLists: stage ? Object.values(stage.variables).filter(v => v.type === 'list').map(v => ({ name: v.name, length: v.value.length })) : [],
                stageScriptCount: stageScriptInfo.scriptCount, stageScripts: stageScriptInfo.scripts
              } };
              break;
            }
            case 'getSpriteLibrary': {
              try {
                const libModule = await import(
                  /* webpackChunkName: "sprite-library" */
                  'scratch-gui/src/lib/libraries/tw-async-libraries'
                );
                const getLib = libModule.getSpriteLibrary;
                const library = getLib();
                const libData = library && library.then ? await library : library;
                if (!libData || !Array.isArray(libData)) {
                  result = { success: false, error: 'Sprite library not available' };
                  break;
                }
                const sprites = libData.map(function(s) {
                  return { name: s.name, tags: s.tags || [] };
                });
                result = { success: true, data: { count: sprites.length, sprites: sprites } };
              } catch (e) {
                result = { success: false, error: 'Failed to load sprite library: ' + (e.message || String(e)) };
              }
              break;
            }
            case 'addSprite': {
              const spriteName = String(params.spriteName || params.sprite_name || params.name || '').trim();
              if (spriteName) {
                // Named sprite: load from built-in library
                const storage = vm.runtime.storage;
                const libModule = await import(
                  /* webpackChunkName: "sprite-library" */
                  'scratch-gui/src/lib/libraries/tw-async-libraries'
                );
                const getLib = libModule.getSpriteLibrary;
                const library = getLib();
                const libData = library && library.then ? await library : library;
                if (!libData || !Array.isArray(libData) || libData.length === 0) {
                  result = { success: false, error: 'Sprite library not available' };
                  break;
                }
                const searchLower = spriteName.toLowerCase();
                let match = libData.find(s => s.name.toLowerCase() === searchLower);
                if (!match) {
                  match = libData.find(s => s.name.toLowerCase().includes(searchLower) || searchLower.includes(s.name.toLowerCase()));
                }
                if (!match) {
                  const available = libData.slice(0, 30).map(s => s.name).join(', ');
                  result = { success: false, error: 'Sprite "' + spriteName + '" not found in library. Available: ' + available };
                  break;
                }
                // Data structure: match.costumes[] is the source of truth (no top-level md5/info/json)
                const firstCostume = (match.costumes && match.costumes[0]) || {};
                const md5ext = firstCostume.md5ext || (firstCostume.assetId ? firstCostume.assetId + '.' + (firstCostume.dataFormat || 'svg') : '');
                if (!md5ext) {
                  result = { success: false, error: 'Sprite "' + spriteName + '" has no costume md5ext in library data' };
                  break;
                }
                const dotIdx = md5ext.lastIndexOf('.');
                const assetId = dotIdx > 0 ? md5ext.substring(0, dotIdx) : md5ext;
                const dataFormat = dotIdx > 0 ? md5ext.substring(dotIdx + 1) : 'svg';
                const assetType = dataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                let asset = null;
                try {
                  asset = await storage.load(assetType, assetId);
                } catch (loadErr) {
                  // Multi-source fallback: assets.scratch.mit.edu → cdn.assets.scratch.mit.edu
                  const assetSources = [
                    'https://assets.scratch.mit.edu/internalapi/asset/' + md5ext + '/get/',
                    'https://cdn.assets.scratch.mit.edu/internalapi/asset/' + md5ext + '/get/'
                  ];
                  for (let srcIdx = 0; srcIdx < assetSources.length; srcIdx++) {
                    try {
                      const buffer = await EditorPreload.fetchImage(assetSources[srcIdx]);
                      const newAssetId = storage.builtinHelper._store(assetType, dataFormat, new Uint8Array(buffer), null);
                      asset = storage.builtinHelper.get(newAssetId);
                      break;
                    } catch (fetchErr) {
                      // try next source
                    }
                  }
                  if (!asset) {
                    result = { success: false, error: 'Failed to load sprite asset "' + md5ext + '": all sources failed (assets.scratch.mit.edu and cdn.assets.scratch.mit.edu)' };
                    break;
                  }
                }
                if (!asset) {
                  result = { success: false, error: 'Failed to load sprite asset "' + md5ext + '": asset is null' };
                  break;
                }
                const rcX = firstCostume.rotationCenterX != null ? firstCostume.rotationCenterX : 47;
                const rcY = firstCostume.rotationCenterY != null ? firstCostume.rotationCenterY : 47;
                const costume = {
                  assetId: assetId,
                  name: firstCostume.name || match.name,
                  md5ext: md5ext,
                  dataFormat: dataFormat,
                  rotationCenterX: rcX,
                  rotationCenterY: rcY,
                  bitmapResolution: firstCostume.bitmapResolution || (dataFormat === 'svg' ? 1 : 2),
                  asset: asset
                };
                const spriteObj = {
                  isStage: false,
                  name: spriteName,
                  variables: {},
                  lists: {},
                  broadcasts: {},
                  blocks: {},
                  comments: {},
                  currentCostume: 0,
                  costumes: [costume],
                  sounds: [],
                  volume: 100,
                  layerOrder: vm.runtime.targets.length,
                  visible: true,
                  x: 0,
                  y: 0,
                  size: 100,
                  direction: 90,
                  draggable: false,
                  rotationStyle: 'all around'
                };
                // Load additional costumes from match.costumes array (skip index 0, already loaded)
                try {
                  if (match.sounds && match.sounds.length > 0) {
                    spriteObj.sounds = match.sounds;
                  }
                  if (match.costumes && match.costumes.length > 1) {
                    for (let ci = 1; ci < match.costumes.length; ci++) {
                      const c = match.costumes[ci];
                      const cMd5ext = c.md5ext || (c.assetId ? c.assetId + '.' + (c.dataFormat || 'svg') : '');
                      if (!cMd5ext) continue;
                      const cDotIdx = cMd5ext.lastIndexOf('.');
                      const cAssetId = cDotIdx > 0 ? cMd5ext.substring(0, cDotIdx) : cMd5ext;
                      const cDataFormat = cDotIdx > 0 ? cMd5ext.substring(cDotIdx + 1) : 'svg';
                      const cAssetType = cDataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                      let cAsset = null;
                      try { cAsset = await storage.load(cAssetType, cAssetId); } catch (e) {}
                      if (!cAsset) {
                        const cSources = [
                          'https://assets.scratch.mit.edu/internalapi/asset/' + cMd5ext + '/get/',
                          'https://cdn.assets.scratch.mit.edu/internalapi/asset/' + cMd5ext + '/get/'
                        ];
                        for (let csIdx = 0; csIdx < cSources.length; csIdx++) {
                          try {
                            const cBuf = await EditorPreload.fetchImage(cSources[csIdx]);
                            const cAid = storage.builtinHelper._store(cAssetType, cDataFormat, new Uint8Array(cBuf), null);
                            cAsset = storage.builtinHelper.get(cAid);
                            break;
                          } catch (e2) {}
                        }
                      }
                      if (cAsset) {
                        spriteObj.costumes.push({
                          assetId: cAssetId,
                          name: c.name || 'costume' + (ci + 1),
                          md5ext: cMd5ext,
                          dataFormat: cDataFormat,
                          rotationCenterX: c.rotationCenterX != null ? c.rotationCenterX : 47,
                          rotationCenterY: c.rotationCenterY != null ? c.rotationCenterY : 47,
                          bitmapResolution: c.bitmapResolution || (cDataFormat === 'svg' ? 1 : 2),
                          asset: cAsset
                        });
                      }
                    }
                  }
                } catch (multiCostumeErr) {
                  // Multi-costume loading failed, continue with single costume
                }
                await addSpriteWithoutPendingExtensionWait(vm, spriteObj);
                const newTarget = vm.runtime.targets[vm.runtime.targets.length - 1];
                // Scratch 遇到重名会自动加序号，库里的匹配名也可能与请求名不同；
                // 回报实际落地的名字，否则模型下一步会按错名字去找这个角色。
                const addedName = newTarget ? newTarget.getName() : spriteName;
                result = { success: true, data: {
                  name: addedName, requestedName: spriteName, matchedName: match.name,
                  renamedByScratch: addedName !== spriteName,
                  id: newTarget ? newTarget.id : null, source: 'library',
                  costumes: newTarget ? newTarget.getCostumes().map(c => c.name) : [],
                  sounds: newTarget ? newTarget.getSounds().map(sd => sd.name) : []
                } };
              } else {
                // No spriteName: create blank rectangle sprite
                try {
                const blankName = 'Sprite' + (vm.runtime.targets.length);
                const storage = vm.runtime.storage;
                const svgContent = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#4c97ff"/></svg>';
                const data = new TextEncoder().encode(svgContent);
                const assetId = storage.builtinHelper._store(storage.AssetType.ImageVector, storage.DataFormat.SVG, data, null);
                const asset = storage.builtinHelper.get(assetId);
                const costume = { assetId: assetId, name: 'costume1', md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 50, rotationCenterY: 50, bitmapResolution: 1, asset: asset };
                const spriteObj = { isStage: false, name: blankName, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [costume], sounds: [], volume: 100, layerOrder: vm.runtime.targets.length, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around' };
                await addSpriteWithoutPendingExtensionWait(vm, spriteObj);
                const newTarget = vm.runtime.targets[vm.runtime.targets.length - 1];
                result = { success: true, data: { name: blankName, id: newTarget ? newTarget.id : null, source: 'blank' } };
                } catch (blankErr) { result = { success: false, error: 'Failed to add blank sprite: ' + (blankErr.message || String(blankErr)) }; }
              }
              break;
            }
            case 'addSpriteFromLibrary': {
              try {
                const spriteName = (params.spriteName || params.name || '').trim();
                if (!spriteName) { result = { success: false, error: 'No sprite name provided' }; break; }
                const storage = vm.runtime.storage;
                const libModule = await import(
                  /* webpackChunkName: "sprite-library" */
                  'scratch-gui/src/lib/libraries/tw-async-libraries'
                );
                const getLib = libModule.getSpriteLibrary;
                const library = getLib();
                const libData = library && library.then ? await library : library;
                if (!libData || !Array.isArray(libData) || libData.length === 0) {
                  result = { success: false, error: 'Sprite library not available' };
                  break;
                }
                const searchLower = spriteName.toLowerCase();
                let match = libData.find(s => s.name.toLowerCase() === searchLower);
                if (!match) {
                  match = libData.find(s => s.name.toLowerCase().includes(searchLower) || searchLower.includes(s.name.toLowerCase()));
                }
                if (!match) {
                  const available = libData.slice(0, 30).map(s => s.name).join(', ');
                  result = { success: false, error: 'Sprite "' + spriteName + '" not found in library. Available: ' + available };
                  break;
                }
                const firstCostume = (match.costumes && match.costumes[0]) || {};
                const md5ext = firstCostume.md5ext || (firstCostume.assetId ? firstCostume.assetId + '.' + (firstCostume.dataFormat || 'svg') : '');
                if (!md5ext) {
                  result = { success: false, error: 'Sprite "' + spriteName + '" has no costume md5ext in library data' };
                  break;
                }
                const dotIdx = md5ext.lastIndexOf('.');
                const assetId = dotIdx > 0 ? md5ext.substring(0, dotIdx) : md5ext;
                const dataFormat = dotIdx > 0 ? md5ext.substring(dotIdx + 1) : 'svg';
                const assetType = dataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                let asset = null;
                try {
                  asset = await storage.load(assetType, assetId);
                } catch (loadErr) {
                  // Multi-source fallback: assets.scratch.mit.edu → cdn.assets.scratch.mit.edu
                  const assetSources = [
                    'https://assets.scratch.mit.edu/internalapi/asset/' + md5ext + '/get/',
                    'https://cdn.assets.scratch.mit.edu/internalapi/asset/' + md5ext + '/get/'
                  ];
                  for (let srcIdx = 0; srcIdx < assetSources.length; srcIdx++) {
                    try {
                      const buffer = await EditorPreload.fetchImage(assetSources[srcIdx]);
                      const newAssetId = storage.builtinHelper._store(assetType, dataFormat, new Uint8Array(buffer), null);
                      asset = storage.builtinHelper.get(newAssetId);
                      break;
                    } catch (fetchErr) {
                      // try next source
                    }
                  }
                  if (!asset) {
                    result = { success: false, error: 'Failed to load sprite asset "' + md5ext + '": all sources failed' };
                    break;
                  }
                }
                if (!asset) {
                  result = { success: false, error: 'Failed to load sprite asset "' + md5ext + '": asset is null' };
                  break;
                }
                const rcX = firstCostume.rotationCenterX != null ? firstCostume.rotationCenterX : 47;
                const rcY = firstCostume.rotationCenterY != null ? firstCostume.rotationCenterY : 47;
                const costume = {
                  assetId: assetId,
                  name: firstCostume.name || match.name,
                  md5ext: md5ext,
                  dataFormat: dataFormat,
                  rotationCenterX: rcX,
                  rotationCenterY: rcY,
                  bitmapResolution: firstCostume.bitmapResolution || (dataFormat === 'svg' ? 1 : 2),
                  asset: asset
                };
                const spriteObj = {
                  isStage: false, name: match.name, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
                  currentCostume: 0, costumes: [costume], sounds: match.sounds || [], volume: 100,
                  layerOrder: vm.runtime.targets.length, visible: true, x: 0, y: 0, size: 100, direction: 90,
                  draggable: false, rotationStyle: 'all around'
                };
                await addSpriteWithoutPendingExtensionWait(vm, spriteObj);
                const newTarget = vm.runtime.targets[vm.runtime.targets.length - 1];
                result = { success: true, data: { name: match.name, id: newTarget ? newTarget.id : null } };
              } catch (e2) { result = { success: false, error: 'Failed to add sprite from library: ' + (e2.message || String(e2)) }; }
              break;
            }
            case 'addCostumeFromLibrary': {
              try {
                const spriteName = params.spriteName || '';
                const costumeName = (params.costumeName || params.name || '').trim();
                if (!costumeName) { result = { success: false, error: 'No costume name provided' }; break; }
                const target = vm.runtime.targets.find(t => t.getName() === spriteName);
                if (!target) { result = { success: false, error: 'Sprite "' + spriteName + '" not found' }; break; }
                const storage = vm.runtime.storage;
                const libModule = await import(
                  /* webpackChunkName: "costume-library" */
                  'scratch-gui/src/lib/libraries/tw-async-libraries'
                );
                const getLib = libModule.getCostumeLibrary;
                const library = getLib();
                const libData = library && library.then ? await library : library;
                if (!libData || !Array.isArray(libData) || libData.length === 0) {
                  result = { success: false, error: 'Costume library not available' };
                  break;
                }
                const searchLower = costumeName.toLowerCase();
                let match = libData.find(c => c.name.toLowerCase() === searchLower);
                if (!match) {
                  match = libData.find(c => c.name.toLowerCase().includes(searchLower) || searchLower.includes(c.name.toLowerCase()));
                }
                if (!match) {
                  const available = libData.slice(0, 30).map(c => c.name).join(', ');
                  result = { success: false, error: 'Costume "' + costumeName + '" not found. Available: ' + available };
                  break;
                }
                const md5ext = match.md5ext;
                const dotIdx = md5ext.lastIndexOf('.');
                const assetId = dotIdx > 0 ? md5ext.substring(0, dotIdx) : md5ext;
                const dataFormat = dotIdx > 0 ? md5ext.substring(dotIdx + 1) : 'svg';
                const assetType = dataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                let asset = null;
                try {
                  asset = await storage.load(assetType, assetId);
                } catch (loadErr) {
                  // Multi-source fallback: assets.scratch.mit.edu → cdn.assets.scratch.mit.edu
                  const assetSources = [
                    'https://assets.scratch.mit.edu/internalapi/asset/' + md5ext + '/get/',
                    'https://cdn.assets.scratch.mit.edu/internalapi/asset/' + md5ext + '/get/'
                  ];
                  for (let srcIdx = 0; srcIdx < assetSources.length; srcIdx++) {
                    try {
                      const buffer = await EditorPreload.fetchImage(assetSources[srcIdx]);
                      const newAssetId = storage.builtinHelper._store(assetType, dataFormat, new Uint8Array(buffer), null);
                      asset = storage.builtinHelper.get(newAssetId);
                      break;
                    } catch (fetchErr) {
                      // try next source
                    }
                  }
                  if (!asset) {
                    result = { success: false, error: 'Failed to load costume asset "' + md5ext + '": all sources failed (assets.scratch.mit.edu and cdn.assets.scratch.mit.edu)' };
                    break;
                  }
                }
                if (!asset) {
                  result = { success: false, error: 'Failed to load costume asset "' + md5ext + '": asset is null after load attempts' };
                  break;
                }
                const rcX = match.rotationCenterX != null ? match.rotationCenterX : 47;
                const rcY = match.rotationCenterY != null ? match.rotationCenterY : 47;
                const costume = {
                  assetId: assetId, name: match.name, md5ext: md5ext, dataFormat: dataFormat,
                  rotationCenterX: rcX, rotationCenterY: rcY,
                  bitmapResolution: match.bitmapResolution || (dataFormat === 'svg' ? 1 : 2), asset: asset
                };
                target.addCostume(costume);
                target.setCostume(target.getCostumes().length - 1);
                vm.runtime.emitProjectChanged();
                result = { success: true, data: { costumeName: match.name, spriteName: spriteName } };
              } catch (e2) { result = { success: false, error: 'Failed to add costume from library: ' + (e2.message || String(e2)) }; }
              break;
            }
            case 'addBackdrop': {
              try {
                const backdropName = params.backdropName || 'Backdrop';
                const storage = vm.runtime.storage;
                const bgColors = { space: '#0a0a2e', arctic: '#d6eaf8', underwater: '#1a5276', desert: '#e8c27a', forest: '#1e5631', night: '#0a0a1a', city: '#4a5568', castle: '#5c4033', garden: '#7dcea0', savanna: '#c9a96e', classroom: '#fef9e7', room: '#e8dcc8', beach: '#f9e79f', mountain: '#7f8c8d', rainbow: '#e8daef' };
                const searchName = (backdropName || '').toLowerCase();
                let bgColor = '#5cb1d6';
                Object.keys(bgColors).forEach(k => { if (searchName.includes(k)) bgColor = bgColors[k]; });
                const backdropSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 360"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="' + bgColor + '" stop-opacity="0.9"/><stop offset="100%" stop-color="' + bgColor + '" stop-opacity="0.5"/></linearGradient></defs><rect width="480" height="360" fill="url(#g)"/><rect width="480" height="360" fill="' + bgColor + '" opacity="0.4"/></svg>';
                const data = new TextEncoder().encode(backdropSvg);
                const assetId = storage.builtinHelper._store(storage.AssetType.ImageVector, storage.DataFormat.SVG, data, null);
                const asset = storage.builtinHelper.get(assetId);
                const costume = { name: backdropName, assetId: assetId, md5ext: assetId + '.svg', dataFormat: 'svg', rotationCenterX: 240, rotationCenterY: 180, bitmapResolution: 1, asset: asset };
                await vm.addBackdrop(costume.md5ext, costume);
                result = { success: true, data: { name: backdropName } };
              } catch (e2) { result = { success: false, error: 'Failed to add backdrop: ' + (e2.message || String(e2)) }; }
              break;
            }
            case 'addSvg': {
              try {
                const payload = params || {};
                const requestedKind = String(payload.as || payload.kind || payload.type || '').trim().toLowerCase();
                const kind = (requestedKind === 'backdrop' || requestedKind === 'background' || requestedKind === 'bg' || requestedKind === 'stage') ? 'backdrop'
                  : (requestedKind === 'costume' || requestedKind === 'sprite') ? 'costume'
                    : '';
                if (!kind) {
                  result = { success: false, error: 'Pass as:"costume" (with sprite_name) to add the SVG as a costume, or as:"backdrop" to add it as a Stage backdrop.' };
                  break;
                }
                const prepared = prepareSvgArtwork(payload.svg);
                if (!prepared.ok) {
                  result = { success: false, error: prepared.error };
                  break;
                }
                const storage = vm.runtime.storage;
                if (!storage || !storage.builtinHelper) {
                  result = { success: false, error: 'Project storage is not available' };
                  break;
                }
                const assetId = storage.builtinHelper._store(
                  storage.AssetType.ImageVector, storage.DataFormat.SVG,
                  new TextEncoder().encode(prepared.svg), null
                );
                const asset = storage.builtinHelper.get(assetId);
                const md5ext = assetId + '.svg';
                const defaultName = kind === 'backdrop' ? 'backdrop' : 'costume';
                const requestedName = String(payload.name || payload.costumeName || payload.backdropName || '').trim() || defaultName;
                const costume = {
                  name: requestedName,
                  assetId: assetId,
                  md5: md5ext,
                  md5ext: md5ext,
                  dataFormat: 'svg',
                  rotationCenterX: prepared.centerX,
                  rotationCenterY: prepared.centerY,
                  bitmapResolution: 1,
                  asset: asset
                };
                const brokenError = 'Scratch could not render this SVG. Use only basic shapes, paths, groups/transforms, gradients and text, and avoid filters, masks, foreignObject, external images/fonts and href URLs.';
                if (kind === 'backdrop') {
                  const stage = vm.runtime.getTargetForStage();
                  if (!stage) { result = { success: false, error: 'Stage not found' }; break; }
                  const prevCostume = stage.currentCostume;
                  await vm.addBackdrop(md5ext, costume);
                  if (costume.broken) {
                    const idx = stage.getCostumes().indexOf(costume);
                    if (idx >= 0) stage.deleteCostume(idx);
                    if (stage.getCostumes().length) {
                      stage.setCostume(Math.min(prevCostume, stage.getCostumes().length - 1));
                    }
                    vm.runtime.emitProjectChanged();
                    result = { success: false, error: brokenError };
                    break;
                  }
                  result = { success: true, data: {
                    as: 'backdrop',
                    name: costume.name,
                    backdropName: costume.name,
                    requestedName: requestedName,
                    width: prepared.width,
                    height: prepared.height,
                    format: 'svg'
                  } };
                  break;
                }
                const spriteName = String(payload.spriteName || payload.sprite_name || payload.targetName || '').trim();
                if (!spriteName) {
                  result = { success: false, error: 'sprite_name is required when as is "costume". Pass the name of the sprite that should receive the costume.' };
                  break;
                }
                const target = vm.runtime.targets.find(t => !t.isStage && t.getName() === spriteName) ||
                  vm.runtime.targets.find(t => t.getName() === spriteName);
                if (!target) {
                  const names = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName());
                  const hint = closestName(spriteName, names);
                  result = { success: false, error: 'Sprite "' + spriteName + '" not found.' +
                    (hint ? ' Did you mean "' + hint + '"?' : '') +
                    ' Available: ' + (names.length ? names.join(', ') : '(none)') };
                  break;
                }
                if (target.isStage) {
                  result = { success: false, error: 'The Stage cannot receive a costume. Use as:"backdrop" to add an image to the Stage.' };
                  break;
                }
                const prevCostume = target.currentCostume;
                await vm.addCostume(md5ext, costume, target.id);
                if (costume.broken) {
                  const idx = target.getCostumes().indexOf(costume);
                  if (idx >= 0) target.deleteCostume(idx);
                  if (target.getCostumes().length) {
                    target.setCostume(Math.min(prevCostume, target.getCostumes().length - 1));
                  }
                  vm.runtime.emitProjectChanged();
                  result = { success: false, error: brokenError };
                  break;
                }
                result = { success: true, data: {
                  as: 'costume',
                  name: costume.name,
                  costumeName: costume.name,
                  requestedName: requestedName,
                  spriteName: target.getName(),
                  width: prepared.width,
                  height: prepared.height,
                  format: 'svg'
                } };
              } catch (e2) { result = { success: false, error: 'Failed to add SVG: ' + (e2.message || String(e2)) }; }
              break;
            }
            case 'addScript': {
              try {
                const targetName = params.spriteName || params.sprite_name || 'Stage';
                const target = vm.runtime.targets.find(t => t.getName() === targetName);
                if (!target) { result = { success: false, error: 'Target "' + targetName + '" not found' }; break; }
                let scriptText = params.script || '';
                if (!scriptText) { result = { success: false, error: 'No script provided. You passed: ' + JSON.stringify(params).substring(0, 200) + '. The "script" parameter MUST be a DSL text string like "event_whenflagclicked\\n  motion_movesteps 10", NOT a JSON object.' }; break; }
                if (typeof scriptText === 'object') {
                  try {
                    var converted = convertBlockObjToDsl(scriptText, 0, target && target.runtime);
                    scriptText = converted.join('\n');
                  } catch (convErr) {
                    result = { success: false, error: 'Failed to convert script object to DSL text: ' + (convErr.message || String(convErr)) + '. Please pass a DSL text string instead. Example: "event_whenflagclicked\\n  motion_movesteps 10"' };
                    break;
                  }
                }
                if (typeof scriptText !== 'string') { result = { success: false, error: 'Script must be a DSL text string (not ' + typeof scriptText + '). Example: "event_whenflagclicked\\n  motion_movesteps 10"' }; break; }
                // 与 execute_operations 的 add_script 走同一个入口：空行分隔多个脚本，
                // 全部校验通过后才创建积木（半套脚本比没有更糟）。
                const checkedScript = parseAndValidateDslScripts(scriptText, target);
                if (!checkedScript.success) {
                  result = { success: false, error: checkedScript.error };
                  break;
                }
                var allWarnings = checkedScript.warnings;

                var allBlocks = [];
                const reservedScripts = [];
                checkedScript.parsedScripts.forEach(function(parsed) {
                  buildScriptBlocks(parsed, target, { reserved: reservedScripts }).blocks.forEach(function(b) { allBlocks.push(b); });
                });
                allBlocks.forEach(function(b) { target.blocks.createBlock(b); });
                vm.runtime.emitProjectChanged();
                vm.emitWorkspaceUpdate();
                vm.emitTargetsUpdate();
                result = { success: true, data: { targetName: targetName, scriptsAdded: checkedScript.parsedScripts.length, blocksAdded: allBlocks.length, warnings: allWarnings.length ? allWarnings : undefined } };
              } catch (e2) {
                result = {
                  success: false,
                  error: 'Failed to add blocks: ' + (e2.message || String(e2)) +
                    '\nBlocks attempted: ' + (typeof allBlocks !== 'undefined' ? allBlocks.length : 0) +
                    '\nLast opcode: ' + (typeof allBlocks !== 'undefined' && allBlocks.length > 0 ? allBlocks[allBlocks.length - 1].opcode : 'unknown')
                };
              }
              break;
            }
            case 'executeOperations': {
              try {
                const operationsStr = params.operations || '[]';
                const contextMapping = params.contextMapping || {};
                // operations 可能以字符串传来（模型把数组二次编码）。解析失败时按宽容规则
                // 救回（重发内容/截断各有处理与提示）；双层编码的字符串再解一层。
                let operations;
                const parseWarnings = [];
                if (typeof operationsStr === 'string') {
                  let parsedOps;
                  try {
                    parsedOps = parseJsonTolerantly(operationsStr);
                  } catch (parseErr) {
                    result = { success: false, error: 'operations is not valid JSON: ' + (parseErr.message || String(parseErr)) };
                    break;
                  }
                  if (parsedOps.error) {
                    result = { success: false, error: 'operations is not valid JSON: ' + (parsedOps.error.message || String(parsedOps.error)) };
                    break;
                  }
                  operations = parsedOps.value;
                  if (parsedOps.warning) parseWarnings.push(parsedOps.warning);
                } else {
                  operations = operationsStr;
                }
                if (typeof operations === 'string') {
                  try {
                    operations = JSON.parse(operations);
                  } catch (doubleErr) {
                    result = { success: false, error: 'operations is a string that is not valid JSON (' + (doubleErr.message || String(doubleErr)) + '). Pass a real JSON array, not an encoded string.' };
                    break;
                  }
                }
                if (!Array.isArray(operations)) { result = { success: false, error: 'operations must be an array' }; break; }

                const opResults = [];

                // 优先用 contextMapping（tid → {sprite, blockId}）；查不到时把
                // targetId 当成真实 block id 再找一遍 —— get_sprite_scripts 返回的
                // 就是真实 id，模型经常直接把它当 targetId 传回来，旧实现只会报
                // "tid not found"，删除/插入/修改全部失败。
                function resolveBlockId(tid, spriteName) {
                  const entry = contextMapping[tid];
                  if (entry) {
                    const mappedTarget = vm.runtime.targets.find(t => t.getName() === entry.sprite);
                    if (mappedTarget && mappedTarget.blocks.getBlock(entry.blockId)) {
                      return { blockId: entry.blockId, target: mappedTarget };
                    }
                  }
                  // 编号也可以不来自这次请求附带的映射表：get_sprite_scripts 的返回值和
                  // 上一条改动摘要都会给出编号（包括本轮新建的积木）。按编辑器自己的编号记录查。
                  const knownBlockId = blockIdOfTid(vm.runtime, tid);
                  // 指定了 sprite 时先只在该角色里找，找不到不跨角色兜底，
                  // 避免把别的角色里碰巧相同的 id 删掉
                  let candidates = [];
                  if (spriteName) {
                    const named = vm.runtime.targets.find(t => t.getName() === spriteName);
                    if (named) candidates.push(named);
                  }
                  if (!candidates.length) candidates = vm.runtime.targets;
                  for (const candidate of candidates) {
                    if (knownBlockId && candidate.blocks.getBlock(knownBlockId)) {
                      return { blockId: knownBlockId, target: candidate };
                    }
                    if (candidate.blocks.getBlock(tid)) {
                      return { blockId: tid, target: candidate };
                    }
                  }
                  return null;
                }

                function getTarget(spriteName) {
                  return vm.runtime.targets.find(t => t.getName() === spriteName) || null;
                }


                // ── 会改动积木的操作：执行前后各拍一次该角色的脚本快照，结果里带上改动摘要 ──
                const SCRIPT_MUTATING_OPS = ['add_script', 'insert_blocks', 'delete_block', 'modify_input',
                  'replace_script', 'wrap_blocks', 'delete_script', 'duplicate_script'];
                const SCRIPT_SUMMARY_MAX_CHARS = 6000;
                /** 某个角色全部脚本的 DSL：{顶层积木 id: 文本} */
                const snapshotScripts = target => {
                    const snapshot = {};
                    const blockMap = target.blocks._blocks;
                    Object.keys(blockMap).forEach(id => {
                        const block = blockMap[id];
                        if (block && block.topLevel && block.parent === null && !block.shadow) {
                            // 带编号：改动摘要里的新积木因此马上有编号可用，模型可以在同一轮里继续修改它们
                            snapshot[id] = serializeScriptDsl(target, id, true);
                        }
                    });
                    return snapshot;
                };
                const clipScript = text => (text.length > SCRIPT_SUMMARY_MAX_CHARS
                  ? text.slice(0, SCRIPT_SUMMARY_MAX_CHARS) + '\n…' : text);
                /** 一次操作改动了哪些脚本：新增、修改、删除 */
                const describeScriptChange = (anchor, before) => {
                    if (!anchor || !before) return undefined;
                    const after = snapshotScripts(anchor.target);
                    const scripts = [];
                    Object.keys(after).forEach(id => {
                        if (!Object.prototype.hasOwnProperty.call(before, id)) {
                            scripts.push({ status: 'added', script: clipScript(after[id]) });
                        } else if (before[id] !== after[id]) {
                            scripts.push({ status: 'changed', before: clipScript(before[id]), script: clipScript(after[id]) });
                        }
                    });
                    Object.keys(before).forEach(id => {
                        if (!Object.prototype.hasOwnProperty.call(after, id)) {
                            scripts.push({ status: 'removed', before: clipScript(before[id]) });
                        }
                    });
                    return {
                        sprite: anchor.target.getName(),
                        added: scripts.filter(s => s.status === 'added').length,
                        changed: scripts.filter(s => s.status === 'changed').length,
                        removed: scripts.filter(s => s.status === 'removed').length,
                        scripts: scripts
                    };
                };
                /** 这次操作涉及的角色（改动摘要只拍它） */
                const opAnchor = op => {
                    if (op.type === 'add_script') {
                        const target = getTarget(op.sprite);
                        return target ? { target: target } : null;
                    }
                    if (op.type === 'duplicate_script') {
                        const target = getTarget(op.to_sprite || op.target_sprite);
                        return target ? { target: target } : null;
                    }
                    if (op.targetId || op.firstId) {
                        const resolved = resolveBlockId(op.targetId || op.firstId, op.sprite);
                        return resolved ? { target: resolved.target } : null;
                    }
                    return null;
                };

                /** 把 DSL 文本整理好返回；旧式的积木对象先转成 DSL 文本；其它类型返回 null */
                const opDslText = (value, target) => {
                    if (typeof value === 'string') return value;
                    if (value && typeof value === 'object') {
                        try {
                            return convertBlockObjToDsl(value, 0, target && target.runtime).join('\n');
                        } catch (e) {
                            return null;
                        }
                    }
                    return null;
                };

                /**
                 * 只检查、不改动工程。返回 {error} 表示这项操作不合法；dryRun 时另外返回
                 * {preview} 给模型看将要写入的内容。检查通过返回 null。
                 */
                function precheckOperation (op) {
                    const type = op.type;
                    const notFound = (id, what) => 'Block tid not found: ' + id + '. Pass the tid from the project context or the blockId returned by get_sprite_scripts.';
                    if (type === 'add_script') {
                        const target = getTarget(op.sprite);
                        if (!target) return { error: 'Sprite not found: ' + op.sprite };
                        const text = opDslText(op.script, target);
                        if (text === null) return { error: 'The "script" field MUST be a DSL text string like "event_whenflagclicked\\n  motion_movesteps 10", NOT a JSON object.' };
                        const checked = parseAndValidateDslScripts(text, target);
                        if (!checked.success) return { error: checked.error };
                        return { preview: { script: checked.chunks.join('\n\n'), warnings: checked.warnings.length ? checked.warnings : undefined } };
                    }
                    if (type === 'replace_script') {
                        const resolved = resolveBlockId(op.targetId, op.sprite);
                        if (!resolved) return { error: notFound(op.targetId, 'script') };
                        const text = opDslText(op.script, resolved.target);
                        if (text === null) return { error: 'The "script" field MUST be a DSL text string.' };
                        const checked = parseAndValidateDslScripts(text, resolved.target);
                        if (!checked.success) return { error: checked.error };
                        return { preview: { script: checked.chunks.join('\n\n'), warnings: checked.warnings.length ? checked.warnings : undefined } };
                    }
                    if (type === 'duplicate_script') {
                        const source = resolveBlockId(op.targetId, op.sprite);
                        if (!source) return { error: notFound(op.targetId, 'script') };
                        const destination = getTarget(op.to_sprite || op.target_sprite);
                        if (!destination) return { error: 'Sprite not found: ' + (op.to_sprite || op.target_sprite) + '. Pass "to_sprite" with the name of the sprite that should receive the copy.' };
                        return null;
                    }
                    if (type === 'wrap_blocks') {
                        const problem = checkWrapBlocks(op);
                        return problem ? { error: problem } : null;
                    }
                    if (type === 'insert_blocks') {
                        const resolved = resolveBlockId(op.targetId, op.sprite);
                        if (!resolved) return { error: notFound(op.targetId, 'block') };
                        const text = opDslText(op.blocks !== undefined ? op.blocks : op.script, resolved.target);
                        if (text === null || text === '') return { error: 'No blocks provided. Pass "blocks" as DSL text, e.g. "looks_say \\"hi\\"\ncontrol_wait 1".' };
                        let parsed;
                        try {
                            parsed = parseScratchDSL(text, resolved.target);
                        } catch (parseErr) {
                            return { error: 'DSL parse error: ' + (parseErr.message || String(parseErr)) + '\nBlocks text:\n' + text.substring(0, 400) };
                        }
                        if (parsed.hatExplicit) return { error: 'insert_blocks takes body blocks only; "' + parsed.hat.opcode + '" is a hat block. Use add_script to create a new script.' };
                        const validation = validateParsedScript({ hat: null, blocks: parsed.blocks }, resolved.target);
                        if (validation.errors.length > 0) return { error: formatValidationError(validation.errors, text) };
                        return { preview: { blocks: text, warnings: validation.warnings.length ? validation.warnings : undefined } };
                    }
                    if (type === 'modify_input') {
                        return checkModifyInput(op);
                    }
                    if (type === 'delete_block' || type === 'delete_script') {
                        const resolved = resolveBlockId(op.targetId, op.sprite);
                        if (!resolved) return { error: notFound(op.targetId, 'block') };
                        return null;
                    }
                    if (type === 'add_comment' || type === 'delete_comment' || type === 'explain') {
                        if (op.targetId && !resolveBlockId(op.targetId, op.sprite)) return { error: notFound(op.targetId, 'block') };
                        return null;
                    }
                    return { error: 'Unknown operation type: ' + type + '. Valid types: add_script, insert_blocks, replace_script, wrap_blocks, delete_block, delete_script, duplicate_script, modify_input, add_comment, delete_comment, explain.' };
                }

                /** wrap_blocks 的检查（预检和真正执行共用）。返回错误文字或 null。 */
                function checkWrapBlocks (op) {
                    const first = resolveBlockId(op.firstId || op.targetId, op.sprite);
                    if (!first) return 'Block tid not found: ' + (op.firstId || op.targetId) + '. Pass the tid of the first block to wrap.';
                    const target = first.target;
                    const firstBlock = target.blocks.getBlock(first.blockId);
                    if (!firstBlock) return 'Block not found';
                    if (isHatOpcode(firstBlock.opcode, target.runtime)) {
                        return 'The first block to wrap cannot be a hat block. Leave the hat in place and wrap the blocks below it.';
                    }
                    const lastId = op.lastId ? (resolveBlockId(op.lastId, op.sprite) || {}).blockId : null;
                    if (op.lastId && !lastId) return 'Block tid not found: ' + op.lastId + ' (lastId).';
                    // lastId 必须在 firstId 下方的同一条链上
                    let cursor = first.blockId;
                    let reached = false;
                    let guard = 0;
                    while (cursor && guard++ < 10000) {
                        if (cursor === lastId) { reached = true; break; }
                        const block = target.blocks.getBlock(cursor);
                        cursor = block ? block.next : null;
                    }
                    // 没写 lastId 时包到这条链的末尾，一定成立
                    if (op.lastId && !reached) {
                        return 'lastId is not in the same stack below firstId. Both must be in the same list of blocks.';
                    }
                    const wrapperText = String(op.wrapper || '').trim();
                    let parsed;
                    try {
                        parsed = parseScratchDSL(wrapperText, target);
                    } catch (parseErr) {
                        return 'wrapper DSL parse error: ' + (parseErr.message || String(parseErr));
                    }
                    const schema = parsed.blocks.length === 1 ? resolveBlockSchema(parsed.blocks[0].opcode, target.runtime) : null;
                    if (parsed.hatExplicit || parsed.blocks.length !== 1 || !schema || !schema.substack) {
                        return 'wrapper must be a single C-block line such as "control_forever", "control_repeat 10" or "control_if (…)", with an empty body.';
                    }
                    return null;
                }

                /** modify_input 的检查（预检）。返回 {error}、{preview} 或 null。 */
                function checkModifyInput (op) {
                    const resolved = resolveBlockId(op.targetId, op.sprite);
                    if (!resolved) return { error: 'Block tid not found: ' + op.targetId + '. Pass the tid from the project context or the blockId returned by get_sprite_scripts.' };
                    const inputName = op.inputName || op.fieldName || op.field_name;
                    const block = resolved.target.blocks.getBlock(resolved.blockId);
                    if (!block) return { error: 'Block not found' };
                    const blockSchema = resolveBlockSchema(block.opcode, resolved.target.runtime);
                    const isSubstack = inputName === 'SUBSTACK' || inputName === 'SUBSTACK2';
                    if (typeof inputName !== 'string' || inputName === '') return { error: 'inputName is required. ' + block.opcode + ' takes: ' + describeBlockArgs(block.opcode, resolved.target.runtime) + '.' };
                    const argDef = isSubstack ? null : schemaArgFor(block.opcode, inputName, resolved.target.runtime);
                    if (blockSchema && !isSubstack && !argDef) return { error: block.opcode + ' has no input named "' + inputName + '". Valid: ' + describeBlockArgs(block.opcode, resolved.target.runtime) };
                    if (isSubstack && typeof op.value === 'string') {
                        let parsedSub;
                        try {
                            parsedSub = parseScratchDSL(op.value, resolved.target);
                        } catch (parseErr) {
                            return { error: 'SUBSTACK DSL parse error: ' + (parseErr.message || String(parseErr)) + '\nText (first 300 chars): ' + op.value.substring(0, 300) };
                        }
                        if (parsedSub.hatExplicit) return { error: 'The body of ' + block.opcode + ' cannot start with a hat block ("' + parsedSub.hat.opcode + '").' };
                        const validation = validateParsedScript({ hat: null, blocks: parsedSub.blocks }, resolved.target);
                        if (validation.errors.length > 0) return { error: formatValidationError(validation.errors, op.value) };
                        return { preview: { inputName: inputName, blocks: op.value } };
                    }
                    const valueDsl = op.valueDsl !== undefined ? op.valueDsl : op.value_dsl;
                    if (valueDsl !== undefined && valueDsl !== null) {
                        let tokens;
                        try {
                            tokens = tokenizeArgs(String(valueDsl));
                        } catch (parseErr) {
                            return { error: 'valueDsl could not be parsed: ' + (parseErr.message || String(parseErr)) };
                        }
                        if (tokens.length !== 1) return { error: 'valueDsl must be exactly one expression, for example "(operator_add $score 1)", "$score" or "5"; got ' + tokens.length + ' tokens.' };
                        return { preview: { inputName: inputName, valueDsl: String(valueDsl) } };
                    }
                    return null;
                }

                const dryRun = params.dryRun === true || params.dry_run === true;

                // ── 第一步：整批预检 ──
                // 任何一项的 DSL 不合法、或它指向的积木不存在，整批都不执行。
                // 以前是逐项执行：前一项被校验拒绝、后面的照常应用，一次请求只改了一半。
                const precheckFailures = [];
                const previews = [];
                for (let i = 0; i < operations.length; i++) {
                    const operation = operations[i];
                    if (!operation || typeof operation !== 'object') {
                        precheckFailures.push({ index: i, type: null, error: 'Each operation must be an object with a "type".' });
                        continue;
                    }
                    const outcome = precheckOperation(operation);
                    if (outcome && outcome.error) precheckFailures.push({ index: i, type: operation.type, error: outcome.error });
                    else if (outcome) previews.push({ index: i, preview: outcome.preview });
                }
                if (precheckFailures.length) {
                    operations.forEach((operation, i) => {
                        const failure = precheckFailures.find(item => item.index === i);
                        if (failure) {
                            opResults.push({ index: i, type: failure.type, success: false, error: failure.error });
                        } else {
                            opResults.push({
                                index: i, type: operation && operation.type, success: false, skipped: true,
                                error: 'Not executed: another operation in this batch failed validation, so nothing in this batch was applied.'
                            });
                        }
                    });
                    result = {
                        success: false,
                        data: { results: opResults, applied: 0, failed: precheckFailures.length, skipped: operations.length - precheckFailures.length }
                    };
                    if (parseWarnings.length) result.data.warnings = parseWarnings.slice();
                    break;
                }
                // dryRun：只返回将要写入的内容，不改动工程
                if (dryRun) {
                    operations.forEach((operation, i) => {
                        const preview = previews.find(item => item.index === i);
                        opResults.push(Object.assign({ index: i, type: operation.type, success: true, dryRun: true }, preview ? preview.preview : {}));
                    });
                    result = { success: true, data: { results: opResults, applied: 0, failed: 0, skipped: 0, dryRun: true } };
                    break;
                }

                // ── 第二步：按顺序执行 ──
                // 某一项执行失败时，后面的操作不再执行：它们可能依赖这一项的结果。
                let appliedCount = 0;
                let failedCount = 0;
                let skippedCount = 0;
                let batchStopped = false;
                for (let opIdx = 0; opIdx < operations.length; opIdx++) {
                  const op = operations[opIdx];
                  if (batchStopped) {
                      opResults.push({
                          index: opIdx, type: op && op.type, success: false, skipped: true,
                          error: 'Not executed: an earlier operation in this batch failed, so the rest of the batch was stopped.'
                      });
                      skippedCount++;
                      continue;
                  }
                  const anchor = SCRIPT_MUTATING_OPS.indexOf(op.type) >= 0 ? opAnchor(op) : null;
                  const scriptsBefore = anchor ? snapshotScripts(anchor.target) : null;
                  try {
                    switch (op.type) {
                      case 'add_script': {
                        const target = getTarget(op.sprite);
                        if (!target) { opResults.push({ index: opIdx, type: 'add_script', success: false, error: 'Sprite not found: ' + op.sprite }); break; }
                        let scriptText = op.script;
                        if (!scriptText) { opResults.push({ index: opIdx, type: 'add_script', success: false, error: 'No script provided. You passed: ' + JSON.stringify(op).substring(0, 200) + '. The "script" field MUST be a DSL text string like "event_whenflagclicked\\n  motion_movesteps 10", NOT a JSON object.' }); break; }
                        if (typeof scriptText === 'object') {
                          try {
                            var eoConverted = convertBlockObjToDsl(scriptText, 0, target && target.runtime);
                            scriptText = eoConverted.join('\n');
                          } catch (eoConvErr) {
                            opResults.push({ index: opIdx, type: 'add_script', success: false, error: 'Failed to convert script object to DSL: ' + (eoConvErr.message || String(eoConvErr)) });
                            break;
                          }
                        }
                        if (typeof scriptText !== 'string') { opResults.push({ index: opIdx, type: 'add_script', success: false, error: 'Script must be a DSL text string (not ' + typeof scriptText + '). Example: "event_whenflagclicked\\n  motion_movesteps 10"' }); break; }
                        // 空行分隔的多个脚本各自成为一个独立的积木堆。以前整段文本按一个脚本解析，
                        // 第二个 hat 会被串进第一个脚本的积木链，它的积木改由第一个 hat 触发。
                        // 任何一段校验不通过，整段文本都不应用。
                        const checkedAdd = parseAndValidateDslScripts(scriptText, target);
                        if (!checkedAdd.success) {
                          opResults.push({ index: opIdx, type: 'add_script', success: false, error: checkedAdd.error });
                          break;
                        }
                        const eoWarnings = checkedAdd.warnings;
                        const allBlocks = [];
                        // 同一次提交的多个脚本互相避开；已有的脚本由 findFreeScriptPosition 负责避开
                        const reserved = [];
                        checkedAdd.parsedScripts.forEach(function(parsed) {
                          buildScriptBlocks(parsed, target, { reserved: reserved }).blocks.forEach(function(b) { allBlocks.push(b); });
                        });
                        if (allBlocks.length > 0) {
                          try {
                            allBlocks.forEach(function(b) { target.blocks.createBlock(b); });
                            vm.runtime.emitProjectChanged();
                            vm.emitWorkspaceUpdate();
                            vm.emitTargetsUpdate();
                          } catch (createErr) {
                            opResults.push({
                              index: opIdx,
                              type: 'add_script',
                              success: false,
                              error: 'createBlock failed: ' + (createErr.message || String(createErr)) +
                                '\nBlocks attempted: ' + allBlocks.length +
                                '\nLast opcode: ' + (allBlocks.length > 0 ? allBlocks[allBlocks.length - 1].opcode : 'unknown')
                            });
                            break;
                          }
                        }
                        opResults.push({
                          index: opIdx, type: 'add_script', success: true,
                          scriptsCreated: checkedAdd.parsedScripts.length,
                          blocksCreated: allBlocks.length,
                          warnings: eoWarnings.length ? eoWarnings : undefined
                        });
                        break;
                      }
                      case 'insert_blocks': {
                        // Splice blocks into an existing script instead of creating a new stack.
                        const resolved = resolveBlockId(op.targetId);
                        if (!resolved) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'Block tid not found: ' + op.targetId + '. Pass the tid from the project context or the blockId returned by get_sprite_scripts.' });
                          break;
                        }
                        const target = resolved.target;
                        const anchorId = resolved.blockId;
                        const position = op.position || 'after';
                        const VALID_POSITIONS = ['after', 'before', 'body_start', 'body_end'];
                        if (VALID_POSITIONS.indexOf(position) < 0) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'Invalid position "' + position + '". Use one of: ' + VALID_POSITIONS.join(', ') });
                          break;
                        }
                        let insertText = op.blocks !== undefined ? op.blocks : op.script;
                        if (insertText === undefined || insertText === null || insertText === '') {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'No blocks provided. Pass "blocks" as DSL text, e.g. "looks_say \\"hi\\"\ncontrol_wait 1".' });
                          break;
                        }
                        if (typeof insertText === 'object') {
                          try {
                            insertText = convertBlockObjToDsl(insertText, 0, target && target.runtime).join('\n');
                          } catch (convErr) {
                            opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'Failed to convert blocks object to DSL: ' + (convErr.message || String(convErr)) });
                            break;
                          }
                        }
                        let parsedIns;
                        try {
                          parsedIns = parseScratchDSL(String(insertText), target);
                        } catch (parseErr) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'DSL parse error: ' + (parseErr.message || String(parseErr)) + '\nBlocks text:\n' + String(insertText).substring(0, 400) });
                          break;
                        }
                        // Inserted fragments are bodies, not scripts. 文本第一行就是 hat 的明确拒绝。
                        // 以前靠"文本是否以 event_ 开头"来判断，把 event_broadcast 这样的普通
                        // 堆叠积木也当成 hat 拒绝了，而广播恰好经常是插入内容的第一块积木。
                        const insBody = { hat: null, blocks: parsedIns.blocks, warnings: parsedIns.warnings };
                        if (parsedIns.hatExplicit) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'insert_blocks takes body blocks only; "' + parsedIns.hat.opcode + '" is a hat block. Use add_script to create a new script.' });
                          break;
                        }
                        if (!insBody.blocks || insBody.blocks.length === 0) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'The DSL produced no blocks. Text was: ' + String(insertText).substring(0, 200) });
                          break;
                        }
                        const insValidation = validateParsedScript(insBody, target);
                        if (insValidation.errors.length > 0) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: formatValidationError(insValidation.errors, insertText) });
                          break;
                        }
                        const insWarnings = (parsedIns.warnings || []).concat(insValidation.warnings);
                        const insBuilt = buildScriptBlocks(insBody, target, { topLevel: false });
                        const firstBlock = insBuilt.blocks.filter(function(b) { return !b.shadow; })[0];
                        if (!firstBlock || !insBuilt.lastId) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: 'Could not build the blocks to insert' });
                          break;
                        }
                        const spliced = spliceBlocksIntoScript(target, insBuilt.blocks, firstBlock.id, insBuilt.lastId, {
                          position: position,
                          blockId: anchorId,
                          branch: op.branch
                        });
                        if (!spliced.ok) {
                          opResults.push({ index: opIdx, type: 'insert_blocks', success: false, error: spliced.error });
                          break;
                        }
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({
                          index: opIdx, type: 'insert_blocks', success: true,
                          blocksInserted: insBuilt.blocks.filter(function(b) { return !b.shadow; }).length,
                          position: position,
                          warnings: insWarnings.length ? insWarnings : undefined
                        });
                        break;
                      }
                      case 'delete_block': {
                        const resolved = resolveBlockId(op.targetId, op.sprite);
                        if (!resolved) { opResults.push({ index: opIdx, type: 'delete_block', success: false, error: 'Block tid not found: ' + op.targetId + '. Pass the tid from the project context or the blockId returned by get_sprite_scripts.' }); break; }
                        const target = resolved.target;
                        const blockId = resolved.blockId;
                        const blocks = target.blocks;
                        const block = blocks.getBlock(blockId);
                        if (!block) { opResults.push({ index: opIdx, type: 'delete_block', success: false, error: 'Block not found' }); break; }
                        // 删除模式：
                        //   with_body（默认）删除本块和它内部的积木，下方的积木保留并接回原来的位置
                        //   only         只删除本块，内部的积木留在原处顶替它；if-else 必须用 keepBranch 指定保留哪个分支
                        //   rest         连同下方的全部积木一起删除（删除整个脚本时使用）
                        // 旧名称继续可用：with_children 等同 rest，block_only 等同 only。
                        // 以前的默认值是 with_children：模型想删除单独一块积木时，它下面的整段脚本
                        // 会一起消失；对 if-else 使用 block_only 时，两个分支还会被依次接在一起、
                        // 无条件执行。
                        const rawMode = op.mode || 'with_body';
                        const mode = rawMode === 'with_children' ? 'rest' : (rawMode === 'block_only' ? 'only' : rawMode);
                        if (['with_body', 'only', 'rest'].indexOf(mode) < 0) {
                          opResults.push({ index: opIdx, type: 'delete_block', success: false, error: 'Invalid mode "' + rawMode + '". Use one of: with_body, only, rest.' });
                          break;
                        }
                        const hasIfBranch = !!(block.inputs && block.inputs.SUBSTACK && block.inputs.SUBSTACK.block &&
                          blocks.getBlock(block.inputs.SUBSTACK.block));
                        const hasElseBranch = !!(block.inputs && block.inputs.SUBSTACK2 && block.inputs.SUBSTACK2.block &&
                          blocks.getBlock(block.inputs.SUBSTACK2.block));
                        const keepBranch = op.keepBranch !== undefined ? op.keepBranch : op.keep_branch;
                        if (mode === 'only' && hasIfBranch && hasElseBranch && keepBranch !== 'if' && keepBranch !== 'else') {
                          opResults.push({
                            index: opIdx, type: 'delete_block', success: false,
                            error: block.opcode + ' has two branches. With mode "only", pass keepBranch "if" or "else" to ' +
                              'choose the branch that stays in the script; the other branch is deleted together with the block.'
                          });
                          break;
                        }

                        // 找到「谁引用了这块」：父块的 next、C 块的 SUBSTACK/SUBSTACK2、
                        // 或普通输入槽。删掉之后必须更新这些引用，否则 VM 里留下悬空
                        // 指针，工作区重新序列化和工程保存都会断链。
                        let parentLink = null;
                        if (block.parent) {
                          const parentBlock = blocks.getBlock(block.parent);
                          if (parentBlock) {
                            if (parentBlock.next === blockId) {
                              parentLink = { block: parentBlock, via: 'next' };
                            } else if (parentBlock.inputs) {
                              for (const inputName of Object.keys(parentBlock.inputs)) {
                                const inp = parentBlock.inputs[inputName];
                                if (!inp || typeof inp !== 'object') continue;
                                if (inp.block === blockId) { parentLink = { block: parentBlock, via: 'input', inputName: inputName }; break; }
                                if (inp.shadow === blockId) { parentLink = { block: parentBlock, via: 'input', inputName: inputName, isShadow: true }; break; }
                              }
                            }
                          }
                        }
                        function detachFromParent(replacementId) {
                          if (!parentLink) return;
                          if (parentLink.via === 'next') {
                            parentLink.block.next = replacementId || null;
                            return;
                          }
                          const inp = parentLink.block.inputs[parentLink.inputName];
                          if (!inp) return;
                          if (parentLink.isShadow) {
                            inp.shadow = replacementId || null;
                            return;
                          }
                          inp.block = replacementId || null;
                          // 纯值槽里 block 与 shadow 是同一块（如数字槽的 "10"），
                          // shadow 引用也要一起清，否则留下悬空指针
                          if (inp.shadow === blockId) inp.shadow = replacementId || null;
                        }

                        // 输入槽里的值块（reporter/shadow）：只删值块本身，槽恢复成
                        // 默认 shadow 或空。值块没有 next，vm 的递归删除只会清掉它
                        // 自己的子输入，不会波及父块的语句链。
                        const isValueBlock = parentLink && parentLink.via === 'input' &&
                          parentLink.inputName !== 'SUBSTACK' && parentLink.inputName !== 'SUBSTACK2';

                        if (mode === 'rest') {
                          // vm 的 deleteBlock 会递归删除 next 链和所有输入子块
                          //（包括 body 与 shadow），一步到位。
                          detachFromParent(null);
                          blocks.deleteBlock(blockId);
                        } else if (isValueBlock) {
                          detachFromParent(null);
                          blocks.deleteBlock(blockId);
                        } else if (mode === 'with_body') {
                          // 删除本块及其内部，下方的积木接回原来的位置。直接调用 deleteBlock 会把
                          // 下方的整条链一起删掉，所以先让下方的积木顶替本块，再摘掉本块的 next。
                          const successorId = block.next && blocks.getBlock(block.next) ? block.next : null;
                          detachFromParent(successorId);
                          if (successorId) {
                            const successor = blocks.getBlock(successorId);
                            successor.parent = block.parent || null;
                            if (!block.parent && block.topLevel) {
                              // 被删的是顶层的 hat：下方的积木成为一段没有 hat 的独立积木堆，继承画布位置
                              successor.topLevel = true;
                              successor.x = block.x;
                              successor.y = block.y;
                              if (blocks._scripts.indexOf(successorId) < 0) blocks._scripts.push(successorId);
                            }
                          }
                          block.next = null;
                          blocks.deleteBlock(blockId);
                        } else {
                          // mode "only"：只删这一块，重连邻居。
                          // vm 的 deleteBlock 是递归删除，直接调会把后面的整条链
                          // 误删掉 —— 必须先把块从链上摘干净再删。
                          const parentId = block.parent;
                          // 占位块：C 块由（保留下来的那个分支的）body 顶替，
                          // 普通块由 next 顶替。另一个分支随本块一起删除——以前会把 else
                          // 分支接在 if 分支后面，两个分支于是都会无条件执行。
                          const keptInput = hasIfBranch && hasElseBranch
                            ? (keepBranch === 'else' ? 'SUBSTACK2' : 'SUBSTACK')
                            : (hasIfBranch ? 'SUBSTACK' : 'SUBSTACK2');
                          let firstId = null;
                          let lastId = null;
                          let fromBody = false;
                          if (hasIfBranch || hasElseBranch) {
                            firstId = block.inputs[keptInput].block;
                            fromBody = true;
                          } else if (block.next && blocks.getBlock(block.next)) {
                            firstId = block.next;
                          }
                          if (firstId) {
                            lastId = firstId;
                            let guard = 0;
                            while (guard++ < 10000) {
                              const last = blocks.getBlock(lastId);
                              if (!last || !last.next || !blocks.getBlock(last.next)) break;
                              lastId = last.next;
                            }
                          }
                          detachFromParent(firstId);
                          if (firstId) {
                            const first = blocks.getBlock(firstId);
                            const last = blocks.getBlock(lastId);
                            first.parent = parentId || null;
                            // 占位链来自 body 时才需要接原 next；占位块本身就是
                            // 原 next 时它已带着自己的链，不能自连成环
                            if (fromBody && block.next && last) {
                              last.next = block.next;
                              const successor = blocks.getBlock(block.next);
                              if (successor) successor.parent = lastId;
                            }
                            if (!parentId && block.topLevel) {
                              // 被删的是 hat/顶层块：下一块提升为新的顶层块，继承画布位置
                              first.topLevel = true;
                              first.x = block.x;
                              first.y = block.y;
                              if (blocks._scripts.indexOf(firstId) < 0) blocks._scripts.push(firstId);
                            }
                          }
                          // 摘除链引用后再删：此时 deleteBlock 只会清掉自身与
                          // 没有被接管的输入子块（另一个分支、未接管的 shadow 等）
                          block.next = null;
                          if (block.inputs && fromBody) {
                            delete block.inputs[keptInput];
                          }
                          blocks.deleteBlock(blockId);
                        }
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({ index: opIdx, type: 'delete_block', success: true, mode: mode });
                        break;
                      }
                      case 'modify_input': {
                        const resolved = resolveBlockId(op.targetId);
                        if (!resolved) { opResults.push({ index: opIdx, type: 'modify_input', success: false, error: 'Block tid not found: ' + op.targetId + '. Pass the tid from the project context or the blockId returned by get_sprite_scripts.' }); break; }
                        const target = resolved.target;
                        const blockId = resolved.blockId;
                        const block = target.blocks.getBlock(blockId);
                        if (!block) { opResults.push({ index: opIdx, type: 'modify_input', success: false, error: 'Block not found' }); break; }
                        const inputName = op.inputName || op.fieldName || op.field_name;
                        const value = op.value;
                        // valueDsl：按 DSL 写法给出的新值，例如 "(operator_add $score 1)"、"$score"、"5"。
                        // 以前的 value 只能是字面量，写成 DSL 时会被原样当成一段文字放进槽里。
                        const valueDsl = op.valueDsl !== undefined ? op.valueDsl : op.value_dsl;
                        const oldInput = block.inputs[inputName];
                        const blockSchema = resolveBlockSchema(block.opcode, target && target.runtime);
                        const isSubstack = inputName === 'SUBSTACK' || inputName === 'SUBSTACK2';
                        const modWarnings = [];
                        // 整个过程分两步：先确定新值并检查它是否合法，全部通过后才改动工程。
                        // 以前是先删掉槽里原有的积木再处理新值，新值有问题（语法错误、是 hat、
                        // 被放进了布尔槽）时原有的内容已经丢了，操作却可能还返回成功。
                        const fail = message => {
                          opResults.push({ index: opIdx, type: 'modify_input', success: false, error: message });
                        };
                        if (typeof inputName !== 'string' || inputName === '') {
                          fail('inputName is required. ' + block.opcode + ' takes: ' + describeBlockArgs(block.opcode, target && target.runtime) + '.');
                          break;
                        }
                        // Reject an input name the block doesn't have; otherwise the value goes
                        // into a slot Scratch never renders and the model thinks it succeeded.
                        // 扩展积木也要检查：以前只查 OPCODE_SCHEMA，扩展积木上写任何名字都被放行，
                        // 结果积木上多出一个它没有的输入。
                        const argDef = isSubstack ? null : schemaArgFor(block.opcode, inputName, target && target.runtime);
                        if (blockSchema && !isSubstack && !argDef) {
                          fail(block.opcode + ' has no input named "' + inputName + '". Valid: ' +
                            describeBlockArgs(block.opcode, target && target.runtime));
                          break;
                        }
                        const deleteOldInput = () => {
                          if (!oldInput) return;
                          // 纯值槽里 block 与 shadow 是同一块，只删一次
                          if (oldInput.shadow) target.blocks.deleteBlock(oldInput.shadow);
                          if (oldInput.block && oldInput.block !== oldInput.shadow) {
                            target.blocks.deleteBlock(oldInput.block);
                          }
                        };
                        // 把新值放进槽位。返回 true 表示已应用；false 表示已经记录了失败原因，工程没有变化。
                        const applyNewValue = newValue => {
                          const isReporter = !!(newValue && typeof newValue === 'object' && newValue.opcode);
                          const isClear = newValue === null || newValue === undefined ||
                            (newValue && typeof newValue === 'object' && newValue.empty === true);
                          // 布尔槽只接受 reporter。字面量放进去既不符合积木的形状，Scratch 也不会读取它；
                          // 以前这条路径会先删掉原有的条件，再把槽留空，仍然返回成功。
                          if (argDef && argDef.bool && !isReporter && !isClear) {
                            fail(inputName + ' is a boolean slot, so a literal cannot be placed there. Pass a boolean ' +
                              'reporter with valueDsl, for example {"inputName":"' + inputName +
                              '","valueDsl":"(operator_lt $score 5)"}, or null to clear it. The existing condition was kept.');
                            return false;
                          }
                          // 字段（下拉框、变量、列表、广播）：直接修改字段。以前这里只会创建一个影子输入，
                          // 字段原样不变，操作却返回成功。
                          if (argDef && argDef.kind === 'field') {
                            if (isClear || String(newValue).trim() === '') {
                              fail(inputName + ' cannot be cleared: it is a required field of ' + block.opcode + '.');
                              return false;
                            }
                            const resolved = resolveFieldValue(vm, target, argDef, String(newValue));
                            if (resolved.error) {
                              fail(resolved.error);
                              return false;
                            }
                            modWarnings.push(...(resolved.warnings || []));
                            block.fields[inputName] = resolved.field;
                            return true;
                          }
                          if (isReporter) {
                            // 与 add_script 相同的校验：拼错的 opcode、放错位置的参数都在这里拦下
                            if (!VALUE_PRIMITIVE_OPCODES[newValue.opcode]) {
                              const check = validateParsedScript({ hat: null, blocks: [newValue] }, target);
                              if (check.errors.length > 0) {
                                fail('The reporter for ' + inputName + ' was rejected: ' + check.errors.join(' ; '));
                                return false;
                              }
                              modWarnings.push(...check.warnings);
                            }
                            const reporterBlocks = [];
                            const reporterId = buildBlockStructure(newValue, target, reporterBlocks,
                              collectProcRegistry(target));
                            if (!reporterId) {
                              fail('Could not build the reporter for ' + inputName + '.');
                              return false;
                            }
                            deleteOldInput();
                            reporterBlocks.forEach(function(b) { target.blocks.createBlock(b); });
                            block.inputs[inputName] = { name: inputName, block: reporterId, shadow: null };
                            return true;
                          }
                          // 字面量：由 schema 决定影子积木的类型——颜色是取色器、角度是转盘、菜单是下拉框
                          let literal = newValue;
                          if (!isClear && argDef && argDef.kind === 'menu' && argDef.options) {
                            const resolved = resolveFieldValue(vm, target, argDef, String(newValue));
                            if (resolved.error) {
                              fail(resolved.error);
                              return false;
                            }
                            modWarnings.push(...(resolved.warnings || []));
                            literal = resolved.value;
                          }
                          if (!isClear && argDef && argDef.shadow === 'colour_picker' && typeof newValue === 'string' &&
                              !/^#?[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(newValue.trim())) {
                            modWarnings.push(inputName + ' "' + newValue + '" is not a colour; it was changed to "#0000ff". ' +
                              'Write colours as "#rrggbb".');
                          }
                          const shadowPair = createInputShadow(target, blockId, block.opcode, inputName, literal);
                          deleteOldInput();
                          if (shadowPair[0]) {
                            target.blocks.createBlock(shadowPair[0]);
                            block.inputs[inputName] = shadowPair[1];
                          } else {
                            delete block.inputs[inputName];
                          }
                          return true;
                        };

                        if (isSubstack) {
                          // ① 替换 C 形积木的内部。先解析、校验并在数组里构建出新积木，全部成功后才替换旧内容。
                          let bodyText = valueDsl !== undefined ? valueDsl : value;
                          if (bodyText && typeof bodyText === 'object' && bodyText.opcode) {
                            bodyText = convertBlockObjToDsl(bodyText, 0, target && target.runtime).join('\n');
                          }
                          const clearing = bodyText === undefined || bodyText === null || String(bodyText).trim() === '';
                          const clearBody = () => {
                            deleteOldInput();
                            delete block.inputs[inputName];
                          };
                          if (!clearing) {
                            bodyText = String(bodyText);
                            let parsedSub;
                            try {
                              parsedSub = parseScratchDSL(bodyText, target);
                            } catch (parseErr) {
                              fail('SUBSTACK DSL parse error: ' + (parseErr.message || String(parseErr)) +
                                '\nText (first 300 chars): ' + bodyText.substring(0, 300));
                              break;
                            }
                            // 以前首行是 hat 时会被悄悄丢掉，其余部分照常放进去
                            if (parsedSub.hatExplicit) {
                              fail('The body of ' + block.opcode + ' cannot start with a hat block ("' +
                                parsedSub.hat.opcode + '"). Pass only the blocks that go inside it; use add_script to ' +
                                'create a new script.');
                              break;
                            }
                            // 与 add_script 相同的校验。以前这条路径不做任何校验，拼错的 opcode 会直接进入工程。
                            const subBody = { hat: null, blocks: parsedSub.blocks, warnings: parsedSub.warnings };
                            const subValidation = validateParsedScript(subBody, target);
                            if (subValidation.errors.length > 0) {
                              fail(formatValidationError(subValidation.errors, bodyText));
                              break;
                            }
                            modWarnings.push(...(parsedSub.warnings || []), ...subValidation.warnings);
                            if (subBody.blocks.length === 0) {
                              clearBody(); // 文本里只有注释：等同于清空
                            } else {
                              const subAllBlocks = [];
                              const subRegistry = procRegistryForParsed(subBody, target);
                              let subFirstId = null;
                              let subPrevId = null;
                              subBody.blocks.forEach(function(blk) {
                                const subId = buildBlockStructure(blk, target, subAllBlocks, subRegistry);
                                if (subId) {
                                  const subDef = subAllBlocks.find(function(ab) { return ab.id === subId; });
                                  if (subDef) subDef.parent = subPrevId || blockId;
                                  if (!subFirstId) subFirstId = subId;
                                  if (subPrevId) {
                                    const prevDef = subAllBlocks.find(function(ab) { return ab.id === subPrevId; });
                                    if (prevDef) prevDef.next = subId;
                                  }
                                  subPrevId = subId;
                                }
                              });
                              if (!subFirstId) {
                                fail('The new body could not be built. Text was: ' + bodyText.substring(0, 200));
                                break;
                              }
                              // 到这里新内容已经完整构建，才替换旧的内部
                              deleteOldInput();
                              subAllBlocks.forEach(function(b) { target.blocks.createBlock(b); });
                              block.inputs[inputName] = { name: inputName, block: subFirstId, shadow: null };
                            }
                          } else {
                            clearBody();
                          }
                        } else if (valueDsl !== undefined && valueDsl !== null) {
                          // ② 用 DSL 写法给出新值："(operator_add $score 1)"、"$score"、"5" 都可以
                          let exprTokens;
                          try {
                            exprTokens = tokenizeArgs(String(valueDsl));
                          } catch (e) {
                            fail('valueDsl could not be parsed: ' + (e.message || String(e)) +
                              ' Text: ' + String(valueDsl).substring(0, 200));
                            break;
                          }
                          if (exprTokens.length !== 1) {
                            fail('valueDsl must be exactly one expression, for example "(operator_add $score 1)", "$score" ' +
                              'or "5"; got ' + exprTokens.length + ' tokens. Text: ' + JSON.stringify(valueDsl).substring(0, 200));
                            break;
                          }
                          if (!applyNewValue(argToInputValue(exprTokens[0], target && target.runtime, modWarnings))) break;
                        } else if (!applyNewValue(value)) {
                          // ③ 字面量、null（清空）或旧式的 reporter 对象
                          break;
                        }
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({ index: opIdx, type: 'modify_input', success: true, warnings: modWarnings.length ? modWarnings : undefined });
                        break;
                      }
                      case 'replace_script': {
                        // 整体替换一个已有脚本：新脚本沿用旧脚本在积木区的位置。
                        const resolved = resolveBlockId(op.targetId, op.sprite);
                        if (!resolved) { opResults.push({ index: opIdx, type: 'replace_script', success: false, error: 'Script not found: ' + op.targetId + '. Pass the tid of the first block of the script, or of any block inside it.' }); break; }
                        const target = resolved.target;
                        const topId = scriptTopId(target, resolved.blockId);
                        if (!topId || !target.blocks.getBlock(topId)) { opResults.push({ index: opIdx, type: 'replace_script', success: false, error: 'The block is not part of a script, so there is nothing to replace.' }); break; }
                        const checked = parseAndValidateDslScripts(op.script, target);
                        if (!checked.success) { opResults.push({ index: opIdx, type: 'replace_script', success: false, error: checked.error }); break; }
                        const replacedBlocks = replaceScriptBlocks(target, topId, checked);
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({
                          index: opIdx, type: 'replace_script', success: true,
                          scripts: checked.parsedScripts.length, blocks: replacedBlocks,
                          warnings: checked.warnings.length ? checked.warnings : undefined
                        });
                        break;
                      }
                      case 'delete_script': {
                        // 删除整个脚本（从它的 hat 或第一块积木开始）
                        const resolved = resolveBlockId(op.targetId, op.sprite);
                        if (!resolved) { opResults.push({ index: opIdx, type: 'delete_script', success: false, error: 'Script not found: ' + op.targetId + '. Pass the tid of any block in the script.' }); break; }
                        const target = resolved.target;
                        const topId = scriptTopId(target, resolved.blockId);
                        const top = topId ? target.blocks.getBlock(topId) : null;
                        if (!top) { opResults.push({ index: opIdx, type: 'delete_script', success: false, error: 'The block is not part of a script.' }); break; }
                        const scriptWarnings = [];
                        if (top.opcode === 'procedures_definition') {
                          // 删掉的是自定义积木的定义：还在调用它的积木会失效
                          const proccode = top.inputs && top.inputs.custom_block && target.blocks.getBlock(top.inputs.custom_block.block);
                          const proccodeText = proccode && proccode.mutation ? proccode.mutation.proccode : null;
                          const callers = [];
                          if (proccodeText) {
                            Object.keys(target.blocks._blocks).forEach(id => {
                              const block = target.blocks._blocks[id];
                              if (block && block.opcode === 'procedures_call' && block.mutation && block.mutation.proccode === proccodeText) callers.push(id);
                            });
                          }
                          if (callers.length) scriptWarnings.push('This script defines the custom block "' + proccodeText + '", which is still called by ' + callers.length + ' block(s) in ' + target.getName() + '. Those calls will do nothing until the block is defined again.');
                        }
                        target.blocks.deleteBlock(topId);
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({ index: opIdx, type: 'delete_script', success: true, warnings: scriptWarnings.length ? scriptWarnings : undefined });
                        break;
                      }
                      case 'duplicate_script': {
                        // 把一个脚本复制到另一个角色（也可以复制到同一个角色）
                        const source = resolveBlockId(op.targetId, op.sprite);
                        if (!source) { opResults.push({ index: opIdx, type: 'duplicate_script', success: false, error: 'Script not found: ' + op.targetId + '. Pass the tid of any block in the script.' }); break; }
                        const destinationName = op.to_sprite || op.target_sprite;
                        const destination = getTarget(destinationName);
                        if (!destination) { opResults.push({ index: opIdx, type: 'duplicate_script', success: false, error: 'Sprite not found: ' + destinationName + '. Pass "to_sprite" with the name of the sprite that should receive the copy.' }); break; }
                        const sourceTop = scriptTopId(source.target, source.blockId);
                        if (!sourceTop) { opResults.push({ index: opIdx, type: 'duplicate_script', success: false, error: 'The block is not part of a script.' }); break; }
                        const scriptText = serializeScriptDsl(source.target, sourceTop);
                        const checked = parseAndValidateDslScripts(scriptText, destination);
                        if (!checked.success) {
                          opResults.push({
                            index: opIdx, type: 'duplicate_script', success: false,
                            error: 'The script was not copied to ' + destinationName + '. ' + checked.error +
                              (checked.error.indexOf('call 引用的自定义积木') >= 0
                                ? ' Custom blocks must be defined in the sprite that calls them: copy the "define" script as well, or use develop_extension.'
                                : '')
                          });
                          break;
                        }
                        const copiedBlocks = [];
                        const reservedCopies = [];
                        checked.parsedScripts.forEach(parsed => {
                          buildScriptBlocks(parsed, destination, { reserved: reservedCopies }).blocks.forEach(b => copiedBlocks.push(b));
                        });
                        copiedBlocks.forEach(b => destination.blocks.createBlock(b));
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({
                          index: opIdx, type: 'duplicate_script', success: true, sprite: destinationName,
                          blocks: copiedBlocks.length, warnings: checked.warnings.length ? checked.warnings : undefined
                        });
                        break;
                      }
                      case 'wrap_blocks': {
                        // 把已有的若干块积木包进一个 C 形积木（"把这几步放进 forever"）
                        const problem = checkWrapBlocks(op);
                        if (problem) { opResults.push({ index: opIdx, type: 'wrap_blocks', success: false, error: problem }); break; }
                        const first = resolveBlockId(op.firstId || op.targetId, op.sprite);
                        const target = first.target;
                        const blocks = target.blocks;
                        const firstId = first.blockId;
                        const lastId = op.lastId ? resolveBlockId(op.lastId, op.sprite).blockId : endOfStack(blocks, firstId);
                        const parsed = parseScratchDSL(String(op.wrapper).trim(), target);
                        // 构建出的只有 wrapper 这一块积木（以及它的影子积木）；它此刻没有内部
                        const built = buildScriptBlocks({ hat: null, blocks: parsed.blocks }, target, { topLevel: false });
                        const wrapperId = built.lastId;
                        if (!wrapperId || !built.blocks.some(b => b.id === wrapperId && !b.shadow)) {
                          opResults.push({ index: opIdx, type: 'wrap_blocks', success: false, error: 'The wrapper block could not be built.' });
                          break;
                        }
                        const firstBlock = blocks.getBlock(firstId);
                        const lastBlock = blocks.getBlock(lastId);
                        const successorId = lastBlock.next;
                        built.blocks.forEach(b => blocks.createBlock(b));
                        const wrapperBlock = blocks.getBlock(wrapperId);
                        // wrapper 顶替第一块积木原来的位置，被包住的积木成为它的内部
                        relinkParent(target, firstId, wrapperId);
                        wrapperBlock.parent = firstBlock.parent;
                        wrapperBlock.next = successorId;
                        wrapperBlock.inputs.SUBSTACK = { name: 'SUBSTACK', block: firstId, shadow: null };
                        firstBlock.parent = wrapperId;
                        firstBlock.topLevel = false;
                        // 被包住的最后一块积木从此是 wrapper 内部的最后一块：它的 next 必须断开，
                        // 否则内部会顺着 next 一直连到 wrapper 下面的积木
                        lastBlock.next = null;
                        if (successorId) {
                          const successor = blocks.getBlock(successorId);
                          if (successor) successor.parent = wrapperId;
                        }
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({
                          index: opIdx, type: 'wrap_blocks', success: true,
                          wrapper: parsed.blocks[0].opcode, blocksWrapped: countBlocksInSpan(blocks, firstId, lastId)
                        });
                        break;
                      }
                      case 'add_comment': {
                        const target = getTarget(op.sprite) || vm.runtime.getTargetForStage();
                        if (!target) { opResults.push({ index: opIdx, type: 'add_comment', success: false, error: 'Target not found: ' + op.sprite }); break; }
                        const commentId = '_ai_cmt_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
                        const commentText = op.text || '';
                        const minimized = op.minimized === true;
                        if (op.targetId) {
                          // Block-attached comment
                          const resolved = resolveBlockId(op.targetId);
                          if (!resolved) { opResults.push({ index: opIdx, type: 'add_comment', success: false, error: 'Block tid not found: ' + op.targetId }); break; }
                          const block = resolved.target.blocks.getBlock(resolved.blockId);
                          if (!block) { opResults.push({ index: opIdx, type: 'add_comment', success: false, error: 'Block not found' }); break; }
                          target.createComment(commentId, resolved.blockId, commentText, block.x + 240, block.y, 200, 200, minimized);
                        } else {
                          // Standalone workspace comment
                          const cx = typeof op.x === 'number' ? op.x : 100 + Math.random() * 200;
                          const cy = typeof op.y === 'number' ? op.y : 100 + Math.random() * 200;
                          target.createComment(commentId, null, commentText, cx, cy, 200, 200, minimized);
                        }
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({ index: opIdx, type: 'add_comment', success: true, data: { commentId: commentId } });
                        break;
                      }
                      case 'delete_comment': {
                        const target = getTarget(op.sprite) || vm.runtime.getTargetForStage();
                        if (!target) { opResults.push({ index: opIdx, type: 'delete_comment', success: false, error: 'Target not found: ' + op.sprite }); break; }
                        // targetId 可能是块 tid，也可能是 add_comment 返回的 commentId
                        // （独立工作区注释没有宿主块，只能按 commentId 删）。两种都接受，
                        // 并按 tid -> commentId -> 全 target 扫描的顺序回退。
                        const wanted = op.commentId || op.targetId;
                        let deleted = false;

                        const dropComment = (owner, cid) => {
                          if (!owner || !owner.comments || !owner.comments[cid]) return false;
                          const c = owner.comments[cid];
                          if (c && c.blockId) {
                            const b = owner.blocks.getBlock(c.blockId);
                            if (b) delete b.comment;
                          }
                          delete owner.comments[cid];
                          return true;
                        };

                        // 1) 当作块 tid：删掉该块挂着的注释
                        if (op.targetId) {
                          const resolved = resolveBlockId(op.targetId);
                          if (resolved) {
                            const block = resolved.target.blocks.getBlock(resolved.blockId);
                            if (block && block.comment) {
                              deleted = dropComment(resolved.target, block.comment);
                            }
                          }
                        }
                        // 2) 当作 commentId：先在指定 target 上找
                        if (!deleted && wanted) {
                          deleted = dropComment(target, wanted);
                        }
                        // 3) 仍未命中：跨所有 target 扫一遍（sprite 传错时的兜底）
                        if (!deleted && wanted) {
                          for (const t of vm.runtime.targets) {
                            if (dropComment(t, wanted)) { deleted = true; break; }
                          }
                        }

                        if (!deleted) {
                          opResults.push({
                            index: opIdx, type: 'delete_comment', success: false,
                            error: 'Comment not found: ' + String(wanted) +
                              '. Pass a block tid to remove that block\'s comment, or the commentId returned by add_comment for a standalone workspace comment.'
                          });
                          break;
                        }
                        vm.runtime.emitProjectChanged();
                        vm.emitWorkspaceUpdate();
                        vm.emitTargetsUpdate();
                        opResults.push({ index: opIdx, type: 'delete_comment', success: true });
                        break;
                      }
                      case 'explain': {
                        opResults.push({ index: opIdx, type: 'explain', success: true, text: op.text || '' });
                        break;
                      }
                      default: {
                        opResults.push({ index: opIdx, type: op.type, success: false, error: 'Unknown operation type: ' + op.type });
                      }
                    }
                  } catch (e3) {
                    opResults.push({ index: opIdx, type: op.type, success: false, error: e3.message || String(e3) });
                  }
                  // 汇总这一项的结果：成功的改动附上脚本前后对比；失败则停止执行后面的操作
                  const opResult = opResults[opResults.length - 1];
                  if (opResult && opResult.success) {
                    if (anchor) opResult.change = describeScriptChange(anchor, scriptsBefore);
                    appliedCount++;
                  } else {
                    failedCount++;
                    if (SCRIPT_MUTATING_OPS.indexOf(op.type) >= 0 || op.type === 'add_comment' ||
                        op.type === 'delete_comment') {
                      batchStopped = true;
                    }
                  }
                }

                result = {
                  success: failedCount === 0,
                  data: { results: opResults, applied: appliedCount, failed: failedCount, skipped: skippedCount }
                };
                if (parseWarnings.length) result.data.warnings = parseWarnings.slice();
              } catch (e2) { result = { success: false, error: 'Failed to execute operations: ' + (e2.message || String(e2)) }; }
              break;
            }
            case 'changeCostume': {
              const target = vm.runtime.getTargetById(params.targetId) || vm.runtime.targets.find(t => t.getName() === params.spriteName);
              if (!target) { result = { success: false, error: 'Sprite not found' }; break; }
              const costumes = target.getCostumes();
              const searchName = (params.costumeName || '').toLowerCase();
              const idx = costumes.findIndex(c => (c.name || '').toLowerCase() === searchName);
              if (idx < 0) {
                result = { success: false, error: 'Costume "' + params.costumeName + '" not found. Available: ' + costumes.map(c => c.name).join(', ') };
                break;
              }
              target.setCostume(idx);
              result = { success: true, data: { costumeName: costumes[idx].name, costumeIndex: idx } };
              break;
            }
            case 'changeBackdrop': {
              const stage = vm.runtime.getTargetForStage();
              const costumes = stage.getCostumes();
              const searchName = (params.backdropName || '').toLowerCase();
              const idx = costumes.findIndex(c => (c.name || '').toLowerCase() === searchName);
              if (idx < 0) {
                result = { success: false, error: 'Backdrop "' + params.backdropName + '" not found. Available: ' + costumes.map(c => c.name).join(', ') };
                break;
              }
              stage.setCostume(idx);
              vm.runtime.emitProjectChanged();
              result = { success: true, data: { backdropName: costumes[idx].name, index: idx } };
              break;
            }
            case 'getStageInfo': {
              const stage = vm.runtime.getTargetForStage();
              if (!stage) { result = { success: false, error: 'Stage not found' }; break; }
              const backdropList = stage.getCostumes().map(c => ({ name: c.name, index: c === stage.getCostumes()[stage.currentCostume] ? 'current' : '' }));
              result = { success: true, data: { currentBackdrop: stage.getCostumes()[stage.currentCostume] ? stage.getCostumes()[stage.currentCostume].name : '', backdropCount: stage.getCostumes().length, backdrops: backdropList } };
              break;
            }
            case 'getInstalledExtensions': {
              try {
                const extensionManager = vm.extensionManager;
                if (!extensionManager) { result = { success: false, error: 'Extension manager not available' }; break; }
                const loadedExtensions = extensionManager._loadedExtensions || {};
                const extList = [];
                Object.keys(loadedExtensions).forEach(extId => {
                  const ext = loadedExtensions[extId];
                  try {
                    const info = ext.getInfo ? ext.getInfo() : null;
                    const blockList = info && info.blocks ? info.blocks.map(b => ({
                      opcode: b.opcode,
                      blockType: b.blockType,
                      text: b.text || '',
                      arguments: b.arguments || {},
                      argumentCount: b.arguments ? Object.keys(b.arguments).length : 0,
                      func: b.func || '',
                      hideFromPalette: b.hideFromPalette || false,
                      isTerminal: b.isTerminal || false,
                      blockAllThreads: b.blockAllThreads || false
                    })) : [];
                    const menuList = info && info.menus ? Object.keys(info.menus).map(m => ({
                      name: m,
                      items: info.menus[m].items || []
                    })) : [];
                    extList.push({
                      id: info ? info.id : extId,
                      name: info ? info.name : extId,
                      blockCount: blockList.length,
                      blocks: blockList,
                      menus: menuList,
                      hasGetter: typeof ext.getInfo === 'function'
                    });
                  } catch (e2) {
                    extList.push({ id: extId, name: extId, error: e2.message });
                  }
                });
                result = { success: true, data: { extensionCount: extList.length, extensions: extList } };
              } catch (e) { result = { success: false, error: e.message }; }
              break;
            }
            case 'searchExtensions': {
              try {
                const keyword = (params.keyword || '').toLowerCase();
                const KNOWN_EXTENSIONS = [
                  { id: 'text', name: 'Text', description: 'Display text on the stage with customizable fonts, colors, and sizes.', url: 'https://extensions.turbowarp.org/text.js' },
                  { id: 'pen', name: 'Pen', description: 'Draw on the stage with pen blocks - lines, stamps, colors.', url: 'https://extensions.turbowarp.org/pen.js' },
                  { id: 'music', name: 'Music', description: 'Play instruments, drums, and create musical sequences.', url: 'https://extensions.turbowarp.org/music.js' },
                  { id: 'translate', name: 'Translate', description: 'Translate text between languages using machine translation.', url: 'https://extensions.turbowarp.org/translate.js' },
                  { id: 'video sensing', name: 'Video Sensing', description: 'Detect motion and interact with webcam video.', url: 'https://extensions.turbowarp.org/videoSensing.js' },
                  { id: 'tts', name: 'Text to Speech', description: 'Speak text aloud with different voices and languages.', url: 'https://extensions.turbowarp.org/text2speech.js' },
                  { id: 'gdxfor', name: 'Go Direct Force', description: 'Connect to Vernier Go Direct Force and Acceleration sensor.', url: 'https://extensions.turbowarp.org/gdxfor.js' },
                  { id: 'ev3', name: 'LEGO EV3', description: 'Control LEGO MINDSTORMS EV3 motors and sensors.', url: 'https://extensions.turbowarp.org/ev3.js' },
                  { id: 'makeymakey', name: 'Makey Makey', description: 'Use Makey Makey to trigger keyboard events from physical inputs.', url: 'https://extensions.turbowarp.org/makeymakey.js' },
                  { id: 'microbit', name: 'micro:bit', description: 'Connect to BBC micro:bit and use its sensors and LED display.', url: 'https://extensions.turbowarp.org/microbit.js' },
                  { id: 'wedo2', name: 'LEGO WeDo 2.0', description: 'Control LEGO WeDo 2.0 motors and sensors.', url: 'https://extensions.turbowarp.org/wedo2.js' },
                  { id: 'boost', name: 'LEGO BOOST', description: 'Control LEGO BOOST motors and sensors.', url: 'https://extensions.turbowarp.org/boost.js' },
                  { id: 'gamepad', name: 'Gamepad', description: 'Read gamepad/joystick button presses and axis values.', url: 'https://extensions.turbowarp.org/gamepad.js' },
                  { id: 'cursor', name: 'Cursor', description: 'Hide/show mouse cursor and get cursor position.', url: 'https://extensions.turbowarp.org/cursor.js' },
                  { id: 'files', name: 'Files', description: 'Read and write files from the local filesystem.', url: 'https://extensions.turbowarp.org/files.js' },
                  { id: 'clocks', name: 'Clocks', description: 'Get current time, date, and create timers.', url: 'https://extensions.turbowarp.org/clocks.js' },
                  { id: 'fetch', name: 'Fetch', description: 'Make HTTP requests to APIs and websites.', url: 'https://extensions.turbowarp.org/fetch.js' },
                  { id: 'runtime', name: 'Runtime', description: 'Control project execution - pause, stop, FPS.', url: 'https://extensions.turbowarp.org/runtime.js' },
                  { id: 'cloudlink', name: 'CloudLink', description: 'Connect projects together over the internet.', url: 'https://extensions.turbowarp.org/cloudlink.js' },
                  { id: 'utilities', name: 'Utilities', description: 'JSON parsing, math functions, advanced string operations.', url: 'https://extensions.turbowarp.org/utilities.js' },
                  { id: 'encoding', name: 'Encoding', description: 'Base64, hex, URL encoding and decoding.', url: 'https://extensions.turbowarp.org/encoding.js' },
                  { id: 'sound', name: 'Sound', description: 'Advanced sound analysis - loudness, pitch, waveform.', url: 'https://extensions.turbowarp.org/sound.js' },
                  { id: 'box2d', name: 'Box2D Physics', description: 'Realistic 2D physics simulation with gravity, collisions.', url: 'https://extensions.turbowarp.org/box2d.js' },
                  { id: 'pointer', name: 'Pointer', description: 'Get pointer/mouse position on stage with advanced options.', url: 'https://extensions.turbowarp.org/pointerlock.js' },
                  { id: 'turbo', name: 'TurboWarp', description: 'Advanced TurboWarp-specific features like warp mode.', url: 'https://extensions.turbowarp.org/turbowarp.js' },
                  { id: 'tween', name: 'Tween', description: 'Smooth animations - move, rotate, scale sprites over time.', url: 'https://extensions.turbowarp.org/tween.js' },
                  { id: 'stretch', name: 'Stretch', description: 'Stretch sprites on the stage canvas.', url: 'https://extensions.turbowarp.org/stretch.js' },
                  { id: 'xml', name: 'XML', description: 'Parse and create XML documents.', url: 'https://extensions.turbowarp.org/xml.js' },
                  { id: 'iframe', name: 'iframe', description: 'Embed web content in your project.', url: 'https://extensions.turbowarp.org/iframe.js' }
                ];
                const matches = KNOWN_EXTENSIONS.filter(ext => {
                  return ext.name.toLowerCase().includes(keyword) ||
                    ext.id.toLowerCase().includes(keyword) ||
                    ext.description.toLowerCase().includes(keyword);
                });
                if (matches.length === 0) {
                  result = { success: true, data: { keyword: params.keyword, count: 0, results: [], allExtensions: KNOWN_EXTENSIONS.map(e => e.name) } };
                } else {
                  result = { success: true, data: { keyword: params.keyword, count: matches.length, results: matches } };
                }
              } catch (e) { result = { success: false, error: e.message }; }
              break;
            }
            case 'developExtension': {
              try {
                var extCode = params.extension_code || '';
                var extName = params.extension_name || 'custom_extension_' + Date.now();
                if (!extCode || extCode.trim().length < 10) { result = { success: false, error: 'Extension code is too short or empty' }; break; }
                // 语法预检查：只编译、不执行。代码有语法错误时直接告诉模型错在哪里；
                // 以前要等到加载时才失败，模型通常只能看到"注册超时"，不知道原因。
                try {
                  new Function(extCode);
                } catch (syntaxErr) {
                  if (syntaxErr && syntaxErr instanceof SyntaxError) {
                    result = {
                      success: false,
                      error: 'The extension code has a syntax error and was not loaded: ' + (syntaxErr.message || String(syntaxErr))
                    };
                    break;
                  }
                  // 页面策略不允许动态编译时跳过预检查，交给后面的加载流程处理
                }
                var safeExtName = extName.replace(/[^a-zA-Z0-9_]/g, '_');
                var wrappedCode = '(function(Scratch) {\n' +
                  '  var ExtensionClass = ' + extCode + '\n' +
                  '  if (typeof ExtensionClass === "function" && ExtensionClass.prototype) {\n' +
                  '    Scratch.extensions.register(new ExtensionClass());\n' +
                  '  } else if (typeof ExtensionClass === "object" && !Array.isArray(ExtensionClass)) {\n' +
                  '    var info = ExtensionClass;\n' +
                  '    Scratch.extensions.register({ getInfo: function() { return info; }, _customInfo: info });\n' +
                  '  } else {\n' +
                  '    Scratch.extensions.register({ getInfo: function() { return { id: "' + safeExtName + '", name: "' + safeExtName + '", blocks: [] }; } });\n' +
                  '  }\n' +
                  '})(Scratch);';
                var dataUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(wrappedCode);

                // AI 生成的扩展代码需要直接访问 Scratch API（vm/runtime），沙箱化的
                // worker/iframe 里拿不到，注册回调也不会回传，表现为"两次超时且未注册"。
                // 这里临时把该 data: URL 判为 unsandboxed，加载结束后恢复原策略。
                var secMgr = vm.extensionManager.securityManager;
                var prevGetSandboxMode = secMgr.getSandboxMode;
                secMgr.getSandboxMode = function(url) {
                  if (url === dataUrl) return Promise.resolve('unsandboxed');
                  return prevGetSandboxMode.call(secMgr, url);
                };

                var loadedIds = [];
                var prevExtKeys = new Set(vm.extensionManager._loadedExtensions.keys());
                // 扩展代码在页面里直接执行，抛出的异常只会出现在 window 的 error 事件上。
                // 加载期间把它们收集起来，随结果返回给模型；以前这些错误是看不到的。
                var loadErrors = [];
                var onLoadError = function(event) {
                  var message = event && event.message;
                  if (!message && event && event.error) message = event.error.message || String(event.error);
                  loadErrors.push(String(message || 'Script error'));
                };
                window.addEventListener('error', onLoadError);
                try {
                  // loadExtensionURL 在注册回调迟迟不来时会一直挂着，加超时避免
                  // 阻塞整条工具调用链（主进程侧 30s 后会判定 Tool call timeout）；
                  // 超时还会释放挂起的加载计数，避免把后续 vm.addSprite 一起拖死。
                  await loadExtensionWithTimeout(vm, dataUrl, 20000);
                  try {
                    loadedIds = Array.from(vm.extensionManager._loadedExtensions.keys());
                  } catch (idErr) { void idErr; }
                } finally {
                  secMgr.getSandboxMode = prevGetSandboxMode;
                  window.removeEventListener('error', onLoadError);
                }
                // 记录本次由 AI 工具新加入的扩展，供 deleteExtension 校验（仅允许删除 AI 自己加入的扩展）
                var aiAddedExt = (this.aiAddedExtensionIds = this.aiAddedExtensionIds || new Set());
                var newExtensionIds = [];
                loadedIds.forEach(function(id) {
                  if (!prevExtKeys.has(id)) {
                    aiAddedExt.add(id);
                    newExtensionIds.push(id);
                  }
                });

                result = {
                  success: true,
                  data: {
                    extensionName: extName,
                    safeId: safeExtName,
                    loadedExtensions: loadedIds,
                    // 新积木的写法（与系统提示词里的积木词典同一格式），模型可以接着使用它们
                    blocks: newExtensionIds.length ? extensionBlockDictionary(vm, newExtensionIds) : '',
                    message: 'Extension "' + extName + '" loaded successfully (unsandboxed)'
                  }
                };
                if (loadErrors.length) result.data.warnings = ['The extension threw an error while loading: ' + loadErrors.join(' | ')];
              } catch (e) {
                result = {
                  success: false,
                  error: 'Failed to develop extension: ' + (e && e.message ? e.message : String(e)) +
                    (loadErrors.length ? '. Error reported by the extension: ' + loadErrors.join(' | ') : '') +
                    '. Make sure extension_code is a class or object literal (no "const X =" prefix) whose getInfo() returns {id, name, blocks}.'
                };
              }
              break;
            }
            case 'installExtension': {
              try {
                var extUrl = params.extension_url || '';
                if (!extUrl) { result = { success: false, error: 'No extension URL provided' }; break; }
                var KNOWN_URLS = {
                  'text': 'https://extensions.turbowarp.org/text.js',
                  'pen': 'https://extensions.turbowarp.org/pen.js',
                  'music': 'https://extensions.turbowarp.org/music.js',
                  'translate': 'https://extensions.turbowarp.org/translate.js',
                  'video sensing': 'https://extensions.turbowarp.org/videoSensing.js',
                  'videoSensing': 'https://extensions.turbowarp.org/videoSensing.js',
                  'tts': 'https://extensions.turbowarp.org/text2speech.js',
                  'text2speech': 'https://extensions.turbowarp.org/text2speech.js',
                  'gdxfor': 'https://extensions.turbowarp.org/gdxfor.js',
                  'ev3': 'https://extensions.turbowarp.org/ev3.js',
                  'makeymakey': 'https://extensions.turbowarp.org/makeymakey.js',
                  'microbit': 'https://extensions.turbowarp.org/microbit.js',
                  'wedo2': 'https://extensions.turbowarp.org/wedo2.js',
                  'boost': 'https://extensions.turbowarp.org/boost.js',
                  'gamepad': 'https://extensions.turbowarp.org/gamepad.js',
                  'cursor': 'https://extensions.turbowarp.org/cursor.js',
                  'files': 'https://extensions.turbowarp.org/files.js',
                  'clocks': 'https://extensions.turbowarp.org/clocks.js',
                  'fetch': 'https://extensions.turbowarp.org/fetch.js',
                  'runtime': 'https://extensions.turbowarp.org/runtime.js',
                  'cloudlink': 'https://extensions.turbowarp.org/cloudlink.js',
                  'utilities': 'https://extensions.turbowarp.org/utilities.js',
                  'encoding': 'https://extensions.turbowarp.org/encoding.js',
                  'sound': 'https://extensions.turbowarp.org/sound.js',
                  'box2d': 'https://extensions.turbowarp.org/box2d.js',
                  'pointer': 'https://extensions.turbowarp.org/pointerlock.js',
                  'turbo': 'https://extensions.turbowarp.org/turbowarp.js',
                  'tween': 'https://extensions.turbowarp.org/tween.js',
                  'stretch': 'https://extensions.turbowarp.org/stretch.js',
                  'xml': 'https://extensions.turbowarp.org/xml.js',
                  'iframe': 'https://extensions.turbowarp.org/iframe.js'
                };
                // 解析成规范形态：裸 id / 别名 → 官方 URL；官方 URL → 站内路径。
                // 随后按「内置扩展 → 本地镜像 → 网络」的顺序加载：国内网络访问
                // extensions.turbowarp.org 经常失败，前两级完全离线可用。
                var resolvedUrl = extUrl;
                if (KNOWN_URLS[resolvedUrl]) resolvedUrl = KNOWN_URLS[resolvedUrl];
                if (KNOWN_URLS[resolvedUrl.toLowerCase()]) resolvedUrl = KNOWN_URLS[resolvedUrl.toLowerCase()];
                var TW_SITE = 'https://extensions.turbowarp.org/';
                var candidatePath = resolvedUrl.indexOf(TW_SITE) === 0 ? resolvedUrl.substring(TW_SITE.length) : resolvedUrl;
                var prevExtKeys2 = new Set(vm.extensionManager._loadedExtensions.keys());
                var installLoadErrors = [];
                var onInstallLoadError = function(event) {
                  var message = event && event.message;
                  if (!message && event && event.error) message = event.error.message || String(event.error);
                  installLoadErrors.push(String(message || 'Script error'));
                };
                window.addEventListener('error', onInstallLoadError);
                var loadedVia = null;
                try {
                  // 1) 内置扩展（pen、music、text2speech、translate、videoSensing 与硬件类）
                  //    走 VM 的本地内置加载路径，不发起任何网络请求
                  var builtinId = candidatePath;
                  if (!(vm.extensionManager.isBuiltinExtension && vm.extensionManager.isBuiltinExtension(builtinId))) {
                    var stripped = String(candidatePath).replace(/\.js$/i, '');
                    if (vm.extensionManager.isBuiltinExtension && vm.extensionManager.isBuiltinExtension(stripped)) builtinId = stripped;
                  }
                  if (vm.extensionManager.isBuiltinExtension && vm.extensionManager.isBuiltinExtension(builtinId)) {
                    await vm.extensionManager.loadExtensionURL(builtinId);
                    loadedVia = 'builtin "' + builtinId + '" (local)';
                  } else {
                    // 2) dist-extensions 本地镜像（tw-extensions:// 协议，官方扩展站的离线副本）。
                    //    取到文本后包成 data: URL 按 unsandboxed 加载（与 develop_extension 同机制）。
                    var tryLoadFromMirror = async function(fileName) {
                      // tw-extensions 是 standard 协议：必须写成 tw-extensions://./<文件>，
                      // 直接拼主机名会请求到画廊首页 HTML，脚本语法错误后永远等不到 register
                      var mirrorUrl = 'tw-extensions://./' + String(fileName).split('/').map(encodeURIComponent).join('/');
                      var mirrorResp = await fetch(mirrorUrl);
                      if (!mirrorResp.ok) throw new Error('mirror fetch failed: HTTP ' + mirrorResp.status);
                      var mirrorText = await mirrorResp.text();
                      if (!mirrorText || mirrorText.trim().length < 10) throw new Error('mirror file is empty');
                      var mirrorDataUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(mirrorText);
                      var secMgr2 = vm.extensionManager.securityManager;
                      var prevGetSandboxMode2 = secMgr2.getSandboxMode;
                      secMgr2.getSandboxMode = function(url) {
                        if (url === mirrorDataUrl) return Promise.resolve('unsandboxed');
                        return prevGetSandboxMode2.call(secMgr2, url);
                      };
                      try {
                        await loadExtensionWithTimeout(vm, mirrorDataUrl, 10000);
                      } finally {
                        secMgr2.getSandboxMode = prevGetSandboxMode2;
                      }
                    };
                    var mirrorFile = candidatePath && candidatePath.indexOf('://') === -1 && candidatePath.endsWith('.js')
                      ? candidatePath
                      : (candidatePath && candidatePath.indexOf('://') === -1 && /^[A-Za-z0-9_-]+$/.test(candidatePath) ? candidatePath + '.js' : null);
                    if (mirrorFile) {
                      try {
                        await tryLoadFromMirror(mirrorFile);
                        loadedVia = 'local mirror (tw-extensions://./' + mirrorFile + ')';
                      } catch (mirrorErr) {
                        // 3) 网络兜底：官方 URL 或模型给的自定义 URL
                        installLoadErrors.length = 0;
                        if (!resolvedUrl.startsWith('http') && !resolvedUrl.startsWith('data:')) {
                          throw new Error('Invalid URL. Provide a full URL or a known extension ID. (' + (mirrorErr.message || String(mirrorErr)) + ')');
                        }
                        await loadExtensionWithTimeout(vm, resolvedUrl, 10000);
                        loadedVia = resolvedUrl;
                      }
                    } else {
                      if (!resolvedUrl.startsWith('http') && !resolvedUrl.startsWith('data:')) {
                        result = { success: false, error: 'Invalid URL. Provide a full URL or known extension ID.' };
                        break;
                      }
                      await loadExtensionWithTimeout(vm, resolvedUrl, 10000);
                      loadedVia = resolvedUrl;
                    }
                  }
                  // 记录本次由 AI 工具新加入的扩展，供 deleteExtension 校验（仅允许删除 AI 自己加入的扩展）
                  var aiAddedExt2 = (this.aiAddedExtensionIds = this.aiAddedExtensionIds || new Set());
                  Array.from(vm.extensionManager._loadedExtensions.keys()).forEach(function(id) { if (!prevExtKeys2.has(id)) aiAddedExt2.add(id); });
                  result = { success: true, data: { url: resolvedUrl, via: loadedVia, message: 'Extension loaded successfully' + (loadedVia !== resolvedUrl ? ' via ' + loadedVia : '') } };
                  if (installLoadErrors.length) {
                    result.data.warnings = ['The extension threw an error while loading: ' + installLoadErrors.join(' | ')];
                  }
                } finally {
                  window.removeEventListener('error', onInstallLoadError);
                }
              } catch (e) {
                result = {
                  success: false,
                  error: 'Failed to install extension: ' + (e && e.message ? e.message : String(e)) +
                    (installLoadErrors.length ? '. Errors reported while loading: ' + installLoadErrors.join(' | ') : '') +
                    '. If the URL points at a remote site, the network may be unreachable — prefer known extension IDs (e.g. "pen", "text"), which load from a local copy.'
                };
              }
              break;
            }
            case 'deleteExtension': {
              try {
                const extensionManager = vm.extensionManager;
                if (!extensionManager) { result = { success: false, error: 'Extension manager not available' }; break; }
                const loadedExtensions = extensionManager._loadedExtensions;
                if (!loadedExtensions) { result = { success: false, error: 'No loaded extensions' }; break; }
                // 收集所有已加载扩展（兼容 Map 与纯对象两种存储形态）
                const entries = [];
                if (typeof loadedExtensions.entries === 'function') {
                  for (const [k, v] of loadedExtensions.entries()) entries.push([k, v]);
                } else {
                  Object.keys(loadedExtensions).forEach(k => entries.push([k, loadedExtensions[k]]));
                }
                if (entries.length === 0) { result = { success: false, error: 'No loaded extensions to delete' }; break; }
                const queryId = (params.extensionId || '').toLowerCase();
                const queryName = (params.extensionName || '').toLowerCase();
                // 定位目标扩展（按 key/URL、info.id 或 info.name 匹配）
                let matchedKey = null;
                let matchedExt = null;
                let matchedInfoId = null;
                for (const [key, ext] of entries) {
                  if (queryId && key && key.toLowerCase() === queryId) { matchedKey = key; matchedExt = ext; break; }
                  try {
                    const info = ext && ext.getInfo ? ext.getInfo() : null;
                    if (info) {
                      if (queryId && info.id && info.id.toLowerCase() === queryId) { matchedKey = key; matchedExt = ext; break; }
                      if (queryName && info.name && info.name.toLowerCase() === queryName) { matchedKey = key; matchedExt = ext; break; }
                    }
                  } catch (e2) { /* ignore */ }
                }
                if (!matchedKey) {
                  const available = entries.map(([key, ext]) => {
                    let name = key;
                    try { const info = ext && ext.getInfo ? ext.getInfo() : null; if (info && info.name) name = info.name + ' (id: ' + (info.id || key) + ')'; } catch (e2) { /* ignore */ }
                    return name;
                  });
                  result = { success: false, error: 'Extension not found. Available: ' + available.join(', ') };
                  break;
                }
                if (matchedExt && matchedExt.getInfo) {
                  try { const info = matchedExt.getInfo(); if (info && info.id) matchedInfoId = info.id; } catch (e2) { /* ignore */ }
                }
                // 仅允许删除 AI 自己通过工具（installExtension / developExtension）加入的扩展
                const aiAddedExt = this.aiAddedExtensionIds = this.aiAddedExtensionIds || new Set();
                const isAiAdded = aiAddedExt.has(matchedKey) ||
                  (matchedInfoId && aiAddedExt.has(matchedInfoId));
                if (!isAiAdded) {
                  result = {
                    success: false,
                    error: '只能删除由 AI 自己加入的扩展。该扩展并非通过 AI 工具（installExtension/developExtension）加载，无法删除。'
                  };
                  break;
                }
                // 从已加载扩展与积木调色板中移除
                loadedExtensions.delete(matchedKey);
                if (matchedInfoId) loadedExtensions.delete(matchedInfoId);
                const blockInfo = vm.runtime._blockInfo;
                if (Array.isArray(blockInfo)) {
                  for (let i = blockInfo.length - 1; i >= 0; i--) {
                    if (blockInfo[i] && (blockInfo[i].id === matchedKey || (matchedInfoId && blockInfo[i].id === matchedInfoId))) {
                      blockInfo.splice(i, 1);
                    }
                  }
                }
                aiAddedExt.delete(matchedKey);
                if (matchedInfoId) aiAddedExt.delete(matchedInfoId);
                // 重建积木调色板，使该扩展的积木从界面消失
                try { vm.refreshWorkspace(); } catch (e2) { /* ignore */ }
                result = { success: true, data: { extensionId: matchedInfoId || matchedKey, message: '扩展已删除' } };
              } catch (e) {
                result = { success: false, error: 'Failed to delete extension: ' + e.message };
              }
              break;
            }
            case 'renameProject': {
              try {
                const newName = params.name;
                if (!newName) { result = { success: false, error: 'No name provided' }; break; }
                vm.runtime.projectName = newName;
                vm.runtime.emitProjectChanged();
                document.title = newName + ' - NeoWarp';
                result = { success: true, data: { name: newName } };
              } catch (e) { result = { success: false, error: 'Failed to rename project: ' + e.message }; }
              break;
            }
            case 'setStageSize': {
              try {
                const width = Number(params.width);
                const height = Number(params.height);
                if (!width || !height || width < 240 || height < 180) {
                  result = { success: false, error: 'Invalid stage size. Width must be >= 240, height >= 180.' };
                  break;
                }
                vm.setStageSize(width, height);
                result = { success: true, data: { width: width, height: height, message: 'Stage size set to ' + width + 'x' + height } };
              } catch (e) { result = { success: false, error: 'Failed to set stage size: ' + e.message }; }
              break;
            }
            case 'clickGreenFlag': {
              try {
                vm.greenFlag();
                result = { success: true, data: { message: 'Green flag clicked' } };
              } catch (e) { result = { success: false, error: 'Failed to click green flag: ' + e.message }; }
              break;
            }
            case 'stopProject': {
              // 停止全部脚本。以前只有点绿旗的工具，工程跑起来之后模型没有办法让它停下来。
              try {
                vm.stopAll();
                result = { success: true, data: { running: false } };
              } catch (e) { result = { success: false, error: 'Failed to stop the project: ' + (e.message || String(e)) }; }
              break;
            }
            case 'runProject': {
              // 点绿旗、运行指定的秒数、返回运行状态：模型改完工程后用它核对效果。
              // 等待上限 20 秒：主进程对一次工具调用最多等 30 秒。
              try {
                const rawSeconds = Number(params.seconds);
                const seconds = isFinite(rawSeconds) ? Math.max(0, Math.min(20, rawSeconds)) : 1;
                const waitMs = Math.round(seconds * 1000);
                vm.greenFlag();
                if (waitMs > 0) {
                  await new Promise(resolve => setTimeout(resolve, waitMs));
                }
                const state = collectRuntimeState(vm);
                if (params.stop === true) {
                  vm.stopAll();
                  state.running = false;
                  state.stopped = true;
                }
                result = { success: true, data: state };
              } catch (e) { result = { success: false, error: 'Failed to run the project: ' + (e.message || String(e)) }; }
              break;
            }
            case 'getRuntimeState': {
              result = { success: true, data: collectRuntimeState(vm) };
              break;
            }
            case 'getExtensionBlocks': {
              // 已加载扩展的积木词典，格式与系统提示词里核心积木的词典相同
              const dictionary = extensionBlockDictionary(vm);
              result = {
                success: true,
                data: {
                  dictionary: dictionary,
                  message: dictionary ? undefined : 'No extension blocks are loaded. Core blocks are listed in the system prompt.'
                }
              };
              break;
            }
            case 'getSystemTime': {
              const now = new Date();
              result = { success: true, data: {
                timestamp: now.getTime(),
                iso: now.toISOString(),
                local: now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
                date: now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0'),
                time: String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0'),
                year: now.getFullYear(),
                month: now.getMonth() + 1,
                day: now.getDate(),
                hours: now.getHours(),
                minutes: now.getMinutes(),
                seconds: now.getSeconds(),
                weekday: now.getDay(),
                timezoneOffset: now.getTimezoneOffset()
              }};
              break;
            }
            case 'getSystemInfo': {
              try {
                const info = await EditorPreload.getAISystemInfo();
                result = info;
              } catch (e) { result = { success: false, error: 'Failed to get system info: ' + e.message }; }
              break;
            }
            case 'addCostumeFromUrl': {
              try {
                const spriteName = params.spriteName || '';
                const url = params.url || '';
                const costumeName = params.costumeName || 'costume';
                if (!url) { result = { success: false, error: 'No URL provided' }; break; }
                const target = vm.runtime.targets.find(t => t.getName() === spriteName);
                if (!target) { result = { success: false, error: 'Sprite "' + spriteName + '" not found' }; break; }

                // Fetch the image via main process (bypasses CORS, sets proper User-Agent)
                const buffer = await EditorPreload.fetchImage(url);

                // Determine format from URL
                const urlLower = url.toLowerCase();
                let dataFormat = 'png';
                if (urlLower.endsWith('.svg')) dataFormat = 'svg';
                else if (urlLower.endsWith('.jpg') || urlLower.endsWith('.jpeg')) dataFormat = 'jpg';
                else if (urlLower.endsWith('.gif')) dataFormat = 'gif';
                else if (urlLower.endsWith('.bmp')) dataFormat = 'bmp';

                const storage = vm.runtime.storage;
                const assetType = dataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                const asset = storage.builtinHelper._store(assetType, dataFormat, new Uint8Array(buffer), null);
                const storedAsset = storage.builtinHelper.get(asset);

                const costume = {
                  name: costumeName,
                  assetId: asset,
                  md5ext: asset + '.' + dataFormat,
                  dataFormat: dataFormat,
                  rotationCenterX: dataFormat === 'svg' ? 240 : 0,
                  rotationCenterY: dataFormat === 'svg' ? 180 : 0,
                  bitmapResolution: dataFormat === 'svg' ? 1 : 2,
                  asset: storedAsset
                };

                target.addCostume(costume);
                target.setCostume(target.getCostumes().length - 1);
                vm.runtime.emitProjectChanged();
                result = { success: true, data: { costumeName: costumeName, spriteName: spriteName, format: dataFormat } };
              } catch (e) { result = { success: false, error: 'Failed to add costume from URL: ' + e.message }; }
              break;
            }
            case 'searchAndAddCostume': {
              try {
                const spriteName = params.spriteName || '';
                const query = params.query || '';
                const costumeName = params.costumeName || query || 'costume';
                if (!query) { result = { success: false, error: 'No search query provided' }; break; }
                const target = vm.runtime.targets.find(t => t.getName() === spriteName);
                if (!target) { result = { success: false, error: 'Sprite "' + spriteName + '" not found' }; break; }

                // Search Wikimedia Commons API for freely licensed images
                const searchUrl = 'https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=' +
                  encodeURIComponent(query) + '&format=json&origin=*&srnamespace=6&srlimit=10';
                const searchResponse = await globalThis.fetch(searchUrl);
                if (!searchResponse.ok) { result = { success: false, error: 'Wikimedia search failed: HTTP ' + searchResponse.status }; break; }
                const searchData = await searchResponse.json();
                const pages = searchData?.query?.search || [];
                if (pages.length === 0) { result = { success: false, error: 'No images found for query: ' + query }; break; }

                // Filter to image files only
                const imagePages = pages.filter(p => p.title && p.title.startsWith('File:'));
                if (imagePages.length === 0) { result = { success: false, error: 'No image files found for query: ' + query }; break; }

                // Try each result until we find a usable image
                let imageUrl = null;
                let chosenTitle = '';
                for (var si = 0; si < imagePages.length; si++) {
                  const pageTitle = imagePages[si].title;
                  const infoUrl = 'https://commons.wikimedia.org/w/api.php?action=query&titles=' +
                    encodeURIComponent(pageTitle) + '&prop=imageinfo&iiprop=url|size|mime&format=json&origin=*';
                  const infoResponse = await globalThis.fetch(infoUrl);
                  if (!infoResponse.ok) continue;
                  const infoData = await infoResponse.json();
                  const pagesObj = infoData?.query?.pages || {};
                  for (var pk in pagesObj) {
                    const p = pagesObj[pk];
                    if (p.imageinfo && p.imageinfo.length > 0) {
                      const firstImg = p.imageinfo[0];
                      // Skip very large images (>5MB) and SVG (complex parsing)
                      if (firstImg.size && firstImg.size > 5 * 1024 * 1024) continue;
                      // Prefer small-medium images for Scratch
                      if (firstImg.width && firstImg.width > 2000) continue;
                      if (firstImg.mime && firstImg.mime === 'image/svg+xml') continue;
                      imageUrl = firstImg.url;
                      chosenTitle = pageTitle;
                      break;
                    }
                  }
                  if (imageUrl) break;
                }
                if (!imageUrl) { result = { success: false, error: 'No suitable image found for query: ' + query }; break; }

                // Download the image via main process (bypasses CORS, sets proper User-Agent)
                const buffer = await EditorPreload.fetchImage(imageUrl);

                // Determine format from URL
                const urlLower = imageUrl.toLowerCase();
                let dataFormat = 'png';
                if (urlLower.endsWith('.jpg') || urlLower.endsWith('.jpeg')) dataFormat = 'jpg';
                else if (urlLower.endsWith('.gif')) dataFormat = 'gif';
                else if (urlLower.endsWith('.bmp')) dataFormat = 'bmp';

                const storage = vm.runtime.storage;
                const assetType = storage.AssetType.ImageBitmap;
                const asset = storage.builtinHelper._store(assetType, dataFormat, new Uint8Array(buffer), null);
                const storedAsset = storage.builtinHelper.get(asset);

                const costume = {
                  name: costumeName,
                  assetId: asset,
                  md5ext: asset + '.' + dataFormat,
                  dataFormat: dataFormat,
                  rotationCenterX: 0,
                  rotationCenterY: 0,
                  bitmapResolution: 2,
                  asset: storedAsset
                };

                target.addCostume(costume);
                target.setCostume(target.getCostumes().length - 1);
                vm.runtime.emitProjectChanged();
                result = { success: true, data: { costumeName: costumeName, spriteName: spriteName, query: query, source: chosenTitle, format: dataFormat } };
              } catch (e) { result = { success: false, error: 'Failed to search and add costume: ' + e.message }; }
              break;
            }
            case 'addSpriteFromUrl': {
              try {
                const spriteName = params.spriteName || 'Sprite';
                const url = params.url || '';
                if (!url) { result = { success: false, error: 'No URL provided' }; break; }

                // Fetch the image via main process (bypasses CORS, sets proper User-Agent)
                const buffer = await EditorPreload.fetchImage(url);

                // Determine format from URL
                const urlLower = url.toLowerCase();
                let dataFormat = 'png';
                if (urlLower.endsWith('.svg')) dataFormat = 'svg';
                else if (urlLower.endsWith('.jpg') || urlLower.endsWith('.jpeg')) dataFormat = 'jpg';
                else if (urlLower.endsWith('.gif')) dataFormat = 'gif';
                else if (urlLower.endsWith('.bmp')) dataFormat = 'bmp';

                const storage = vm.runtime.storage;
                const assetType = dataFormat === 'svg' ? storage.AssetType.ImageVector : storage.AssetType.ImageBitmap;
                const asset = storage.builtinHelper._store(assetType, dataFormat, new Uint8Array(buffer), null);
                const storedAsset = storage.builtinHelper.get(asset);

                const costume = {
                  name: 'costume1',
                  assetId: asset,
                  md5ext: asset + '.' + dataFormat,
                  dataFormat: dataFormat,
                  rotationCenterX: dataFormat === 'svg' ? 47 : 0,
                  rotationCenterY: dataFormat === 'svg' ? 47 : 0,
                  bitmapResolution: dataFormat === 'svg' ? 1 : 2,
                  asset: storedAsset
                };

                const spriteObj = {
                  isStage: false, name: spriteName, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
                  currentCostume: 0, costumes: [costume], sounds: [], volume: 100,
                  layerOrder: vm.runtime.targets.length, visible: true, x: 0, y: 0, size: 100, direction: 90,
                  draggable: false, rotationStyle: 'all around'
                };
                await addSpriteWithoutPendingExtensionWait(vm, spriteObj);
                const newTarget = vm.runtime.targets[vm.runtime.targets.length - 1];
                result = { success: true, data: { name: spriteName, id: newTarget ? newTarget.id : null, format: dataFormat } };
              } catch (e) { result = { success: false, error: 'Failed to add sprite from URL: ' + e.message }; }
              break;
            }
            case 'getStageScreenshot': {
              try {
                const screenshotDataUrl = await captureStageSnapshotDataUrl(vm);
                // Extract base64 data from data URL
                const base64Match = screenshotDataUrl.match(/^data:image\/png;base64,(.+)$/);
                if (base64Match) {
                  result = { success: true, data: { image: base64Match[1], format: 'png', mimeType: 'image/png' } };
                } else {
                  result = { success: true, data: { image: screenshotDataUrl, format: 'png', mimeType: 'image/png' } };
                }
              } catch (e) { result = { success: false, error: 'Failed to capture stage screenshot: ' + e.message }; }
              break;
            }
            case 'getStageAllScreenshot': {
              try {
                const snapshotDataUrl = await captureStageSnapshotDataUrl(vm);
                const composedDataUrl = await composeStageAllScreenshot(vm, snapshotDataUrl);
                const base64Match = composedDataUrl.match(/^data:image\/png;base64,(.+)$/);
                result = { success: true, data: {
                  image: base64Match ? base64Match[1] : composedDataUrl,
                  format: 'png',
                  mimeType: 'image/png'
                } };
              } catch (e) { result = { success: false, error: 'Failed to capture full stage screenshot: ' + e.message }; }
              break;
            }
            case 'setMonitorPosition': {
              try {
                const monTargetInfo = resolveDataTarget(vm, params);
                if (!monTargetInfo.target) { result = { success: false, error: monTargetInfo.error }; break; }
                const monName = String(params.name || params.variableName || params.variable_name ||
                  params.listName || params.list_name || '').trim();
                if (!monName) { result = { success: false, error: 'No variable or list name provided' }; break; }
                const forcedType = (params.isList === true || params.is_list === true) ? 'list'
                  : ((params.isList === false || params.is_list === false) ? 'variable' : '');
                const monFound = findMonitorVariable(vm, monTargetInfo.target, monName, forcedType);
                if (!monFound.variable) { result = { success: false, error: monFound.error }; break; }
                const rawX = Number(params.x);
                const rawY = Number(params.y);
                if (!isFinite(rawX) || !isFinite(rawY)) {
                  result = { success: false, error: 'x and y must be numbers in stage pixels (measured from the top-left corner of the stage).' };
                  break;
                }
                const runtime = vm.runtime;
                const stageWidth = runtime.stageWidth || 480;
                const stageHeight = runtime.stageHeight || 360;
                const nextX = Math.max(0, Math.min(stageWidth, Math.round(rawX)));
                const nextY = Math.max(0, Math.min(stageHeight, Math.round(rawY)));
                syncVariableMonitor(vm, monFound.owner, monFound.variable);
                runtime.requestUpdateMonitor({ id: monFound.variable.id, x: nextX, y: nextY, visible: true });
                flushMonitorUpdates(vm);
                const monRecord = runtime._monitorState && runtime._monitorState.map &&
                  runtime._monitorState.map.get(monFound.variable.id);
                const clamped = nextX !== rawX || nextY !== rawY;
                const isListMon = monFound.variable.type === 'list';
                result = { success: true, data: {
                  name: monFound.variable.name,
                  type: isListMon ? 'list' : 'variable',
                  owner: monFound.owner.getName(),
                  scope: monFound.scope,
                  x: nextX,
                  y: nextY,
                  stageWidth: stageWidth,
                  stageHeight: stageHeight,
                  mode: monRecord ? monRecord.mode : (isListMon ? 'list' : 'default'),
                  visible: true,
                  clamped: clamped || undefined,
                  message: 'Display box moved to (' + nextX + ', ' + nextY + ')' +
                    (clamped ? '. The position was clamped to the stage bounds.' : '.')
                } };
              } catch (e) {
                result = { success: false, error: 'Failed to move monitor: ' + (e && e.message ? e.message : String(e)) };
              }
              break;
            }
            case 'setVariableMonitorMode': {
              try {
                const modeTargetInfo = resolveDataTarget(vm, params);
                if (!modeTargetInfo.target) { result = { success: false, error: modeTargetInfo.error }; break; }
                const modeVarName = String(params.variableName || params.variable_name || params.name || '').trim();
                if (!modeVarName) { result = { success: false, error: 'No variable name provided' }; break; }
                const modeFound = findDataVariable(vm, modeTargetInfo.target, modeVarName, '');
                if (!modeFound.variable) { result = { success: false, error: modeFound.error }; break; }
                const rawMode = String(params.mode || '').trim().toLowerCase();
                const mode = MONITOR_MODE_ALIASES[rawMode];
                if (!mode) {
                  result = { success: false, error: 'mode must be one of: default (normal readout), large (big readout), slider.' };
                  break;
                }
                const runtime = vm.runtime;
                syncVariableMonitor(vm, modeFound.owner, modeFound.variable);
                const modeRecord = runtime._monitorState && runtime._monitorState.map &&
                  runtime._monitorState.map.get(modeFound.variable.id);
                const update = { id: modeFound.variable.id, mode: mode, visible: true };
                if (mode === 'slider') {
                  const rawMin = params.sliderMin !== undefined ? params.sliderMin : params.slider_min;
                  const rawMax = params.sliderMax !== undefined ? params.sliderMax : params.slider_max;
                  const hasMin = rawMin !== undefined && rawMin !== null && rawMin !== '';
                  const hasMax = rawMax !== undefined && rawMax !== null && rawMax !== '';
                  const currentMin = modeRecord && typeof modeRecord.sliderMin === 'number' ? modeRecord.sliderMin : 0;
                  const currentMax = modeRecord && typeof modeRecord.sliderMax === 'number' ? modeRecord.sliderMax : 100;
                  const nextMin = hasMin ? Number(rawMin) : currentMin;
                  const nextMax = hasMax ? Number(rawMax) : currentMax;
                  if (!isFinite(nextMin) || !isFinite(nextMax)) {
                    result = { success: false, error: 'slider_min and slider_max must be numbers.' };
                    break;
                  }
                  if (nextMin >= nextMax) {
                    result = { success: false, error: 'slider_min (' + nextMin + ') must be less than slider_max (' + nextMax + ').' };
                    break;
                  }
                  update.sliderMin = nextMin;
                  update.sliderMax = nextMax;
                  const rawDiscrete = params.isDiscrete !== undefined ? params.isDiscrete : params.is_discrete;
                  if (rawDiscrete !== undefined && rawDiscrete !== null) {
                    update.isDiscrete = rawDiscrete === true || rawDiscrete === 'true';
                  }
                }
                runtime.requestUpdateMonitor(update);
                flushMonitorUpdates(vm);
                const updatedRecord = runtime._monitorState && runtime._monitorState.map &&
                  runtime._monitorState.map.get(modeFound.variable.id);
                result = { success: true, data: Object.assign({
                  name: modeFound.variable.name,
                  owner: modeFound.owner.getName(),
                  scope: modeFound.scope,
                  mode: mode,
                  visible: true
                }, mode === 'slider' && updatedRecord ? {
                  sliderMin: updatedRecord.sliderMin,
                  sliderMax: updatedRecord.sliderMax,
                  isDiscrete: updatedRecord.isDiscrete
                } : {}) };
              } catch (e) {
                result = { success: false, error: 'Failed to set variable display mode: ' + (e && e.message ? e.message : String(e)) };
              }
              break;
            }
            case 'clickStage': {
              try {
                const scratchX = Number(params.x);
                const scratchY = Number(params.y);
                if (isNaN(scratchX) || isNaN(scratchY)) {
                  result = { success: false, error: 'Invalid coordinates. x and y must be numbers.' };
                  break;
                }
                // Get stage dimensions from renderer, fallback to 480x360
                let canvasWidth = 480;
                let canvasHeight = 360;
                if (vm.runtime && vm.runtime.renderer) {
                  canvasWidth = vm.runtime.renderer._width || canvasWidth;
                  canvasHeight = vm.runtime.renderer._height || canvasHeight;
                }
                // Convert Scratch coordinates (center origin, y-up) to canvas pixel coordinates (top-left origin, y-down)
                const canvasX = scratchX + canvasWidth / 2;
                const canvasY = canvasHeight / 2 - scratchY;
                // Simulate mouse down
                vm.postIOData('mouse', {
                  x: canvasX, y: canvasY,
                  canvasWidth: canvasWidth, canvasHeight: canvasHeight,
                  isDown: true, button: 0
                });
                // Brief delay to register the click
                await new Promise(resolve => setTimeout(resolve, 50));
                // Simulate mouse up
                vm.postIOData('mouse', {
                  x: canvasX, y: canvasY,
                  canvasWidth: canvasWidth, canvasHeight: canvasHeight,
                  isDown: false, button: 0
                });
                result = { success: true, data: { x: scratchX, y: scratchY, message: 'Clicked at (' + scratchX + ', ' + scratchY + ')' } };
              } catch (e) { result = { success: false, error: 'Failed to click stage: ' + e.message }; }
              break;
            }
            case 'setFramerate': {
              try {
                const fps = Number(params.fps);
                if (!fps || fps < 1 || fps > 240) {
                  result = { success: false, error: 'Invalid FPS. Must be between 1 and 240.' };
                  break;
                }
                if (typeof vm.setFramerate === 'function') {
                  vm.setFramerate(fps);
                } else if (vm.runtime && typeof vm.runtime.setFramerate === 'function') {
                  vm.runtime.setFramerate(fps);
                } else {
                  result = { success: false, error: 'setFramerate not available in this VM version' };
                  break;
                }
                const currentFps = (vm.runtime && vm.runtime._framerate) || fps;
                result = { success: true, data: { fps: currentFps, message: 'Frame rate set to ' + currentFps + ' FPS' } };
              } catch (e) { result = { success: false, error: 'Failed to set frame rate: ' + e.message }; }
              break;
            }
            case 'setListItem': {
              const setItemTargetInfo = resolveDataTarget(vm, params);
              if (!setItemTargetInfo.target) { result = { success: false, error: setItemTargetInfo.error }; break; }
              const setItemName = params.listName || params.list_name;
              const setItemFound = findDataVariable(vm, setItemTargetInfo.target, setItemName, 'list');
              if (!setItemFound.variable) { result = { success: false, error: setItemFound.error }; break; }
              const setItemList = setItemFound.variable;
              if (!Array.isArray(setItemList.value)) setItemList.value = [];
              if (setItemList.value.length === 0) {
                result = { success: false, error: 'List "' + setItemName + '" is empty, so there is no item to replace. Use add_to_list first.' };
                break;
              }
              const setItemIdx = resolveListIndex(params.index, setItemList.value.length, {});
              if (setItemIdx.error) { result = { success: false, error: setItemIdx.error }; break; }
              if (params.item === undefined) { result = { success: false, error: 'No item provided' }; break; }
              const replacedValue = setItemList.value[setItemIdx.index];
              setItemList.value[setItemIdx.index] = coerceScratchValue(params.item);
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: Object.assign({
                listName: setItemName, index: setItemIdx.index + 1,
                previousValue: replacedValue, value: setItemList.value[setItemIdx.index],
                owner: setItemFound.owner.getName()
              }, listPreview(setItemList.value)) };
              break;
            }
            case 'insertToList': {
              const insTargetInfo = resolveDataTarget(vm, params);
              if (!insTargetInfo.target) { result = { success: false, error: insTargetInfo.error }; break; }
              const insTarget = insTargetInfo.target;
              const insName = String(params.listName || params.list_name || '').trim();
              if (!insName) { result = { success: false, error: 'No list name provided' }; break; }
              if (params.item === undefined || params.item === null) { result = { success: false, error: 'No item provided' }; break; }
              let insList = null;
              let insCreated = false;
              const insFound = findDataVariable(vm, insTarget, insName, 'list');
              if (insFound.variable) {
                insList = insFound.variable;
              } else {
                if (insTarget.lookupVariableByNameAndType(insName, '')) {
                  result = { success: false, error: 'A variable named "' + insName + '" already exists in this scope, so a list cannot share that name.' };
                  break;
                }
                const insId = '_ai_list_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
                insTarget.createVariable(insId, insName, 'list', false);
                insList = insTarget.variables[insId];
                insCreated = true;
              }
              if (!Array.isArray(insList.value)) insList.value = [];
              // allowAppend：插入允许落在"末尾之后"，即长度+1
              const insIdx = resolveListIndex(params.index, insList.value.length, { allowAppend: true });
              if (insIdx.error) { result = { success: false, error: insIdx.error }; break; }
              insList.value.splice(insIdx.index, 0, coerceScratchValue(params.item));
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: Object.assign({
                listName: insName, index: insIdx.index + 1, createdList: insCreated,
                owner: (insFound.owner || insTarget).getName()
              }, listPreview(insList.value)) };
              break;
            }
            case 'clearList': {
              const clrTargetInfo = resolveDataTarget(vm, params);
              if (!clrTargetInfo.target) { result = { success: false, error: clrTargetInfo.error }; break; }
              const clrName = params.listName || params.list_name;
              const clrFound = findDataVariable(vm, clrTargetInfo.target, clrName, 'list');
              if (!clrFound.variable) { result = { success: false, error: clrFound.error }; break; }
              const clearedCount = Array.isArray(clrFound.variable.value) ? clrFound.variable.value.length : 0;
              clrFound.variable.value = [];
              vm.runtime.emitProjectChanged();
              vm.emitWorkspaceUpdate();
              result = { success: true, data: { listName: clrName, removedCount: clearedCount, length: 0, owner: clrFound.owner.getName() } };
              break;
            }
            case 'getExtensionCode': {
              try {
                const extensionManager = vm.extensionManager;
                if (!extensionManager) { result = { success: false, error: 'Extension manager not available' }; break; }
                const loadedExtensions = extensionManager._loadedExtensions;
                if (!loadedExtensions) { result = { success: false, error: 'No loaded extensions' }; break; }
                // Collect all extension entries (handle both Map and plain object)
                const entries = [];
                if (typeof loadedExtensions.entries === 'function') {
                  for (const [k, v] of loadedExtensions.entries()) entries.push([k, v]);
                } else {
                  Object.keys(loadedExtensions).forEach(k => entries.push([k, loadedExtensions[k]]));
                }
                if (entries.length === 0) { result = { success: false, error: 'No loaded extensions found' }; break; }
                const queryId = (params.extensionId || '').toLowerCase();
                const queryName = (params.extensionName || '').toLowerCase();
                // Find matching extension by URL/ID or by name
                let matchedKey = null;
                let matchedExt = null;
                for (const [key, ext] of entries) {
                  if (key && key.toLowerCase().includes(queryId)) { matchedKey = key; matchedExt = ext; break; }
                  try {
                    const info = ext && ext.getInfo ? ext.getInfo() : null;
                    if (info) {
                      if (info.id && info.id.toLowerCase() === queryId) { matchedKey = key; matchedExt = ext; break; }
                      if (info.name && info.name.toLowerCase() === queryName) { matchedKey = key; matchedExt = ext; break; }
                      if (info.name && info.name.toLowerCase().includes(queryName) && queryName) { matchedKey = key; matchedExt = ext; break; }
                    }
                  } catch (e2) { /* ignore */ }
                }
                if (!matchedKey) {
                  // Return list of available extensions for the user
                  const available = entries.map(([key, ext]) => {
                    let name = key;
                    try { const info = ext && ext.getInfo ? ext.getInfo() : null; if (info && info.name) name = info.name + ' (id: ' + (info.id || key) + ')'; } catch (e2) { /* ignore */ }
                    return name;
                  });
                  result = { success: false, error: 'Extension not found. Available: ' + available.join(', ') };
                  break;
                }
                // Try to get the source code
                let sourceCode = '';
                let sourceType = '';
                if (matchedKey.startsWith('data:')) {
                  // Data URL - decode the source
                  sourceType = 'data-url';
                  try {
                    const commaIdx = matchedKey.indexOf(',');
                    if (commaIdx >= 0) sourceCode = decodeURIComponent(matchedKey.substring(commaIdx + 1));
                  } catch (e2) { sourceCode = '(Failed to decode data URL)'; }
                } else if (matchedKey.startsWith('http://') || matchedKey.startsWith('https://')) {
                  // HTTP URL - fetch the source
                  sourceType = 'url';
                  try {
                    const response = await fetch(matchedKey);
                    sourceCode = await response.text();
                  } catch (e2) { sourceCode = '(Failed to fetch from ' + matchedKey + ': ' + e2.message + ')'; }
                } else {
                  // Built-in or unknown - try to get constructor source
                  sourceType = 'builtin';
                  try {
                    if (matchedExt && matchedExt.constructor) {
                      sourceCode = '// Extension: ' + matchedKey + '\n// Type: ' + sourceType + '\n// Constructor source:\n' + matchedExt.constructor.toString();
                    } else if (matchedExt && typeof matchedExt === 'function') {
                      sourceCode = matchedExt.toString();
                    } else {
                      // Try to serialize the extension info
                      const info = matchedExt && matchedExt.getInfo ? matchedExt.getInfo() : null;
                      sourceCode = '// Extension: ' + matchedKey + '\n// Type: ' + sourceType + ' (source not available)\n// Extension info:\n' + JSON.stringify(info, null, 2);
                    }
                  } catch (e2) { sourceCode = '(Failed to get source: ' + e2.message + ')'; }
                }
                // Truncate if too long
                const maxLength = 50000;
                let truncated = false;
                if (sourceCode.length > maxLength) { sourceCode = sourceCode.substring(0, maxLength) + '\n\n... (truncated, total ' + sourceCode.length + ' chars)'; truncated = true; }
                // Get extension info for context
                let extInfo = null;
                try { extInfo = matchedExt && matchedExt.getInfo ? matchedExt.getInfo() : null; } catch (e2) { /* ignore */ }
                result = {
                  success: true,
                  data: {
                    extensionKey: matchedKey,
                    sourceType: sourceType,
                    sourceCode: sourceCode,
                    truncated: truncated,
                    info: extInfo ? { id: extInfo.id, name: extInfo.name, blockCount: extInfo.blocks ? extInfo.blocks.length : 0 } : null
                  }
                };
              } catch (e) { result = { success: false, error: 'Failed to get extension code: ' + e.message }; }
              break;
            }
            case 'sendKeyToStage': {
              try {
                const key = params.key;
                if (!key) { result = { success: false, error: 'No key provided' }; break; }
                const duration = Number(params.duration) || 100;
                // Key code mapping for common keys
                const keyCodeMap = {
                  'space': 32, 'enter': 13, 'return': 13, 'tab': 9, 'escape': 27, 'esc': 27,
                  'backspace': 8, 'delete': 46, 'home': 36, 'end': 35, 'page up': 33, 'page down': 34,
                  'up': 38, 'down': 40, 'left': 37, 'right': 39,
                  'shift': 16, 'control': 17, 'ctrl': 17, 'alt': 18, 'option': 18, 'meta': 91, 'command': 91
                };
                const normalizedKey = key.toLowerCase();
                const keyCode = keyCodeMap[normalizedKey] || (normalizedKey.length === 1 ? normalizedKey.charCodeAt(0) : 0);
                // Send key down
                vm.postIOData('keyboard', {
                  key: normalizedKey,
                  code: keyCode,
                  isDown: true
                });
                // Hold the key for the specified duration
                await new Promise(resolve => setTimeout(resolve, duration));
                // Send key up
                vm.postIOData('keyboard', {
                  key: normalizedKey,
                  code: keyCode,
                  isDown: false
                });
                result = { success: true, data: { key: normalizedKey, keyCode: keyCode, duration: duration, message: 'Key "' + key + '" sent to stage' } };
              } catch (e) { result = { success: false, error: 'Failed to send key: ' + e.message }; }
              break;
            }
            case 'duplicateSprite': {
              try {
                const dupSourceName = String(params.sourceName || params.source_name || params.spriteName || params.sprite_name || '').trim();
                const dupNewName = String(params.newName || params.new_name || '').trim();
                if (!dupSourceName) { result = { success: false, error: 'No source sprite name provided' }; break; }
                const dupSource = vm.runtime.targets.find(t => !t.isStage && t.getName() === dupSourceName);
                if (!dupSource) {
                  const names = vm.runtime.targets.filter(t => !t.isStage && t.isOriginal).map(t => t.getName());
                  const hint = closestName(dupSourceName, names);
                  result = { success: false, error: 'Sprite "' + dupSourceName + '" not found.' +
                    (hint ? ' Did you mean "' + hint + '"?' : '') +
                    ' Available: ' + (names.length ? names.join(', ') : '(none)') };
                  break;
                }
                if (dupNewName && vm.runtime.targets.some(t => !t.isStage && t.getName() === dupNewName)) {
                  result = { success: false, error: 'A sprite named "' + dupNewName + '" already exists. Pick another name.' };
                  break;
                }
                const idsBefore = vm.runtime.targets.map(t => t.id);
                await vm.duplicateSprite(dupSource.id);
                // 原实现用 vm.editingTarget 猜新角色；那是"当前编辑对象"，并不保证
                // 就是刚复制出来的那个。改成对比复制前后的 id 集合。
                const dupTarget = vm.runtime.targets.find(t => idsBefore.indexOf(t.id) < 0);
                if (!dupTarget) { result = { success: false, error: 'Duplication finished but the new sprite could not be located.' }; break; }
                const autoName = dupTarget.getName();
                if (dupNewName) vm.renameSprite(dupTarget.id, dupNewName);
                const finalName = dupTarget.getName();
                vm.runtime.emitProjectChanged();
                vm.emitTargetsUpdate();
                result = { success: true, data: {
                  sourceName: dupSourceName, name: finalName,
                  // 没传 new_name 时 Scratch 会自动编号（Cat2 等），把实际名字回报清楚
                  autoNamed: !dupNewName, defaultName: autoName,
                  renamedAsRequested: !dupNewName || finalName === dupNewName,
                  copiedScripts: Object.keys(dupTarget.blocks._blocks).filter(id => dupTarget.blocks._blocks[id].topLevel).length,
                  copiedCostumes: dupTarget.getCostumes().length,
                  copiedLocalVariables: Object.values(dupTarget.variables).map(v => v.name)
                } };
              } catch (e) { result = { success: false, error: 'Failed to duplicate sprite: ' + e.message }; }
              break;
            }
            case 'getAIChangeStatus': {
              // 撤销按钮渲染前先问一句这个会话有哪些 AI 改动可退。
              // 日志只活在编辑器内存里，而会话是持久化的：编辑器重开过就没有可撤销的东西了。
              result = { success: true, data: getAIChangeStatus(String(params.sessionId || '')) };
              break;
            }
            case 'undoAIChanges': {
              // 只回退 AI 做过、且用户之后没有再改的部分；用户自己的修改原样保留
              result = await undoAIChanges(vm, String(params.sessionId || ''));
              break;
            }
            case 'dropAIChanges': {
              // 会话被删掉：它对应的改动日志没有存在意义了
              const dropped = dropAIChanges(String(params.sessionId || ''));
              result = { success: true, data: { dropped: !!dropped } };
              break;
            }
            default:
              result = { success: false, error: 'Unknown tool: ' + toolName };
          }
        } catch (e) {
          result = { success: false, error: e.message };
        }
        // 记账：只有真正的改动才会进日志（前后状态一致时 recordAIChange 直接返回）
        if (undoBefore) {
          const undoAfter = captureUndoState(vm);
          if (undoAfter) recordAIChange(undoSessionId, toolName, undoBefore, undoAfter);
        }
        EditorPreload.sendAIToolResponse({ requestId, result });
      });

      EditorPreload.onRequestSpriteLibrary((data) => {
        const libRequestId = data && data.requestId;
        try {
          import(
            /* webpackChunkName: "sprite-library" */
            'scratch-gui/src/lib/libraries/tw-async-libraries'
          ).then(module => {
            const library = module.getSpriteLibrary();
            const resolveLibrary = (payload) => {
              // 回带 requestId：多个窗口（SOLO + AI 助手）并发取素材库时结果不能串台
              EditorPreload.sendSpriteLibrary({ requestId: libRequestId, data: payload });
            };
            if (library && library.then) {
              library.then(resolveLibrary);
            } else {
              resolveLibrary(library);
            }
          }).catch(() => {
            EditorPreload.sendSpriteLibrary({ requestId: libRequestId, data: [] });
          });
        } catch (e) {
          EditorPreload.sendSpriteLibrary({ requestId: libRequestId, data: [] });
        }
      });

      EditorPreload.onRequestTheme((data) => {
        try {
          const raw = localStorage.getItem('tw:theme');
          let isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
          if (raw) {
            if (raw === '"dark"' || raw === 'dark') {
              isDark = true;
            } else if (raw === '"light"' || raw === 'light') {
              isDark = false;
            } else {
              try {
                const parsed = JSON.parse(raw);
                if (parsed.gui === 'dark') isDark = true;
                if (parsed.gui === 'light') isDark = false;
              } catch(e) {}
            }
          }
          EditorPreload.sendTheme({ requestId: data.requestId, theme: isDark ? 'dark' : 'light' });
        } catch (e) {
          EditorPreload.sendTheme({ requestId: data.requestId, theme: 'light' });
        }
      });

      var lastTheme = null;
      var checkThemeChange = function() {
        try {
          var raw = localStorage.getItem('tw:theme');
          var isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
          if (raw) {
            if (raw === '"dark"' || raw === 'dark') {
              isDark = true;
            } else if (raw === '"light"' || raw === 'light') {
              isDark = false;
            } else {
              try {
                var parsed = JSON.parse(raw);
                if (parsed.gui === 'dark') isDark = true;
                if (parsed.gui === 'light') isDark = false;
              } catch(e) {}
            }
          }
          var current = isDark ? 'dark' : 'light';
          if (lastTheme !== null && lastTheme !== current) {
            lastTheme = current;
            document.documentElement.setAttribute('data-gui-theme', current);
            EditorPreload.notifyThemeChanged(current);
          } else if (lastTheme === null) {
            lastTheme = current;
            document.documentElement.setAttribute('data-gui-theme', current);
          }
        } catch(e) {}
      };
      var themeInterval = setInterval(checkThemeChange, 1000);

      // 全局 UI 主题（桌面设置 → UI 设置）：写入 tw:theme 保证重启与系统主题
      // 变化后仍保持全局设置；再 dispatch Redux setTheme 让编辑器即时切换，
      // 并广播给 SOLO、AI 助手等子窗口（不等 1 秒轮询）。
      var applyGlobalUITheme = function(mode) {
        try {
          var parsed = {};
          try {
            parsed = JSON.parse(localStorage.getItem('tw:theme'));
          } catch (e) {}
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            parsed = {};
          }
          if (mode === 'light' || mode === 'dark') {
            parsed.gui = mode;
            localStorage.setItem('tw:theme', JSON.stringify(parsed));
          } else {
            // 跟随系统：移除 gui 覆盖，保留 accent/blocks 等自定义
            delete parsed.gui;
            if (Object.keys(parsed).length === 0) {
              localStorage.removeItem('tw:theme');
            } else {
              localStorage.setItem('tw:theme', JSON.stringify(parsed));
            }
          }
          var theme = detectTheme();
          if (this.props.guiTheme && this.props.guiTheme.blocks === BLOCKS_CUSTOM) {
            theme = theme.set('blocks', BLOCKS_CUSTOM);
          }
          if (mode === 'light' || mode === 'dark') {
            theme = theme.set('gui', mode);
          }
          this.props.onSetGuiTheme(theme);
          var current = (mode === 'light' || mode === 'dark') ? mode : (theme.gui === 'dark' ? 'dark' : 'light');
          document.documentElement.setAttribute('data-gui-theme', current);
          lastTheme = current;
          EditorPreload.notifyThemeChanged(current);
        } catch (e) {}
      }.bind(this);
      if (EditorPreload.getGlobalUITheme) {
        EditorPreload.getGlobalUITheme().then(applyGlobalUITheme).catch(() => {});
      }
      if (EditorPreload.onGlobalUIThemeChanged) {
        EditorPreload.onGlobalUIThemeChanged(applyGlobalUITheme);
      }

      // 顶部工具栏高度（桌面设置 → UI 设置）：normal（默认）/ narrow。
      // 初始值在 index.jsx 渲染前已同步写入 <html>，这里只负责之后的变更。
      // 关键：scratch-blocks 只在 window 的 resize 事件里重新测量代码区
      // （inject.js 的 workspaceResizeHandler），改 CSS 不会触发它，
      // 画布会停留在旧尺寸、与容器错位。因此改完属性要补发一次 resize。
      // 这与 scratch-gui 自己在 blocks.jsx 里切换舞台尺寸时的做法一致。
      var applyToolbarHeight = function(height) {
        try {
          var next = height === 'narrow' ? 'narrow' : 'normal';
          var current = document.documentElement.getAttribute('data-toolbar-height');
          if (current === next) return;
          document.documentElement.setAttribute('data-toolbar-height', next);
          // 等一帧再触发，确保浏览器已按新高度完成布局，Blockly 量到的
          // 才是最终尺寸（getBoundingClientRect 会同步触发 reflow）。
          window.requestAnimationFrame(function() {
            window.dispatchEvent(new Event('resize'));
          });
        } catch (e) {}
      };
      if (EditorPreload.onToolbarHeightChanged) {
        EditorPreload.onToolbarHeightChanged(applyToolbarHeight);
      }

      // NeoWarp: 右键菜单毛玻璃效果（桌面设置 → UI 设置）。初始值已在
      // index.jsx 渲染前写入 <html>，这里只负责之后的变更；纯 CSS 开关，
      // 改属性即生效（下一次右键打开菜单时即为新样式）。
      if (EditorPreload.onContextMenuGlassChanged) {
        EditorPreload.onContextMenuGlassChanged(function (enabled) {
          try {
            document.documentElement.setAttribute('data-ctx-menu-glass', enabled ? 'on' : 'off');
          } catch (e) {}
        });
      }

      // NeoWarp: Windows 窗口样式（compact）：系统按钮并入顶栏时顶栏高度
      // 变为 36px 并保持窄档，<html> 的 data-compact-window-style 由
      // window-titlebar.js 在 React 渲染前就写好并处理广播；这里再兜底
      // 订阅一次，行为与 toolbar-height 相同（幂等：<html> 已是目标值时
      // 不重复发 resize）。属性存在与否代表本窗口是否启用了标题栏覆盖层。
      if (EditorPreload.onCompactWindowStyleChanged &&
          document.documentElement.hasAttribute('data-compact-window-style')) {
        EditorPreload.onCompactWindowStyleChanged(function (compact) {
          try {
            var next = compact === true ? 'compact' : 'normal';
            if (document.documentElement.getAttribute('data-compact-window-style') === next) {
              return;
            }
            document.documentElement.setAttribute('data-compact-window-style', next);
            window.requestAnimationFrame(function () {
              window.dispatchEvent(new Event('resize'));
            });
          } catch (e) {}
        });
      }

      // This component is re-mounted when the locale changes, but we only want to load
      // the initial project once.
      if (mountedOnce) {
        return;
      }
      mountedOnce = true;

      this.props.onLoadingStarted();
      (async () => {
        // Note that 0 is a valid ID and does mean there is a file open
        const id = await EditorPreload.getInitialFile();
        if (id === null) {
          this.props.onHasInitialProject(false, this.props.loadingState);
          this.props.onLoadingCompleted();
          // 没有初始文件：默认新工程由 GUI 异步加载（见 signalProjectLoadWhenReady），
          // 这里不能立刻发工程就绪信号
          this.signalProjectLoadWhenReady();
          return;
        }

        this.props.onHasInitialProject(true, this.props.loadingState);
        const fileInfo = await EditorPreload.getFile(id);

        let projectData = fileInfo.data;

        // Handle encrypted .npnp files
        if (fileInfo.isEncrypted) {
          let decrypted = false;
          while (!decrypted) {
            const password = await showPasswordDialog();
            if (!password) {
              // User cancelled - load default project instead
              this.props.onLoadingCompleted();
              this.props.onLoadedProject(this.props.loadingState, false);
              this.props.onHasInitialProject(false, this.props.loadingState);
              this.props.onRequestNewProject();
              // 取消后走默认新工程：与上面 id === null 分支一样等 GUI 加载完成
              this.signalProjectLoadWhenReady();
              return;
            }
            try {
              projectData = await EditorPreload.decryptNpnpFile(id, password);
              decrypted = true;
            } catch (e) {
              // Wrong password, show dialog again
              continue;
            }
          }
        }

        await this.props.vm.loadProject(projectData);
        // 初始工程真正载入 VM 后才通知主进程工程就绪：读工程 / 工具派发 /
        // 导出保存都等这个信号，否则 SOLO 会读到加载中的空工程
        notifyProjectLoadComplete();
        this.props.onLoadingCompleted();
        this.props.onLoadedProject(this.props.loadingState, true);

        const title = getDefaultProjectTitle(fileInfo.name);
        if (title) {
          this.setState({
            title
          });
        }

        if (fileInfo.type === 'file' && (fileInfo.name.endsWith('.sb3') || fileInfo.name.endsWith('.np1') || fileInfo.name.endsWith('.npnp'))) {
          this.props.onSetFileHandle(new WrappedFileHandle(id, fileInfo.name));
        }

        // Handle .viewsb3 view-only mode: lock to fullscreen stage
        if (fileInfo.isViewOnly) {
          this.props.onSetViewOnly(true);
          // Delay fullscreen slightly to ensure stage is rendered
          setTimeout(() => {
            this.props.onSetFullScreen(true);
          }, 100);
        }
      })().catch(error => {
        console.error(error);

        this.props.onShowErrorModal(error);
        this.props.onLoadingCompleted();
        this.props.onLoadedProject(this.props.loadingState, false);
        this.props.onHasInitialProject(false, this.props.loadingState);
        this.props.onRequestNewProject();
        // 加载失败也要放行，主进程等待方不能被卡住 60 秒；但要把失败告诉主进程：
        // VM 此后承载的是默认/空工程，主进程会拒绝保存和 AI 的修改，直到换成能加载的工程。
        // 可见的编辑器窗口里有报错弹窗；SOLO 的编辑器是隐藏的，没有这个信号就无人知晓。
        notifyProjectLoadComplete({
          failed: true,
          error: String((error && error.message) || error || 'Unknown error')
        });
      });

      // AI 相关监听（onAIToolCall / onRequestProjectJSON / onRequestSpriteLibrary
      // / onRequestTheme 等）已在上面全部注册：通知主进程可以安全派发工具调用。
      // 注意这只代表"监听器就绪"，工程是否加载完要看 project-load-complete
      // 信号。Web 端 shim 没有这个方法，按旧行为处理即可。
      if (typeof EditorPreload.sendAIListenersReady === 'function') {
        EditorPreload.sendAIListenersReady();
      }
    }

    // 默认新工程由 GUI（vm-manager-hoc）在 setProjectId 之后异步加载，
    // 这里拿不到直接回调：轮询等 VM 装载出目标后再发工程就绪信号。
    // 30 秒上限兜底，避免 GUI 内部异常时读工程/保存永远干等。
    signalProjectLoadWhenReady () {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        const vm = this.props.vm;
        const ready = !!(vm && vm.runtime && Array.isArray(vm.runtime.targets) && vm.runtime.targets.length > 0);
        if (ready || Date.now() - startedAt > 30000) {
          clearInterval(timer);
          notifyProjectLoadComplete();
        }
      }, 200);
    }
    componentDidUpdate (prevProps, prevState) {
      // NeoWarp AI：新建工程不沿用上一个工程的编号（默认工程是 JSON 加载，不会经过压缩包钩子）
      if (this.props.loadingState !== prevProps.loadingState &&
          (this.props.loadingState === LoadingState.FETCHING_NEW_DEFAULT ||
           this.props.loadingState === LoadingState.LOADING_VM_NEW_DEFAULT)) {
        setNeoWarpAIProjectId(null);
      }
      if (this.props.projectChanged !== prevProps.projectChanged) {
        EditorPreload.setChanged(this.props.projectChanged);
      }

      if (this.state.title !== prevState.title) {
        document.title = this.state.title;
      }

      if (this.props.fileHandle !== prevProps.fileHandle) {
        if (this.props.fileHandle) {
          EditorPreload.openedFile(this.props.fileHandle.id);
        } else {
          EditorPreload.closedFile();
        }
      }

      if (this.props.reduxUsername !== prevProps.reduxUsername) {
        localStorage.setItem(USERNAME_KEY, this.props.reduxUsername);
      }

      if (this.props.isFullScreen !== prevProps.isFullScreen) {
        EditorPreload.setIsFullScreen(this.props.isFullScreen);
      }

      // NeoWarp: 当新建项目加载完成时，自动添加标记了“自动添加到新项目”的扩展
      if (prevProps.loadingState === LoadingState.LOADING_VM_NEW_DEFAULT &&
          this.props.loadingState === LoadingState.SHOWING_WITHOUT_ID) {
        this.loadAutoAddExtensions();
      }
    }
    // NeoWarp: 加载标记了“自动添加到新项目”的我的扩展
    loadAutoAddExtensions () {
      const vm = this.props.vm;
      if (!vm || !vm.extensionManager || !vm.extensionManager.loadExtensionURL) return;
      const extensions = getAutoAddExtensions();
      if (!extensions.length) return;
      // 顺序加载，避免并发冲突；单个失败不影响其它
      extensions.reduce((promise, ext) => promise.then(() => {
        const url = ext.extensionURL;
        if (!url) return Promise.resolve();
        // 若扩展需要脱离沙盒运行，先信任它
        if (ext.unsandboxed) {
          manuallyTrustExtension(url);
        }
        return vm.extensionManager.loadExtensionURL(url).catch(e => {
          console.error('Auto-add extension failed:', ext.name, e);
        });
      }), Promise.resolve());
    }
    componentWillUnmount () {
      stopFrameStreaming();
      stopSoloStream();
      isStageDetached = false;
      if (this.props.vm.runtime && typeof this.props.vm.runtime.off === 'function') {
        this.props.vm.runtime.off('RUNTIME_DISPOSED', this.handleRuntimeDisposed);
      }
      if (this._flyoutFrostInterval) {
        clearInterval(this._flyoutFrostInterval);
        this._flyoutFrostInterval = null;
      }
      if (this._codeAreaBackgroundObserver) {
        this._codeAreaBackgroundObserver.disconnect();
        this._codeAreaBackgroundObserver = null;
      }
      if (this._stageAreaBackgroundObserver) {
        this._stageAreaBackgroundObserver.disconnect();
        this._stageAreaBackgroundObserver = null;
      }
      if (this._codeAreaBackgroundTimeouts) {
        this._codeAreaBackgroundTimeouts.forEach(id => clearTimeout(id));
        this._codeAreaBackgroundTimeouts = [];
      }
      if (this._stageAreaBackgroundTimeouts) {
        this._stageAreaBackgroundTimeouts.forEach(id => clearTimeout(id));
        this._stageAreaBackgroundTimeouts = [];
      }
      if (this._collabWorkspaceRefreshTimer) {
        clearTimeout(this._collabWorkspaceRefreshTimer);
        this._collabWorkspaceRefreshTimer = null;
      }
      if (this._collabLoadCooldown) {
        clearTimeout(this._collabLoadCooldown);
        this._collabLoadCooldown = null;
      }
      if (this._collabSyncTimer) {
        clearTimeout(this._collabSyncTimer);
        this._collabSyncTimer = null;
      }
    }
    setupFlyoutFrostedGlass () {
      const injectionDiv = document.querySelector('.injectionDiv');
      if (!injectionDiv) return;

      const existing = injectionDiv.querySelector('#neowarp-flyout-frost');
      if (existing) existing.remove();

      const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const bgColor = isDark ? 'rgba(17, 17, 17, 0.35)' : 'rgba(255, 255, 255, 0.35)';

      const frostDiv = document.createElement('div');
      frostDiv.id = 'neowarp-flyout-frost';
      frostDiv.style.cssText = `
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        backdrop-filter: blur(12px) saturate(1.5);
        -webkit-backdrop-filter: blur(12px) saturate(1.5);
        background: ${bgColor};
        z-index: 2;
        pointer-events: none;
        display: none;
      `;
      injectionDiv.appendChild(frostDiv);

      const toggleFrost = () => {
        const flyout = document.querySelector('.blocklyFlyout');
        if (!flyout) {
          frostDiv.style.display = 'none';
          return;
        }
        let visible = false;
        if (flyout.style.display !== 'none') {
          const bg = flyout.querySelector('.blocklyFlyoutBackground');
          if (bg) {
            try {
              if (bg.getAttribute('width') && parseFloat(bg.getAttribute('width')) > 0) {
                visible = true;
              }
            } catch (e) {
              visible = true;
            }
          } else {
            visible = true;
          }
        }
        frostDiv.style.display = visible ? 'block' : 'none';
      };

      toggleFrost();
      this._flyoutFrostInterval = setInterval(toggleFrost, 300);

      const flyoutEl = document.querySelector('.blocklyFlyout');
      if (flyoutEl) {
        const observer = new MutationObserver(toggleFrost);
        observer.observe(flyoutEl, { attributes: true, childList: true, subtree: true });
      }
    }
    // NeoWarp: Build the payload for one collaboration broadcast. Two tiers:
    // - fast path (ordinary edits): a plain project JSON snapshot — no zip,
    //   no base64, no IPC of megabytes. Valid when every referenced asset has
    //   already traveled to the room (asset fingerprint) and the change can
    //   still be applied incrementally by peers (stage/global fields
    //   unchanged since the last payload).
    // - slow path (asset changes, session start, join requests): the full sb3
    //   archive; it also refreshes the fingerprint so later edits go fast.
    buildCollabProjectPayload (force) {
      const vm = this.props.vm;
      return Promise.resolve()
        .then(() => vm.toJSON())
        .then((projectJSON) => {
          let parsed = null;
          let jsonIds = null;
          try {
            parsed = JSON.parse(projectJSON);
          } catch (e) {
            parsed = null;
          }
          if (parsed) jsonIds = collabCollectAssetIds(parsed);
          const fingerprint = this._collabAssetFingerprint;
          if (!force && jsonIds &&
              collabAssetIdsCovered(fingerprint, jsonIds) &&
              collabStageCompatibleForJSON(this._collabLastSentProject, parsed)) {
            this._collabLastSentProject = parsed;
            return {format: COLLAB_JSON_FORMAT, data: projectJSON};
          }
          return Promise.resolve(vm.saveProjectSb3('arraybuffer'))
            .then((sb3) => {
              // The archive embeds every asset this snapshot references, so
              // what was just sent doubles as the new room fingerprint.
              this._collabAssetFingerprint =
                collabMergeAssetIds(this._collabAssetFingerprint, jsonIds);
              this._collabLastSentProject = parsed;
              return {format: COLLAB_PROJECT_FORMAT, data: arrayBufferToBase64(sb3)};
            });
        })
        .catch((error) => {
          // Fall back to bare JSON: syncing the code without assets still
          // beats not syncing at all.
          console.error('Collab: failed to build sb3 payload, falling back to JSON', error);
          return vm.toJSON();
        });
    }

    // Decode a collaboration payload into what vm.loadProject accepts. Peers
    // send {format:'sb3', data:<base64>} (assets travel along) or
    // {format:'json', data:<snapshot>} (assets resolve locally); a bare JSON
    // project (older peer, or the sb3 fallback) is still accepted.
    parseCollabProject (raw) {
      let project = raw;
      if (typeof project === 'string') {
        project = JSON.parse(project);
      }
      if (project && typeof project === 'object') {
        if (project.format === COLLAB_PROJECT_FORMAT && project.data) {
          return base64ToArrayBuffer(project.data);
        }
        if (project.format === COLLAB_JSON_FORMAT && project.data) {
          // Plain snapshot: no archive bytes. Assets are resolved from what
          // this editor already loaded (see collabBuildLocalAssetZip); the
          // sender only omits them when the room fingerprint covers them.
          if (typeof project.data === 'string') return JSON.parse(project.data);
          return project.data;
        }
      }
      return project;
    }

    // Build a zip-like shim over every asset currently loaded in this editor
    // (costumes, backdrops and sounds of all targets). sb3.deserialize looks
    // up entries by "<md5>.<ext>" and reads them as uint8array — plain JSON
    // snapshots resolve their assets through this shim instead of archive
    // bytes that do not exist on this side.
    collabBuildLocalAssetZip () {
      const runtime = this.props.vm.runtime;
      const assets = new Map();
      const collect = list => {
        for (const item of (list || [])) {
          if (item && item.asset && item.asset.assetId && item.asset.data) {
            assets.set(item.asset.assetId, item.asset);
          }
        }
      };
      for (const target of runtime.targets || []) {
        if (!target || !target.sprite) continue;
        collect(target.sprite.costumes);
        collect(target.sprite.sounds);
      }
      return {
        file (name) {
          if (typeof name !== 'string') return null;
          const dot = name.lastIndexOf('.');
          const id = dot > 0 ? name.slice(0, dot) : name;
          const asset = assets.get(id);
          if (!asset) return null;
          return {
            async (type) {
              const data = asset.data;
              if (type === 'uint8array') {
                return data instanceof Uint8Array ? data : new Uint8Array(data);
              }
              if (type === 'arraybuffer') {
                const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
                return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
              }
              return data;
            }
          };
        }
      };
    }

    // NeoWarp: Apply a project state received from a collaborator.
    // Structural changes are applied incrementally (per sprite, in place) so
    // peers no longer reload the whole project on every edit; stage-level or
    // global changes fall back to a full reload. Applications are chained so
    // overlapping remote updates land in arrival order.
    applyCollabProjectUpdate (data) {
      this._collabApplyChain = (this._collabApplyChain || Promise.resolve())
        .then(() => this.collabApplyProjectUpdateInner(data))
        .catch(error => {
          console.error('Collab: failed to apply remote project update', error);
        });
    }

    // Decode a received payload into {raw, projectJSON, zip}: raw is what
    // vm.loadProject accepts (sb3 ArrayBuffer or bare JSON), projectJSON/zip
    // power the incremental diff.
    collabReadPayload (project) {
      return Promise.resolve()
        .then(() => {
          const raw = this.parseCollabProject(project);
          if (raw instanceof ArrayBuffer) {
            return JSZip.loadAsync(raw).then(zip =>
              zip.file('project.json').async('string').then(text => ({
                raw,
                projectJSON: JSON.parse(text),
                zip
              }))
            );
          }
          const projectJSON = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return {raw, projectJSON, zip: null};
        })
        .catch(error => {
          console.error('Collab: failed to decode project payload', error);
          return null;
        });
    }

    // 第二道权限防线：服务端已经按权威工程校验过一次，真正写入本机 VM 之前
    // 再按本地工程核对一遍（也能覆盖两端 zip 解析结果不一致的极端情况）。
    // 主机广播不带 from，视为权威状态，不做过滤。
    collabCheckRemotePermissions (projectJSON, localJSON) {
      if (!localJSON) return null; // VM 尚未就绪：以服务端判定为准
      const collabState = this.state.collaborationState;
      const decision = evaluateProjectUpdate({
        previous: localJSON,
        next: projectJSON,
        permissions: collabState ? collabState.permissions : null
      });
      return decision.allowed ? null : decision;
    }

    // Compute how to apply a remote project: a full reload, or a list of
    // per-sprite operations applied in place.
    collabBuildApplyPlan (projectJSON, zip, localJSON) {
      const vm = this.props.vm;
      const localState = localJSON || JSON.parse(vm.toJSON());
      const remoteStage = (projectJSON.targets || []).find(target => target.isStage);
      const localStage = (localState.targets || []).find(target => target.isStage);
      if (!remoteStage || !localStage) return {fullLoad: true};

      const stringify = value => collabStableStringify(value);
      // Monitor differences are applied in place through the runtime monitor
      // API; deliberately NOT a full reload (the most frequent source of
      // whole-project flicker: variable creation, monitor drags, checks)
      const monitorChanges = collabMonitorChanges(localState.monitors, projectJSON.monitors);
      if (stringify(projectJSON.extensionURLs || null) !== stringify(localState.extensionURLs || null) ||
          stringify(projectJSON.customFonts || null) !== stringify(localState.customFonts || null) ||
          stringify(projectJSON.extensionStorage || null) !== stringify(localState.extensionStorage || null)) {
        return {fullLoad: true};
      }

      const stageChanges = collabStageChanges(localStage, remoteStage);
      if (stageChanges === null) return {fullLoad: true};

      const remoteSprites = (projectJSON.targets || []).filter(target => !target.isStage);
      const localTargets = vm.runtime.targets.filter(target => target.isSprite && target.isSprite());
      const localTargetByName = new Map(localTargets.map(target => [target.getName(), target]));
      const localJsonByName = new Map((localState.targets || [])
        .filter(target => !target.isStage)
        .map(target => [target.name, target]));
      const remoteNames = new Set(remoteSprites.map(target => target.name));

      const ops = [];
      for (const sprite of remoteSprites) {
        const localTarget = localTargetByName.get(sprite.name);
        if (!localTarget) {
          ops.push({op: 'add', sprite, zip});
          continue;
        }
        const localSprite = localJsonByName.get(sprite.name);
        if (!localSprite || collabSpritesEqual(localSprite, sprite)) continue;
        if (collabSpriteRuntimePropsOnly(localSprite, sprite)) {
          ops.push({op: 'props', target: localTarget, sprite});
        } else {
          ops.push({op: 'replace', target: localTarget, sprite, zip});
        }
      }
      for (const target of localTargets) {
        if (!remoteNames.has(target.getName())) ops.push({op: 'delete', target});
      }

      const desiredOrder = remoteSprites.map(target => target.name);
      const currentOrder = localTargets.map(target => target.getName());
      const structural = ops.some(op => op.op === 'add' || op.op === 'delete');
      const orderDiffers = currentOrder.length === desiredOrder.length &&
        currentOrder.some((name, index) => name !== desiredOrder[index]);
      if (structural || orderDiffers) ops.push({op: 'reorder', desiredOrder});

      if (ops.length === 0 && stageChanges.additions.length === 0 && stageChanges.deletions.length === 0 &&
          monitorChanges.additions.length === 0 && monitorChanges.updates.length === 0 &&
          monitorChanges.deletions.length === 0) {
        return {noop: true};
      }
      return {ops, stageChanges, monitorChanges};
    }

    async collabApplyProjectUpdateInner (data) {
      const decoded = await this.collabReadPayload(data.project);
      if (!decoded) return;
      const {raw, projectJSON, zip} = decoded;

      // 来自参与者的更新（带 from）在写入本机 VM 之前按本地工程再校验一次
      // 权限；主机广播不带 from，直接应用。
      let localJSON = null;
      if (data && typeof data.from === 'string' && data.from) {
        try {
          localJSON = JSON.parse(this.props.vm.toJSON());
        } catch (error) {
          localJSON = null;
        }
        const denial = this.collabCheckRemotePermissions(projectJSON, localJSON);
        if (denial) {
          console.warn('Collab: rejected remote project update', denial.reason, denial.message);
          return;
        }
      }

      // An sb3 archive that made it here delivers the room's assets: remember
      // them so later plain JSON updates resolve locally. Plain JSON payloads
      // carry no assets and never change the fingerprint.
      if (zip) {
        const arrived = collabCollectAssetIds(projectJSON);
        if (arrived) {
          this._collabAssetFingerprint =
            collabMergeAssetIds(this._collabAssetFingerprint, arrived);
        }
      }

      let plan = null;
      try {
        plan = this.collabBuildApplyPlan(projectJSON, zip, localJSON);
      } catch (error) {
        console.error('Collab: incremental diff failed, falling back to reload', error);
      }
      if (plan && !plan.fullLoad && !zip) {
        // Plain JSON snapshot: the deserializer gets assets through a shim
        // over everything this editor has already loaded (guaranteed by the
        // room fingerprint), instead of archive bytes that don't exist here.
        const localZip = this.collabBuildLocalAssetZip();
        for (const op of plan.ops || []) {
          if (op.op === 'add' || op.op === 'replace') op.zip = localZip;
        }
      }
      if (plan && !plan.fullLoad) {
        if (plan.noop) return; // identical state: no churn, no echo
        // A previous apply's cooldown must not fire mid-apply and drop the
        // echo guard this apply is about to install
        if (this._collabLoadCooldown) {
          clearTimeout(this._collabLoadCooldown);
          this._collabLoadCooldown = null;
        }
        // Swallow PROJECT_CHANGED events our own apply triggers, so the
        // refreshed state does not echo back to the sender
        this._collabLoadingProject = true;
        if (this._collabSyncTimer) {
          // A debounced send was scheduled for genuine local changes: don't
          // drop them, re-broadcast once the apply has settled
          this._collabMissedLocalChange = true;
          clearTimeout(this._collabSyncTimer);
          this._collabSyncTimer = null;
        }
        this._collabApplyingRemote = true;
        let applyFailed = false;
        try {
          await this.collabApplyPlan(plan);
        } catch (error) {
          console.error('Collab: incremental apply failed, falling back to reload', error);
          applyFailed = true;
        }
        this._collabApplyingRemote = false;
        if (applyFailed) {
          this._collabLoadingProject = false;
          this.collabFullLoad(raw);
          return;
        }
        this._collabLoadCooldown = setTimeout(() => {
          this._collabLoadCooldown = null;
          this._collabLoadingProject = false;
          if (this._collabMissedLocalChange) {
            // Local edits that were swallowed while this remote update was
            // being applied must still reach the room
            this._collabMissedLocalChange = false;
            this._collabBroadcastProject();
          }
          const pending = this._collabPendingProject;
          if (pending) {
            this._collabPendingProject = null;
            this.applyCollabProjectUpdate(pending);
          }
        }, 300);
        return;
      }
      if (!zip) {
        // Bare JSON full reload: assets cannot travel in this payload, so
        // anything the fingerprint missed will load as gray placeholders.
        console.warn('Collab: full reload needed on a plain JSON payload; assets may be incomplete');
      }
      this.collabFullLoad(raw);
    }

    collabApplyPlan (plan) {
      const vm = this.props.vm;
      const editingTargetBefore = vm.editingTarget;
      const stage = vm.runtime.getTargetForStage();
      // At runtime ALL stage data (scalars, lists, broadcasts) lives in
      // stage.variables; the variables/lists/broadcasts split only exists in
      // serialized project JSON
      for (const {id, name, type, isCloud} of plan.stageChanges.additions) {
        if (!Object.prototype.hasOwnProperty.call(stage.variables, id)) {
          stage.createVariable(id, name, type, isCloud);
        }
      }
      for (const {id} of plan.stageChanges.deletions) {
        if (Object.prototype.hasOwnProperty.call(stage.variables, id)) {
          delete stage.variables[id];
        }
      }
      if (plan.stageChanges.deletions.length > 0) {
        // Recreate any variable a local block still references (the peer was
        // guaranteed to have no references, but this editor might)
        for (const target of vm.runtime.targets) {
          target.fixUpVariableReferences();
        }
      }
      // Deletions and property merges run synchronously first; add/replace
      // deserialize assets and run sequentially to keep ordering deterministic.
      // Stamping whether an op touched the editing target must happen HERE:
      // collabReplaceSprite/collabDeleteSprite swap in new target objects (and
      // possibly a new editing target), so the identity captured in the plan
      // would no longer match vm.editingTarget afterwards.
      for (const op of plan.ops) {
        if (op.op === 'props') {
          this.collabApplyRuntimeProps(op.target, op.sprite);
        } else if (op.op === 'delete') {
          op.hadEditingTarget = op.target === vm.editingTarget;
          this.collabDeleteSprite(op.target);
        } else if (op.op === 'replace') {
          op.hadEditingTarget = op.target === vm.editingTarget;
        }
      }
      const asyncOps = plan.ops.filter(op => op.op === 'replace' || op.op === 'add');
      return asyncOps.reduce((chain, op) => chain.then(() => {
        const work = op.op === 'replace'
          ? this.collabReplaceSprite(op.target, op.sprite, op.zip)
          : this.collabAddSprite(op.sprite, op.zip);
        return work.catch(error => {
          // One broken sprite must not block the rest of the update
          console.error(`Collab: failed to apply sprite ${op.sprite.name}`, error);
        });
      }), Promise.resolve())
        .then(() => {
          const reorder = plan.ops.find(op => op.op === 'reorder');
          if (reorder) this.collabApplyReorder(reorder.desiredOrder);
          // Monitors are applied last; their params may reference variables
          // and sprites created by the ops above
          this.collabApplyMonitorChanges(plan.monitorChanges);
          vm.emitTargetsUpdate(false /* no project change echo */);
          // Rebuilding the workspace clears and reloads the whole canvas, so
          // it is visible churn: do it only when the code view actually
          // changed (the editing target was replaced or deleted, or global
          // variables/broadcasts changed and must show up in the palette),
          // and defer it while the user is interacting with the workspace
          const editingTouched = plan.ops.some(op => op.hadEditingTarget === true);
          const editingChanged = vm.editingTarget !== editingTargetBefore;
          const stageVariablesChanged = plan.stageChanges.additions.length > 0 ||
            plan.stageChanges.deletions.length > 0;
          if (editingTouched || editingChanged || stageVariablesChanged) {
            this.collabRequestWorkspaceRefresh();
          }
          if (vm.editingTarget) vm.runtime.setEditingTarget(vm.editingTarget);
        });
    }

    // Apply monitor differences in place through the runtime's public monitor
    // API (add/update/remove). Never merges the serialized placeholder value
    // over the live one for updates; the monitored blocks keep updating it.
    collabApplyMonitorChanges (monitorChanges) {
      if (!monitorChanges) return;
      const runtime = this.props.vm.runtime;
      for (const id of monitorChanges.deletions) {
        runtime.requestRemoveMonitor(id);
      }
      for (const record of monitorChanges.updates) {
        const delta = {...record};
        delete delta.value;
        runtime.requestAddMonitor(delta);
      }
      for (const record of monitorChanges.additions) {
        runtime.requestAddMonitor(record);
      }
      // The runtime step loop emits MONITORS_UPDATE whenever the monitor
      // state flagged itself dirty. Flush immediately when the frame loop is
      // stopped (the collab/pause feature freezes it), so the monitors still
      // refresh in place; otherwise the next frame carries the update.
      const monitorState = runtime._monitorState;
      if (monitorState && monitorState.dirty && runtime.frameLoop &&
          runtime.frameLoop.running === false) {
        monitorState.dirty = false;
        runtime.emit(Runtime.MONITORS_UPDATE, monitorState.shallowClone());
      }
    }

    // Schedule an in-place rebuild of the script workspace (the editor's code
    // view) after remote changes landed in the VM. The rebuild clears and
    // reloads the canvas, so it is batched and postponed until the user is
    // done interacting (dragging blocks, editing a field); without this,
    // every peer edit would visibly flash the workspace mid-drag.
    collabRequestWorkspaceRefresh () {
      if (this._collabWorkspaceRefreshTimer) return;
      this._collabWorkspaceRefreshAttempts = 0;
      this._collabWorkspaceRefreshTimer = setTimeout(() => this.collabFlushWorkspaceRefresh(), 150);
    }

    collabFlushWorkspaceRefresh () {
      this._collabWorkspaceRefreshTimer = null;
      // Deduplicate refreshes that were queued right after one already ran
      if (Date.now() - (this._collabLastWorkspaceRefresh || 0) < 150) {
        this.collabRequestWorkspaceRefresh();
        return;
      }
      if (this.collabWorkspaceRefreshIsBusy() && this._collabWorkspaceRefreshAttempts < 20) {
        // The user is mid-gesture: retry shortly until they go idle, giving
        // up after ~5s so an update can never be stuck indefinitely
        this._collabWorkspaceRefreshAttempts++;
        this.collabRequestWorkspaceRefresh();
        return;
      }
      const vm = this.props.vm;
      this._collabLastWorkspaceRefresh = Date.now();
      if (vm) vm.emitWorkspaceUpdate();
    }

    collabWorkspaceRefreshIsBusy () {
      try {
        const workspace = AddonHooks.blocklyWorkspace;
        if (!workspace) return false;
        if (workspace.currentGesture_) return true;
        const active = document.activeElement;
        if (active && active.classList && active.classList.contains('blocklyHtmlInput')) return true;
      } catch (error) {
        // Anything failing here simply means "not busy"
      }
      return false;
    }

    // Merge position/pose-only changes onto the live target: no rebuild, so
    // running scripts and editor state are untouched.
    collabApplyRuntimeProps (target, sprite) {
      target.setXY(sprite.x, sprite.y);
      if (typeof sprite.direction === 'number') target.setDirection(sprite.direction);
      if (typeof sprite.size === 'number') target.setSize(sprite.size);
      target.setVisible(sprite.visible !== false);
      target.setDraggable(sprite.draggable === true);
      if (typeof sprite.volume === 'number') target.volume = sprite.volume;
      if (sprite.rotationStyle) target.rotationStyle = sprite.rotationStyle;
      if (typeof sprite.currentCostume === 'number' && target.sprite.costumes.length > 0) {
        target.currentCostume = Math.max(0, Math.min(
          sprite.currentCostume, target.sprite.costumes.length - 1));
      }
      target.updateAllDrawableProperties();
    }

    // Remove a sprite remotely deleted by a peer (same steps as
    // vm.deleteSprite, minus the undo export).
    collabDeleteSprite (target) {
      const vm = this.props.vm;
      if (!target || !target.isSprite || !target.isSprite()) return;
      const index = vm.runtime.targets.indexOf(target);
      const wasEditing = vm.editingTarget === target;
      target.deleteMonitors();
      for (const clone of target.sprite.clones.slice()) {
        vm.runtime.stopForTarget(clone);
        vm.runtime.disposeTarget(clone);
      }
      if (wasEditing) {
        const next = vm.runtime.targets[Math.min(index, vm.runtime.targets.length - 1)];
        if (next) {
          // Mirror vm.setEditingTarget WITHOUT its immediate
          // emitWorkspaceUpdate: the deferred refresh scheduled by
          // collabApplyPlan rebuilds the (possibly stale) workspace once
          vm.editingTarget = next;
          vm.emitTargetsUpdate(false);
          vm.runtime.setEditingTarget(next);
        }
      }
    }

    // Install a sprite a peer added. Unlike vm.addSprite, the user's current
    // editing target is not changed.
    collabAddSprite (spriteJson, zip) {
      const vm = this.props.vm;
      const savedOrigin = vm.runtime.origin;
      return sb3.deserialize(spriteJson, vm.runtime, zip, true)
        .then(({targets, extensions}) =>
          vm._loadExtensions(extensions.extensionIDs, extensions.extensionURLs).then(() => targets[0]))
        .then(newTarget => {
          vm.runtime.origin = savedOrigin;
          if (!newTarget) return;
          vm.runtime.targets.push(newTarget);
          vm.runtime.executableTargets = vm.runtime.targets.slice();
          newTarget.updateAllDrawableProperties();
          newTarget.fixUpVariableReferences();
        });
    }

    // Rebuild a sprite a peer edited, in place: the new target takes over the
    // old one's id (so monitors and cross-sprite references keep working), its
    // position in the sprite pane and its stacking order on the stage. Scripts
    // on all OTHER sprites keep running, and the editing target stays put.
    collabReplaceSprite (oldTarget, spriteJson, zip) {
      const vm = this.props.vm;
      const savedOrigin = vm.runtime.origin;
      return sb3.deserialize(spriteJson, vm.runtime, zip, true)
        .then(({targets, extensions}) =>
          vm._loadExtensions(extensions.extensionIDs, extensions.extensionURLs).then(() => targets[0]))
        .then(newTarget => {
          vm.runtime.origin = savedOrigin;
          if (!newTarget) return;
          const wasEditing = vm.editingTarget === oldTarget;
          const oldId = oldTarget.id;
          const oldIndex = vm.runtime.targets.indexOf(oldTarget);
          const oldDrawableOrder = oldTarget.drawableID !== null && vm.renderer
            ? vm.renderer.getDrawableOrder(oldTarget.drawableID)
            : null;
          // Tear down the old sprite: stop its scripts and clones, free its
          // drawable. disposeTarget also removes it from runtime.targets.
          for (const clone of oldTarget.sprite.clones.slice()) {
            vm.runtime.stopForTarget(clone);
            vm.runtime.disposeTarget(clone);
          }
          newTarget.id = oldId;
          vm.runtime.targets.splice(Math.min(oldIndex, vm.runtime.targets.length), 0, newTarget);
          vm.runtime.executableTargets = vm.runtime.targets.slice();
          newTarget.updateAllDrawableProperties();
          newTarget.fixUpVariableReferences();
          // The new drawable is created on top; restore the old stacking
          if (oldDrawableOrder !== null && newTarget.drawableID !== null && vm.renderer) {
            vm.renderer.setDrawableOrder(
              newTarget.drawableID, oldDrawableOrder, StageLayering.SPRITE_LAYER, false);
          }
          if (wasEditing) vm.editingTarget = newTarget;
        });
    }

    // Align the sprite pane order with the remote project (best effort).
    collabApplyReorder (desiredOrder) {
      const vm = this.props.vm;
      for (let i = 0; i < desiredOrder.length; i++) {
        const index = vm.runtime.targets.findIndex((target, idx) =>
          idx > 0 && target.isSprite && target.isSprite() && target.getName() === desiredOrder[i]);
        if (index === -1) return;
        if (index !== i + 1) vm.reorderTarget(index, i + 1);
      }
    }

    // Full project reload — kept for stage-level and global changes that the
    // incremental path cannot express (backdrops, stage code, extension
    // changes…). The cooldown afterwards swallows PROJECT_CHANGED events
    // that fire after deserialization, so the reloaded state doesn't echo
    // back out.
    collabFullLoad (project) {
      const vm = this.props.vm;
      const previousName = vm.editingTarget ? vm.editingTarget.getName() : null;
      this._collabLoadingProject = true;
      this._collabApplyingRemote = true;
      // The incoming remote state supersedes any broadcast still pending:
      // those local changes get re-broadcast once the cooldown ends
      if (this._collabSyncTimer) {
        this._collabMissedLocalChange = true;
        clearTimeout(this._collabSyncTimer);
        this._collabSyncTimer = null;
      }
      // 协作整包重载沿用本机工程编号，不被对方压缩包里的 NeoWarpAI 编号覆盖
      vm.__neowarpAISuppressProjectIdFromArchive = true;
      vm.loadProject(project).then(() => {
        vm.__neowarpAISuppressProjectIdFromArchive = false;
        this._collabApplyingRemote = false;
        // Keep the user on the sprite they were editing before the reload
        if (previousName) {
          const match = vm.runtime.targets.find(target =>
            target.getName && target.getName() === previousName);
          if (match && vm.editingTarget !== match) vm.setEditingTarget(match.id);
        }
        this._collabLoadCooldown = setTimeout(() => {
          this._collabLoadCooldown = null;
          this._collabLoadingProject = false;
          if (this._collabMissedLocalChange) {
            this._collabMissedLocalChange = false;
            this._collabBroadcastProject();
          }
          const pending = this._collabPendingProject;
          if (pending) {
            this._collabPendingProject = null;
            this.applyCollabProjectUpdate(pending);
          }
        }, 1200);
      }).catch(() => {
        vm.__neowarpAISuppressProjectIdFromArchive = false;
        this._collabApplyingRemote = false;
        this._collabLoadingProject = false;
      });
    }

    // 注意：这里的包装只拦本机 UI 的调用（给用户即时提示），不是安全边界。
    // 参与者可以绕过 UI 直接发 project-update，真正的强制在协作服务端的
    // 语义校验（collaboration-project-policy）与 collabCheckRemotePermissions。
    wrapVMWithPermissions () {
      const vm = this.props.vm;
      if (!vm) return;

      const collabState = this.state.collaborationState;
      const isParticipant = collabState && collabState.isCollaborating && collabState.role === 'participant';

      // Only wrap once
      if (!this._vmWrapped) {
        this._originalDeleteSprite = vm.deleteSprite.bind(vm);
        if (vm.extensionManager) {
          this._originalLoadExtensionURL = vm.extensionManager.loadExtensionURL
            ? vm.extensionManager.loadExtensionURL.bind(vm.extensionManager)
            : null;
        }
        this._vmWrapped = true;
      }

      const self = this;

      // Wrap deleteSprite
      vm.deleteSprite = function (...args) {
        if (isParticipant) {
          const perms = collabState.permissions || {};
          if (perms.allowDeleteSprite === false) {
            alert('无权限执行此操作');
            return;
          }
        }
        return self._originalDeleteSprite(...args);
      };

      // Wrap extensionManager.loadExtensionURL
      if (vm.extensionManager && this._originalLoadExtensionURL) {
        vm.extensionManager.loadExtensionURL = function (...args) {
          if (isParticipant) {
            const perms = collabState.permissions || {};
            if (perms.allowAddExtension === false) {
              alert('无权限执行此操作');
              return Promise.reject(new Error('Permission denied: add extension'));
            }
          }
          return self._originalLoadExtensionURL(...args);
        };
      }
    }

    handleUpdateProjectTitle (newTitle) {
      this.setState({
        title: newTitle
      });
    }
    /**
     * 接续前的强制保存：把当前工程写回关联文件（没有关联文件时走另存为）。
     * 与菜单栏「保存到电脑」同一套落盘通道（WrappedFileHandle → 主进程原子写），
     * 区别只是这里直接用整包 arraybuffer，省掉流式管道。
     * @returns {Promise<{success: boolean, cancelled?: boolean, readOnly?: boolean, error?: string, name?: string}>}
     */
    async saveProjectForHandoff () {
      if (this.props.isViewOnly) {
        // 只读工程没有可保存的内容，直接放行
        return {success: true, readOnly: true};
      }
      let handle = this.props.fileHandle;
      if (!handle) {
        const suggested = `${(this.state.title || 'project').substring(0, 100)}.sb3`;
        const picked = await EditorPreload.showSaveFilePicker(suggested);
        if (!picked) {
          return {success: false, cancelled: true};
        }
        handle = new WrappedFileHandle(picked.id, picked.name);
      }
      // .np1 是未压缩工程，必须按 np1 序列化，否则写进去的是 sb3 内容
      const isNp1 = handle.name && handle.name.toLowerCase().endsWith('.np1');
      const buffer = isNp1 ?
        await this.props.vm.saveProjectNp1('arraybuffer') :
        await this.props.vm.saveProjectSb3('arraybuffer');
      const writable = await handle.createWritable();
      await writable.write(new Uint8Array(buffer));
      await writable.close();
      if (this.props.fileHandle !== handle) {
        this.props.onSetFileHandle(handle);
        const title = String(handle.name || '').replace(/\.[^.]+$/, '');
        if (title) this.handleUpdateProjectTitle(title);
      }
      this.props.onProjectUnchanged();
      return {success: true, name: handle.name};
    }
    handleRuntimeDisposed () {
      if (typeof EditorPreload !== 'undefined' && EditorPreload.dropPermissions) {
        EditorPreload.dropPermissions();
      }
    }
    async handleClickEncryptedSave () {
      const result = await showEncryptedSaveDialog(this.state.title);
      if (!result) return;

      try {
        const sb3Data = await this.props.vm.saveProjectSb3('arraybuffer');
        const saveResult = await EditorPreload.showEncryptedSaveFilePicker(result.title);
        if (!saveResult) return;

        await EditorPreload.encryptAndSave(saveResult.id, sb3Data, result.password);
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        console.error('Encrypted save failed:', e);
      }
    }
    async handleSaveAsViewsb3 () {
      try {
        const sb3Data = await this.props.vm.saveProjectSb3('arraybuffer');
        const title = this.state.title || 'project';
        const saveResult = await EditorPreload.showViewsb3SaveFilePicker(title);
        if (!saveResult) return;

        await EditorPreload.encryptAndSaveViewsb3(saveResult.id, sb3Data);
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        console.error('View-only save failed:', e);
      }
    }
    applyCodeAreaBackground (backgroundImage) {
        this._codeAreaBackgroundImage = backgroundImage;

        // Clear pending timeouts
        if (this._codeAreaBackgroundTimeouts) {
            this._codeAreaBackgroundTimeouts.forEach(id => clearTimeout(id));
        }
        this._codeAreaBackgroundTimeouts = [];

        // Clear existing observer
        if (this._codeAreaBackgroundObserver) {
            this._codeAreaBackgroundObserver.disconnect();
            this._codeAreaBackgroundObserver = null;
        }

        this._isApplyingCodeBackground = false;

        const applyBackground = () => {
            this._isApplyingCodeBackground = true;

            const injectionDiv = document.querySelector('.injectionDiv');
            if (injectionDiv) {
                if (this._codeAreaBackgroundImage) {
                    injectionDiv.style.backgroundImage = `url(${this._codeAreaBackgroundImage})`;
                    injectionDiv.style.backgroundSize = 'cover';
                    injectionDiv.style.backgroundPosition = 'center';
                    injectionDiv.style.backgroundRepeat = 'no-repeat';
                    injectionDiv.style.backgroundColor = 'transparent';
                    injectionDiv.setAttribute('data-custom-background', 'true');
                } else {
                    injectionDiv.style.backgroundImage = '';
                    injectionDiv.style.backgroundSize = '';
                    injectionDiv.style.backgroundPosition = '';
                    injectionDiv.style.backgroundRepeat = '';
                    injectionDiv.style.backgroundColor = '';
                    injectionDiv.removeAttribute('data-custom-background');
                }
            }
            const blocklySvg = injectionDiv ? injectionDiv.querySelector('.blocklySvg') : document.querySelector('.blocklySvg');
            if (blocklySvg) {
                if (this._codeAreaBackgroundImage) {
                    blocklySvg.style.backgroundColor = 'transparent';
                } else {
                    blocklySvg.style.backgroundColor = '';
                }
            }

            // Reset flag after current frame so observer can catch future external changes
            requestAnimationFrame(() => {
                this._isApplyingCodeBackground = false;
            });
        };

        applyBackground();

        // Use MutationObserver to immediately restore background when overridden by Blockly/React
        if (backgroundImage) {
            const setupObserver = () => {
                const injectionDiv = document.querySelector('.injectionDiv');
                if (!injectionDiv) return false;

                this._codeAreaBackgroundObserver = new MutationObserver(() => {
                    if (this._isApplyingCodeBackground) return;
                    if (!this._codeAreaBackgroundImage) return;

                    const div = document.querySelector('.injectionDiv');
                    if (div && div.getAttribute('data-custom-background') !== 'true') {
                        applyBackground();
                    }
                });

                this._codeAreaBackgroundObserver.observe(injectionDiv, {
                    attributes: true,
                    subtree: true,
                    attributeFilter: ['style']
                });
                return true;
            };

            // Try to set up observer immediately; if element doesn't exist yet, retry once
            if (!setupObserver()) {
                const retryId = setTimeout(() => {
                    if (!this._codeAreaBackgroundObserver) {
                        setupObserver();
                    }
                }, 500);
                this._codeAreaBackgroundTimeouts.push(retryId);
            }
        }
    }
    applyStageAreaBackground (backgroundImage) {
        this._stageAreaBackgroundImage = backgroundImage;

        // Clear pending timeouts
        if (this._stageAreaBackgroundTimeouts) {
            this._stageAreaBackgroundTimeouts.forEach(id => clearTimeout(id));
        }
        this._stageAreaBackgroundTimeouts = [];

        // Clear existing observer
        if (this._stageAreaBackgroundObserver) {
            this._stageAreaBackgroundObserver.disconnect();
            this._stageAreaBackgroundObserver = null;
        }

        this._isApplyingStageBackground = false;

        const applyBackground = () => {
            this._isApplyingStageBackground = true;

            const stageArea = document.querySelector('[class*="stage-and-target-wrapper"]');
            if (stageArea) {
                if (this._stageAreaBackgroundImage) {
                    stageArea.style.backgroundImage = `url(${this._stageAreaBackgroundImage})`;
                    stageArea.style.backgroundSize = 'cover';
                    stageArea.style.backgroundPosition = 'center';
                    stageArea.style.backgroundRepeat = 'no-repeat';
                    stageArea.setAttribute('data-custom-background', 'true');
                } else {
                    stageArea.style.backgroundImage = '';
                    stageArea.style.backgroundSize = '';
                    stageArea.style.backgroundPosition = '';
                    stageArea.style.backgroundRepeat = '';
                    stageArea.removeAttribute('data-custom-background');
                }
            }

            requestAnimationFrame(() => {
                this._isApplyingStageBackground = false;
            });
        };

        applyBackground();

        // Use MutationObserver to immediately restore background when overridden
        if (backgroundImage) {
            const setupObserver = () => {
                const stageArea = document.querySelector('[class*="stage-and-target-wrapper"]');
                if (!stageArea) return false;

                this._stageAreaBackgroundObserver = new MutationObserver(() => {
                    if (this._isApplyingStageBackground) return;
                    if (!this._stageAreaBackgroundImage) return;

                    const area = document.querySelector('[class*="stage-and-target-wrapper"]');
                    if (area && area.getAttribute('data-custom-background') !== 'true') {
                        applyBackground();
                    }
                });

                this._stageAreaBackgroundObserver.observe(stageArea, {
                    attributes: true,
                    attributeFilter: ['style']
                });
                return true;
            };

            if (!setupObserver()) {
                const retryId = setTimeout(() => {
                    if (!this._stageAreaBackgroundObserver) {
                        setupObserver();
                    }
                }, 500);
                this._stageAreaBackgroundTimeouts.push(retryId);
            }
        }
    }
    render() {
      const {
        locale,
        loadingState,
        projectChanged,
        fileHandle,
        reduxUsername,
        onFetchedInitialProjectData,
        onHasInitialProject,
        onLoadedProject,
        onLoadingCompleted,
        onLoadingStarted,
        onRequestNewProject,
        onSetFileHandle,
        onSetReduxUsername,
        onShowErrorModal,
        vm,
        ...props
      } = this.props;
      return (
        <WrappedComponent
          projectTitle={this.state.title}
          onUpdateProjectTitle={this.handleUpdateProjectTitle}
          onClickAddonSettings={handleClickAddonSettings}
          onClickNewWindow={handleClickNewWindow}
          onClickPackager={handleClickPackager}
          onClickEncryptedSave={this.handleClickEncryptedSave}
          onViewsb3Save={this.handleSaveAsViewsb3}
          onClickAbout={[
            {
              title: this.messages['in-app-about.desktop-settings'],
              onClick: handleClickDesktopSettings
            },
            {
              title: this.messages['in-app-about.privacy'],
              onClick: handleClickPrivacy
            },
            {
              title: this.messages['in-app-about.about'],
              onClick: handleClickAbout
            },
            {
              title: this.messages['in-app-about.contact-us'] || 'Contact Us',
              onClick: handleClickContact
            },
            {
              title: this.messages['in-app-about.source-code'],
              onClick: handleClickSourceCode
            },
            {
              title: this.messages['in-app-about.feedback'] || 'NeoWarp Feedback',
              onClick: handleClickFeedback
            },
          ]}
          onClickDesktopSettings={handleClickDesktopSettings}
          // .viewsb3 只读工程不提供 AI 入口（菜单栏按 onClickAI 是否存在决定显隐）
          onClickAI={this.props.isViewOnly ? null : handleClickAI}
          onClickTodoList={handleClickTodoList}
          onClickProjectAnalysis={handleClickProjectAnalysis}
          onClickMobilePreview={handleClickMobilePreview}
          onClickHandoff={handleClickHandoff}
          onClickDetachStage={isStageDetached ? handleReattachStage : () => handleDetachStage(this.props.vm)}
          onClickCollaborationHost={handleClickCollaborationHost}
          onClickCollaborationJoin={handleClickCollaborationJoin}
          onClickCollaborationChat={handleClickCollaborationChat}
          onClickEndCollaboration={handleClickEndCollaboration}
          onClickLeaveCollaboration={handleClickLeaveCollaboration}
          collaborationState={this.state.collaborationState}
          securityManager={securityManager}
          // NeoWarp: 标签栏「源代码Beta」标签页显隐 + 内嵌 DSL 面板
          showSourceCodeButton={this.state.showSourceCodeButton}
          sourceCodePanel={<SourceCodePanel vm={this.props.vm} />}
          {...props}
        />
      );
    }
  }

  DesktopComponent.propTypes = {
    locale: PropTypes.string.isRequired,
    loadingState: PropTypes.string.isRequired,
    projectChanged: PropTypes.bool.isRequired,
    fileHandle: PropTypes.shape({
      id: PropTypes.string.isRequired
    }),
    isFullScreen: PropTypes.bool.isRequired,
    isViewOnly: PropTypes.bool.isRequired,
    reduxUsername: PropTypes.string.isRequired,
    onFetchedInitialProjectData: PropTypes.func.isRequired,
    onHasInitialProject: PropTypes.func.isRequired,
    onLoadedProject: PropTypes.func.isRequired,
    onLoadingCompleted: PropTypes.func.isRequired,
    onLoadingStarted: PropTypes.func.isRequired,
    onRequestNewProject: PropTypes.func.isRequired,
    onSetFileHandle: PropTypes.func.isRequired,
    onMarkProjectChanged: PropTypes.func,
    onSetReduxUsername: PropTypes.func.isRequired,
    onSetViewOnly: PropTypes.func.isRequired,
    onSetFullScreen: PropTypes.func.isRequired,
    onShowErrorModal: PropTypes.func.isRequired,
    onViewsb3Save: PropTypes.func,
    vm: PropTypes.shape({
      loadProject: PropTypes.func.isRequired,
      runtime: PropTypes.shape({
        on: PropTypes.func.isRequired,
        off: PropTypes.func.isRequired
      }).isRequired
    }).isRequired
  };

  const mapStateToProps = state => ({
    locale: state.locales.locale,
    loadingState: state.scratchGui.projectState.loadingState,
    isFullScreen: state.scratchGui.mode.isFullScreen,
    isViewOnly: state.scratchGui.mode.isViewOnly,
    projectChanged: state.scratchGui.projectChanged,
    fileHandle: state.scratchGui.tw.fileHandle,
    reduxUsername: state.scratchGui.tw.username,
    guiTheme: state.scratchGui.theme.theme,
    vm: state.scratchGui.vm
  });

  const mapDispatchToProps = dispatch => ({
    onLoadingStarted: () => dispatch(openLoadingProject()),
    onLoadingCompleted: () => dispatch(closeLoadingProject()),
    onHasInitialProject: (hasInitialProject, loadingState) => {
      if (hasInitialProject) {
        return dispatch(requestProjectUpload(loadingState));
      }
      return dispatch(setProjectId(defaultProjectId));
    },
    onFetchedInitialProjectData: (projectData, loadingState) => dispatch(onFetchedProjectData(projectData, loadingState)),
    onLoadedProject: (loadingState, loadSuccess) => {
      return dispatch(onLoadedProject(loadingState, /* canSave */ false, loadSuccess));
    },
    onRequestNewProject: () => dispatch(requestNewProject(false)),
    onSetFileHandle: fileHandle => dispatch(setFileHandle(fileHandle)),
    onProjectUnchanged: () => dispatch(setProjectUnchanged()),
    onMarkProjectChanged: () => dispatch(setProjectChanged()),
    onSetReduxUsername: username => dispatch(setUsername(username)),
    onSetViewOnly: isViewOnly => dispatch(setViewOnly(isViewOnly)),
    onSetFullScreen: isFullScreen => dispatch(setFullScreen(isFullScreen)),
    onSetGuiTheme: theme => dispatch(setTheme(theme)),
    onShowErrorModal: error => {
      dispatch(setProjectError(error));
      dispatch(openInvalidProjectModal());
    }
  });

  return connect(
    mapStateToProps,
    mapDispatchToProps
  )(DesktopComponent);
};

// NeoWarp: SourceCodePanel 定义在 DesktopHOC 之后（模块级），因为
// scripts/test-dsl-roundtrip.js 会把「const DesktopHOC = function」之前的代码
// 当纯 JS 提取求值，JSX 出现在其前会让测试无法运行。
class SourceCodePanel extends React.Component {
  constructor (props) {
    super(props);
    this.state = {
      text: '',
      loadedText: '',
      targetName: '',
      scriptCount: 0,
      status: null // {type: 'ok'|'error', msg}
    };
    // 当前面板文本对应的目标 id（切换角色检测用）
    this._displayedTargetId = null;
    // 各目标未应用的编辑暂存（切换角色时保存，切回时恢复，避免丢失或误应用）
    this._pendingTexts = new Map();
    this.gutterRef = React.createRef();
    this.handleTextChange = this.handleTextChange.bind(this);
    this.handleTextScroll = this.handleTextScroll.bind(this);
    this.handleKeyDown = this.handleKeyDown.bind(this);
    this.handleApply = this.handleApply.bind(this);
    this.handleCopy = this.handleCopy.bind(this);
    this.reloadFromTarget = this.reloadFromTarget.bind(this);
    this.handleTargetSwitch = this.handleTargetSwitch.bind(this);
  }
  componentDidMount () {
    this.reloadFromTarget();
    // 防抖同步。触发源有三类：runtime 的 PROJECT_CHANGED / TARGETS_UPDATE
    // （积木变化等），以及 VM 自身的 'targetsUpdate'——切换角色时
    // vm.setEditingTarget 只会发后一个，前两个都不会触发。触发时再根据
    // editingTarget 是否变化决定是跟随切换还是普通同步
    this._onSyncNeeded = () => {
      if (this._refreshTimer) clearTimeout(this._refreshTimer);
      this._refreshTimer = setTimeout(() => {
        const target = this.props.vm.editingTarget;
        const editingId = target ? target.id : null;
        if (editingId !== this._displayedTargetId) {
          this.handleTargetSwitch();
        } else if (this.state.text === this.state.loadedText) {
          // 用户有未应用的编辑时不覆盖文本
          this.reloadFromTarget();
        }
      }, SOURCE_CODE_REFRESH_DELAY);
    };
    this.props.vm.runtime.on('PROJECT_CHANGED', this._onSyncNeeded);
    this.props.vm.runtime.on('TARGETS_UPDATE', this._onSyncNeeded);
    this.props.vm.on('targetsUpdate', this._onSyncNeeded);
  }
  componentWillUnmount () {
    this.props.vm.runtime.removeListener('PROJECT_CHANGED', this._onSyncNeeded);
    this.props.vm.runtime.removeListener('TARGETS_UPDATE', this._onSyncNeeded);
    this.props.vm.removeListener('targetsUpdate', this._onSyncNeeded);
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
  }
  reloadFromTarget () {
    const target = this.props.vm.editingTarget;
    this._displayedTargetId = target ? target.id : null;
    if (!target) {
      this.setState({ text: '', loadedText: '', targetName: '', scriptCount: 0, status: null });
      return;
    }
    const scripts = collectTargetDsl(target);
    const text = scripts.map(script => script.dsl).join('\n\n');
    this.setState({
      text,
      loadedText: text,
      targetName: target.getName(),
      scriptCount: scripts.length,
      status: null
    });
  }
  handleTargetSwitch () {
    const prevId = this._displayedTargetId;
    if (prevId) {
      if (this.state.text !== this.state.loadedText) {
        this._pendingTexts.set(prevId, {
          text: this.state.text,
          loadedText: this.state.loadedText,
          scriptCount: this.state.scriptCount
        });
      } else {
        this._pendingTexts.delete(prevId);
      }
    }
    const target = this.props.vm.editingTarget;
    const pending = target ? this._pendingTexts.get(target.id) : null;
    if (pending) {
      // 切回之前编辑过未应用的角色：恢复暂存的编辑
      this._pendingTexts.delete(target.id);
      this._displayedTargetId = target.id;
      this.setState({
        text: pending.text,
        loadedText: pending.loadedText,
        scriptCount: pending.scriptCount,
        targetName: target.getName(),
        status: null
      });
    } else {
      this.reloadFromTarget();
    }
  }
  handleTextChange (e) {
    this.setState({ text: e.target.value });
  }
  handleTextScroll (e) {
    if (this.gutterRef.current) {
      this.gutterRef.current.scrollTop = e.target.scrollTop;
    }
  }
  handleKeyDown (e) {
    // Tab 插入两个空格，保持 DSL 缩进编辑顺手
    if (e.key === 'Tab') {
      e.preventDefault();
      const textarea = e.target;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const next = this.state.text.substring(0, start) + '  ' + this.state.text.substring(end);
      this.setState({ text: next }, () => {
        textarea.selectionStart = start + 2;
        textarea.selectionEnd = start + 2;
      });
    }
  }
  handleApply () {
    const target = this.props.vm.editingTarget;
    if (!target) return;
    const outcome = applyDslTextToTarget(this.props.vm, target, this.state.text);
    if (outcome.success) {
      // 应用成功：把当前文本标记为已同步（不再自动回读覆盖，保留注释等
      // 用户格式），后续积木变化仍会触发自动同步
      let msg = '已应用：' + outcome.scripts + ' 个脚本 · ' + outcome.blocks + ' 个积木';
      if (outcome.warnings && outcome.warnings.length > 0) {
        msg += ' · ' + outcome.warnings.length + ' 条警告';
      }
      const nextStatus = {
        type: 'ok',
        msg: msg,
        detail: outcome.warnings ? outcome.warnings.join('\n') : undefined
      };
      this.setState(prevState => ({
        loadedText: prevState.text,
        scriptCount: outcome.scripts,
        status: nextStatus
      }));
    } else {
      this.setState({ status: { type: 'error', msg: outcome.error } });
    }
  }
  handleCopy () {
    const text = this.state.text;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => this.fallbackCopy(text));
    } else {
      this.fallbackCopy(text);
    }
  }
  fallbackCopy (text) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    try { document.execCommand('copy'); } catch (e) { /* 忽略 */ }
    document.body.removeChild(textarea);
  }
  render () {
    const {text, targetName, scriptCount, status} = this.state;
    const dirty = text !== this.state.loadedText;
    const lineCount = text.length === 0 ? 1 : text.split('\n').length;
    const lineNumbers = [];
    for (let i = 1; i <= lineCount; i++) lineNumbers.push(i);
    return (
      <div className="neo-source-panel">
        <div className="neo-source-toolbar">
          <span className="neo-source-title-text">
            源代码 <span className="neo-source-beta">Beta</span>
          </span>
          {targetName ? (
            <span className="neo-source-target">
              {`${targetName} · ${scriptCount} 个脚本${dirty ? ' · 未应用' : ''}`}
            </span>
          ) : null}
          <span className="neo-source-toolbar-actions">
            <button
              className="neo-source-btn"
              onClick={this.reloadFromTarget}
              title="丢弃编辑，重新从积木生成"
            >
              重新载入
            </button>
            <button
              className="neo-source-btn"
              onClick={this.handleCopy}
              disabled={!text}
            >
              复制
            </button>
            <button
              className="neo-source-btn neo-source-apply"
              onClick={this.handleApply}
              title="用文本内容替换当前目标（角色/舞台）的全部脚本"
            >
              应用到积木
            </button>
          </span>
        </div>
        {status ? (
          <div
            className={'neo-source-status neo-source-status-' + status.type}
            title={status.detail || undefined}
          >
            {status.msg}
          </div>
        ) : null}
        <div className="neo-source-editor">
          <div
            className="neo-source-gutter"
            ref={this.gutterRef}
          >
            {lineNumbers.map(n => (
              <div
                key={n}
                className="neo-source-line-no"
              >
                {n}
              </div>
            ))}
          </div>
          <textarea
            className="neo-source-textarea"
            value={text}
            onChange={this.handleTextChange}
            onScroll={this.handleTextScroll}
            onKeyDown={this.handleKeyDown}
            spellCheck={false}
            wrap="off"
            placeholder={'此处显示当前角色/舞台的 DSL 代码：每行一条积木，2 空格缩进表示嵌套，空行分隔多个脚本。\n编辑后点击「应用到积木」生效。'}
          />
        </div>
        <div className="neo-source-footer">
          DSL 语法与 AI 助手一致 · 空行分隔多个脚本 · 应用后替换当前目标的全部脚本
        </div>
      </div>
    );
  }
}
SourceCodePanel.propTypes = {
  vm: PropTypes.shape({
    on: PropTypes.func.isRequired,
    removeListener: PropTypes.func.isRequired,
    runtime: PropTypes.shape({
      on: PropTypes.func.isRequired,
      removeListener: PropTypes.func.isRequired
    }).isRequired,
    editingTarget: PropTypes.shape({
      id: PropTypes.string
    })
  }).isRequired
};

export default DesktopHOC;
