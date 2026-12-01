"""Recapo API + web app.

Run:  uvicorn app:app --reload --port 8000   (from the backend/ folder)
"""
import os
import sqlite3
import time
from typing import List, Optional

from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import ai
import auth
import db
import transcripts

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(ROOT, "web")
EXT_DIR = os.path.join(ROOT, "extension")

db.init()
app = FastAPI(title="Recapo")
# The extension calls the API from a chrome-extension:// origin using a Bearer token (no cookies).
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


# ---------------- auth ----------------

class SignupIn(BaseModel):
    email: str
    name: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=8, max_length=200)


class LoginIn(BaseModel):
    email: str
    password: str


def _session(resp: Response, user):
    token = auth.make_token(user["id"])
    resp.set_cookie(auth.COOKIE_NAME, token, max_age=auth.TOKEN_TTL, httponly=True, samesite="lax",
                    secure=os.environ.get("RECAPO_SECURE_COOKIES") == "1")
    return {"user": {"id": user["id"], "email": user["email"], "name": user["name"]}, "token": token}


@app.post("/api/auth/signup")
def signup(body: SignupIn, resp: Response):
    email = body.email.strip().lower()
    if "@" not in email:
        raise HTTPException(400, "Enter a valid email")
    try:
        user_id = db.create_user(email, body.name.strip(), auth.hash_password(body.password))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "An account with this email already exists")
    seed_welcome_meeting(user_id)
    return _session(resp, db.get_user(user_id))


@app.post("/api/auth/login")
def login(body: LoginIn, resp: Response):
    user = db.get_user_by_email(body.email.strip().lower())
    if not user or not auth.verify_password(body.password, user["pw_hash"]):
        raise HTTPException(401, "Wrong email or password")
    return _session(resp, user)


@app.post("/api/auth/logout")
def logout(resp: Response):
    resp.delete_cookie(auth.COOKIE_NAME)
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(auth.current_user)):
    return {"user": user, "ai_mode": ai.ai_mode(), "token": auth.make_token(user["id"])}


# ---------------- meetings ----------------

class MeetingIn(BaseModel):
    title: str = Field(default="Untitled meeting", max_length=200)
    platform: str = "meet"
    url: Optional[str] = None


class ImportIn(BaseModel):
    title: str = Field(default="Imported transcript", max_length=200)
    text: str = Field(min_length=1, max_length=2_000_000)


class SegmentIn(BaseModel):
    seg_key: str = Field(max_length=100)
    speaker: str = Field(default="Speaker", max_length=120)
    text: str = Field(max_length=20000)
    ts_ms: int = Field(ge=0)


class SegmentsIn(BaseModel):
    segments: List[SegmentIn]


class MeetingPatch(BaseModel):
    title: Optional[str] = Field(None, max_length=200)


class ActionPatch(BaseModel):
    done: bool


class AskIn(BaseModel):
    question: str = Field(min_length=1, max_length=2000)


def _get_or_404(user, meeting_id):
    m = db.get_meeting(user["id"], meeting_id)
    if not m:
        raise HTTPException(404, "Meeting not found")
    return m


def run_summary(user_id, meeting_id):
    m = db.get_meeting(user_id, meeting_id)
    if not m or not m["segments"]:
        return
    try:
        summary, source = ai.summarize(m["segments"], m["title"])
        # Keep "done" ticks across regenerations where the task text is unchanged.
        old_done = {a["task"] for a in (m.get("summary") or {}).get("action_items", []) if a.get("done")}
        for a in summary.get("action_items", []):
            a["done"] = a["task"] in old_done
        db.save_summary(user_id, meeting_id, summary, source)
        if m["title"] in ("Untitled meeting", "Imported transcript") and summary.get("title"):
            db.update_meeting(user_id, meeting_id, title=summary["title"])
    except Exception as e:  # surface errors in the UI rather than failing silently
        db.save_summary(user_id, meeting_id, {"error": str(e)[:500]}, "error")


