// Recapo background service worker: owns the API token and talks to the Recapo server.
importScripts('core.js');

const DEFAULT_SERVER = 'http://localhost:8000';

async function config() {
  const { server = DEFAULT_SERVER, token = null } = await chrome.storage.local.get(['server', 'token']);
  return { server: server.replace(/\/+$/, ''), token };
}

async function request(path, { method = 'GET', body } = {}) {
  const { server, token } = await config();
  if (!token) throw new Error('signed-out');
  const res = await fetch(server + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { await chrome.storage.local.remove('token'); throw new Error('signed-out'); }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// chrome.storage.session survives the worker being suspended mid-meeting.
const store = {
  get: async (k) => (await chrome.storage.session.get(k))[k],
  set: (k, v) => chrome.storage.session.set({ [k]: v }),
  del: (k) => chrome.storage.session.remove(k),
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tabKey = msg.tabId ?? sender.tab?.id;
  RecapoCore.handle(msg, tabKey, { store, request })
    .then(reply)
    .catch((e) => reply({ error: e.message === 'signed-out' ? 'signed-out' : e.message }));
  return true; // async reply
});

// Closing the meeting tab ends the meeting and triggers the summary.
chrome.tabs.onRemoved.addListener((tabId) => {
  RecapoCore.handle({ type: 'end' }, tabId, { store, request }).catch(() => {});
});
