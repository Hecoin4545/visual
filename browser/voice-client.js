import { PipecatClient } from '@pipecat-ai/client-js';
import { createVoqalizeTransport } from '@voqalize/client-transport';
import { attachStage } from '@voqalize/stage';

export function createVoice({playing, disconnected, enableMic}) {
  let closed = false;
  const client = new PipecatClient({
    transport:createVoqalizeTransport(), enableMic, enableCam:false,
    callbacks:{
      onDisconnected:() => { if (!closed) disconnected(); },
      onBotStartedSpeaking:() => playing(true),
      onBotStoppedSpeaking:() => playing(false)
    }
  });
  const stage = attachStage(client, {
    onMove:() => {},
    onSiteCommand(command, payload) {
      if (command !== 'show_panel') return;
      const panel = [...document.querySelectorAll('[data-stage-id]')].find(el => el.dataset.stageId === payload?.panel);
      if (!panel) return;
      if (panel.tagName === 'DETAILS') panel.open = true;
      panel.scrollIntoView({block:'nearest'});
    }
  });
  return {
    async connect(params) {
      const request = params.webrtc_request_params;
      await client.connect({...params, webrtc_request_params:{...request,headers:new Headers(request.headers)}});
      if (!closed) stage.hello();
    },
    mute:muted => client.enableMic(!muted),
    prompt:text => client.sendText(text),
    async close() {
      closed = true;
      stage.detach();
      try { client.disconnectBot(); } finally { await client.disconnect(); }
    }
  };
}
