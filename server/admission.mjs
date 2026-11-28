import { assert, fail } from './errors.mjs';
import { nowIso, isDateText, localIso } from './time.mjs';
import { newId } from './util.mjs';
import {
  ITEM_VALID,
  ITEM_USED,
  ITEM_REPLACED,
  ITEM_REVOKED,
  ITEM_REFUNDED,
  findCurrentItem,
  itemView,
  admissionView
} from './orders.mjs';

/**
 * 检票。检票始终联网，当前凭证由服务端在串行事务中判定：
 * - 替换和检票不会互相卡死：替换完成后旧票变为 replaced，新免费票立即可检；
 * - 退款在途不撤掉旧票，旧票仍可检，观众不会两边都拿不到；
 * - 一旦首次入场，票项锁定 used，后台再也不能按未使用退费。
 */
export function admit(state, catalog, actor, input) {
  assert(['gate', 'operations'].includes(actor.role), 'FORBIDDEN', '只有检票或运营身份可以检票');
  assert(isDateText(input.date), 'INVALID_REQUEST', '日期需为 YYYY-MM-DD');
  const venue = catalog.venue(input.venue);
  assert(venue, 'NOT_FOUND', '场馆不存在');
  assert(typeof input.personId === 'string' && catalog.people.has(input.personId), 'NOT_FOUND', '观众不存在');
  assert(typeof input.slot === 'string', 'INVALID_REQUEST', '需要时段');
  if (venue.slots) assert(venue.slots.includes(input.slot), 'INVALID_REQUEST', '场馆没有该时段');

  let item;
  if (input.itemId) {
    item = state.items[input.itemId];
    assert(item, 'NOT_FOUND', '票项不存在');
    assert(item.audienceId === input.personId && item.venue === input.venue, 'SCOPE_MISMATCH', '票项与观众或场馆不符');
    assert(item.date === input.date, 'SCOPE_MISMATCH', '票项日期与检票日期不符');
    // 旧票被替换或原付费项已退款时，现场应拿到后继的当前凭证，而不是"两边都失效"。
    if ([ITEM_REPLACED, ITEM_REVOKED, ITEM_REFUNDED].includes(item.status) && item.replacedByItemId) {
      const successor = state.items[item.replacedByItemId];
      if (successor) item = successor;
    }
  } else {
    item = findCurrentItem(state, input.personId, input.date, input.venue, { slots: [input.slot] });
  }

  if (!item) {
    const replay = Object.values(state.admissions).find((adm) =>
      adm.personId === input.personId && adm.date === input.date && adm.venue === input.venue && adm.slot === input.slot);
    if (!replay) {
      const blocked = Object.values(state.items).find((candidate) =>
        candidate.audienceId === input.personId && candidate.date === input.date &&
        candidate.venue === input.venue && candidate.origin === 'free' && candidate.status === ITEM_REVOKED);
      if (blocked) {
        fail('ITEM_NOT_USABLE', '该免费权益已因资格更正停止使用，不能入场', {
          itemId: blocked.itemId,
          status: blocked.status,
          reason: blocked.revokedReason || null
        });
      }
    }
    assert(replay, 'NOT_FOUND', '没有找到该观众当日可检权益');
    const admittedItem = replay.itemId ? state.items[replay.itemId] : null;
    return {
      outcome: 'already_used',
      admission: admissionView(replay),
      item: admittedItem ? itemView(state, admittedItem, { includeAdmission: true }) : null
    };
  }

  if (item.status === ITEM_USED) {
    const existing = item.admissionId ? state.admissions[item.admissionId] : null;
    assert(existing, 'CONFLICT', '票项状态异常，缺少入场记录');
    return { outcome: 'already_used', admission: admissionView(existing), item: itemView(state, item, { includeAdmission: true }) };
  }

  assert(item.status === ITEM_VALID, 'ITEM_NOT_USABLE', '当前凭证不可入场', { status: item.status, itemId: item.itemId });

  if (venue.requires) {
    const gate = findCurrentItem(state, input.personId, input.date, venue.requires, { slots: [input.slot] });
    assert(gate, 'GATE_REQUIRED', '需要同日有效大门权益', { requiredVenue: venue.requires });
  }

  const at = input.at || nowIso();
  const admissionId = newId('adm');
  const admission = {
    admissionId,
    personId: input.personId,
    venue: input.venue,
    date: input.date,
    slot: input.slot,
    itemId: item.itemId,
    at,
    localAt: localIso(at),
    scannerId: actor.id,
    reused: false
  };
  state.admissions[admissionId] = admission;
  item.status = ITEM_USED;
  item.admissionId = admissionId;
  item.usedAt = at;

  if (input.itemId && item.itemId !== input.itemId) {
    const requested = state.items[input.itemId];
    if (requested && requested.admissionId === null) {
      requested.usedViaItemId = item.itemId;
    }
  }
  return { outcome: 'admitted', admission: admissionView(admission), item: itemView(state, item, { includeAdmission: true }) };
}

/**
 * 按观众查询当日真正可用的凭证。只返回 valid / used 的项目；
 * 被替换、撤销、退款完成的旧票不会出现。替换在途时旧票仍在，保证现场可确定。
 */
export function currentPasses(state, catalog, personId, date, { includeUsed = true, slot } = {}) {
  const items = Object.values(state.items).filter((item) => {
    if (item.audienceId !== personId || item.date !== date) return false;
    if (slot && item.slot !== slot) return false;
    if (item.status === ITEM_VALID) return true;
    if (includeUsed && item.status === ITEM_USED) return true;
    return false;
  });
  const passes = items.map((item) => {
    const venue = catalog.venue(item.venue);
    const gate = venue?.requires ? findCurrentItem(state, personId, date, venue.requires, { slots: [item.slot] }) : null;
    return {
      itemId: item.itemId,
      venue: item.venue,
      slot: item.slot,
      date: item.date,
      origin: item.origin,
      status: item.status,
      usable: item.status === ITEM_VALID && (!venue?.requires || Boolean(gate)),
      blockedBy: item.status === ITEM_VALID && venue?.requires && !gate ? 'gate_missing' : null,
      admission: item.admissionId ? admissionView(state.admissions[item.admissionId]) : null
    };
  });
  passes.sort((a, b) => a.slot.localeCompare(b.slot) || a.venue.localeCompare(b.venue) || a.itemId.localeCompare(b.itemId));
  return {
    personId,
    date,
    passes,
    usableVenues: [...new Set(passes.filter((pass) => pass.usable).map((pass) => pass.venue))],
    usedVenues: [...new Set(passes.filter((pass) => pass.status === ITEM_USED).map((pass) => pass.venue))]
  };
}

export function admissionHistory(state, personId, date) {
  return Object.values(state.admissions)
    .filter((item) => item.personId === personId && (!date || item.date === date))
    .map(admissionView);
}
