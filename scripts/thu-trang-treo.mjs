// Kiểm tra trên Electron thật: trang tải mãi không xong hoặc bị đứng thì bước xem trang vẫn phải kết thúc.
//   npx electron -- scripts/thu-trang-treo.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { viewPage } from '../src/main/viewer.js';

const server = http.createServer((req, res) => {
  if (req.url === '/khong-tra-loi') return;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<title>Trang mẫu</title><h1>Chữ đọc được</h1><img src="/khong-tra-loi">${req.url === '/dung' ? '<script>setTimeout(() => { for (;;); }, 200)</script>' : ''}`);
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-treo-'));
const fail = (why) => { console.error(`HỎNG: ${why}`); app.exit(1); };
app.on('window-all-closed', () => {});
setTimeout(() => fail('bước xem trang bị treo'), 150_000);
server.listen(0, '127.0.0.1', () => app.whenReady().then(async () => {
  const at = (p) => `http://127.0.0.1:${server.address().port}${p}`;
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 3000);
  const [slow, stuck, silent, stopped] = await Promise.all([
    viewPage(at('/'), { dir, index: 1 }), viewPage(at('/dung'), { dir, index: 2 }), viewPage(at('/khong-tra-loi'), { dir, index: 3 }),
    viewPage(at('/khong-tra-loi'), { dir, index: 4, signal: stop.signal }).then(() => performance.now()),
  ]);
  if (!slow.text.includes('Chữ đọc được') || !slow.images.length) return fail(`trang có ảnh tải mãi phải vẫn xem được: ${JSON.stringify(slow)}`);
  if (!stuck.problems.length || !silent.problems.length) return fail('trang hỏng phải có ghi chú vấn đề');
  if (stopped > 30_000) return fail('bấm Dừng phải dừng ngay');
  console.log('Trang treo không làm treo ứng dụng.');
  return app.exit(0);
}).catch((e) => fail(e.stack)));
