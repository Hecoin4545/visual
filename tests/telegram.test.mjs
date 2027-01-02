import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {chatUrl, contact, findContact} from '../static/telegram.js';

test('contact matching and strict links', () => {
  const mum = contact('Mum','https://web.telegram.org/k/#1234');
  assert.equal(chatUrl(mum.target),'https://web.telegram.org/k/#1234');
  assert.equal(chatUrl(contact('Dad','@example').target),'https://t.me/example');
  assert.equal(findContact([mum],' mum '),mum);
  assert.equal(findContact([mum,mum],'Mum'),null);
  assert.equal(findContact([mum],'M'),null);
  assert.throws(() => contact('test','javascript:alert(1)'));
  assert.throws(() => contact('test','-100123'));
});

test('extension accepts the hosted and local home pages only in the main frame', async () => {
  let listener;
  const opened = [];
  const chrome = {
    runtime:{onMessage:{addListener(fn){listener = fn;}}},
    tabs:{async create({url}){opened.push(url); throw new Error('Stop before dialing');}}
  };
  vm.runInNewContext(readFileSync('telegram-extension/worker.js','utf8'),{chrome});
  const hosted = 'https://drishti-ai-het.vercel.app/';
  const manifest = JSON.parse(readFileSync('telegram-extension/manifest.json','utf8'));
  assert.ok(manifest.content_scripts[0].matches.includes(hosted + '*'));
  for (const url of [hosted,'http://localhost:8000/','http://127.0.0.1:8000/']) {
    const document = {documentElement:{dataset:{}}};
    vm.runInNewContext(readFileSync('telegram-extension/bridge.js','utf8'),
      {document,location:new URL(url),window:{addEventListener(){}}});
    assert.equal(document.documentElement.dataset.drishtiDialer,'ready');
    const result = await new Promise(resolve => {
      assert.equal(listener({target:'123'},{url,frameId:0},resolve),true);
    });
    assert.equal(result,false);
  }
  for (const url of [hosted + 'other','https://other.vercel.app/','http://localhost:8080/']) {
    assert.equal(listener({target:'123'},{url,frameId:0}),false);
  }
  assert.equal(listener({target:'123'},{url:hosted,frameId:1}),false);
  assert.equal(listener({target:'@example'},{url:hosted,frameId:0}),false);
  assert.deepEqual(opened,Array(3).fill('https://web.telegram.org/k/#123'));
});

test('extension only presses call for the matching Telegram header and URL', async () => {
  let clicks = 0;
  const button = {click:() => clicks++,getClientRects:()=>[1]};
  const avatar = {dataset:{peerId:'23'}};
  const header = {getClientRects:()=>[1],querySelectorAll:s=>s.includes('avatar')?[avatar]:[button]};
  const sandbox = {chrome:{runtime:{onMessage:{addListener(){}}}},
    getComputedStyle:()=>({visibility:'visible'}), setTimeout:f=>f(),
    document:{querySelectorAll:()=>[header]},location:{href:'https://web.telegram.org/k/#23'}};
  vm.runInNewContext(readFileSync('telegram-extension/worker.js','utf8'),sandbox);
  assert.equal(await sandbox.callPeer('23'),true);
  assert.equal(await sandbox.callPeer('12'),false);
  avatar.dataset.peerId='12';
  assert.equal(await sandbox.callPeer('23'),false);
  assert.equal(clicks,1);
});
