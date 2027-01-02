// Run against a local server. The browser routes all session traffic to fixtures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome', headless:true,
  args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
try {
  const page = await browser.newPage({viewport:{width:390,height:844}});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let unlocked = false;
  await page.route('**/api/status', route => route.fulfill(unlocked
    ? {json:{configured:true,voqalize:true}} : {status:401}));
  await page.route('**/api/access', route => {
    unlocked = route.request().method() === 'POST' &&
      route.request().headers().authorization === 'Bearer test-only';
    return route.fulfill({status:unlocked ? 200 : 401});
  });
  let socket;
  const results = [];
  await page.routeWebSocket('**/ws/live?*', ws => {
    if (ws.url().includes('voqalize=1')) {
      ws.send(JSON.stringify({type:'error',message:'Test service offline'}));
      return;
    }
    socket = ws;
    ws.onMessage(packet => {
      if (typeof packet !== 'string') return;
      const event = JSON.parse(packet);
      if (event.type === 'action_result') results.push(event.result);
    });
    ws.send(JSON.stringify({type:'ready',support_mail_configured:false}));
  });
  await page.goto(process.env.DRISHTI_URL || 'http://127.0.0.1:8000/');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  await page.click('#mic');
  await page.waitForSelector('#access-code:focus');
  await page.fill('#access-code','wrong');
  await page.press('#access-code','Enter');
  await page.waitForSelector('#access-error:not(:empty)');
  assert.match(await page.textContent('#access-error'),/try again/);
  await page.fill('#access-code','test-only');
  await page.click('#access-form button');
  await page.waitForSelector('#access',{state:'hidden'});
  assert.equal(await page.inputValue('#access-code'),'');
  await page.click('#telegram summary');
  await page.fill('#contact-name','Mum');
  await page.fill('#contact-target','123456');
  await page.click('#telegram-form button');
  await page.click('#mic');
  await page.waitForSelector('#mic[aria-pressed=true]');
  assert.match(await page.textContent('#voice-hint'),/Gemini Live/);
  const send = message => socket.send(JSON.stringify(message));
  send({type:'routine',id:'a',args:{action:'add',kind:'medication',title:'Example',repeat:'daily',when:'08:00'}});
  await page.waitForSelector('#routine-list li');
  send({type:'directions',url:'https://www.google.com/maps/dir/?api=1&destination=Pune',message:'Directions to Pune'});
  await page.waitForSelector('#map-link');
  assert.match(await page.getAttribute('#map-link','href'),/destination=Pune/);
  send({type:'telegram_call',id:'b',args:{name:'Mum'}});
  await page.waitForSelector('#telegram-call');
  send({type:'transcript',role:'user',text:'Cancel call.'});
  send({type:'turn_complete'});
  await page.waitForSelector('#telegram-call',{state:'hidden'});
  await page.click('#stop');
  assert.equal(results[0].saved.title,'Example');
  assert.match(results[1].message,/Mum/);
  assert.deepEqual(errors,[]);
  console.log('Mobile layout, access code retry, voice fallback, reminder, route and canceled call passed.');
} finally {
  await browser.close();
}
