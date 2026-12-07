import asyncio
import io
import os
import unittest
from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from google.genai import types
from PIL import Image
from starlette.websockets import WebSocketDisconnect

from app.live import live_config
from app.main import app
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
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.env = patch.dict(os.environ, {"GEMINI_API_KEY": "test-only", "SARVAM_API_KEY": ""})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.session = FakeSession()

        @asynccontextmanager
        async def fake_connect(language, handle):
            yield self.session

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
        self.assertIsNotNone(config.context_window_compression)
        self.assertIn("Hinglish", config.system_instruction)
