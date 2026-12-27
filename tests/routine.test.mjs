import test from 'node:test';
import assert from 'node:assert/strict';
import {schedule, tick} from '../static/routine.js';

const start = new Date('2026-12-27T08:00');
test('medications, appointments, catch-up and cancellation', () => {
  const data = {items:[]};
  const add = args => schedule(data,{action:'add',...args},start);
  assert.ok(add({kind:'medication', title:'pill',when:'2026-12-27T07:00',repeat:'daily'}).saved);
  assert.ok(add({kind:'appointment',title:'dentist',in_minutes:15}).saved);
  assert.ok(add({kind:'general',title:'bad',when:'2026-12-27T07:00'}).error);
  assert.ok(add({kind:'general',title:'bad',when:'2027-02-31T07:00'}).error);
  assert.equal(tick(data,start).length,0);
  assert.equal(tick(data,new Date('2026-12-29T08:00')).length,2);
  assert.equal(data.items[0].when,'2026-12-30T07:00');
  schedule(data,{action:'remove',title:'pill'});
  assert.deepEqual(data.items,[]);
});

test('birthday warning and recurrence', () => {
  const data = {items:[]};
  schedule(data,{action:'add',title:'Tara',kind:'birthday',when:'2026-12-28T08:00'},start);
  assert.equal(tick(data,start).length,1);
  assert.equal(tick(data,start).length,0);
  assert.equal(tick(data,new Date('2026-12-28T08:00')).length,1);
  assert.equal(data.items[0].when,'2027-12-28T08:00');
});

test('learns a leaving time on distinct days and asks before scheduling', () => {
  const data = {items:[],history:[]};
  schedule(data,{action:'add',kind:'belonging',title:'keys'},start);
  const leave = day => schedule(data,{action:'leaving'},new Date('2026-12-'+day+'T08:00'));
  assert.deepEqual(leave(27).checklist,['keys']);
  leave(27);
  assert.ok(!leave(28).suggest);
  assert.deepEqual(leave(29).suggest,{title:'Pack keys',dailyAt:'07:50'});
  assert.equal(data.items.length,1);
  schedule(data,{action:'forget'});
  assert.deepEqual(data.history,[]);
});

test('a daily time without a date uses the next local occurrence', () => {
  const data = {items:[]};
  const {saved} = schedule(data,{action:'add',title:'pill',kind:'medication',when:'08:00',repeat:'daily'},start);
  assert.equal(saved.when,'2026-12-28T08:00');
});
