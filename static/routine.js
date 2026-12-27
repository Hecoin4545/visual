// Schedules use local wall time. Keep the same time of day across DST changes.
const pad = n => String(n).padStart(2, '0');
export const localTime = d => d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()) +
  'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());

function advance(item, now) {
  const d = new Date(item.when);
  while (d <= now) {
    if (item.repeat === 'yearly') {
      d.setFullYear(d.getFullYear()+1, item.month, item.day);
      if (d.getMonth() !== item.month) d.setDate(0);
    } else d.setDate(d.getDate() + (item.repeat === 'weekly' ? 7 : 1));
  }
  item.when = localTime(d);
}

export function schedule(data, command, now = new Date()) {
  const {action, kind, repeat = 'once'} = command;
  const title = String(command.title || '').trim().slice(0,160);
  const key = title.toLowerCase();
  const items = data.items;
  if (action === 'list') return {items};
  if (action === 'remove') {
    const matches = items.filter(i => i.title.toLowerCase() === key);
    if (matches.length !== 1) return {error:'Specify one exact reminder title.'};
    items.splice(items.indexOf(matches[0]), 1);
    return {removed:title};
  }
  if (action === 'forget') {
    data.history = [];
    return {message:'Routine observations cleared.'};
  }
  if (action === 'leaving' || action === 'observe') {
    const label = action === 'leaving' ? 'leaving home' : key;
    if (!label) return {error:'Which activity?'};
    const day = localTime(now).slice(0,10);
    const minutes = now.getHours()*60 + now.getMinutes();
    data.history = data.history.filter(h => h.label !== label || h.day !== day).slice(-89);
    data.history.push({label, day, minutes});
    const result = action === 'leaving' ? {checklist:items.filter(i => i.kind === 'belonging').map(i => i.title)} : {};
    const sample = data.history.filter(h => h.label === label && Math.abs(minutes-h.minutes) <= 30).slice(-7);
    if (sample.length >= 3) {
      const average = Math.round(sample.reduce((s,h) => s+h.minutes,0)/sample.length);
      const time = (average + 1440 - 10) % 1440;
      const suggestion = result.checklist?.length ? 'Pack ' + result.checklist.join(', ') : label;
      if (!items.some(i => i.title.toLowerCase() === suggestion.toLowerCase())) {
        result.suggest = {title:suggestion, dailyAt:pad(Math.floor(time/60))+':'+pad(time%60)};
      }
    }
    return result;
  }
  if (action !== 'add' || !title || !['medication','appointment','birthday','belonging','general'].includes(kind))
    return {error:'Specify a title and kind.'};
  if (items.length >= 100) return {error:'Remove an old reminder first.'};
  const item = {kind,title};
  if (kind !== 'belonging') {
    if (!['once','daily','weekly','yearly'].includes(repeat)) return {error:'Unknown repetition.'};
    let when = command.when;
    if (Number.isInteger(command.in_minutes) && command.in_minutes > 0 && command.in_minutes <= 525600)
      when = localTime(new Date(now.getTime()+command.in_minutes*60000));
    if (repeat === 'daily' && /^\d{2}:\d{2}$/.test(when))
      when = localTime(now).slice(0,11) + when;
    const d = new Date(when);
    if (!Number.isFinite(d.getTime()) || localTime(d) !== when || d.getFullYear() < 2000 || d.getFullYear() > 2100)
      return {error:'Ask for a valid local date and time.'};
    item.when = when;
    item.repeat = kind === 'birthday' ? 'yearly' : repeat;
    if (item.repeat === 'yearly') Object.assign(item,{month:d.getMonth(), day:d.getDate()});
    if (d <= now && item.repeat === 'once') return {error:'Ask for a future time.'};
    if (d <= now) advance(item, now);
  }
  const existing = items.find(i => i.title.toLowerCase() === key);
  if (existing) return {error:'Title already exists. Use a distinct title.',existing};
  items.push(item);
  return {saved:item};
}

export function tick(data, now = new Date()) {
  const due = [];
  data.items = data.items.filter(item => {
    if (!item.when) return true;
    if (item.kind === 'birthday' && item.warned !== item.when && new Date(item.when) > now &&
        new Date(item.when)-now <= 86400000) {
      item.warned = item.when;
      due.push('Upcoming birthday, ' + item.title + ' on ' + item.when.slice(0,10));
    }
    if (item.when > localTime(now)) return true;
    due.push(item.kind + ' reminder for ' + item.when.replace('T',' at ') + ', ' + item.title);
    if (item.repeat === 'once') return false;
    advance(item, now);
    return true;
  });
  return due;
}

export function routinePanel(announce) {
  const key = 'drishti-routine-v1';
  const list = document.getElementById('routine-list');
  const status = document.getElementById('routine-status');
  function render(data) {
    list.replaceChildren();
    for (const item of data.items.sort((a,b) => (a.when || '').localeCompare(b.when || ''))) {
      const li = document.createElement('li'), button = document.createElement('button');
      li.textContent = item.title + ' · ' + (item.when ? item.when.replace('T',' at ') + ' · ' + item.repeat : 'Before leaving') + ' ';
      button.textContent = 'Remove';
      button.className = 'plain';
      button.setAttribute('aria-label','Remove ' + item.title);
      button.onclick = () => update({action:'remove',title:item.title});
      li.append(button);
      list.append(li);
    }
  }
  function update(command) {
    try {
      const raw = localStorage.getItem(key);
      const data = raw ? JSON.parse(raw) : {items:[],history:[]};
      const result = command ? schedule(data, command) : {};
      const due = tick(data);
      const next = JSON.stringify(data);
      if (next !== raw) localStorage.setItem(key,next);
      if (command || next !== raw || !list.childElementCount) render(data);
      if (due.length) {
        status.textContent = due.join('. ');
        announce(status.textContent);
        if (window.Notification?.permission === 'granted') {
          try { new Notification('Drishti reminder', {body:status.textContent}); } catch { /* Browser speech remains available. */ }
        }
      }
      return result;
    } catch {
      status.textContent = 'Reminder storage unavailable. Check browser storage permissions.';
      return {error:status.textContent};
    }
  }
  const notify = document.getElementById('routine-notify');
  notify.hidden = !window.Notification;
  notify.onclick = async () => { status.textContent = 'Notifications ' + await Notification.requestPermission(); };
  document.getElementById('forget-routine').onclick = () => { status.textContent = update({action:'forget'}).message; };
  window.addEventListener('storage', e => { if (e.key === key) update({action:'list'}); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) update(); });
  setInterval(() => update(), 10000);
  update();
  return update;
}
