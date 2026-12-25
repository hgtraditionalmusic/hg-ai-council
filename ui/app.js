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
let thinking = saved('thinking', 'thuong');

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
  state.update = next.update;
  drawUpdate();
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
  } else if (e.type === 'website') { if ($('website').open) $('website').close(); toast(`Đã nối ${e.host}.`); refresh();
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

// Bản mới tự tải và tự cài lúc rảnh. Khung này chỉ để biết, hoặc để cài ngay.
function drawUpdate() {
  const u = state.update;
  const text = u && { 'dang-tai': `Đang tải bản ${u.version}${u.percent ? `, ${u.percent}%` : ''}`, 'san-sang': `Bản ${u.version} đã tải xong. Sẽ tự cài khi bạn không dùng ứng dụng.`, 'dang-cai': `Đang cài bản ${u.version}, ứng dụng sẽ tự mở lại.`, 'khong-cai-duoc': `Chưa tự cài được bản ${u.version}. ${u.error}` }[u.state];
  $('update').hidden = !text;
  if (text) {
    $('update').replaceChildren(text, u.state === 'san-sang' ? h('button', { onclick: act(() => api('update', {})) }, 'Cập nhật ngay') : '',
      u.state === 'khong-cai-duoc' ? h('a', { href: 'https://github.com/hgtraditionalmusic/hg-hoi-dong-ai/releases/latest', target: '_blank', rel: 'noopener' }, 'Tải tay') : '');
  }
  if (u?.justUpdated) { toast(`Đã cập nhật lên bản ${state.version}.`); u.justUpdated = false; api('update', { action: 'seen' }); }
}

function drawAll() { drawUpdate(); drawSessions(); drawHead(); drawMic(); drawChips(); drawLog(); }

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
  const chip = (a) => h('button', {
    type: 'button', class: `chip${a.found ? '' : ' off'}`, 'aria-pressed': String(picked.includes(a.id)), title: a.found ? '' : `Chưa cài ${a.name} trên máy tính`,
    onclick: () => {
      if (council) team = team.includes(a.id) ? team.filter((x) => x !== a.id) : [...team, a.id];
      else { solo = [a.id]; keep('solo', solo); }
      drawChips();
    },
  }, a.name);
  const group = (label, worker) => h('div', { class: 'group' }, h('small', {}, label), ...state.agents.filter((a) => a.worker === worker).map(chip));
  $('chips').replaceChildren(...(council ? [group('Bàn', false), group('Nghiệm thu và làm', true)] : state.agents.map(chip)));
  const names = picked.map((id) => agent(id).name);
  const out = picked.map((id) => agent(id).out).filter(Boolean).join(' ');
  const low = picked.map(agent).filter((a) => a.usage?.used >= 0.9).map((a) => `${a.name} đã dùng ${Math.round(a.usage.used * 100)}% hạn mức.`).join(' ');
  $('hint').textContent = `${council
    ? councilHint()
    : `Chỉ ${names.join(', ')} trả lời.`} ${thinking === 'sau' ? 'Dùng model mạnh nên tốn nhiều token hơn.' : ''} ${low} ${out}`;
}

function councilHint() {
  const list = (worker) => state.agents.filter((a) => a.worker === worker && team.includes(a.id)).map((a) => a.name).join(', ');
  const [talk, work] = [list(false), list(true)];
  if (team.length < 2) return 'Chọn ít nhất hai AI để làm việc chung.';
  if (talk && work) return `${talk} bàn và chốt phương án. ${work} nghiệm thu rồi làm.`;
  return work ? `${work} tự bàn, biểu quyết rồi làm luôn.` : `${talk} chỉ bàn và trả lời, không ai làm việc trên máy.`;
}

$('thinking').value = thinking;
$('thinking').onchange = () => { thinking = $('thinking').value; keep('thinking', thinking); drawChips(); };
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
$('text').oninput = () => { grow(); keep('draft', $('text').value); };
// Giữ chữ đang gõ dở, phòng khi ứng dụng tự cập nhật rồi mở lại.
$('text').value = saved('draft', '');
$('text').onkeydown = (e) => {
  // Trên điện thoại Enter là xuống dòng. isComposing để bộ gõ tiếng Việt không gửi nhầm.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
};

