import { telegramPanel } from './telegram.js';
import { routinePanel, localTime } from './routine.js';
import { Camera, Voice, MediaUplink } from './media.js';
import { icon, setupVisuals } from './visuals.js';
import { checkInPosition } from './location.js';

setupVisuals();
const $ = id => document.getElementById(id);
const examples = {
  en: ["What's in front of me?", "What does this say?", "Where is my water bottle?", "How many rupees can you see?"],
  hi: ['मेरे सामने क्या है?', 'इस पर क्या लिखा है?', 'मेरी पानी की बोतल कहाँ है?', 'कितने रुपये दिख रहे हैं?'],
  hinglish: ['Mere saamne kya kya hai?', 'Is par kya likha hai?', 'Meri water bottle kidhar hai?', 'Kitne rupees dikh rahe hain?']
};
let cues = true, cueUntil = 0, cueId = 0;
let ws = null, ready = false, opening = null, epoch = 0;
let uplink = null, voqalize = null, lastVoiceReply = '';
let micOn = false, micBusy = false, micPaused = false, thinking = false, speaking = false;
let camBusy = null, promptBusy = false, timer, frameTask, lastFrameAt = -Infinity, speechAt = 0;
let lastFrameGeneration = -1;
let messages = 0, entries = {}, motionTick = 0;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const telegram = telegramPanel(notice, () => endSession());
const updateRoutine = routinePanel(text => notice(text));
const bars = [...document.querySelectorAll('.wave b')];
const memoryDescription = $('memory-status').textContent;
const sessionOnlyDescription = 'Saved memory is unavailable. Follow-ups work within this live session.';
const supportKey = 'drishti-support-preferences';
let supportProfile = {name: '', favorites: ''};
try {
  const saved = JSON.parse(localStorage.getItem(supportKey) || '{}');
  $('support-enabled').checked = saved.enabled !== false;
  $('support-location').checked = saved.share_location === true;
  supportProfile = {name: saved.name || '', favorites: saved.favorites || ''};
} catch {
  $('support-enabled').checked = true;
}
function renderSupportProfile() {
  $('support-name-display').textContent = supportProfile.name || 'Not shared yet';
  $('support-favorites-display').textContent = supportProfile.favorites || 'Not shared yet';
  $('support-clear').hidden = !supportProfile.name && !supportProfile.favorites;
}
function supportPreferences() {
  return {local_time:localTime(new Date()), enabled: $('support-enabled').checked, share_location: $('support-location').checked, ...supportProfile};
}
function saveSupportPreferences(prefs = supportPreferences()) {
  try { localStorage.setItem(supportKey, JSON.stringify(prefs)); } catch { /* Session only. */ }
}
renderSupportProfile();
function updateSupportSettings() {
  $('support-location').disabled = !$('support-enabled').checked;
  const prefs = supportPreferences();
  saveSupportPreferences(prefs);
  control('support_preferences', prefs);
  $('location-status').textContent = '';
  if (prefs.enabled && prefs.share_location) readSupportLocation();
}
$('support-location').disabled = !$('support-enabled').checked;
$('support-enabled').addEventListener('change', updateSupportSettings);
$('support-location').addEventListener('change', updateSupportSettings);

const locationEnabled = () => $('support-enabled').checked && $('support-location').checked;
async function readSupportLocation() {
  $('location-status').textContent = 'Checking device location…';
  try {
    const {coords} = await checkInPosition(navigator.geolocation, window.isSecureContext);
    if (locationEnabled()) {
      $('location-status').textContent = 'Device location is available for check-ins.';
      return {latitude: coords.latitude, longitude: coords.longitude};
    }
  } catch (error) {
    if (locationEnabled()) $('location-status').textContent = error.message;
  }
  return null;
}
async function shareCheckInLocation(requestId) {
  const socket = ws;
  const location = locationEnabled() ? await readSupportLocation() : null;
  if (ws === socket) control('support_location', {request_id: requestId, location: locationEnabled() ? location : null});
}
$('support-clear').addEventListener('click', () => {
  supportProfile = {name: '', favorites: ''};
  renderSupportProfile();
  const prefs = supportPreferences();
  saveSupportPreferences(prefs);
  control('support_preferences', {...prefs, clear: true});
});
$('watch-stop').onclick = () => control('stop_watch');