@app.get("/api/meetings")
def list_meetings(q: Optional[str] = None, user=Depends(auth.current_user)):
    return {"meetings": db.list_meetings(user["id"], (q or "").strip() or None)}


@app.post("/api/meetings")
def start_live_meeting(body: MeetingIn, user=Depends(auth.current_user)):
    """Called by the extension when captions start. Reuses a live meeting for the same URL (page reloads)."""
    if body.url:
        for m in db.list_meetings(user["id"]):
            if m["status"] == "live" and m["url"] == body.url and time.time() - m["started_at"] < 4 * 3600:
                return {"id": m["id"], "started_at": m["started_at"], "resumed": True}
    meeting_id = db.create_meeting(user["id"], body.title, body.platform, body.url, status="live")
    return {"id": meeting_id, "started_at": time.time(), "resumed": False}


@app.post("/api/meetings/import")
def import_transcript(body: ImportIn, tasks: BackgroundTasks, user=Depends(auth.current_user)):
    segs = transcripts.parse(body.text)
    if not segs:
        raise HTTPException(400, "Couldn't find any transcript text")
    meeting_id = db.create_meeting(user["id"], body.title.strip() or "Imported transcript", "upload")
    db.upsert_segments(meeting_id, segs)
    db.update_meeting(user["id"], meeting_id, ended_at=time.time())
    tasks.add_task(run_summary, user["id"], meeting_id)
    return {"id": meeting_id, "segments": len(segs)}


@app.get("/api/meetings/{meeting_id}")
def get_meeting(meeting_id: int, user=Depends(auth.current_user)):
    return _get_or_404(user, meeting_id)


@app.patch("/api/meetings/{meeting_id}")
def patch_meeting(meeting_id: int, body: MeetingPatch, user=Depends(auth.current_user)):
    _get_or_404(user, meeting_id)
    if body.title is not None and body.title.strip():
        db.update_meeting(user["id"], meeting_id, title=body.title.strip())
    return {"ok": True}


@app.delete("/api/meetings/{meeting_id}")
def delete_meeting(meeting_id: int, user=Depends(auth.current_user)):
    _get_or_404(user, meeting_id)
    db.delete_meeting(user["id"], meeting_id)
    return {"ok": True}


@app.post("/api/meetings/{meeting_id}/segments")
def add_segments(meeting_id: int, body: SegmentsIn, user=Depends(auth.current_user)):
    m = _get_or_404(user, meeting_id)
    if m["status"] != "live":
        raise HTTPException(409, "Meeting has ended")
    db.upsert_segments(meeting_id, [s.model_dump() for s in body.segments if s.text.strip()])
    return {"ok": True}


@app.post("/api/meetings/{meeting_id}/end")
def end_meeting(meeting_id: int, tasks: BackgroundTasks, user=Depends(auth.current_user)):
    m = _get_or_404(user, meeting_id)
    if m["status"] == "live":
        db.update_meeting(user["id"], meeting_id, status="ended", ended_at=time.time())
        tasks.add_task(run_summary, user["id"], meeting_id)
    return {"ok": True}


@app.post("/api/meetings/{meeting_id}/summarize")
def resummarize(meeting_id: int, tasks: BackgroundTasks, user=Depends(auth.current_user)):
    m = _get_or_404(user, meeting_id)
    if not m["segments"]:
        raise HTTPException(400, "This meeting has no transcript yet")
    db.update_meeting(user["id"], meeting_id, summary_source=None)
    tasks.add_task(run_summary, user["id"], meeting_id)
    return {"ok": True}


@app.patch("/api/meetings/{meeting_id}/actions/{idx}")
def toggle_action(meeting_id: int, idx: int, body: ActionPatch, user=Depends(auth.current_user)):
    m = _get_or_404(user, meeting_id)
    summary = m.get("summary") or {}
    items = summary.get("action_items") or []
    if not 0 <= idx < len(items):
        raise HTTPException(404, "No such action item")
    items[idx]["done"] = body.done
    db.save_summary(user["id"], meeting_id, summary, m["summary_source"])
    return {"ok": True}


