import { assert, fail } from './errors.mjs';
import { now, nowIso, localIso, isDateText, isPastDate } from './time.mjs';
import { newId, sum } from './util.mjs';

export const ORDER_PENDING = 'pending_payment';
export const ORDER_PAID = 'paid';
export const ORDER_CANCELLED = 'cancelled';

export const ITEM_PENDING = 'pending_payment';
export const ITEM_VALID = 'valid';
export const ITEM_USED = 'used';
export const ITEM_REPLACED = 'replaced';
export const ITEM_REVOKED = 'revoked';
export const ITEM_REFUNDED = 'refunded';

export const PAYMENT_SUCCEEDED = 'succeeded';
export const PAYMENT_UNAPPLIED = 'unapplied';

/** 真正能作为现场凭证的状态。退款在途不改变票项状态，旧票仍可检。 */
export const CURRENT_STATUSES = new Set([ITEM_VALID, ITEM_USED]);

/**
 * 报价校验。报价逐项来自活动配置，合计必须等于总额。
 * 报价不占名额；只有支付成功、形成真实权益时才占名额。
 */
export function validateOffer(catalog, offerId, date, slot) {
  const offer = catalog.offer(offerId);
  assert(offer, 'NOT_FOUND', '联票报价不存在');
  assert(isDateText(date), 'INVALID_REQUEST', '日期需为 YYYY-MM-DD');
  assert(!isPastDate(date), 'INVALID_REQUEST', '不能购买已过去的日期');
  assert(typeof slot === 'string' && slot.length > 0, 'INVALID_REQUEST', '需要时段');
  for (const line of offer.items) {
    const venue = catalog.venue(line.venue);
    assert(venue, 'NOT_FOUND', '报价引用未知场馆：' + line.venue);
    assert(!venue.slots || venue.slots.includes(slot), 'INVALID_REQUEST', '场馆 ' + line.venue + ' 没有该时段');
  }
  const items = offer.items.map((line) => ({ venue: line.venue, amountMinor: line.amountMinor }));
  assert(sum(items.map((item) => item.amountMinor)) === offer.totalMinor, 'STATE_CONFLICT', '报价逐项金额与总额不一致');
  return { offer, items, totalMinor: offer.totalMinor };
}

/**
 * 购买人逐项确认的实付金额必须与报价完全一致。
 * 不允许为了凑出新价格修改某一项，也不允许由其他项目补差。
 */
export function confirmAmounts(quote, confirmation) {
  assert(confirmation && typeof confirmation === 'object', 'PRICE_NOT_CONFIRMED', '需要购买人确认逐项实付金额');
  const { paymentMinor, items } = confirmation;
  assert(Number.isInteger(paymentMinor) && paymentMinor >= 0, 'PRICE_NOT_CONFIRMED', '实收金额需为非负整数分');
  assert(Array.isArray(items) && items.length === quote.items.length, 'PRICE_NOT_CONFIRMED', '逐项确认需覆盖全部项目');
  let total = 0;
  const confirmed = [];
  for (const expected of quote.items) {
    const found = items.find((item) => item && item.venue === expected.venue);
    assert(found, 'PRICE_NOT_CONFIRMED', '缺少场馆 ' + expected.venue + ' 的实付金额');
    assert(Number.isInteger(found.amountMinor) && found.amountMinor >= 0, 'PRICE_NOT_CONFIRMED', '场馆 ' + expected.venue + ' 的实付金额无效');
    assert(found.amountMinor === expected.amountMinor, 'PRICE_NOT_CONFIRMED', '场馆 ' + expected.venue + ' 的确认金额与报价不一致');
    total += found.amountMinor;
    confirmed.push({ venue: expected.venue, amountMinor: found.amountMinor });
  }
  assert(total === quote.totalMinor, 'PRICE_NOT_CONFIRMED', '逐项合计必须等于报价总额');
  assert(paymentMinor === total, 'PRICE_NOT_CONFIRMED', '实收金额必须等于逐项合计');
  return { paymentMinor, items: confirmed };
}

export function makeQuote(state, catalog, { offerId, date, slot }) {
  const { items, totalMinor } = validateOffer(catalog, offerId, date, slot);
  const quoteId = newId('quote');
  state.quotes[quoteId] = {
    quoteId,
    offerId,
    date,
    slot,
    items,
    totalMinor,
    createdAt: nowIso(),
    expiresAt: new Date(now().getTime() + 2 * 60 * 60_000).toISOString(),
    orderId: null
  };
  return quoteView(state.quotes[quoteId]);
}

