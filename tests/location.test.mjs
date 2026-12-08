import test from 'node:test';
import assert from 'node:assert/strict';
import { checkInPosition } from '../static/location.js';

test('a timed-out GPS lookup falls back to the device’s approximate location', async () => {
  const attempts = [];
  const fix = {coords: {latitude: 0, longitude: 0}};
  const geo = {getCurrentPosition(resolve, reject, options) {
    attempts.push(options.enableHighAccuracy);
    if (options.enableHighAccuracy) reject({code: 3});
    else resolve(fix);
  }};
  assert.equal(await checkInPosition(geo, true), fix);
  assert.deepEqual(attempts, [true, false]);
});

test('permission denial gives instructions without retrying', async () => {
  let attempts = 0;
  const geo = {getCurrentPosition(resolve, reject) { attempts++; reject({code: 1}); }};
  await assert.rejects(checkInPosition(geo, true), /site settings/);
  await assert.rejects(checkInPosition(geo, false), /HTTPS/);
  assert.equal(attempts, 1);
});
