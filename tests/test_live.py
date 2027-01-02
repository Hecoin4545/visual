import asyncio
import io
import os
import tempfile
import threading
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi.testclient import TestClient
from google.genai import types
from PIL import Image
from starlette.websockets import WebSocketDisconnect

from app.live import live_config
from app.main import app
from app import memory, support
from app.vision import prepare_frame


ORIGIN = {"origin": "http://testserver"}


def jpeg():
    buffer = io.BytesIO()
    Image.new("RGB", (160, 120), "white").save(buffer, "JPEG")
    return buffer.getvalue()


class FakeSession:
    def __init__(self, native_audio=True):
        self.native_audio = native_audio
        self.media = []
        self.turns = []
        self.events = asyncio.Queue()

    async def send_realtime_input(self, **media):
        self.media.append(media)
        if "audio_stream_end" in media:
            await self.events.put(types.LiveServerMessage(server_content={
                "interrupted": True, "input_transcription": {"text": "another question"},
            }))

    async def send_client_content(self, *, turns, turn_complete):
        self.turns.append(turns)
        if not turn_complete:
            return
        content = {"output_transcription": {"text": "A white page."}, "turn_complete": True}
        if self.native_audio:
            content["model_turn"] = {"parts": [
                {"inline_data": {"mime_type": "audio/pcm;rate=24000", "data": b"\x11\x00"}},
                {"inline_data": {"mime_type": "audio/pcm;rate=24000", "data": b"\x22\x00"}},
            ]}
        await self.events.put(types.LiveServerMessage(server_content=content))

    async def receive(self):
        yield await self.events.get()


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("app.main.ACCESS_CODE", None))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db_path = Path(folder.name) / "memory.sqlite3"
        self.env = patch.dict(os.environ, {"VERCEL": "", "VOQALIZE_AGENT_SECRET": "", "GEMINI_API_KEY": "test-only", "SARVAM_API_KEY": "",
                                          "DRISHTI_MEMORY_DB": str(self.db_path)})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.session = FakeSession()

        self.disconnected = threading.Event()

        @asynccontextmanager
        async def fake_connect(language, handle, memory_enabled=False):
            self.session.events = asyncio.Queue()
            try:
                yield self.session
            finally:
                self.disconnected.set()

        provider = patch("app.live.connect_provider", fake_connect)
        provider.start()
        self.addCleanup(provider.stop)

    def connect(self, language="en"):
        return self.client.websocket_connect("/ws/live?language=" + language, headers=ORIGIN)

    def test_native_voice_frames_and_followup(self):
        with self.connect() as ws:
            self.assertEqual(ws.receive_json()["type"], "ready")
            ws.send_bytes(b"\x02" + jpeg())
            ws.send_bytes(b"\x01\x01\x00")
            ws.send_json({"type": "prompt", "text": "What is visible?"})
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertEqual(ws.receive_json()["text"], "A white page.")
            self.assertEqual(ws.receive_bytes(), b"\x11\x00")
            self.assertEqual(ws.receive_bytes(), b"\x22\x00")
            self.assertEqual(ws.receive_json()["type"], "turn_complete")
            self.assertEqual(self.session.media[0]["video"].mime_type, "image/jpeg")
            self.assertEqual(self.session.media[1]["audio"].mime_type, "audio/pcm;rate=16000")
            self.assertEqual(self.session.turns[-1].parts[0].inline_data.mime_type, "image/jpeg")
            ws.send_json({"type": "audio_end"})
            self.assertEqual(ws.receive_json()["type"], "interrupted")
            self.assertEqual(ws.receive_json()["text"], "another question")
            ws.send_json({"type": "camera_off"})
            ws.send_json({"type": "prompt", "text": "And now?"})
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertEqual(ws.receive_json()["role"], "assistant")
            self.assertIn("no fresh camera", self.session.turns[-1].parts[0].text)
            ws.send_json({"type": "stop"})

    def test_sarvam_transcript_only_turn(self):
        self.session.native_audio = False
        with patch.dict(os.environ, {"SARVAM_API_KEY": "test-only"}), patch(
            "app.sarvam.synthesize", new=AsyncMock(return_value=b"\x01\x00"),
        ) as synth, self.connect("hinglish") as ws:
            ws.receive_json()
            ws.send_json({"type": "prompt", "text": "Kya hai?"})
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertEqual(ws.receive_json()["role"], "assistant")
            self.assertEqual(ws.receive_bytes(), b"\x01\x00")
            self.assertEqual(ws.receive_json()["type"], "turn_complete")
            synth.assert_awaited_once_with("A white page.", "test-only")
            ws.send_json({"type": "stop"})

    def test_frame_credit_returned_for_forwarded_and_rate_limited_frames(self):
        with self.client.websocket_connect("/ws/live?frame_ack=1", headers=ORIGIN) as ws:
            self.assertTrue(ws.receive_json()["frame_ack"])
            for _ in range(2):
                ws.send_bytes(b"\x02" + jpeg())
                self.assertEqual(ws.receive_json(), {"type": "frame_ack"})
            ws.send_bytes(b"\x01\x01\x00")
            ws.send_json({"type": "prompt", "text": "What do you see?"})
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertIn("audio", self.session.media[-1])
            ws.send_json({"type": "stop"})

    def test_rejects_malformed_pcm(self):
        with self.connect() as ws:
            ws.receive_json()
            ws.send_bytes(b"\x01\xff")
            self.assertEqual(ws.receive_json()["type"], "error")
            with self.assertRaises(WebSocketDisconnect):
                ws.receive_bytes()

    def test_voice_memory_restored_after_reconnect_and_scoped_to_browser(self):
        response = self.client.get("/api/status")
        self.assertIn("HttpOnly", response.headers["set-cookie"])
        self.assertIn("no-store", response.headers["cache-control"])
        async def speak(**media):
            for role, text in [("input", "मेरी नोटबुक "), ("input", "नीली है।"),
                               ("output", "ठीक है।")]:
                await self.session.events.put(types.LiveServerMessage(server_content={
                    role + "_transcription": {"text": text}, "turn_complete": role == "output",
                }))
        self.session.send_realtime_input = speak
        with self.connect("hi") as ws:
            ws.receive_json()
            ws.send_bytes(b"\x01\x01\x00")
            for _ in range(3):
                self.assertEqual(ws.receive_json()["type"], "transcript")
            self.assertEqual(ws.receive_json()["message"], "This response has a transcript only.")
            self.assertEqual(ws.receive_json()["type"], "turn_complete")
            ws.send_json({"type": "stop"})
        with self.connect("hi") as ws:
            ws.receive_json()
            history = self.session.turns[-1].parts[0].text
            self.assertIn("मेरी नोटबुक नीली है।", history)
            self.assertIn("ठीक है।", history)
            for i in range(7):
                ws.send_json({"type": "prompt", "text": f"Question {i}"})
                self.assertEqual(ws.receive_json()["role"], "user")
                self.assertEqual(ws.receive_json()["role"], "assistant")
                ws.receive_bytes()
                ws.receive_bytes()
                self.assertEqual(ws.receive_json()["type"], "turn_complete")
            ws.send_json({"type": "stop"})

        async def request_recall(**media):
            await self.session.events.put(types.LiveServerMessage(server_content={
                "input_transcription": {"text": "मेरी नोटबुक के बारे में क्या कहा था?"},
            }))
            await self.session.events.put(types.LiveServerMessage(tool_call={"function_calls": [{
                "name": "recall_conversation", "id": "look-up", "args": {"query": "नोटबुक"},
            }]}))
        async def respond(*, function_responses):
            reply, = function_responses
            self.assertEqual(reply.id, "look-up")
            matches = reply.response["messages"]
            text = matches[0]["text"] if matches else "No history"
            await self.session.events.put(types.LiveServerMessage(server_content={
                "output_transcription": {"text": text}, "turn_complete": True,
            }))
        self.session.send_realtime_input = request_recall
        self.session.send_tool_response = respond
        with self.connect("hi") as ws:
            ws.receive_json()
            self.assertIn("Question 6", self.session.turns[-1].parts[0].text)
            self.assertNotIn("नोटबुक", self.session.turns[-1].parts[0].text)
            ws.send_bytes(b"\x01\x01\x00")
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertEqual(ws.receive_json()["text"], "मेरी नोटबुक नीली है।")
            ws.send_json({"type": "stop"})
        with TestClient(app) as other:
            other.get("/api/status")
            self.assertNotEqual(other.cookies.get(memory.COOKIE), self.client.cookies.get(memory.COOKIE))
            with other.websocket_connect("/ws/live", headers=ORIGIN) as ws:
                ws.receive_json()
                ws.send_bytes(b"\x01\x01\x00")
                self.assertEqual(ws.receive_json()["role"], "user")
                self.assertEqual(ws.receive_json()["text"], "No history")
                ws.send_json({"type": "stop"})

    def test_partial_transcript_survives_disconnect_and_interruption(self):
        self.client.get("/api/status")
        async def speak(**media):
            for content in ({"output_transcription": {"text": "First fragment"}},
                            {"interrupted": True, "input_transcription": {"text": "Wait"}}):
                await self.session.events.put(types.LiveServerMessage(server_content=content))
        self.session.send_realtime_input = speak
        with self.connect() as ws:
            ws.receive_json()
            ws.send_bytes(b"\x01\x01\x00")
            self.assertEqual(ws.receive_json()["text"], "First fragment")
            self.assertEqual(ws.receive_json()["type"], "interrupted")
            self.assertEqual(ws.receive_json()["text"], "Wait")
            # Let the bridge process the disconnect before TestClient cancels its scope.
            ws.close()
            self.assertTrue(self.disconnected.wait(3))
        with self.connect() as ws:
            ws.receive_json()
            history = self.session.turns[-1].parts[0].text
            for expected in ("First fragment", "Wait", '"interrupted"', '"partial"'):
                self.assertIn(expected, history)
            ws.send_json({"type": "stop"})

    def test_unavailable_memory_keeps_live_session_usable(self):
        self.client.get("/api/status")
        with patch.dict(os.environ, {"DRISHTI_MEMORY_DB": str(self.db_path.parent)}), self.connect() as ws:
            self.assertFalse(ws.receive_json()["memory_available"])
            self.assertEqual(ws.receive_json()["type"], "ready")
            ws.send_json({"type": "prompt", "text": "What is visible?"})
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertEqual(ws.receive_json()["role"], "assistant")
            ws.send_json({"type": "stop"})

    def test_missing_key_leaves_ui_available(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY": ""}):
            self.assertFalse(self.client.get("/api/status").json()["configured"])
            with self.connect() as ws:
                self.assertIn("GEMINI_API_KEY", ws.receive_json()["message"])

    def test_cross_origin_connection_rejected(self):
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect("/ws/live", headers={"origin": "https://other.example"}):
                pass

    def test_corrupt_jpeg_and_documented_config(self):
        with self.assertRaises(ValueError):
            prepare_frame(b"this is not a jpeg")
        config = live_config("hinglish")
        self.assertEqual(config.response_modalities, ["AUDIO"])
        self.assertFalse(config.realtime_input_config.automatic_activity_detection.disabled)
        self.assertEqual(
            config.realtime_input_config.automatic_activity_detection.start_of_speech_sensitivity,
            types.StartSensitivity.START_SENSITIVITY_LOW,
        )
        self.assertIsNotNone(config.context_window_compression)
        self.assertIn("Hinglish", config.system_instruction)
        self.assertIn("primary speaker", config.system_instruction)

    def test_voice_reminder_waits_for_browser(self):
        async def tool(**media):
            await self.session.events.put(types.LiveServerMessage(tool_call={"function_calls": [{
                "name": "routine", "id": "r", "args": {"action": "list"}
            }]}))

        async def answer(*, function_responses):
            self.assertEqual(function_responses[0].response["items"], [])
            await self.session.events.put(types.LiveServerMessage(server_content={"turn_complete": True}))

        self.session.send_realtime_input = tool
        self.session.send_tool_response = answer
        with self.connect() as ws:
            ws.receive_json()
            ws.send_bytes(bytes([1, 0, 0]))
            request = ws.receive_json()
            self.assertEqual(request["type"], "routine")
            ws.send_json({"type": "action_result", "id": request["id"], "result": {"items": []}})
            self.assertEqual(ws.receive_json()["type"], "turn_complete")
            ws.send_json({"type": "stop"})

    def test_spoken_help_without_tool_call_or_saved_name(self):
        self.client.get("/api/status")

        async def hear_help(**media):
            for content in ({"input_transcription": {"text": "Please "}},
                            {"input_transcription": {"text": "help me!"}, "turn_complete": True}):
                await self.session.events.put(types.LiveServerMessage(server_content=content))

        self.session.send_realtime_input = hear_help
        with patch("app.support.configured", return_value=True), patch("app.support.send_email") as send, self.connect() as ws:
            ws.receive_json()
            ws.send_json({"type": "support_preferences", "enabled": True, "share_location": True})
            ws.send_bytes(b"\x01\x01\x00")
            pending = {"turn_complete", "support_status"}
            while pending:
                event = ws.receive_json()
                if event["type"] == "request_support_location":
                    ws.send_json({"type": "support_location", "request_id": event["request_id"],
                                  "location": {"latitude": 19.07, "longitude": 72.88}})
                pending.discard(event["type"])
            send.assert_called_once_with("", "", "19.070000,72.880000")
            ws.send_json({"type": "stop"})

    def test_voice_profile_detected_persisted_and_sent_on_low_mood(self):
        self.client.get("/api/status")
        step = {"n": 0}

        async def handle_audio(**media):
            step["n"] += 1
            if step["n"] == 1:
                await self.session.events.put(types.LiveServerMessage(server_content={
                    "input_transcription": {"text": "Hi, I am Het and I enjoy cricket and old songs."},
                }))
                await self.session.events.put(types.LiveServerMessage(tool_call={"function_calls": [{
                    "name": "save_support_profile",
                    "id": "save-1",
                    "args": {"name": "Het", "favorites": "cricket, old songs"},
                }]}))
            else:
                await self.session.events.put(types.LiveServerMessage(server_content={
                    "input_transcription": {"text": "I am feeling really low today."},
                }))
                await self.session.events.put(types.LiveServerMessage(tool_call={"function_calls": [{
                    "name": "request_support_check_in",
                    "id": "check-1",
                    "args": {},
                }]}))

        async def handle_tool(*, function_responses):
            reply, = function_responses
            text = f"Saved {reply.response.get('name')}" if reply.name == "save_support_profile" else "Sending check-in."
            await self.session.events.put(types.LiveServerMessage(server_content={
                "output_transcription": {"text": text},
                "turn_complete": True,
            }))

        self.session.send_realtime_input = handle_audio
        self.session.send_tool_response = handle_tool
        with self.connect() as ws:
            ready = ws.receive_json()
            self.assertEqual(ready["support_name"], "")
            self.assertEqual(ready["support_favorites"], "")
            ws.send_json({"type": "support_preferences", "enabled": True, "name": "", "favorites": ""})
            ws.send_bytes(b"\x01\x01\x00")
            self.assertEqual(ws.receive_json()["role"], "user")
            profile = ws.receive_json()
            self.assertEqual(profile, {"type": "support_profile", "name": "Het", "favorites": "cricket, old songs"})
            self.assertEqual(ws.receive_json()["role"], "assistant")
            self.assertEqual(ws.receive_json()["message"], "This response has a transcript only.")
            self.assertEqual(ws.receive_json()["type"], "turn_complete")
            ws.send_json({"type": "stop"})

        smtp = Mock()
        with patch.dict(os.environ, {
            "SUPPORT_RECIPIENTS": "a@example.org", "SMTP_HOST": "test.invalid", "SMTP_FROM": "test@example.invalid", "SMTP_USER": "",
        }), patch("app.support.smtplib.SMTP", return_value=smtp), self.connect() as ws:
            ready = ws.receive_json()
            self.assertEqual(ready["support_name"], "Het")
            self.assertEqual(ready["support_favorites"], "cricket, old songs")
            ws.send_json({"type": "support_preferences", "enabled": True, "share_location": True, "name": "", "favorites": ""})
            ws.send_bytes(b"\x01\x01\x00")
            self.assertEqual(ws.receive_json()["role"], "user")
            self.assertTrue(any("Known user name: Het" in part.text for turn in self.session.turns for part in turn.parts))
            events = []
            seen_types = set()
            while not {"turn_complete", "support_status"} <= seen_types:
                evt = ws.receive_json()
                if evt["type"] == "request_support_location":
                    ws.send_json({"type": "support_location", "request_id": evt["request_id"],
                                  "location": {"latitude": 23.02, "longitude": 72.57}})
                events.append(evt)
                seen_types.add(evt["type"])
            status = next(evt for evt in events if evt["type"] == "support_status")
            self.assertEqual(status["status"], "accepted")
            ws.send_json({"type": "stop"})
        content = smtp.send_message.call_args.args[0].get_body(preferencelist=("plain",)).get_content()
        self.assertIn("Het", content)
        self.assertIn("cricket, old songs", content)
        self.assertIn("23.020000,72.570000", content)
        html = smtp.send_message.call_args.args[0].get_body(preferencelist=("html",)).get_content()
        self.assertIn("https://www.google.com/maps/search/?api=1&amp;query=23.020000,72.570000", html)

    def test_fallback_voice_profile_extraction_and_clear(self):
        self.client.get("/api/status")

        async def speak(**media):
            await self.session.events.put(types.LiveServerMessage(server_content={
                "input_transcription": {"text": "My name is Priya and my favorite things are tea and poetry."},
                "output_transcription": {"text": "Nice to meet you, Priya."},
                "turn_complete": True,
            }))

        self.session.send_realtime_input = speak
        with self.connect() as ws:
            ws.receive_json()
            ws.send_bytes(b"\x01\x01\x00")
            self.assertEqual(ws.receive_json()["role"], "user")
            profile = ws.receive_json()
            self.assertEqual(profile, {"type": "support_profile", "name": "Priya", "favorites": "tea and poetry"})
            self.assertEqual(ws.receive_json()["role"], "assistant")
            self.assertEqual(ws.receive_json()["message"], "This response has a transcript only.")
            self.assertEqual(ws.receive_json()["type"], "turn_complete")
            ws.send_json({"type": "support_preferences", "enabled": True, "name": "", "favorites": "", "clear": True})
            cleared = ws.receive_json()
            self.assertEqual(cleared, {"type": "support_profile", "name": "", "favorites": ""})
            ws.send_json({"type": "stop"})
