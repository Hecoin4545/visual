import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

from app import directions


class DirectionsTests(unittest.IsolatedAsyncioTestCase):
    async def test_trip_and_confirm(self):
        state, ws = SimpleNamespace(route=None), AsyncMock()
        for phrase in ("I want to go from A & B to New Delhi.", "Mujhe A & B se New Delhi jaana hai"):
            await directions.route(ws, state, directions.parse(phrase))
            query = parse_qs(urlsplit(state.route).query)
            self.assertEqual(query["origin"], ["A & B"])
            self.assertEqual(query["destination"], ["New Delhi"])
            self.assertEqual(ws.send_json.await_args.args[0]["type"], "directions")
            await directions.route(ws, state, {"open_map": True})
            self.assertEqual(ws.send_json.await_args.args[0]["type"], "open_map")
            self.assertIsNone(state.route)

    async def test_current_location_and_ambiguous_target(self):
        state, ws = SimpleNamespace(route=None), AsyncMock()
        await directions.route(ws, state, {"destination": "Pune", "origin": "here"})
        self.assertNotIn("origin=", state.route)
        self.assertIn("dir_action=navigate", state.route)
        await directions.route(ws, state, {"destination": "there"})
        self.assertIsNone(state.route)
        self.assertIsNone(directions.parse("I do not want to go from home to school"))
