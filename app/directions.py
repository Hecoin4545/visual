"""Prepare a route for review before handing off to Maps."""

import re
from urllib.parse import urlencode

from google.genai import types


INSTRUCTIONS = """
For travel between places (including 'I want to go from A to B', 'A se B jaana hai',
or a named address, station, shop or city), use directions even without a camera.
Keep the spoken origin and destination in order. Omit origin for current location.
Ask for missing or ambiguous destinations. Read back the places and ask 'Open Maps?'
Call directions with open_map true only after confirmation. Never invent a route.
Reserve camera tracking for nearby visible objects like a door, not geographic travel.
"""

TOOL = types.FunctionDeclaration(name="directions", behavior="BLOCKING",
    description="Prepare directions or open the last prepared route on confirmation.",
    parameters=types.Schema(type="OBJECT", properties={
        "origin": types.Schema(type="STRING"),
        "destination": types.Schema(type="STRING"),
        "mode": types.Schema(type="STRING", enum=["walking", "driving", "transit", "bicycling"]),
        "open_map": types.Schema(type="BOOLEAN"),
    }))


def parse(text):
    """Fallback for explicit trips if the model misses the tool call."""
    phrase = " ".join(text.strip(" .?!।").split())
    match = re.fullmatch(
        r"(?:(?:i (?:want|need|would like) to |please )?(?:go|travel|walk|drive|navigate|get)"
        r" |(?:show me |give me )?directions )?from (.+?) to (.+)", phrase, re.I)
    if not match:
        match = re.fullmatch(r"(?:(?:mujhe|मुझे) )?(.+?) (?:se|से) (.+?) (?:ja+na hai|जाना है)", phrase, re.I)
    if not match:
        return None
    origin, destination = match.groups()
    mode = "driving" if re.search(r"\bdrive\b", phrase, re.I) else "walking"
    return {"origin": origin, "destination": destination, "mode": mode}


async def route(ws, state, args):
    if args.get("open_map") is True:
        if not state.route:
            return {"error": "Prepare a route first."}
        await ws.send_json({"type": "open_map", "url": state.route})
        state.route = None
        return {"message": "Requested Maps. If blocked, choose Open directions."}
    origin, destination = args.get("origin", ""), args.get("destination", "")
    mode = args.get("mode") or "walking"
    if (not all(isinstance(s, str) and len(s) <= 200 for s in (origin, destination))
            or mode not in ("walking", "driving", "transit", "bicycling")):
        return {"error": "Please repeat the places and travel mode."}
    origin, destination = origin.strip(), destination.strip()
    if origin.casefold() in {"here", "my location", "my current location", "current location", "यहाँ", "yahan"}:
        origin = ""
    if destination.casefold() in {"", "there", "somewhere", "another", "another place", "वहाँ"}:
        state.route = None
        return {"error": "Which destination?"}
    query = {"api": 1, "destination": destination, "travelmode": mode}
    if origin:
        query["origin"] = origin
    else:
        query["dir_action"] = "navigate"
    state.route = "https://www.google.com/maps/dir/?" + urlencode(query)
    label = f"{mode.capitalize()} directions from {origin or 'your current location'} to {destination}"
    await ws.send_json({"type": "directions", "url": state.route, "message": label})
    return {"message": label + ". Ask whether to open Maps."}
