// Thử với AI thật trên máy này (có tốn lượt dùng). Cách dùng:
//   node scripts/thu-that.mjs goi claude codex antigravity hermes   gọi thử từng AI, rồi hỏi tiếp để thử giữ mạch
//   node scripts/thu-that.mjs chung codex antigravity               một việc nhỏ ở chế độ làm việc chung
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { App } from '../src/core/app.js';

const [mode, ...agents] = process.argv.slice(2);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg thu that '));
const project = path.join(root, 'dự án');
fs.mkdirSync(project);
const app = new App({ dataDir: path.join(root, 'data') });
const ask = (id, o) => new Promise((resolve) => { app.once('finished', resolve); app.send(id, o); });
const show = (s, from = 0) => s.messages.slice(from).forEach((m) => {
  console.log(`\n[${m.role}${m.agent ? ` ${m.agent}` : ''}${m.phase ? ` ${m.phase}` : ''}${m.kind ? ` ${m.kind}` : ''}] ${m.status} ${m.ms ? `${Math.round(m.ms / 1000)}s` : ''}`);
  if (m.tools?.length) console.log(`  thao tác: ${m.tools.join(' | ')}`);
  console.log(`  ${(m.error || m.text).slice(0, 1500).replace(/\n/g, '\n  ')}`);
  if (m.files) console.log(`  tệp đổi: ${JSON.stringify(m.files)}`);
});

if (mode === 'goi') {
  for (const a of agents) {
    const { id } = app.createSession(project);
    app.setLevel(id, 'read');
    await ask(id, { text: 'Nhớ số 47. Chỉ trả lời đúng một từ: OK', agents: [a] });
    show(await ask(id, { text: 'Số vừa rồi là số mấy? Chỉ trả lời con số.', agents: [a] }));
  }
} else {
  fs.writeFileSync(path.join(project, 'ghi-chu.txt'), 'Lớp đàn tranh: thứ Bảy, 9 giờ.\nLớp sáo trúc: Chủ nhật, 15 giờ.\n');
  app.settings.depth = 'nhanh';
  app.settings.hermesReserve = false;
  const { id } = app.createSession(project);
  const s = await ask(id, { mode: 'council', agents, text: 'Từ ghi-chu.txt, tạo hai tệp: lich.json (mảng gồm lop, ngay, gio) và lich.md (bảng markdown). Chia cho hai AI, mỗi AI một tệp. Không tạo tệp nào khác.' });
  show(s);
  console.log('\nTrong thư mục:');
  for (const f of fs.readdirSync(project)) console.log(`--- ${f}\n${fs.readFileSync(path.join(project, f), 'utf8')}`);
  const report = s.messages.findLast((m) => m.undo);
  if (report) { await app.undo(id, report.id); console.log(`Sau hoàn tác: ${fs.readdirSync(project).join(', ')}`); }
}
app.close();
console.log(`\nThư mục thử: ${root}`);
