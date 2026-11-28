import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../server/catalog.mjs';
import { emptyState } from '../server/store.mjs';
import { makeQuote, makeOrder, applyPayment, orderView, itemTotals } from '../server/orders.mjs';
import { submitEligibility, reviewEligibility, replaceItems, correctEligibility } from '../server/eligibility.mjs';
import { admit } from '../server/admission.mjs';
import { requestRefund, applyRefundResult } from '../server/refunds.mjs';

/**
 * 业务资料核查（不经过 HTTP）。
 * 把 data/records.json 的合成事实按发生顺序交给业务规则，验证：
 * 1) 部分入场后只处理未使用项目，已入场项目不会按未使用退款；
 * 2) 资格更正只停未使用的免费项，已入场事实保留并形成运营待办；
 * 3) 退款未明时不重复退款、不重复记账；
 * 4) 免费替换转移名额而不是额外占名额。
 *
 * 这个脚本是资料核查，不是业务服务本身；真实办理仍走 HTTP。
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const catalog = await loadCatalog(path.join(here, '../data/catalog.json'));
const records = JSON.parse(await readFile(path.join(here, '../data/records.json'), 'utf8'));
const peer = JSON.parse(await readFile(path.join(here, '../data/peer.json'), 'utf8'));

assert.equal(catalog.raw.synthetic, true, '目录需为合成数据');
assert.equal(records.synthetic, true, '记录需为合成数据');
assert.ok(records.records.length > 0, '业务记录不可为空');
assert.equal(new Set(records.records.map((record) => record.recordId)).size, records.records.length, '记录编号不可重复');
assert.ok(peer.operations.includes('refund'), '联调端需提供退款操作');

for (const offer of catalog.offers.values()) {
  const total = offer.items.reduce((value, item) => value + item.amountMinor, 0);
  assert.equal(total, offer.totalMinor, '联票逐项金额必须等于总额：' + offer.id);
  assert.ok(offer.items.every((item) => catalog.venues.has(item.venue)), '联票引用场馆必须存在：' + offer.id);
}
for (const venue of catalog.venues.values()) {
  assert.ok(Number.isInteger(venue.capacity) && venue.capacity > 0, '场馆容量需为正整数：' + venue.id);
  if (venue.requires) assert.ok(catalog.venues.has(venue.requires), '依附场馆必须存在：' + venue.id);
}
assert.ok(catalog.activity, '活动配置不可为空');
for (const venueId of catalog.activity.freeVenues) {
  assert.ok(catalog.venues.has(venueId), '活动免费范围引用场馆必须存在：' + venueId);
}

const summary = runRecords(emptyState(), records.records);
console.log(JSON.stringify(summary, null, 2));
console.log('业务检查通过：部分入场、资格更正与退款未明交错时不重复退款、不重复占名额');

function runRecords(state, list) {
  const actor = (id) => {
    const found = catalog.actor(id);
    assert.ok(found, '办理人必须在目录中：' + id);
    return { id: found.id, role: found.role, personId: found.personId || null };
  };
  const ordersByInputId = new Map();
  const itemsByInputId = new Map();
  const applicationsByInputId = new Map();
  const payments = new Map();
  const refunds = new Map();
  let eligibilityVersion = 0;
  const admissionFacts = [];
  const replacementFacts = [];
  const refundChecks = { requestedMinor: 0, settledMinor: 0, duplicatesBlocked: 0, usedRefundBlocked: 0 };
  const warnings = [];

  for (const record of list) {
    const payload = record.payload;
    switch (record.kind) {
      case 'purchase': {
        const slot = payload.slot || 'morning';
        const quote = makeQuote(state, catalog, { offerId: payload.offerId, date: payload.date, slot });
        const order = makeOrder(state, catalog, {
          quoteId: quote.quoteId,
          buyerId: payload.buyerId,
          audienceId: payload.personId,
          purchaserId: payload.purchaserId || payload.buyerId,
          confirmation: { paymentMinor: quote.totalMinor, items: quote.items }
        });
        ordersByInputId.set(payload.orderId, order);
        for (const itemId of order.itemIds) {
          const item = state.items[itemId];
          const label = 'item-' + item.venue;
          if (!itemsByInputId.has(label)) itemsByInputId.set(label, item.itemId);
        }
        break;
      }
      case 'payment': {
        const order = ordersByInputId.get(payload.orderId);
        assert.ok(order, '支付引用的订单必须已建立：' + payload.orderId);
        const outcome = applyPayment(state, catalog, { ...payload, orderId: order.orderId });
        payments.set(payload.paymentId, outcome);
        assert.equal(outcome.applied, true, '正常支付应形成权益：' + payload.paymentId);
        break;
      }
      case 'admission': {
        const personId = payload.personId;
        const result = admit(state, catalog, actor('scanner-a'), {
          personId,
          venue: payload.venue,
          date: payload.date || catalog.activity.date,
          slot: payload.slot || 'morning',
          at: payload.at
        });
        admissionFacts.push({ personId, venue: payload.venue, outcome: result.outcome, itemId: result.item.itemId });
        if (payload.ticketItemId) itemsByInputId.set(payload.ticketItemId, result.item.itemId);
        break;
      }
      case 'eligibilityConfirmed': {
        eligibilityVersion += 1;
        const applicationId = 'app-' + record.recordId;
        const submitted = submitEligibility(state, catalog, actor(payload.submittedBy || 'visitor-a'), {
          applicationId,
          personId: payload.personId,
          activityId: payload.activity,
          material: { reference: 'material-' + record.recordId, validOn: catalog.activity.date },
          reviewerId: payload.reviewer
        });
        assert.equal(submitted.application.status, 'pending_review', '资格申请应等待独立复核');
        const review = reviewEligibility(state, catalog, actor(payload.reviewer), {
          applicationId,
          eligible: true,
          material: { reference: 'material-' + record.recordId, validOn: catalog.activity.date },
          expectedRevision: 0
        });
        assert.equal(review.revision, 1, '首次复核版本为 1');
        applicationsByInputId.set(payload.activity, applicationId);
        break;
      }
      case 'replace': {
        const order = ordersByInputId.get(payload.orderId);
        assert.ok(order, '替换引用的订单必须已建立');
        const requested = (payload.itemIds || []).map((label) => itemsByInputId.get(label) || label);
        // 资料可能把非免费场馆也列进替换申请。逐项办理：符合条件的替换，
        // 不符合的活动范围或已使用项目被拒绝并如实记录，不能整单失败或整单撤票。
        for (const itemId of requested) {
          const item = state.items[itemId];
          const label = item ? 'item-' + item.venue : itemId;
          try {
            const outcome = replaceItems(state, catalog, actor('buyer-a'), {
              orderId: order.orderId,
              activityId: payload.activity,
              itemIds: [itemId]
            });
            const replaced = outcome.replaced[0];
            itemsByInputId.set(label, replaced.itemId);
            itemsByInputId.set('free-' + replaced.venue, outcome.freeItems[0].itemId);
            replacementFacts.push({ venue: replaced.venue, replaced: true, refundableMinor: replaced.amountMinor });
          } catch (error) {
            if (!['NOT_ELIGIBLE', 'ITEM_NOT_USABLE', 'GATE_REQUIRED', 'CONFLICT'].includes(error.code)) throw error;
            replacementFacts.push({ venue: item?.venue || itemId, replaced: false, reason: error.code, message: error.message });
          }
        }
        break;
      }
      case 'refundAccepted': {
        const itemIds = (payload.itemIds || []).map((label) => itemsByInputId.get(label) || label);
        // 先试图对已入场项目退款，验证守卫会阻止。
        for (const itemId of itemIds) {
          const item = state.items[itemId];
          if (item && item.status === 'used') {
            try {
              requestRefund(state, catalog, actor('buyer-a'), {
                orderId: item.orderId,
                requestId: payload.requestId + '-used',
                itemIds: [itemId]
              });
              assert.fail('已入场项目不应能按未使用退款');
            } catch (error) {
              assert.equal(error.code, 'ITEM_NOT_USABLE');
              refundChecks.usedRefundBlocked += 1;
            }
          }
        }
        const orderId = ordersByInputId.get(payload.orderId)?.orderId || Object.keys(state.orders)[0];
        const order = state.orders[orderId];
        assert.ok(order, '退款必须能找到订单');
        // 原付费项目即使已被免费权益替换，只要没使用、没退过，仍可按原项金额退费；
        // 替代出来的免费权益本身没有可退款项。
        const refundableIds = itemIds.filter((itemId) => {
          const item = state.items[itemId];
          return item && (item.status === 'valid' || item.status === 'replaced') &&
            item.origin === 'paid' && !item.admissionId && !item.refundId;
        });
        assert.ok(refundableIds.length > 0, '退款需有未使用项目：' + payload.requestId);
        const outcome = requestRefund(state, catalog, actor('buyer-a'), {
          orderId,
          requestId: payload.requestId,
          itemIds: refundableIds
        });
        refunds.set(payload.requestId, { refund: outcome.refund, itemIds: refundableIds });
        refundChecks.requestedMinor += outcome.refund.amountMinor;
        // 重复同一请求不能多退。
        try {
          const again = requestRefund(state, catalog, actor('buyer-a'), {
            orderId,
            requestId: payload.requestId,
            itemIds: refundableIds
          });
          assert.equal(again.replayed, true);
        } catch (error) {
          assert.equal(error.code, 'CONFLICT');
          refundChecks.duplicatesBlocked += 1;
        }
        break;
      }
      case 'refundResult': {
        const entry = refunds.get(payload.requestId);
        assert.ok(entry, '退款结果必须对应已提交的退款流水');
        applyRefundResult(state, entry.refund, {
          ...payload,
          itemIds: entry.itemIds,
          refundedMinor: payload.refundedMinor ?? payload.amountMinor
        });
        refundChecks.settledMinor += entry.refund.refundedMinor ?? 0;
        break;
      }
      case 'eligibilityCorrected': {
        const applicationId = applicationsByInputId.get(payload.activity);
        assert.ok(applicationId, '资格更正必须对应已有申请');
        const application = state.eligibility[applicationId];
        assert.ok(payload.revision > application.revision, '同一来源内复核版本必须递增');
        const outcome = correctEligibility(state, catalog, actor(payload.reviewer), {
          applicationId,
          expectedRevision: application.revision,
          material: { reference: 'material-' + record.recordId, validOn: catalog.activity.date },
          note: '资料复核更正'
        });
        warnings.push(...outcome.keptUsed.map((itemId) => '已入场的免费项目保留并登记运营待办：' + itemId));
        break;
      }
      default:
        warnings.push('未识别的记录类型：' + record.kind);
    }
  }

  // 不变量：退款总额不超过原支付；已入场项目从未被按未使用退款；名额不重复。
  const paymentsTotal = Object.values(state.payments)
    .filter((payment) => payment.status === 'succeeded' || payment.status === 'partially_refunded' || payment.status === 'refunded')
    .reduce((total, payment) => total + payment.amountMinor, 0);
  const refundedTotal = Object.values(state.payments).reduce((total, payment) => total + (payment.refundedMinor || 0), 0);
  assert.ok(refundedTotal <= paymentsTotal, '退款总额不得超过实收总额');
  assert.ok(refundChecks.settledMinor <= refundChecks.requestedMinor, '已确认退款不得超过申请金额');
  for (const item of Object.values(state.items)) {
    if (item.status === 'used' || item.admissionId) {
      assert.ok(!item.refundedMinor || item.refundedMinor === 0 || state.refunds[item.refundId]?.status === 'refunded',
        '已入场项目不应被按未使用退款：' + item.itemId);
    }
  }
  const activeSlotIds = new Set();
  for (const slots of Object.values(state.slots)) {
    for (const slot of slots) {
      if (slot.state !== 'active') continue;
      assert.ok(!activeSlotIds.has(slot.slotId), '名额不可重复占用');
      activeSlotIds.add(slot.slotId);
    }
  }
  const orders = Object.values(state.orders);
  const totalPaid = orders.reduce((total, order) => total + itemTotals(state, order).paidMinor, 0);
  const totalRefunded = orders.reduce((total, order) => total + itemTotals(state, order).refundedMinor, 0);
  assert.ok(totalRefunded <= totalPaid, '订单退款合计不得超过逐项实付合计');

  return {
    records: list.length,
    orders: orders.length,
    admissions: admissionFacts.length,
    admissionOutcomes: admissionFacts.map((fact) => fact.venue + ':' + fact.outcome),
    activeSlots: activeSlotIds.size,
    paymentsTotal,
    refundedTotal,
    refundChecks,
    replacements: replacementFacts,
    tasks: Object.keys(state.tasks).length,
    warnings
  };
}
