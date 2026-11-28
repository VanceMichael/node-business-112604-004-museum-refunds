import { assert, fail } from './errors.mjs';
import { nowIso, isDateText, isPastDate } from './time.mjs';
import { newId, sum } from './util.mjs';
import {
  ITEM_VALID,
  ITEM_USED,
  ITEM_REPLACED,
  ITEM_REVOKED,
  addSlot,
  releaseSlotFor,
  transferSlot,
  activeSlots,
  findCurrentItem,
  assertNoTie
} from './orders.mjs';

/**
 * 主题资格申请。申请本身不产生任何入场权益；购买人或观众提交，
 * 必须由另一名复核员核对活动当日有效材料后才能形成资格。
 */
export function submitEligibility(state, catalog, actor, input) {
  assert(['visitor', 'buyer', 'acquirer', 'operations'].includes(actor.role), 'FORBIDDEN', '该身份不能提交资格申请');
  const activity = catalog.activityById(input.activityId);
  assert(activity, 'NOT_FOUND', '活动不存在');
  const personId = input.personId;
  assert(catalog.people.has(personId), 'NOT_FOUND', '观众不存在');
  if (actor.role === 'visitor') {
    assert(actor.personId === personId, 'FORBIDDEN', '只能为本人提交资格申请');
  }
  const applicationId = typeof input.applicationId === 'string' && /^[\w.:-]{1,120}$/.test(input.applicationId)
    ? input.applicationId
    : newId('elig');

  const existing = state.eligibility[applicationId];
  if (existing) {
    assert(existing.personId === personId && existing.activityId === activity.id, 'CONFLICT', '资格申请编号已用于其他对象');
    assert(existing.submittedBy === actor.id, 'FORBIDDEN', '只有原提交人能复用该申请编号');
    return { application: existing, replayed: true };
  }

  const missing = [];
  if (typeof input.material?.reference !== 'string' || input.material.reference.length === 0) missing.push('material.reference');
  if (!isDateText(input.material?.validOn)) missing.push('material.validOn');
  const reviewer = input.reviewerId ? catalog.actor(input.reviewerId) : null;
  if (input.reviewerId && (!reviewer || !['eligibility', 'operations'].includes(reviewer.role))) missing.push('reviewerId:role');
  if (reviewer && reviewer.id === actor.id) missing.push('reviewerId:self');

  const application = {
    applicationId,
    personId,
    activityId: activity.id,
    date: activity.date,
    status: missing.length === 0 ? 'pending_review' : 'incomplete',
    missing,
    reviewerId: reviewer ? reviewer.id : null,
    reviewerRole: reviewer ? reviewer.role : null,
    materials: {
      reference: input.material?.reference || null,
      validOn: input.material?.validOn || null
    },
    submittedBy: actor.id,
    submittedAt: nowIso(),
    revision: 0,
    reviewedAt: null,
    history: []
  };
  state.eligibility[applicationId] = application;
  return { application, replayed: false };
}

/**
 * 独立复核确认。提交人不能自批；材料必须在活动当日有效；
 * 结果按 revision 递增，旧版本不能覆盖新版本（不跨来源比较版本号）。
 */
