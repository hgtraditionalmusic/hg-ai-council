// Kết nối với máy chủ web để nhóm AI sửa mã nguồn rồi ứng dụng đưa lên.
//
//   tải về  : mã nguồn vào <thư mục làm việc>/web, nội dung trang WordPress vào web/_trang
//   đưa lên : so với bản đã tải, sao lưu bản đang chạy, thay tệp, mở lại web để kiểm tra
//   lỗi     : tự trả lại bản cũ
//
// AI không bao giờ nhận mật khẩu và không tự nối vào máy chủ. Chỉ ứng dụng làm việc đó.
// Bất biến: không ghi đè thứ đã đổi trên web kể từ lúc tải về, và không xoá gì trên web.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Client } from 'basic-ftp';
import { isSecret, SKIP_DIRS } from './snapshot.js';

export const WEB = 'web';
const PAGES = '_trang';
const REMOTE_COPY = '.tren-web';
const CODE = /\.(?:php|m?js|css|html?|json|txt|md|svg|xml|twig|scss|less|ts)$/i;
const MEDIA = /\.(?:jpe?g|png|gif|webp|avif|ico|woff2?|ttf|otf|mp[34]|webm|glb|gltf|pdf)$/i;
const MAX_CODE = 5_000_000;
const MAX_MEDIA = 20_000_000;
const MAX_FILES = 6000;
const CONNECTIONS = 3;
const BROKEN = /There has been a critical error|Đã có lỗi nghiêm trọng|Đã xảy ra lỗi nghiêm trọng|<b>(?:Fatal|Parse) error<\/b>|Error establishing a database connection/i;
const COMMON_PLUGINS = /^(?:elementor|woocommerce|seo-by-rank-math|wordpress-seo|litespeed-cache|wp-rocket|jetpack|contact-form-7|wpforms|akismet|really-simple-ssl|revslider|js_composer)/i;

