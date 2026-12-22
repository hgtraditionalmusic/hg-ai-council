// Mở trang web trong cửa sổ ẩn, chụp màn hình máy tính và điện thoại rồi lấy chữ đã hiện ra,
// để mọi AI trong nhóm cùng xem một giao diện thật. Không dùng đăng nhập hay cookie của người dùng.
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, session } from 'electron';

const SCREENS = [
  { name: 'may-tinh', width: 1440, height: 900, mobile: false, scale: 1 },
  { name: 'dien-thoai', width: 390, height: 844, mobile: true, scale: 2 },
];
const SHOTS = 3;
const LOAD_MS = 20_000;
const PAGE_MS = 120_000; // trang treo cứng thì đóng, dùng những gì đã chụp được
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${what} quá ${ms / 1000} giây`)), ms); })]).finally(() => clearTimeout(timer));
};

const READ = `(() => ({
  title: document.title,
  description: document.querySelector('meta[name=description]')?.content || '',
  text: (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 60000),
  links: [...document.querySelectorAll('a[href]')].map((a) => a.href).filter((u) => /^https?:/.test(u)).slice(0, 400),
  wide: document.documentElement.scrollWidth > innerWidth + 2,
}))()`;

function hiddenSession() {
  const s = session.fromPartition('hg-xem-web'); // không có "persist:" nên không lưu lại gì
  s.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  s.setPermissionCheckHandler(() => false);
  if (!s.listenerCount('will-download')) s.on('will-download', (e) => e.preventDefault());
  return s;
}

// Trả về { url, title, description, text, links, images, problems }.
export async function viewPage(url, { dir, index, signal }) {
  const win = new BrowserWindow({
    show: false, width: SCREENS[0].width, height: SCREENS[0].height,
    webPreferences: { session: hiddenSession(), offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true, backgroundThrottling: false },
  });
  const web = win.webContents;
  const abort = () => { if (!win.isDestroyed()) win.destroy(); };
  signal?.addEventListener('abort', abort, { once: true });
  const problems = [];
  const page = { url, title: '', description: '', text: '', links: [], images: [], problems };
  // Cửa sổ bị đóng thì lệnh đang chờ trang trả lời không bao giờ kết thúc, nên phải đua với hạn giờ thay vì chỉ đóng cửa sổ.
  let deadline;
  const giveUp = new Promise((done) => {
    deadline = setTimeout(() => { problems.push('Trang phản hồi quá lâu nên chỉ xem được một phần'); done(); }, PAGE_MS);
    signal?.addEventListener('abort', done, { once: true });
  });
  const look = async () => {
    web.setAudioMuted(true);
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.on('will-navigate', (e, to) => { if (!/^https?:/.test(to)) e.preventDefault(); });
    web.on('did-navigate', (_e, _u, code, status) => { if (code >= 400) problems.push(`Máy chủ trả về ${code} ${status}`); });
    web.on('console-message', (e) => { 
      const line = `Lỗi trong trang: ${String(e.message).slice(0, 160)}`;
      if (e.level === 'error' && problems.length < 6 && !problems.includes(line)) problems.push(line);
    });
    await win.loadURL('about:blank'); // chưa có trang nào thì lệnh giả lập màn hình bên dưới treo mãi
    web.debugger.attach('1.3');
    const cdp = (method, params) => web.debugger.sendCommand(method, params);
    // executeJavaScript chờ trang tải xong hẳn mới chạy, nên trang tải mãi sẽ treo. Gọi thẳng qua CDP thì chạy ngay.
    const ask = async (expression) => {
      const { result, exceptionDetails } = await within(cdp('Runtime.evaluate', { expression, returnByValue: true }), 15_000, 'Trang bị đứng, chờ trả lời');
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description?.split('\n')[0] || exceptionDetails.text);
      return result.value;
    };

    for (const screen of SCREENS) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: screen.width, height: screen.height, deviceScaleFactor: screen.scale, mobile: screen.mobile });
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: screen.mobile });
      try {
        await within(screen === SCREENS[0] ? win.loadURL(url) : new Promise((done) => { web.once('did-finish-load', done); web.reload(); }), LOAD_MS, 'Tải trang');
      } catch (e) {
        if (signal?.aborted) throw e;
        // Trang tải chậm vẫn có thể đã hiện đủ. Chỉ bỏ cuộc khi không vào được.
        problems.push(`${screen.name}: ${e.message}`);
        if (e.code && e.code !== 'ERR_ABORTED') break; // không vào được trang, đừng chụp trang báo lỗi của trình duyệt
      }
      await wait(2500);
      const height = await ask('document.documentElement.scrollHeight');
      const last = Math.max(0, height - screen.height);
      const tops = [...new Set(Array.from({ length: SHOTS }, (_, i) => Math.round((last * i) / (SHOTS - 1))))];
      for (const [i, top] of tops.entries()) {
        await ask(`window.scrollTo({ top: ${top}, behavior: 'instant' })`);
        await wait(700);
        const { data } = await within(cdp('Page.captureScreenshot', { format: 'jpeg', quality: 72 }), 15_000, 'Chụp màn hình');
        const file = path.join(dir, `trang-${index}-${screen.name}-${i + 1}.jpg`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        page.images.push(file);
      }
      const seen = await ask(READ);
      if (!screen.mobile) Object.assign(page, { title: seen.title, description: seen.description, text: seen.text, links: seen.links, url: web.getURL() });
      if (seen.wide) problems.push(`${screen.name}: nội dung rộng hơn màn hình, bị cuộn ngang`);
    }
  };
  let over = false;
  try {
    await Promise.race([look().catch((e) => { if (!over && !signal?.aborted) problems.push(e.message); }), giveUp]);
  } finally {
    over = true;
    clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
    abort();
  }
  return { ...page, images: [...page.images], problems: [...problems] };
}
