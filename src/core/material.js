// Tài liệu chung cho cả nhóm: danh sách tệp trong thư mục và các trang web nhắc tới trong yêu cầu.
// Mỗi AI có bộ công cụ khác nhau, nên ứng dụng tự lấy rồi đưa cho tất cả cùng một bản.
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from './agents.js';
import { isSecret, SKIP_DIRS } from './snapshot.js';

const FIRST_PAGES = 6;
const MORE_PAGES = 6;
const AT_ONCE = 3;
const TLD = 'vn|com|net|org|info|io|dev|app|edu|gov|asia|shop|store|online|site|biz|me|co|ai';
const LINK = new RegExp(`https?://[^\\s<>"'\`)\\]}]+|(?<![\\w@./\\\\-])(?:[a-z0-9-]+\\.)+(?:${TLD})(?![\\w-]|\\.\\w)(?:/[^\\s<>"'\`)\\]}]*)?`, 'gi');

export function findUrls(text) {
  const out = [];
  for (const [raw] of String(text).matchAll(LINK)) {
    const clean = raw.replace(/[.,;:!?…]+$/, '');
    try {
      const u = new URL(/^https?:/i.test(clean) ? clean : `https://${clean}`);
      if (!out.includes(u.href)) out.push(u.href);
    } catch { /* không phải địa chỉ web */ }
  }
  return out;
}

const host = (u) => new URL(u).hostname.replace(/^www\./, '');
// Bỏ tham số truy vấn vì cùng một trang hay có nhiều biến thể.
const same = (u) => { const x = new URL(u); return `${host(u)}${x.pathname.replace(/\/+$/, '')}${x.hash.startsWith('#/') ? x.hash : ''}`; };
const ASSET = /\.(?:jpe?g|png|gif|webp|svg|pdf|zip|mp[34]|xml|ico|css|js)$/i;

export class Material {
  constructor({ folder, dir, view = null, signal }) {
    Object.assign(this, { folder, dir, view, signal });
    this.pages = [];
    this.hosts = new Set();
    this.left = MORE_PAGES;
    this.wanted = false;
  }

  // Mở các trang người dùng nhắc tới, rồi thêm vài trang chính cùng website.
  async open(request) {
    const urls = findUrls(request).slice(0, FIRST_PAGES);
    if (!urls.length) return [];
    this.wanted = true;
    if (!this.view) return [];
    urls.forEach((u) => this.hosts.add(host(u)));
    const first = await this.#visit(urls);
    const next = first.flatMap((p) => p.links).filter((u) => this.#allowed(u));
    return first.concat(await this.#visit(next.slice(0, FIRST_PAGES * 10), FIRST_PAGES - first.length));
  }

  // AI ghi "CAN_XEM: địa chỉ" khi cần xem thêm. Chỉ mở trang cùng website với yêu cầu của người dùng,
  // để nội dung trong trang không dẫn ứng dụng đi nơi khác.
  async more(texts) {
    if (!this.view || !this.left) return [];
    const urls = texts.flatMap((t) => [...t.matchAll(/CAN_XEM:\s*(\S+)/g)].flatMap((m) => findUrls(m[1]))).filter((u) => this.#allowed(u));
    const got = await this.#visit(urls, this.left);
    this.left -= got.length;
    return got;
  }

  #allowed(u) { return this.hosts.has(host(u)) && !ASSET.test(new URL(u).pathname); }

  async #visit(urls, limit = urls.length) {
    const known = new Set(this.pages.flatMap((p) => [same(p.asked), same(p.url)]));
    const todo = [];
    for (const u of urls) {
      if (todo.length >= limit) break;
      if (!known.has(same(u))) { known.add(same(u)); todo.push(u); }
    }
    if (todo.length) fs.mkdirSync(this.dir, { recursive: true });
    const from = this.pages.length;
    const got = new Array(todo.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, todo.length) }, async () => {
      while (i < todo.length && !this.signal?.aborted) {
        const n = i++;
        const index = from + n + 1;
        const p = await this.view(todo[n], { dir: this.dir, index, signal: this.signal });
        const file = path.join(this.dir, `trang-${index}.txt`);
        fs.writeFileSync(file, `${p.url}\n${p.title}\n${p.description}\n\n${p.text}`);
        got[n] = { ...p, asked: todo[n], index, file };
      }
    }));
    const done = got.filter(Boolean);
    this.pages.push(...done);
    return done;
  }

  get seen() { return this.pages.filter((p) => p.images.length); }

  // Thư mục cần mở thêm quyền đọc cho CLI.
  get dirs() { return this.pages.length ? [this.dir] : []; }

  text(agent) {
    const blind = AGENTS[agent]?.cli.readsFiles === false;
    const parts = [`<thu_muc duong_dan="${this.folder}">\n${listing(this.folder)}\n</thu_muc>`];
    if (blind) parts.push(contents(this.folder));
    if (this.pages.length) {
      parts.push(`<trang_web>
Ứng dụng đã mở thật các trang này bằng trình duyệt, khổ máy tính 1440px và điện thoại 390px, không đăng nhập. Hãy mở các tệp ảnh để xem giao diện.
${this.pages.map((p) => `
[${p.index}] ${p.url}
Tiêu đề: ${p.title || '(trống)'}
Mô tả: ${p.description || '(trống)'}
${p.problems.length ? `Vấn đề khi mở: ${p.problems.join('; ')}\n` : ''}Ảnh: ${p.images.join(' | ') || '(không chụp được)'}
Toàn bộ chữ: ${p.file}
Trích: ${p.text.slice(0, blind ? 2500 : 1200).replace(/\s+/g, ' ')}`).join('\n')}
</trang_web>`);
    } else if (this.wanted) {
      parts.push('<trang_web>Lần này ứng dụng không mở được trang web để chụp giao diện. Ai có công cụ web thì tự đọc.</trang_web>');
    }
    return parts.filter(Boolean).join('\n\n');
  }

  save() { return { pages: this.pages.map(({ links, ...p }) => ({ ...p, links: [] })), wanted: this.wanted }; }

  restore(saved) {
    if (saved) { this.pages = saved.pages; this.wanted = saved.wanted; }
    return this;
  }
}

function* walk(root, rel = '', depth = 0) {
  let items;
  try { items = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
  items.sort((a, b) => a.isDirectory() - b.isDirectory() || a.name.localeCompare(b.name));
  for (const e of items) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.includes(e.name) && depth < 4) yield* walk(root, p, depth + 1); }
    else if (e.isFile() && !isSecret(e.name)) yield p;
  }
}

export function listing(root, max = 200) {
  const out = [];
  for (const p of walk(root)) {
    if (out.length === max) { out.push('… (còn nữa)'); break; }
    out.push(p);
  }
  return out.join('\n') || '(thư mục trống)';
}

// Chỉ dành cho AI không có công cụ đọc tệp.
function contents(root, budget = 20_000) {
  const parts = [];
  let left = budget;
  for (const p of walk(root)) {
    if (left < 200) break;
    if (!/\.(?:txt|md|json|csv|html?|css|m?js|cjs|jsx|tsx?|py|ya?ml|toml|php|sql|sh|ps1)$/i.test(p)) continue;
    let s;
    try {
      const file = path.join(root, p);
      if (fs.statSync(file).size > 200_000) continue;
      s = fs.readFileSync(file, 'utf8').slice(0, Math.min(left, 6000));
    } catch { continue; }
    left -= s.length;
    parts.push(`<tep ten="${p}">\n${s}\n</tep>`);
  }
  return parts.join('\n');
}