export function reviewEligibility(state, catalog, actor, input) {
  assert(['eligibility', 'operations'].includes(actor.role), 'FORBIDDEN', '只有独立复核员能确认主题资格');
  const application = state.eligibility[input.applicationId];
  assert(application, 'NOT_FOUND', '资格申请不存在');
  assert(application.submittedBy !== actor.id, 'FORBIDDEN', '提交人不能自批资格');
  if (input.expectedRevision !== undefined) {
    assert(application.revision === input.expectedRevision, 'CONFLICT', '资格申请版本已变化，请重新读取', {
      currentRevision: application.revision
    });
  }
  const activity = catalog.activityById(application.activityId);
  assert(activity, 'NOT_FOUND', '活动不存在');

  const reference = input.material?.reference ?? application.materials?.reference;
  const validOn = input.material?.validOn ?? application.materials?.validOn;
  assert(typeof reference === 'string' && reference.length > 0, 'MATERIAL_REQUIRED', '复核需登记材料编号');
  assert(isDateText(validOn), 'MATERIAL_REQUIRED', '复核需登记材料有效日期');
  assert(validOn === activity.date, 'MATERIAL_REQUIRED', '材料必须在活动当日有效', { activityDate: activity.date });

  const eligible = input.eligible !== false;
  const revision = application.revision + 1;
  const review = {
    reviewId: newId('review'),
    applicationId: application.applicationId,
    personId: application.personId,
    activityId: application.activityId,
    revision,
    eligible,
    reviewerId: actor.id,
    material: { reference, validOn },
    note: typeof input.note === 'string' ? input.note.slice(0, 500) : null,
    reviewedAt: nowIso()
  };
  state.eligibilityReviews[review.reviewId] = review;
  application.revision = revision;
  application.status = eligible ? 'eligible' : 'ineligible';
  application.reviewedAt = review.reviewedAt;
  application.reviewerId = actor.id;
  application.materials = review.material;
  application.history.push({ revision, eligible, reviewerId: actor.id, reviewId: review.reviewId, at: review.reviewedAt });
  return review;
}

export function latestReview(state, applicationId) {
  const list = Object.values(state.eligibilityReviews).filter((item) => item.applicationId === applicationId);
  list.sort((a, b) => a.revision - b.revision);
  return list[list.length - 1] || null;
}

/** 最新复核结论才有效；旧版本的"通过"不能覆盖后来的"不适用"。 */
export function currentEligibility(state, personId, activityId) {
  let best = null;
  for (const application of Object.values(state.eligibility)) {
    if (application.personId !== personId || application.activityId !== activityId) continue;
    const review = latestReview(state, application.applicationId);
    if (!review) continue;
    if (!best || review.reviewedAt > best.review.reviewedAt ||
        (review.reviewedAt === best.review.reviewedAt && review.revision > best.review.revision)) {
      best = { application, review };
    }
  }
  return best;
}

/**
 * 免费权益替换。只处理尚未使用且属于活动免费范围的原付费项目；
 * 已入馆项目保留实际使用；其他未使用项目可以逐项办理。
 * 免费权益金额为 0，退款由原付费项目另行发起，不在此处抵扣或补差。
 */
