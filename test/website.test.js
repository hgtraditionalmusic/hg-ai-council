import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { App } from '../src/core/app.js';
import { allowed, Websites } from '../src/core/website.js';
import { finished } from './fake/setup.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg web '));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Máy chủ web giả: một thư mục trên máy thay cho FTP, trang web trả về nội dung của index.php.
function fake(name) {
  const remote = path.join(root, name, 'may-chu');
  const put = (rel, text) => { const f = path.join(remote, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  const read = (rel) => (fs.existsSync(path.join(remote, rel)) ? fs.readFileSync(path.join(remote, rel), 'utf8') : null);
  put('wp-content/themes/hg/index.php', '<h1>Cũ</h1>');
  put('wp-content/themes/hg/wp-config-sample.php', 'mật');
  put('wp-content/themes/hg/node_modules/x/a.js', '1');
  put('wp-content/plugins/elementor/a.php', '1');
  put('wp-content/plugins/hg-rieng/a.js', 'let a = 1;');
  put('wp-config.php', 'mật khẩu');
  const wp = { 17: { id: 17, slug: 'khoa-hoc', link: 'https://vidu.vn/khoa-hoc/', title: { raw: 'Khoá học' }, content: { raw: '<p>Nhập nội dung vào đây</p>' } } };
  const net = { open: 0, wp, dead: false, breakOn: null, can: { edit_others_pages: true, edit_others_posts: true } };
  const at = (p) => path.join(remote, p);
  const connect = async ({ password }) => {
    assert.equal(password, 'mk');
    net.open++;
    const guard = (op, p) => { if (net.breakOn?.(op, p)) throw new Error('mất mạng'); };
    return {
      list: async (d) => fs.readdirSync(at(d), { withFileTypes: true }).map((e) => { const st = fs.statSync(path.join(at(d), e.name)); return { name: e.name, dir: e.isDirectory(), file: e.isFile(), size: st.size, time: String(st.mtimeMs) }; }),
      get: async (p) => { guard('get', p); return fs.readFileSync(at(p)); },
      put: async (p, b) => { guard('put', p); fs.writeFileSync(at(p), b); },
      move: async (a, b) => { guard('move', b); fs.renameSync(at(a), at(b)); },
      remove: async (p) => fs.rmSync(at(p)),
      mkdir: async (d) => fs.mkdirSync(at(d), { recursive: true }),
      close: () => { net.open--; },
    };
  };
  const fetchFn = async (url, o = {}) => {
    const u = new URL(url);
    if (u.pathname === '/wp-json/') return Response.json({ name: 'Trường Ví Dụ', namespaces: ['wp/v2'], authentication: { 'application-passwords': { endpoints: { authorization: `${u.origin}/wp-admin/authorize-application.php` } } } });
    if (u.pathname.endsWith('/authorize-application.php')) return new Response('', { status: net.wall === 'het' || (net.wall && u.searchParams.has('app_name')) ? 406 : 200 });
    if (u.pathname.startsWith('/wp-json/')) {
      assert.match(o.headers.Authorization, /^Basic /);
      const [, type, id] = /v2\/(\w+)\/?(\d*)/.exec(u.pathname);
      if (o.method === 'POST') { wp[id].content.raw = JSON.parse(o.body).content; return Response.json(wp[id]); }
      return Response.json(id ? wp[id] : type === 'pages' ? Object.values(wp) : type === 'users' ? { id: 1, capabilities: net.can } : []);
    }
    const html = read('wp-content/themes/hg/index.php');
    if (html.includes('HỎNG')) return new Response('<b>Fatal error</b>', { status: 500 });
    return new Response(`${html}<a href="/gioi-thieu/">x</a> /wp-content/themes/hg/a.css /wp-content/plugins/elementor/a.css /wp-content/plugins/hg-rieng/a.js ${'x'.repeat(3000)}`);
  };
  const store = {};
  const secrets = { get: async (k) => store[k] || '', set: async (k, v) => { store[k] = v; } };
  const folder = path.join(root, name, 'du an');
  fs.mkdirSync(folder);
  return { put, read, net, connect, fetchFn, secrets, store, folder, web: (rel) => path.join(folder, 'web-vidu.vn', rel), dir: path.join(root, name, 'dl') };
}
const WP1 = 'a1'.repeat(12);
const WP2 = 'b2'.repeat(12);
const ACCOUNT = { url: 'vidu.vn', host: 'may1.hosting.vn', user: 'hg', password: 'mk', wpUser: 'admin', wpPassword: 'abcd EFGH 1234 abcd EFGH 1234' };
async function site(name, more = {}) {
  const f = fake(name);
  const settings = { websites: [] };
  const all = new Websites({ ...f, settings });
  await all.configure({ ...ACCOUNT, ...more });
  const [w] = all.sites;
  await w.pull(f.folder);
  return Object.assign(f, { w, all, settings });
}

test('đường dẫn cấm không bao giờ được tải hay ghi', () => {
  for (const p of ['wp-config.php', 'a/../b.php', '../a.php', '/a.php', 'a//b', 'wp-admin/a.php', 'a/.htaccess', '.env', 'a/id_rsa', 'a\\b.php', 'a/b.php ', 'x/node_modules/a.js']) assert.ok(!allowed(p), p);
  for (const p of ['wp-content/themes/hg/a b.php', 'index.php']) assert.ok(allowed(p), p);
});

test('nối website: tự tìm mã riêng, không để lộ mật khẩu', async () => {
  const f = await site('noi');
  assert.deepEqual(f.w.config.folders, ['wp-content/themes/hg', 'wp-content/plugins/hg-rieng']);
  assert.ok(!JSON.stringify(f.settings).includes('mk') && !f.w.brief(f.folder).includes('mk'));
  assert.equal(fs.readFileSync(f.web('wp-content/themes/hg/index.php'), 'utf8'), '<h1>Cũ</h1>');
  assert.ok(!fs.existsSync(f.web('wp-content/themes/hg/wp-config-sample.php')));
  assert.ok(!fs.existsSync(f.web('wp-content/plugins/elementor')));
  assert.equal((await f.w.pull(f.folder)).got, 0);
  await assert.rejects(f.w.configure({ host: 'ke-xau.com' }), /mật khẩu/);
  assert.equal(f.w.config.host, 'may1.hosting.vn');
  await f.w.more(f.folder, ['CAN_TAI: wp-content/plugins/elementor', 'CAN_TAI: ../../etc/passwd']);
  assert.ok(fs.existsSync(f.web('wp-content/plugins/elementor/a.php')));
  assert.equal(f.net.open, 0);
});

test('đưa lên rồi trả lại, gồm tệp mới và nội dung trang', async () => {
  const f = await site('len');
  fs.writeFileSync(f.web('wp-content/themes/hg/index.php'), '<h1>Mới</h1>');
  fs.mkdirSync(f.web('wp-content/themes/hg/moi'));
  fs.writeFileSync(f.web('wp-content/themes/hg/moi/b.css'), 'b{}');
  fs.writeFileSync(f.web('wp-content/themes/hg/.htaccess'), 'x');
  const page = fs.readdirSync(f.web('_trang'))[0];
  fs.writeFileSync(f.web(`_trang/${page}`), '<p>25 bộ môn</p>');
  const r = await f.w.publish(f.folder);
  assert.equal(r.files.length, 3);
  assert.deepEqual(r.refused, ['wp-content/themes/hg/.htaccess']);
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Mới</h1>');
  assert.equal(f.net.wp[17].content.raw, '<p>25 bộ môn</p>');
  assert.equal(f.w.changes(f.folder).list.length, 0);
  assert.equal(f.read('wp-config.php'), 'mật khẩu');
  f.put('wp-content/themes/hg/moi/b.css', 'sửa tay'); // người khác sửa tiếp thì không bị đè
  const u = await f.w.undo(r.id);
  assert.deepEqual(u.kept, ['wp-content/themes/hg/moi/b.css']);
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Cũ</h1>');
  assert.equal(f.net.wp[17].content.raw, '<p>Nhập nội dung vào đây</p>');
  await assert.rejects(f.w.undo(r.id), /đã được trả lại/);
  assert.equal(f.net.open, 0);
});

test('web lỗi sau khi đưa lên thì tự trả lại bản cũ, bản sửa của nhóm vẫn còn', async () => {
  const f = await site('hong');
  fs.writeFileSync(f.web('wp-content/themes/hg/index.php'), 'HỎNG');
  fs.writeFileSync(f.web('wp-content/themes/hg/them.css'), 'a{}');
  await assert.rejects(f.w.publish(f.folder), /trả về lỗi 500.*đã trả lại bản cũ/);
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Cũ</h1>');
  assert.equal(f.read('wp-content/themes/hg/them.css'), null);
  assert.deepEqual((await f.w.pull(f.folder)).merge, []);
  assert.equal(fs.readFileSync(f.web('wp-content/themes/hg/index.php'), 'utf8'), 'HỎNG');
});

test('trang đứng vì JavaScript cũng bị phát hiện', async () => {
  const f = await site('dung');
  f.w.viewPage = async () => { const bad = f.read('wp-content/plugins/hg-rieng/a.js').includes('for(;;)'); return { images: bad ? [] : ['a.jpg'], text: bad ? '' : 'chữ' }; };
  fs.writeFileSync(f.web('wp-content/plugins/hg-rieng/a.js'), 'for(;;);');
  await assert.rejects(f.w.publish(f.folder), /bị đứng/);
  assert.equal(f.read('wp-content/plugins/hg-rieng/a.js'), 'let a = 1;');
});

test('mất mạng ở bất kỳ bước nào thì web vẫn về đúng bản cũ', async () => {
  const f = await site('mang');
  const files = ['wp-content/themes/hg/index.php', 'wp-content/plugins/hg-rieng/a.js'];
  const old = files.map(f.read);
  for (let stop = 0; stop < 4; stop++) {
    files.forEach((p, i) => fs.writeFileSync(f.web(p), `mới ${stop} ${i}`));
    let n = 0;
    f.net.breakOn = (op) => (op === 'put' || op === 'move') && n++ >= stop; // hỏng từ bước này trở đi, cả lúc trả lại
    await assert.rejects(f.w.publish(f.folder));
    f.net.breakOn = null;
    await f.w.pull(f.folder); // lần sau có mạng thì tự trả lại trước
    assert.deepEqual(files.map(f.read), old, `dừng ở bước ${stop}`);
    assert.ok(!fs.readdirSync(path.join(root, 'mang', 'may-chu', 'wp-content/themes/hg')).some((x) => x.endsWith('.tmp')));
  }
});

test('web đã đổi từ lúc tải về thì không ghi đè, để nhóm gộp', async () => {
  const f = await site('doi');
  const rel = 'wp-content/themes/hg/index.php';
  fs.writeFileSync(f.web(rel), '<h1>Của nhóm</h1>');
  f.put(rel, '<h1>Của người khác</h1>');
  await assert.rejects(f.w.publish(f.folder), /đã đổi từ lúc tải về/);
  assert.equal(f.read(rel), '<h1>Của người khác</h1>');
  assert.deepEqual((await f.w.pull(f.folder)).merge, [rel]);
  await assert.rejects(f.w.publish(f.folder), /gộp/);
  fs.rmSync(`${f.web(rel)}.tren-web`);
  fs.writeFileSync(f.web(rel), '<h1>Đã gộp</h1>');
  await f.w.publish(f.folder);
  assert.equal(f.read(rel), '<h1>Đã gộp</h1>');
});

// Cả đường đi trong ứng dụng, AI giả sửa tệp trong web/.
const council = async (name, { level, auto }) => {
  const f = fake(name);
  const prompts = [];
  const run = async ({ agent, prompt, cwd }) => {
    prompts.push(prompt);
    let text = 'ý kiến';
    if (/Hãy chốt MỘT/.test(prompt)) text = JSON.stringify({ plan: 'sửa', tasks: [{ id: 't1', agent, title: 'sửa', instructions: 'sửa', paths: ['web-vidu.vn'] }] });
    else if (/Hãy biểu quyết/.test(prompt)) text = '{"agree":true}';
    else if (/<viec_cua_ban/.test(prompt)) fs.writeFileSync(path.join(cwd, 'web-vidu.vn/wp-content/themes/hg/index.php'), '<h1>Mới</h1>');
    else if (/người kiểm tra kết quả/.test(prompt)) text = '{"ok":true,"problems":[],"report":"xong"}';
    return { ok: true, text, ms: 1 };
  };
  const app = new App({ dataDir: f.dir, run, secrets: f.secrets, connectWeb: f.connect });
  app.websites.fetchFn = f.fetchFn;
  app.settings.hermesReserve = false;
  await app.configureWebsite({ ...ACCOUNT, auto });
  const { id } = app.createSession(f.folder);
  app.setLevel(id, level);
  const done = finished(app);
  app.send(id, { text: 'sửa trang chủ vidu.vn', mode: 'council', agents: ['claude', 'codex'] });
  return { f, app, id, prompts, s: await done };
};

test('mức sửa trong thư mục: chờ bấm Công khai, rồi trả lại được', async () => {
  const { f, app, id, prompts, s } = await council('app1', { level: 'work', auto: true });
  assert.ok(prompts.every((p) => p.includes('<website dia_chi="https://vidu.vn">')));
  const m = s.messages.at(-1);
  assert.equal(m.state, 'cho', JSON.stringify(m));
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Cũ</h1>');
  let done = finished(app);
  app.publishWeb(id, m.id);
  await done;
  assert.equal(m.state, 'xong', m.error);
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Mới</h1>');
  assert.throws(() => app.publishWeb(id, m.id));
  done = finished(app);
  app.undoWeb(id, m.id);
  await done;
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Cũ</h1>');
  app.close();
});

test('toàn quyền và bật tự công khai thì lên web luôn, tắt thì chờ', async () => {
  const a = await council('app2', { level: 'full', auto: true });
  assert.equal(a.f.read('wp-content/themes/hg/index.php'), '<h1>Mới</h1>');
  a.app.close();
  const b = await council('app3', { level: 'full', auto: false });
  assert.equal(b.f.read('wp-content/themes/hg/index.php'), '<h1>Cũ</h1>');
  b.app.close();
});

test('bỏ thẻ chờ công khai thì không lên web và không công khai được nữa', async () => {
  const { f, app, id, s } = await council('app-bo', { level: 'work', auto: true });
  const m = s.messages.at(-1);
  app.dropWeb(id, m.id);
  assert.equal(m.state, 'bo');
  assert.throws(() => app.publishWeb(id, m.id));
  assert.equal(f.read('wp-content/themes/hg/index.php'), '<h1>Cũ</h1>');
  app.close();
});

test('chỉ có tài khoản WordPress: sửa được chữ trên trang, không đụng mã nguồn, trả lại được', async () => {
  const f = await site('chi-wp', { host: '', user: '', password: '' });
  assert.equal(f.net.open, 0);
  assert.match(f.w.brief(f.folder), /chưa nối FTP/);
  const page = fs.readdirSync(f.web('_trang'))[0];
  fs.writeFileSync(f.web(`_trang/${page}`), '<p>25 bộ môn</p>');
  fs.mkdirSync(f.web('wp-content'));
  fs.writeFileSync(f.web('wp-content/a.php'), 'x');
  assert.equal(await f.w.more(f.folder, ['CAN_TAI: wp-content/themes/hg']), null);
  const r = await f.w.publish(f.folder);
  assert.deepEqual([r.files.length, r.refused], [1, ['wp-content/a.php']]);
  assert.equal(f.net.wp[17].content.raw, '<p>25 bộ môn</p>');
  await f.w.undo(r.id);
  assert.equal(f.net.wp[17].content.raw, '<p>Nhập nội dung vào đây</p>');
});

test('nối WordPress: thiếu quyền hoặc thiếu mật khẩu thì không lưu', async () => {
  const f = fake('thieu');
  const all = new Websites({ ...f, settings: { websites: [] } });
  await assert.rejects(all.configure({ url: 'vidu.vn' }), /WordPress hoặc tài khoản FTP/);
  await assert.rejects(all.configure({ url: 'vidu.vn', wpUser: 'a' }), /mật khẩu ứng dụng/);
  await assert.rejects(all.configure({ url: 'vidu.vn', wpUser: 'a', wpPassword: 'mat-khau-dang-nhap' }), /không phải mật khẩu ứng dụng/);
  f.net.can = { edit_posts: true };
  await assert.rejects(all.configure({ url: 'vidu.vn', wpUser: 'a', wpPassword: WP1 }), /không có quyền sửa/);
  await assert.rejects(all.configure({ url: 'http://vidu.vn', wpUser: 'a', wpPassword: WP1 }), /https/);
  assert.equal(all.sites.length, 0);
  assert.deepEqual(f.store, {});
});

test('nối hai website: mật khẩu, bản sao và lựa chọn tách riêng', async () => {
  const f = fake('hai');
  const settings = { websites: [] };
  const all = new Websites({ ...f, settings });
  await all.configure({ url: 'nhaccu.vn', wpUser: 'a', wpPassword: WP1 });
  await all.configure({ url: 'https://www.phongthu.vn/', wpUser: 'b', wpPassword: WP2 });
  assert.deepEqual([f.store['website-wp-nhaccu.vn'], f.store['website-wp-phongthu.vn']], [WP1, WP2]);
  assert.ok(!JSON.stringify(settings).includes(WP1));
  const pick = (t) => all.pick(f.folder, t).map((x) => x.host);
  assert.deepEqual(pick('sửa chữ trên phongthu.vn'), ['phongthu.vn']);
  assert.deepEqual(pick('sửa web Nhạc Cụ'), ['nhaccu.vn']);
  assert.deepEqual(pick('kiểm tra website của tôi'), ['nhaccu.vn', 'phongthu.vn']);
  assert.deepEqual(pick('viết một website mới bằng React'), []);
  await all.get('nhaccu.vn').pull(f.folder);
  assert.deepEqual(pick('làm tiếp đi'), ['nhaccu.vn']);
  const again = new Websites({ ...f, settings: JSON.parse(JSON.stringify(settings)) });
  assert.equal(again.sites.length, 2);
  await again.configure({ action: 'forget', id: 'nhaccu.vn' });
  assert.deepEqual([again.settings.websites.length, f.store['website-wp-nhaccu.vn'], f.store['website-wp-phongthu.vn']], [1, '', WP2]);
});

test('nối một chạm: chỉ nhận đúng mã đã phát, dùng một lần; bị tường lửa chặn thì mở trang Hồ sơ', async () => {
  const f = fake('cham');
  const opened = [];
  const all = new Websites({ ...f, settings: { websites: [] }, open: async (u) => { opened.push(new URL(u)); } });
  assert.deepEqual(await all.configure({ action: 'link', url: 'vidu.vn' }), { by: 'cham' });
  const back = opened[0].searchParams.get('success_url');
  const tail = `&user_login=admin&password=${WP1}`;
  assert.equal(await all.linked(`hg-hoi-dong-ai://web?ma=la${tail}`), null);
  assert.equal(all.sites.length, 0);
  assert.equal(await all.linked(back + tail), 'vidu.vn');
  assert.equal(await all.linked(back + tail), null);
  assert.equal(all.sites[0].config.wpUser, 'admin');
  f.net.wall = 'ten';
  assert.deepEqual(await all.configure({ action: 'link', url: 'vidu.vn' }), { by: 'dat-ten' });
  assert.equal(opened[1].searchParams.has('app_name'), false);
  assert.equal(await all.linked(opened[1].searchParams.get('success_url') + tail), 'vidu.vn');
  f.net.wall = 'het';
  assert.deepEqual(await all.configure({ action: 'link', url: 'vidu.vn' }), { by: 'tay' });
  assert.equal(opened[2].pathname, '/wp-admin/profile.php');
});

test('nâng cấp từ bản chỉ nối một website: giữ nguyên kết nối và chỗ lưu', () => {
  const dir = path.join(root, 'nang-cap');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ website: { url: 'https://vidu.vn', host: 'may1', port: 21, user: 'hg', wpUser: '', folders: ['a'], root: '' } }));
  const app = new App({ dataDir: dir });
  const [w] = app.websites.sites;
  assert.deepEqual([w.host, w.folderName, w.key, app.settings.website], ['vidu.vn', 'web', '', undefined]);
  app.close();
});