@app.post("/api/meetings/{meeting_id}/ask")
def ask(meeting_id: int, body: AskIn, user=Depends(auth.current_user)):
    m = _get_or_404(user, meeting_id)
    if not m["segments"]:
        raise HTTPException(400, "This meeting has no transcript yet")
    try:
        answer, source = ai.ask(m["segments"], body.question)
    except Exception as e:
        raise HTTPException(502, f"AI request failed: {str(e)[:300]}")
    return {"answer": answer, "source": source}


# ---------------- sample data ----------------

WELCOME = """[00:00] Priya: Thanks for joining, everyone. Today we need to lock the launch date for the mobile app and agree on the beta plan.
[00:12] Marcus: Engineering is mostly done. The last blocker is the offline sync bug, and I'll have a fix ready by Thursday.
[00:31] Priya: Great. What about the app store review? Do we know how long that takes right now?
[00:40] Aisha: Usually two to four days. I'd add a buffer, so if the fix lands Thursday we can submit Friday.
[00:58] Priya: Okay, so we agreed the public launch is Monday the 15th, with the beta starting this Friday.
[01:10] Aisha: I'll send the beta invite email to the 200 waitlist users on Friday morning.
[01:22] Marcus: We need to set up crash reporting before the beta, otherwise we'll be flying blind.
[01:35] Priya: Good call. Marcus, can you own that? And let's schedule a beta feedback review for next Wednesday.
[01:48] Marcus: Yes, I'll set up crash reporting by Thursday as well.
[02:02] Aisha: One open question: are we charging for the premium tier at launch or keeping it free for the first month?
[02:15] Priya: Let's decide that with finance next week. I'll set up the meeting."""


def seed_welcome_meeting(user_id):
    meeting_id = db.create_meeting(user_id, "Mobile app launch sync (sample)", "meet", started_at=time.time() - 3600)
    db.upsert_segments(meeting_id, transcripts.parse(WELCOME))
    db.update_meeting(user_id, meeting_id, ended_at=time.time() - 3400)
    db.save_summary(user_id, meeting_id, WELCOME_SUMMARY, "sample")


WELCOME_SUMMARY = {
    "title": "Mobile app launch sync",
    "tldr": "The team locked the public launch for Monday the 15th, with a beta for 200 waitlist users starting "
            "Friday. Remaining work is the offline sync fix and crash reporting, both due Thursday.",
    "key_points": [
        "Engineering is nearly done; the offline sync bug is the last blocker.",
        "App store review takes 2-4 days, so submission is planned for Friday.",
        "Crash reporting must be in place before the beta starts.",
    ],
    "decisions": ["Public launch on Monday the 15th.", "Beta starts this Friday with the 200 waitlist users."],
    "action_items": [
        {"task": "Fix the offline sync bug", "owner": "Marcus", "due": "Thursday", "done": False},
        {"task": "Set up crash reporting", "owner": "Marcus", "due": "Thursday", "done": False},
        {"task": "Send beta invite email to waitlist users", "owner": "Aisha", "due": "Friday morning", "done": False},
        {"task": "Schedule beta feedback review", "owner": "Priya", "due": "Next Wednesday", "done": True},
        {"task": "Set up pricing meeting with finance", "owner": "Priya", "due": "Next week", "done": False},
    ],
    "open_questions": ["Charge for the premium tier at launch, or keep it free for the first month?"],
}


# ---------------- static ----------------

@app.get("/mock/{platform}")
def mock_meeting(platform: str):
    """Fake meeting pages that render live captions like Meet/Teams/Zoom, for testing the extension."""
    if platform not in ("meet", "teams", "zoom"):
        raise HTTPException(404)
    return FileResponse(os.path.join(WEB_DIR, "mock", "meeting.html"))


app.mount("/ext", StaticFiles(directory=EXT_DIR), name="ext")
app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
