'use strict';

const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, dialog, shell } = require('electron');

const isDev = !app.isPackaged;
let mainWindow = null;

function resolvePageUrl() {
  // loadFile 在中文路径 + asar 下偶发被解析成错误 URL，这里显式转 file://
  return pathToFileURL(path.join(__dirname, '..', 'index.html')).href;
}

let startupFailureReported = false;

/* 启动失败时窗口通常还停在 show:false（ready-to-show 不会触发），
 * 必须主动显示窗口、弹错、退出，并释放单实例锁，
 * 否则用户只看到一个不出现的窗口和一直挂着的进程。 */
function reportLoadFailure(detail) {
  if (startupFailureReported) return;
  startupFailureReported = true;
  console.error('[大狗Tap] 启动失败', detail);
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
  }
  if (app.isReady()) {
    dialog.showErrorBox(
      '大狗Tap 启动失败',
      `页面未能加载，请重新解压或重新安装后再试。\n\n${detail}`
    );
  }
  app.releaseSingleInstanceLock();
  app.quit();
}

function guardWebContents(contents) {
  const pageUrl = resolvePageUrl();

  // 页面只应停留在本地 index.html；任何 location.href / 表单 / 拖入文件
  // 触发的导航一律拦截，放行自身这一份 URL。
  contents.on('will-navigate', (event, url) => {
    if (url === pageUrl) return;
    event.preventDefault();
    console.warn('[大狗Tap] 已拦截页面导航', url);
  });

  // 外部链接交给系统浏览器，且仅放行 https，降低被拉起任意协议的风险。
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:') {
        shell.openExternal(parsed.href).catch((error) => {
          console.error('[大狗Tap] 打开外部链接失败', error);
        });
      }
    } catch (_) {
      /* 非法 URL 直接忽略 */
    }
    return { action: 'deny' };
  });

  // 主框架加载失败时窗口会停在空白页，必须给出可见提示。
  contents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = ERR_ABORTED（正常取消）
    console.error('[大狗Tap] 页面加载失败', code, desc, url);
    reportLoadFailure(`${code} ${desc} ${url}`);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 920,
    height: 640,
    minWidth: 360,
    minHeight: 560,
    backgroundColor: '#fff2dc',
    title: '大狗Tap · yuexuan',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  guardWebContents(mainWindow.webContents);
  mainWindow.loadURL(resolvePageUrl()).catch((error) => {
    console.error('[大狗Tap] loadURL 被拒绝', error);
    reportLoadFailure(String(error && error.message ? error.message : error));
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (isDev) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
