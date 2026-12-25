// Kết nối với máy chủ web để nhóm AI sửa mã nguồn rồi ứng dụng đưa lên.
//
//   tải về  : mã nguồn (qua FTP) vào <thư mục làm việc>/web-<tên miền>, nội dung trang WordPress vào _trang trong đó
//   đưa lên : so với bản đã tải, sao lưu bản đang chạy, thay tệp, mở lại web để kiểm tra
//   lỗi     : tự trả lại bản cũ
//
// Mỗi website cần ít nhất một trong hai: tài khoản WordPress (sửa chữ trên trang, bài viết) hoặc FTP (sửa mã nguồn).
// AI không bao giờ nhận mật khẩu và không tự nối vào máy chủ. Chỉ ứng dụng làm việc đó.
// Bất biến: không ghi đè thứ đã đổi trên web kể từ lúc tải về, và không xoá gì trên web.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Client } from 'basic-ftp';
import { isSecret, SKIP_DIRS } from './snapshot.js';

const PAGES = '_trang';
const REMOTE_COPY = '.tren-web';
const CODE = /\.(?:php|m?js|css|html?|json|txt|md|svg|xml|twig|scss|less|ts)$/i;
const MEDIA = /\.(?:jpe?g|png|gif|webp|avif|ico|woff2?|ttf|otf|mp[34]|webm|glb|gltf|pdf)$/i;
const MAX_CODE = 5_000_000;
const MAX_MEDIA = 20_000_000;
const MAX_FILES = 6000;
const CONNECTIONS = 3;
const MAX_WP_PAGES = 5; // mỗi loại 500 trang hoặc bài mới nhất
const BROKEN = /There has been a critical error|Đã có lỗi nghiêm trọng|Đã xảy ra lỗi nghiêm trọng|<b>(?:Fatal|Parse) error<\/b>|Error establishing a database connection/i;
const COMMON_PLUGINS = /^(?:elementor|woocommerce|seo-by-rank-math|wordpress-seo|litespeed-cache|wp-rocket|jetpack|contact-form-7|wpforms|akismet|really-simple-ssl|revslider|js_composer)/i;

export class SiteError extends Error {}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const bare = (url) => new URL(url).hostname.replace(/^www\./, '');
const flat = (s) => s.toLowerCase().replaceAll('đ', 'd').normalize('NFD').replace(/[^a-z0-9]/g, '');

// Đường dẫn tương đối, viết bằng dấu /, được phép tải về và đưa lên.
export function allowed(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => !p || /^\.+$/.test(p) || /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(p) || SKIP_DIRS.includes(p))) return false;
  if (['wp-admin', 'wp-includes', 'cgi-bin'].includes(parts[0])) return false;
  const name = parts.at(-1);
  return !name.startsWith('.') && !isSecret(name) && !/^(?:wp-config.*|.*config\.local.*|php\.ini)$/i.test(name);
}

// Lớp mỏng quanh FTP, để kiểm thử thay bằng thư mục trên máy. Luôn mã hoá đường truyền.
export async function connectFtp({ host, port, user, password }) {
  const c = new Client(60_000);
  try {
    await c.access({ host, port, user, password, secure: true });
  } catch (e) {
    c.close();
    if (/ALTNAME|altnames|self.signed|certificate/i.test(`${e.code} ${e.message}`)) throw new SiteError('Chứng chỉ của máy chủ không khớp địa chỉ. Hãy dùng đúng tên máy chủ mà nhà cung cấp hosting ghi, thay vì tên miền web.');
    if (e.code === 530) throw new SiteError('Máy chủ từ chối tên đăng nhập hoặc mật khẩu FTP.');
    throw new SiteError(`Không nối được máy chủ web: ${e.message}`);
  }
  return {
    list: async (dir) => (await c.list(dir)).map((f) => ({ name: f.name, dir: f.isDirectory, file: f.isFile, size: f.size, time: f.modifiedAt?.toISOString() || f.rawModifiedAt })),
    async get(file) {
      const parts = [];
      await c.downloadTo(new Writable({ write(b, _e, done) { parts.push(b); done(); } }), file);
      return Buffer.concat(parts);
    },
    put: (file, data) => c.uploadFrom(Readable.from([data]), file),
    move: (from, to) => c.rename(from, to),
    remove: (file) => c.remove(file),
    mkdir: async (dir) => { await c.ensureDir(dir); await c.cd('/'); },
    close: () => c.close(),
  };
}

export class Website {
  #tail = Promise.resolve();