// Gửi một yêu cầu kèm các tệp đang đính.
async function deliver(what) {
  if (!current) {
    const { id } = await api('sessions', { folder });
    if (newLevel !== 'work') await api(`sessions/${id}/level`, { level: newLevel });
    await openSession(id);
    folder = '';
    newLevel = 'work';
  }
  const { id } = current;
  for (const f of files) f.id ??= await upload(id, f);
  await api(`sessions/${id}/send`, { ...what, thinking, files: files.map((f) => f.id) });
  files.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
  files = [];
}

let sending = false;
$('composer').onsubmit = act(async (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if ((!text && !files.length) || sending) return;
  sending = true;
  try {
    await deliver({ text, mode: council ? 'council' : 'solo', agents: council ? team : solo });
    $('text').value = '';
    keep('draft', '');
    grow();
    $('log').scrollTop = $('log').scrollHeight;
  } finally { sending = false; files.forEach((f) => { f.sent = null; }); drawFiles(); }
});
// ---------- bàn trên web ----------

// Nghiên cứu chuyên sâu trên web dùng lượt của gói web, không tốn token của app. Hai hãng không mở cổng cho app khác
// điều khiển chỗ đó, nên người dùng tự bấm gửi ở web rồi dán kết quả về đây.
const WEBS = [['Gemini', 'https://gemini.google.com/app'], ['ChatGPT', 'https://chatgpt.com/']];
const webPrompt = (ask, answer) => `${answer ? `Dưới đây là yêu cầu của tôi và phương án một AI khác đã nghiên cứu. Hãy kiểm tra kỹ, chỉ ra chỗ sai hoặc thiếu, rồi viết lại thành MỘT phương án cuối cùng tốt nhất.` : 'Hãy nghiên cứu chuyên sâu yêu cầu dưới đây rồi đưa ra MỘT phương án tốt nhất.'}

YÊU CẦU:
${ask}
${answer ? `\nPHƯƠNG ÁN CẦN KIỂM TRA:\n${answer}\n` : ''}
Phương án sẽ được giao cho các AI khác làm trên máy tính của tôi, nên hãy viết bằng tiếng Việt, tối đa 1.500 từ, gồm: mục tiêu, các bước làm cụ thể theo thứ tự, nội dung cần dùng, rủi ro và cách kiểm tra kết quả. Đừng hỏi lại tôi, chỗ nào chưa rõ thì chọn cách hợp lý nhất và ghi rõ đã chọn gì. Điều chưa chắc thì ghi là chưa chắc.`;

// Chép ngay trong lúc bấm, không chờ, để trình duyệt không chặn cả việc chép lẫn việc mở trang.
function copy(text, near) {
  const box = h('textarea', { value: text, readOnly: true, style: 'position:fixed;top:0;left:0;opacity:0' });
  near.append(box);
  box.select();
  box.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy');
  box.remove();
  return ok;
}