function announce(text, audible = true, replay = false) {
  $('announcement').textContent = text;
  if (!audible || (!cues && !replay) || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const id = ++cueId;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = replay && $('language').value !== 'en' ? 'hi-IN' : 'en-IN';
  cueUntil = performance.now() + Math.min(6000, text.length * 68 + 400);
  utterance.onend = utterance.onerror = () => { if (id === cueId) cueUntil = 0; };
  window.speechSynthesis.speak(utterance);
}
function silenceCue() {
  ++cueId;
  window.speechSynthesis?.cancel();
  cueUntil = 0;
}
function notice(text, audible = true) {
  $('notice').querySelector('span').textContent = text;
  $('notice').hidden = false;
  announce(text, audible && !speaking);
}
function deviceError(error, device) {
  switch (error.name) {
    case 'NotAllowedError': case 'SecurityError': return device + ' access was denied. Allow access in your browser’s site settings, then try again.';
    case 'NotFoundError': case 'OverconstrainedError': return 'No suitable ' + device.toLowerCase() + ' was found. Check the device and try again.';
    case 'NotReadableError': return 'The ' + device.toLowerCase() + ' is busy. Close other apps using it and try again.';
    default: return error.message || (device + ' could not start.');
  }
}

const camera = new Camera($('camera'), { onEnded() {
  control('camera_off'); render(); notice('Camera disconnected. Connect it again or choose Start camera.');
}});
const voice = new Voice({
  onAudio(pcm, rms, speechBand) {
    if (micOn && performance.now() >= cueUntil) uplink?.sendAudio(pcm, rms, speechBand);
  },
  onLevel(level) {
    if (!micOn) return;
    const now = performance.now();
    if (level > .08 && now - speechAt > 500 && now - lastFrameAt > 500) captureFrame().catch(frameError);
    if (level > .08) speechAt = now;
    if (reducedMotion.matches || now - motionTick < 65) return;
    motionTick = now;
    for (let i=0; i<bars.length; i++) {
      bars[i].style.transform = 'scaleY(' + (.32 + Math.min(1.2,level*3.5)*(.5 + .5*Math.abs(Math.sin(now*.008+i*.6)))) + ')';
    }
  },
  onEnded() { micOn = false; micPaused = true; uplink?.endAudio(); render(); notice('Microphone disconnected. Tap the microphone to try again.'); },
  onPlayback(playing) {
    speaking = playing;
    if (playing) { silenceCue(); thinking = false; }
    render();
  }
});

function pill(id, label, active) {
  const element = $(id);
  element.lastChild.textContent = label;
  element.classList.toggle('active', active);
}
function render() {
  const live = !!camera.active, busy = !!camBusy;
  $('camera').hidden = !live;
  $('landscape').hidden = $('standby').hidden = live;
  $('preview').classList.toggle('live', live);
  $('resolution').textContent = live ? camera.size || 'LIVE' : 'STANDBY';
  $('feed-label').textContent = live ? (camera.facing === 'user' ? 'FRONT CAMERA' : camera.facing === 'environment' ? 'REAR CAMERA' : 'LIVE CAMERA') : 'CAMERA FEED';
  pill('camera-state', live ? 'Live' : busy ? 'Starting' : 'Offline', live);
  $('camera-toggle').disabled = busy;
  $('camera-toggle').querySelector('span').textContent = live ? 'Stop camera' : busy ? 'Starting camera…' : micPaused || micOn ? 'Start camera' : 'Start camera & voice';
  $('switch-camera').disabled = !live || busy;
  let state = 'Idle', title = 'Hands-free voice', hint = live ? 'Tap the microphone to retry voice.' : 'Start the camera to talk with Drishti.';
  if ((opening || micBusy) && !micOn && !speaking) {
    state = 'Starting'; title = 'Getting ready'; hint = 'Connecting your assistant…';
  } else if (speaking) {
    state = 'Speaking'; title = 'Drishti is speaking'; hint = micOn ? 'Speak at any time to interrupt.' : 'Tap the microphone to join in.';
  } else if (thinking) {
    state = 'Thinking'; title = 'Thinking'; hint = 'Drishti is preparing an answer.';
  } else if (micOn) {
    state = 'Listening'; title = 'Listening'; hint = 'Ask your question, then pause for an answer.';
  } else if (ready) {
    state = 'Ready'; title = 'Microphone paused'; hint = 'Tap the microphone to speak.';
  }
  pill('assistant-state', state, ready);
  if ($('voice-label').textContent !== title) {
    $('voice-label').textContent = title;
    if (ready) announce(title, false);
  }
  $('voice-hint').textContent = (ready ? (voqalize ? 'Voqalize · ' : 'Gemini Live · ') : '') + hint;
  $('engine').disabled = !!(ready || opening || micBusy || promptBusy);
  $('language').disabled = !!voqalize;
  $('mic').disabled = micBusy || promptBusy;
  $('mic').setAttribute('aria-label', micOn ? 'Pause microphone' : 'Start listening');
  if ($('mic').getAttribute('aria-pressed') !== String(micOn)) {
    $('mic').setAttribute('aria-pressed', String(micOn));
    $('mic').innerHTML = icon(micOn ? 'pause' : 'mic');
  }
  document.querySelector('.voice-panel').classList.toggle('engaged', ready);
  document.querySelector('.voice-panel').classList.toggle('speaking', speaking);
  if (!micOn) bars.forEach(b => b.style.transform = '');
  $('repeat').disabled = (voqalize ? !lastVoiceReply || !window.speechSynthesis : !voice.hasResponse) || thinking || speaking;
  $('stop').disabled = !(live || busy || ready || opening || micBusy || promptBusy);
  document.querySelectorAll('.prompt').forEach(b => b.disabled = promptBusy || micBusy);
}

async function useCamera(operation) {
  if (camBusy) return camBusy;
  const task = operation === 'switch' ? camera.switchCamera() : camera.start();
  camBusy = task;
  render();
  try { await task; }
  finally { if (camBusy === task) camBusy = null; render(); }
}
function control(type, extra = {}) {
  if (ready && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({type,...extra}));
}
function captureFrame() {
  if (frameTask) return frameTask;
  if (!camera.active || !uplink?.canSendFrame()) return Promise.resolve(false);
  const stream = uplink, generation = camera.generation;
  const capturedAt = performance.now();
  const task = camera.frame(performance.now() < stream.compactUntil).then(async frame => {
    if (!frame) return false;
    const bytes = await frame.arrayBuffer();
    if (uplink !== stream || camera.generation !== generation || !stream.sendFrame(bytes)) return false;
    lastFrameAt = capturedAt;
    lastFrameGeneration = generation;
    return true;
  }).finally(() => { if (frameTask === task) frameTask = null; });
  frameTask = task;
  return task;
}
function frameError(error) {
  if (error.name === 'AbortError') return;
  camera.stop(); control('camera_off'); render(); notice(deviceError(error,'Camera'));
}
function transcript(role, text) {
  const log = $('transcript');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 36;
  if (!entries[role]) {
    log.querySelector('.empty')?.remove();
    const entry = document.createElement('div'), who = document.createElement('b'), body = document.createElement('p');
    entry.className = 'entry';
    who.textContent = role === 'user' ? 'You' : 'Drishti';
    body.lang = $('language').value === 'en' ? 'en' : 'hi';
    entry.append(who,body); log.append(entry);
    entries[role] = body;
    ++messages;
    $('turn-count').textContent = messages + (messages === 1 ? ' message' : ' messages');
    if (log.children.length > 200) log.firstElementChild.remove();
  }
  entries[role].append(document.createTextNode(text));
  if (nearBottom) log.scrollTop = log.scrollHeight;
}
$('dismiss-map').onclick = () => { $('route').hidden = true; };
function receive(message) {
  switch (message.type) {
    case 'telegram_call':
      control('action_result', {id:message.id, result:telegram.request(message.args.name)});
      break;
    case 'routine':
      control('action_result', {id:message.id, result:{...updateRoutine(message.args), localTime:localTime(new Date())}});
      break;
    case 'directions':
      $('route-label').textContent = message.message;
      $('map-link').href = message.url;
      $('route').hidden = false;
      announce(message.message + '. Say Open Maps or select Open directions.', !speaking && !voqalize);
      break;
    case 'open_map':
      if (!$('route').hidden && $('map-link').href === message.url) {
        $('map-link').click();
        notice('If Maps did not open, select Open directions.');
      }
      break;
    case 'transcript':
      if (message.role !== 'user' && message.role !== 'assistant') break;
      transcript(message.role,message.text);
      thinking = !speaking; break;
    case 'interrupted': voice.interrupt(); thinking = false; entries = {}; break;
    case 'turn_complete':
      if (voqalize) lastVoiceReply = entries.assistant?.textContent || '';
      telegram.hear(entries.user?.textContent || '');
      voice.finishTurn(); thinking = false; entries = {}; break;
    case 'watch_state':
      $('watch-bar').hidden = !message.condition;
      $('watch-label').textContent = message.condition ? 'Watching every ' + message.interval_seconds + 's for ' + message.condition : '';
      announce(message.condition ? $('watch-label').textContent : 'Camera watch stopped.', false);
      break;
    case 'watch_alert': notice(message.text, !!voqalize); break;
    case 'request_support_location': shareCheckInLocation(message.request_id); break;
    case 'support_profile':
      supportProfile = {name: message.name || '', favorites: message.favorites || ''};
      renderSupportProfile();
      saveSupportPreferences();
      break;
    case 'support_status':
      $('support-mail-status').textContent = message.message;
      notice(message.message); break;
    case 'notice':
      if (message.memory_available === false) $('memory-status').textContent = sessionOnlyDescription;
      notice(message.message); break;
    case 'error': endSession(false); notice(message.message); break;
  }
  render();
}
const cancelled = () => new DOMException('Session ended.', 'AbortError');
function requestAccess() {
  if (!$('access').open) $('access').showModal();
}
$('access-form').onsubmit = async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  $('access-error').textContent = '';
  try {
    const response = await fetch('/api/access', {
      method:'POST', headers:{Authorization:'Bearer ' + $('access-code').value.trim()},
      signal:AbortSignal.timeout(30000)
    });
    if (!response.ok) {
      $('access-error').textContent = response.status === 401 ? 'Check the access code and try again.' : 'Server unavailable. Try again.';
      $('access-code').select();
      return;
    }
    $('access-code').value = '';
    $('access').close();
  } catch {
    $('access-error').textContent = 'Could not connect. Please try again.';
  } finally {
    button.disabled = false;
  }
};
if (location.hostname.endsWith('.vercel.app')) {
  fetch('/api/status',{cache:'no-store'}).then(response => {
    if (response.status === 401) requestAccess();
  }).catch(() => {});
}
async function connect(session, fallback = false) {
  const response = await fetch('/api/status',{cache:'no-store',signal:AbortSignal.timeout(30000)});
  if (session !== epoch) throw cancelled();
  if (response.status === 401) {
    requestAccess();
    throw new Error('Enter the access code, then start again.');
  }
  if (!response.ok) throw new Error('The assistant server is unavailable. Try again shortly.');
  const status = await response.json();
  if (session !== epoch) throw cancelled();
  if (!status.configured) throw new Error('The assistant needs a Gemini API key. Set GEMINI_API_KEY in the server’s .env file and restart the server. Camera preview is available.');
  const url = new URL('/ws/live',location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('language',$('language').value);
  url.searchParams.set('frame_ack','1');
  if (!fallback && status.voqalize && $('engine').value === 'auto') url.searchParams.set('voqalize','1');
  const socket = new WebSocket(url);
  ws = socket; socket.binaryType = 'arraybuffer';
  await new Promise((resolve,reject) => {
    const timeout = setTimeout(() => { reject(new Error('The connection timed out. Check the network and try again.')); socket.close(); },35000);
    const fail = error => { clearTimeout(timeout); reject(error); };
    socket.onmessage = async event => {
      if (ws !== socket) return;
      if (event.data instanceof ArrayBuffer) { voice.play(event.data); return; }
      const msg = JSON.parse(event.data);
      if (msg.type === 'ready') {
        if (msg.voice_params) {
          try {
            const {createVoice} = await import('./voice-client.js');
            if (ws !== socket) throw cancelled();
            voqalize = createVoice({
              enableMic:!micPaused && !promptBusy,
              playing(value) {
                if (ws !== socket) return;
                speaking = value;
                if (value) { thinking = false; silenceCue(); }
                render();
              },
              disconnected() {
                if (ws !== socket) return;
                if (!ready) fail(new Error('Voqalize could not connect. Try Gemini Live.'));
                else { endSession(false); notice('Voqalize disconnected. Start listening to reconnect.'); }
              }
            });
            await voqalize.connect(msg.voice_params);
            if (ws !== socket) throw cancelled();
          } catch {
            fail(new Error('Voqalize could not start. Check microphone access or select Gemini Live.'));
            return;
          }
        }
        clearTimeout(timeout); ready = true;
        if ('support_name' in msg || 'support_favorites' in msg) {
          supportProfile = {
            name: msg.support_name || supportProfile.name || '',
            favorites: msg.support_favorites || supportProfile.favorites || '',
          };
          renderSupportProfile();
          saveSupportPreferences();
        }
        if ('support_mail_configured' in msg) {
          $('support-mail-status').textContent = msg.support_mail_configured ? '' : 'Configure SMTP and SUPPORT_RECIPIENTS on this server to enable check-ins.';
          control('support_preferences', supportPreferences());
        }
        $('memory-status').textContent = msg.memory_available === false
          ? sessionOnlyDescription
          : memoryDescription;
        uplink = new MediaUplink(socket, msg.frame_ack === true, paused => {
          notice(paused ? 'Audio upload paused while the connection catches up.'
            : 'Connection recovered. Please repeat any missed speech.', false);
        });
        clearInterval(timer);
        timer = setInterval(() => captureFrame().catch(frameError),1050);
        captureFrame().catch(frameError); resolve(); render();
      } else if (msg.type === 'frame_ack') {
        if (uplink) uplink.framePending = false;
      } else if (msg.type === 'error' && !ready) {
        fail(new Error(msg.message));
      } else receive(msg);
    };
    socket.onerror = () => fail(new Error('Could not connect to the assistant. Check the network and try again.'));
    socket.onclose = () => {
      fail(ws === socket ? new Error('The assistant connection closed. Start listening to reconnect.') : cancelled());
      if (ws !== socket || !ready) return;
      endSession(false); notice('Connection lost. Tap the microphone to start a new conversation.');
    };
  }).catch(async error => {
    if (session !== epoch || !url.searchParams.has('voqalize')) throw error;
    ws = null;
    socket.close();
    const previous = voqalize;
    voqalize = null;
    if (previous) await previous.close().catch(() => {});
    if (session !== epoch) throw cancelled();
    notice('Voqalize is unavailable. Connecting with Gemini Live.', false);
    return connect(session, true);
  });
}
function ensureSession() {
  if (ready) return Promise.resolve();
  if (opening) return opening;
  const task = connect(epoch).finally(() => { if (opening === task) opening = null; render(); });
  opening = task; render(); return task;
}
function endSession(releaseCamera = true) {
  voqalize?.close().catch(() => {}); voqalize = null;
  lastVoiceReply = '';
  telegram.clear();
  $('route').hidden = true;
  $('watch-bar').hidden = true;
  ++epoch;
  ready = false; micOn = false; micBusy = false; micPaused = false; promptBusy = false; thinking = false; speaking = false;
  opening = null; uplink = null; entries = {}; clearInterval(timer); frameTask = null; lastFrameAt = -Infinity;
  const socket = ws; ws = null;
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:'stop'}));
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
  silenceCue(); voice.close().catch(() => {});
  if (releaseCamera) { camera.stop(); camBusy = null; }
  render();
}

