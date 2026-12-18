const AbstractWindow = require('./abstract');
const {Notification, nativeTheme, powerMonitor} = require('electron');
const settings = require('../settings');

/**
 * 主题的同步预估值。实际生效的主题需要向编辑器窗口询问（异步），这里先用全局设置 /
 * 系统外观决定窗口底色和页面首帧的主题，避免深色模式下开窗时先闪一下浅色。
 * @returns {'light'|'dark'}
 */
const guessTheme = () => {
  if (settings.uiTheme === 'light' || settings.uiTheme === 'dark') {
    return settings.uiTheme;
  }
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
};

// 提醒调度与窗口生命周期解耦：定时器属于应用而不是某个窗口，待办窗口关闭后提醒
// 照常触发；窗口重新打开时同一待办只会保留一个定时器，不会重复通知。
/** @type {Map<string, {timer: NodeJS.Timeout, reminderTime: string, todoText: string}>} */
const scheduledReminders = new Map();

// Node 定时器的延时上限（约 24.8 天），超过后会被截断成立即触发，因此更长的提醒分段续订
const MAX_TIMER_DELAY = 2147483647;

const showNotification = (todoText) => {
  if (!Notification.isSupported()) {
    return;
  }

  const notification = new Notification({
    title: '待办提醒',
    body: todoText,
    silent: false
  });

  notification.show();
};

const cancelReminder = (todoId) => {
  const reminder = scheduledReminders.get(todoId);
  if (reminder) {
    clearTimeout(reminder.timer);
    scheduledReminders.delete(todoId);
  }
};

const fireReminder = (todoId) => {
  const reminder = scheduledReminders.get(todoId);
  if (!reminder) {
    return;
  }
  scheduledReminders.delete(todoId);
  showNotification(reminder.todoText);
  // 通知渲染进程：移除提醒徽标并清理本地存储
  for (const window of AbstractWindow.getWindowsByClass(TodoListWindow)) {
    window.window.webContents.send('todo-reminder-triggered', {todoId});
  }
};

/**
 * @param {string} todoId
 * @param {string} todoText
 * @param {string} reminderTime
 * @returns {boolean} 提醒是否已排入调度
 */
const setReminder = (todoId, todoText, reminderTime) => {
  // 同一待办只保留最新设置的那一次提醒
  cancelReminder(todoId);

  const targetTime = new Date(reminderTime).getTime();
  // 时间已过或无效（例如窗口关闭期间已经触发过）：不再补发通知
  if (!(targetTime > Date.now())) {
    return false;
  }

  const arm = () => {
    const timer = setTimeout(() => {
      if (Date.now() < targetTime) {
        // 定时器被提前唤醒（长延时的下一段、系统时钟回拨）：续订剩余时间
        arm();
        return;
      }
      fireReminder(todoId);
    }, Math.min(targetTime - Date.now(), MAX_TIMER_DELAY));
    scheduledReminders.set(todoId, {timer, reminderTime, todoText});
  };
  arm();

  return true;
};

// 系统休眠期间定时器会暂停：唤醒后按目标时间重新校准。还来得及的提醒重新计时；
// 休眠期间已经错过时间的提醒立即补发，不让它因为电脑睡着了而无声无息地丢失。
// 重新校准会替换 Map 里的条目，所以要先取一份快照再遍历。
const recalibrateOnResume = () => {
  for (const [todoId, reminder] of Array.from(scheduledReminders)) {
    if (new Date(reminder.reminderTime).getTime() > Date.now()) {
      setReminder(todoId, reminder.todoText, reminder.reminderTime);
    } else {
      fireReminder(todoId);
    }
  }
};
let resumeHookInstalled = false;

class TodoListWindow extends AbstractWindow {
  constructor (editorWindow) {
    super();

    this.editorWindow = editorWindow;

    this.window.on('page-title-updated', event => {
      event.preventDefault();
    });
    this.window.setTitle('待办清单');

    this.ipc.handle('todo-get-theme', () => {
      if (!this.editorWindow || this.editorWindow.window.isDestroyed()) {
        return guessTheme();
      }
      return new Promise((resolve) => {
        const requestId = Date.now().toString();
        const {ipcMain} = require('electron');
        const handler = (event, data) => {
          if (data && data.requestId === requestId) {
            ipcMain.removeListener('theme-response', handler);
            resolve(data.theme === 'light' || data.theme === 'dark' ? data.theme : guessTheme());
          }
        };
        ipcMain.on('theme-response', handler);
        this.editorWindow.window.webContents.send('request-theme', { requestId });
        setTimeout(() => {
          ipcMain.removeListener('theme-response', handler);
          resolve(guessTheme());
        }, 3000);
      });
    });

    this.ipc.handle('todo-close-window', () => {
      if (this.window && !this.window.isDestroyed()) {
        this.window.close();
      }
      return { success: true };
    });

    // 设置提醒
    this.ipc.handle('todo-set-reminder', (event, { todoId, todoText, reminderTime }) => {
      setReminder(todoId, todoText, reminderTime);
      return { success: true };
    });

    // 取消提醒
    this.ipc.handle('todo-cancel-reminder', (event, { todoId }) => {
      cancelReminder(todoId);
      return { success: true };
    });

    // 获取所有提醒
    this.ipc.handle('todo-get-reminders', () => {
      const reminders = {};
      for (const [todoId, data] of scheduledReminders) {
        reminders[todoId] = {
          reminderTime: data.reminderTime
        };
      }
      return reminders;
    });

    if (!resumeHookInstalled) {
      resumeHookInstalled = true;
      powerMonitor.on('resume', recalibrateOnResume);
    }

    // 页面首帧先用预估主题，等编辑器窗口答复后再切换为实际主题
    this.loadURL(`tw-todo-list://./todo-list.html?theme=${guessTheme()}`);
    this.show();
  }

  /**
   * Esc 交给页面处理：页面处于「编辑待办」「设置提醒」状态时用它取消当前操作，
   * 其余情况由页面调用 todo-close-window 关闭窗口，与基类「Esc 关闭弹窗」的行为一致。
   * 如果在这里直接关窗，页面收不到按键，正在编辑的内容会随窗口一起丢失。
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

  getDimensions () {
    return {
      width: 480,
      height: 560
    };
  }

  getPreload () {
    return 'todo-list';
  }

  isPopup () {
    return true;
  }

  getBackgroundColor () {
    // 与页面背景色一致，开窗瞬间才不会闪错色
    return guessTheme() === 'dark' ? '#000000' : '#f2f2f7';
  }

  static show (editorWindow) {
    const existing = AbstractWindow.getWindowsByClass(TodoListWindow);
    if (existing.length) {
      existing[0].show();
      return existing[0];
    }
    return new TodoListWindow(editorWindow);
  }
}

module.exports = TodoListWindow;
