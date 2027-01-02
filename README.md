# Drishti AI

Drishti is a voice-first camera assistant for blind and low-vision users. Select English, Hindi or Hinglish and choose **Start camera & voice**. After the greeting or “Listening” cue, ask about the scene, an object’s position or a piece of text. Drishti detects speech automatically and keeps listening for follow-ups and interruptions.

## Run locally

Use Python 3.12–3.13, a browser with MediaDevices and AudioWorklet support, and a Gemini Developer API key with access to the Live API. Obtain a key through [Google AI Studio](https://aistudio.google.com/apikey).

**Windows PowerShell** — from the project directory, run:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
```

**macOS or Linux**

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
cp .env.example .env
```

Create the copy on first setup only. Set `GEMINI_API_KEY` in `.env`. Existing process environment variables take precedence. The application reads the file when the server starts.

```dotenv
GEMINI_API_KEY=your_key_here
GEMINI_LIVE_MODEL=gemini-3.8-live
SARVAM_API_KEY=
```

Start FastAPI on Windows:

```powershell
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --ws-max-size 1048576
```

On macOS or Linux:

```bash
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --ws-max-size 1048576
```

Open [Drishti on localhost](http://localhost:8000). The local camera preview works before you configure a key. The microphone and quick prompts require the live service. Press Ctrl+C in the server terminal to shut it down.

## Access code

Set `DRISHTI_ACCESS_CODE` to a long, random value in the server environment and restart Drishti to require a code for status and live sessions. Leave it empty for local use without a code. When `VERCEL` is set, these services stay locked until a code is configured. The page itself remains public.

Use HTTPS for hosted sessions. Enter the code when prompted, then start the assistant again. The browser keeps the access cookie for one day. Changing the server code invalidates existing access cookies. On Vercel, memory defaults to a temporary SQLite file in `/tmp` and may disappear between sessions.

## Voqalize voice service

The default **Voqalize if available** setting uses the self-hosted Drishti agent. To configure a new installation, create a self-hosted agent with [Cortex credentials](https://docs.voqalize.com/build/quickstart), then set VOQALIZE_AGENT_ID, VOQALIZE_AGENT_SECRET and VOQALIZE_CORTEX_URL in the private .env. The workspace must have session credits. Build the browser client with Node 22.12+ before starting Uvicorn.

~~~bash
npm ci
npm run build
~~~

Start a single Uvicorn worker using the command above. It starts the Python brain and connects to Cortex. One process owns each browser socket and its associated voice session. Do not run multiple copies of the same relay agent. Choose the language before starting. English uses English speech, while Hindi and Hinglish use Hindi speech. If Voqalize is unconfigured or startup fails, the app uses Gemini Live. You can also choose Gemini Live directly.

- Voqalize handles WebRTC microphone input, transcription, interruption, speech playback, quick prompt turns and Stage panel actions. The backend requests recording off and binds each call to a temporary server-generated reference. Voqalize processes speech and turn text. Protect the server behind access controls for any nonlocal deployment.
- The agent handles direct check-ins and explicit routes, and uses Gemini for natural-language tool selection and vision. The same tools handle contacts, routines, check-ins, currency and navigation in both modes. The Gemini text and image model defaults to DRISHTI_WATCH_MODEL. Override the conversational model with DRISHTI_VOICE_MODEL. The Voqalize WebRTC connection carries no camera stream. A recent JPEG goes to Gemini with each visual-enabled turn, and camera watches make additional requests.
- Drishti stores reminder schedules and Telegram contacts in browser storage. Spoken details may also appear in text history. Browser speech handles local alerts. Repeat uses browser speech for the last Voqalize reply and original audio in Gemini Live mode.

## Use the assistant

1. Choose **Start camera & voice** and allow camera and microphone access when prompted. Drishti requests the rear lens by default. **Switch camera** selects another lens when available.
2. Once Drishti is listening, speak naturally. With Hinglish selected, try “Mere saamne kya kya hai?” and follow with “Meri notebook kidhar hai?”
3. Speak while Drishti is answering to interrupt. Tap the microphone to pause or resume. Camera controls and quick prompts respect a manual pause. A quick prompt can also start a hands-free session and works if microphone access is declined.
4. Use **Repeat response** to replay the last completed spoken answer. **Voice cues** controls spoken interface announcements separately from Gemini’s voice. Status updates are available to screen readers.
5. **Stop camera** releases the camera while voice continues. **Stop assistant** releases both devices, closes the session and clears replay audio. You can come back in the same browser and ask “What did you say about my notebook last time?”

## Support check-ins

On a personal server, set SUPPORT_RECIPIENTS to a comma-separated list of trusted email addresses in .env. Every browser on this installation uses that list. Only grant access to the intended user. Recipients are hidden from one another. Automatic emails are enabled by default in **Support emails**. Turn them off there at any time. Say “My favorite things are cricket, tea and music” to add items. Saying “I feel low” or “please help me” requests a check-in even without a saved name. Drishti also listens for other expressions of distress during conversation.

To enable delivery, set `SMTP_HOST`, `SMTP_FROM`, `SMTP_USER` and `SMTP_PASSWORD` in the server's private `.env`. Use the sender address and credentials authorized by your mail provider. The defaults are STARTTLS on port 587. For implicit TLS, set `SMTP_SECURITY=ssl` and `SMTP_PORT=465`. Restart Uvicorn after editing the settings.

The email includes the shared name and favorites in HTML and plain text. To share a location snapshot, select **Include my current location in each check-in email** under **Support emails** and allow browser location access when prompted. Use HTTPS or localhost. Turning on sharing checks browser access immediately. For each eligible check-in Drishti requests a device fix at most 30 seconds old, retries with approximate positioning if high accuracy fails, and includes coordinates and a Google Maps link when available. If access is denied or the request times out, the email still goes out. Coordinates are used for the email only and are not saved in conversation memory or browser storage. A direct spoken plea such as "help", "please help me", or "madad karo" queues the same check-in even without a saved name. Detected profile details are saved in SQLite and browser storage. The service uses SQLite to suppress duplicate attempts from the same browser for 30 minutes, including after a reconnect. A definite rejection can be retried after a minute. The interface distinguishes mail-server acceptance from failure or uncertain delivery. A recipient may not read the message immediately.

## Telegram calls

1. Sign in to [Telegram Web K](https://web.telegram.org/k/) on desktop. Open a private chat and copy its URL ending in # followed by a positive numeric ID.
2. In **Telegram contacts**, save that URL and a unique spoken name. Contacts live in browser storage. Say “Call Mum” and then “Confirm call” within one minute. “Cancel call” cancels. The assistant releases its microphone and camera for Telegram.
3. To press Call automatically, load the **telegram-extension** folder as an unpacked extension in Chrome or Edge developer mode. The extension accepts call requests from the home pages at `http://localhost:8000/`, `http://127.0.0.1:8000/` and `https://drishti-ai-het.vercel.app/`. Enable it only if you trust these sites. Reload Drishti and keep Telegram Web K in English. The extension opens a new tab and checks the chat URL and header ID before pressing the visible voice call button. Telegram may require microphone permission or further confirmation. If Telegram changes its interface or the check fails, select Call yourself.
4. Without the companion, or with a saved @username, use the chat handoff and select Call in Telegram. If pop-ups are blocked, choose **Open Telegram**.

## Daily routine

Use voice to add, list or remove reminders. Try “Remind me about my dentist appointment tomorrow at 2 PM”, “Remember Anita’s birthday on 10 May”, “Remind me to take my keys when I leave” and “I’m leaving home”. Birthdays repeat yearly with a heads-up within 24 hours. Reporting an activity at similar times on three different days prompts an offer of a daily reminder ten minutes earlier. Confirm to schedule it. Clear observations with **Clear routine learning**.

Schedules and up to 90 observations live in browser storage. Voice commands also enter conversation history. Leave the page open for speech and optional notifications. Suspended tabs catch up on resume. Use an independent alarm for time-critical events.

## Directions

Say “I want to go from Ahmedabad to Gandhinagar by transit” or “Walk to the nearest pharmacy”. Check the spoken route and say “Open Maps”. If the browser blocks the new tab, select **Open directions**. Walking is the default. Maps resolves addresses and can use device location when you omit the departure point. Camera landmark tracking remains separate.

## Indian banknotes

Place notes flat, apart and entirely inside the camera view. Ask “How many rupees can you see?” or choose **Count Indian notes**. A separate image request identifies visible denominations. Python sums clear notes from one image, excluding uncertain entries. Check the result independently before a transaction. This feature cannot authenticate notes.

## Camera watches

With the camera running, say **“Let me know when someone appears at the door.”** Point the camera at the doorway and keep the page open. Drishti checks a fresh frame about every five seconds by default. You can specify a different interval in your request. A visible match produces a spoken announcement even while you are quiet. Two clearly absent checks rearm the alert for the next appearance. Stopping or switching the camera ends the watch. You can also say **“stop watching”** or choose **Stop watch**.

Checks use a separate image request to `DRISHTI_WATCH_MODEL` while the watch is active. These requests use Gemini quota. Events outside the view or between checks can be missed. The app does not archive the snapshots. [Watch model specifications](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite)

## Conversation memory

Drishti saves the text it receives from Gemini’s microphone transcription, questions submitted with quick prompts, and Drishti’s transcribed answers. Each message has a speaker and a UTC timestamp. Interrupted answers and unfinished transcripts are marked. Speech that the provider fails to transcribe cannot be recovered from memory.

Python creates a SQLite database at `data/drishti.sqlite3` on the first live session. Set `DRISHTI_MEMORY_DB` to choose another writable file, or a path on a persistent volume for a hosted deployment. The database retains full message text. A new session starts with excerpts from the 12 latest messages. For earlier topics Gemini can search saved text and retrieve matching excerpts with their neighboring replies. The model is instructed to distinguish remembered descriptions from the current camera view.

An HTTP-only cookie ties history to the browser profile. People sharing one profile share its memory. Other profiles or devices have separate histories. Clearing cookies loses the link to the stored text. The database stays on the server until the operator removes it. The visible transcript shows the current page's conversations.

## How Gemini Live mode works

- The browser previews the camera at the device’s frame rate and samples fresh JPEGs roughly once per second during a live session. Speech onset and quick prompts request a recent frame. Camera shutdown, stale frames and switching invalidate the previous view. The server checks image dimensions, strips metadata with Pillow and estimates darkness and low detail with OpenCV.
- A browser AudioWorklet converts microphone samples to mono 16 kHz PCM16LE in 40 ms chunks. The browser requests echo cancellation, noise suppression and automatic gain control. After detected speech and about 0.76 seconds of quiet, the browser signals the end of the utterance through the FastAPI bridge. The microphone and WebSocket stay open through the answer and the next question. Gemini's own voice activity detection also receives the continuous audio.
- The Google GenAI SDK opens a Gemini Live session using API version `v1beta`. The configured model accepts text, image and audio input, supports automatic activity detection and returns native 24 kHz PCM speech. Drishti enables input/output transcription, conversation context compression and session renewal. A server interruption event immediately discards queued playback. [Model specifications](https://aistudio.google.com/docs/models/gemini-3.8-live) · [Live API capabilities](https://aistudio.google.com/docs/live-api/capabilities)
- Leave `SARVAM_API_KEY` empty to use Gemini alone. With a Sarvam key, a completed Hindi or Hinglish turn containing a transcript but no native audio can use `bulbul:v3` for speech. Only the assistant’s answer text is sent to Sarvam. Gemini still handles the visual question and conversation. [Sarvam speech synthesis](https://docs.sarvam.ai/api-reference/text-to-speech/convert)

## Privacy and visual guidance

Camera frames and replay audio stay in memory. Gemini receives the live media during an assistant session and the saved text excerpts used for recall. Server-side SQLite stores conversation text in plaintext, so keep the database outside public asset directories and restrict filesystem access to the service and its operator. Provider handling and retention depend on the service and account. [Gemini API terms](https://ai.google.dev/gemini-api/terms)

The model is instructed to describe visible evidence, acknowledge uncertainty, quote legible text and suggest moving the camera when framing or focus is poor. A single camera view can miss obstacles, moving traffic and text. Descriptions may be wrong. Drishti cannot establish safe walking distances, clear a route or decide when to cross a road.

## Phone access and troubleshooting

| Symptom | What to check |
| --- | --- |
| Camera or microphone unavailable on a phone | Use a trusted HTTPS origin. A plain HTTP LAN address generally cannot request devices. Serve the FastAPI application behind an HTTPS reverse proxy that forwards WebSocket upgrades, preserves the original Host header and supplies the HTTPS scheme to Uvicorn through trusted proxy headers. |
| Permission denied or device busy | Allow camera or microphone access in browser and OS settings, close other apps using the device and retry. Camera and microphone permissions are independent. |
| No second camera | Keep using the current lens or connect another camera. The browser exposes the cameras the OS permits. |
| Missing key, quota or model error | Check the server’s environment, key restrictions, model access and quota, then restart. `GET /api/status` reports key presence and the selected model. A successful Live handshake confirms account-level access. |
| Echo or false interruptions | Use headphones or lower speaker volume. Echo cancellation performance depends on browser, room and hardware. |
| Connection lost | Check connectivity and tap the microphone again. A fresh browser connection starts a new Gemini session. Camera preview can continue while disconnected. |
| Audio upload paused | Keep the session open. Drishti skips camera updates first and resumes media automatically when the upload queue drains. If speech was missed during the pause, repeat it after the recovery notification. |
| Text is hard to read | Hold the camera steady, move the camera closer and improve the lighting. Ask for the clearly readable section. |

The included launch command binds to loopback for personal use. For deployment, use a host that supports a long-running Python ASGI process and outbound WebSockets. Restrict access at your hosting boundary when using a shared billing key.

## Project layout

```text
app/main.py             FastAPI routes, browser origin checks and error handling
app/live.py             Gemini Live, shared tools and browser controls
app/voqalize.py         Voqalize Cortex brain, speech and panel actions
browser/voice-client.js WebRTC client and Stage integration
static/routine.js       Local reminders, alerts and routine learning
app/currency.py         Indian banknote recognition and subtotals
app/directions.py       Spoken routes and Google Maps handoff
telegram-extension/     Optional Telegram Web K dialer
app/memory.py           Browser-scoped SQLite transcript storage and retrieval
app/vision.py           JPEG validation, resizing and image quality signals
app/sarvam.py           Optional transcript-to-speech fallback
static/index.html       Accessible, responsive workspace
static/styles.css       Layout, contrast, focus and reduced-motion styles
static/app.js           Controls, session lifecycle and transcripts
static/media.js         Browser device capture, PCM playback and replay
static/pcm-worklet.js   Streaming microphone resampler
static/visuals.js       Interface icons and idle viewfinder illustration
tests/                  Backend bridge and browser media regression tests
```

## Verification

From the project directory, using the virtual environment’s Python:

```bash
python -m unittest discover -s tests -p "test_*.py" -v
```

The Python tests use a simulated Gemini session through FastAPI’s WebSocket test client. They cover mixed transcript/audio events, fresh and absent camera frames, interruptions, fallback speech, malformed input, cross-origin requests and missing credentials.

With Node.js 22.12 or newer, run the media tests:

```bash
node --test tests/media.test.mjs
```

Use npm test for all browser unit tests. Node also builds the Voqalize browser client. With the local server running on port 8000 and Chrome installed, run node tests/browser-smoke.mjs to exercise the mobile layout and simulated browser actions. To verify real provider and device behavior, use the configured app with a camera and headphones. Read a known label aloud, move it to the opposite side of the image, ask a follow-up and interrupt the answer. Check both Hindi and Hinglish with the language control. These steps exercise model accuracy and acoustic echo handling beyond the simulated tests.
