import { assert, fail } from './errors.mjs';
import { nowIso } from './time.mjs';
import { newId, sum } from './util.mjs';
import {
  ITEM_VALID,
  ITEM_USED,
  ITEM_REPLACED,
  ITEM_REVOKED,
  ITEM_REFUNDED,
  PAYMENT_SUCCEEDED,
  releaseSlotFor,
  findCurrentItem
} from './orders.mjs';

/**
 * 原路退费。金额取原票项实付（折扣分摊后的逐项金额），
 * 不为凑新价格向其他同行者或未退项目补收，也不整单撤销未退项目。
 *
 * 本函数只落业务意图：登记 requestId 幂等键与票项退款关联，票项状态不提前作废；
 * 外部收单调用在事务之外进行，网络失败不丢原流水。
 */
export function requestRefund(state, catalog, actor, input) {
  assert(['buyer', 'acquirer', 'operations'].includes(actor.role), 'FORBIDDEN', '该身份不能申请退款');
  assert(typeof input.requestId === 'string' && /^[\w.:-]{1,100}$/.test(input.requestId), 'INVALID_REQUEST', '需要稳定的退款流水号');

  const existing = state.refunds[input.requestId];
  if (existing) {
    assert(existing.requestedBy === actor.id, 'FORBIDDEN', '只有原申请人能继续处理该退款');
    // 同一流水只能对应同一笔退款意图；换了票项或订单必须拒绝，不能悄悄复用旧流水。
    const sameOrder = existing.orderId === input.orderId;
    const sameItems = Array.isArray(input.itemIds) &&
      existing.itemIds.length === input.itemIds.length &&
      existing.itemIds.every((itemId) => input.itemIds.includes(itemId));
    assert(sameOrder && sameItems, 'CONFLICT', '同一退款流水已用于其他票项或订单', {
      requestId: input.requestId,
      existingItemIds: existing.itemIds
    });
    return { refund: existing, replayed: true };
  }

  const order = state.orders[input.orderId];
  assert(order, 'NOT_FOUND', '订单不存在');
  if (actor.role !== 'operations') {
    assert(actor.id === order.buyerId || actor.id === order.purchaserId, 'FORBIDDEN', '只有购买人或付款人可以办理该订单的退款');
  }
  assert(order.status === 'paid', 'CONFLICT', '只有已支付订单可以退款');
  assert(order.paymentId, 'CONFLICT', '订单缺少支付流水，不能原路退款');
  const payment = state.payments[order.paymentId];
  assert(payment && [PAYMENT_SUCCEEDED, 'partially_refunded'].includes(payment.status), 'CONFLICT', '原支付流水不可用');

  const itemIds = input.itemIds;
  assert(Array.isArray(itemIds) && itemIds.length > 0, 'INVALID_REQUEST', '需要指定退款票项');
  assert(itemIds.length === new Set(itemIds).size, 'INVALID_REQUEST', '票项不能重复');

  const items = [];
  for (const itemId of itemIds) {
    const item = state.items[itemId];
    assert(item && item.orderId === order.orderId, 'NOT_FOUND', '票项不属于该订单');
    assert(item.origin === 'paid', 'ITEM_NOT_USABLE', '免费权益没有可退款项', { itemId });
    assert(!item.admissionId && item.status !== ITEM_USED, 'ITEM_NOT_USABLE', '已入馆项目不能按未使用退费', { itemId, status: item.status });
    assert([ITEM_VALID, ITEM_REPLACED].includes(item.status), 'ITEM_NOT_USABLE', '票项当前不可退款', { itemId, status: item.status });
    assert(!item.restoredByItemId, 'ITEM_NOT_USABLE', '原项目已恢复为新的付费权益，不能重复退款', { itemId });
    assert(!item.refundId, 'REFUND_IN_PROGRESS', '该项目已有退款流水', { itemId, refundId: item.refundId });
    if (item.status === ITEM_REPLACED) {
      const successor = item.replacedByItemId ? state.items[item.replacedByItemId] : null;
      assert(successor && [ITEM_VALID, ITEM_USED, ITEM_REVOKED].includes(successor.status), 'ITEM_NOT_USABLE', '原项目已替换，需先处理替代权益', { itemId });
    }
    items.push(item);
  }

  // 大门依附：退款后同一观众仍须保有同日有效大门，否则分馆会失去依附。
  // 免费替换出来的大门仍有效时，退掉原付费大门是允许的。
  for (const item of items) {
    if (item.venue !== 'gate') continue;
    const gateStillThere = Object.values(state.items).some((other) =>
      other.itemId !== item.itemId &&
      other.audienceId === order.audienceId &&
      other.date === order.date &&
      other.slot === item.slot &&
      other.venue === 'gate' &&
      (other.status === ITEM_VALID || other.status === ITEM_USED) &&
      !itemIds.includes(other.itemId));
    const dependents = Object.values(state.items).filter((other) =>
      other.audienceId === order.audienceId &&
      other.date === order.date &&
      other.slot === item.slot &&
      other.venue !== 'gate' &&
      catalog.venue(other.venue)?.requires === item.venue &&
      [ITEM_VALID, ITEM_USED].includes(other.status) &&
      !itemIds.includes(other.itemId));
    if (!gateStillThere && dependents.length > 0) {
      fail('GATE_REQUIRED', '退大门前需先处理同日分馆项目', {
        dependentItemIds: dependents.map((other) => other.itemId),
        note: '分馆已实际入场的，大门入场事实保留，需运营核实处理。'
      });
    }
  }

  const amountMinor = sum(items.map((item) => item.amountMinor - item.refundedMinor));
  assert(amountMinor > 0, 'CONFLICT', '可退金额为零');
  const refundableAfter = payment.amountMinor - (payment.refundedMinor || 0);
  assert(amountMinor <= refundableAfter, 'CONFLICT', '退款金额超过原支付可退余额', {
    paymentMinor: payment.amountMinor,
    alreadyRefundedMinor: payment.refundedMinor || 0,
    refundableAfter
  });
  // 同一订单可以有多笔在途退款；总额不能超过原支付，否则会多退。
  const inflightMinor = Object.values(state.refunds)
    .filter((other) => other.status !== 'failed' && other.orderId === order.orderId)
    .flatMap((other) => other.itemIds)
    .filter((itemId) => {
      const item = state.items[itemId];
      return item && item.refundId && item.refundId !== input.requestId;
    })
    .reduce((total, itemId) => total + state.items[itemId].amountMinor, 0);
  assert(amountMinor + inflightMinor <= refundableAfter, 'CONFLICT', '扣减在途退款后余额不足', {
    refundableAfter,
    inflightMinor
  });

  const admittedToday = Object.values(state.admissions).filter((adm) =>
    adm.personId === order.audienceId && adm.date === order.date);
  const refund = {
    requestId: input.requestId,
    refundId: newId('refund'),
    orderId: order.orderId,
    paymentId: payment.paymentId,
    itemIds,
    amountMinor,
    status: 'requested',
    requestedBy: actor.id,
    requestedAt: nowIso(),
    acceptedAt: null,
    settledAt: null,
    attempts: 0,
    lastCheckedAt: null,
    lastError: null,
    externalStatus: null,
    admittedFacts: admittedToday.length > 0
      ? '该订单观众当日在相关场馆已有实际入场记录；只对未使用项目退款，已入场项目保留。'
      : null
  };
  state.refunds[input.requestId] = refund;
  for (const item of items) {
    // 退款在途不改票项状态：旧凭证仍然可检、名额也不提前释放。
    // 钱是否真退以外部回执为准；失败时清除关联，票项保持原样。
    item.refundId = input.requestId;
    item.refundRequestedAt = refund.requestedAt;
  }
  return { refund, replayed: false };
}

