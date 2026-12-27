import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from app.currency import Note, Scan, count, describe


class CurrencyTests(unittest.IsolatedAsyncioTestCase):
    def test_totals_and_uncertainty(self):
        note = Note(rupees=500, clear=True)
        self.assertIn("₹500 note", describe(Scan(notes=[note], incomplete=False))["message"])
        scan = Scan(notes=[note, note, Note(rupees=20, clear=True)], incomplete=False)
        self.assertEqual(describe(scan)["subtotal"], 1020)
        scan.notes.extend([Note(rupees=100, clear=False), Note(rupees=700, clear=True)])
        result = describe(scan)
        self.assertTrue(result["incomplete"])
        self.assertEqual(result["subtotal"], 1020)
        self.assertIn("Subtotal", result["message"])
        self.assertNotIn("subtotal", describe(Scan(notes=[], incomplete=True)))

    async def test_unusable_views_and_failures(self):
        state = SimpleNamespace(last_frame=b"frame", captured_at=0, quality="normal")
        with patch("app.currency.inspect", side_effect=TimeoutError) as infer:
            self.assertNotIn("subtotal", await count(state))
            state.captured_at = time.monotonic()
            state.quality = "dark"
            self.assertNotIn("subtotal", await count(state))
            infer.assert_not_awaited()
            state.quality = "normal"
            self.assertNotIn("subtotal", await count(state))
            infer.assert_awaited_once()
