"""SQLite storage for Recapo: users, meetings, transcript segments."""
import json
import os
import sqlite3
import time
from contextlib import contextmanager

DATA_DIR = os.environ.get("RECAPO_DATA_DIR", os.path.join(os.path.dirname(__file__), "data"))
DB_PATH = os.path.join(DATA_DIR, "recapo.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS meetings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'upload',
    url TEXT,
    status TEXT NOT NULL DEFAULT 'ended',
    started_at REAL NOT NULL,
    ended_at REAL,
    summary_json TEXT,
    summary_source TEXT
);
CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    seg_key TEXT NOT NULL,
    speaker TEXT NOT NULL,
    text TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    UNIQUE (meeting_id, seg_key)
);
CREATE INDEX IF NOT EXISTS idx_meetings_user ON meetings(user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_segments_meeting ON segments(meeting_id, ts_ms);
"""


def _connect():
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


@contextmanager
def tx():
    conn = _connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init():
    with tx() as c:
        c.executescript(SCHEMA)


# ---------- users ----------

def create_user(email, name, pw_hash):
    with tx() as c:
        cur = c.execute(
            "INSERT INTO users (email, name, pw_hash, created_at) VALUES (?, ?, ?, ?)",
            (email, name, pw_hash, time.time()),
        )
        return cur.lastrowid


def get_user_by_email(email):
    with tx() as c:
        r = c.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
        return dict(r) if r else None


def get_user(user_id):
    with tx() as c:
        r = c.execute("SELECT id, email, name FROM users WHERE id = ?", (user_id,)).fetchone()
        return dict(r) if r else None


# ---------- meetings ----------

def _meeting_row(r, segment_count=None):
    m = dict(r)
    m["summary"] = json.loads(m.pop("summary_json")) if m.get("summary_json") else None
    if segment_count is not None:
        m["segment_count"] = segment_count
    return m


def create_meeting(user_id, title, platform, url=None, status="ended", started_at=None):
    with tx() as c:
        cur = c.execute(
            "INSERT INTO meetings (user_id, title, platform, url, status, started_at) VALUES (?, ?, ?, ?, ?, ?)",
            (user_id, title, platform, url, status, started_at or time.time()),
        )
        return cur.lastrowid


def list_meetings(user_id, q=None):
    with tx() as c:
        base = """SELECT m.*, (SELECT COUNT(*) FROM segments s WHERE s.meeting_id = m.id) AS segment_count
                  FROM meetings m WHERE m.user_id = ?"""
        args = [user_id]
        if q:
            like = f"%{q}%"
            base += """ AND (m.title LIKE ? OR m.summary_json LIKE ? OR EXISTS (
                         SELECT 1 FROM segments s WHERE s.meeting_id = m.id AND (s.text LIKE ? OR s.speaker LIKE ?)))"""
            args += [like, like, like, like]
        rows = c.execute(base + " ORDER BY m.started_at DESC", args).fetchall()
        out = []
        for r in rows:
            m = _meeting_row(r)
            if q:
                m["snippet"] = _snippet(c, m["id"], q)
            out.append(m)
        return out


def _snippet(c, meeting_id, q):
    r = c.execute(
        "SELECT speaker, text FROM segments WHERE meeting_id = ? AND text LIKE ? ORDER BY ts_ms LIMIT 1",
        (meeting_id, f"%{q}%"),
    ).fetchone()
    if not r:
        return None
    text = r["text"]
    i = text.lower().find(q.lower())
    start = max(0, i - 50)
    return {"speaker": r["speaker"], "text": ("…" if start else "") + text[start:start + 160]}


def get_meeting(user_id, meeting_id):
    with tx() as c:
        r = c.execute("SELECT * FROM meetings WHERE id = ? AND user_id = ?", (meeting_id, user_id)).fetchone()
        if not r:
            return None
        m = _meeting_row(r)
        m["segments"] = [
            dict(s) for s in c.execute(
                "SELECT seg_key, speaker, text, ts_ms FROM segments WHERE meeting_id = ? ORDER BY ts_ms, id",
                (meeting_id,),
            ).fetchall()
        ]
        return m


def update_meeting(user_id, meeting_id, **fields):
    allowed = {"title", "status", "ended_at", "summary_json", "summary_source"}
    sets = {k: v for k, v in fields.items() if k in allowed}
    if not sets:
        return
    with tx() as c:
        c.execute(
            f"UPDATE meetings SET {', '.join(f'{k} = ?' for k in sets)} WHERE id = ? AND user_id = ?",
            (*sets.values(), meeting_id, user_id),
        )


def save_summary(user_id, meeting_id, summary, source):
    update_meeting(user_id, meeting_id, summary_json=json.dumps(summary), summary_source=source)


def delete_meeting(user_id, meeting_id):
    with tx() as c:
        c.execute("DELETE FROM meetings WHERE id = ? AND user_id = ?", (meeting_id, user_id))


def upsert_segments(meeting_id, segments):
    """Captions grow in place, so the same seg_key is sent repeatedly with longer text."""
    with tx() as c:
        c.executemany(
            """INSERT INTO segments (meeting_id, seg_key, speaker, text, ts_ms) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(meeting_id, seg_key) DO UPDATE SET speaker = excluded.speaker, text = excluded.text""",
            [(meeting_id, s["seg_key"], s["speaker"], s["text"], s["ts_ms"]) for s in segments],
        )
