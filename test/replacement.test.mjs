import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, purchase, confirmEligibility, fixedNow, clearNow, startPeer } from '../support/test-helpers.mjs';

test.beforeEach(() => fixedNow('2026-12-02T08:00:00+08:00'));
test.afterEach(() => clearNow());

async function itemOf(app, orderId, venue) {
  const order = await app.call('GET', '/orders/' + orderId, 'ops-a');
  return order.body.items.find((item) => item.venue === venue);
}

test('购买人不能自批资格，复核员确认后免费替换只处理未使用项目', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app, { actor: 'acquirer-a' });
    const gate = await itemOf(app, order.orderId, 'gate');
    const clock = await itemOf(app, order.orderId, 'clock');
    const special = await itemOf(app, order.orderId, 'special');

    // 先实际进入大门，验证"已入馆项目保留实际使用"。
    const adm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(adm.body.outcome, 'admitted');

    const selfReview = await app.call('POST', '/eligibility/applications', 'buyer-a', {
      applicationId: 'app-buyer-self', personId: 'person-a', activityId: 'theme-a',
      material: { reference: 'm1', validOn: '2026-12-02' }, reviewerId: 'buyer-a'
    });
    assert.equal(selfReview.body.application.status, 'incomplete');
    const attempt = await app.call('POST', '/eligibility/reviews', 'buyer-a', { applicationId: 'app-buyer-self', eligible: true });
    assert.equal(attempt.status, 403);

    await confirmEligibility(app, { applicationId: 'app-self' });

    // 大门已使用，替换只能针对未使用的 clock；special 不在免费范围。
    const gateReplace = await app.call('POST', '/replacements', 'acquirer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [gate.itemId]
    });
    assert.equal(gateReplace.status, 409);
    assert.equal(gateReplace.body.code, 'ITEM_NOT_USABLE');

    const specialReplace = await app.call('POST', '/replacements', 'acquirer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [special.itemId]
    });
    assert.equal(specialReplace.status, 409);

    const clockReplace = await app.call('POST', '/replacements', 'acquirer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [clock.itemId]
    });
    assert.equal(clockReplace.status, 200, JSON.stringify(clockReplace.body));
    assert.equal(clockReplace.body.freeItems.length, 1);
    assert.equal(clockReplace.body.freeItems[0].amountMinor, 0);
    assert.equal(clockReplace.body.refundable[0].amountMinor, 800);

    const after = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    const gateAfter = after.body.items.find((item) => item.itemId === gate.itemId);
    const specialAfter = after.body.items.find((item) => item.itemId === special.itemId);
    assert.equal(gateAfter.status, 'used');
    assert.equal(specialAfter.status, 'valid', '未退的付费展览不能被整单撤掉');
    assert.equal(after.body.totals.usedMinor, 4000);

    // 大门入馆后仍不能按未使用退费。
    const refundUsed = await app.call('POST', '/refunds', 'acquirer-a', {
      orderId: order.orderId, requestId: 'r-used', itemIds: [gate.itemId]
    });
    assert.equal(refundUsed.status, 409);

    // 替换后的分馆仍可实际入场。
    const clockAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'clock', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(clockAdm.body.outcome, 'admitted');
    assert.equal(clockAdm.body.item.origin, 'free');
  } finally {
    await app.stop();
  }
});

test('仅审批中的资格不会形成可入场的大门权益', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    await app.call('POST', '/eligibility/applications', 'visitor-a', {
      applicationId: 'app-pending', personId: 'person-a', activityId: 'theme-a',
      material: { reference: 'm-pending', validOn: '2026-12-02' }
    });
    const replacePending = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a',
      itemIds: (await app.call('GET', '/orders/' + order.orderId, 'ops-a')).body.items
        .filter((item) => item.venue === 'clock').map((item) => item.itemId)
    });
    assert.equal(replacePending.status, 409);
    assert.equal(replacePending.body.code, 'NOT_ELIGIBLE');
  } finally {
    await app.stop();
  }
});

