const key = 'drishti-telegram';
const normalize = name => name.trim().replace(/\s+/g,' ').toLowerCase();
const byId = id => document.getElementById(id);
export function contact(name, target) {
  name = name.trim();
  target = target.trim().replace(/^https:\/\/web\.telegram\.org\/k\/#/,'').replace(/^@/,'');
  if (!name || name.length > 60 || !/^(?:[1-9]\d{0,15}|[a-zA-Z][a-zA-Z0-9_]{3,31})$/.test(target))
    throw new Error('Enter a name and a private Telegram Web K chat ID or username.');
  return {name, target};
}
export function findContact(people, name) {
  const matches = people.filter(p => normalize(p.name) === normalize(name));
  return matches.length === 1 ? matches[0] : null;
}
export const chatUrl = target => /^\d+$/.test(target) ?
  'https://web.telegram.org/k/#' + target : 'https://t.me/' + target;

export function telegramPanel(notice, stop) {
  let pending, timeout;
  const form = byId('telegram-form'), label = byId('telegram-status');
  const card = byId('telegram-call');
  const people = () => JSON.parse(localStorage.getItem(key) || '[]');
  function clear() {
    pending = null;
    clearTimeout(timeout);
    card.hidden = true;
  }
  function save(list) {
    localStorage.setItem(key,JSON.stringify(list));
    clear();
    render();
  }
  function render() {
    const list = byId('telegram-list');
    list.replaceChildren();
    for (const person of people()) {
      const row = document.createElement('li'), remove = document.createElement('button');
      row.textContent = person.name + ' · ' + person.target + ' ';
      remove.className = 'plain';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label','Remove ' + person.name);
      remove.onclick = () => save(people().filter(p => p.name !== person.name));
      row.append(remove);
      list.append(row);
    }
  }
  form.onsubmit = e => {
    e.preventDefault();
    try {
      const person = contact(byId('contact-name').value,byId('contact-target').value);
      const list = people();
      if (findContact(list,person.name)) throw new Error('Remove the old contact before replacing it.');
      save([...list,person]);
      form.reset();
      label.textContent = 'Saved ' + person.name + '.';
    } catch (error) { label.textContent = error.message; }
  };
  function request(name) {
    clear();
    try {
      pending = findContact(people(),name);
      if (!pending) return {error:'No exact match. Add the person in Telegram contacts.'};
      const message = 'Call ' + pending.name + ' on Telegram? Say confirm call or cancel call.';
      byId('call-label').textContent = message;
      card.hidden = false;
      timeout = setTimeout(clear,60000);
      return {message};
    } catch { return {error:'Telegram contacts unavailable.'}; }
  }
  function dial() {
    if (!pending) return;
    const {name,target} = pending;
    clear();
    if (findContact(people(),name)?.target !== target) return notice('Contact changed. Try again.');
    const automatic = document.documentElement.dataset.drishtiDialer === 'ready' && /^\d+$/.test(target);
    stop();
    const link = byId('telegram-link');
    link.href = chatUrl(target);
    link.hidden = false;
    if (automatic) {
      notice('Opening Telegram to call ' + name + '.');
      window.postMessage({type:'drishti-call',target},location.origin);
    } else {
      notice('Select Call in Telegram for ' + name + '. If blocked, choose Open Telegram.');
      link.click();
    }
  }
  byId('call-confirm').onclick = dial;
  byId('call-cancel').onclick = clear;
  window.addEventListener('message', e => {
    if (e.source === window && e.origin === location.origin && e.data?.type === 'drishti-call-result')
      notice(e.data.ok ? 'Requested the call in Telegram.' : 'Could not start the call. Check Telegram and select Call.');
  });
  try { render(); } catch { label.textContent = 'Telegram contacts unavailable.'; }
  return {request, clear, hear(text) {
    if (!pending) return;
    const words = normalize(text).replace(/[.!?।]+$/,'');
    if (['confirm call','yes call','call karo','कॉल करो','हाँ कॉल करो'].includes(words)) dial();
    else if (['cancel call','cancel','no','नहीं'].includes(words)) clear();
  }};
}