export class SiteError extends Error {}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const inWeb = (folder, rel) => path.join(folder, WEB, ...rel.split('/'));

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

  constructor({ dir, settings, secrets, viewPage = null, connect = connectFtp, fetchFn = fetch }) {
    Object.assign(this, { dir, settings, secrets, viewPage, connect, fetchFn });
  }

  get ready() { return !!this.settings.website?.host; }
  get host() { return this.ready ? new URL(this.settings.website.url).hostname.replace(/^www\./, '') : ''; }

  // Phiên này có đang làm việc với website đã nối không.
  uses(folder, text) { return this.ready && (fs.existsSync(path.join(folder, WEB)) || text.toLowerCase().includes(this.host)); }

  // Mỗi lúc chỉ một việc đụng tới web.
  #turn(job) {
    const run = this.#tail.then(job);
    this.#tail = run.catch(() => {});
    return run;
  }

  async #open(config = this.settings.website, password = null) {
    return this.connect({ host: config.host, port: config.port, user: config.user, password: password ?? await this.secrets.get('website') });
  }

  // ---------- cài đặt ----------

  // Nối thử thật rồi mới lưu, để không lưu một cấu hình hỏng.
  async configure(d) {
    if (d.action === 'forget') {
      this.settings.website = null;
      await this.secrets.set('website', '');
      await this.secrets.set('website-wp', '');
      return null;
    }
    if (d.action === 'auto') { if (this.ready) this.settings.website.auto = !!d.auto; return null; }
    const old = this.settings.website || {};
    const text = (k) => String(d[k] ?? old[k] ?? '').trim();
    let url;
    try { url = new URL(/^https?:/i.test(text('url')) ? text('url') : `https://${text('url')}`).origin; } catch { throw new SiteError('Địa chỉ website không đúng.'); }
    const host = text('host').replace(/^ftps?:\/\//i, '').replace(/\/.*$/, '');
    const port = Number(d.port || old.port || 21);
    if (!/^[\w.-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new SiteError('Địa chỉ máy chủ FTP không đúng.');
    // Đổi máy chủ hay tài khoản thì phải nhập lại mật khẩu, để mật khẩu cũ không bị gửi tới nơi khác.
    const moved = host !== old.host || port !== old.port || text('user') !== old.user;
    const password = d.password || (moved ? '' : await this.secrets.get('website'));
    if (!text('user') || !password) throw new SiteError('Hãy nhập tên đăng nhập và mật khẩu FTP.');
    const config = { url, host, port, user: text('user'), wpUser: text('wpUser'), auto: !!(d.auto ?? old.auto) };
    const wpMoved = url !== old.url || config.wpUser !== old.wpUser;
    const wpPassword = config.wpUser ? d.wpPassword || (wpMoved ? '' : await this.secrets.get('website-wp')) : '';
    if (config.wpUser && !wpPassword) throw new SiteError('Hãy nhập mật khẩu ứng dụng của WordPress.');

    const link = await this.#open(config, password);
    try {
      config.root = null;
      for (const root of ['', '/public_html', `/${this.#bare(url)}`, `/domains/${this.#bare(url)}/public_html`]) {
        const names = await link.list(root || '/').then((l) => l.map((f) => f.name), () => []);
        if (names.some((n) => ['wp-content', 'index.php', 'index.html'].includes(n))) { config.root = root; config.wp = names.includes('wp-content'); break; }
      }
      if (config.root === null) throw new SiteError('Đã đăng nhập được nhưng không thấy mã nguồn web trong tài khoản FTP này. Kiểm tra thư mục mà tài khoản được mở.');
      const wanted = Array.isArray(d.folders) ? d.folders : old.url === url ? old.folders : null;
      config.folders = [...new Set((wanted || []).map((f) => String(f).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean))];
      if (config.folders.some((f) => !allowed(f))) throw new SiteError('Có thư mục không được phép dùng trong danh sách mã nguồn.');
      if (!config.folders.length) config.folders = await this.#suggest(link, config);
    } finally { link.close(); }
    if (wpPassword) await this.#wp(config, wpPassword, 'users/me?context=edit&_fields=id');
    await this.secrets.set('website', password);
    await this.secrets.set('website-wp', wpPassword);
    this.settings.website = config;
    return { folders: config.folders };
  }

  #bare(url) { return new URL(url).hostname.replace(/^www\./, ''); }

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
      if (b.site === `${this.settings.website.url} ${this.settings.website.host}${this.settings.website.root}`) return b;
    } catch { /* chưa tải lần nào */ }
    return { site: `${this.settings.website.url} ${this.settings.website.host}${this.settings.website.root}`, files: {}, pages: {} };
  }

  #saveBase(folder, base) { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.#baseFile(folder), JSON.stringify(base)); }

  pull(folder, options = {}) { return this.#turn(() => this.#pull(folder, options)); }

  async #pull(folder, { only = null, signal } = {}) {
    await this.#recover();
    const { root, folders } = this.settings.website;
    const base = this.#base(folder);
    const links = [await this.#open()];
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
        return !b || b.size !== f.size || b.time !== f.time || !fs.existsSync(inWeb(folder, f.rel));
      });
      while (links.length < CONNECTIONS && todo.length > links.length * 10) links.push(await this.#open());
      const queue = [...todo];
      await Promise.all(links.map(async (link) => {
        while (queue.length && !signal?.aborted) {
          const f = queue.shift();
          const data = await link.get(`${root}/${f.rel}`);
          if (this.#keep(inWeb(folder, f.rel), data, base.files[f.rel]?.sha)) merge.push(f.rel);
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
    const want = [...new Set(texts.flatMap((t) => [...t.matchAll(/CAN_TAI:\s*`?([^\s`]+)/g)].map((m) => m[1].replace(/^web\//, '').replace(/^\/+|\/+$/g, ''))))].filter((p) => p.includes('/') && allowed(p)).slice(0, 12);
    if (!want.length) return null;
    const { got } = await this.pull(folder, { only: want, signal });
    return { want, got };
  }

  // ---------- nội dung trang WordPress ----------

  async #wp(config, password, route, data) {
    const res = await this.fetchFn(`${config.url}/wp-json/wp/v2/${route}`, {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Basic ${Buffer.from(`${config.wpUser}:${password.replace(/\s+/g, '')}`).toString('base64')}`, 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data),
    }).catch((e) => { throw new SiteError(`Không gọi được WordPress: ${e.message}`); });
    const out = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) throw new SiteError('WordPress từ chối tài khoản này. Kiểm tra tên đăng nhập và mật khẩu ứng dụng.');
    if (!res.ok || !out) throw new SiteError(`WordPress báo lỗi ${res.status}: ${out?.message || 'không rõ'}`);
    return out;
  }

  async #wpCall(route, data) { return this.#wp(this.settings.website, await this.secrets.get('website-wp'), route, data); }

  async #pullPages(folder, base, merge) {
    if (!this.settings.website.wpUser) return 0;
    let got = 0;
    for (const type of ['pages', 'posts']) {
      for (const p of await this.#wpCall(`${type}?context=edit&per_page=100&status=publish&_fields=id,slug,link,title,content`)) {
        const rel = `${PAGES}/${type}-${p.id}-${String(p.slug).replace(/[^\w-]/g, '').slice(0, 60)}.html`;
        const data = Buffer.from(p.content.raw);
        const b = base.pages[rel];
        if (b?.sha === sha(data) && fs.existsSync(inWeb(folder, rel))) continue;
        if (this.#keep(inWeb(folder, rel), data, b?.sha)) merge.push(rel);
        base.pages[rel] = { route: `${type}/${p.id}`, link: p.link, title: p.title.raw, sha: sha(data) };
        got++;
      }
    }
    return got;
  }

  // ---------- đưa lên ----------

  // Những gì trong web/ khác với bản đã tải về.
  changes(folder) {
    const root = path.join(folder, WEB);
    if (!this.ready || !fs.existsSync(root)) return { list: [], refused: [], merge: [] };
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
        const fine = page || (!rel.startsWith(`${PAGES}/`) && allowed(rel) && ((CODE.test(rel) && data.length <= MAX_CODE) || (MEDIA.test(rel) && data.length <= MAX_MEDIA)));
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
    const { url, wp } = this.settings.website;
    const home = await this.#read(`${url}/`).then((r) => r.text, () => '');
    const inner = [...home.matchAll(/href=["']([^"'#?]+)["']/g)].flatMap((m) => { try { return [new URL(m[1], url).href]; } catch { return []; } })
      .filter((u) => new URL(u).hostname.replace(/^www\./, '') === this.host && /\/[^./]*\/?$/.test(new URL(u).pathname) && !/\/(?:wp-|feed)/.test(u));
    const pages = list.filter((c) => c.page).map((c) => c.page.link);
    const all = [...new Set([`${url}/`, ...pages, ...inner])].slice(0, 8);
    return { urls: wp ? [...all, `${url}/wp-login.php`] : all, look: [...new Set([`${url}/`, ...pages])].slice(0, 2) };
  }

  publish(folder, say = () => {}) { return this.#turn(() => this.#publish(folder, say)); }

  async #publish(folder, say) {
    await this.#recover();
    const { list, refused, merge } = this.changes(folder);
    if (merge.length) throw new SiteError(`Tệp trên web đã đổi trong lúc nhóm sửa: ${merge.slice(0, 5).join(', ')}. Hãy giao nhóm gộp với bản ${REMOTE_COPY} bên cạnh rồi xoá bản đó.`);
    if (!list.length) throw new SiteError('Không có thay đổi nào để đưa lên web.');
    const { root } = this.settings.website;
    const base = this.#base(folder);
    const link = await this.#open();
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
    } finally { link.close(); }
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
    const link = await this.#open();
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
    } finally { link.close(); }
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
    const w = this.settings.website;
    const base = this.#base(folder);
    const pages = Object.entries(base.pages);
    return `<website dia_chi="${w.url}">
Thư mục web/ là bản sao mã nguồn đang chạy của ${w.url}, ứng dụng vừa tải về từ máy chủ (${Object.keys(base.files).length} tệp, từ: ${w.folders.join(', ')}). web/ ứng với thư mục gốc của website.
Muốn sửa website thì sửa thẳng các tệp trong web/. Sau khi nhóm kiểm tra đạt, ứng dụng tự so với bản trên web, sao lưu, đưa lên, mở lại web để kiểm tra và tự trả lại bản cũ nếu có lỗi. Vì vậy nhóm ĐỦ điều kiện sửa và công khai website. Đừng xin mật khẩu, đừng tự đăng nhập máy chủ, và đừng phản đối vì thiếu quyền truy cập.
- Không tải về tệp lớn hơn 5 MB, ảnh, phông chữ và mô hình 3D. Thêm tệp mới loại đó thì được, tối đa 20 MB.
- Xoá tệp trong web/ không xoá trên website.
- Sửa tệp .js hoặc .css thì tăng số phiên bản nơi nạp tệp đó, để trình duyệt của khách không dùng bản cũ.
${pages.length ? `- web/_trang/ chứa nội dung của ${pages.length} trang và bài viết WordPress. Sửa chữ của trang nào thì sửa tệp đó, không tạo tệp mới ở đây. Trang dựng bằng Elementor có thể không đổi theo.\n` : '- Chưa nối tài khoản WordPress nên không sửa được chữ lưu trong cơ sở dữ liệu của trang.\n'}Cần thêm mã nguồn ở chỗ khác thì ghi mỗi đường dẫn một dòng: CAN_TAI: wp-content/plugins/ten-plugin
</website>`;
  }
}

const temp = (root, rel, id) => { const p = `${root}/${rel}`; return `${path.posix.dirname(p)}/hg-tam-${id}-${sha(rel).slice(0, 8)}.tmp`; };
