// Session logic shared by the extension's background worker and the in-browser test harness.
// `store` persists sessions (the MV3 worker can be suspended), `request` calls the Recapo API.
/* exported RecapoCore */
var RecapoCore = (function () {
  async function handle(msg, tabKey, { store, request }) {
    const key = `session:${tabKey}`;
    switch (msg.type) {
      case 'start': {
        const existing = await store.get(key);
        if (existing && existing.url === msg.url) return existing;
        const r = await request('/api/meetings', { method: 'POST', body: { title: msg.title, platform: msg.platform, url: msg.url } });
        const session = { meetingId: r.id, startedAt: Math.round(r.started_at * 1000), url: msg.url, platform: msg.platform, lines: 0 };
        await store.set(key, session);
        return session;
      }
      case 'segments': {
        const s = await store.get(key);
        if (!s) return { error: 'no-session' };
        await request(`/api/meetings/${s.meetingId}/segments`, { method: 'POST', body: { segments: msg.segments } });
        s.lines = Math.max(s.lines || 0, msg.total || 0);
        await store.set(key, s);
        return { ok: true };
      }
      case 'end': {
        const s = await store.get(key);
        if (!s) return { ok: true };
        await store.del(key);
        await request(`/api/meetings/${s.meetingId}/end`, { method: 'POST' });
        return { ok: true, meetingId: s.meetingId };
      }
      case 'status':
        return (await store.get(key)) || null;
      default:
        return { error: 'unknown message' };
    }
  }
  return { handle };
})();