export function replaceItems(state, catalog, actor, input) {
  assert(['buyer', 'acquirer', 'operations'].includes(actor.role), 'FORBIDDEN', '该身份不能申请权益替换');
  const order = state.orders[input.orderId];
  assert(order, 'NOT_FOUND', '订单不存在');
  if (actor.role !== 'operations') {
    assert(actor.id === order.buyerId || actor.id === order.purchaserId, 'FORBIDDEN', '只有购买人或付款人可以办理该订单的替换');
  }
  assert(order.status === 'paid', 'CONFLICT', '只有已支付订单可以办理替换');
  assert(!isPastDate(order.date), 'CONFLICT', '已过日期的订单不能替换');
  const activity = catalog.activityById(input.activityId || order.activityId);
  assert(activity, 'NOT_FOUND', '活动不存在');
  assert(activity.date === order.date, 'CONFLICT', '替换活动与订单日期不一致', { orderDate: order.date, activityDate: activity.date });

  const eligibility = currentEligibility(state, order.audienceId, activity.id);
  assert(eligibility, 'NOT_ELIGIBLE', '尚未形成有效主题资格');
  assert(eligibility.review.eligible, 'NOT_ELIGIBLE', '最新资格复核结论为不适用', { revision: eligibility.review.revision });

  const requested = input.itemIds;
  assert(Array.isArray(requested) && requested.length > 0, 'INVALID_REQUEST', '需要指定要替换的票项');
  assert(requested.length === new Set(requested).size, 'INVALID_REQUEST', '票项不能重复');
  const items = [];
  for (const itemId of requested) {
    const item = state.items[itemId];
    assert(item && item.orderId === order.orderId, 'NOT_FOUND', '票项不属于该订单：' + itemId);
    assert(!item.replacedByItemId, 'CONFLICT', '票项已经替换：' + itemId);
    assert(item.status === ITEM_VALID, 'ITEM_NOT_USABLE', '票项当前不可替换：' + itemId, { status: item.status });
    assert(!item.admissionId, 'ITEM_NOT_USABLE', '票项已经实际入场，不能按未使用替换：' + itemId);
    assert(item.origin === 'paid', 'ITEM_NOT_USABLE', '免费权益不能再替换：' + itemId);
    assert(catalog.isFreeVenue(activity.id, item.venue), 'NOT_ELIGIBLE', '场馆 ' + item.venue + ' 不在活动免费范围');
    items.push(item);
  }

  const created = [];
  for (const item of items) {
    const freeItem = {
      itemId: newId('item'),
      orderId: order.orderId,
      audienceId: order.audienceId,
      venue: item.venue,
      date: item.date,
      slot: item.slot,
      activityId: activity.id,
      amountMinor: 0,
      paidMinor: 0,
      refundedMinor: 0,
      status: ITEM_VALID,
      origin: 'free',
      replacesItemId: item.itemId,
      replacedByItemId: null,
      admissionId: null,
      refundId: null,
      createdAt: nowIso(),
      eligibilityReviewId: eligibility.review.reviewId,
      eligibilityRevision: eligibility.review.revision
    };
    state.items[freeItem.itemId] = freeItem;

    item.status = ITEM_REPLACED;
    item.replacedByItemId = freeItem.itemId;
    item.replacedAt = freeItem.createdAt;

    // 名额原子转移：不额外占名额，也不会在替换途中释放给他人。
    const moved = transferSlot(state, item.itemId, freeItem);
    if (!moved) {
      const venue = catalog.venue(item.venue);
      const used = activeSlots(state, item.date, item.venue, item.slot).length;
      assert(venue && used < venue.capacity, 'SOLD_OUT', '场馆当日时段名额已售完，无法形成免费权益', {
        venue: item.venue,
        capacity: venue ? venue.capacity : 0
      });
      addSlot(state, freeItem);
    }
    order.itemIds.push(freeItem.itemId);
    created.push(freeItem);
  }

  assertGateCoverage(state, catalog, order);
  return {
    order,
    replaced: items,
    freeItems: created,
    refundable: items.map((item) => ({
      itemId: item.itemId,
      venue: item.venue,
      amountMinor: item.amountMinor,
      refundedMinor: item.refundedMinor
    })),
    note: '替换本身不退款、不补收；原付费项目可另行按原项金额原路退费。'
  };
}

function assertGateCoverage(state, catalog, order) {
  const current = order.itemIds
    .map((itemId) => state.items[itemId])
    .filter((item) => item.status === ITEM_VALID || item.status === ITEM_USED);
  for (const item of current) {
    const venue = catalog.venue(item.venue);
    if (!venue || !venue.requires) continue;
    const gate = findCurrentItem(state, order.audienceId, order.date, venue.requires, { slots: [item.slot] });
    assert(gate, 'GATE_REQUIRED', '分馆 ' + item.venue + ' 需要同日大门权益，替换不能撤掉唯一大门', {
      requiredVenue: venue.requires
    });
  }
}

/**
 * 资格更正为不适用。影响范围由有权人员确认：
 * - 尚未使用的免费项目停止使用，并给购买人"补款或取消"的明确待办；
 * - 已实际入场的免费项目保留入场事实，后续费用登记待处理，不再扣款；
 * - 不自动恢复任何已退款的旧付费票，也不直接撤销已确认的免费权益并再次收费。
 */