function openWebPlan() {
  const form = $('webplan-form');
  const ask = h('textarea', { rows: 3, value: $('text').value.trim() || saved('webAsk', ''), oninput: () => keep('webAsk', ask.value) });
  const answer = h('textarea', { rows: 8, value: saved('webPlan', ''), placeholder: 'Dán kết quả từ web vào đây', oninput: () => { keep('webPlan', answer.value); draw(); } });
  const hint = h('p', { class: 'note' });
  const go = h('button', { class: 'primary' }, 'Giao nhóm làm');
  const webs = WEBS.map(([name, url]) => h('button', { type: 'button', onclick: () => {
    if (!ask.value.trim()) { toast('Hãy ghi yêu cầu trước.'); ask.focus(); return; }
    const ok = copy(webPrompt(ask.value.trim(), answer.value.trim()), form);
    window.open(url, '_blank', 'noopener');
    toast(ok ? `Đã chép câu hỏi. Dán vào ${name}, chọn nghiên cứu chuyên sâu rồi gửi.` : 'Máy không cho chép tự động. Bạn tự chép yêu cầu ở ô trên.');
  } }));
  const workers = () => team.filter((id) => agent(id).worker);
  function draw() {
    const has = !!answer.value.trim();
    webs.forEach((b, i) => { b.textContent = has ? `Nhờ ${WEBS[i][0]} xét lại` : `Chép câu hỏi và mở ${WEBS[i][0]}`; });
    hint.textContent = has
      ? 'Muốn hai bên bàn với nhau thì nhờ AI kia xét lại, rồi dán bản cuối thay vào đây. Không cần thì giao nhóm làm luôn.'
      : 'Trên web, dán câu hỏi, bật nghiên cứu chuyên sâu (Deep Research) rồi gửi. Phần này dùng lượt của gói web, không tốn token của app.';
    go.disabled = !has;
  }
  form.replaceChildren(h('label', {}, 'Yêu cầu', ask), h('div', { class: 'acts' }, ...webs), hint,
    h('label', {}, 'Phương án', answer),
    h('p', { class: 'note' }, workers().length ? `${workers().map((id) => agent(id).name).join(', ')} nghiệm thu rồi làm. AI nào hết lượt thì AI khác làm thay.` : 'Chưa chọn AI nào làm việc. Bật Làm việc chung rồi chọn Claude, Codex hoặc Antigravity.'), go);
  draw();
  form.onsubmit = act(async (e) => {
    e.preventDefault();
    if (sending) return;
    if (!ask.value.trim()) { toast('Hãy ghi yêu cầu trước.'); ask.focus(); return; }
    sending = true;
    go.disabled = true;
    try {
      await deliver({ text: ask.value.trim(), given: answer.value.trim(), mode: 'council', agents: team });
      if ($('text').value.trim() === ask.value.trim()) { $('text').value = ''; keep('draft', ''); grow(); }
      keep('webAsk', '');
      keep('webPlan', '');
      $('webplan').close();
    } finally { sending = false; go.disabled = false; files.forEach((f) => { f.sent = null; }); drawFiles(); }
  });
  $('webplan').showModal();
}
$('web-plan').onclick = () => openWebPlan();
$('webplan-close').onclick = () => $('webplan').close();

$('stop').onclick = act(() => api(`sessions/${current.id}/stop`, {}));
// Bấm là khung mất ngay. Sau đó tải lại phiên, để đúng cả khi luồng tin bị đứt; máy chủ từ chối thì khung hiện lại.
const decide = (what) => act(async () => {
  const { id } = current;
  $('pending').hidden = true;
  try { await api(`sessions/${id}/${what}`, {}); } finally {
    const [now, next] = await Promise.all([api(`sessions/${id}`), api('state')]);
    state.sessions = next.sessions;
    if (current?.id === id) { current = now; drawHead(); drawLog(); }
    drawSessions();
  }
});
$('approve').onclick = decide('approve');
$('reject').onclick = decide('reject');
$('new').onclick = newSession;
$('open-side').onclick = () => $('side').classList.add('open');
$('close-side').onclick = () => $('side').classList.remove('open');

// ---------- nội dung ----------

let logTimer = 0;
function scheduleLog() { if (!logTimer) logTimer = requestAnimationFrame(() => { logTimer = 0; drawLog(); }); }

const PHASES = { propose: 'Đề xuất', critique: 'Phản biện', plan: 'Lập phương án chung', vote: 'Biểu quyết', accept: 'Nghiệm thu phương án', task: 'Chia nhau làm', review: 'Kiểm tra kết quả' };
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
      h('p', {}, 'Chọn một AI ở dưới để ra lệnh riêng. Bật Làm việc chung thì ChatGPT và Gemini bàn, chốt một phương án, rồi các AI còn lại nghiệm thu và làm.')));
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
  const key = JSON.stringify([m.status, m.text, m.tools, m.error, m.undo, m.state, m.ms, m.bill, m.decision, waits(m), m.kind === 'plan' && asked(m), current.status]);
  const hit = cache.get(m.id);
  if (hit?.key === key) return hit.node;
  const node = buildMessage(m);
  cache.set(m.id, { key, node });
  return node;
}

