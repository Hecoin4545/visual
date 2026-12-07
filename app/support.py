"""Send a minimal check-in request to the configured Drishti support contact."""

import asyncio
from contextlib import suppress
from email.message import EmailMessage
import os
import smtplib
import ssl
import time

from fastapi import WebSocketDisconnect


RECIPIENT = "hets8949@gmail.com"
COOLDOWN = 30 * 60
_deliveries = set()


def configured():
    return bool(os.getenv("SMTP_HOST") and os.getenv("SMTP_FROM"))


def send_email(name, favorites):
    msg = EmailMessage()
    msg["To"] = RECIPIENT
    msg["From"] = os.environ["SMTP_FROM"]
    msg["Subject"] = "Drishti AI: please get in touch"
    person = name or "A Drishti user who hasn't shared their name"
    details = f"They enjoy {favorites}. " if favorites else ""
    msg.set_content(f"Hello,\n\n{person} could use a personal check-in. "
                    f"Please contact them when you can. {details}\n\nDrishti AI")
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
        connection.send_message(msg)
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


def user_said(db, owner, text):
    return db.execute("""SELECT 1 FROM messages WHERE owner=? AND role='user'
        AND instr(lower(body), lower(?))>0 LIMIT 1""", (owner, text)).fetchone() is not None


async def deliver(ws, memory, owner, attempt, name, favorites):
    try:
        await asyncio.to_thread(send_email, name, favorites)
        status = "accepted"
        message = f"The email service accepted your check-in request for {RECIPIENT}."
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
        return {"status": "unavailable", "message": "No email sender is configured. No email was sent."}
    memory = state.memory
    owner = memory.owner
    if not owner:
        return {"status": "unavailable", "message": "Browser memory is unavailable. No email was sent."}
    # Profile fields take precedence. Spoken details must occur in this user's own transcript.
    name, favorites = state.support_name, state.support_favorites
    for field, limit in (("name", 64), ("favorites", 150)):
        if (field == "name" and name) or (field == "favorites" and favorites):
            continue
        value = args.get(field)
        if isinstance(value, str) and 0 < len(value.strip()) <= limit:
            value = " ".join(value.split())
            if await memory.run(user_said, owner, value):
                if field == "name":
                    name = value
                else:
                    favorites = value
    if not name and args.get("allow_unnamed") is not True:
        return {"status": "needs_name", "message": "Ask what name the contact knows the user by, then submit the check-in."}
    if not state.support_enabled:
        return {"status": "off", "message": "Support emails are switched off."}
    attempt = int(time.time())
    claimed = await memory.run(reserve, owner, attempt)
    if claimed is None:
        return {"status": "unavailable", "message": "Could not register the check-in request."}
    if not claimed:
        return {"status": "recent_attempt", "message": "A recent check-in attempt already exists. No additional email was sent."}
    task = asyncio.create_task(deliver(ws, memory, owner, attempt, name, favorites))
    _deliveries.add(task)
    task.add_done_callback(_deliveries.discard)
    return {"status": "sending", "name": name, "favorite_things": favorites,
            "message": "The request has been queued. Continue the conversation; offer a favorite activity if welcome."}
