const {execFile} = require('child_process');
const path = require('path');
const {APP_NAME} = require('./brand');
const {translate} = require('./l10n');

// 允许用户在桌面设置中勾选关联/取消关联的扩展名。
// .sb3/.np1/.npnp/.viewsb3 是 NeoWarp 支持的工程格式，默认由安装器关联；
// .js 常被其他程序占用（文本编辑器/代码编辑器），因此默认不关联，
// 只在用户主动勾选时写入关联。
//
// 定义必须在这里静态声明，不能在运行时读取 package.json 的 build.fileAssociations：
// electron-builder 打包时会删除应用内 package.json 的 build 字段
// （见 app-builder-lib 的 fileTransformer.js），打包版将拿不到任何定义。
// progId 对应 package.json build.fileAssociations 的 name，修改时需与安装器配置同步。
const MANAGED_EXTENSIONS = [
  {
    ext: 'sb3',
    progId: 'Scratch 3 Project',
    description: 'Scratch 3 Project'
  },
  {
    ext: 'np1',
    progId: 'NeoWarp Project',
    description: 'NeoWarp Project (Uncompressed)'
  },
  {
    ext: 'npnp',
    progId: 'NeoWarp Encrypted Project',
    description: 'NeoWarp Encrypted Project'
  },
  {
    ext: 'viewsb3',
    progId: 'NeoWarp View-only Project',
    description: 'NeoWarp View-only Project (Encrypted)'
  },
  {
    ext: 'js',
    progId: 'JavaScript File',
    description: 'JavaScript File (NeoWarp Extension)'
  }
];

// 与安装器（NSIS，按用户安装时写入 HKCU）保持一致的键布局：
//   HKCU\Software\Classes\.{ext}             默认值 = ProgID
//   HKCU\Software\Classes\.{ext}\OpenWithProgids   值名 = ProgID
//   HKCU\Software\Classes\{ProgID}           默认值 = 描述
//   HKCU\Software\Classes\{ProgID}\shell\open\command
// ProgID 与 package.json build.fileAssociations 的 name 字段一致，
// 也与安装器生成的 FILECLASS 完全一致。
const REG_HKCU_CLASSES = 'HKCU\\Software\\Classes';
const USER_CHOICE_TEMPLATE = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.{ext}\\UserChoice';
const REG_EXE = path.join(
  process.env.SystemRoot || process.env.windir || 'C:\\Windows',
  'System32',
  'reg.exe'
);

const isSupported = () => process.platform === 'win32' && !process.windowsStore;

// 便携版启动时 process.execPath 指向临时解压目录，重启后路径会失效，
// 因此优先使用 electron-builder 便携版启动器传入的真实 exe 路径。
const getAppExePath = () => process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;