export function quoteView(quote) {
  return {
    quoteId: quote.quoteId,
    offerId: quote.offerId,
    date: quote.date,
    slot: quote.slot,
    items: quote.items.map((item) => ({ venue: item.venue, amountMinor: item.amountMinor })),
    totalMinor: quote.totalMinor,
    expiresAt: quote.expiresAt,
    orderId: quote.orderId,
    confirmation: '请购买人逐项确认实付金额；逐项合计与实收必须等于报价总额。'
  };
}

/**
 * 创建待支付订单。每个订单只对应一位实名观众；
 * 付款人（代购人）单独记录，代购人付款不生成其本人或同行者权益。
 */
export function makeOrder(state, catalog, { quoteId, buyerId, audienceId, purchaserId, confirmation }) {
  const quote = state.quotes[quoteId];
  assert(quote, 'NOT_FOUND', '报价不存在');
  assert(!quote.orderId, 'CONFLICT', '该报价已生成订单');
  assert(Date.parse(quote.expiresAt) >= now().getTime(), 'CONFLICT', '报价已过期，请重新确认金额');
  assert(catalog.people.has(audienceId), 'NOT_FOUND', '观众不存在');
  const buyer = catalog.actor(buyerId);
  assert(buyer, 'NOT_FOUND', '购买人不存在');
  assert(['buyer', 'operations', 'acquirer'].includes(buyer.role), 'FORBIDDEN', '该身份不能购票');
  const payerId = purchaserId || buyerId;
  const payer = catalog.actor(payerId);
  assert(payer, 'NOT_FOUND', '付款人不存在');
  assert(['buyer', 'acquirer', 'operations'].includes(payer.role), 'FORBIDDEN', '付款人身份不能支付票款');
  const confirmed = confirmAmounts(quote, confirmation);

  const orderId = newId('order');
  const createdAt = nowIso();
  const order = {
    orderId,
    quoteId,
    offerId: quote.offerId,
    date: quote.date,
    slot: quote.slot,
    buyerId,
    audienceId,
    purchaserId: payerId,
    acquiredBy: (payeePerson(catalog, payerId) === audienceId) ? 'self' : 'proxy',
    status: ORDER_PENDING,
    paymentMinor: confirmed.paymentMinor,
    paidMinor: 0,
    refundedMinor: 0,
    itemIds: [],
    paymentId: null,
    createdAt,
    paidAt: null
  };
  quote.orderId = orderId;
  state.orders[orderId] = order;
  for (const line of quote.items) {
    const itemId = newId('item');
    state.items[itemId] = {
      itemId,
      orderId,
      audienceId,
      venue: line.venue,
      date: quote.date,
      slot: quote.slot,
      activityId: catalog.activity && catalog.activity.date === quote.date ? catalog.activity.id : null,
      amountMinor: line.amountMinor,
      paidMinor: line.amountMinor,
      refundedMinor: 0,
      status: ITEM_PENDING,
      origin: 'paid',
      replacesItemId: null,
      replacedByItemId: null,
      admissionId: null,
      refundId: null,
      createdAt
    };
    order.itemIds.push(itemId);
  }
  return order;
}

function payeePerson(catalog, actorId) {
  const actor = catalog.actor(actorId);
  return actor ? actor.personId || null : null;
}

export function slotKey(date, venue, slot) {
  return date + '|' + venue + '|' + slot;
}

export function activeSlots(state, date, venue, slot) {
  return (state.slots[slotKey(date, venue, slot)] || []).filter((entry) => entry.state === 'active');
}

export function addSlot(state, item) {
  const key = slotKey(item.date, item.venue, item.slot);
  const list = state.slots[key] || (state.slots[key] = []);
  const existing = list.find((entry) => entry.itemId === item.itemId && entry.state === 'active');
  if (existing) return existing;
  const entry = {
    slotId: newId('slot'),
    itemId: item.itemId,
    orderId: item.orderId,
    personId: item.audienceId,
    state: 'active'
  };
  list.push(entry);
  return entry;
}

