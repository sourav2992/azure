"""Meeting summaries and Q&A.

Uses Claude when Anthropic credentials are available (ANTHROPIC_API_KEY or `ant auth login`);
otherwise falls back to a simple offline heuristic so the app still works in demo mode.
"""
import os
import re
from typing import List, Optional

from pydantic import BaseModel, Field

MODEL = os.environ.get("RECAPO_MODEL", "claude-opus-5-5")
# Server-side refusal fallback: if the model declines, the API re-runs on a fallback model.
FALLBACK_HEADERS = {"anthropic-beta": "server-side-fallback-2026-07-01"}
FALLBACK_BODY = {"fallbacks": "default"}


class ActionItem(BaseModel):
    task: str = Field(description="What needs to be done, phrased as an imperative")
    owner: Optional[str] = Field(None, description="Person responsible, if stated or clearly implied")
    due: Optional[str] = Field(None, description="Deadline as said in the meeting, e.g. 'Friday'")


class MeetingSummary(BaseModel):
    title: str = Field(description="Short descriptive meeting title, max 8 words")
    tldr: str = Field(description="2-3 sentence overview of the meeting")
    key_points: List[str] = Field(description="Most important points discussed")
    decisions: List[str] = Field(description="Decisions that were made; empty if none")
    action_items: List[ActionItem]
    open_questions: List[str] = Field(description="Unresolved questions or follow-ups; empty if none")


SUMMARY_SYSTEM = """You turn meeting transcripts into concise, accurate notes.
Only include facts that appear in the transcript; never invent owners, dates or decisions.
Captions come from automatic speech recognition, so silently fix obvious mis-hearings.
Write key points as short standalone sentences. Keep the whole summary scannable in under a minute."""

ASK_SYSTEM = """You answer questions about a single meeting using only its transcript.
If the transcript does not contain the answer, say so plainly. Quote speakers by name where useful.
Keep answers short and use plain text or simple bullet lists."""


_client = None
_client_checked = False


def get_client():
    """Return an Anthropic client, or None if no credentials are configured."""
    global _client, _client_checked
    if _client_checked:
        return _client
    _client_checked = True
    if os.environ.get("RECAPO_DEMO_AI") == "1":
        return None
    try:
        import anthropic
        client = anthropic.Anthropic()
        # The constructor succeeds without credentials in some versions; check explicitly.
        has_profile = os.environ.get("ANTHROPIC_PROFILE") or os.path.isdir(
            os.path.join(os.path.expanduser("~"), ".config", "anthropic"))
        if not (client.api_key or getattr(client, "auth_token", None) or has_profile):
            return None
        _client = client
    except Exception:
        _client = None
    return _client


def ai_mode():
    return "claude" if get_client() else "demo"


def format_transcript(segments):
    lines = []
    for s in segments:
        sec = s["ts_ms"] // 1000
        lines.append(f"[{sec // 60:02d}:{sec % 60:02d}] {s['speaker']}: {s['text']}")
    return "\n".join(lines)


def summarize(segments, title_hint=""):
    """Returns (summary_dict, source)."""
    client = get_client()
    if not client:
        return demo_summary(segments, title_hint), "demo"

    transcript = format_transcript(segments)
    parse = getattr(client.messages, "parse", None) or client.beta.messages.parse
    response = parse(
        model=MODEL,
        max_tokens=16000,
        system=SUMMARY_SYSTEM,
        messages=[{
            "role": "user",
            "content": f"Meeting: {title_hint or 'Untitled'}\n\n<transcript>\n{transcript}\n</transcript>\n\nSummarize this meeting.",
        }],
        output_format=MeetingSummary,
        extra_headers=FALLBACK_HEADERS,
        extra_body=FALLBACK_BODY,
    )
    if response.stop_reason == "refusal":
        raise RuntimeError("The model declined to summarize this transcript.")
    if response.stop_reason == "max_tokens" or response.parsed_output is None:
        raise RuntimeError("The summary was cut off; try again.")
    return response.parsed_output.model_dump(), "claude"


def ask(segments, question):
    client = get_client()
    if not client:
        return demo_answer(segments, question), "demo"
    response = client.messages.create(
        model=MODEL,
        max_tokens=4000,
        system=ASK_SYSTEM,
        messages=[{
            "role": "user",
            "content": f"<transcript>\n{format_transcript(segments)}\n</transcript>\n\nQuestion: {question}",
        }],
        extra_headers=FALLBACK_HEADERS,
        extra_body=FALLBACK_BODY,
    )
    if response.stop_reason == "refusal":
        return "Sorry, I can't answer that one.", "claude"
    text = "".join(b.text for b in response.content if getattr(b, "type", "") == "text")
    return text.strip(), "claude"


# ---------------- offline demo mode ----------------

ACTION_RE = re.compile(r"\b(i'll|i will|we'll|we will|let's (schedule|set up|revisit|plan|send|follow up|decide)|need to|needs to|action item|follow up|can you|by (next )?(monday|tuesday|wednesday|thursday|friday|tomorrow|next week|end of))\b", re.I)
DECISION_RE = re.compile(r"\b(decided|agreed|let's go with|we'll go with|final(ly)? decision|approved|sign(ed)? off)\b", re.I)
DUE_RE = re.compile(r"\b(?:by|before|on) ((?:next )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week)|tomorrow|end of (?:the )?(?:day|week|month))\b", re.I)


def _sentences(text):
    return [s.strip() for s in re.split(r"(?<=[.!?])\s+", text) if len(s.strip()) > 3]


def demo_summary(segments, title_hint=""):
    sents = [(s["speaker"], sent) for s in segments for sent in _sentences(s["text"])]
    speakers = []
    for s in segments:
        if s["speaker"] not in speakers:
            speakers.append(s["speaker"])

    actions, decisions, questions = [], [], []
    for speaker, sent in sents:
        if DECISION_RE.search(sent):
            decisions.append(sent)
        elif ACTION_RE.search(sent):
            due = DUE_RE.search(sent)
            owner = speaker if re.search(r"\b(i'll|i will)\b", sent, re.I) else None
            actions.append({"task": sent.rstrip("."), "owner": owner, "due": due.group(1).title() if due else None})
        elif sent.endswith("?"):
            questions.append(f"{speaker}: {sent}")

    ranked = sorted(sents, key=lambda x: len(x[1]), reverse=True)
    key_points = [f"{sp}: {t}" for sp, t in ranked[:5]]
    words = sum(len(s["text"].split()) for s in segments)
    return {
        "title": title_hint or "Meeting notes",
        "tldr": (f"A conversation between {', '.join(speakers[:4]) or 'participants'} covering about {words} words. "
                 "This is an offline demo summary; connect Claude for real AI notes."),
        "key_points": key_points,
        "decisions": decisions[:5],
        "action_items": actions[:8],
        "open_questions": questions[-4:],
    }


def demo_answer(segments, question):
    terms = [w for w in re.findall(r"[a-z0-9']+", question.lower()) if len(w) > 3]
    hits = [s for s in segments if any(t in s["text"].lower() for t in terms)]
    if not hits:
        return "(Demo mode) I couldn't find anything about that in the transcript. Connect Claude for real answers."
    lines = "\n".join(f"- {s['speaker']}: {s['text']}" for s in hits[:5])
    return f"(Demo mode) Lines in the transcript that mention this:\n{lines}"
