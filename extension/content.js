// Recapo content script: reads live captions in Google Meet, Zoom (web) and Microsoft Teams (web)
// and streams them to Recapo. No audio is recorded; captions must be turned on in the meeting.
(function () {
  if (window.__recapoLoaded) return;
  window.__recapoLoaded = true;

  const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');

  // Each platform returns a list of caption entries: { el, speaker, text }.
  // Meeting apps ship obfuscated class names that change; each reader tries stable attributes first.
  const PLATFORMS = {
    meet: {
      name: 'Google Meet',
      inMeeting: () => /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}/.test(location.pathname) || isMock(),
      entries() {
        const region = document.querySelector('[role="region"][aria-label*="aption" i]') || document.querySelector('.a4cQT');
        if (!region) return [];
        let blocks = [...region.querySelectorAll('.nMcdL')];
        if (!blocks.length) blocks = [...region.children].flatMap((c) => (c.querySelector('img') ? [c] : [...c.children]));
        return blocks.map((b) => {
          const sp = b.querySelector('.NWpY1d, .KcIKyf, [data-speaker]');
          const tx = b.querySelector('.ygicle, .bh44bd, [data-caption-text]');
          return { el: b, speaker: text(sp), text: tx ? text(tx) : text(b).slice(text(sp).length).trim() };
        });
      },
    },
    teams: {
      name: 'Microsoft Teams',
      inMeeting: () => true,
      entries() {
        return [...document.querySelectorAll('[data-tid="closed-caption-text"]')].map((tx) => {
          const el = tx.closest('.fui-ChatMessageCompact, [data-tid="closed-caption-message"]') || tx.parentElement.parentElement;
          return { el, speaker: text(el.querySelector('[data-tid="author"]')), text: text(tx) };
        });
      },
    },
    zoom: {
      name: 'Zoom',
      inMeeting: () => /\/wc\/|\/j\//.test(location.pathname) || isMock(),
      entries() {
        return [...document.querySelectorAll('.live-transcription-subtitle__item, [class*="live-transcription-subtitle__item"]')].map((el) => {
          const sp = el.parentElement?.querySelector('[class*="subtitle__name"], [class*="speaker"]');
          return { el, speaker: text(sp), text: text(el) };
        });
      },
    },
  };

  function isMock() { return !!document.body?.dataset.recapoMock; }
  function detectPlatform() {
    const h = location.hostname;
    if (h === 'meet.google.com') return 'meet';
    if (h.endsWith('teams.microsoft.com') || h.endsWith('teams.live.com')) return 'teams';
    if (h.endsWith('zoom.us') || h.endsWith('zoom.com')) return 'zoom';
    return document.body?.dataset.recapoMock || null;
  }

  const platformKey = detectPlatform();
  if (!platformKey) return;
  const platform = PLATFORMS[platformKey];

  // ---- messaging (to background worker, or the test harness shim) ----
  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          void chrome.runtime.lastError; // worker asleep / extension reloaded
          resolve(r || { error: 'no-response' });
        });
      } catch (e) { resolve({ error: String(e) }); }
    });
  }

  // ---- caption tracking ----
  const keys = new WeakMap(); // caption element -> segment key
  const segs = new Map(); // key -> { speaker, text, ts_ms, sent }
  let counter = 0;
  let session = null;
  let starting = null;
  let lastSpeaker = 'Speaker';

  // Captions grow word-by-word and long ones get trimmed at the start. Stitch them back together.
  function merge(oldT, newT) {
    if (!oldT || newT.startsWith(oldT) || oldT.startsWith(newT)) return newT; // grew, or was revised
    for (let n = Math.min(oldT.length, newT.length); n >= 20; n--) {
      if (oldT.endsWith(newT.slice(0, n))) return oldT + newT.slice(n);
    }
    return newT; // speech recognition revised the text
  }

  function title() {
    const t = document.title.replace(/^(Meet|Zoom|Microsoft Teams)\s*[-–|:]\s*/i, '').replace(/\s*[-–|]\s*(Google Meet|Zoom|Microsoft Teams).*$/i, '').trim();
    return t && !/^(meet|zoom|microsoft teams)$/i.test(t) ? t : `${platform.name} meeting`;
  }

  async function ensureSession() {
    if (session) return session;
    if (!starting) {
      starting = send({ type: 'start', title: title(), platform: platformKey, url: location.origin + location.pathname }).then((r) => {
        starting = null;
        if (r && r.meetingId) { session = r; badge('rec'); } else badge(r && r.error === 'signed-out' ? 'signin' : 'error', r && r.error);
        return session;
      });
    }
    return starting;
  }

  function scan() {
    if (!platform.inMeeting()) return;
    let entries;
    try { entries = platform.entries(); } catch { return; }
    const now = Date.now();
    for (const e of entries) {
      if (!e.text) continue;
      if (e.speaker) lastSpeaker = e.speaker;
      let key = keys.get(e.el);
      if (!key) { key = `c${now.toString(36)}${(counter++).toString(36)}`; keys.set(e.el, key); }
      const seg = segs.get(key);
      if (!seg) segs.set(key, { speaker: e.speaker || lastSpeaker, text: e.text, firstSeen: now, sent: '' });
      else { seg.text = merge(seg.text, e.text); if (e.speaker) seg.speaker = e.speaker; }
    }
  }

  async function flush() {
    const dirty = [...segs.entries()].filter(([, s]) => s.text !== s.sent);
    if (!dirty.length) return;
    const s = await ensureSession();
    if (!s) return;
    const batch = dirty.map(([key, seg]) => ({ seg_key: key, speaker: seg.speaker, text: seg.text, ts_ms: Math.max(0, Math.round(seg.firstSeen - s.startedAt)) }));
    const snapshot = dirty.map(([, seg]) => seg.text);
    const r = await send({ type: 'segments', segments: batch, total: segs.size });
    if (r && r.ok) { dirty.forEach(([, seg], i) => (seg.sent = snapshot[i])); badge('rec'); }
    else if (r && r.error === 'no-session') { session = null; }
    else badge('error', r && r.error);
  }

  new MutationObserver(() => { clearTimeout(scan.t); scan.t = setTimeout(scan, 150); })
    .observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  setInterval(scan, 1000);
  setInterval(flush, 1500);
  window.addEventListener('pagehide', () => { if (session) { scan(); flush(); send({ type: 'end' }); } });
  // Meet/Teams keep the same page when you leave a call; end when "You left the meeting"-style screens appear.
  setInterval(() => {
    if (session && /you left the (meeting|call)|you've left|meeting ended|call ended/i.test(document.body.innerText.slice(0, 4000))) {
      flush().then(() => send({ type: 'end' }));
      session = null; segs.clear(); badge('done');
    }
  }, 3000);

  // ---- on-page status pill ----
  let pill;
  function badge(stateName, detail) {
    if (!pill) {
      pill = document.createElement('div');
      pill.style.cssText = 'position:fixed;z-index:2147483647;bottom:16px;left:16px;font:600 12px/1 system-ui,sans-serif;' +
        'padding:8px 12px;border-radius:999px;background:#1c1c24;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.3);pointer-events:none;';
      document.documentElement.appendChild(pill);
    }
    const lines = segs.size;
    pill.textContent = {
      rec: `● Recapo is transcribing · ${lines} line${lines === 1 ? '' : 's'}`,
      signin: 'Recapo: click the extension icon to sign in',
      error: `Recapo: couldn't save captions${detail ? ` (${detail})` : ''}`,
      done: '✓ Recapo saved this meeting',
    }[stateName];
    pill.style.background = stateName === 'rec' ? '#5b5bd6' : stateName === 'done' ? '#2f9e6b' : '#e5484d';
  }
})();
