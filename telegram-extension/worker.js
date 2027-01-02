// Runs in an isolated world only in the newly created Telegram tab.
async function callPeer(id) {
  for (let attempt=0; attempt<80; attempt++) {
    if (location.href !== 'https://web.telegram.org/k/#' + id) return false;
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const headers = [...document.querySelectorAll('.topbar:not(.hide)')].filter(visible);
    if (headers.length === 1) {
      const header = headers[0];
      const avatars = header.querySelectorAll('.person-avatar[data-peer-id]');
      const buttons = [...header.querySelectorAll('.chat-utils button[aria-label="Call"], .chat-utils button.tgico-phone')].filter(visible);
      if (avatars.length === 1 && avatars[0].dataset.peerId === id && buttons.length === 1 && !buttons[0].disabled) {
        buttons[0].click();
        return true;
      }
    }
    await new Promise(resolve => setTimeout(resolve,250));
  }
  return false;
}

async function startCall(target) {
  const url = 'https://web.telegram.org/k/#' + target;
  const tab = await chrome.tabs.create({url});
  for (let i=0; i<60; i++) {
    await new Promise(resolve => setTimeout(resolve,250));
    const current = await chrome.tabs.get(tab.id);
    if (current.status !== 'complete') continue;
    if (current.url !== url) return false;
    const [answer] = await chrome.scripting.executeScript({
      target:{tabId:tab.id}, func:callPeer, args:[target]
    });
    return answer?.result === true;
  }
  return false;
}

chrome.runtime.onMessage.addListener(({target},sender,respond) => {
  const trusted = sender.url === 'https://drishti-ai-het.vercel.app/' ||
    /^http:\/\/(?:localhost|127\.0\.0\.1):8000\/$/.test(sender.url);
  if (!trusted ||
      sender.frameId !== 0 || typeof target !== 'string' || !/^[1-9]\d{0,15}$/.test(target)) return false;
  startCall(target).then(respond, () => respond(false));
  return true;
});
