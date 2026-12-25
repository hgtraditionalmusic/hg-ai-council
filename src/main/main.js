import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app as electron, BrowserWindow, Menu, utilityProcess, Tray, dialog, ipcMain, nativeImage, powerMonitor, powerSaveBlocker, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import { AGENTS } from '../core/agents.js';
import { App } from '../core/app.js';
import { childEnv } from '../core/platform.js';
import { Server } from '../core/server.js';
import { Telegram } from '../core/telegram.js';
import { Updater } from '../core/update.js';
import { LINK } from '../core/website.js';
import { install } from './install.js';
import { openMedia, registerMedia } from './media.js';
import { viewPage } from './viewer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Chỉ bản đóng gói để thử trong CI mới ghi updateHome vào package.json.
const { updateHome } = JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8'));
const icon = path.join(here, '..', '..', 'ui', 'icon.png');

registerMedia();
if (!electron.requestSingleInstanceLock()) electron.quit();
else electron.whenReady().then(main).catch((e) => { dialog.showErrorBox('HG Hội Đồng AI không mở được', e.stack || String(e)); electron.exit(1); });

// Token Telegram được hệ điều hành mã hoá (DPAPI trên Windows, Keychain trên Mac).
function secrets(dir) {
  const file = (k) => path.join(dir, `${k}.bin`);
  return {
    async get(k) { try { return safeStorage.decryptString(fs.readFileSync(file(k))); } catch { return ''; } },
    async set(k, v) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Máy không hỗ trợ lưu khoá an toàn.');
      fs.writeFileSync(file(k), safeStorage.encryptString(v), { mode: 0o600 });
    },
  };
}

// Bản đóng gói khoá không cho chạy Electron như Node, nên dùng utilityProcess thay cho fork.
function startSpeech(file) {
  const c = utilityProcess.fork(file, [], { serviceName: 'HG nhận giọng nói' });
  return { send: (m) => c.postMessage(m), onMessage: (f) => c.on('message', f), onExit: (f) => c.on('exit', f), kill: () => c.kill() };
}

