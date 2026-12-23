import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { newer, Updater } from '../src/core/update.js';

const data = Buffer.from('bộ cài bản mới');
const good = { name: 'a.exe', size: data.length, sha512: crypto.createHash('sha512').update(data).digest('hex') };
const make = (o = {}) => {
  const dir = o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'cn '));
  const seen = { urls: [], installed: [], state: o.state || 'ranh' };
  const u = new Updater({
    dir, version: o.version || '0.4.0', target: 'win-x64', enabled: () => o.enabled ?? true, canInstall: () => seen.state, homes: o.homes || ['https://x/releases/latest'],
    install: async (f) => { seen.installed.push(fs.readFileSync(f, 'utf8')); if (o.fail) throw new Error('không ghi được'); },
    fetchFn: async (url) => {
      seen.urls.push(url);
      if (o.site) { const r = o.site(url); if (r) return r; }
      if (o.offline) throw new Error('mất mạng');
      return url.endsWith('.json') ? (o.missing ? new Response('', { status: 404 }) : Response.json({ version: o.latest || '0.4.1', files: { 'win-x64': o.file || good } })) : new Response(data);
    },
  });
  return { u, seen, dir };
};

test('so số bản đúng, không lùi, không nhận số lạ', () => {
  for (const [a, b, r] of [['0.4.10', '0.4.9', true], ['1.0.0', '0.99.9', true], ['0.4.0', '0.4.0', false], ['0.3.9', '0.4.0', false], ['0.5.0-beta', '0.4.0', false], ['../..', '0.4.0', false]]) assert.equal(newer(a, b), r, `${a} ${b}`);
});

test('có bản mới thì tải đúng tệp và cài lúc rảnh', async () => {
  const { u, seen } = make({ state: 'dang-dung' });
  await u.check();
  assert.deepEqual(seen.urls, ['https://x/releases/latest/download/cap-nhat-win.json', 'https://x/releases/download/v0.4.1/a.exe']);
  assert.equal(u.status.state, 'san-sang');
  assert.equal(seen.installed.length, 0);
  seen.state = 'ban';
  assert.equal(u.tryInstall({ now: true }), false); // AI đang làm thì bấm cũng không cài
  seen.state = 'dang-dung';
  assert.equal(u.tryInstall({ now: true }), true);
  await new Promise(setImmediate);
  assert.deepEqual(seen.installed, ['bộ cài bản mới']);
  assert.equal(u.tryInstall({ now: true }), false); // không cài hai lần
});

test('tệp sai mã kiểm tra, sai cỡ hoặc tên lạ thì không cài', async () => {
  for (const file of [{ ...good, sha512: 'a'.repeat(128) }, { ...good, size: 3 }, { ...good, size: 999 }, { ...good, name: '../a.exe' }]) {
    const { u, seen, dir } = make({ file });
    await u.check({ asked: true });
    assert.equal(seen.installed.length, 0);
    assert.match(u.status.error, /không nguyên vẹn|không đúng dạng/);
    assert.ok(!fs.existsSync(path.join(dir, 'a.exe')));
  }
});

test('tắt, mất mạng, đang đăng dở hoặc đã mới nhất thì im lặng', async () => {
  for (const o of [{ enabled: false }, { offline: true }, { missing: true }, { latest: '0.4.0' }, { latest: '0.3.0' }]) {
    const { u, seen } = make(o);
    await u.check();
    assert.deepEqual([u.status.state, u.status.error, seen.installed.length], ['moi-nhat', '', 0]);
  }
});

test('cài hỏng hai lần thì thôi, cài được thì báo một lần', async () => {
  const { dir } = make();
  for (const n of [1, 1, 0]) { // mỗi vòng là một lần mở lại ứng dụng mà vẫn ở bản cũ
    const { u, seen } = make({ dir, fail: true });
    await u.check();
    await new Promise(setImmediate);
    assert.equal(seen.installed.length, n);
    assert.equal(u.status.state, 'khong-cai-duoc');
  }
  assert.equal(make({ dir, version: '0.4.1' }).u.justUpdated, true);
  assert.equal(make({ dir, version: '0.4.1' }).u.justUpdated, false);
  assert.deepEqual(fs.readdirSync(dir), ['cap-nhat.json']);
});

test('hỏi cả trang tải app và repo cũ: lấy bản mới nhất, một nơi hỏng thì dùng nơi kia', async () => {
  const homes = ['https://moi/releases/latest', 'https://cu/releases/latest'];
  const say = (v) => () => Response.json({ version: v, files: { 'win-x64': good } });
  const gone = () => new Response('', { status: 404 });
  const dead = () => { throw new Error('mất mạng'); };
  for (const [moi, cu, from] of [[say('0.4.2'), say('0.4.1'), 'moi'], [say('0.4.1'), say('0.4.2'), 'cu'], [gone, say('0.4.1'), 'cu'], [dead, say('0.4.1'), 'cu'], [say('0.4.1'), gone, 'moi'], [say('0.4.1'), say('0.4.1'), 'moi'], [gone, gone, null], [say('0.4.0'), dead, null]]) {
    const { u, seen } = make({ homes, site: (url) => (url.endsWith('.json') ? (url.includes('//moi/') ? moi : cu)() : null) });
    await u.check({ asked: true });
    await new Promise(setImmediate);
    assert.equal(seen.installed.length, from ? 1 : 0);
    if (from) assert.ok(seen.urls.at(-1).startsWith(`https://${from}/releases/download/v`), seen.urls.at(-1));
    else assert.equal(u.status.error, '');
  }
  const { u } = make({ homes, site: dead });
  await u.check({ asked: true });
  assert.match(u.status.error, /mất mạng/);
});