export function correctEligibility(state, catalog, actor, input) {
  assert(['eligibility', 'operations'].includes(actor.role), 'FORBIDDEN', '只有复核员或运营能更正资格');
  const application = state.eligibility[input.applicationId];
  assert(application, 'NOT_FOUND', '资格申请不存在');
  assert(application.submittedBy !== actor.id, 'FORBIDDEN', '提交人不能自行更正资格');

  const review = reviewEligibility(state, catalog, actor, {
    applicationId: application.applicationId,
    expectedRevision: input.expectedRevision,
    eligible: false,
    material: input.material,
    note: input.note || '资格更正为不适用'
  });
  const scope = {
    orderIds: Array.isArray(input.orderIds) ? [...input.orderIds] : null,
    itemIds: Array.isArray(input.itemIds) ? [...input.itemIds] : null
  };

  const scopeOrderIds = Array.isArray(input.orderIds) ? input.orderIds : null;
  const scopeItemIds = Array.isArray(input.itemIds) ? input.itemIds : null;
  if (scopeOrderIds) {
    for (const orderId of scopeOrderIds) {
      const scoped = state.orders[orderId];
      assert(scoped && scoped.audienceId === application.personId, 'SCOPE_MISMATCH', '影响范围订单不属于该观众', { orderId });
    }
  }
  const affected = Object.values(state.items).filter((item) => {
    if (item.audienceId !== application.personId) return false;
    if (item.activityId !== application.activityId) return false;
    if (item.origin !== 'free') return false;
    if (scopeOrderIds && !scopeOrderIds.includes(item.orderId)) return false;
    if (scopeItemIds && !scopeItemIds.includes(item.itemId)) return false;
    return true;
  });

  const revoked = [];
  const keptUsed = [];
  const revokedSet = new Set();
  for (const item of affected) {
    if (item.status === ITEM_USED) {
      keptUsed.push(item.itemId);
      continue;
    }
    if (item.status !== ITEM_VALID) continue;
    revokedSet.add(item.itemId);
    revoked.push(item.itemId);
  }

  // 大门被停用时，仍依赖它的同日免费分馆也必须一并停用，
  // 否则会留下"没有大门却能进分馆"的凭证。
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of Object.values(state.items)) {
      if (item.audienceId !== application.personId || item.activityId !== application.activityId) continue;
      if (item.origin !== 'free' || item.status !== ITEM_VALID) continue;
      if (revokedSet.has(item.itemId)) continue;
      const venue = catalog.venue(item.venue);
      if (!venue?.requires) continue;
      const gateGone = revokedSet.has(findGateItemId(state, item.audienceId, item.date, item.slot, venue.requires));
      if (!gateGone) continue;
      const gateStillValid = Object.values(state.items).some((other) =>
        other.audienceId === item.audienceId && other.date === item.date && other.slot === item.slot &&
        other.venue === venue.requires && (other.status === ITEM_VALID || other.status === ITEM_USED) &&
        !revokedSet.has(other.itemId));
      if (gateStillValid) continue;
      revokedSet.add(item.itemId);
      revoked.push(item.itemId);
      changed = true;
    }
  }

  const affectedOrders = new Set();
  for (const itemId of revoked) {
    const item = state.items[itemId];
    item.status = ITEM_REVOKED;
    item.revokedAt = nowIso();
    item.revokedReason = 'eligibility_corrected';
    item.revocationReviewId = review.reviewId;
    releaseSlotFor(state, item.itemId, 'revoked');
    affectedOrders.add(item.orderId);
  }

  const tasks = [];
  for (const orderId of affectedOrders) {
    const order = state.orders[orderId];
    const orderRevoked = revoked.map((itemId) => state.items[itemId]).filter((item) => item.orderId === orderId);
    const options = orderRevoked.map((item) => {
      const original = item.replacesItemId ? state.items[item.replacesItemId] : null;
      // 原付费项目退过钱的，恢复付费权益必须按已退金额明示补款；
      // 原项目没退过钱的，钱仍在票务方，直接恢复付费权益、不再收一次。
      const refundedMinor = original ? original.refundedMinor || 0 : 0;
      return {
        itemId: item.itemId,
        venue: item.venue,
        amountMinor: refundedMinor,
        originalItemId: original ? original.itemId : null,
        originalRefundedMinor: refundedMinor,
        offerId: original ? original.offerId : null,
        choices: refundedMinor > 0 ? ['supplement', 'cancel'] : ['restore', 'cancel'],
        note: refundedMinor > 0
          ? '原付费项目已退款，恢复需按已退金额补款。'
          : '原付费项目未退款，可直接恢复付费权益，不再收费。'
      };
    });
    const taskId = newId('task');
    state.tasks[taskId] = {
      taskId,
      type: 'eligibility_correction',
      status: 'open',
      responsibility: 'operations',
      orderId,
      personId: application.personId,
      itemIds: orderRevoked.map((item) => item.itemId),
      amountMinor: sum(options.map((option) => option.amountMinor)),
      choices: [...new Set(options.flatMap((option) => option.choices))],
      options,
      message: '资格复核更正为不适用：未使用的免费项目已停止继续使用。请购买人按原项金额明确选择补款、恢复或取消；不会自动恢复已退款的旧付费票，也不会直接再次扣款。',
      createdAt: nowIso()
    };
    tasks.push(taskId);
  }

  for (const itemId of keptUsed) {
    const item = state.items[itemId];
    const taskId = newId('task');
    state.tasks[taskId] = {
      taskId,
      type: 'used_after_correction',
      status: 'open',
      responsibility: 'operations',
      orderId: item.orderId,
      personId: application.personId,
      itemIds: [itemId],
      amountMinor: 0,
      choices: [],
      message: '该免费项目已实际入场，入场事实保留。后续费用由运营登记待处理，不得再次扣款。',
      createdAt: nowIso()
    };
    tasks.push(taskId);
  }

  return {
    reviewId: review.reviewId,
    revision: review.revision,
    scope,
    revoked,
    keptUsed,
    affectedOrders: [...affectedOrders],
    tasks,
    note: scope.orderIds || scope.itemIds
      ? '按确认的影响范围处理；范围外未使用的免费项目未停止，需另行复核。'
      : '未限定影响范围，按该观众该活动的全部免费项目处理。'
  };
}

