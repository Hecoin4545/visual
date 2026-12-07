"""Browser-scoped text transcripts and bounded retrieval for Gemini Live."""

import asyncio
import hashlib
import os
import re
import secrets
import sqlite3
from contextlib import closing
from pathlib import Path
from uuid import uuid4


COOKIE = "drishti_memory"
TOKEN_PATTERN = re.compile(r"[0-9a-f]{64}")
DEFAULT_PATH = Path(__file__).resolve().parent.parent / "data" / "drishti.sqlite3"


def new_token():
    return secrets.token_hex(32)


def owner_key(token):
    if not token or not TOKEN_PATTERN.fullmatch(token):
        return None
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def initialize(db):
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY,
            owner TEXT NOT NULL,
            session TEXT NOT NULL,
            message TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL,
            body TEXT NOT NULL,
            status TEXT NOT NULL,
            recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX IF NOT EXISTS messages_owner ON messages(owner, id);
        CREATE INDEX IF NOT EXISTS messages_session ON messages(owner, session, id);
        CREATE TABLE IF NOT EXISTS support_alerts (
            owner TEXT PRIMARY KEY, attempted INTEGER NOT NULL, status TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS support_profiles (
            owner TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            favorites TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
    """)


def append(db, owner, session, message, role, text, status):
    db.execute("""
        INSERT INTO messages(owner, session, message, role, body, status) VALUES(?,?,?,?,?,?)
        ON CONFLICT(message) DO UPDATE SET body = messages.body || excluded.body
        WHERE messages.owner = excluded.owner AND messages.session = excluded.session
    """, (owner, session, message, role, text, status))


def finish(db, owner, messages):
    db.executemany("UPDATE messages SET status=? WHERE owner=? AND message=?",
                   [(status, owner, message) for message, status in messages])


def excerpt(row, terms=()):
    body = row["body"]
    start = 0
    if len(body) > 1200:
        matches = [body.lower().find(term) for term in terms]
        start = max(0, min((i for i in matches if i >= 0), default=0) - 250)
    text = ("…" if start else "") + body[start:start + 1200]
    if start + 1200 < len(body):
        text += "…"
    return {"role": row["role"], "text": text, "time_utc": row["recorded_at"], "status": row["status"]}


def recent(db, owner):
    rows = db.execute("SELECT * FROM messages WHERE owner=? ORDER BY id DESC LIMIT 12", (owner,)).fetchall()
    return [excerpt(row) for row in reversed(rows)]


def search(db, owner, query, oldest, current):
    # Parameterize all keywords, including Hindi vowel marks and Hinglish names.
    terms = list(dict.fromkeys(re.findall(r"[\w\u0900-\u0963]+", query[:300].lower())))[:12]
    order = "ASC" if oldest else "DESC"
    score = " + ".join("(instr(lower(body), ?) > 0)" for _ in terms) or "1"
    hits = db.execute(f"""
        SELECT *, ({score}) AS relevance FROM messages
        WHERE owner=? AND message NOT IN (?, ?, ?) AND relevance > 0
        ORDER BY relevance DESC, id {order} LIMIT 4
    """, (*terms, owner, *current)).fetchall()
    found = {}
    for row in hits:
        found[row["id"]] = row
        # Include both sides even if only the question or the answer contained the keyword.
        for comparison, direction in (("<", "DESC"), (">", "ASC")):
            neighbor = db.execute(f"""SELECT * FROM messages WHERE owner=? AND session=?
                AND id {comparison} ? ORDER BY id {direction} LIMIT 1""",
                (owner, row["session"], row["id"])).fetchone()
            if neighbor and neighbor["message"] not in current:
                found[neighbor["id"]] = neighbor
    return [excerpt(found[key], terms) for key in sorted(found)]


class ConversationMemory:
    def __init__(self, owner, ws):
        self.owner = owner
        self.ws = ws
        self.session = uuid4().hex
        self.active = {}
        self.path = Path(os.getenv("DRISHTI_MEMORY_DB") or DEFAULT_PATH)

    def transaction(self, operation, args):
        if operation is initialize:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA synchronous=NORMAL")
            return operation(db, *args)

    async def run(self, operation, *args):
        if not self.owner:
            return None
        try:
            return await asyncio.to_thread(self.transaction, operation, args)
        except (OSError, sqlite3.Error):
            self.owner = None
            await self.ws.send_json({"type": "notice", "memory_available": False, "message":
                "Conversation memory is unavailable. You can continue speaking in this session."})
            return None

    async def record(self, role, text, *, standalone=False):
        if not self.owner:
            return
        key = "prompt" if standalone else role
        if standalone or key not in self.active:
            self.active[key] = uuid4().hex
        await self.run(append, self.owner, self.session, self.active[key], role, text,
                       "complete" if standalone else "partial")

    async def recall(self, query, oldest):
        # The question that triggered recall is not evidence of a prior conversation.
        current = tuple(self.active.get(key, "") for key in ("user", "assistant", "prompt"))
        return await self.run(search, self.owner, query, oldest, current)

    async def finish_turn(self, interrupted=False):
        messages = [(message, "interrupted" if interrupted and role == "assistant" else "complete")
                    for role, message in self.active.items()]
        self.active.clear()
        if messages:
            await self.run(finish, self.owner, messages)
