import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, purchase, confirmEligibility, fixedNow, clearNow } from '../support/test-helpers.mjs';

test.beforeEach(() => fixedNow('2026-12-02T08:00:00+08:00'));
test.afterEach(() => clearNow());

async function itemOf(app, orderId, venue) {
  const order = await app.call('GET', '/orders/' + orderId, 'ops-a');
  return order.body.items.find((item) => item.venue === venue);
}

test('检票是联网判定的确定结果：重复扫码返回同一入场记录', async () => {
  const app = await startApp();
  try {
    await purchase(app);
    const first = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.outcome, 'admitted');
    const second = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.outcome, 'already_used');
    assert.equal(second.body.admission.admissionId, first.body.admission.admissionId);
  } finally {
    await app.stop();
  }
});

test('替换与检票并发时，现场总能拿到可检凭证', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    await confirmEligibility(app, { applicationId: 'app-race' });
    const clock = await itemOf(app, order.orderId, 'clock');

    const admissions = [];
    for (let index = 0; index < 6; index += 1) {
      admissions.push(app.call('POST', '/admissions', 'scanner-a', {
        personId: 'person-a', venue: 'clock', date: '2026-12-02', slot: 'morning'
      }));
    }
    const replacement = app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [clock.itemId]
    });
    const [replaced, ...scans] = await Promise.all([replacement, ...admissions]);
    // 两种合法结果：检票先到则替换被拒（已入场不能按未使用替换）；
    // 替换先到则检票改走新的免费权益。不能两边都成功却形成两份可用凭证。
    if (replaced.status === 200) {
      assert.equal(replaced.body.freeItems.length, 1);
      assert.equal(replaced.body.freeItems[0].status, 'valid');
    } else {
      assert.equal(replaced.status, 409);
      assert.equal(replaced.body.code, 'ITEM_NOT_USABLE');
    }
    const outcomes = scans.map((scan) => scan.body);
    assert.ok(outcomes.every((response) => ['admitted', 'already_used'].includes(response.outcome)));
    assert.equal(new Set(outcomes.map((response) => response.admission.admissionId)).size, 1, '只能形成一次实际入场');

    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    const clockPasses = passes.body.passes.filter((pass) => pass.venue === 'clock');
    assert.equal(clockPasses.length, 1, '同一观众同日同馆只出现一份当前凭证');
  } finally {
    await app.stop();
  }
});

test('大门依附：没有有效大门不能进分馆，也不能只替换分馆', async () => {
  const app = await startApp();
  try {
    // 单独购买 clock（无大门）会在支付时被拒并进入资金待办。
    const quote = await app.call('POST', '/quotes', 'buyer-a', { offerId: 'clock-only', date: '2026-12-02', slot: 'morning' });
    const order = await app.call('POST', '/orders', 'buyer-a', {
      quoteId: quote.body.quoteId, audienceId: 'person-c',
      confirmation: { paymentMinor: 800, items: quote.body.items }
    });
    const paid = await app.call('POST', '/payments', 'acquirer-a', {
      paymentId: 'pay-clock-only', orderId: order.body.orderId, amountMinor: 800
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.applied, false);
    assert.equal(paid.body.task.type, 'unapplied_payment');
    const scan = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-c', venue: 'clock', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(scan.status, 404);
  } finally {
    await app.stop();
  }
});

test('复核员不能查看订单消费；观众只能看本人；代购人可办自己付款的退款', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app, { actor: 'acquirer-a' });
    const items = (await app.call('GET', '/orders/' + order.orderId, 'ops-a')).body.items;
    const clock = items.find((item) => item.venue === 'clock');

    const reviewerView = await app.call('GET', '/orders/' + order.orderId, 'reviewer-a');
    assert.equal(reviewerView.status, 403);
    const reviewerEligibility = await app.call('GET', '/eligibility/person-a', 'reviewer-a');
    assert.equal(reviewerEligibility.status, 200);
    assert.ok(!JSON.stringify(reviewerEligibility.body).includes('amountMinor'), '资格视图不含消费金额');

    const otherVisitor = await app.call('GET', '/orders/' + order.orderId, 'visitor-b');
    assert.equal(otherVisitor.status, 403);
    const selfVisitor = await app.call('GET', '/orders/' + order.orderId, 'visitor-a');
    assert.equal(selfVisitor.status, 200);

    const proxyRefund = await app.call('POST', '/refunds', 'acquirer-a', {
      orderId: order.orderId, requestId: 'refund-proxy', itemIds: [clock.itemId]
    });
    assert.equal(proxyRefund.status, 201, '代购人可办理其支付的退款');

    // 与该单无关的购买人/代购人都不能动这笔钱。
    const outsiderBuyer = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-outsider-buyer', itemIds: [items.find((item) => item.venue === 'special').itemId]
    });
    assert.equal(outsiderBuyer.status, 403);
    const outsiderAcquirer = await app.call('POST', '/refunds', 'acquirer-b', {
      orderId: order.orderId, requestId: 'refund-outsider', itemIds: [items.find((item) => item.venue === 'special').itemId]
    });
    assert.equal(outsiderAcquirer.status, 403);
  } finally {
    await app.stop();
  }
});