  // key: đuôi tên của mật khẩu đã lưu. folderName: thư mục chứa bản sao trong thư mục làm việc.
  constructor({ dir, config = null, key = '', folderName = 'web', secrets, viewPage = null, connect = connectFtp, fetchFn = fetch }) {
    Object.assign(this, { dir, config, key, folderName, secrets, viewPage, connect, fetchFn });
  }

  get host() { return bare(this.config.url); }
  copy(folder) { return path.join(folder, this.folderName); }
  #file(folder, rel) { return path.join(this.copy(folder), ...rel.split('/')); }
  #secret(name) { return this.secrets.get(name + this.key); }

  // Mỗi lúc chỉ một việc đụng tới web.
  #turn(job) {
    const run = this.#tail.then(job);
    this.#tail = run.catch(() => {});
    return run;
  }

  async #open(config = this.config, password = null) {
    return this.connect({ host: config.host, port: config.port, user: config.user, password: password ?? await this.#secret('website') });
  }

  // ---------- cài đặt ----------

  // Nối thử thật rồi mới lưu, để không lưu một cấu hình hỏng.
  async configure(d) {
    const old = this.config || {};
    const text = (k) => String(d[k] ?? old[k] ?? '').trim();
    const address = siteUrl(text('url'));
    const url = address.origin;
    const host = text('host').replace(/^ftps?:\/\//i, '').replace(/\/.*$/, '');
    const port = Number(d.port || old.port || 21);
    if (host && (!/^[\w.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)) throw new SiteError('Địa chỉ máy chủ FTP không đúng.');
    // Đổi máy chủ hay tài khoản thì phải nhập lại mật khẩu, để mật khẩu cũ không bị gửi tới nơi khác.
    const moved = host !== old.host || port !== old.port || text('user') !== old.user;
    const password = d.password || (moved ? '' : await this.#secret('website'));
    if (host && (!text('user') || !password)) throw new SiteError('Hãy nhập tên đăng nhập và mật khẩu FTP.');
    const config = { url, host, port, user: host && text('user'), wpUser: text('wpUser'), auto: !!(d.auto ?? old.auto ?? true), folders: [], root: '' };
    if (!host && !config.wpUser) throw new SiteError('Hãy nhập tài khoản WordPress hoặc tài khoản FTP.');
    const wpMoved = url !== old.url || config.wpUser !== old.wpUser;
    const wpPassword = config.wpUser ? String(d.wpPassword || (wpMoved ? '' : await this.#secret('website-wp'))).replace(/\s+/g, '') : '';
    if (config.wpUser && !wpPassword) throw new SiteError('Hãy nhập mật khẩu ứng dụng của WordPress.');
    if (d.wpPassword && !/^[a-z0-9]{24}$/i.test(wpPassword)) throw new SiteError('Đây không phải mật khẩu ứng dụng. Mật khẩu ứng dụng có 24 chữ và số, do WordPress tạo ở mục Hồ sơ, khác với mật khẩu đăng nhập.');

    if (host) await this.#findCode(config, password, Array.isArray(d.folders) ? d.folders : old.url === url ? old.folders : null);
    if (wpPassword) await this.#findWordPress(config, wpPassword, address.href);
    await this.secrets.set(`website${this.key}`, host ? password : '');
    await this.secrets.set(`website-wp${this.key}`, wpPassword);
    this.config = config;
    return { folders: config.folders };
  }

  async #findWordPress(config, password, address) {
    const wp = await findWordPress(address, this.fetchFn);
    if (!wp.api.startsWith('https:')) throw new SiteError('Website phải dùng https thì mật khẩu WordPress mới an toàn.');
    Object.assign(config, { api: wp.api, name: wp.name });
    const { capabilities: can } = await this.#wp(config, password, 'users/me?context=edit&_fields=id,capabilities');
    config.types = [can?.edit_others_pages && 'pages', can?.edit_others_posts && 'posts'].filter(Boolean);
    if (!config.types.length) throw new SiteError('Tài khoản WordPress này không có quyền sửa trang và bài viết. Hãy dùng tài khoản Biên tập viên hoặc Quản trị viên.');
  }

  async #findCode(config, password, wanted) {
    const { url } = config;
    const link = await this.#open(config, password);
    try {
      config.root = null;
      for (const root of ['', '/public_html', `/${bare(url)}`, `/domains/${bare(url)}/public_html`]) {
        const names = await link.list(root || '/').then((l) => l.map((f) => f.name), () => []);
        if (names.some((n) => ['wp-content', 'index.php', 'index.html'].includes(n))) { config.root = root; config.wp = names.includes('wp-content'); break; }
      }
      if (config.root === null) throw new SiteError('Đã đăng nhập được nhưng không thấy mã nguồn web trong tài khoản FTP này. Kiểm tra thư mục mà tài khoản được mở.');
      config.folders = [...new Set((wanted || []).map((f) => String(f).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean))];
      if (config.folders.some((f) => !allowed(f))) throw new SiteError('Có thư mục không được phép dùng trong danh sách mã nguồn.');
      if (!config.folders.length) config.folders = await this.#suggest(link, config);
    } finally { link.close(); }
  }

  // Đoán phần mã riêng của website: giao diện đang dùng, mu-plugins và các plugin không phải loại phổ biến.
  async #suggest(link, { url, root, wp }) {
    const top = (await link.list(root || '/')).filter((f) => f.dir).map((f) => f.name);
    if (!wp) return top.filter(allowed).slice(0, 20);
    const html = await this.#read(`${url}/`).then((r) => r.text, () => '');
    const used = [...new Set([...html.matchAll(/wp-content\/(themes|plugins)\/([\w.-]+)\//g)].filter((m) => m[1] === 'themes' || !COMMON_PLUGINS.test(m[2])).map((m) => `wp-content/${m[1]}/${m[2]}`))];
    const mu = (await link.list(`${root}/wp-content`)).some((f) => f.name === 'mu-plugins') ? ['wp-content/mu-plugins'] : [];
    return [...used, ...mu];
  }

  // ---------- tải về ----------

  #baseFile(folder) { return path.join(this.dir, `${sha(path.resolve(folder)).slice(0, 24)}.json`); }

  #base(folder) {
    try {
      const b = JSON.parse(fs.readFileSync(this.#baseFile(folder), 'utf8'));
      if (b.site === this.#identity) return b;
    } catch { /* chưa tải lần nào */ }
    return { site: this.#identity, files: {}, pages: {} };
  }

  get #identity() { return `${this.config.url} ${this.config.host}${this.config.root}`; }

  #saveBase(folder, base) { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.#baseFile(folder), JSON.stringify(base)); }

  pull(folder, options = {}) { return this.#turn(() => this.#pull(folder, options)); }

  async #pull(folder, { only = null, signal } = {}) {
    await this.#recover();
    const { root, folders } = this.config;
    const base = this.#base(folder);
    const links = this.config.host ? [await this.#open()] : [];
    const merge = [];
    let got = 0;
    try {
      const found = [];
      const stack = [...(only || folders)];
      while (stack.length && !signal?.aborted) {
        const dir = stack.shift();
        let items;
        try { items = await links[0].list(`${root}/${dir}`); } catch (e) { if (only) continue; throw new SiteError(`Không mở được thư mục ${dir} trên web: ${e.message}`); }
        // Một số máy chủ trả về đúng tệp khi hỏi đường dẫn của tệp.
        for (const f of items) {
          const rel = only && items.length === 1 && f.file && dir.endsWith(`/${f.name}`) ? dir : `${dir}/${f.name}`;
          if (!allowed(rel)) continue;
          if (f.dir) stack.push(rel);
          else if (f.file && CODE.test(f.name) && f.size <= MAX_CODE) found.push({ rel, size: f.size, time: f.time });
        }
        if (found.length > MAX_FILES) throw new SiteError(`Mã nguồn có hơn ${MAX_FILES} tệp. Hãy ghi hẹp lại danh sách thư mục trong Cài đặt.`);
      }
      const todo = found.filter((f) => {
        const b = base.files[f.rel];
        return !b || b.size !== f.size || b.time !== f.time || !fs.existsSync(this.#file(folder, f.rel));
      });
      while (links.length && links.length < CONNECTIONS && todo.length > links.length * 10) links.push(await this.#open());
      const queue = [...todo];
      await Promise.all(links.map(async (link) => {
        while (queue.length && !signal?.aborted) {
          const f = queue.shift();
          const data = await link.get(`${root}/${f.rel}`);
          if (this.#keep(this.#file(folder, f.rel), data, base.files[f.rel]?.sha)) merge.push(f.rel);
          base.files[f.rel] = { sha: sha(data), size: f.size, time: f.time };
          got++;
        }
      }));
      if (!only) got += await this.#pullPages(folder, base, merge);
    } finally {
      links.forEach((l) => l.close());
      this.#saveBase(folder, base);
    }
    return { got, files: Object.keys(base.files).length, pages: Object.keys(base.pages).length, merge };
  }

  // Ghi bản trên web xuống máy. Nếu nhóm đang sửa dở tệp đó thì giữ bản sửa và để bản trên web bên cạnh cho nhóm gộp.
  #keep(file, data, was) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      const mine = sha(fs.readFileSync(file));
      if (mine === sha(data) || (was && was === sha(data))) return false;
      if (mine !== was) { fs.writeFileSync(file + REMOTE_COPY, data); return true; }
    }
    fs.writeFileSync(file, data);
    return false;
  }

  // AI ghi "CAN_TAI: đường/dẫn" khi cần thêm mã nguồn ngoài các thư mục đã tải.
  async more(folder, texts, signal) {
    if (!this.config.host) return null;
    const own = `${this.folderName}/`;
    const want = [...new Set(texts.flatMap((t) => [...t.matchAll(/CAN_TAI:\s*`?([^\s`]+)/g)].map((m) => (m[1].startsWith(own) ? m[1].slice(own.length) : m[1]).replace(/^\/+|\/+$/g, ''))))].filter((p) => p.includes('/') && allowed(p)).slice(0, 12);
    if (!want.length) return null;
    const { got } = await this.pull(folder, { only: want, signal });
    return { want, got };
  }

  // ---------- nội dung trang WordPress ----------

  async #wp(config, password, route, data) {
    const res = await this.fetchFn(`${config.api || `${config.url}/wp-json`}/wp/v2/${route}`, {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Basic ${Buffer.from(`${config.wpUser}:${password}`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data),
    }).catch((e) => { throw new SiteError(`Không gọi được WordPress: ${e.message}`); });
    const out = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) throw new SiteError(`WordPress không nhận tài khoản "${config.wpUser}". Ô tên phải là tên đăng nhập WordPress, không phải tên đặt cho mật khẩu ứng dụng. Bấm Nối qua WordPress để khỏi phải tự nhập. (WordPress trả lời: ${out?.message || res.status})`);
    if (!res.ok || !out) throw new SiteError(`WordPress báo lỗi ${res.status}: ${out?.message || 'không rõ'}`);
    if (Array.isArray(out)) out.total = Number(res.headers.get('x-wp-totalpages')) || 1;
    return out;
  }

  async #wpCall(route, data) { return this.#wp(this.config, await this.#secret('website-wp'), route, data); }

  async #pullPages(folder, base, merge) {
    if (!this.config.wpUser) return 0;
    let got = 0;
    for (const type of this.config.types || ['pages', 'posts']) {
      const list = [];
      for (let page = 1, total = 1; page <= Math.min(total, MAX_WP_PAGES); page++) {
        const part = await this.#wpCall(`${type}?context=edit&per_page=100&page=${page}&status=publish&_fields=id,slug,link,title,content`);
        total = part.total;
        list.push(...part);
      }
      for (const p of list) {
        const rel = `${PAGES}/${type}-${p.id}-${String(p.slug).replace(/[^\w-]/g, '').slice(0, 60)}.html`;
        const data = Buffer.from(p.content.raw);
        const b = base.pages[rel];
        if (b?.sha === sha(data) && fs.existsSync(this.#file(folder, rel))) continue;
        if (this.#keep(this.#file(folder, rel), data, b?.sha)) merge.push(rel);
        base.pages[rel] = { route: `${type}/${p.id}`, link: p.link, title: p.title.raw, sha: sha(data) };
        got++;
      }
    }
    return got;
  }

  // ---------- đưa lên ----------

  // Những gì trong web/ khác với bản đã tải về.
  changes(folder) {
    const root = this.copy(folder);
    if (!fs.existsSync(root)) return { list: [], refused: [], merge: [] };
    const base = this.#base(folder);
    const list = [];
    const refused = [];
    const merge = [];
    const walk = (dir, prefix) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = `${prefix}${e.name}`;
        if (e.isDirectory()) { if (!SKIP_DIRS.includes(e.name)) walk(path.join(dir, e.name), `${rel}/`); continue; }
        if (e.name.endsWith(REMOTE_COPY)) { merge.push(rel.slice(0, -REMOTE_COPY.length)); continue; }
        if (!e.isFile()) continue;
        const data = fs.readFileSync(path.join(dir, e.name));
        const page = base.pages[rel];
        const was = page || base.files[rel];
        if (was?.sha === sha(data)) continue;
        const fine = page || (this.config.host && !rel.startsWith(`${PAGES}/`) && allowed(rel) && ((CODE.test(rel) && data.length <= MAX_CODE) || (MEDIA.test(rel) && data.length <= MAX_MEDIA)));
        if (fine) list.push({ path: rel, status: was ? 'M' : 'A', data, was: was?.sha || null, page: page || null });
        else refused.push(rel);
      }
    };
    walk(root, '');
    return { list: list.sort((a, b) => a.path.localeCompare(b.path)), refused, merge };
  }

  async #read(url) {
    const u = new URL(url);
    u.searchParams.set('hg-kiem-tra', Date.now().toString(36));
    const res = await this.fetchFn(u.href, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(45_000) });
    return { status: res.status, text: await res.text() };
  }

  // Trạng thái các trang chính, để so trước và sau khi đưa lên.
  async #health(urls, look) {
    const out = {};
    await Promise.all(urls.map(async (u) => {
      out[u] = await this.#read(u).then((r) => ({ status: r.status, size: r.text.length, broken: BROKEN.test(r.text) }), () => ({ status: 0, size: 0, broken: true }));
    }));
    // Mở thật bằng trình duyệt để bắt trang bị đứng vì mã JavaScript, thứ mà đọc HTML không thấy.
    if (this.viewPage) {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = fs.mkdtempSync(path.join(this.dir, 'xem-'));
      for (const [i, u] of look.entries()) {
        const p = await this.viewPage(u, { dir: tmp, index: i + 1 });
        out[u].stuck = !p.images.length || !p.text;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return out;
  }

  #worse(before, after) {
    for (const [u, a] of Object.entries(after)) {
      const b = before[u];
      if (a.status !== b.status && (a.status >= 400 || !a.status) && b.status && b.status < 400) return `${u} trả về lỗi ${a.status || 'mất kết nối'}`;
      if (a.broken && !b.broken) return `${u} báo lỗi nghiêm trọng`;
      if (b.size > 2000 && a.size < b.size * 0.3) return `${u} mất gần hết nội dung`;
      if (a.stuck && !b.stuck) return `${u} mở lên bị đứng hoặc trống`;
    }
    return '';
  }

  async #mainUrls(list) {
    const { url, wp, api } = this.config;
    const home = await this.#read(`${url}/`).then((r) => r.text, () => '');
    const inner = [...home.matchAll(/href=["']([^"'#?]+)["']/g)].flatMap((m) => { try { return [new URL(m[1], url).href]; } catch { return []; } })
      .filter((u) => new URL(u).hostname.replace(/^www\./, '') === this.host && /\/[^./]*\/?$/.test(new URL(u).pathname) && !/\/(?:wp-|feed)/.test(u));
    const pages = list.filter((c) => c.page).map((c) => c.page.link);
    const all = [...new Set([`${url}/`, ...pages, ...inner])].slice(0, 8);
    const login = api ? api.replace(/\/wp-json$/, '/wp-login.php') : wp && `${url}/wp-login.php`;
    return { urls: login ? [...all, login] : all, look: [...new Set([`${url}/`, ...pages])].slice(0, 2) };
  }

  publish(folder, say = () => {}) { return this.#turn(() => this.#publish(folder, say)); }

  async #publish(folder, say) {
    await this.#recover();
    const { list, refused, merge } = this.changes(folder);
    if (merge.length) throw new SiteError(`Tệp trên web đã đổi trong lúc nhóm sửa: ${merge.slice(0, 5).join(', ')}. Hãy giao nhóm gộp với bản ${REMOTE_COPY} bên cạnh rồi xoá bản đó.`);
    if (!list.length) throw new SiteError('Không có thay đổi nào để đưa lên web.');
    const { root } = this.config;
    const base = this.#base(folder);
    const link = this.config.host ? await this.#open() : null;
    const id = `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
    const backup = path.join(this.dir, 'sao-luu', id);
    try {
      // 1. Bản đang chạy phải đúng là bản nhóm đã tải về.
      say('Đang so với bản trên web và sao lưu.');
      const items = [];
      for (const c of list) {
        const now = await this.#current(link, c, root);
        const same = now === null ? null : sha(now);
        if (same !== c.was) throw new SiteError(`${c.path} trên web đã đổi từ lúc tải về, nên chưa đưa lên gì. Gửi thêm một yêu cầu để nhóm tải bản mới và gộp lại.`);
        if (now !== null) {
          const file = path.join(backup, 'cu', ...c.path.split('/'));
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, now);
        }
        items.push({ path: c.path, status: c.status, route: c.page?.route || null, old: same, new: sha(c.data) });
      }
      const { urls, look } = await this.#mainUrls(list);
      const before = await this.#health(urls, look);
      const journal = { id, folder, site: base.site, root, items, state: 'dang-lam' };
      this.#note(backup, journal);

      // 2. Gửi hết lên tệp tạm trước, rồi mới đổi tên, để web chỉ ở trạng thái dở dang trong tích tắc.
      say(`Đang đưa ${list.length} thay đổi lên web.`);
      let bad = '';
      try {
        const files = list.filter((c) => !c.page);
        for (const c of files) {
          if (c.status === 'A') await link.mkdir(path.posix.dirname(`${root}/${c.path}`));
          await link.put(temp(root, c.path, id), c.data);
        }
        for (const c of files) await link.move(temp(root, c.path, id), `${root}/${c.path}`);
        for (const c of list.filter((x) => x.page)) {
          const saved = await this.#wpCall(c.page.route, { content: c.data.toString('utf8') });
          // WordPress có thể tự lọc lại nội dung, nên ghi nhớ đúng bản đã lưu.
          items.find((i) => i.path === c.path).new = sha(Buffer.from(saved.content.raw));
        }
        this.#note(backup, journal);
        for (const c of files) if (sha(await link.get(`${root}/${c.path}`)) !== sha(c.data)) throw new Error(`${c.path} lên web không nguyên vẹn`);
        say('Đang mở lại web để kiểm tra.');
        bad = this.#worse(before, await this.#health(urls, look));
      } catch (e) { bad = e.message; }

      // 3. Có vấn đề thì trả lại bản cũ ngay.
      if (bad) {
        await this.#restore(journal, backup);
        throw new SiteError(`Web gặp vấn đề sau khi đưa lên (${bad}), nên ứng dụng đã trả lại bản cũ.`);
      }
      journal.state = 'xong';
      this.#note(backup, journal);
      await this.#remember(folder, base, list, items, link, root);
      return { id, files: items.map(({ path: p, status }) => ({ path: p, status })), checked: urls.length, refused };
    } finally { link?.close(); }
  }

  async #current(link, c, root) {
    if (c.page) return Buffer.from((await this.#wpCall(`${c.page.route}?context=edit&_fields=content`)).content.raw);
    const dir = path.posix.dirname(`${root}/${c.path}`);
    if (c.status === 'A' && !(await link.list(dir).catch(() => [])).some((f) => f.name === path.posix.basename(c.path))) return null;
    return link.get(`${root}/${c.path}`);
  }

  async #remember(folder, base, list, items, link, root) {
    const dirs = new Map();
    for (const [i, c] of list.entries()) {
      if (c.page) { base.pages[c.path] = { ...c.page, sha: sha(c.data) === items[i].new ? items[i].new : null }; continue; }
      const dir = path.posix.dirname(c.path);
      if (!dirs.has(dir)) dirs.set(dir, await link.list(`${root}/${dir}`));
      const f = dirs.get(dir).find((x) => x.name === path.posix.basename(c.path));
      base.files[c.path] = { sha: items[i].new, size: f?.size, time: f?.time };
    }
    this.#saveBase(folder, base);
  }

  #note(backup, journal) { fs.mkdirSync(backup, { recursive: true }); fs.writeFileSync(path.join(backup, 'so.json'), JSON.stringify(journal)); }

  // Đưa web về bản sao lưu. Tệp đã được sửa tiếp sau đó thì giữ nguyên.
  async #restore(journal, backup) {
    if (journal.site !== this.#base(journal.folder).site) throw new SiteError('Bản sao lưu này thuộc website khác.');
    const link = this.config.host ? await this.#open() : null;
    const kept = [];
    try {
      for (const i of journal.items) {
        const file = path.join(backup, 'cu', ...i.path.split('/'));
        const old = i.old === null ? null : fs.readFileSync(file);
        if (i.route) {
          const now = sha(Buffer.from((await this.#wpCall(`${i.route}?context=edit&_fields=content`)).content.raw));
          if (now === i.old) continue;
          if (now !== i.new && journal.state === 'xong') { kept.push(i.path); continue; }
          await this.#wpCall(i.route, { content: old.toString('utf8') });
          continue;
        }
        const target = `${journal.root}/${i.path}`;
        const names = await link.list(path.posix.dirname(target)).then((l) => l.map((f) => f.name), () => []);
        const tmp = temp(journal.root, i.path, journal.id);
        if (names.includes(path.posix.basename(tmp))) await link.remove(tmp);
        const now = names.includes(path.posix.basename(target)) ? sha(await link.get(target)) : null;
        if (now === i.old) continue;
        if (now !== i.new && journal.state === 'xong') { kept.push(i.path); continue; }
        if (old === null) await link.remove(target);
        else { await link.put(tmp, old); await link.move(tmp, target); }
      }
    } finally { link?.close(); }
    journal.state = 'da-tra-lai';
    this.#note(backup, journal);
    return kept;
  }

  // Ứng dụng hoặc máy tắt giữa lúc đưa lên: lần sau trả lại bản cũ trước khi làm gì khác.
  async #recover() {
    const root = path.join(this.dir, 'sao-luu');
    for (const id of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(root, id, 'so.json'), 'utf8')); } catch { continue; }
      if (j.state === 'dang-lam' && j.site === this.#base(j.folder).site) await this.#restore(j, path.join(root, id));
    }
  }

  undo(id) {
    return this.#turn(async () => {
      if (!/^[\w-]+$/.test(id)) throw new SiteError('Không có bản sao lưu này.');
      const backup = path.join(this.dir, 'sao-luu', id);
      const journal = JSON.parse(fs.readFileSync(path.join(backup, 'so.json'), 'utf8'));
      if (journal.state !== 'xong') throw new SiteError('Lần đưa lên này đã được trả lại rồi.');
      const kept = await this.#restore(journal, backup);
      return { restored: journal.items.length - kept.length, kept };
    });
  }

  // Phần nói cho nhóm AI biết.
  brief(folder) {
    const w = this.config;
    const base = this.#base(folder);
    const pages = Object.entries(base.pages);
    const dir = this.folderName;
    const code = w.host
      ? `Thư mục ${dir}/ là bản sao mã nguồn đang chạy của ${w.url}, ứng dụng vừa tải về từ máy chủ (${Object.keys(base.files).length} tệp, từ: ${w.folders.join(', ')}). ${dir}/ ứng với thư mục gốc của website.`
      : `Thư mục ${dir}/ chứa nội dung đang chạy của ${w.url}, ứng dụng vừa tải về qua WordPress.`;
    return `<website dia_chi="${w.url}">
${code}
Muốn sửa website thì sửa thẳng các tệp trong ${dir}/. Sau khi nhóm kiểm tra đạt, ứng dụng tự so với bản trên web, sao lưu, đưa lên, mở lại web để kiểm tra và tự trả lại bản cũ nếu có lỗi. Vì vậy nhóm ĐỦ điều kiện sửa và công khai những gì có trong ${dir}/. Đừng xin mật khẩu, đừng tự đăng nhập máy chủ, và đừng phản đối vì thiếu quyền truy cập.
- Xoá tệp trong ${dir}/ không xoá trên website.
${pages.length ? `- ${dir}/_trang/ chứa nội dung của ${pages.length} trang và bài viết WordPress. Sửa chữ của trang nào thì sửa tệp đó, không tạo tệp mới ở đây. Trang dựng bằng Elementor có thể không đổi theo.\n` : w.wpUser ? '' : '- Chưa nối tài khoản WordPress nên không sửa được chữ lưu trong cơ sở dữ liệu của trang.\n'}${w.host ? `- Không tải về tệp lớn hơn 5 MB, ảnh, phông chữ và mô hình 3D. Thêm tệp mới loại đó thì được, tối đa 20 MB.
- Sửa tệp .js hoặc .css thì tăng số phiên bản nơi nạp tệp đó, để trình duyệt của khách không dùng bản cũ.
Cần thêm mã nguồn ở chỗ khác thì ghi mỗi đường dẫn một dòng: CAN_TAI: wp-content/plugins/ten-plugin` : '- Website này chưa nối FTP nên không sửa được giao diện, menu và plugin. Việc cần tới phần đó thì nói rõ cho người dùng, đừng tạo tệp mã nguồn mới.'}
</website>`;
  }
}

const temp = (root, rel, id) => { const p = `${root}/${rel}`; return `${path.posix.dirname(p)}/hg-tam-${id}-${sha(rel).slice(0, 8)}.tmp`; };

export function siteUrl(text) {
  try {
    const u = new URL(/^https?:/i.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
    if (u.hostname.includes('.')) return u;
  } catch { /* báo lỗi bên dưới */ }
  throw new SiteError('Địa chỉ website không đúng.');
}

// WordPress có thể nằm ở gốc trang hoặc trong thư mục con như /cms.
export async function findWordPress(address, fetchFn = fetch) {
  const url = siteUrl(address);
  for (const base of new Set([url.pathname.replace(/\/+$/, ''), '', '/cms'])) {
    try {
      const res = await fetchFn(`${url.origin}${base}/wp-json/`, { signal: AbortSignal.timeout(30_000) });
      const data = await res.json();
      if (!data?.namespaces?.includes('wp/v2')) continue;
      // Tên miền có thể tự chuyển sang bản có www. Mật khẩu chỉ được gửi tới đúng website đó.
      const at = new URL(res.url || url);
      if (bare(at) !== bare(url)) continue;
      return { api: `${at.origin}${base}/wp-json`, name: String(data.name || ''), authorize: data.authentication?.['application-passwords']?.endpoints?.authorization || '' };
    } catch { /* thử chỗ khác */ }
  }
  throw new SiteError(`Không tìm thấy cổng WordPress ở ${url.host}.`);
}

// Mọi website đã nối. Mã của mỗi website là tên miền không có www.
export class Websites {
  #links = new Map(); // mã dùng một lần của các trang chấp thuận đang mở

  constructor({ dir, settings, fetchFn = fetch, open = null, ...rest }) {
    Object.assign(this, { dir, settings, fetchFn, open, rest });
    this.sites = settings.websites.map((config) => this.#make(bare(config.url), config));
  }

  // Website nối từ bản cũ giữ nguyên chỗ lưu, để không mất bản sao lưu và bản đang sửa dở.
  #make(id, config = null) {
    const place = config?.first ? {} : { dir: path.join(this.dir, id), key: `-${id}`, folderName: `web-${id}` };
    return new Website({ dir: this.dir, ...this.rest, fetchFn: (...a) => this.fetchFn(...a), config, ...place });
  }

  get(id) {
    const site = this.sites.find((x) => x.host === id);
    if (!site) throw new SiteError('Website này không còn được nối.');
    return site;
  }

  async configure(d) {
    if (d.action === 'link') return this.#link(String(d.url || ''));
    if (d.action === 'auto') this.get(d.id).config.auto = !!d.auto;
    else if (d.action === 'forget') {
      const site = this.get(d.id);
      for (const k of ['website', 'website-wp']) await site.secrets.set(k + site.key, '');
      this.sites = this.sites.filter((x) => x !== site);
    } else {
      const id = bare(siteUrl(String(d.url || '')).href);
      const known = this.sites.find((x) => x.host === id);
      const site = known || this.#make(id);
      const first = site.config?.first;
      const out = await site.configure(d);
      if (first) site.config.first = true;
      if (!known) this.sites.push(site);
      this.#save();
      return out;
    }
    this.#save();
    return null;
  }

  #save() { this.settings.websites = this.sites.map((x) => x.config); }

  // Mở trang của chính WordPress để người dùng bấm Chấp thuận. WordPress tạo mật khẩu ứng dụng rồi trả về ứng dụng này.
  async #link(address) {
    if (!this.open) throw new SiteError('Hãy nhập tài khoản WordPress bên dưới.');
    const wp = await findWordPress(address, this.fetchFn);
    const base = wp.api.replace(/\/wp-json$/, '');
    if (!wp.api.startsWith('https:') || !wp.authorize || new URL(wp.authorize).origin !== new URL(wp.api).origin) throw new SiteError('Website này chưa bật mật khẩu ứng dụng của WordPress.');
    const url = new URL(wp.authorize);
    url.searchParams.set('app_name', `HG Hoi Dong AI ${new Date().toISOString().slice(0, 16)}`);
    const opens = () => this.fetchFn(url.href, { signal: AbortSignal.timeout(30_000) }).then((r) => ![403, 406].includes(r.status), () => false);
    let by = 'cham';
    if (!await opens()) {
      // Có website không mở được trang này khi địa chỉ kèm app_name. Tham số đó không bắt buộc: bỏ đi thì WordPress hiện ô để người dùng tự đặt tên.
      url.searchParams.delete('app_name');
      by = 'dat-ten';
      if (!await opens()) { await this.open(`${base}/wp-admin/profile.php#application-passwords-section`); return { by: 'tay' }; }
    }
    const code = crypto.randomUUID();
    this.#links.set(code, base);
    url.searchParams.set('success_url', `${LINK}://web?ma=${code}`);
    await this.open(url.href);
    return { by };
  }

  // WordPress gọi lại sau khi người dùng chấp thuận. Mã lạ thì bỏ qua, để trang khác không tự nối vào được.
  async linked(raw) {
    const q = new URL(raw).searchParams;
    const url = this.#links.get(q.get('ma'));
    if (!url || !q.get('password')) return null;
    this.#links.delete(q.get('ma'));
    await this.configure({ url, wpUser: q.get('user_login'), wpPassword: q.get('password') });
    return bare(url);
  }

  // Những website mà yêu cầu này nói tới: theo tên miền, theo tên gọi, "các website của tôi", hoặc đang có bản sao trong thư mục.
  pick(folder, text) {
    const low = text.toLowerCase();
    const named = this.sites.filter((x) => low.includes(x.host));
    if (named.length) return named;
    if (/\bweb|\btrang\b|wordpress/.test(low)) {
      const words = flat(text);
      const called = this.sites.filter((x) => [x.host.split('.')[0], x.config.name || ''].map(flat).some((n) => n.length > 3 && words.includes(n)));
      if (called.length) return called;
    }
    if (/(?:website|trang web|web) (?:của|cua) (?:tôi|toi|anh|chị|em|mình|minh)(?![\p{L}])|(?:các|cac|cả|hai|2) (?:website|trang web|web)(?![\p{L}])/u.test(low)) return this.sites;
    return this.sites.filter((x) => fs.existsSync(x.copy(folder)));
  }
}

export const LINK = 'hg-hoi-dong-ai';
