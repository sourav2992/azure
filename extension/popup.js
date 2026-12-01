const $ = (s) => document.querySelector(s);

async function render() {
  const { server, token } = await chrome.storage.local.get(['server', 'token']);
  $('#signed-out').hidden = !!token;
  $('#signed-in').hidden = !token;
  if (!token) { if (server) $('#login').server.value = server; return; }
  $('#server').textContent = new URL(server).host;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const session = tab ? await chrome.runtime.sendMessage({ type: 'status', tabId: tab.id }) : null;
  if (session && session.meetingId) {
    $('#status').className = 'status rec';
    $('#status').textContent = `● Transcribing this meeting (${session.lines || 0} lines so far)`;
    $('#stop').hidden = false;
    $('#stop').onclick = async () => {
      await chrome.runtime.sendMessage({ type: 'end', tabId: tab.id });
      chrome.tabs.create({ url: `${server}/#/m/${session.meetingId}` });
    };
  }
  $('#open').onclick = () => chrome.tabs.create({ url: server });
}

$('#login').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const server = f.server.value.trim().replace(/\/+$/, '');
  $('#err').hidden = true;
  try {
    const origin = new URL(server).origin;
    if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      const ok = await chrome.permissions.request({ origins: [origin + '/*'] });
      if (!ok) throw new Error('Permission to reach the server was denied');
    }
    const res = await fetch(server + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: f.email.value, password: f.password.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `Sign-in failed (HTTP ${res.status})`);
    await chrome.storage.local.set({ server, token: data.token });
    render();
  } catch (err) {
    $('#err').textContent = err.message === 'Failed to fetch' ? `Can't reach ${server}. Is the server running?` : err.message;
    $('#err').hidden = false;
  }
};

$('#logout').onclick = async (e) => { e.preventDefault(); await chrome.storage.local.remove('token'); render(); };
render();
