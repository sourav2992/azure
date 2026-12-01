"""Parse uploaded/pasted transcripts (.vtt, .srt, plain 'Speaker: text') into segments."""
import re

TIME_RE = re.compile(r"(\d{1,2}:)?(\d{1,2}):(\d{2})([.,]\d{1,3})?")
ARROW_RE = re.compile(r"-->")
VOICE_RE = re.compile(r"<v\s+([^>]+)>(.*?)(</v>|$)", re.S)
SPEAKER_RE = re.compile(r"^\s*(?:\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s*)?([A-Z][\w .'\-]{0,40}?)\s*:\s+(.+)$")


def _to_ms(stamp):
    m = TIME_RE.search(stamp)
    if not m:
        return None
    h = int(m.group(1)[:-1]) if m.group(1) else 0
    frac = m.group(4)[1:] if m.group(4) else "0"
    return ((h * 60 + int(m.group(2))) * 60 + int(m.group(3))) * 1000 + int(frac.ljust(3, "0")[:3])


def parse(text):
    text = text.replace("\r\n", "\n").lstrip("﻿")
    if ARROW_RE.search(text):
        segs = _parse_cues(text)
    else:
        segs = _parse_lines(text)
    return [dict(s, seg_key=f"u{i}") for i, s in enumerate(segs)]


def _parse_cues(text):
    segs = []
    for block in re.split(r"\n\s*\n", text):
        lines = [l for l in block.strip().split("\n") if l.strip()]
        idx = next((i for i, l in enumerate(lines) if "-->" in l), None)
        if idx is None:
            continue
        ts = _to_ms(lines[idx].split("-->")[0]) or 0
        body = " ".join(lines[idx + 1:]).strip()
        if not body:
            continue
        v = VOICE_RE.search(body)
        if v:
            speaker, said = v.group(1).strip(), re.sub(r"<[^>]+>", "", v.group(2)).strip()
        else:
            m = SPEAKER_RE.match(body)
            speaker, said = (m.group(2), m.group(3)) if m else ("Speaker", re.sub(r"<[^>]+>", "", body))
        # Merge consecutive cues from the same speaker
        if segs and segs[-1]["speaker"] == speaker and ts - segs[-1]["ts_ms"] < 30000:
            segs[-1]["text"] += " " + said
        else:
            segs.append({"speaker": speaker, "text": said, "ts_ms": ts})
    return segs


def _parse_lines(text):
    segs = []
    fake_ts = 0
    for line in text.split("\n"):
        if not line.strip():
            continue
        m = SPEAKER_RE.match(line)
        if m:
            ts = _to_ms(m.group(1)) if m.group(1) else fake_ts
            segs.append({"speaker": m.group(2).strip(), "text": m.group(3).strip(), "ts_ms": ts})
            fake_ts = ts + 5000
        elif segs:
            segs[-1]["text"] += " " + line.strip()
        else:
            segs.append({"speaker": "Speaker", "text": line.strip(), "ts_ms": 0})
            fake_ts = 5000
    return segs