function findGateItemId(state, audienceId, date, slot, gateVenue) {
  const candidates = Object.values(state.items).filter((item) =>
    item.audienceId === audienceId && item.date === date && item.slot === slot &&
    item.venue === gateVenue && (item.status === ITEM_VALID || item.status === ITEM_USED));
  candidates.sort((a, b) => (a.status === b.status ? 0 : a.status === ITEM_VALID ? -1 : 1));
  return candidates[0] ? candidates[0].itemId : null;
}

/**
 * 更正待办的处理结果。补款走新的明示支付流程：先形成待支付的补款单，
 * 收到收款回执后才生成新的付费票项；取消只结束待办。
 * 两者都不恢复已退款的旧票，也不静默扣款。
 */
export function resolveCorrectionTask(state, catalog, actor, input) {
  assert(['buyer', 'acquirer', 'operations'].includes(actor.role), 'FORBIDDEN', '该身份不能处理更正待办');
  const task = state.tasks[input.taskId];
  assert(task, 'NOT_FOUND', '待办不存在');
  assert(task.status === 'open', 'CONFLICT', '待办已处理');
  assert(task.type === 'eligibility_correction', 'CONFLICT', '该待办不接受此处理方式');
  const order = state.orders[task.orderId];
  assert(order, 'NOT_FOUND', '订单不存在');
  if (actor.role !== 'operations') {
    assert(actor.id === order.buyerId || actor.id === order.purchaserId, 'FORBIDDEN', '只有购买人或付款人可以处理该待办');
  }
  if (input.decision === 'cancel') {
    task.status = 'resolved';
    task.decision = { choice: 'cancel', by: actor.id, at: nowIso() };
    task.resolvedAt = nowIso();
    return { task, supplements: [] };
  }
  assert(['supplement', 'restore'].includes(input.decision), 'INVALID_REQUEST', '只能选择补款、恢复或取消');
  const choice = (input.items || []).map((entry) => entry.itemId);
  assert(choice.length > 0, 'INVALID_REQUEST', '需要选择要处理的项目');
  const created = [];
  for (const entry of input.items) {
    const option = (task.options || []).find((candidate) => candidate.itemId === entry.itemId);
    assert(option, 'INVALID_REQUEST', '项目不在该待办范围');
    assert(entry.venue === undefined || entry.venue === option.venue, 'INVALID_REQUEST', '项目场馆不一致');
    if (option.amountMinor > 0) {
      assert(input.decision === 'supplement', 'INVALID_REQUEST', '原项目已退款，恢复需走补款');
    } else {
      assert(input.decision === 'restore', 'INVALID_REQUEST', '原项目未退款，可直接恢复、无需补款');
    }
    const venue = catalog.venue(option.venue);
    assert(venue, 'NOT_FOUND', '场馆不存在');
    const amountMinor = option.amountMinor;
    assert(Number.isInteger(amountMinor) && amountMinor >= 0, 'STATE_CONFLICT', '补款金额异常');
    assertNoTie(state, order.audienceId, order.date, option.venue, order.orderId);
    const supplement = {
      supplementId: newId('supp'),
      taskId: task.taskId,
      orderId: order.orderId,
      audienceId: order.audienceId,
      venue: option.venue,
      date: order.date,
      slot: order.slot,
      amountMinor,
      originalItemId: option.originalItemId || null,
      status: amountMinor === 0 ? 'no_payment_required' : 'pending_payment',
      createdBy: actor.id,
      createdAt: nowIso(),
      paymentId: null,
      itemId: null,
      offerId: option.offerId || null
    };
    state.supplements ||= {};
    state.supplements[supplement.supplementId] = supplement;
    if (amountMinor === 0) {
      // 原付费项目没退过：直接恢复一张新的付费权益，不再收钱，也不碰已退的旧票。
      try {
        const item = issueSupplementItem(state, catalog, order, supplement);
        supplement.itemId = item.itemId;
        supplement.status = 'fulfilled';
      } catch (error) {
        if (!['SOLD_OUT', 'DUPLICATE_ENTITLEMENT', 'GATE_REQUIRED'].includes(error.code)) throw error;
        supplement.status = 'blocked';
        supplement.blockedReason = error.code;
        const taskId = newId('task');
        state.tasks[taskId] = {
          taskId,
          type: 'restore_blocked',
          status: 'open',
          responsibility: 'operations',
          orderId: order.orderId,
          personId: order.audienceId,
          itemIds: [option.itemId],
          amountMinor: 0,
          choices: ['manual'],
          message: '恢复付费权益时名额或依附条件不满足，需运营按现场情况处理；未产生新的收款。',
          createdAt: nowIso()
        };
      }
    }
    created.push(supplement);
  }
  task.status = 'resolved';
  task.decision = { choice: input.decision, by: actor.id, at: nowIso(), supplements: created.map((item) => item.supplementId) };
  task.resolvedAt = nowIso();
  return { task, supplements: created };
}

