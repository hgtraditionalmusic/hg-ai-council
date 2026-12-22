// Thử với AI thật (có tốn lượt dùng): cả nhóm cùng xem một trang web, xem ảnh đính kèm, dừng ở phương án, không sửa gì.
//   npx electron -- scripts/thu-web.mjs <địa chỉ web> <ảnh hoặc video> codex antigravity
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app as electron } from 'electron';
import { App } from '../src/core/app.js';
import { openMedia, registerMedia } from '../src/main/media.js';
import { viewPage } from '../src/main/viewer.js';

const [web, attached, ...agents] = process.argv.slice(process.argv.findIndex((a) => a.endsWith('thu-web.mjs')) + 1);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg thu web '));
const out = path.join(root, 'ket-qua.txt');
const say = (t) => { fs.appendFileSync(out, `${t}\n`); process.stdout.write(`${t}\n`); };
registerMedia();
electron.on('window-all-closed', () => {});
electron.whenReady().then(async () => {
  const project = path.join(root, 'dự án');
  fs.mkdirSync(project);
  const app = new App({ dataDir: path.join(root, 'data'), viewPage, openMedia });
  app.settings.hermesReserve = false;
  const { id } = app.createSession(project);
  app.setLevel(id, 'read');
  const files = attached && attached !== '-' ? [(await app.attach(id, path.basename(attached), fs.createReadStream(attached))).id] : [];
  const done = new Promise((r) => { app.once('finished', r); });
  app.send(id, { mode: 'council', agents, files, text: `Xem kỹ ${web} rồi đưa ra lời khuyên chỉnh sửa giao diện và nội dung.${files.length ? ' Tả ngắn tệp đính kèm.' : ''}` });
  // Ghi ngay khi từng AI trả lời, để dừng giữa chừng vẫn còn kết quả.
  const told = new Set();
  const tell = (m) => {
    if (m.status === 'running' || told.has(m.id)) return;
    told.add(m.id);
    say(`\n[${m.role}${m.agent ? ` ${m.agent}` : ''}${m.phase ? ` ${m.phase}` : ''}] ${m.status} ${m.ms ? `${Math.round(m.ms / 1000)}s` : ''}`);
    if (m.tools?.length) say(`  thao tác: ${m.tools.join(' | ').slice(0, 1200)}`);
    say(`  ${(m.error || m.text).slice(0, m.phase === 'vote' ? 4000 : 1800).replace(/\n/g, '\n  ')}`);
    if (m.votes) say(`  thống nhất: ${m.agreed} ${m.reason || ''}`);
  };
  app.on('event', (e) => { if (e.message) tell(e.message); });
  (await done).messages.forEach(tell);
  app.close();
  say(`\nKết quả lưu ở: ${out}`);
  electron.exit(0);
}).catch((e) => { say(e.stack); electron.exit(1); });