/** 外部收单端受理回执。受理不等于已退款。 */
export function markRefundAccepted(refund, receipt) {
  if (refund.status !== 'requested') return refund;
  refund.status = 'pending';
  refund.acceptedAt = receipt.acceptedAt || nowIso();
  refund.attempts += 1;
  refund.externalStatus = 'accepted';
  refund.external = {
    requestId: receipt.requestId || refund.requestId,
    operation: receipt.operation || 'refund',
    acceptedAt: refund.acceptedAt,
    result: receipt.result ?? null
  };
  return refund;
}

/** 外部暂时不可用：保留原流水，不生成第二笔；重启后的核对循环继续查。 */
export function markRefundUnreachable(refund, error) {
  refund.lastError = error && error.message ? error.message : String(error);
  refund.lastCheckedAt = nowIso();
  refund.attempts += 1;
  return refund;
}

/**
 * 外部退款结果收敛。只有 refunded 才确认钱已退、票项作废；
 * pending 继续查原流水；failed 保留资金责任，不偷偷撤销免费权益，也不再扣款。
 * 已确认 refunded 的流水不能被后续迟到结果回退。
 */
export function applyRefundResult(state, refund, remote) {
  assert(remote && typeof remote === 'object', 'INVALID_REQUEST', '需要外部退款结果');
  assert(typeof remote.status === 'string', 'INVALID_REQUEST', '缺少退款状态');
  if (remote.requestId && remote.requestId !== refund.requestId) {
    fail('CONFLICT', '外部退款流水与业务退款不一致', { expected: refund.requestId });
  }
  if (remote.paymentId) {
    assert(remote.paymentId === refund.paymentId, 'CONFLICT', '外部退款引用的支付流水与业务不一致');
  }

  const record = state.refundExternal[refund.requestId] || {
    requestId: refund.requestId,
    paymentId: refund.paymentId,
    status: null,
    refundedMinor: null,
    refundedAt: null,
    itemIds: null,
    observedAt: null
  };
  if (record.status === 'refunded') {
    return { changed: false, refund, reason: '已确认退款不可被后续结果回退' };
  }

  if (remote.status === 'pending') {
    state.refundExternal[refund.requestId] = {
      ...record,
      status: 'pending',
      refundedMinor: null,
      refundedAt: null,
      itemIds: remote.itemIds ? [...remote.itemIds] : null,
      observedAt: nowIso()
    };
    refund.status = 'pending';
    refund.lastCheckedAt = nowIso();
    return { changed: false, refund, reason: '外部仍在处理，保留原流水继续查询' };
  }

  if (remote.status === 'failed') {
    state.refundExternal[refund.requestId] = {
      ...record,
      status: 'failed',
      refundedMinor: 0,
      refundedAt: null,
      itemIds: remote.itemIds ? [...remote.itemIds] : null,
      observedAt: nowIso()
    };
    refund.status = 'failed';
    refund.lastCheckedAt = nowIso();
    refund.lastError = remote.reason || '外部退款失败';
    for (const itemId of refund.itemIds) {
      const item = state.items[itemId];
      if (!item) continue;
      item.refundId = null;
      item.refundRequestedAt = null;
    }
    const taskId = newId('task');
    state.tasks[taskId] = {
      taskId,
      type: 'refund_failed',
      status: 'open',
      responsibility: 'finance',
      orderId: refund.orderId,
      refundId: refund.requestId,
      paymentId: refund.paymentId,
      itemIds: refund.itemIds,
      amountMinor: refund.amountMinor,
      choices: ['retry', 'manual'],
      message: '外部退款失败，资金处理责任保留：不得偷偷撤销已确认的免费权益，也不得再次扣款。请财务核实后按原流水重试或线下处理。',
      createdAt: nowIso()
    };
    return { changed: true, refund, taskId };
  }

  assert(remote.status === 'refunded', 'INVALID_REQUEST', '退款状态无效');
  if (Number.isInteger(remote.refundedMinor) && remote.refundedMinor !== refund.amountMinor) {
    fail('AMOUNT_MISMATCH', '外部退款金额与申请金额不一致', {
      expectedMinor: refund.amountMinor,
      refundedMinor: remote.refundedMinor
    });
  }
  if (remote.itemIds) {
    const expected = [...refund.itemIds].sort().join(',');
    const actual = [...remote.itemIds].sort().join(',');
    assert(expected === actual, 'CONFLICT', '外部退款引用的票项与申请不一致');
  }

  state.refundExternal[refund.requestId] = {
    ...record,
    status: 'refunded',
    refundedMinor: Number.isInteger(remote.refundedMinor) ? remote.refundedMinor : refund.amountMinor,
    refundedAt: remote.refundedAt || nowIso(),
    itemIds: remote.itemIds ? [...remote.itemIds] : null,
    observedAt: nowIso()
  };
  refund.status = 'refunded';
  refund.refundedMinor = Number.isInteger(remote.refundedMinor) ? remote.refundedMinor : refund.amountMinor;
  refund.settledAt = remote.refundedAt || nowIso();
  refund.lastCheckedAt = nowIso();

  for (const itemId of refund.itemIds) {
    const item = state.items[itemId];
    if (!item) continue;
    if (item.status === ITEM_USED) {
      // 钱已退但人已入场：入场事实保留，登记运营待办，不再扣款。
      // 钱确实退了就如实入账，票项仍标 used 保留入场事实，后续由运营登记处理。
      item.refundedMinor = (item.refundedMinor || 0) + (refund.refundedMinor ?? refund.amountMinor);
      const taskId = newId('task');
      state.tasks[taskId] = {
        taskId,
        type: 'used_item_refunded',
        status: 'open',
        responsibility: 'operations',
        orderId: refund.orderId,
        refundId: refund.requestId,
        itemIds: [itemId],
        amountMinor: item.refundedMinor,
        message: '票项已实际入场却收到退款完成回执。入场事实保留；请运营核实并登记后续费用，不得再次扣款。',
        createdAt: nowIso()
      };
      continue;
    }
    item.refundedMinor = item.amountMinor;
    item.status = ITEM_REFUNDED;
    item.refundedAt = refund.settledAt;
    releaseSlotFor(state, itemId, 'refunded');
  }

  const payment = state.payments[refund.paymentId];
  if (payment) {
    payment.refundedMinor = (payment.refundedMinor || 0) + refund.refundedMinor;
    payment.status = payment.refundedMinor >= payment.amountMinor ? 'refunded' : 'partially_refunded';
  }
  const order = state.orders[refund.orderId];
  if (order) order.refundedMinor = (order.refundedMinor || 0) + refund.refundedMinor;
  return { changed: true, refund };
}

/**
 * 后台撤权前的守卫：票项一旦实际入场，任何按"未使用"退费都必须失败。
 * 这是资格更正、退款核对与检票并发时的最后一道闸。
 */
export function assertNotUsedForUnusedRefund(state, itemId) {
  const item = state.items[itemId];
  assert(item, 'NOT_FOUND', '票项不存在');
  assert(!item.admissionId && item.status !== ITEM_USED, 'ITEM_NOT_USABLE', '已实际入场的项目不能按未使用退费', {
    itemId,
    status: item.status
  });
}

export function refundView(refund) {
  return {
    requestId: refund.requestId,
    refundId: refund.refundId,
    orderId: refund.orderId,
    paymentId: refund.paymentId,
    itemIds: refund.itemIds,
    amountMinor: refund.amountMinor,
    refundedMinor: refund.refundedMinor ?? null,
    status: refund.status,
    requestedBy: refund.requestedBy,
    requestedAt: refund.requestedAt,
    acceptedAt: refund.acceptedAt,
    settledAt: refund.settledAt,
    attempts: refund.attempts,
    lastCheckedAt: refund.lastCheckedAt,
    lastError: refund.lastError,
    admittedFacts: refund.admittedFacts
  };
}