export function releaseSlotFor(state, itemId, newState = 'released') {
  for (const list of Object.values(state.slots)) {
    for (const entry of list) {
      if (entry.itemId === itemId && entry.state === 'active') entry.state = newState;
    }
  }
}

/**
 * 替换时把名额从旧票项转给新免费票项：新旧同一次提交完成，
 * 既不额外占名额，也不在替换期间把旧名额释放给别人。
 */
export function transferSlot(state, fromItemId, toItem) {
  for (const list of Object.values(state.slots)) {
    for (const entry of list) {
      if (entry.itemId === fromItemId && entry.state === 'active') {
        entry.state = 'transferred';
        entry.transferredTo = toItem.itemId;
        const key = slotKey(toItem.date, toItem.venue, toItem.slot);
        const target = state.slots[key] || (state.slots[key] = []);
        target.push({
          slotId: newId('slot'),
          itemId: toItem.itemId,
          orderId: toItem.orderId,
          personId: toItem.audienceId,
          state: 'active',
          transferredFrom: fromItemId
        });
        return true;
      }
    }
  }
  return false;
}

/**
 * 同一观众同日同馆只允许一份可检权益。忽略时段，因为要求是同日同馆。
 * 已入场也算已占用，避免替换后再生成第二份可用权益。
 */
export function assertNoTie(state, audienceId, date, venue, exceptOrderId) {
  for (const item of Object.values(state.items)) {
    if (item.audienceId !== audienceId || item.date !== date || item.venue !== venue) continue;
    if (item.orderId === exceptOrderId) continue;
    if (CURRENT_STATUSES.has(item.status)) {
      fail('DUPLICATE_ENTITLEMENT', '同一观众同日同馆已有可用权益', {
        existingItemId: item.itemId,
        venue,
        existingStatus: item.status
      });
    }
  }
}

/** 找到某人某日某馆当前可检的票项；优先未使用、优先免费权益。 */
export function findCurrentItem(state, audienceId, date, venue, { slots } = {}) {
  const candidates = Object.values(state.items).filter((item) =>
    item.audienceId === audienceId &&
    item.date === date &&
    item.venue === venue &&
    CURRENT_STATUSES.has(item.status) &&
    (!slots || slots.includes(item.slot))
  );
  candidates.sort((a, b) => {
    if (a.status !== b.status) return a.status === ITEM_VALID ? -1 : 1;
    if (a.origin !== b.origin) return a.origin === 'free' ? -1 : 1;
    return a.createdAt.localeCompare(b.createdAt) || a.itemId.localeCompare(b.itemId);
  });
  return candidates[0] || null;
}

/** 大门资格必须已经形成有效权益，审批中或仅申请不能作为依附依据。 */
export function findGateEntitlement(state, audienceId, date, slot) {
  return findCurrentItem(state, audienceId, date, 'gate', { slots: [slot] });
}

/**
 * 支付回执。只有待支付订单才能形成真实权益；金额必须与确认实收一致。
 * 已取消或已替换完毕的订单收到迟到成功回执时只登记资金事实并生成财务待办，
 * 绝不重建、恢复或重新激活任何付费票项。
 */