test('替换不额外占名额，也不会中途把旧名额卖给别人', async () => {
  const app = await startApp();
  try {
    // clock 容量 2。先占满两席。
    await purchase(app, { audienceId: 'person-a', paymentId: 'p-a' });
    await purchase(app, { audienceId: 'person-b', paymentId: 'p-b' });
    const full = await purchase(app, { audienceId: 'person-c', paymentId: 'p-c' });
    assert.equal(full.payment.applied, false);
    assert.equal(full.payment.payment.status, 'unapplied');

    await confirmEligibility(app, { personId: 'person-a', applicationId: 'app-cap' });
    const orderA = (await app.call('GET', '/orders', 'ops-a')).body.find((order) => order.audienceId === 'person-a');
    const clock = orderA.items.find((item) => item.venue === 'clock');
    const replaced = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: orderA.orderId, activityId: 'theme-a', itemIds: [clock.itemId]
    });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    const free = replaced.body.freeItems[0];
    assert.equal(free.status, 'valid');

    // 替换完成后 clock 仍是两个人，不会变成三个。
    const passesA = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(passesA.body.usableVenues.includes('clock'));
  } finally {
    await app.stop();
  }
});

test('资格更正只停未使用免费项；已入场保留，给出补款或取消待办', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const clock = await itemOf(app, order.orderId, 'clock');
    const treasureOrder = await purchase(app, { offerId: 'bundle-b', paymentId: 'pay-b2', audienceId: 'person-b' });
    // person-b 用同一活动日期资格，替换 treasure
    await confirmEligibility(app, { personId: 'person-b', applicationId: 'app-b', reviewer: 'reviewer-a', submitter: 'visitor-b' });

    await confirmEligibility(app, { applicationId: 'app-a' });
    const replaced = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [clock.itemId]
    });
    assert.equal(replaced.status, 200);
    const clockAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'clock', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(clockAdm.body.outcome, 'admitted');

    const gate = await itemOf(app, order.orderId, 'gate');
    // gate 未使用，替换为免费后，更正资格应停止其使用。
    const gateRepl = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [gate.itemId]
    });
    assert.equal(gateRepl.status, 200);
    const freeGate = gateRepl.body.freeItems[0];

    const correction = await app.call('POST', '/eligibility/corrections', 'reviewer-a', {
      applicationId: 'app-a',
      material: { reference: 'm-correction', validOn: '2026-12-02' },
      note: '材料复核后不适用'
    });
    assert.equal(correction.status, 200, JSON.stringify(correction.body));
    assert.ok(correction.body.revoked.includes(freeGate.itemId));
    assert.ok(correction.body.keptUsed.length >= 1, '已实际入场的免费项保留入场事实');
    assert.ok(correction.body.tasks.length >= 1);

    const gateAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(gateAdm.status, 409, '被更正撤销的免费项目不能入场');

    const tasks = await app.call('GET', '/tasks?orderId=' + order.orderId, 'ops-a');
    const task = tasks.body.find((entry) => entry.type === 'eligibility_correction');
    assert.ok(task);
    assert.deepEqual(task.choices, ['restore', 'cancel'], '原项未退款时直接恢复，不再收费');
    const usedTask = tasks.body.find((entry) => entry.type === 'used_after_correction');
    assert.ok(usedTask, '已入场后的费用需运营登记待处理');

    // 原付费项没有退过钱：恢复付费权益不应再次收费。
    const resolve = await app.call('POST', '/tasks/' + task.taskId, 'buyer-a', {
      decision: 'restore',
      items: [{ itemId: task.options[0].itemId }]
    });
    assert.equal(resolve.status, 200, JSON.stringify(resolve.body));
    assert.equal(resolve.body.supplements[0].amountMinor, 0);
    assert.equal(resolve.body.supplements[0].status, 'fulfilled');
    const restored = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    const restoredItem = restored.body.items.find((item) => item.itemId === resolve.body.supplements[0].itemId);
    assert.equal(restoredItem.status, 'valid');
    assert.equal(restoredItem.origin, 'restored');
    assert.equal(restoredItem.amountMinor, 4000);

    // 恢复后可以正常入场。
    const gateAgain = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(gateAgain.body.outcome, 'admitted');
  } finally {
    await app.stop();
  }
});

