import asyncio
import os
import smtplib
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from app import support
from app.live import live_config
from app.memory import ConversationMemory, initialize
from app.watch import CameraWatch, Observation, TargetBearing


class WatchTests(unittest.IsolatedAsyncioTestCase):
    async def test_destination_bearing_updates(self):
        ws, session = AsyncMock(), AsyncMock()
        watch = CameraWatch(ws)
        await watch.configure("demo desk", 2, tracking=True)
        bearings = ["left", "left", "straight ahead", "right", "out of view", "right"]
        results = [TargetBearing(bearing=b, announcement=b) for b in bearings]
        with patch("app.watch.inspect_frame", new=AsyncMock(side_effect=results)) as inspect:
            for _ in bearings:
                await watch.check(b"frame", "en", session)
            inspect.assert_awaited_with(b"frame", "demo desk", "en", tracking=True)
        alerts = [call.args[0]["text"] for call in ws.send_json.await_args_list
                  if call.args[0]["type"] == "watch_alert"]
        self.assertEqual(alerts, ["left", "straight ahead", "right", "out of view", "right"])
        self.assertEqual(session.send_client_content.await_count, len(alerts))

    async def test_present_then_absent_then_new_arrival_speaks_without_another_question(self):
        ws, session = AsyncMock(), AsyncMock()
        watch = CameraWatch(ws)
        await watch.configure("person at the door")
        states = ["absent", "present", "present", "unclear", "absent", "absent", "present"]
        observations = [Observation(state=s, announcement="Someone is visible at the door." if s == "present" else "")
                        for s in states]
        with patch("app.watch.inspect_frame", new=AsyncMock(side_effect=observations)) as inspect:
            for index in range(len(states)):
                frame = bytes([index])
                watch.next_check = 0
                watch.offer(frame, "en", session)
                watch.offer(frame, "en", session)
                await watch.task
            self.assertEqual(inspect.await_count, len(states))
            self.assertEqual(session.send_client_content.await_count, 2)
            self.assertTrue(session.send_client_content.await_args.kwargs["turn_complete"])
            self.assertEqual(sum(c.args[0]["type"] == "watch_alert" for c in ws.send_json.await_args_list), 2)
            await watch.configure("")
            watch.offer(b"new", "en", session)
            self.assertIsNone(watch.task)

    async def test_stop_discards_inflight_detection(self):
        ws, session = AsyncMock(), AsyncMock()
        entered = asyncio.Event()
        async def slow(*_):
            entered.set()
            await asyncio.Event().wait()
        with patch("app.watch.inspect_frame", slow):
            watch = CameraWatch(ws)
            await watch.configure("visitor")
            watch.offer(b"old", "en", session)
            await entered.wait()
            await watch.configure("")
            session.send_client_content.assert_not_awaited()
            self.assertFalse(watch.condition)


class SupportTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = patch.dict(os.environ, {"DRISHTI_MEMORY_DB": str(Path(folder.name)/"db"),
            "SUPPORT_RECIPIENTS": "a@example.org, b@example.org,a@example.org", "SMTP_HOST": "test.invalid", "SMTP_FROM": "test@example.invalid", "SMTP_USER": "",
            "SMTP_SECURITY": "starttls", "SMTP_PORT": "587"})
        env.start()
        self.addCleanup(env.stop)
        self.ws = AsyncMock()
        self.memory = ConversationMemory("browser-a", self.ws)
        await self.memory.run(initialize)
        self.state = SimpleNamespace(memory=self.memory, support_enabled=True, share_location=False, support_name="", support_favorites="")

    async def test_email_content_delivery_and_duplicate_suppression(self):
        await self.memory.record("user", "I am Tara and I enjoy music.", standalone=True)
        smtp = Mock()
        with patch("app.support.smtplib.SMTP", return_value=smtp):
            results = await asyncio.gather(*[support.request_check_in(self.ws, self.state, {"name":"Tara", "favorites":"music"})
                                             for _ in range(2)])
            await asyncio.gather(*support._deliveries)
        self.assertCountEqual([r["status"] for r in results], ["sending", "recent_attempt"])
        smtp.starttls.assert_called_once()
        smtp.send_message.assert_called_once()
        msg = smtp.send_message.call_args.args[0]
        self.assertEqual(smtp.send_message.call_args.kwargs["to_addrs"], ["a@example.org", "b@example.org"])
        self.assertNotIn("example.org", str(msg["To"]))
        self.assertIn("Tara", msg.get_body(preferencelist=("plain",)).get_content())
        self.assertIn("music", msg.get_body(preferencelist=("plain",)).get_content())
        self.assertIn("Please contact", msg.get_body(preferencelist=("plain",)).get_content())
        self.assertEqual(self.ws.send_json.await_args.args[0]["status"], "accepted")

    def test_mood_and_long_favorites(self):
        for text in ("I am feeling really low today.", "I'm sad", "मैं उदास हूँ"):
            self.assertTrue(support.low_mood(text))
        for text in ("I was sad", "I am not feeling low", "He said I feel low", "I feel low, don't email"):
            self.assertFalse(support.low_mood(text))
        items = ", ".join(f"item {i}" for i in range(50))
        self.assertEqual(support.merge_favorites(items, "tea"), items + ", tea")
        with patch.dict(os.environ, {"SUPPORT_RECIPIENTS": "bad\nBcc: a@example.org"}):
            self.assertFalse(support.configured())

    async def test_disabled_unconfigured_and_rejected_mail_are_truthful(self):
        with patch("app.support.send_email", side_effect=smtplib.SMTPAuthenticationError(535, b"error")) as send:
            self.state.support_enabled = False
            result = await support.request_check_in(self.ws, self.state, {})
            self.assertEqual(result["status"], "off")
            self.state.support_enabled = True
            with patch.dict(os.environ, {"SMTP_HOST": ""}):
                result = await support.request_check_in(self.ws, self.state, {})
                self.assertEqual(result["status"], "unavailable")
            send.assert_not_called()
            unknown = await support.request_check_in(self.ws, self.state, {"name":"Invented", "favorites":"Invented"})
            self.assertEqual(unknown["status"], "needs_name")
            await support.request_check_in(self.ws, self.state, {"allow_unnamed": True})
            await asyncio.gather(*support._deliveries)
            send.assert_called_once_with("", "", None)
            self.assertEqual(self.ws.send_json.await_args.args[0]["status"], "failed")

    def test_live_model_receives_both_actions_and_support_instructions(self):
        config = live_config("hinglish", memory_enabled=True)
        self.assertEqual({f.name for f in config.tools[0].function_declarations},
                         {"telegram_call", "count_rupees", "routine", "directions", "set_camera_watch", "save_support_profile", "request_support_check_in", "recall_conversation"})
        self.assertIn("one gentle, open question", config.system_instruction)
        self.assertIn("save_support_profile", config.system_instruction)

    async def test_voice_profile_detection_merging_and_non_contiguous_speech(self):
        await self.memory.record("user", "I love cricket and listening to music.", standalone=True)
        await self.memory.record("user", "My name is Het and I also like tea.", standalone=True)
        saved = await support.update_profile(self.ws, self.state, {"name": "Het", "favorites": "cricket, music"})
        self.assertEqual(saved["name"], "Het")
        self.assertEqual(saved["favorite_things"], "cricket, music")
        merged = await support.update_profile(self.ws, self.state, {"favorites": "music, tea"})
        self.assertEqual(merged["favorite_things"], "cricket, music, tea")
        loaded = await self.memory.run(support.load_profile, "browser-a")
        self.assertEqual(loaded, ("Het", "cricket, music, tea"))
        self.ws.send_json.assert_any_await({"type": "support_profile", "name": "Het", "favorites": "cricket, music, tea"})

        smtp = Mock()
        with patch("app.support.smtplib.SMTP", return_value=smtp):
            queued = await support.request_check_in(self.ws, self.state, {})
            await asyncio.gather(*support._deliveries)
        self.assertEqual(queued["status"], "sending")
        content = smtp.send_message.call_args.args[0].get_body(preferencelist=("plain",)).get_content()
        self.assertIn("Het", content)
        self.assertIn("cricket, music, tea", content)

    async def test_fallback_extraction_and_hindi_transliteration(self):
        self.assertEqual(support.extract_profile_from_text("My name is Tara and I love music."), {"name": "Tara"})
        self.assertEqual(support.extract_profile_from_text("Mera naam Het hai aur mujhe chai pasand hai."), {"name": "Het"})
        self.assertEqual(
            support.extract_profile_from_text("My favorite things are cricket and old songs."),
            {"favorites": "cricket and old songs"},
        )
        self.assertEqual(support.extract_profile_from_text("I am feeling low today."), {})

        await self.memory.record("user", "मेरा नाम तारा है और मुझे संगीत पसंद है।", standalone=True)
        res = await support.update_profile(self.ws, self.state, {"name": "Tara", "favorites": "music"})
        self.assertEqual(res["name"], "Tara")
        self.assertEqual(res["favorite_things"], "music")
