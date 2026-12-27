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
