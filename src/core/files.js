// Tệp người dùng đính kèm: lưu vào dữ liệu của ứng dụng, rồi mô tả lại cho AI.
// Phần lớn AI chỉ xem được ảnh, nên video được tách thành khung hình và lời nói.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_FILE = 2 * 1024 ** 3;
const KINDS = [
  ['image', /\.(?:jpe?g|png|gif|webp|bmp|heic|avif)$/i],
  ['video', /\.(?:mp4|mov|m4v|webm|mkv|avi)$/i],
  ['audio', /\.(?:mp3|m4a|wav|ogg|oga|opus|aac|flac)$/i],
];
export const kindOf = (name) => KINDS.find(([, re]) => re.test(name))?.[0] || 'file';

// Giữ tên gốc cho dễ nhận, chỉ bỏ ký tự hệ điều hành hoặc dòng lệnh không nhận.
export function safeName(name) {
  const base = String(name || '').normalize('NFC').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*%&^!]/g, '_').replace(/[. ]+$/, '');
  const ext = path.extname(base).slice(0, 12);
  return `${path.basename(base, path.extname(base)).slice(0, 80) || 'tep'}${ext}`;
}

export async function saveFile(dir, name, stream, max = MAX_FILE) {
  const id = crypto.randomBytes(4).toString('hex');
  const clean = safeName(name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}-${clean}`);
  let size = 0;
  const guard = new Transform({ transform: (c, _e, cb) => { size += c.length; cb(size > max ? new Error('Tệp lớn hơn 2 GB.') : null, c); } });
  try {
    await pipeline(stream, guard, fs.createWriteStream(file));
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  return { id, name: clean, size, kind: kindOf(clean), path: file };
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// Tách khung hình và lời nói một lần, ghi kết quả vào chính bản ghi của tệp.
export async function readMedia(f, { openMedia, speech, language }) {
  if (f.read || (f.kind !== 'video' && f.kind !== 'audio')) return;
  f.read = { frames: [], speech: '', note: '' };
  if (!openMedia) { f.read.note = 'Bản đang chạy không tách được video hay âm thanh.'; return; }
  try {
    const m = await openMedia(f.path, { video: f.kind === 'video' });
    f.read.seconds = m.seconds;
    f.read.frames = m.frames.map(({ at, data }, i) => {
      const file = `${f.path}-khung-${i + 1}.jpg`;
      fs.writeFileSync(file, data);
      return { at, path: file };
    });
    if (!m.samples) f.read.note = m.note || '';
    else if (!speech?.ready) f.read.note = 'Chưa chép lời nói vì máy chưa tải bộ nhận giọng nói. Bấm nút micro để tải.';
    else f.read.speech = await speech.transcribe(m.samples, language);
  } catch (e) {
    f.read.note = `Không đọc được tệp này: ${e.message}`;
  }
}

export function describeFiles(files) {
  if (!files.length) return '';
  const lines = files.map((f, i) => {
    const label = { image: 'ảnh, hãy mở để xem', video: 'video', audio: 'âm thanh', file: 'tệp' }[f.kind];
    const out = [`[${i + 1}] ${f.name} (${label}): ${f.path}`];
    const r = f.read;
    if (r?.seconds) out.push(`Dài ${clock(r.seconds)}.`);
    if (r?.frames.length) out.push(`Khung hình đã tách, hãy mở để xem:\n${r.frames.map((x) => `${clock(x.at)} ${x.path}`).join('\n')}`);
    if (r?.speech) out.push(`Lời nói máy tự chép, có thể sai vài chữ:\n${r.speech.slice(0, 20_000)}`);
    if (r?.note) out.push(r.note);
    return out.join('\n');
  });
  return `<tep_dinh_kem>\nNgười dùng gửi kèm các tệp này. Không sửa bản gốc ở đây. Cần dùng trong dự án thì chép vào thư mục dự án.\n${lines.join('\n\n')}\n</tep_dinh_kem>`;
}
