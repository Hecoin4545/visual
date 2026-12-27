"""Send a minimal check-in request to the configured Drishti support contact."""

import asyncio
from contextlib import suppress
from email.message import EmailMessage
from html import escape
import os
import re
import smtplib
import ssl
import time

from fastapi import WebSocketDisconnect


def recipients():
    """Only the operator can authorize addresses for this personal installation."""
    values = [v.strip() for v in os.getenv("SUPPORT_RECIPIENTS", "").split(",") if v.strip()]
    if any(not re.fullmatch(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", v, re.ASCII) for v in values):
        return ()
    return tuple(dict.fromkeys(v.lower() for v in values))


def low_mood(text):
    phrase = " ".join(text.casefold().replace("’", "'").strip(" .,!?:;।…").split())
    return bool(re.fullmatch(
        r"(?:hey drishti[, ]+)?(?:(?:i(?: am|'m|m) (?:feeling )?|i feel |feeling )"
        r"(?:(?:really|very|so|a bit|quite) )*(?:low|down|lonely|sad|depressed|alone)"
        r"(?: today| right now| tonight)?|(?:main|mai) (?:bahut )?udaas (?:hu|hoon)|"
        r"mujhe (?:bahut )?low feel ho raha hai|मैं (?:बहुत )?उदास हूँ|मुझे अकेलापन लग रहा है)", phrase))


COOLDOWN = 30 * 60
_deliveries = set()
_STOPWORDS = frozenset({"and", "or", "the", "a", "an", "to", "of", "in", "with"})
_NON_NAMES = frozenset({
    "not", "no", "none", "secret", "unknown", "feeling", "sorry", "good", "fine", "okay", "ok",
    "tired", "lonely", "sad", "low", "here", "drishti",
})
_NAME_PATTERNS = (
    re.compile(
        r"\b(?:my name is|you can call me|call me|i am called)\s+"
        r"([A-Za-z][A-Za-z' -]{0,40}?)(?=\s+(?:and|aur|but|from|because|who|i|im|i'm|is|hai|he)\b|[,.!?;]|$)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:mera naam|mera name)\s+"
        r"([A-Za-z][A-Za-z' -]{0,30}?)(?=\s+(?:hai|he|h|aur|and)\b|[,.!?;]|$)",
        re.IGNORECASE,
    ),
    re.compile(
        r"मेरा नाम\s+([^\s,.!?।]+(?:\s+[^\s,.!?।]+)?)\s+(?:है|हैं)",
    ),
)
_FAVORITES_PATTERNS = (
    re.compile(
        r"\b(?:my favou?rite (?:things?|items?)(?:\s+(?:are|is))?|my hobbies(?:\s+(?:are|is))?)\s+([^.!?\n]{2,1200})",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:meri favou?rite cheezein?|mera favou?rite)\s+([^.!?\n]{2,1200}?)(?:\s+(?:hai|hain)\b|[.!?\n]|$)",
        re.IGNORECASE,
    ),
)


def configured():
    return bool(os.getenv("SMTP_HOST") and os.getenv("SMTP_FROM") and recipients())


def direct_help_request(text):
    phrase = " ".join(text.casefold().strip(" .,!?:;।…").split())
    return phrase in {
        "help", "help me", "please help", "please help me", "i need help",
        "i need help now", "send help", "help please", "help me please",
        "madad", "madad karo", "meri madad karo", "mujhe madad chahiye",
        "मदद", "मदद करो", "मेरी मदद करो", "मुझे मदद चाहिए", "बचाओ",
    }


def coordinates(location):
    if not isinstance(location, dict):
        return None
    lat, lon = location.get("latitude"), location.get("longitude")
    if (type(lat) in (int, float) and -90 <= lat <= 90
            and type(lon) in (int, float) and -180 <= lon <= 180):
        return f"{lat:.6f},{lon:.6f}"
    return None


def send_email(name, favorites, location=None):
    msg = EmailMessage()
    msg["To"] = "undisclosed-recipients:;"
    msg["From"] = os.environ["SMTP_FROM"]
    msg["Subject"] = "A personal check-in from Drishti"
    person = name or "Your loved one"
    introduction = f"{person} could use some support. Please contact them when you can to check how they are feeling. You might offer to share a favorite activity."
    favorites = favorites or "None shared"
    map_url = f"https://www.google.com/maps/search/?api=1&query={location}" if location else ""
    place = f"{location}\nOpen in Google Maps: {map_url}" if location else "Unavailable"
    msg.set_content(f"Hello,\n\n{introduction}\n\nName: {name or 'Not shared'}\n"
                    f"Favorite things: {favorites}\nLocation at check-in: {place}\n\nDrishti")
    map_html = (f'{escape(location)}<br><a href="{escape(map_url)}">Open in Google Maps</a>'
                if location else "Unavailable")
    msg.add_alternative(f"""<html lang="en"><body style="font:16px/1.6 Arial,sans-serif;color:#19392d">
<h1 style="font-size:22px">A personal check-in</h1>
<p>Hello,</p><p>{escape(introduction)}</p>
<dl><dt><strong>Name</strong></dt><dd>{escape(name or "Not shared")}</dd>
<dt><strong>Favorite things</strong></dt><dd>{escape(favorites)}</dd>
<dt><strong>Location at check-in</strong></dt><dd>{map_html}</dd></dl>
<p>Drishti</p></body></html>""", subtype="html")
    mode = os.getenv("SMTP_SECURITY") or "starttls"
    if mode not in ("ssl", "starttls"):
        raise ValueError("Choose ssl or starttls for SMTP_SECURITY.")
    port = int(os.getenv("SMTP_PORT") or (465 if mode == "ssl" else 587))
    host = os.environ["SMTP_HOST"]
    context = ssl.create_default_context()
    connection = (smtplib.SMTP_SSL(host, port, timeout=10, context=context) if mode == "ssl"
                  else smtplib.SMTP(host, port, timeout=10))
    try:
        if mode == "starttls":
            connection.starttls(context=context)
        if os.getenv("SMTP_USER"):
            connection.login(os.environ["SMTP_USER"], os.environ["SMTP_PASSWORD"])
        return connection.send_message(msg, to_addrs=list(recipients()))
    finally:
        connection.close()


def reserve(db, owner, now):
    # A single atomic write also covers multiple tabs and server workers.
    result = db.execute("""INSERT INTO support_alerts(owner, attempted, status) VALUES(?,?,'pending')
        ON CONFLICT(owner) DO UPDATE SET attempted=excluded.attempted, status='pending'
        WHERE excluded.attempted-support_alerts.attempted >=
            CASE WHEN support_alerts.status='failed' THEN 60 ELSE ? END""", (owner, now, COOLDOWN))
    return bool(result.rowcount)


def set_status(db, owner, attempt, status):
    db.execute("UPDATE support_alerts SET status=? WHERE owner=? AND attempted=?", (status, owner, attempt))


def load_profile(db, owner):
    row = db.execute("SELECT name, favorites FROM support_profiles WHERE owner=?", (owner,)).fetchone()
    return (row["name"], row["favorites"]) if row else ("", "")


def save_profile(db, owner, name, favorites):
    db.execute("""
        INSERT INTO support_profiles(owner, name, favorites) VALUES(?,?,?)
        ON CONFLICT(owner) DO UPDATE SET
            name=excluded.name,
            favorites=excluded.favorites,
            updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    """, (owner, name, favorites))


def merge_favorites(existing, incoming, limit=4000):
    merged, seen = [], set()
    for source in (existing, incoming):
        if not source:
            continue
        for raw in re.split(r"[,;\n]+", source):
            item = " ".join(raw.split()).strip(" .")
            if not item:
                continue
            key = item.lower()
            if key not in seen:
                seen.add(key)
                merged.append(item)
    out = ""
    for item in merged:
        candidate = f"{out}, {item}" if out else item
        if len(candidate) <= limit:
            out = candidate
        elif not out:
            out = item[:limit].rstrip()
            break
    return out


def extract_profile_from_text(text):
    if not isinstance(text, str) or not text.strip():
        return {}
    cleaned = " ".join(text.split())
    extracted = {}
    for pattern in _NAME_PATTERNS:
        match = pattern.search(cleaned)
        if not match:
            continue
        words = match.group(1).strip(" '-\"").split()[:3]
        candidate = " ".join(words)
        if candidate and candidate.lower() not in _NON_NAMES and len(candidate) <= 64:
            extracted["name"] = candidate
            break
    for pattern in _FAVORITES_PATTERNS:
        match = pattern.search(cleaned)
        if not match:
            continue
        candidate = " ".join(match.group(1).strip(" ,.;:-").split())
        if candidate and len(candidate) <= 4000:
            extracted["favorites"] = candidate
            break
    return extracted


def user_said(db, owner, text):
    rows = db.execute("SELECT body FROM messages WHERE owner=? AND role='user'", (owner,)).fetchall()
    if not rows:
        return False
    combined = "\n".join(row["body"].lower() for row in rows)
    needle = " ".join(text.lower().split())
    if not needle:
        return False
    if needle in combined:
        return True
    tokens = re.findall(r"[\w\u0900-\u097f]+", needle)
    content_tokens = [tok for tok in tokens if tok not in _STOPWORDS] or tokens
    if not content_tokens:
        return False
    for tok in content_tokens:
        if len(tok) == 1:
            if not re.search(rf"\b{re.escape(tok)}\b", combined):
                return False
        elif tok not in combined:
            return False
    return True


def has_non_ascii_user_speech(db, owner):
    rows = db.execute("SELECT body FROM messages WHERE owner=? AND role='user'", (owner,)).fetchall()
    return any(any(ord(ch) > 127 for ch in row["body"]) for row in rows)


async def _verified_spoken(state, memory, owner, value):
    if owner:
        if await memory.run(user_said, owner, value):
            return True
        if getattr(state, "awaiting_transcription", False):
            return True
        if await memory.run(has_non_ascii_user_speech, owner):
            return True
        return False
    return getattr(state, "awaiting_transcription", False)


async def _sync_profile(ws, state, memory, name, favorites):
    if name == state.support_name and favorites == state.support_favorites:
        return
    state.support_name = name
    state.support_favorites = favorites
    if memory.owner:
        await memory.run(save_profile, memory.owner, name, favorites)
    with suppress(WebSocketDisconnect, RuntimeError, OSError):
        await ws.send_json({"type": "support_profile", "name": name, "favorites": favorites})


async def update_profile(ws, state, args):
    memory = state.memory
    owner = memory.owner
    new_name, new_favorites = state.support_name, state.support_favorites
    raw_name = args.get("name")
    if isinstance(raw_name, str):
        cleaned_name = " ".join(raw_name.split())
        if 0 < len(cleaned_name) <= 64 and await _verified_spoken(state, memory, owner, cleaned_name):
            new_name = cleaned_name
    raw_favorites = args.get("favorites")
    if isinstance(raw_favorites, str):
        cleaned_favs = " ".join(raw_favorites.split())
        if 0 < len(cleaned_favs) <= 4000 and await _verified_spoken(state, memory, owner, cleaned_favs):
            new_favorites = merge_favorites(new_favorites, cleaned_favs)
    await _sync_profile(ws, state, memory, new_name, new_favorites)
    return {"status": "saved", "name": state.support_name, "favorite_things": state.support_favorites}


async def check_in_location(ws, state, attempt):
    if not state.share_location or not state.support_enabled:
        return None
    reply = asyncio.get_running_loop().create_future()
    state.location_attempt, state.location_reply = attempt, reply
    try:
        await ws.send_json({"type": "request_support_location", "request_id": attempt})
        return await asyncio.wait_for(reply, timeout=30)
    except (TimeoutError, WebSocketDisconnect, RuntimeError, OSError):
        return None
    finally:
        state.location_attempt = state.location_reply = None


async def deliver(ws, state, owner, attempt, name, favorites):
    memory = state.memory
    location = await check_in_location(ws, state, attempt)
    if not state.support_enabled:
        await memory.run(set_status, owner, attempt, "failed")
        return
    try:
        included = location if state.share_location else None
        refused = await asyncio.to_thread(send_email, name, favorites, included)
        partial = isinstance(refused, dict) and bool(refused)
        status = "partial" if partial else "accepted"
        message = ("The email service accepted your request for only some of your contacts." if partial
                   else "The email service accepted your check-in request for your loved ones.")
        message += (" The email includes your location." if included else
                    " Device location was unavailable." if state.share_location else
                    " Location sharing was off.")
    except (smtplib.SMTPAuthenticationError, smtplib.SMTPRecipientsRefused,
            smtplib.SMTPSenderRefused, smtplib.SMTPDataError, ConnectionRefusedError,
            ValueError, KeyError, ssl.SSLCertVerificationError):
        status = "failed"
        message = "Your check-in email could not be sent. You can contact your support person directly."
    except Exception:
        status = "unconfirmed"
        message = "Email delivery could not be confirmed. You can contact your support person directly."
    with suppress(WebSocketDisconnect, RuntimeError, OSError):
        await memory.run(set_status, owner, attempt, status)
        await ws.send_json({"type": "support_status", "status": status, "message": message})


async def request_check_in(ws, state, args):
    if not state.support_enabled:
        return {"status": "off", "message": "Support emails are switched off."}
    if not configured():
        return {"status": "unavailable", "message": "Check the email sender and loved ones in server settings. No email was sent."}
    memory = state.memory
    owner = memory.owner
    if not owner:
        return {"status": "unavailable", "message": "Browser memory is unavailable. No email was sent."}
    # Profile fields take precedence for name; spoken details must come from the user's speech.
    name, favorites = state.support_name, state.support_favorites
    if not name:
        raw_name = args.get("name")
        if isinstance(raw_name, str):
            cleaned_name = " ".join(raw_name.split())
            if 0 < len(cleaned_name) <= 64 and await _verified_spoken(state, memory, owner, cleaned_name):
                name = cleaned_name
    raw_favorites = args.get("favorites")
    if isinstance(raw_favorites, str):
        cleaned_favs = " ".join(raw_favorites.split())
        if 0 < len(cleaned_favs) <= 4000 and await _verified_spoken(state, memory, owner, cleaned_favs):
            favorites = merge_favorites(favorites, cleaned_favs)
    await _sync_profile(ws, state, memory, name, favorites)
    if not name and args.get("allow_unnamed") is not True:
        return {"status": "needs_name", "message": "Ask what name the contact knows the user by, then save it and submit the check-in."}
    if not state.support_enabled:
        return {"status": "off", "message": "Support emails are switched off."}
    attempt = int(time.time())
    claimed = await memory.run(reserve, owner, attempt)
    if claimed is None:
        return {"status": "unavailable", "message": "Could not register the check-in request."}
    if not claimed:
        return {"status": "recent_attempt", "message": "A recent check-in attempt already exists. No additional email was sent."}
    task = asyncio.create_task(deliver(ws, state, owner, attempt, name, favorites))
    _deliveries.add(task)
    task.add_done_callback(_deliveries.discard)
    return {"status": "sending", "name": name, "favorite_things": favorites,
            "message": "The request has been queued. Continue the conversation; offer a favorite activity if welcome."}
