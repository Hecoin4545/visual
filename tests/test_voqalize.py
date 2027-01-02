import os
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from google.genai import types
from voqalize.sdk import SpeechChunk, SpeechEnd, SpeechStart

from app import live, voqalize
from app.memory import ConversationMemory
from app.watch import CameraWatch


class VoiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.ws = AsyncMock()
        self.state = live.SessionState("en", ConversationMemory(None, self.ws), CameraWatch(self.ws))
        self.session = Mock(init={"channel": "one"})
        active = patch.dict(voqalize._active, {"one": (self.ws, self.state)})
        active.start()
        self.addCleanup(active.stop)

    async def speak(self, text):
        stream = voqalize.Drishti().on_user_message(self.session, SimpleNamespace(text=text))
        begin, chunk, end = [frame async for frame in stream]
        self.assertIsInstance(begin, SpeechStart)
        self.assertIsInstance(chunk, SpeechChunk)
        self.assertIsInstance(end, SpeechEnd)
        return chunk.text

    async def test_origin_destination_and_binding(self):
        self.assertIn("Pune to Mumbai", await self.speak("I want to go from Pune to Mumbai"))
        self.assertEqual(self.session.dispatch.call_args.args[0].panel, "route")
        self.assertIn("destination=Mumbai", self.state.route)
        self.assertIn("Requested Maps", await self.speak("Open Maps"))
        self.assertIsNone(self.state.route)
        self.ws.reset_mock()
        self.session.init = {"channel": "unknown"}
        self.assertIn("Drishti app", await self.speak("I feel low"))
        self.ws.send_json.assert_not_called()

    async def test_low_mood_respects_preference(self):
        self.assertIn("switched off", await self.speak("I feel low."))
        self.assertEqual(self.session.dispatch.call_args.args[0].panel, "support")

    async def test_direct_reminders_and_calls_require_browser_results(self):
        async def acknowledge(event):
            if event["type"] == "routine":
                self.state.pending[event["id"]].set_result({"saved": event["args"]})
            elif event["type"] == "telegram_call":
                self.state.pending[event["id"]].set_result({"message": event["args"]["name"] + ", confirm call."})
        self.ws.send_json.side_effect = acknowledge
        text = "Remind me to take my medication every day at 8 AM."
        self.assertIn("08:00", await self.speak(text))
        self.assertIn("Mum, confirm call", await self.speak("Call Mum on Telegram"))
        self.assertIsNone(live.routine.parse("Remind me to take a pill daily at 7"))
        self.assertEqual(live.routine.parse("Remind me to read at 12:30 PM daily")["when"], "12:30")

    async def test_currency_prompt_speaks_rupees(self):
        with patch("app.currency.count", return_value={"message": "I see a ₹500 note."}):
            self.assertIn("500 rupees", await self.speak("How many rupees can you see?"))

    @patch.dict(os.environ, GEMINI_API_KEY="test-only")
    async def test_model_calls_shared_browser_and_camera_tools(self):
        with patch("app.voqalize.genai.Client") as client:
            sdk = client.return_value.aio.__aenter__.return_value
            for name, panel, phrase in (("count_rupees", "preview", "Start the camera"),
                                        ("telegram_call", "telegram", "confirm call"),
                                        ("routine", "routine", "leaving")):
                sdk.models.generate_content.return_value = SimpleNamespace(
                    function_calls=[types.FunctionCall(name=name, args={})],
                    candidates=[SimpleNamespace(content=types.Content(role="model"))])
                result = {"message": "Say confirm call.", "saved": {"kind": "belonging", "title": "keys"}}
                with patch("app.routine.browser_action", return_value=result):
                    self.assertIn(phrase, await self.speak("Do the requested action"))
                self.assertEqual(self.session.dispatch.call_args.args[0].panel, panel)

    async def test_connection_keeps_credentials_server_side_and_cleans_up(self):
        self.ws.receive.return_value = {"type": "websocket.receive", "text": '{"type":"stop"}'}
        with patch.dict(os.environ, VOQALIZE_AGENT_SECRET="private", VOQALIZE_AGENT_ID="drishti"), \
                patch("app.voqalize.httpx.AsyncClient") as client:
            post = client.return_value.__aenter__.return_value.post
            post.return_value = Mock()
            post.return_value.json.return_value = {"session_id": "ephemeral"}
            await voqalize.run_voice(self.ws, self.state, {"type": "ready"}, True)
            request = post.await_args.kwargs
            self.assertFalse(request["json"]["config"]["record"])
            self.assertNotIn(request["json"]["init"]["channel"], voqalize._active)
            self.ws.send_json.assert_awaited_once_with(
                {"type": "ready", "voice_params": {"session_id": "ephemeral"}})