const normalizePathText = (text) => String(text || '').replace(/\//g, '\\').toLowerCase();

/**
 * 判断某条打开命令是否指向 NeoWarp 主程序。
 * 用户在系统“打开方式”对话框中选择“始终使用 NeoWarp”时，
 * Windows 写入的 UserChoice ProgId 往往是 Applications\NeoWarp.exe
 * 而不是安装器的 ProgID，需要通过打开命令识别归属。
 */
const isCommandForNeoWarp = (command) => {
  if (!command) return false;
  const normalized = normalizePathText(command);
  const exe = normalizePathText(getAppExePath());
  if (exe && normalized.includes(exe)) return true;
  const baseName = path.basename(getAppExePath()).toLowerCase();
  if (baseName && baseName !== 'electron.exe' && normalized.includes(`\\${baseName}`)) {
    return true;
  }
  return false;
};

/**
 * 返回需要管理的扩展名定义。
 * @returns {{ext: string, progId: string, description: string}[]}
 */
const getDefinitions = () => MANAGED_EXTENSIONS.map((definition) => ({...definition}));

/**
 * 执行 reg.exe。查询类调用在键/值不存在时（退出码非 0）视为 null 而不是错误。
 * @param {string[]} args
 * @param {boolean} [allowMissing] 键或值不存在时返回 null
 * @returns {Promise<string|null>} stdout
 */
const runReg = (args, allowMissing) => new Promise((resolve, reject) => {
  execFile(REG_EXE, args, (error, stdout, stderr) => {
    if (error) {
      if (allowMissing) {
        resolve(null);
      } else {
        reject(new Error(String(stderr || error.message).trim()));
      }
      return;
    }
    resolve(stdout);
  });
});

/**
 * 读取注册表字符串值（REG_SZ）。键或值不存在时返回 null。
 * reg.exe 的输出格式与系统语言无关的部分是类型名 REG_SZ，据此解析。
 * @param {string} keyPath
 * @param {string|null} valueName null 表示读取默认值
 */
const readRegString = async (keyPath, valueName) => {
  const args = ['query', keyPath];
  if (valueName === null) {
    args.push('/ve');
  } else {
    args.push('/v', valueName);
  }
  const stdout = await runReg(args, true);
  if (stdout === null) return null;
  for (const line of stdout.split(/\r?\n/)) {
    const typeIndex = line.indexOf('REG_SZ');
    if (typeIndex !== -1) {
      return line.slice(typeIndex + 'REG_SZ'.length).trim();
    }
  }
  return null;
};

/**
 * 读取当前实际生效的扩展名 ProgID：优先查 HKCR 合并视图（同时覆盖
 * 按用户安装写入的 HKCU 与按机器安装写入的 HKLM）。
 */
const getEffectiveProgId = async (ext) => {
  const effective = await readRegString(`HKCR\\.${ext}`, null);
  if (effective !== null) return effective;
  const perUser = await readRegString(`${REG_HKCU_CLASSES}\\.${ext}`, null);
  if (perUser !== null) return perUser;
  return readRegString(`HKLM\\Software\\Classes\\.${ext}`, null);
};

/**
 * 读取用户在系统中手动指定的默认程序（“打开方式”→“始终”）。
 * 该键受系统保护无法写入，但可以删除以恢复由 ProgID 默认值决定的行为。
 */
const getUserChoiceProgId = (ext) =>
  readRegString(USER_CHOICE_TEMPLATE.replace('{ext}', ext), 'ProgId');

const removeUserChoice = (ext) =>
  runReg(
    ['delete', USER_CHOICE_TEMPLATE.replace('{ext}', ext), '/f'],
    true
  );

const getProgIdOpenCommand = (progId) =>
  readRegString(`HKCR\\${progId}\\shell\\open\\command`, null);

/**
 * 当前是否由 NeoWarp 处理该扩展名。
 * Windows 的资源管理器优先按 UserChoice（用户在“打开方式”里选的默认程序）打开文件，
 * 而不是按 HKCR 的默认值。UserChoice 的 ProgId 可能是 Applications\NeoWarp.exe
 * 这类通用 ProgID，因此只要它最终指向 NeoWarp 就视为已关联；
 * 若指向其他程序，或没有 UserChoice 时 HKCR 生效 ProgID 不是本应用，则视为未关联。
 * @param {{ext: string, progId: string}} definition
 * @returns {Promise<boolean>}
 */
const isAssociated = async (definition) => {
  const userChoice = await getUserChoiceProgId(definition.ext);
  if (userChoice) {
    const command = await getProgIdOpenCommand(userChoice);
    if (!command) return false;
    if (userChoice === definition.progId) return true;
    return isCommandForNeoWarp(command);
  }
  const effectiveProgId = await getEffectiveProgId(definition.ext);
  if (effectiveProgId !== definition.progId) return false;
  const command = await getProgIdOpenCommand(definition.progId);
  if (!command) return false;
  return true;
};

/**
 * UserChoice 受 Windows 写保护（删除常被拒绝且不能绕过系统哈希伪造），
 * 删除后必须重新读取确认真的移除了。当 UserChoice 原本就指向 NeoWarp 时
 * 保留它也能正常双击打开，不必强行删除。
 * @returns {Promise<string|null>} 仍然残留的 UserChoice ProgId（为 null 表示已无冲突）
 */
const clearForeignUserChoice = async (ext) => {
  let userChoice = await getUserChoiceProgId(ext);
  if (!userChoice) return null;
  const command = await getProgIdOpenCommand(userChoice);
  if (isCommandForNeoWarp(command)) return null;
  await removeUserChoice(ext);
  userChoice = await getUserChoiceProgId(ext);
  return userChoice || null;
};

/**
 * 写入关联，键布局与安装器一致。
 * @param {{ext: string, progId: string, description: string}} definition
 */
const enableAssociation = async (definition) => {
  const exe = getAppExePath();
  const commandText = `Open with ${APP_NAME}`;
  const command = `"${exe}" "%1"`;
  const icon = `"${exe},0"`;
  const extKey = `${REG_HKCU_CLASSES}\\.${definition.ext}`;
  const progIdKey = `${REG_HKCU_CLASSES}\\${definition.progId}`;
  await runReg(['add', extKey, '/ve', '/d', definition.progId, '/f']);
  await runReg(['add', `${extKey}\\OpenWithProgids`, '/v', definition.progId, '/t', 'REG_NONE', '/d', '', '/f']);
  await runReg(['add', progIdKey, '/ve', '/d', definition.description, '/f']);
  await runReg(['add', `${progIdKey}\\DefaultIcon`, '/ve', '/d', icon, '/f']);
  await runReg(['add', `${progIdKey}\\shell`, '/ve', '/d', 'open', '/f']);
  await runReg(['add', `${progIdKey}\\shell\\open`, '/ve', '/d', commandText, '/f']);
  await runReg(['add', `${progIdKey}\\shell\\open\\command`, '/ve', '/d', command, '/f']);
  // 用户曾在系统中把默认程序指定为其他软件时，UserChoice 优先于 ProgID 默认值；
  // 若 Windows 保护 UserChoice 导致删不掉，后面统一校验并明确提示，不再静默弹回
  await clearForeignUserChoice(definition.ext);
};

/**
 * 移除关联。只清理属于 NeoWarp 的键，不碰其他程序写入的关联；
 * 按机器安装（关联在 HKLM）时删除按用户键后会回落到 HKLM，
 * 因此写入空的按用户默认值将其屏蔽。
 * @param {{ext: string, progId: string}} definition
 */
const disableAssociation = async (definition) => {
  const extKey = `${REG_HKCU_CLASSES}\\.${definition.ext}`;
  const progIdKey = `${REG_HKCU_CLASSES}\\${definition.progId}`;
  await runReg(['delete', progIdKey, '/f'], true);
  await runReg(['delete', `${extKey}\\OpenWithProgids`, '/v', definition.progId, '/f'], true);
  const perUserProgId = await readRegString(extKey, null);
  if (perUserProgId === definition.progId) {
    await runReg(['delete', extKey, '/ve', '/f'], true);
  }
  const effectiveProgId = await getEffectiveProgId(definition.ext);
  if (effectiveProgId === definition.progId) {
    await runReg(['add', extKey, '/ve', '/d', '', '/f'], true);
  }
  // UserChoice 指向 NeoWarp 时优先清理，避免仍按 UserChoice 用 NeoWarp 打开；
  // 只处理归属 NeoWarp 的 UserChoice（含 Applications\NeoWarp.exe），不影响其他软件
  const userChoice = await getUserChoiceProgId(definition.ext);
  if (userChoice) {
    const command = await getProgIdOpenCommand(userChoice);
    if (userChoice === definition.progId || isCommandForNeoWarp(command)) {
      await removeUserChoice(definition.ext);
    }
  }
};

/**
 * 查询所有受管扩展名的关联状态。
 * @returns {Promise<{ext: string, associated: boolean}[]>}
 */
const getAssociations = async () => {
  const definitions = getDefinitions();
  return Promise.all(definitions.map(async (definition) => ({
    ext: definition.ext,
    associated: await isAssociated(definition)
  })));
};

const throwStateNotAppliedError = (ext) => {
  throw new Error(
    translate('desktop-settings.association-locked').replace(/\{ext\}/g, `.${ext}`)
  );
};

/**
 * 启用或禁用一个扩展名的关联，并校验最终状态与预期一致，
 * 避免开关被系统保护策略弹回原状而没有任何反馈。
 * @param {string} ext
 * @param {boolean} enabled
 * @returns {Promise<{ext: string, associated: boolean}[]>} 修改后的全部状态
 */
const setAssociation = async (ext, enabled) => {
  const definition = getDefinitions().find((item) => item.ext === ext);
  if (!definition) {
    throw new Error(`Unknown extension: ${ext}`);
  }
  if (enabled) {
    await enableAssociation(definition);
  } else {
    await disableAssociation(definition);
  }
  const list = await getAssociations();
  const current = list.find((item) => item.ext === ext);
  if (!current || current.associated !== enabled) {
    throwStateNotAppliedError(ext);
  }
  return list;
};

// 默认自动关联的工程扩展名；.js 由用户手动决定是否关联
const AUTO_ASSOCIATED_EXTENSIONS = ['sb3', 'viewsb3', 'np1', 'npnp'];

/**
 * 启动时执行一次的默认文件关联初始化（Windows 非商店版）：
 * 确保 .sb3/.viewsb3/.np1/.npnp 关联到 NeoWarp（兼容旧版安装器未写入
 * viewsb3 等情况），并清理旧版安装器遗留的 .js 自动关联。
 * 仅执行一次，之后用户手动开关（包括手动开启 .js 或关闭工程格式）都会保留。
 */
const applyDefaultAssociations = async () => {
  if (!isSupported()) return;
  // 便携版（非 PORTABLE_EXECUTABLE_FILE 的稳定安装路径）不写自动关联，避免注册表指向临时目录
  if (process.env.PORTABLE_EXECUTABLE_DIR && !process.env.PORTABLE_EXECUTABLE_FILE) return;
  const settings = require('./settings');
  if (settings.fileAssociationsAutoVersion >= 1) return;

  for (const ext of AUTO_ASSOCIATED_EXTENSIONS) {
    const definition = getDefinitions().find((item) => item.ext === ext);
    if (!definition) continue;
    try {
      if (!(await isAssociated(definition))) {
        await enableAssociation(definition);
      }
    } catch (error) {
      console.error(`Failed to auto-associate .${ext}:`, error.message || error);
    }
  }

  // 清理旧版本自动写入的 .js 关联；disableAssociation 只删 NeoWarp 的
  // “JavaScript File” ProgID 及指向它的默认值，不会破坏其他编辑器的关联
  const jsDefinition = getDefinitions().find((item) => item.ext === 'js');
  if (jsDefinition) {
    try {
      const effectiveProgId = await getEffectiveProgId('js');
      const userChoice = await getUserChoiceProgId('js');
      if (effectiveProgId === jsDefinition.progId || userChoice === jsDefinition.progId) {
        await disableAssociation(jsDefinition);
      }
    } catch (error) {
      console.error('Failed to clean legacy .js association:', error.message || error);
    }
  }

  settings.fileAssociationsAutoVersion = 1;
  await settings.save();
};

module.exports = {
  isSupported,
  getAssociations,
  setAssociation,
  applyDefaultAssociations
};