async function main() {
  const dataDir = path.join(electron.getPath('userData'), 'du-lieu');
  const app = new App({ dataDir, viewPage, openMedia, startSpeech, secrets: secrets(dataDir), openLink: (u) => { electron.setAsDefaultProtocolClient(LINK); return shell.openExternal(u); }, workspaceDir: path.join(electron.getPath('documents'), 'HG Hoi Dong AI') });
  const telegram = new Telegram(app, { secrets: secrets(dataDir) });

  let blocker = null;
  const power = () => {
    const s = app.settings;
    const want = app.jobs.size > 0 || (s.keepAwake && (s.remote.enabled || s.telegram.enabled));
    if (want && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    if (!want && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  };
  const applySettings = () => {
    power();
    if (electron.isPackaged) electron.setLoginItemSettings({ openAtLogin: app.settings.startAtLogin, args: ['--an'] });
  };

  let win = null;
  // Chỉ bản đã đóng gói mới tự cập nhật. Cài lúc không AI nào làm việc và không ai đang dùng cửa sổ.
  const updater = electron.isPackaged && ['win32', 'darwin'].includes(process.platform) ? new Updater({
    dir: path.join(dataDir, 'cap-nhat'), version: electron.getVersion(), target: `${process.platform === 'win32' ? 'win' : 'mac'}-${process.arch}`,
    enabled: () => app.settings.autoUpdate, homes: updateHome && [updateHome],
    canInstall: () => (app.jobs.size || app.speech.status.progress !== null ? 'ban' : !win?.isVisible() || win.isMinimized() || powerMonitor.getSystemIdleTime() >= 300 ? 'ranh' : 'dang-dung'),
    install: (file) => install(file, () => electron.quit()),
    onChange: () => app.emit('event', { type: 'settings' }),
  }) : null;
  if (updater) updater.hidden = () => !win?.isVisible();
  const server = new Server(app, { telegram, updater, version: electron.getVersion(), onSettings: applySettings });
  const url = await server.start();
  telegram.start();
  app.on('busy', power);
  power();

  let quitting = false;
  const open = async () => {
    if (win) { win.show(); win.focus(); return; }
    win = new BrowserWindow({
      width: 1240, height: 820, minWidth: 380, minHeight: 520, title: 'HG Hội Đồng AI', icon, backgroundColor: '#f6f4ef',
      autoHideMenuBar: true,
      webPreferences: { preload: path.join(here, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    await win.webContents.session.cookies.set({ url, name: 'hg', value: server.token, httpOnly: true, sameSite: 'strict' });
    win.webContents.setWindowOpenHandler(({ url: u }) => { if (u.startsWith('https://')) shell.openExternal(u); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, u) => { if (new URL(u).origin !== new URL(url).origin) e.preventDefault(); });
    // Chỉ cho giao diện của chính ứng dụng dùng micro. Camera và quyền khác đều bị từ chối.
    const own = new URL(url).origin;
    const mic = (w, p, origin, types) => w === win?.webContents && p === 'media' && new URL(origin).origin === own && !types.includes('video');
    win.webContents.session.setPermissionRequestHandler((w, p, cb, d) => cb(mic(w, p, d.requestingUrl || url, d.mediaTypes || [])));
    win.webContents.session.setPermissionCheckHandler((w, p, origin, d) => mic(w, p, origin || url, [d?.mediaType].filter(Boolean)));
    win.on('close', (e) => {
      // Đang cho điện thoại điều khiển thì đóng cửa sổ chỉ thu xuống khay.
      const stay = app.settings.remote.enabled || app.settings.telegram.enabled || app.jobs.size > 0;
      if (!quitting && stay) { e.preventDefault(); win.hide(); }
    });
    win.on('closed', () => { win = null; electron.quit(); });
    await win.loadURL(url);
  };

  const tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 18, height: 18 }));
  tray.setToolTip('HG Hội Đồng AI');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Mở HG Hội Đồng AI', click: open },
    { type: 'separator' },
    { label: 'Thoát hẳn', click: () => electron.quit() },
  ]));
  tray.on('click', open);

  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? '' : r.filePaths[0];
  });
  ipcMain.handle('open-folder', (_e, id) => shell.openPath(app.session(id).folder));
  ipcMain.handle('login', (_e, id) => { if (Object.hasOwn(AGENTS, id)) openTerminal(AGENTS[id].login); });

  // WordPress trả mật khẩu ứng dụng về đây sau khi người dùng bấm Chấp thuận.
  const back = async (raw) => {
    if (!raw?.startsWith(`${LINK}://web`)) return;
    try { await app.finishWebsite(raw); } catch (e) { dialog.showErrorBox('Chưa nối được website', e.message); }
  };
  electron.on('second-instance', (_e, argv) => { open(); back(argv.find((a) => a.startsWith(`${LINK}://`))); });
  electron.on('open-url', (e, u) => { e.preventDefault(); back(u); });
  electron.on('activate', open);
  // Cửa sổ ẩn dùng để xem trang web đóng lại thì không được kéo theo cả ứng dụng.
  electron.on('window-all-closed', () => {});
  electron.on('before-quit', () => { quitting = true; updater?.stop(); telegram.stop(); app.close(); server.stop(); });
  if (!process.argv.includes('--an') && !updater?.startHidden) await open();
  updater?.start();
}

// Mở terminal để đăng nhập bằng chính công cụ gốc. Ứng dụng không đọc và không giữ mật khẩu hay token của AI nào.
// command luôn lấy từ bảng AGENTS cố định, không bao giờ từ giao diện.
function openTerminal(command) {
  const options = { env: childEnv(), detached: true, stdio: 'ignore' };
  if (process.platform === 'win32') spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/k', command], { ...options, windowsVerbatimArguments: true }).unref();
  else if (process.platform === 'darwin') spawn('osascript', ['-e', `tell application "Terminal" to do script "${command}"`, '-e', 'tell application "Terminal" to activate'], options).unref();
  else spawn('x-terminal-emulator', ['-e', command], options).on('error', () => {}).unref();
}