export function applyPayment(state, catalog, receipt) {
  assert(typeof receipt.paymentId === 'string' && receipt.paymentId.length > 0 && receipt.paymentId.length <= 120, 'INVALID_REQUEST', '需要支付流水号');
  assert(Number.isInteger(receipt.amountMinor) && receipt.amountMinor >= 0, 'INVALID_REQUEST', '支付金额无效');
  assert(typeof receipt.orderId === 'string', 'INVALID_REQUEST', '需要订单号');

  const seen = state.payments[receipt.paymentId];
  if (seen) {
    assert(seen.orderId === receipt.orderId && seen.amountMinor === receipt.amountMinor, 'CONFLICT', '支付流水号已用于其他订单或金额');
    return { payment: seen, applied: seen.status === PAYMENT_SUCCEEDED, replayed: true, order: state.orders[seen.orderId] };
  }

  const order = state.orders[receipt.orderId];
  assert(order, 'NOT_FOUND', '订单不存在');
  assert(receipt.amountMinor === order.paymentMinor, 'AMOUNT_MISMATCH', '支付金额与购买人确认的实收不一致', {
    expectedMinor: order.paymentMinor,
    receivedMinor: receipt.amountMinor
  });

  if (order.status !== ORDER_PENDING) {
    return unappliedPayment(state, order, receipt, '订单当前为 ' + order.status + '，迟到回执只登记资金事实');
  }

  if (order.paymentId) assert(order.paymentId === receipt.paymentId, 'CONFLICT', '订单已有其他支付流水');

  for (const itemId of order.itemIds) {
    const item = state.items[itemId];
    const tie = Object.values(state.items).find((other) =>
      other.itemId !== item.itemId &&
      other.orderId !== order.orderId &&
      other.audienceId === item.audienceId &&
      other.date === item.date &&
      other.venue === item.venue &&
      CURRENT_STATUSES.has(other.status)
    );
    if (tie) {
      return unappliedPayment(state, order, receipt, '同一观众同日同馆已有可用权益', {
        venue: item.venue,
        existingItemId: tie.itemId,
        existingStatus: tie.status
      });
    }
  }

  const shortages = [];
  for (const itemId of order.itemIds) {
    const item = state.items[itemId];
    const venue = catalog.venue(item.venue);
    const capacity = venue ? venue.capacity : 0;
    if (activeSlots(state, item.date, item.venue, item.slot).length + 1 > capacity) {
      shortages.push({ venue: item.venue, slot: item.slot, capacity });
    }
  }
  if (shortages.length > 0) {
    return unappliedPayment(state, order, receipt, '场馆当日时段名额已售完', { shortages });
  }

  // 大门依附：分馆必须在本订单内或同一观众同日同日时段已有有效大门。
  const missingGate = order.itemIds
    .map((itemId) => state.items[itemId])
    .filter((item) => {
      const venue = catalog.venue(item.venue);
      if (!venue || !venue.requires) return false;
      const inOrder = order.itemIds.some((id) => state.items[id].venue === venue.requires);
      return !inOrder && !findGateEntitlement(state, item.audienceId, item.date, item.slot);
    });
  if (missingGate.length > 0) {
    return unappliedPayment(state, order, receipt, '缺少同日有效大门权益，分馆项目不能生效', {
      itemIds: missingGate.map((item) => item.itemId)
    });
  }

  const paidAt = receipt.paidAt || nowIso();
  const payment = {
    paymentId: receipt.paymentId,
    orderId: order.orderId,
    amountMinor: receipt.amountMinor,
    refundedMinor: 0,
    status: PAYMENT_SUCCEEDED,
    paidAt
  };
  state.payments[receipt.paymentId] = payment;
  order.paymentId = receipt.paymentId;
  order.status = ORDER_PAID;
  order.paidMinor = receipt.amountMinor;
  order.paidAt = paidAt;
  for (const itemId of order.itemIds) {
    const item = state.items[itemId];
    item.status = ITEM_VALID;
    addSlot(state, item);
  }
  return { payment, applied: true, order };
}

function unappliedPayment(state, order, receipt, reason, details) {
  const payment = {
    paymentId: receipt.paymentId,
    orderId: order.orderId,
    amountMinor: receipt.amountMinor,
    refundedMinor: 0,
    status: PAYMENT_UNAPPLIED,
    paidAt: receipt.paidAt || nowIso(),
    reason,
    details: details || null
  };
  state.payments[receipt.paymentId] = payment;
  const taskId = newId('task');
  state.tasks[taskId] = {
    taskId,
    type: 'unapplied_payment',
    status: 'open',
    responsibility: 'finance',
    orderId: order.orderId,
    paymentId: receipt.paymentId,
    amountMinor: receipt.amountMinor,
    choices: ['refund_original'],
    message: reason + '；资金需核实并原路退回，不能生成第二份可用权益，也不能恢复已替换的付费票。',
    createdAt: nowIso()
  };
  return { payment, applied: false, taskId, order };
}

export function cancelOrder(state, order) {
  assert(order.status === ORDER_PENDING, 'STATE_CONFLICT', '只有待支付订单可以取消');
  order.status = ORDER_CANCELLED;
  order.cancelledAt = nowIso();
  for (const itemId of order.itemIds) state.items[itemId].status = ITEM_REVOKED;
}