test('实名更正必须是同一人，不能用于转票', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const transfer = await app.call('POST', '/orders/' + order.orderId + '/identity', 'buyer-a', {
      personId: 'person-b', document: 'synthetic-b', confirmSamePerson: true
    });
    assert.equal(transfer.status, 409);
    assert.equal(transfer.body.code, 'IDENTITY_MISMATCH');

    const missingConfirm = await app.call('POST', '/orders/' + order.orderId + '/identity', 'buyer-a', {
      personId: 'person-a-alias', document: 'synthetic-a-corrected'
    });
    assert.equal(missingConfirm.status, 409);

    const corrected = await app.call('POST', '/orders/' + order.orderId + '/identity', 'buyer-a', {
      personId: 'person-a-alias', document: 'synthetic-a-corrected', confirmSamePerson: true, note: '证件换发'
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.equal(corrected.body.order.audienceId, 'person-a-alias');

    // 更正后仍按同一人查询到原凭证，入场记录延续。
    const passes = await app.call('GET', '/passes/person-a-alias/2026-12-02', 'scanner-a');
    assert.equal(passes.body.passes.length, 3);
    const oldPasses = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.equal(oldPasses.body.personalId, undefined);
    assert.equal(oldPasses.body.passes.length, 3, '旧编号仍解析到同一人');
  } finally {
    await app.stop();
  }
});

test('观众当天全景只列真正可用凭证，并给出订单逐项金额与待办', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const items = (await app.call('GET', '/orders/' + order.orderId, 'ops-a')).body.items;
    await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-snap', itemIds: [items.find((item) => item.venue === 'clock').itemId]
    });
    const snapshot = await app.call('GET', '/people/person-a/snapshot?date=2026-12-02', 'ops-a');
    assert.equal(snapshot.status, 200);
    // 退款在途不撤旧票：clock 仍可用，直到外部确认退款完成。
    assert.deepEqual(snapshot.body.passes.usableVenues.sort(), ['clock', 'special']);
    assert.deepEqual(snapshot.body.passes.usedVenues, ['gate']);
    assert.equal(snapshot.body.orders[0].totals.paidMinor, 6000);
    assert.equal(snapshot.body.refunds[0].amountMinor, 800);
  } finally {
    await app.stop();
  }
});

test('资格更正停用大门时，依赖它的免费分馆一并停用，不会留下无依附凭证', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const items = (await app.call('GET', '/orders/' + order.orderId, 'ops-a')).body.items;
    const gate = items.find((item) => item.venue === 'gate');
    const clock = items.find((item) => item.venue === 'clock');
    await confirmEligibility(app, { applicationId: 'app-cascade' });
    const replaced = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [gate.itemId, clock.itemId]
    });
    assert.equal(replaced.status, 200);
    const freeGate = replaced.body.freeItems.find((item) => item.venue === 'gate');
    const freeClock = replaced.body.freeItems.find((item) => item.venue === 'clock');

    const correction = await app.call('POST', '/eligibility/corrections', 'reviewer-a', {
      applicationId: 'app-cascade', expectedRevision: 1,
      material: { reference: 'm-cascade', validOn: '2026-12-02' }
    });
    assert.equal(correction.status, 200, JSON.stringify(correction.body));
    assert.ok(correction.body.revoked.includes(freeGate.itemId));
    assert.ok(correction.body.revoked.includes(freeClock.itemId), '大门停用时分馆一并停用');

    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(!passes.body.usableVenues.includes('clock'));
    assert.ok(!passes.body.usableVenues.includes('gate'));
  } finally {
    await app.stop();
  }
});

test('检票身份能查当日凭证但不能看订单消费明细', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.equal(passes.status, 200);
    assert.ok(!JSON.stringify(passes.body).includes('amountMinor'), '凭证视图不含金额');
    const snapshot = await app.call('GET', '/people/person-a/snapshot?date=2026-12-02', 'scanner-a');
    assert.equal(snapshot.status, 403);
    const orderView = await app.call('GET', '/orders/' + order.orderId, 'scanner-a');
    assert.equal(orderView.status, 403);
    const refunds = await app.call('GET', '/refunds', 'scanner-a');
    assert.equal(refunds.status, 403);
  } finally {
    await app.stop();
  }
});