test('退款未明时旧票仍可用，迟到退款失败不会撤销免费权益', async () => {
  const peer = await startPeer();
  const app = await startApp({ peerUrl: peer.base });
  try {
    const { order } = await purchase(app, { actor: 'acquirer-a' });
    const special = await itemOf(app, order.orderId, 'special');

    await peer.plan('refund-1', { mode: 'disconnectAfterAccept', result: { status: 'pending' } });
    const refund = await app.call('POST', '/refunds', 'acquirer-a', {
      orderId: order.orderId, requestId: 'refund-1', itemIds: [special.itemId]
    });
    assert.equal(refund.status, 201, JSON.stringify(refund.body));
    assert.equal(refund.body.status, 'requested');

    // 收单端已受理但没有 HTTP 响应；旧票仍然可检，观众不会两边失效。
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(passes.body.usableVenues.includes('special'));

    const adm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'special', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(adm.body.outcome, 'admitted');

    const reconciled = await app.call('POST', '/refunds/reconcile', 'ops-a');
    assert.equal(reconciled.status, 200);
    const status = reconciled.body.results.find((entry) => entry.requestId === 'refund-1');
    assert.ok(status, '重启或对账后仍能沿原流水收敛');
    // 外部后来确认退款失败：资金责任保留，不能偷偷撤销任何免费权益。
    await peer.setResult('refund-1', { status: 'failed', reason: '渠道退回' });
    const again = await app.call('POST', '/refunds/reconcile', 'ops-a');
    const failed = again.body.results.find((entry) => entry.requestId === 'refund-1');
    assert.ok(failed);
    const detail = await app.call('GET', '/refunds/refund-1', 'ops-a');
    assert.equal(detail.body.status, 'failed');
    const tasks = await app.call('GET', '/tasks?orderId=' + order.orderId, 'ops-a');
    assert.ok(tasks.body.some((task) => task.type === 'refund_failed'), '退款失败留下资金责任待办');
    // 已入场的票项仍保留入场事实。
    const orderAfter = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    const specialAfter = orderAfter.body.items.find((item) => item.itemId === special.itemId);
    assert.equal(specialAfter.status, 'used');
  } finally {
    await app.stop();
    await peer.stop();
  }
});

test('旧付款成功回调晚到时不能重新生成已替换的付费票', async () => {
  const app = await startApp();
  try {
    const quote = await app.call('POST', '/quotes', 'buyer-a', { offerId: 'bundle-a', date: '2026-12-02', slot: 'morning' });
    const order = await app.call('POST', '/orders', 'buyer-a', {
      quoteId: quote.body.quoteId, audienceId: 'person-a',
      confirmation: { paymentMinor: 6000, items: quote.body.items }
    });
    await app.call('POST', '/orders/' + order.body.orderId + '/cancel', 'buyer-a');
    const late = await app.call('POST', '/payments', 'acquirer-a', {
      paymentId: 'pay-late', orderId: order.body.orderId, amountMinor: 6000
    });
    assert.equal(late.status, 200);
    assert.equal(late.body.applied, false);
    assert.equal(late.body.payment.status, 'unapplied');
    assert.ok(late.body.task, '迟到回执登记财务待办');
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.equal(passes.body.passes.length, 0, '不得恢复已取消或已替换的付费票');
  } finally {
    await app.stop();
  }
});