/**
 * 补款支付回执：金额必须与待办给出的原项金额一致；成功后生成新的付费票项，
 * 不是恢复旧票，也不产生免费权益。
 */
export function applySupplementPayment(state, catalog, receipt) {
  state.supplements ||= {};
  const supplement = Object.values(state.supplements).find((item) => item.supplementId === receipt.supplementId);
  assert(supplement, 'NOT_FOUND', '补款单不存在');
  if (supplement.status === 'paid' && supplement.paymentId === receipt.paymentId) {
    return { supplement, item: state.items[supplement.itemId], replayed: true };
  }
  assert(supplement.status === 'pending_payment', 'CONFLICT', '补款单不处于待支付状态');
  assert(Number.isInteger(receipt.amountMinor) && receipt.amountMinor === supplement.amountMinor, 'AMOUNT_MISMATCH', '补款金额与原项金额不一致', {
    expectedMinor: supplement.amountMinor
  });
  const order = state.orders[supplement.orderId];
  assert(order, 'NOT_FOUND', '订单不存在');
  let item;
  try {
    item = issueSupplementItem(state, catalog, order, supplement);
  } catch (error) {
    if (!['SOLD_OUT', 'DUPLICATE_ENTITLEMENT', 'GATE_REQUIRED'].includes(error.code)) throw error;
    // 钱已经到账但不能形成权益：登记未生效资金与财务待办，绝不吞掉这笔钱。
    supplement.status = 'unapplied';
    supplement.paymentId = receipt.paymentId;
    supplement.blockedReason = error.code;
    supplement.lastError = error.message;
    supplement.attempts = (supplement.attempts || 0) + 1;
    const taskId = newId('task');
    state.tasks[taskId] = {
      taskId,
      type: 'unapplied_supplement',
      status: 'open',
      responsibility: 'finance',
      orderId: order.orderId,
      personId: order.audienceId,
      itemIds: [supplement.supplementId],
      paymentId: receipt.paymentId,
      amountMinor: supplement.amountMinor,
      choices: ['refund_original', 'manual'],
      message: '补款已收到但无法形成权益（' + error.message + '）。资金需核实并原路退回或由运营人工处理，不能生成第二份权益。',
      createdAt: nowIso()
    };
    return { supplement, item: null, replayed: false, taskId };
  }
  supplement.status = 'paid';
  supplement.paymentId = receipt.paymentId;
  supplement.itemId = item.itemId;
  return { supplement, item, replayed: false };
}

