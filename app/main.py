"""Run with python -m uvicorn app.main:app."""

import asyncio
import hmac
import os
from contextlib import asynccontextmanager, suppress
from importlib.util import find_spec
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

from .live import LANGUAGES, InvalidInput, configured_model, run_session
from .memory import COOKIE, new_token, owner_key


ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")
ACCESS_CODE = os.getenv("DRISHTI_ACCESS_CODE")
if os.getenv("VERCEL") and not os.getenv("DRISHTI_MEMORY_DB"):
    os.environ["DRISHTI_MEMORY_DB"] = "/tmp/drishti.sqlite3"


def authorized(connection):
    if not ACCESS_CODE:
        return not os.getenv("VERCEL")
    token = connection.cookies.get(COOKIE)
    if not owner_key(token):
        return False
    signature = hmac.digest(ACCESS_CODE.encode(), token.encode(), "sha256").hex()
    return hmac.compare_digest(connection.cookies.get("drishti_access", "").encode(), signature.encode())


def voice_configured():
    return (all(os.getenv("VOQALIZE_" + key) for key in ("AGENT_ID", "AGENT_SECRET", "CORTEX_URL"))
            and find_spec("voqalize") is not None and (ROOT / "static" / "voice-client.js").is_file())


@asynccontextmanager
async def lifespan(app):
    relay = None
    if voice_configured():
        from .voqalize import relay_voice
        relay = asyncio.create_task(relay_voice())
    try:
        yield
    finally:
        if relay:
            relay.cancel()
            await asyncio.gather(relay, return_exceptions=True)


app = FastAPI(lifespan=lifespan, title="Drishti AI", docs_url=None, redoc_url=None, openapi_url=None)


@app.post("/api/access")
async def access(request: Request, response: Response):
    code = request.headers.get("authorization", "")
    if not ACCESS_CODE or not hmac.compare_digest(code.encode(), ("Bearer " + ACCESS_CODE).encode()):
        raise HTTPException(401)
    token = request.cookies.get(COOKIE)
    if not owner_key(token):
        token = new_token()
    signature = hmac.digest(ACCESS_CODE.encode(), token.encode(), "sha256").hex()
    response.set_cookie("drishti_access", signature, httponly=True, secure=True,
                        samesite="strict", max_age=86400)
    response.set_cookie(COOKIE, token, httponly=True, secure=True, samesite="strict", max_age=365 * 24 * 3600)
    response.headers["Cache-Control"] = "private, no-store"
    return {"ok": True}


@app.get("/api/status")
async def status(request: Request, response: Response):
    if not authorized(request):
        raise HTTPException(401)
    response.headers["Cache-Control"] = "private, no-store"
    token = request.cookies.get(COOKIE)
    if not owner_key(token):
        token = new_token()
    response.set_cookie(COOKIE, token, httponly=True, samesite="strict",
                        secure=request.url.scheme == "https", max_age=365 * 24 * 3600)
    return {"configured": bool(os.getenv("GEMINI_API_KEY")), "model": configured_model(), "voqalize": voice_configured()}


def same_origin(ws: WebSocket) -> bool:
    origin = ws.headers.get("origin", "")
    try:
        parsed = urlsplit(origin)
        return (
            parsed.scheme == ("https" if ws.url.scheme == "wss" else "http")
            and parsed.netloc.lower() == ws.headers.get("host", "").lower()
            and not (parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment)
        )
    except ValueError:
        return False


def provider_error(exc: Exception) -> str:
    # SDK and upstream errors can contain URLs and submitted media. Send only a bounded explanation.
    upstream_code = getattr(exc, "code", None)
    details = str(exc).lower()
    if upstream_code in (401, 403) or "api key" in details or "api_key" in details:
        return "Gemini rejected the server API key. Check GEMINI_API_KEY and its Live API access."
    if upstream_code == 429 or "quota" in details or "resource_exhausted" in details:
        return "Gemini's request limit was reached. Check your quota or try again shortly."
    if upstream_code == 404 or "model" in details and ("support" in details or "found" in details):
        return "This Gemini Live model is unavailable for this key. Check GEMINI_LIVE_MODEL."
    return "The connection to Gemini Live ended. Check your network and start the assistant again."


@app.websocket("/ws/live")
async def live_socket(ws: WebSocket, language: str = "en", frame_ack: bool = False, voqalize: bool = False):
    if not same_origin(ws) or not authorized(ws):
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        if language not in LANGUAGES:
            raise InvalidInput("Choose English, Hindi or Hinglish.")
        if not os.getenv("GEMINI_API_KEY"):
            await ws.send_json({"type": "error", "message": "The assistant needs a Gemini API key. Set GEMINI_API_KEY in the server's .env file and restart it."})
            await ws.close(code=1011)
            return
        owner = owner_key(ws.cookies.get(COOKIE))
        if voqalize and (not voice_configured() or not owner):
            raise InvalidInput("Voqalize needs a configured server and browser cookies.")
        await run_session(ws, language, frame_ack=frame_ack, owner=owner, voqalize=voqalize)
    except WebSocketDisconnect:
        return
    except Exception as exc:
        message = str(exc) if isinstance(exc, InvalidInput) else provider_error(exc)
        with suppress(WebSocketDisconnect, RuntimeError):
            await ws.send_json({"type": "error", "message": message})
            await ws.close(code=1008 if isinstance(exc, InvalidInput) else 1011)
        return
    with suppress(WebSocketDisconnect, RuntimeError):
        await ws.close()


app.mount("/", StaticFiles(directory=ROOT / "static", html=True, check_dir=False), name="frontend")