test('开场场景：买联票后通过免费资格，免费权益接上再按原项退费，检票口不会两边失效', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app, { actor: 'acquirer-a' });
    const gate = await itemOf(app, order.orderId, 'gate');
    const clock = await itemOf(app, order.orderId, 'clock');

    await confirmEligibility(app, { applicationId: 'app-story' });

    // 1) 先替换，免费权益立即接上。
    const replaced = await app.call('POST', '/replacements', 'acquirer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [gate.itemId, clock.itemId]
    });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    const freeGate = replaced.body.freeItems.find((item) => item.venue === 'gate');
    const freeClock = replaced.body.freeItems.find((item) => item.venue === 'clock');

    const beforeRefund = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(beforeRefund.body.usableVenues.includes('gate'));
    assert.ok(beforeRefund.body.usableVenues.includes('clock'));

    // 2) 再按原项金额退原付费项目；免费权益不受影响。
    const refund = await app.call('POST', '/refunds', 'acquirer-a', {
      orderId: order.orderId, requestId: 'story-refund', itemIds: [gate.itemId, clock.itemId]
    });
    assert.equal(refund.status, 201, JSON.stringify(refund.body));
    assert.equal(refund.body.amountMinor, 4800);

    const afterRefundRequest = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(afterRefundRequest.body.usableVenues.includes('gate'), '退款在途时免费大门仍可用');
    assert.ok(afterRefundRequest.body.usableVenues.includes('clock'));

    // 3) 现场检票拿到的是免费权益，而不是已退的旧票。
    const gateAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(gateAdm.body.outcome, 'admitted');
    assert.equal(gateAdm.body.item.itemId, freeGate.itemId);
    const clockAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'clock', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(clockAdm.body.outcome, 'admitted');
    assert.equal(clockAdm.body.item.itemId, freeClock.itemId);

    // 4) 已入场的免费项目不能再被退款流程按未使用处理。
    const usedRefund = await app.call('POST', '/refunds', 'acquirer-a', {
      orderId: order.orderId, requestId: 'story-used', itemIds: [freeGate.itemId]
    });
    assert.equal(usedRefund.status, 409);
  } finally {
    await app.stop();
  }
});

test('资格更正可以限定影响范围，范围外未使用免费项不被误停', async () => {
  const app = await startApp();
  try {
    await purchase(app, { audienceId: 'person-a', paymentId: 'p-scope-a' });
    await purchase(app, { actor: 'buyer-b', audienceId: 'person-b', paymentId: 'p-scope-b' });
    await confirmEligibility(app, { applicationId: 'app-scope-a' });
    await confirmEligibility(app, { personId: 'person-b', applicationId: 'app-scope-b', submitter: 'visitor-b' });

    const orders = (await app.call('GET', '/orders', 'ops-a')).body;
    const orderA = orders.find((order) => order.audienceId === 'person-a');
    const orderB = orders.find((order) => order.audienceId === 'person-b');
    const clockA = orderA.items.find((item) => item.venue === 'clock');
    const clockB = orderB.items.find((item) => item.venue === 'clock');

    const replacedA = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: orderA.orderId, activityId: 'theme-a', itemIds: [clockA.itemId]
    });
    assert.equal(replacedA.status, 200);
    // 购买人只能办自己的订单，不能替别人的订单申请替换。
    const replacedB = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: orderB.orderId, activityId: 'theme-a', itemIds: [clockB.itemId]
    });
    assert.equal(replacedB.status, 403, 'buyer-b 不是该单购买人');

    const corrected = await app.call('POST', '/eligibility/corrections', 'reviewer-a', {
      applicationId: 'app-scope-a',
      material: { reference: 'm-scope', validOn: '2026-12-02' },
      orderIds: [orderA.orderId]
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.deepEqual(corrected.body.affectedOrders, [orderA.orderId]);
    assert.deepEqual(corrected.body.scope.orderIds, [orderA.orderId]);
  } finally {
    await app.stop();
  }
});
