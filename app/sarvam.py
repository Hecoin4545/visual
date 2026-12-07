"""Optional, transient speech synthesis for a transcript-only response."""

import base64
import wave
from io import BytesIO

import httpx


async def synthesize(text: str, api_key: str) -> bytes:
    if not 1 <= len(text) <= 2500:
        raise ValueError("Response exceeds Sarvam's speech synthesis limit.")
    async with httpx.AsyncClient(timeout=10) as client:
        response = await client.post(
            "https://api.sarvam.ai/text-to-speech",
            headers={"api-subscription-key": api_key},
            json={
                "model": "bulbul:v3", "language_code": "hi-IN", "text": text,
                "speech_sample_rate": 24000, "output_audio_codec": "wav",
            },
        )
        response.raise_for_status()
        encoded = response.json()["audios"][0]
    if len(encoded) > 12_000_000:
        raise ValueError("Synthesized audio exceeds the playback limit.")
    with wave.open(BytesIO(base64.b64decode(encoded, validate=True))) as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 24000):
            raise ValueError("Unexpected audio format returned by Sarvam.")
        return audio.readframes(audio.getnframes())