function buildMessage(m) {
  const node = buildCard(m);
  if (m.bill) node.append(h('p', { class: 'bill' }, m.bill));
  return node;
}

function buildCard(m) {
  if (m.role === 'user') return h('div', { class: 'msg user' }, h('small', {}, m.given ? `Gửi cả nhóm, kèm phương án có sẵn ${m.given.toLocaleString('vi-VN')} ký tự` : m.mode === 'council' ? 'Gửi cả nhóm' : `Gửi ${m.to.map((a) => agent(a).name).join(', ')}`), m.text,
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
  if (m.phase === 'vote' || m.phase === 'accept' || m.phase === 'plan' || m.phase === 'review') {
    if (m.status === 'running') return null;
    try {
      const v = JSON.parse(m.text.slice(m.text.indexOf('{'), m.text.lastIndexOf('}') + 1));
      const say = m.phase === 'vote' || m.phase === 'accept' ? `**${v.agree ? (m.phase === 'accept' ? 'Đạt' : 'Đồng ý') : m.phase === 'accept' ? 'Chưa đạt' : 'Phản đối'}.** ${v.reason || ''}${v.notes?.length ? `\n\nNhắc thêm: ${[].concat(v.notes).join('; ')}` : ''}` : v.plan || v.report;
      if (typeof say === 'string') { box.append(markdown(say)); return box; }
    } catch { /* hiện nguyên văn */ }
  }
  box.append(markdown(m.text));
  return box;
}

// Thay đổi của nhóm trên bản sao mã nguồn, chờ đưa lên web hoặc đã đưa lên.
function webCard(m) {
  const mark = { A: 'thêm', M: 'sửa' };
  const site = m.site.replace(/^https?:\/\//, '');
  const title = { cho: `Sẵn sàng đưa lên ${site}`, 'dang-dua': `Đang đưa lên ${site}…`, xong: `Đã công khai trên ${site}`, 'da-tra-lai': `Đã trả ${site} về bản trước`, cu: 'Đã có bản thay đổi mới hơn ở dưới', bo: 'Không đưa lên web' }[m.state];
  const busy = current.status === 'running';
  return h('section', { class: `result${m.error || m.merge.length ? ' warn' : ''}` }, h('h2', {}, title),
    m.state === 'cho' && !m.error ? h('p', {}, `Có ${m.files.length} thay đổi trong thư mục ${m.dir || 'web'}, chưa đưa lên. Ứng dụng sẽ sao lưu trước và tự trả lại bản cũ nếu web lỗi.`) : null,
    m.state === 'xong' ? h('p', {}, `Đã sao lưu bản cũ, đưa lên ${m.files.length} thay đổi và mở lại ${m.checked} trang, không thấy lỗi. Hãy tự xem lại giao diện một lượt. `, h('a', { href: m.site, target: '_blank', rel: 'noopener' }, 'Mở website')) : null,
    m.error ? h('p', { class: 'error' }, m.error) : null,
    m.merge.length ? h('p', { class: 'votes' }, `Trên web đã có bản khác của: ${m.merge.join(', ')}. Hãy giao nhóm gộp lại trước.`) : null,
    fold(`w${m.id}`, false, { class: 'files' }, [`${m.files.length} mục`], ...m.files.map((f) => h('code', {}, `${mark[f.status]}  ${f.path}`))),
    m.refused?.length ? h('p', { class: 'votes' }, `Không đưa lên: ${m.refused.join(', ')}.`) : null,
    m.state === 'cho' && !m.merge.length ? h('button', { class: 'primary', disabled: busy, onclick: act(async () => {
      if (confirm(`Đưa ${m.files.length} thay đổi lên ${site}? Khách sẽ thấy ngay.`)) await api(`sessions/${current.id}/publish`, { messageId: m.id });
    }) }, 'Công khai lên web') : null,
    m.state === 'cho' ? h('button', { disabled: busy, onclick: act(() => api(`sessions/${current.id}/drop-web`, { messageId: m.id })) }, 'Bỏ') : null,
    m.state === 'xong' ? h('button', { disabled: busy, onclick: act(async () => {
      if (confirm(`Trả ${site} về bản trước lần đưa lên này?`)) await api(`sessions/${current.id}/unpublish`, { messageId: m.id });
    }) }, 'Trả web về bản trước') : null);
}

function planCard(m) {
  const md = h('div', { class: 'md' });
  md.append(markdown(m.text));
  return h('section', { class: `result${m.agreed ? '' : ' warn'}` },
    h('h2', {}, !m.agreed ? 'Nhóm chưa chốt được phương án' : m.votes?.every((v) => v.agree) ? 'Cả nhóm đã thống nhất' : 'Nhóm đã chốt theo đa số'), md,
    m.tasks.length ? h('ul', { class: 'tasks' }, ...m.tasks.map((t) => h('li', {}, h('strong', {}, agent(t.agent).name), `: ${t.title}`))) : null,
    m.notes ? h('p', { class: 'votes' }, `Giao kèm cho người làm: ${m.notes}`) : null,
    m.reason ? h('p', { class: 'votes' }, `Ý kiến còn lại: ${m.reason}`) : null);
}

// Chỉ phương án mới nhất của phiên đang chờ mới cần người dùng quyết.
const waits = (m) => m.kind === 'plan' && !!current.pending && current.messages.findLast((x) => x.kind === 'plan') === m;
// Sau phương án này người dùng đã ra yêu cầu khác.
const asked = (m) => current.messages.slice(current.messages.indexOf(m) + 1).some((x) => x.role === 'user');
const closed = (m, title, ...kids) => fold(`x${m.id}`, false, { class: 'closed' }, [title], ...kids);

function resultCard(m) {
  if (m.kind === 'web') return m.state === 'bo' || m.state === 'cu' ? closed(m, m.state === 'bo' ? 'Bản sửa web đã bỏ, không đưa lên' : 'Bản sửa web cũ, đã có bản mới hơn', webCard(m)) : webCard(m);
  if (m.kind === 'plan' && !waits(m) && (m.decision || (!m.agreed && asked(m)))) {
    return closed(m, { lam: 'Phương án bạn đã duyệt', bo: 'Phương án đã bỏ', thay: 'Phương án cũ, đã thay bằng yêu cầu mới' }[m.decision] || 'Phương án cũ, không cần duyệt nữa', planCard(m));
  }
  if (m.kind === 'plan') return planCard(m);
  const md = h('div', { class: 'md' });
  md.append(markdown(m.text));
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
let telePair = null;
const pairTelegram = async () => { telePair = await api('telegram', { action: 'pair' }); };

function toggle(label, value, onchange) {
  return h('div', { class: 'field' }, h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: value, disabled: !state.local, onchange: (e) => onchange(e.target.checked) }), h('span', {}), label));
}
function choose(label, value, options, onchange) {
  const id = `f-${label.length}-${options.length}`;
  return h('div', { class: 'field' }, h('label', { htmlFor: id }, label), h('select', { id, disabled: !state.local, onchange: (e) => onchange(e.target.value) }, ...options.map(([v, t]) => h('option', { value: v, selected: v === value }, t))));
}

