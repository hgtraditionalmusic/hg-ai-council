import { markdown } from './md.js';

const $ = (id) => document.getElementById(id);
const desktop = window.desktop || null;
const saved = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const keep = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let state = null;       // { local, sessions, agents, settings }
let current = null;     // phiên đang mở, gồm messages
let folder = '';        // thư mục cho phiên sắp tạo
let solo = saved('solo', ['claude']);
let team = null;
let newLevel = 'work';  // mức quyền cho phiên sắp tạo
let council = saved('council', false);

// h('div', { class: 'x', onclick }, con...)
function h(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return n;
}

async function api(path, data) {
  let res;
  try {
    res = await fetch(`/api/${path}`, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  } catch {
    throw new Error('Không nối được tới máy tính. Kiểm tra máy có đang bật và cùng mạng không.');
  }
  const out = await res.json().catch(() => ({}));
  if (res.status === 401) showPair();
  if (!res.ok) throw new Error(out.error || `Lỗi ${res.status}`);
  return out;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}
const act = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); return undefined; } };

const agent = (id) => state.agents.find((a) => a.id === id) || { id, name: id };
const seconds = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} giây` : `${Math.round(ms / 60_000)} phút`);

// ---------- khởi động ----------

function showPair() {
  $('app').hidden = true;
  $('pair').hidden = false;
}

async function redeem(payload) {
  await api('pair', { name: /iPhone|iPad|Android|Macintosh|Windows/.exec(navigator.userAgent)?.[0] || 'Thiết bị', ...payload });
  $('pair').hidden = true;
  await boot();
}

async function boot() {
  state = await api('state');
  team ??= state.settings.team;
  $('app').hidden = false;
  drawAll();
  listen();
  const last = saved('last', '');
  if (state.sessions.some((s) => s.id === last)) await openSession(last);
}

let source;
function listen() {
  source?.close();
  source = new EventSource('/api/events');
  let lost = false;
  source.onerror = () => { lost = true; };
  // Mất sóng rồi nối lại: tải lại toàn bộ, vì có thể đã lỡ tin.
  source.onopen = act(async () => {
    if (!lost) return;
    lost = false;
    state = await api('state');
    drawAll();
    if (current) await openSession(current.id);
  });
  source.onmessage = (e) => onEvent(JSON.parse(e.data));
}

const refresh = act(async () => {
  const next = await api('state');
  state.agents = next.agents;
  state.settings = next.settings;
  drawChips();
  if ($('settings').open) drawSettings();
});

function onEvent(e) {
  if (e.type === 'message' && current?.id === e.sessionId) {
    const i = current.messages.findIndex((m) => m.id === e.message.id);
    if (i < 0) current.messages.push(e.message); else current.messages[i] = e.message;
    scheduleLog();
  } else if (e.type === 'session') {
    const { id, title, folder: f, status, updatedAt } = e.session;
    state.sessions = [{ id, title, folder: f, status, updatedAt }, ...state.sessions.filter((s) => s.id !== id)];
    if (current?.id === id) Object.assign(current, e.session);
    drawSessions();
    if (current?.id === id) drawHead();
  } else if (e.type === 'removed') {
    state.sessions = state.sessions.filter((s) => s.id !== e.id);
    if (current?.id === e.id) newSession(); else drawSessions();
  } else if (e.type === 'speech') {
    state.speech = e.speech;
    if (e.speech.error) toast(e.speech.error);
    drawMic();
  } else if (e.type === 'agents' || e.type === 'settings') refresh();
}

// ---------- phiên ----------

const openSession = act(async (id) => {
  current = await api(`sessions/${id}`);
  keep('last', id);
  $('side').classList.remove('open');
  drawAll();
  $('log').scrollTop = $('log').scrollHeight;
});

function newSession() {
  current = null;
  keep('last', '');
  $('side').classList.remove('open');
  drawAll();
  $('text').focus();
}

function drawAll() { drawSessions(); drawHead(); drawMic(); drawChips(); drawLog(); }

function drawSessions() {
  const label = { running: 'Đang chạy', waiting: 'Chờ bạn duyệt' };
  $('sessions').replaceChildren(...state.sessions.map((s) => h('div', { class: `sess${current?.id === s.id ? ' on' : ''}` },
    h('button', { class: 'go', onclick: () => openSession(s.id) },
      h('span', {}, s.title),
      h('small', { class: label[s.status] ? 'run' : '' }, label[s.status] || new Date(s.updatedAt).toLocaleString('vi-VN', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }))),
    h('button', { class: 'del', 'aria-label': `Xoá phiên ${s.title}`, onclick: act(async () => {
      if (confirm(`Xoá phiên "${s.title}"? Tệp trong thư mục làm việc vẫn còn.`)) await api(`sessions/${s.id}/delete`, {});
    }) }, '✕'))));
}

function drawHead() {
  $('title').textContent = current?.title || 'Việc mới';
  $('folder').textContent = current ? current.folder : folder || 'Chọn thư mục làm việc (bỏ trống thì tạo thư mục mới)';
  $('folder').title = current ? (desktop ? 'Mở thư mục' : '') : '';
  const level = current?.level || newLevel;
  $('level').querySelector('[value=full]').disabled = !state.local;
  $('level').value = level;
  $('level').className = level;
  const running = current?.status === 'running';
  $('stop').hidden = !running;
  $('send').textContent = running ? 'Xếp hàng' : 'Gửi';
  drawQueue();
  const log = $('log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  $('pending').hidden = !current?.pending;
  $('pending-why').textContent = current?.pending?.why || '';
  if (atEnd) log.scrollTop = log.scrollHeight; // khung duyệt vừa chiếm chỗ của phần nội dung
}

$('folder').onclick = act(async () => {
  if (current) { if (desktop) await desktop.openFolder(current.id); return; }
  const list = state.settings.folders;
  const pick = (f) => { folder = f; $('folders').close(); drawHead(); };
  $('folders-body').replaceChildren(
    ...(desktop ? [h('button', { class: 'primary', onclick: act(async () => { const f = await desktop.pickFolder(); if (f) pick(f); }) }, 'Chọn thư mục trên máy…')] : []),
    h('button', { onclick: () => pick('') }, 'Tạo thư mục mới trong Documents'),
    ...list.map((f) => h('button', { onclick: () => pick(f) }, f)),
    !desktop && !list.length ? h('p', { class: 'note' }, 'Thư mục bạn đã mở trên máy tính sẽ hiện ở đây.') : null);
  $('folders').showModal();
});
$('folders-close').onclick = () => $('folders').close();

$('level').onchange = act(async () => {
  const level = $('level').value;
  if (level === 'full' && !confirm('Toàn quyền cho phép AI chạy mọi lệnh và sửa mọi tệp trên máy, không hỏi lại. Bật cho phiên này?')) { drawHead(); return; }
  if (current) await api(`sessions/${current.id}/level`, { level });
  else newLevel = level;
  $('level').className = level;
});

// ---------- soạn lệnh ----------

function drawChips() {
  $('council').checked = council;
  const picked = council ? team : solo;
  $('chips').replaceChildren(...state.agents.map((a) => h('button', {
    type: 'button', class: `chip${a.found ? '' : ' off'}`, 'aria-pressed': String(picked.includes(a.id)), title: a.found ? '' : `Chưa cài ${a.name} trên máy tính`,
    onclick: () => {
      if (council) team = team.includes(a.id) ? team.filter((x) => x !== a.id) : [...team, a.id];
      else { solo = [a.id]; keep('solo', solo); }
      drawChips();
    },
  }, a.name)));
  const names = picked.map((id) => agent(id).name);
  const low = picked.map(agent).filter((a) => a.usage?.used >= 0.9).map((a) => `${a.name} đã dùng ${Math.round(a.usage.used * 100)}% hạn mức.`).join(' ');
  $('hint').textContent = `${council
    ? (team.length < 2 ? 'Chọn ít nhất hai AI để làm việc chung.' : `${names.join(', ')} sẽ bàn bạc, thống nhất rồi chia nhau làm.`)
    : `Chỉ ${names.join(', ')} trả lời.`} ${low}`;
}

$('council').onchange = () => { council = $('council').checked; keep('council', council); drawChips(); };

// Hàng chờ: gửi tiếp khi nhóm đang làm.
function drawQueue() {
  const q = current?.queue || [];
  $('queue').hidden = !q.length;
  if (!q.length) return;
  const paused = current.paused && current.status !== 'running';
  $('queue').replaceChildren(
    h('div', { class: 'qhead' }, h('strong', {}, `${q.length} yêu cầu đang chờ`),
      h('span', {}, paused ? 'Đang tạm dừng.' : current.pending ? 'Chạy tiếp sau khi bạn duyệt hoặc bỏ phương án.' : 'Tự chạy khi việc này xong.'),
      paused && !current.pending ? h('button', { onclick: act(() => api(`sessions/${current.id}/resume`, {})) }, 'Chạy tiếp') : null),
    h('ol', {}, ...q.map((x) => h('li', {},
      h('span', {}, x.text), h('small', {}, `${x.mode === 'council' ? 'Cả nhóm' : x.agents.map((a) => agent(a).name).join(', ')}${x.files.length ? `, kèm ${x.files.join(', ')}` : ''}`),
      h('button', { class: 'icon', 'aria-label': `Bỏ yêu cầu: ${x.text.slice(0, 60)}`, onclick: act(() => api(`sessions/${current.id}/unqueue`, { itemId: x.id })) }, '✕')))));
}

// Tệp đính kèm: giữ ở trình duyệt, tới lúc gửi mới tải lên.
let files = [];
const size = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);
function addFiles(list) {
  for (const file of list) {
    if (file.size > 2 * 1024 ** 3) { toast(`${file.name} lớn hơn 2 GB.`); continue; }
    files.push({ file, sent: null, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : '' });
  }
  drawFiles();
}
function drawFiles() {
  $('files').hidden = !files.length;
  $('files').replaceChildren(...files.map((f) => h('div', { class: 'file' },
    f.preview ? h('img', { src: f.preview, alt: '' }) : null,
    h('span', {}, f.file.name || 'Ảnh vừa dán'), h('small', {}, f.sent === null ? size(f.file.size) : `Đang tải ${Math.round(f.sent * 100)}%`),
    h('button', { type: 'button', class: 'icon', disabled: sending, 'aria-label': `Bỏ tệp ${f.file.name}`, onclick: () => { files = files.filter((x) => x !== f); if (f.preview) URL.revokeObjectURL(f.preview); drawFiles(); } }, '✕'))));
}
// fetch không báo tiến độ tải lên, nên dùng XMLHttpRequest.
const upload = (id, f) => new Promise((resolve, reject) => {
  const x = new XMLHttpRequest();
  x.open('POST', `/api/sessions/${id}/files`);
  x.setRequestHeader('X-Name', encodeURIComponent(f.file.name || 'anh-dan.png'));
  x.responseType = 'json';
  x.upload.onprogress = (e) => { f.sent = e.loaded / e.total; drawFiles(); };
  x.onload = () => (x.status === 200 ? resolve(x.response.id) : reject(new Error(x.response?.error || `Không tải lên được ${f.file.name}.`)));
  x.onerror = () => reject(new Error(`Mất kết nối khi tải ${f.file.name}.`));
  x.send(f.file);
});
$('attach').onclick = () => $('pick').click();
$('pick').onchange = () => { addFiles($('pick').files); $('pick').value = ''; };
$('text').onpaste = (e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } };
document.ondragover = (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); document.body.classList.add('drop'); } };
document.ondragleave = (e) => { if (!e.relatedTarget) document.body.classList.remove('drop'); };
document.ondrop = (e) => { document.body.classList.remove('drop'); if (e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); } };

// Nói để nhập. Micro chỉ dùng được trên máy tính, vì trình duyệt điện thoại đòi đường truyền https.
let rec = null;
function drawMic() {
  const b = $('mic');
  const s = state.speech;
  b.hidden = !navigator.mediaDevices?.getUserMedia;
  b.className = `icon${rec ? ' on' : ''}`;
  b.disabled = s.progress !== null || rec?.busy;
  const say = rec?.busy ? 'Đang chép lời…' : rec ? 'Bấm để dừng và chép lời' : s.progress !== null ? `Đang tải bộ nhận giọng nói ${s.progress}%` : 'Nói để nhập';
  b.title = say;
  b.setAttribute('aria-label', say);
  $('text').placeholder = rec || s.progress !== null ? say : 'Hỏi hoặc giao việc…';
}
$('mic').onclick = act(async () => {
  if (rec) return stopMic();
  if (!state.speech.ready) {
    if (confirm('Tải bộ nhận giọng nói về máy? Chỉ tải một lần, chiếm khoảng 1 GB ổ đĩa. Tiếng nói được xử lý ngay trên máy, không gửi đi đâu.')) await api('speech-install', {});
    return undefined;
  }
  let stream;
  try {
    // Bộ lọc ồn của trình duyệt làm méo giọng, khiến chép lời sai nhiều hơn.
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
  } catch (e) {
    throw new Error(e.name === 'NotFoundError' ? 'Máy chưa cắm micro.' : 'Chưa dùng được micro. Kiểm tra quyền micro trong cài đặt của máy.');
  }
  const ctx = new AudioContext({ sampleRate: 16000 });
  await ctx.audioWorklet.addModule('mic.js');
  const node = new AudioWorkletNode(ctx, 'mic');
  rec = { stream, ctx, parts: [], busy: false, limit: setTimeout(() => stopMic(), 10 * 60_000) };
  node.port.onmessage = (e) => { rec?.parts.push(e.data.pcm); $('mic').style.setProperty('--level', Math.min(1, e.data.level * 8)); };
  ctx.createMediaStreamSource(stream).connect(node);
  drawMic();
  return undefined;
});
const stopMic = act(async () => {
  const r = rec;
  if (!r || r.busy) return;
  r.busy = true;
  clearTimeout(r.limit);
  r.stream.getTracks().forEach((t) => t.stop());
  await r.ctx.close();
  drawMic();
  try {
    const res = await fetch('/api/speech', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Blob(r.parts) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    if (!out.text) { toast('Không nghe thấy tiếng nói.'); return; }
    const t = $('text');
    const [a, b] = [t.selectionStart, t.selectionEnd];
    const before = t.value.slice(0, a);
    t.setRangeText(`${before && !/\s$/.test(before) ? ' ' : ''}${out.text}`, a, b, 'end');
    grow();
    t.focus();
  } finally { rec = null; drawMic(); }
});

const grow = () => { const t = $('text'); t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; };
$('text').oninput = grow;
$('text').onkeydown = (e) => {
  // Trên điện thoại Enter là xuống dòng. isComposing để bộ gõ tiếng Việt không gửi nhầm.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
};

let sending = false;
$('composer').onsubmit = act(async (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if ((!text && !files.length) || sending) return;
  sending = true;
  try {
    if (!current) {
      const { id } = await api('sessions', { folder });
      if (newLevel !== 'work') await api(`sessions/${id}/level`, { level: newLevel });
      await openSession(id);
      folder = '';
      newLevel = 'work';
    }
    const { id } = current;
    for (const f of files) f.id ??= await upload(id, f);
    await api(`sessions/${id}/send`, { text, files: files.map((f) => f.id), mode: council ? 'council' : 'solo', agents: council ? team : solo });
    files.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
    files = [];
    $('text').value = '';
    grow();
    $('log').scrollTop = $('log').scrollHeight;
  } finally { sending = false; files.forEach((f) => { f.sent = null; }); drawFiles(); }
});
$('stop').onclick = act(() => api(`sessions/${current.id}/stop`, {}));
$('approve').onclick = act(() => api(`sessions/${current.id}/approve`, {}));
$('reject').onclick = act(() => api(`sessions/${current.id}/reject`, {}));
$('new').onclick = newSession;
$('open-side').onclick = () => $('side').classList.add('open');
$('close-side').onclick = () => $('side').classList.remove('open');

// ---------- nội dung ----------

let logTimer = 0;
function scheduleLog() { if (!logTimer) logTimer = requestAnimationFrame(() => { logTimer = 0; drawLog(); }); }

const PHASES = { propose: 'Đề xuất', critique: 'Phản biện', plan: 'Lập phương án chung', vote: 'Biểu quyết', task: 'Chia nhau làm', review: 'Kiểm tra kết quả' };
const openState = new Map(); // giữ nguyên khối người dùng đã mở hoặc đóng khi vẽ lại
const cache = new Map();     // tin không đổi thì dùng lại phần tử cũ

function fold(key, open, props, summary, ...kids) {
  const d = h('details', { ...props, open: openState.get(key) ?? open }, h('summary', { onclick: () => openState.set(key, !d.open) }, ...summary), ...kids);
  return d;
}

function drawLog() {
  const log = $('log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  if (!current?.messages.length) {
    cache.clear();
    log.replaceChildren(h('div', { class: 'empty' }, h('h2', {}, 'Bạn muốn giao việc gì?'),
      h('p', {}, 'Chọn một AI ở dưới để ra lệnh riêng. Bật Làm việc chung thì các AI được chọn cùng bàn bạc, thống nhất một phương án rồi chia nhau làm.')));
    return;
  }
  const nodes = [];
  const list = current.messages;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m.phase) { nodes.push(message(m)); continue; }
    // Gom các bước cùng vòng thành một khối.
    const group = [m];
    while (list[i + 1]?.phase === m.phase) group.push(list[++i]);
    const running = group.some((g) => g.status === 'running');
    const failed = group.filter((g) => g.status === 'error').length;
    nodes.push(fold(`p${m.id}`, running || m.phase === 'task', { class: 'phase' },
      [`${PHASES[m.phase]} `, h('span', {}, `${[...new Set(group.map((g) => agent(g.agent).name))].join(', ')}${running ? ', đang làm…' : ''}${failed ? `, ${failed} lượt lỗi` : ''}`)],
      h('div', {}, ...group.map(message))));
  }
  log.replaceChildren(...nodes);
  if (atEnd) log.scrollTop = log.scrollHeight;
}

function message(m) {
  const key = JSON.stringify([m.status, m.text, m.tools, m.error, m.undo, m.ms, current.status]);
  const hit = cache.get(m.id);
  if (hit?.key === key) return hit.node;
  const node = buildMessage(m);
  cache.set(m.id, { key, node });
  return node;
}

function buildMessage(m) {
  if (m.role === 'user') return h('div', { class: 'msg user' }, h('small', {}, m.mode === 'council' ? 'Gửi cả nhóm' : `Gửi ${m.to.map((a) => agent(a).name).join(', ')}`), m.text,
    m.files?.length ? h('div', { class: 'sent' }, ...m.files.map((f) => (/\.(jpe?g|png|gif|webp)$/i.test(f.name) ? h('img', { src: `/api/sessions/${current.id}/files/${f.id}`, alt: f.name, loading: 'lazy' }) : h('span', {}, f.name)))) : null);
  if (m.role === 'system') {
    return h('div', { class: 'msg system' }, m.text, m.shots?.length ? h('div', { class: 'shots' }, ...m.shots.map((p) => h('figure', {},
      h('div', {}, ...p.images.map((n) => h('img', { src: `/api/sessions/${current.id}/web/${n}?${p.at}`, alt: `Ảnh chụp ${p.url}`, loading: 'lazy' }))),
      h('figcaption', {}, p.url.replace(/^https?:\/\/|\/$/g, ''))))) : null);
  }
  if (m.role === 'result') return resultCard(m);
  const status = { running: 'đang làm…', error: 'gặp lỗi', cancelled: 'đã dừng' }[m.status] || (m.ms ? seconds(m.ms) : '');
  return h('article', { class: `msg a-${m.agent}` },
    h('div', { class: 'who' }, h('b', {}, agent(m.agent).name), m.phase === 'task' ? h('span', {}, m.title) : null, h('span', {}, status)),
    m.tools?.length ? fold(`t${m.id}`, false, { class: 'tools' }, [m.status === 'running' ? m.tools.at(-1) : `${m.tools.length} thao tác`], h('ul', {}, ...m.tools.map((t) => h('li', {}, t)))) : null,
    body(m),
    m.error ? h('p', { class: 'error' }, m.error) : null);
}

function body(m) {
  if (!m.text) return null;
  const box = h('div', { class: 'md' });
  // Hai bước này trả JSON cho máy đọc, nên hiện lại thành câu.
  if (m.phase === 'vote' || m.phase === 'plan' || m.phase === 'review') {
    if (m.status === 'running') return null;
    try {
      const v = JSON.parse(m.text.slice(m.text.indexOf('{'), m.text.lastIndexOf('}') + 1));
      const say = m.phase === 'vote' ? `**${v.agree ? 'Đồng ý' : 'Phản đối'}.** ${v.reason || ''}${v.notes?.length ? `\n\nNhắc thêm: ${[].concat(v.notes).join('; ')}` : ''}` : v.plan || v.report;
      if (typeof say === 'string') { box.append(markdown(say)); return box; }
    } catch { /* hiện nguyên văn */ }
  }
  box.append(markdown(m.text));
  return box;
}

function resultCard(m) {
  const md = h('div', { class: 'md' });
  md.append(markdown(m.text));
  if (m.kind === 'plan') {
    return h('section', { class: `result${m.agreed ? '' : ' warn'}` },
      h('h2', {}, m.agreed ? 'Cả nhóm đã thống nhất' : 'Nhóm chưa thống nhất hoàn toàn'), md,
      m.tasks.length ? h('ul', { class: 'tasks' }, ...m.tasks.map((t) => h('li', {}, h('strong', {}, agent(t.agent).name), `: ${t.title}`))) : null,
      m.notes ? h('p', { class: 'votes' }, `Giao kèm cho người làm: ${m.notes}`) : null,
      m.reason ? h('p', { class: 'votes' }, `Ý kiến còn lại: ${m.reason}`) : null);
  }
  const mark = { A: 'thêm', M: 'sửa', D: 'xoá' };
  return h('section', { class: `result${m.ok ? '' : ' warn'}` },
    h('h2', {}, m.ok ? 'Đã xong' : 'Xong nhưng còn vấn đề'), md,
    m.reviewer ? h('p', { class: 'votes' }, `${agent(m.reviewer).name} kiểm tra${m.independent ? '' : ' (AI này cũng tham gia làm nên chưa phải kiểm tra độc lập)'}.`) : null,
    m.files ? fold(`f${m.id}`, false, { class: 'files' }, [`${m.files.length} tệp đã đổi`], ...m.files.map((f) => h('code', {}, `${mark[f.status] || f.status}  ${f.path}`))) : null,
    m.undo ? h('button', { disabled: current.status === 'running', onclick: act(async () => {
      if (confirm('Đưa các tệp nhóm vừa đổi về như trước? Tệp bạn đã sửa tiếp sau đó sẽ được giữ nguyên.')) await api(`sessions/${current.id}/undo`, { messageId: m.id });
    }) }, 'Hoàn tác thay đổi') : null);
}

// ---------- cài đặt ----------

$('settings-open').onclick = () => { drawSettings(); $('settings').showModal(); };
$('settings-close').onclick = () => $('settings').close();
const save = act(async (patch) => { await api('settings', patch); });
let pairInfo = null;
let teleCode = '';

function toggle(label, value, onchange) {
  return h('div', { class: 'field' }, h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: value, disabled: !state.local, onchange: (e) => onchange(e.target.checked) }), h('span', {}), label));
}
function choose(label, value, options, onchange) {
  const id = `f-${label.length}-${options.length}`;
  return h('div', { class: 'field' }, h('label', { htmlFor: id }, label), h('select', { id, disabled: !state.local, onchange: (e) => onchange(e.target.value) }, ...options.map(([v, t]) => h('option', { value: v, selected: v === value }, t))));
}

function drawSettings() {
  const s = state.settings;
  const bodyEl = $('settings-body');
  if (bodyEl.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox])')) return; // đang gõ
  const out = [h('h3', {}, 'Các AI')];
  if (state.local) out.push(h('button', { onclick: () => state.agents.filter((a) => a.found).forEach((a) => test(a.id)) }, 'Kiểm tra tất cả'));
  for (const a of state.agents) {
    const st = a.health;
    const line = !a.found ? 'Chưa cài trên máy tính.' : !st ? 'Đã cài, chưa kiểm tra.' : st.status === 'testing' ? 'Đang gọi thử…' : st.status === 'ok' ? `Hoạt động tốt, trả lời sau ${seconds(st.ms)}.` : st.error;
    const extra = { chatgpt: ' Dùng chung đăng nhập và lượt dùng với Codex, chỉ tư vấn.', gemini: ' Dùng chung đăng nhập và lượt dùng với Antigravity, chỉ tư vấn.' }[a.id] || '';
    out.push(h('div', { class: 'agent' }, h('strong', {}, a.name),
      h('div', { class: 'acts' },
        a.found ? h('button', { disabled: st?.status === 'testing', onclick: () => test(a.id) }, 'Gọi thử') : h('a', { href: a.install, target: '_blank', rel: 'noopener' }, 'Hướng dẫn cài'),
        a.found && desktop ? h('button', { onclick: () => desktop.login(a.id) }, 'Đăng nhập') : null),
      h('p', { class: st?.status === 'error' ? 'error' : '' }, line + extra),
      a.usage ? h('p', { class: a.usage.used >= 0.9 ? 'error' : '' }, `Đã dùng ${Math.round(a.usage.used * 100)}% hạn mức${{ seven_day: ' tuần', five_hour: ' 5 giờ' }[a.usage.period] || ''}.`) : null,
      state.local ? h('input', { value: a.model, placeholder: 'Model (bỏ trống để dùng mặc định)', 'aria-label': `Model của ${a.name}`, onchange: (e) => save({ models: { [a.id]: e.target.value } }) }) : null));
  }
  out.push(h('h3', {}, 'Làm việc chung'),
    choose('AI chủ trì', s.lead, state.agents.map((a) => [a.id, a.name]), (v) => save({ lead: v })),
    choose('Mức bàn bạc', s.depth, [['ky', 'Kỹ, có phản biện'], ['nhanh', 'Nhanh, đỡ tốn lượt']], (v) => save({ depth: v })),
    toggle('Thống nhất xong thì tự làm luôn', s.autoExecute, (v) => save({ autoExecute: v })),
    toggle('Có AI hết lượt thì gọi Hermes vào thay', s.hermesReserve, (v) => save({ hermesReserve: v })));
  if (state.local) {
    out.push(h('h3', {}, 'Nói để nhập'), choose('Ngôn ngữ khi nói', s.speechLanguage, [['vi', 'Tiếng Việt'], ['en', 'Tiếng Anh']], (v) => save({ speechLanguage: v })));
    out.push(h('h3', {}, 'Điều khiển từ điện thoại'),
      toggle('Cho điện thoại kết nối', s.remote.enabled, (v) => { pairInfo = null; save({ remote: { ...s.remote, enabled: v } }); }));
    if (s.remote.enabled) {
      const names = { tailscale: 'Tailscale, dùng được ở mọi nơi', lan: 'chỉ trong mạng nhà' };
      if (s.addresses.length) out.push(choose('Đường kết nối', s.addresses.some((a) => a.address === s.remote.address) ? s.remote.address : s.addresses[0].address, s.addresses.map((a) => [a.address, `${a.address} (${names[a.kind]})`]), (v) => save({ remote: { enabled: true, address: v } })));
      if (!s.addresses.some((a) => a.kind === 'tailscale')) out.push(h('p', { class: 'note' }, 'Muốn ra lệnh khi ở ngoài, cài Tailscale trên máy tính và điện thoại, hoặc dùng Telegram bên dưới. Chỉ dùng mạng nhà khi bạn tin cậy mạng Wi-Fi đó, vì đường truyền này không mã hoá.'));
      if (s.remoteError) out.push(h('p', { class: 'error' }, s.remoteError));
      out.push(h('button', { onclick: act(async () => { pairInfo = await api('pair-code', {}); drawSettings(); }) }, 'Tạo mã ghép đôi'));
      if (pairInfo) out.push(h('div', { class: 'qr' }, h('img', { src: pairInfo.qr, alt: 'Mã QR ghép đôi' }), h('div', {}, h('p', {}, 'Quét bằng camera điện thoại, hoặc mở ', h('code', {}, s.remoteUrl), ' rồi nhập mã:'), h('b', {}, pairInfo.code), h('p', { class: 'note' }, 'Mã dùng một lần, hết hạn sau 5 phút.'))));
      for (const d of s.devices) out.push(h('div', { class: 'field' }, `${d.name}, ghép ngày ${new Date(d.at).toLocaleDateString('vi-VN')}`, h('button', { onclick: act(async () => { await api(`devices/${d.id}/remove`, {}); refresh(); }) }, 'Gỡ')));
    }
    out.push(h('h3', {}, 'Ra lệnh qua Telegram'),
      h('p', { class: 'note' }, 'Nhắn @BotFather trên Telegram để tạo bot riêng, rồi dán token vào đây. Nội dung trao đổi sẽ đi qua máy chủ Telegram.'),
      toggle('Bật Telegram', s.telegram.enabled, act(async (v) => { await api('telegram', { enabled: v }); refresh(); })),
      h('input', { type: 'password', placeholder: 'Dán token bot rồi nhấn Enter', 'aria-label': 'Token bot Telegram', autocomplete: 'off', onchange: act(async (e) => { const token = e.target.value; e.target.value = ''; e.target.blur(); await api('telegram', { token, enabled: true }); toast('Đã lưu token.'); refresh(); }) }));
    if (s.telegram.enabled) {
      out.push(h('p', { class: 'note' }, `${s.telegramStatus || 'Đang nối…'}. ${s.telegram.chats ? `Đã ghép ${s.telegram.chats} tài khoản.` : 'Chưa ghép tài khoản nào.'}`),
        h('button', { onclick: act(async () => { teleCode = (await api('telegram', { action: 'pair' })).code; drawSettings(); }) }, 'Tạo mã ghép Telegram'));
      if (teleCode) out.push(h('p', {}, 'Nhắn cho bot: ', h('code', {}, `/ghep ${teleCode}`)));
      if (s.telegram.chats) out.push(' ', h('button', { onclick: act(async () => { await api('telegram', { action: 'forget' }); refresh(); }) }, 'Gỡ hết tài khoản'));
    }
    out.push(h('h3', {}, 'Máy tính'),
      toggle('Giữ máy không ngủ khi bật điều khiển từ xa', s.keepAwake, (v) => save({ keepAwake: v })),
      toggle('Tự mở khi khởi động máy', s.startAtLogin, (v) => save({ startAtLogin: v })));
  } else out.push(h('p', { class: 'note' }, 'Các cài đặt khác chỉ đổi được trên máy tính.'));
  bodyEl.replaceChildren(...out.filter(Boolean));
}

const test = act((id) => api(`agents/${id}/test`, {}));

// ---------- vào ứng dụng ----------

$('pair-form').onsubmit = async (e) => {
  e.preventDefault();
  $('pair-error').textContent = '';
  try { await redeem({ code: $('pair-code').value }); } catch (err) { $('pair-error').textContent = err.message; }
};

const hash = new URLSearchParams(location.hash.slice(1));
if (location.hash) history.replaceState(null, '', '/');
const first = hash.get('ghep') ? redeem({ code: hash.get('ghep') }) : hash.get('khoa') ? redeem({ key: hash.get('khoa') }) : boot();
first.catch((e) => { showPair(); $('pair-error').textContent = hash.size ? e.message : ''; });