export function itemTotals(state, order) {
  const items = order.itemIds.map((itemId) => state.items[itemId]);
  const paidItems = items.filter((item) => item.origin === 'paid');
  // paidMinor 只统计真正收过的钱；免费或恢复出来的权益不重复计入收入。
  const totals = {
    paidMinor: sum(items.map((item) => item.paidMinor || 0)),
    refundedMinor: sum(paidItems.map((item) => item.refundedMinor)),
    usedMinor: sum(items.filter((item) => item.status === ITEM_USED).map((item) => item.amountMinor)),
    validMinor: sum(items.filter((item) => item.status === ITEM_VALID).map((item) => item.amountMinor)),
    replacedMinor: sum(items.filter((item) => item.status === ITEM_REPLACED).map((item) => item.amountMinor)),
    revokedMinor: sum(items.filter((item) => item.status === ITEM_REVOKED).map((item) => item.amountMinor)),
    refundedItemMinor: sum(items.filter((item) => item.status === ITEM_REFUNDED).map((item) => item.amountMinor))
  };
  totals.netPaidMinor = totals.paidMinor - totals.refundedMinor;
  totals.unsettledMinor = sum(
    paidItems
      .filter((item) => [ITEM_VALID, ITEM_USED, ITEM_REPLACED].includes(item.status) || item.refundId)
      .map((item) => Math.max(0, item.amountMinor - item.refundedMinor))
  );
  return totals;
}

export function itemView(state, item, { includeAdmission = false, includeAmount = true } = {}) {
  const view = {
    itemId: item.itemId,
    venue: item.venue,
    date: item.date,
    slot: item.slot,
    audienceId: item.audienceId,
    status: item.status,
    origin: item.origin,
    replacesItemId: item.replacesItemId,
    replacedByItemId: item.replacedByItemId,
    restoredFromItemId: item.restoredFromItemId || null
  };
  if (includeAmount) {
    view.amountMinor = item.amountMinor;
    view.refundedMinor = item.refundedMinor;
  }
  if (item.refundId) {
    const refund = state.refunds[item.refundId];
    view.refundId = item.refundId;
    view.refundStatus = refund ? refund.status : 'unknown';
  }
  if (item.eligibilityReviewId) {
    view.eligibilityReviewId = item.eligibilityReviewId;
    view.eligibilityRevision = item.eligibilityRevision;
  }
  if (includeAdmission) {
    view.admission = item.admissionId ? state.admissions[item.admissionId] || null : null;
  }
  return view;
}

export function orderView(state, order, options = {}) {
  const items = order.itemIds.map((itemId) => state.items[itemId]);
  const tasks = Object.values(state.tasks).filter((task) => task.orderId === order.orderId);
  return {
    orderId: order.orderId,
    offerId: order.offerId,
    date: order.date,
    slot: order.slot,
    buyerId: order.buyerId,
    purchaserId: order.purchaserId,
    audienceId: order.audienceId,
    acquiredBy: order.acquiredBy,
    status: order.status,
    paymentId: order.paymentId,
    totals: itemTotals(state, order),
    items: items.map((item) => itemView(state, item, { includeAdmission: true })),
    tasks: tasks.map(taskView),
    createdAt: order.createdAt,
    paidAt: order.paidAt,
    proxyDisclosure: order.acquiredBy === 'proxy'
      ? '代购人付款不表示拥有同行者身份；入场凭实名观众本人的当前凭证。'
      : null
  };
}

export function taskView(task) {
  return {
    taskId: task.taskId,
    type: task.type,
    status: task.status,
    responsibility: task.responsibility,
    orderId: task.orderId || null,
    personId: task.personId || null,
    itemIds: task.itemIds || [],
    paymentId: task.paymentId || null,
    refundId: task.refundId || null,
    amountMinor: task.amountMinor ?? null,
    choices: task.choices || [],
    options: task.options || [],
    message: task.message || '',
    decision: task.decision || null,
    createdAt: task.createdAt,
    resolvedAt: task.resolvedAt || null
  };
}

export function admissionView(admission) {
  return {
    admissionId: admission.admissionId,
    personId: admission.personId,
    venue: admission.venue,
    date: admission.date,
    slot: admission.slot,
    itemId: admission.itemId,
    at: admission.at,
    localAt: admission.localAt,
    scannerId: admission.scannerId,
    reused: Boolean(admission.reused)
  };
}

export { nowIso, localIso };
