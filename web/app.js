// Recapo web app (vanilla JS)
const $ = (s, el = document) => el.querySelector(s);
const state = { user: null, aiMode: 'demo', meetings: [], current: null, tab: 'summary', q: '', chat: {}, pollTimer: null };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const highlight = (text, q) => {
  const safe = esc(text);
  if (!q) return safe;
  const re = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
  return safe.replace(re, '<mark>$1</mark>');
};
const fmtTs = (ms) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const fmtDate = (t) => new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const PLATFORM = { meet: 'Google Meet', zoom: 'Zoom', teams: 'Teams', upload: 'Imported' };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !path.startsWith('/api/auth')) { showAuth(); throw new Error('Signed out'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Something went wrong');
  return data;
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}

// ---------------- auth ----------------
let authMode = 'signup';
function setAuthMode(mode) {
  authMode = mode;
  $('#name-row').hidden = mode === 'login';
  $('#auth-submit').textContent = mode === 'login' ? 'Sign in' : 'Create account';
  $('#auth-switch-text').textContent = mode === 'login' ? 'New to Recapo?' : 'Already have an account?';
  $('#auth-switch').textContent = mode === 'login' ? 'Create an account' : 'Sign in';
  $('#auth-error').hidden = true;
}
function showAuth() { $('#app').hidden = true; $('#auth').hidden = false; setAuthMode('login'); }

$('#auth-switch').onclick = () => setAuthMode(authMode === 'login' ? 'signup' : 'login');
$('#auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = { email: f.get('email'), password: f.get('password') };
  if (authMode === 'signup') body.name = f.get('name') || f.get('email').split('@')[0];
  try {
    await api(`/api/auth/${authMode}`, { method: 'POST', body });
    await boot();
  } catch (err) { $('#auth-error').textContent = err.message; $('#auth-error').hidden = false; }
};
$('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.hash = ''; showAuth(); };

// ---------------- list ----------------
async function loadList() {
  const { meetings } = await api('/api/meetings' + (state.q ? `?q=${encodeURIComponent(state.q)}` : ''));
  state.meetings = meetings;
  renderList();
}

function dayLabel(t) {
  const d = new Date(t * 1000), today = new Date();
  const diff = Math.floor((new Date(today.toDateString()) - new Date(d.toDateString())) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'This week';
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function renderList() {
  const el = $('#meeting-list');
  if (!state.meetings.length) {
    el.innerHTML = `<p class="muted small" style="padding:10px">${state.q ? 'No meetings match your search.' : 'No meetings yet.'}</p>`;
    return;
  }
  let html = '', last = '';
  for (const m of state.meetings) {
    const label = dayLabel(m.started_at);
    if (label !== last) { html += `<div class="group-label">${label}</div>`; last = label; }
    const live = m.status === 'live' ? '<span class="badge live"><span class="dot"></span>Live</span>' : '';
    html += `<button class="m-item ${state.current?.id === m.id ? 'active' : ''}" data-id="${m.id}">
      <div class="m-title">${live}${highlight(m.title, state.q)}</div>
      <div class="m-meta">${PLATFORM[m.platform] || m.platform} · ${fmtDate(m.started_at)} · ${m.segment_count} lines</div>
      ${m.snippet ? `<div class="m-snippet"><b>${esc(m.snippet.speaker)}:</b> ${highlight(m.snippet.text, state.q)}</div>` : ''}
    </button>`;
  }
  el.innerHTML = html;
  el.querySelectorAll('.m-item').forEach((b) => (b.onclick = () => (location.hash = `#/m/${b.dataset.id}`)));
}

let searchT;
$('#search').oninput = (e) => { clearTimeout(searchT); searchT = setTimeout(() => { state.q = e.target.value.trim(); loadList(); }, 220); };

// ---------------- detail ----------------
async function openMeeting(id, { quiet = false } = {}) {
  try {
    const m = await api(`/api/meetings/${id}`);
    const changed = state.current?.id !== m.id;
    state.current = m;
    if (changed) state.tab = 'summary';
    $('#empty').hidden = true; $('#detail').hidden = false;
    renderDetail(quiet && !changed);
    renderList();
    schedulePoll();
  } catch (e) {
    if (!quiet) { toast(e.message); location.hash = ''; }
  }
}

function needsPolling(m) { return m && (m.status === 'live' || (m.segments.length && !m.summary_source)); }
function schedulePoll() {
  clearTimeout(state.pollTimer);
  if (needsPolling(state.current)) {
    state.pollTimer = setTimeout(async () => {
      const before = state.current;
      await openMeeting(before.id, { quiet: true });
      if (before.status !== state.current.status || before.summary_source !== state.current.summary_source) loadList();
    }, 3000);
  }
}

function renderDetail(preserveScroll) {
  const m = state.current;
  const dur = m.ended_at ? Math.max(1, Math.round((m.ended_at - m.started_at) / 60)) : null;
  const speakers = [...new Set(m.segments.map((s) => s.speaker))];
  const scroll = $('#main').scrollTop;
  $('#detail').innerHTML = `
    <header class="detail-head">
      <div class="title-row">
        <input class="title-input" id="title-input" value="${esc(m.title)}" aria-label="Meeting title">
        <div class="head-actions">
          <button class="btn sm" id="copy-md">Copy notes</button>
          <button class="btn sm" id="export-md">Export .md</button>
          <button class="btn sm danger" id="delete">Delete</button>
        </div>
      </div>
      <div class="meta-row">
        ${m.status === 'live' ? '<span class="badge live"><span class="dot"></span>Recording live</span>' : `<span class="badge">${PLATFORM[m.platform] || m.platform}</span>`}
        <span>${fmtDate(m.started_at)}</span>
        ${dur ? `<span>${dur} min</span>` : ''}
        ${speakers.length ? `<span>${speakers.slice(0, 5).map(esc).join(', ')}${speakers.length > 5 ? ` +${speakers.length - 5}` : ''}</span>` : ''}
      </div>
      <nav class="tabs" role="tablist">
        ${['summary', 'transcript', 'ask'].map((t) => `<button class="tab ${state.tab === t ? 'active' : ''}" data-tab="${t}" role="tab">${{ summary: 'Summary', transcript: `Transcript (${m.segments.length})`, ask: 'Ask AI' }[t]}</button>`).join('')}
      </nav>
    </header>
    <section class="tab-body" id="tab-body"></section>`;
  $('#detail').querySelectorAll('.tab').forEach((b) => (b.onclick = () => { state.tab = b.dataset.tab; renderDetail(); }));
  $('#title-input').onchange = async (e) => { await api(`/api/meetings/${m.id}`, { method: 'PATCH', body: { title: e.target.value } }); m.title = e.target.value; loadList(); };
  $('#title-input').onkeydown = (e) => { if (e.key === 'Enter') e.target.blur(); };
  $('#copy-md').onclick = async () => { await navigator.clipboard.writeText(toMarkdown(m)); toast('Notes copied'); };
  $('#export-md').onclick = () => download(`${m.title.replace(/[^\w\- ]+/g, '').trim() || 'meeting'}.md`, toMarkdown(m, true));
  $('#delete').onclick = async () => {
    if (!confirm(`Delete "${m.title}" and its transcript? This can't be undone.`)) return;
    await api(`/api/meetings/${m.id}`, { method: 'DELETE' });
    state.current = null; location.hash = ''; toast('Meeting deleted'); loadList();
  };
  ({ summary: renderSummary, transcript: renderTranscript, ask: renderAsk })[state.tab](m);
  if (preserveScroll) $('#main').scrollTop = scroll;
}

function renderSummary(m) {
  const body = $('#tab-body');
  const s = m.summary;
  const generating = m.segments.length && !m.summary_source;
  if (m.status === 'live') {
    body.innerHTML = `<div class="notice">Recording in progress — the summary is written automatically when you leave the call.
      ${m.segments.length ? `<button class="link" id="end-now">End &amp; summarize now</button>` : ''}</div>${s && !s.error ? summaryCards(s) : ''}`;
    $('#end-now')?.addEventListener('click', async () => { await api(`/api/meetings/${m.id}/end`, { method: 'POST' }); openMeeting(m.id); loadList(); });
    return;
  }
  if (!m.segments.length) { body.innerHTML = '<p class="muted">This meeting has no transcript.</p>'; return; }
  if (generating) { body.innerHTML = '<div class="notice"><span class="spinner"></span>Writing your notes…</div>'; return; }
  let html = '';
  if (s?.error) html += `<div class="notice err">The summary couldn't be generated: ${esc(s.error)}</div>`;
  if (m.summary_source === 'demo') html += `<div class="notice">Demo summary (no AI key set). Add <code>ANTHROPIC_API_KEY</code> on the server for real AI notes, then click Regenerate.</div>`;
  html += `<div class="toolbar"><button class="btn sm" id="regen">↻ Regenerate</button></div>`;
  if (s && !s.error) html += summaryCards(s);
  body.innerHTML = html;
  $('#regen').onclick = async () => { await api(`/api/meetings/${m.id}/summarize`, { method: 'POST' }); openMeeting(m.id); };
  body.querySelectorAll('.actions input').forEach((cb) => (cb.onchange = async () => {
    const i = +cb.dataset.i;
    m.summary.action_items[i].done = cb.checked;
    cb.closest('li').classList.toggle('done', cb.checked);
    await api(`/api/meetings/${m.id}/actions/${i}`, { method: 'PATCH', body: { done: cb.checked } });
  }));
}

function summaryCards(s) {
  const list = (items) => `<ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  let html = `<div class="card"><h3>Overview</h3><p class="tldr" style="margin:0">${esc(s.tldr)}</p></div>`;
  if (s.action_items?.length) {
    html += `<div class="card"><h3>Action items</h3><ul class="actions">${s.action_items.map((a, i) => `
      <li class="${a.done ? 'done' : ''}"><input type="checkbox" data-i="${i}" ${a.done ? 'checked' : ''} aria-label="Mark done">
      <div><span class="task">${esc(a.task)}</span>${a.owner ? `<span class="chip">👤 ${esc(a.owner)}</span>` : ''}${a.due ? `<span class="chip">📅 ${esc(a.due)}</span>` : ''}</div></li>`).join('')}</ul></div>`;
  }
  if (s.key_points?.length) html += `<div class="card"><h3>Key points</h3>${list(s.key_points)}</div>`;
  if (s.decisions?.length) html += `<div class="card"><h3>Decisions</h3>${list(s.decisions)}</div>`;
  if (s.open_questions?.length) html += `<div class="card"><h3>Open questions</h3>${list(s.open_questions)}</div>`;
  return html;
}

function renderTranscript(m) {
  const body = $('#tab-body');
  if (!m.segments.length) { body.innerHTML = `<p class="muted">${m.status === 'live' ? 'Waiting for captions… make sure captions are turned on in the meeting.' : 'No transcript.'}</p>`; return; }
  const q = state.transcriptQ || state.q || '';
  body.innerHTML = `<div class="toolbar"><input class="transcript-filter" id="tfilter" type="search" placeholder="Find in transcript…" value="${esc(q)}">
    <button class="btn sm" id="copy-tr">Copy transcript</button></div><div id="segs"></div>`;
  const draw = () => {
    const f = $('#tfilter').value.trim();
    const segs = f ? m.segments.filter((s) => (s.text + ' ' + s.speaker).toLowerCase().includes(f.toLowerCase())) : m.segments;
    $('#segs').innerHTML = segs.map((s) => `<div class="seg"><div class="seg-time">${fmtTs(s.ts_ms)}</div>
      <div><div class="seg-speaker" style="color:${speakerColor(s.speaker)}">${esc(s.speaker)}</div><div class="seg-text">${highlight(s.text, f)}</div></div></div>`).join('')
      || '<p class="muted">No lines match.</p>';
  };
  $('#tfilter').oninput = () => { state.transcriptQ = $('#tfilter').value; draw(); };
  $('#copy-tr').onclick = async () => { await navigator.clipboard.writeText(transcriptText(m)); toast('Transcript copied'); };
  draw();
}

function renderAsk(m) {
  const body = $('#tab-body');
  const chat = (state.chat[m.id] ||= []);
  const sugg = ['What did we decide?', 'What are my action items?', 'Write a follow-up email to the attendees', 'What risks were raised?'];
  body.innerHTML = `
    ${state.aiMode === 'demo' ? '<div class="notice">Demo mode: answers just quote matching lines. Add an Anthropic API key on the server for real answers.</div>' : ''}
    ${chat.length ? '' : `<div class="suggestions">${sugg.map((s) => `<button class="btn sm sugg">${esc(s)}</button>`).join('')}</div>`}
    <div class="chat">${chat.map((c) => `<div class="bubble ${c.role}">${c.pending ? '<span class="spinner"></span>Thinking…' : esc(c.text)}</div>`).join('')}</div>
    <form class="ask-form" id="ask-form"><input name="q" placeholder="Ask anything about this meeting…" autocomplete="off"><button class="btn primary">Ask</button></form>`;
  const send = async (q) => {
    if (!q.trim()) return;
    chat.push({ role: 'q', text: q }, { role: 'a', pending: true });
    renderAsk(m);
    try {
      const r = await api(`/api/meetings/${m.id}/ask`, { method: 'POST', body: { question: q } });
      chat[chat.length - 1] = { role: 'a', text: r.answer };
    } catch (e) { chat[chat.length - 1] = { role: 'a', text: `⚠ ${e.message}` }; }
    if (state.current?.id === m.id && state.tab === 'ask') renderAsk(m);
  };
  body.querySelectorAll('.sugg').forEach((b) => (b.onclick = () => send(b.textContent)));
  $('#ask-form').onsubmit = (e) => { e.preventDefault(); send(e.target.q.value); };
  $('#ask-form input').focus();
}

const COLORS = ['#5b5bd6', '#d6409f', '#2f9e6b', '#e5484d', '#0b8fc4', '#c27c0e', '#8e4ec6', '#12a594'];
function speakerColor(name) { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; }

function transcriptText(m) { return m.segments.map((s) => `[${fmtTs(s.ts_ms)}] ${s.speaker}: ${s.text}`).join('\n'); }
function toMarkdown(m, withTranscript = false) {
  const s = m.summary && !m.summary.error ? m.summary : null;
  let md = `# ${m.title}\n\n_${fmtDate(m.started_at)} · ${PLATFORM[m.platform] || m.platform}_\n\n`;
  if (s) {
    md += `## Overview\n${s.tldr}\n\n`;
    if (s.action_items?.length) md += `## Action items\n${s.action_items.map((a) => `- [${a.done ? 'x' : ' '}] ${a.task}${a.owner ? ` — ${a.owner}` : ''}${a.due ? ` (${a.due})` : ''}`).join('\n')}\n\n`;
    if (s.key_points?.length) md += `## Key points\n${s.key_points.map((x) => `- ${x}`).join('\n')}\n\n`;
    if (s.decisions?.length) md += `## Decisions\n${s.decisions.map((x) => `- ${x}`).join('\n')}\n\n`;
    if (s.open_questions?.length) md += `## Open questions\n${s.open_questions.map((x) => `- ${x}`).join('\n')}\n\n`;
  }
  if (withTranscript) md += `## Transcript\n\n${transcriptText(m)}\n`;
  return md;
}
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  a.download = name; a.click(); URL.revokeObjectURL(a.href);
}

// ---------------- import ----------------
$('#new-btn').onclick = () => { $('#import-form').reset(); $('#import-error').hidden = true; $('#import-dlg').showModal(); };
$('#import-file').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  $('#import-form').text.value = await f.text();
  if (!$('#import-form').title.value) $('#import-form').title.value = f.name.replace(/\.[^.]+$/, '');
};
$('#import-form').onsubmit = async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const f = e.target;
  if (!f.text.value.trim()) { $('#import-error').textContent = 'Paste a transcript or choose a file.'; $('#import-error').hidden = false; return; }
  $('#import-submit').disabled = true;
  try {
    const r = await api('/api/meetings/import', { method: 'POST', body: { title: f.title.value || 'Imported transcript', text: f.text.value } });
    $('#import-dlg').close();
    await loadList();
    location.hash = `#/m/${r.id}`;
  } catch (err) { $('#import-error').textContent = err.message; $('#import-error').hidden = false; }
  finally { $('#import-submit').disabled = false; }
};
$('#ext-btn').onclick = () => { $('#ext-server').textContent = location.origin; $('#ext-dlg').showModal(); };

// ---------------- routing / boot ----------------
function route() {
  const m = location.hash.match(/^#\/m\/(\d+)/);
  if (m) openMeeting(+m[1]);
  else { state.current = null; clearTimeout(state.pollTimer); $('#detail').hidden = true; $('#empty').hidden = false; renderList(); }
}
window.addEventListener('hashchange', route);

async function boot() {
  try {
    const me = await api('/api/me');
    state.user = me.user; state.aiMode = me.ai_mode;
  } catch { showAuth(); setAuthMode('signup'); return; }
  $('#auth').hidden = true; $('#app').hidden = false;
  $('#me-name').textContent = state.user.name;
  await loadList();
  if (!location.hash && state.meetings.length) location.hash = `#/m/${state.meetings[0].id}`;
  else route();
  // Refresh the list periodically so new live meetings from the extension appear.
  clearInterval(boot.t); boot.t = setInterval(() => { if (!document.hidden) loadList(); }, 10000);
}
boot();