$('camera-toggle').onclick = async () => {
  $('notice').hidden = true;
  if (camera.active) { camera.stop(); control('camera_off'); render(); announce('Camera stopped.'); return; }
  const autoListen = !micPaused && !micOn && !micBusy;
  const session = epoch;
  const cameraReady = useCamera('start').then(() => {
    if (session !== epoch) return false;
    captureFrame().catch(frameError);
    if (!autoListen) announce('Camera started.');
    return true;
  }, e => {
    if (session === epoch && e.name !== 'AbortError') notice(deviceError(e,'Camera'));
    return false;
  });
  if (autoListen) await startListening(cameraReady);
  else await cameraReady;
};
$('switch-camera').onclick = async () => {
  control('camera_off'); $('notice').hidden = true;
  try { await useCamera('switch'); await captureFrame(); announce('Camera switched.'); }
  catch (e) { if (e.name !== 'AbortError') notice(deviceError(e,'Camera')); }
};
async function startListening(cameraReady = true) {
  if (micBusy || micOn) return;
  const session = epoch;
  micBusy = true; $('notice').hidden = true; silenceCue(); render();
  try {
    // Unlock playback during the start gesture, even if camera permission is still pending.
    const [canStart] = await Promise.all([cameraReady, voice.unlock()]);
    if (session !== epoch) return;
    if (!canStart) {
      if (!ready) await voice.close();
      return;
    }
    await ensureSession();
    if (session !== epoch) throw cancelled();
    if (voqalize) voqalize.mute(false);
    else await voice.startMic();
    if (session !== epoch) throw cancelled();
    micOn = true;
    if (!voqalize && !speaking && !thinking) announce('Listening.');
  } catch (e) {
    if (session === epoch && e.name !== 'AbortError') {
      if (!ready) endSession(false);
      micPaused = true;
      notice(deviceError(e,'Microphone'));
    }
  } finally { if (session === epoch) micBusy = false; render(); }
}
$('mic').onclick = async () => {
  if (micBusy) return;
  if (micOn) {
    micPaused = true; micOn = false;
    if (voqalize) voqalize.mute(true);
    else { voice.stopMic(); uplink?.endAudio(); }
    render(); announce('Microphone paused.');
  } else {
    micPaused = false; await startListening();
  }
};
$('stop').onclick = () => { endSession(); $('notice').hidden = true; announce('Assistant stopped. Camera and microphone are off.'); };
$('repeat').onclick = async () => {
  if (voqalize) announce(lastVoiceReply, true, true);
  else { await voice.unlock(); voice.repeat(); }
};
$('sound').onclick = () => {
  cues = !cues; silenceCue(); $('sound').setAttribute('aria-pressed',String(cues));
  $('sound').innerHTML = icon(cues?'volume':'mute') + '<span>Voice cues ' + (cues?'on':'off') + '</span>';
  announce(cues?'Voice cues on.':'Voice cues off.');
};
const prompts = [...document.querySelectorAll('.prompt')];
$('language').onchange = () => {
  const lang = $('language').value; control('language',{language:lang});
  prompts.forEach((button,i) => button.querySelector('small').textContent = '“'+examples[lang][i]+'”');
  announce('Conversation language changed to '+$('language').selectedOptions[0].textContent+'.');
};
prompts.forEach((button,i) => { button.onclick = async () => {
  if (promptBusy) return;
  const session = epoch;
  promptBusy = true; silenceCue(); $('notice').hidden = true; render();
  try {
    await voice.unlock(); await ensureSession();
    if (session !== epoch) throw cancelled();
    if (!camera.active) await useCamera('start');
    if (session !== epoch) throw cancelled();
    // A prompt can coincide with an in-flight periodic image. Give the relay
    // time to drain, but never submit a visual question against an old view.
    const deadline = performance.now() + 2500;
    while (true) {
      await captureFrame();
      if (session !== epoch) throw cancelled();
      if (camera.active && lastFrameGeneration === camera.generation && performance.now() - lastFrameAt < 1200) break;
      if (!camera.active || performance.now() >= deadline) {
        notice('A fresh camera image is unavailable. Keep the camera steady and try the prompt again.');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
      if (session !== epoch) throw cancelled();
    }
    voice.interrupt(); entries = {};
    const text = examples[$('language').value][i];
    thinking = true;
    if (voqalize) await voqalize.prompt(text);
    else control('prompt',{text});
    if (!micPaused && !micOn) await startListening();
  } catch (e) {
    if (session === epoch && e.name !== 'AbortError') {
      if (!ready) endSession(false);
      notice(deviceError(e,'Camera'));
    }
  } finally { if (session === epoch) promptBusy = false; render(); }
}; });
$('notice').querySelector('button').onclick = () => { $('notice').hidden = true; };
$('help').onclick = () => $('help-dialog').showModal();
$('close-help').onclick = () => $('help-dialog').close();
const preview = $('preview');
function expanded() {
  const active = !!document.fullscreenElement || preview.classList.contains('expanded');
  $('expand').setAttribute('aria-label',active?'Exit expanded camera view':'Expand camera view');
}
$('expand').onclick = async () => {
  if (document.fullscreenElement) await document.exitFullscreen();
  else if (preview.requestFullscreen && !preview.classList.contains('expanded')) {
    try { await preview.requestFullscreen(); } catch { preview.classList.add('expanded'); }
  } else preview.classList.toggle('expanded');
  expanded();
};
document.addEventListener('fullscreenchange',expanded);
document.addEventListener('keydown',e => { if (e.key === 'Escape') { preview.classList.remove('expanded'); expanded(); } });
window.addEventListener('pagehide',() => endSession());
render();
