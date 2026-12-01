"""Password hashing and signed session tokens (stdlib only).

The same token works as a browser cookie (web app) and as a Bearer token (extension).
"""
import base64
import hashlib
import hmac
import os
import secrets
import time

from fastapi import HTTPException, Request

import db

TOKEN_TTL = 60 * 60 * 24 * 30  # 30 days
COOKIE_NAME = "recapo_session"


def _secret():
    env = os.environ.get("RECAPO_SECRET")
    if env:
        return env.encode()
    path = os.path.join(db.DATA_DIR, "secret.key")
    os.makedirs(db.DATA_DIR, exist_ok=True)
    if not os.path.exists(path):
        with open(path, "w") as f:
            f.write(secrets.token_hex(32))
    with open(path) as f:
        return f.read().strip().encode()


def hash_password(pw):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, 200_000)
    return f"{salt.hex()}${dk.hex()}"


def verify_password(pw, stored):
    salt_hex, dk_hex = stored.split("$")
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt_hex), 200_000)
    return hmac.compare_digest(dk.hex(), dk_hex)


def make_token(user_id):
    payload = f"{user_id}.{int(time.time()) + TOKEN_TTL}"
    sig = hmac.new(_secret(), payload.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"{payload}.{sig}".encode()).decode()


def read_token(token):
    try:
        user_id, exp, sig = base64.urlsafe_b64decode(token.encode()).decode().split(".")
    except Exception:
        return None
    expected = hmac.new(_secret(), f"{user_id}.{exp}".encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected) or int(exp) < time.time():
        return None
    return int(user_id)


def current_user(request: Request):
    token = request.cookies.get(COOKIE_NAME)
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        token = header[7:].strip()
    user_id = read_token(token) if token else None
    user = db.get_user(user_id) if user_id else None
    if not user:
        raise HTTPException(401, "Not signed in")
    return user