// Biểu mẫu nối website nằm ở hộp thoại riêng, để cài đặt vẽ lại không làm mất chữ đang gõ.
function openWebsite(w = null) {
  const field = (name, label, props = {}) => h('label', {}, label, h('input', { name, value: w?.[name] ?? '', autocomplete: 'off', spellcheck: false, ...props }));
  const secret = (name, label, kept) => field(name, label, { type: 'password', value: '', autocomplete: 'new-password', placeholder: kept ? 'Để trống nếu giữ nguyên' : '' });
  const error = h('p', { class: 'error' });
  const hint = h('p', { class: 'note' }, 'Bấm nút dưới, trình duyệt mở trang WordPress của bạn, bấm Chấp thuận là nối xong. Website chặn trang đó thì ứng dụng sẽ chỉ cách khác.');
  const url = field('url', 'Địa chỉ website', { placeholder: 'tenwebsite.vn', required: true, readOnly: !!w });
  const one = h('button', { class: 'primary', type: 'button' }, 'Nối qua WordPress');
  const go = h('button', {}, 'Lưu và kiểm tra');
  const wp = h('details', { open: !!w?.wpUser }, h('summary', {}, 'Tự nhập tài khoản WordPress'),
    h('p', { class: 'note' }, 'Để sửa chữ trên trang và bài viết. Mật khẩu ứng dụng tạo trong WordPress, mục Hồ sơ, khác với mật khẩu đăng nhập và thu hồi được bất cứ lúc nào.'),
    field('wpUser', 'Tên đăng nhập WordPress (không phải tên đặt cho mật khẩu ứng dụng)'), secret('wpPassword', 'Mật khẩu ứng dụng', w?.wpUser));
  const ftp = h('details', { open: !!w?.host }, h('summary', {}, 'Cho sửa cả giao diện và mã nguồn (FTP)'),
    h('p', { class: 'note' }, 'Dùng tài khoản FTP của hosting. Nên tạo riêng một tài khoản chỉ mở thư mục của website.'),
    field('host', 'Máy chủ FTP', { placeholder: 'Tên máy chủ hosting ghi trong mục FTP Accounts' }),
    field('user', 'Tên đăng nhập FTP'), secret('password', 'Mật khẩu FTP', w?.host),
    h('label', {}, 'Thư mục mã nguồn, mỗi dòng một thư mục', h('textarea', { name: 'folders', rows: 4, spellcheck: false, placeholder: 'Để trống để ứng dụng tự tìm' }, (w?.folders || []).join('\n'))));
  const wait = async (button, job) => {
    const label = button.textContent;
    one.disabled = go.disabled = true;
    button.textContent = 'Đang nối…';
    error.textContent = '';
    try { await job(); } catch (x) { error.textContent = x.message; } finally { one.disabled = go.disabled = false; button.textContent = label; }
  };
  one.onclick = () => wait(one, async () => {
    const address = url.querySelector('input');
    if (!address.reportValidity()) return;
    const { by } = await api('website', { action: 'link', url: address.value });
    if (by !== 'tay') { hint.textContent = `Đã mở trình duyệt. Đăng nhập WordPress nếu được hỏi, ${by === 'dat-ten' ? 'gõ HG Hoi Dong AI vào ô tên, ' : ''}đánh dấu ô đồng ý nếu có, bấm nút chấp thuận, rồi cho phép mở HG Hội Đồng AI.`; return; }
    hint.textContent = 'Website này chặn cách nối một chạm, nên trình duyệt đang mở trang Hồ sơ. Ở mục Mật khẩu ứng dụng, đặt tên HG Hoi Dong AI, bấm Thêm mật khẩu ứng dụng, rồi chép mật khẩu vừa hiện vào ô bên dưới. Ô tên là tên đăng nhập WordPress của bạn.';
    wp.open = true;
    wp.querySelector('input').focus();
  });
  $('website-form').replaceChildren(url, hint, one, wp, ftp,
    h('p', { class: 'note' }, 'Mật khẩu được mã hoá trên máy này và không gửi cho AI nào.'), error, go);
  $('website-form').onsubmit = (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(e.target));
    wait(go, async () => {
      await api('website', { ...d, folders: d.folders.split('\n') });
      $('website').close();
      toast('Đã nối website.');
      refresh();
    });
  };
  $('website').showModal();
}
$('website-close').onclick = () => $('website').close();

