// Tách khung hình và âm thanh của video bằng bộ giải mã có sẵn trong Electron, trong cửa sổ ẩn.
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { BrowserWindow, protocol, session } from 'electron';

const FRAMES = 12;
const MAX_AUDIO = 500 * 1024 * 1024; // giải mã âm thanh phải nạp cả tệp vào bộ nhớ
const SCHEME = 'hg-tep';
export const registerMedia = () => protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

function serve(file) {
  const { size } = fs.statSync(file);
  return (req) => {
    if (new URL(req.url).pathname === '/') return new Response('<!doctype html><meta charset="utf-8"><video id="v" muted preload="auto"></video>', { headers: { 'Content-Type': 'text/html' } });
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) };
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: m ? 206 : 200, headers });
  };
}

const PAGE = `
const v = document.getElementById('v');
const once = (n, ms) => new Promise((ok, no) => {
  const t = setTimeout(() => no(new Error('Quá lâu không giải mã được.')), ms);
  v.addEventListener(n, () => { clearTimeout(t); ok(); }, { once: true });
  v.addEventListener('error', () => { clearTimeout(t); no(new Error('Máy không giải mã được định dạng này.')); }, { once: true });
});
window.openVideo = async () => {
  const ready = once('loadeddata', 60000);
  v.src = '/tep';
  await ready;
  return { seconds: Number.isFinite(v.duration) ? v.duration : 0, width: v.videoWidth };
};
window.frameAt = async (at) => {
  const ready = once('seeked', 20000);
  v.currentTime = at;
  await ready;
  const k = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.8).split(',')[1];
};
window.openAudio = async () => {
  const raw = await (await fetch('/tep')).arrayBuffer();
  const a = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(raw);
  const mono = new Float32Array(a.length);
  for (let c = 0; c < a.numberOfChannels; c++) { const d = a.getChannelData(c); for (let i = 0; i < d.length; i++) mono[i] += d[i] / a.numberOfChannels; }
  window.pcm = mono;
  return { seconds: a.duration, length: mono.length };
};
window.audioPart = (from, to) => {
  const b = new Uint8Array(window.pcm.slice(from, to).buffer);
  let s = '';
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  return btoa(s);
};
true;`;

export async function openMedia(file, { video }) {
  const ses = session.fromPartition(`hg-tep-${Date.now()}-${Math.random()}`);
  ses.protocol.handle(SCHEME, serve(file));
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
  const run = (code) => win.webContents.executeJavaScript(code);
  const out = { seconds: 0, frames: [], samples: null, note: '' };
  try {
    win.webContents.setAudioMuted(true);
    await win.loadURL(`${SCHEME}://tep/`);
    await run(PAGE);
    if (video) {
      const v = await run('openVideo()');
      out.seconds = v.seconds;
      const n = v.seconds ? Math.max(1, Math.min(FRAMES, Math.ceil(v.seconds / 2))) : 1;
      for (let i = 0; i < n; i++) {
        const at = (v.seconds * (i + 0.5)) / n;
        out.frames.push({ at, data: Buffer.from(await run(`frameAt(${at})`), 'base64') });
      }
    }
    if (fs.statSync(file).size > MAX_AUDIO) { out.note = 'Tệp lớn hơn 500 MB nên không chép lời nói.'; return out; }
    try {
      const a = await run('openAudio()');
      out.seconds ||= a.seconds;
      const all = new Float32Array(a.length);
      const step = 16000 * 60;
      for (let i = 0; i < a.length; i += step) {
        const b = Buffer.from(await run(`audioPart(${i}, ${i + step})`), 'base64');
        all.set(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), i);
      }
      out.samples = all;
    } catch (e) {
      if (!video) throw e;
      out.note = 'Video không có tiếng hoặc máy không giải mã được phần tiếng.';
    }
    return out;
  } finally {
    win.destroy();
  }
}
