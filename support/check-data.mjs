import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const load = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url)));
const catalog = await load('catalog.json');
const records = await load('records.json');
const peer = await load('peer.json');
assert.equal(catalog.synthetic, true, '资料需明确为合成数据');
assert.equal(records.synthetic, true, '记录需明确为合成数据');
assert.ok(records.records.length > 0, '业务记录不可为空');
assert.equal(new Set(records.records.map(r => r.recordId)).size, records.records.length, '记录编号不可重复');
for (const record of records.records) { assert.equal(typeof record.kind, 'string'); assert.equal(typeof record.payload, 'object'); }
assert.ok(peer.operations.length > 0, '联调操作不可为空');
assert.equal(new Set(peer.operations).size, peer.operations.length, '联调操作不可重复');
for (const offer of catalog.offers) { assert.equal(offer.items.reduce((a,b)=>a+b.amountMinor,0),offer.totalMinor); for (const item of offer.items) assert.ok(catalog.venues.some(v=>v.id===item.venue)); }

const venueIds = new Set(catalog.venues.map(v => v.id));
assert.equal(venueIds.size, catalog.venues.length, '场馆编号不可重复');
for (const venue of catalog.venues) {
  assert.ok(Number.isInteger(venue.capacity) && venue.capacity > 0, '场馆容量需为正整数：' + venue.id);
  if (venue.requires) assert.ok(venueIds.has(venue.requires), '依附场馆必须存在：' + venue.id);
  assert.ok(Array.isArray(venue.slots) && venue.slots.length > 0, '场馆需至少一个开放时段：' + venue.id);
  assert.equal(new Set(venue.slots).size, venue.slots.length, '场馆时段不可重复：' + venue.id);
}
assert.ok(catalog.activity, '活动配置不可为空');
assert.equal(catalog.actors.length > 0, true, '办理人不可为空');
assert.equal(new Set(catalog.actors.map(a => a.id)).size, catalog.actors.length, '办理人编号不可重复');
for (const actor of catalog.actors) {
  assert.ok(['buyer','acquirer','visitor','eligibility','gate','operations','finance'].includes(actor.role), '未知角色：' + actor.id);
  if (actor.personId) assert.ok(catalog.people.some(p => p.id === actor.personId), '办理人引用的观众必须存在：' + actor.id);
}
for (const person of catalog.people) {
  assert.ok(person.identityGroup, '观众需有身份组：' + person.id);
  assert.ok(person.document, '观众需有合成证件：' + person.id);
}
for (const person of catalog.people) {
  const group = catalog.people.filter(other => other.identityGroup === person.identityGroup);
  assert.ok(group.length >= 1, '身份组不可为空：' + person.identityGroup);
}
for (const venueId of catalog.activity.freeVenues) assert.ok(venueIds.has(venueId), '活动免费范围引用场馆必须存在：' + venueId);
console.log('合成资料格式及领域引用核查通过');
