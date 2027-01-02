if ((location.port === '8000' || location.origin === 'https://drishti-ai-het.vercel.app') && location.pathname === '/') {
  document.documentElement.dataset.drishtiDialer = 'ready';
  window.addEventListener('message', async e => {
    if (e.source !== window || e.origin !== location.origin || e.data?.type !== 'drishti-call') return;
    const ok = await chrome.runtime.sendMessage({target:e.data.target}).catch(() => false);
    window.postMessage({type:'drishti-call-result',ok},location.origin);
  });
}
