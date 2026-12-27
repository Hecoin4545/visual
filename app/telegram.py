"""Resolve spoken names against contacts stored only on the user's device."""
from google.genai import types

INSTRUCTIONS = """
For a request to call someone, including 'call Mum', use telegram_call with the exact
spoken name. Never invent a username or choose a similar name. Ask the user to say
'confirm call' or 'cancel call' after a match. The browser handles that phrase.
Do not report a call as connected. Do not call when merely setting a reminder.
"""
TOOL = types.FunctionDeclaration(name="telegram_call", behavior="BLOCKING",
    description="Look up a saved Telegram contact and offer a call for confirmation.",
    parameters=types.Schema(type="OBJECT", required=["name"], properties={
        "name": types.Schema(type="STRING", description="The contact name the user said."),
    }))
