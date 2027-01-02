import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import main, memory


@patch.object(main, "ACCESS_CODE", "test-only")
class AccessTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app, base_url="https://testserver")
        self.addCleanup(self.client.close)

    def assert_locked(self):
        self.assertEqual(self.client.get("/api/status").status_code, 401)
        with self.assertRaises(WebSocketDisconnect) as closed:
            with self.client.websocket_connect("wss://testserver/ws/live", headers={"origin": "https://testserver"}):
                self.fail("Live socket accepted without access")
        self.assertEqual(closed.exception.code, 1008)

    def unlock(self):
        response = self.client.post("/api/access", headers={"Authorization": "Bearer test-only"})
        self.assertEqual(response.status_code, 200)
        self.assertIn("no-store", response.headers["Cache-Control"])
        return response

    def test_wrong_code_leaves_services_locked(self):
        self.assertEqual(self.client.get("/").status_code, 200)
        response = self.client.post("/api/access", headers={"Authorization": "Bearer wrong"})
        self.assertEqual(response.status_code, 401)
        self.assertFalse(response.cookies)
        self.assert_locked()

    def test_unlock_preserves_memory_and_opens_live_session(self):
        response = self.unlock()
        for cookie in response.headers.get_list("set-cookie"):
            self.assertIn("HttpOnly", cookie)
            self.assertIn("Secure", cookie)
            self.assertIn("samesite=strict", cookie.lower())
        token = response.cookies[memory.COOKIE]
        self.assertEqual(self.unlock().cookies[memory.COOKIE], token)
        self.assertEqual(self.client.get("/api/status").status_code, 200)
        with patch.dict(os.environ, GEMINI_API_KEY="test-only"), patch.object(main, "run_session") as run:
            with self.client.websocket_connect("wss://testserver/ws/live", headers={"origin": "https://testserver"}) as ws:
                self.assertEqual(ws.receive()["type"], "websocket.close")
            run.assert_awaited_once()
            self.assertEqual(run.await_args.kwargs["owner"], memory.owner_key(token))

    def test_access_is_bound_to_the_browser_cookie(self):
        self.unlock()
        self.client.cookies.delete(memory.COOKIE)
        self.client.cookies.set(memory.COOKIE, memory.new_token())
        self.assert_locked()

    def test_unconfigured_deployment_stays_locked(self):
        with patch.object(main, "ACCESS_CODE", None), patch.dict(os.environ, VERCEL="1"):
            self.assert_locked()
            self.assertEqual(self.client.post("/api/access").status_code, 401)
            del os.environ["VERCEL"]
            self.assertEqual(self.client.get("/api/status").status_code, 200)