function issueSupplementItem(state, catalog, order, supplement) {
  const venue = catalog.venue(supplement.venue);
  const capacity = venue ? venue.capacity : 0;
  assert(activeSlots(state, supplement.date, supplement.venue, supplement.slot).length + 1 <= capacity, 'SOLD_OUT', '场馆名额已售完');
  assertNoTie(state, supplement.audienceId, supplement.date, supplement.venue, order.orderId);
  const original = supplement.originalItemId ? state.items[supplement.originalItemId] : null;
  const restore = supplement.amountMinor === 0;
  const itemId = newId('item');
  const item = {
    itemId,
    orderId: order.orderId,
    audienceId: supplement.audienceId,
    venue: supplement.venue,
    date: supplement.date,
    slot: supplement.slot,
    activityId: null,
    // 恢复未退款的原项目时沿用原项金额作为票面价值，但没有新的收款；
    // 补款恢复时金额就是本次明示补收的金额。
    amountMinor: restore && original ? original.amountMinor : supplement.amountMinor,
    paidMinor: restore ? 0 : supplement.amountMinor,
    refundedMinor: 0,
    status: ITEM_VALID,
    origin: restore ? 'restored' : 'paid',
    replacesItemId: null,
    replacedByItemId: null,
    restoredFromItemId: restore ? original?.itemId || null : null,
    admissionId: null,
    refundId: null,
    createdAt: nowIso(),
    supplementId: supplement.supplementId
  };
  if (restore && original) original.restoredByItemId = itemId;
  state.items[itemId] = item;
  addSlot(state, item);
  order.itemIds.push(itemId);
  return item;
}

/**
 * 补款后撤掉免费资格的守卫：一旦实际入场，不能按未使用撤权退款。
 */
export function assertUnused(state, itemId) {
  const item = state.items[itemId];
  assert(item, 'NOT_FOUND', '票项不存在');
  assert(!item.admissionId && item.status !== ITEM_USED, 'ITEM_NOT_USABLE', '已实际入场的项目不能按未使用处理', {
    itemId,
    status: item.status
  });
}
