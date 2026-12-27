"""Browser-owned reminders with acknowledged voice actions."""

import asyncio
from uuid import uuid4

from google.genai import types


INSTRUCTIONS = """
Use routine for all reminders, birthdays, medications, appointments and belongings.
Get the current local date/time from routine list before resolving relative dates.
Ask for missing time or ambiguous AM/PM. Never suggest medication amounts or schedules.
For birthdays use next occurrence at 09:00 local unless specified, repeat yearly.
Use kind belonging for things to remember on leaving. When the user says they're
leaving now, use action leaving and read the checklist. For a first-person report
of a current daily activity like having breakfast use observe with a consistent short
activity title. Never learn from hypothetical or past activity. If suggest is returned,
offer that daily reminder and only add after consent. Use forget to clear learning.
Confirm only saved results, read back the date and time. Reminders need this page open.
"""
TOOL = types.FunctionDeclaration(name="routine", behavior="BLOCKING",
    description="Manage reminders, observe a current routine or read the leaving checklist.",
    parameters=types.Schema(type="OBJECT", required=["action"], properties={
        "action": types.Schema(type="STRING", enum=["add", "remove", "list", "leaving", "observe", "forget"]),
        "kind": types.Schema(type="STRING", enum=["general", "medication", "appointment", "birthday", "belonging"]),
        "title": types.Schema(type="STRING", description="Unique exact reminder title or activity."),
        "when": types.Schema(type="STRING", description="Local YYYY-MM-DDTHH:MM, no seconds or offset."),
        "in_minutes": types.Schema(type="INTEGER", description="Delay in minutes instead of when."),
        "repeat": types.Schema(type="STRING", enum=["once", "daily", "weekly", "yearly"]),
    }))


async def browser_action(ws, state, kind, args):
    token = uuid4().hex
    future = asyncio.get_running_loop().create_future()
    state.pending[token] = future
    try:
        await ws.send_json({"type": kind, "id": token, "args": args})
        return await asyncio.wait_for(future, 5)
    except TimeoutError:
        return {"error": "No confirmation from the browser. Check before retrying."}
    finally:
        state.pending.pop(token, None)