function drawSettings() {
  const s = state.settings;
  const bodyEl = $('settings-body');
  if (bodyEl.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox])')) return; // đang gõ
  const out = [h('h3', {}, 'Các AI')];
  if (state.local) out.push(h('button', { onclick: () => state.agents.filter((a) => a.found).forEach((a) => test(a.id)) }, 'Kiểm tra tất cả'));
  for (const a of state.agents) {
    const st = a.health;
    const line = !a.found ? 'Chưa cài trên máy tính.' : !st ? 'Đã cài, chưa kiểm tra.' : st.status === 'testing' ? 'Đang gọi thử…' : st.status === 'ok' ? `Hoạt động tốt, trả lời sau ${seconds(st.ms)}.` : st.error;
    const extra = { chatgpt: ' Dùng chung đăng nhập và lượt dùng với Codex, chỉ tư vấn.', gemini: s.geminiKey ? ' Dùng khoá API riêng, chỉ tư vấn.' : ' Dùng chung đăng nhập và lượt dùng với Antigravity, chỉ tư vấn. Dán khoá API để Gemini có lượt riêng.' }[a.id] || '';
    out.push(h('div', { class: 'agent' }, h('strong', {}, a.name),
      h('div', { class: 'acts' },
        a.found ? h('button', { disabled: st?.status === 'testing', onclick: () => test(a.id) }, 'Gọi thử') : h('a', { href: a.install, target: '_blank', rel: 'noopener' }, 'Hướng dẫn cài'),
        a.found && desktop && !(a.id === 'gemini' && s.geminiKey) ? h('button', { onclick: () => desktop.login(a.id) }, 'Đăng nhập') : null),
      h('p', { class: st?.status === 'error' ? 'error' : '' }, line + extra),
      a.out && st?.status !== 'error' ? h('p', { class: 'error' }, a.out) : null,
      a.usage ? h('p', { class: a.usage.used >= 0.9 ? 'error' : '' }, `Đã dùng ${Math.round(a.usage.used * 100)}% hạn mức${{ seven_day: ' tuần', five_hour: ' 5 giờ' }[a.usage.period] || ''}.`) : null,
      state.local ? h('input', { value: a.model, placeholder: 'Model (bỏ trống để dùng mặc định)', 'aria-label': `Model của ${a.name}`, onchange: (e) => save({ models: { [a.id]: e.target.value } }) }) : null,
      state.local && a.id === 'gemini' ? geminiKey(s) : null));
  }
  out.push(h('h3', {}, 'Làm việc chung'),
    h('p', { class: 'note' }, 'ChatGPT và Gemini bàn, các AI còn lại nghiệm thu rồi làm. Hai AI này hết lượt thì AI nào còn lượt làm luôn. AI chủ trì viết phương án chung khi có ngồi bàn.'),
    choose('AI chủ trì', s.lead, state.agents.map((a) => [a.id, a.name]), (v) => save({ lead: v })),
    toggle('Thống nhất xong thì tự làm luôn', s.autoExecute, (v) => save({ autoExecute: v })),
    toggle('Các AI làm việc hết lượt cả thì gọi Hermes vào làm thay', s.hermesReserve, (v) => save({ hermesReserve: v })));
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
    out.push(h('h3', {}, 'Website'), h('p', { class: 'note' }, 'Khi yêu cầu nhắc tới một website đã nối, nhóm tải bản đang chạy về, sửa, rồi ứng dụng sao lưu và đưa lên.'));
    for (const w of s.websites) {
      const id = new URL(w.url).hostname.replace(/^www\./, '');
      const can = [w.wpUser && 'chữ trên trang và bài viết', w.host && 'giao diện và mã nguồn'].filter(Boolean).join(', ');
      out.push(h('div', { class: 'agent' }, h('strong', {}, id),
        h('div', { class: 'acts' }, h('button', { onclick: () => openWebsite(w) }, 'Sửa kết nối'),
          h('button', { onclick: act(async () => { if (confirm(`Gỡ kết nối ${id} và xoá mật khẩu đã lưu? Website không đổi gì.`)) { await api('website', { action: 'forget', id }); refresh(); } }) }, 'Gỡ')),
        h('p', {}, `Đã nối. Nhóm sửa được: ${can}.${w.host ? '' : ' Chưa nối FTP nên chưa sửa được giao diện.'}`),
        toggle('Phiên Toàn quyền: nhóm thống nhất và kiểm tra đạt thì tự công khai lên web', w.auto, act(async (v) => { await api('website', { action: 'auto', id, auto: v }); refresh(); }))));
    }
    out.push(h('button', { onclick: () => openWebsite() }, s.websites.length ? 'Nối thêm website' : 'Nối website'));
    out.push(h('h3', {}, 'Ra lệnh qua Telegram'),
      h('p', { class: 'note' }, 'Nhắn @BotFather trên Telegram để tạo bot riêng, rồi dán token vào đây. Nội dung trao đổi sẽ đi qua máy chủ Telegram.'),
      toggle('Bật Telegram', s.telegram.enabled, act(async (v) => { await api('telegram', { enabled: v }); refresh(); })),
      h('input', { type: 'password', placeholder: 'Dán token bot rồi nhấn Enter', 'aria-label': 'Token bot Telegram', autocomplete: 'off', onchange: act(async (e) => { const token = e.target.value; e.target.value = ''; e.target.blur(); await api('telegram', { token, enabled: true }); toast('Đã lưu token.'); await pairTelegram().finally(refresh); }) }));
    if (s.telegram.enabled) {
      out.push(h('p', { class: 'note' }, `${s.telegramStatus || 'Đang nối…'}. ${s.telegram.chats ? `Đã ghép ${s.telegram.chats} tài khoản.` : 'Chưa ghép tài khoản nào.'}`),
        h('button', { onclick: act(async () => { await pairTelegram(); drawSettings(); }) }, 'Tạo mã ghép Telegram'));
      if (telePair) out.push(h('div', { class: 'qr' }, h('img', { src: telePair.qr, alt: 'Mã QR ghép Telegram' }), h('div', {}, h('p', {}, 'Quét bằng camera điện thoại, hoặc ', h('a', { href: telePair.url, target: '_blank', rel: 'noopener' }, `mở @${telePair.bot}`), ', rồi bấm Start.'), h('p', { class: 'note' }, `Hoặc nhắn cho bot: /ghep ${telePair.code}. Mã dùng một lần, hết hạn sau 5 phút.`))));
      if (s.telegram.chats) out.push(' ', h('button', { onclick: act(async () => { await api('telegram', { action: 'forget' }); refresh(); }) }, 'Gỡ hết tài khoản'));
    }
    if (state.update) {
      out.push(h('h3', {}, 'Cập nhật'), h('p', { class: 'note' }, `Đang dùng bản ${state.version}. ${state.update.error || (state.update.state === 'moi-nhat' ? 'Chưa thấy bản mới hơn.' : '')}`),
        toggle('Tự tải và tự cài bản mới', s.autoUpdate, (v) => save({ autoUpdate: v })),
        h('button', { onclick: act(async () => { state.update = await api('update', { action: 'check' }); drawUpdate(); drawSettings(); }) }, 'Kiểm tra ngay'));
    }
    out.push(h('h3', {}, 'Máy tính'),
      toggle('Giữ máy không ngủ khi bật điều khiển từ xa', s.keepAwake, (v) => save({ keepAwake: v })),
      toggle('Tự mở khi khởi động máy', s.startAtLogin, (v) => save({ startAtLogin: v })));
  } else out.push(h('p', { class: 'note' }, 'Các cài đặt khác chỉ đổi được trên máy tính.'));
  bodyEl.replaceChildren(...out.filter(Boolean));
}

function geminiKey(s) {
  return h('div', { class: 'key' }, h('input', { type: 'password', autocomplete: 'off', 'aria-label': 'Khoá API Gemini', placeholder: s.geminiKey ? 'Đã lưu khoá API. Dán khoá mới để thay' : 'Dán khoá API Gemini rồi nhấn Enter', onchange: act(async (e) => {
    const key = e.target.value; e.target.value = ''; e.target.blur();
    if (!key.trim()) return;
    await api('gemini', { key }); toast('Đã lưu khoá Gemini.'); await refresh(); test('gemini');
  }) }),
  h('p', { class: 'note' }, 'Lấy khoá tại ', h('a', { href: 'https://aistudio.google.com/apikey', target: '_blank', rel: 'noopener' }, 'Google AI Studio'), '. Khoá được mã hoá trên máy này. Nội dung gửi đi gồm yêu cầu của bạn và trích tệp trong thư mục đang mở. Ở bậc miễn phí, Google được dùng nội dung đó để cải thiện sản phẩm. Khoá có gắn thanh toán: Google tính tiền theo lượt.'),
  s.geminiKey ? h('button', { onclick: act(async () => { await api('gemini', { key: '' }); refresh(); }) }, 'Xoá khoá') : null);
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
