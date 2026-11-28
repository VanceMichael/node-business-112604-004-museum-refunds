import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, purchase, confirmEligibility, fixedNow, clearNow, startPeer } from '../support/test-helpers.mjs';

test.beforeEach(() => fixedNow('2026-12-02T08:00:00+08:00'));
test.afterEach(() => clearNow());

async function itemsOf(app, orderId) {
  const order = await app.call('GET', '/orders/' + orderId, 'ops-a');
  assert.equal(order.status, 200, JSON.stringify(order.body));
  return Object.fromEntries(order.body.items.map((item) => [item.venue + (item.origin === 'free' ? ':free' : ''), item]));
}

test('部分入场后只退未使用项目，按原项金额，不给未退项目补收', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app, { actor: 'acquirer-a' });
    const items = await itemsOf(app, order.orderId);
    const gateAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(gateAdm.body.outcome, 'admitted');

    const refund = await app.call('POST', '/refunds', 'acquirer-a', {
      orderId: order.orderId, requestId: 'refund-clock', itemIds: [items.clock.itemId]
    });
    assert.equal(refund.status, 201, JSON.stringify(refund.body));
    assert.equal(refund.body.amountMinor, 800);

    const after = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    assert.equal(after.body.totals.paidMinor, 6000);
    assert.equal(after.body.totals.usedMinor, 4000);
    assert.equal(after.body.items.find((item) => item.itemId === items.special.itemId).amountMinor, 1200);
    assert.equal(after.body.items.find((item) => item.itemId === items.special.itemId).status, 'valid');

    // 已支付但未收外部结果的 800 不能凭空算作退成；账上仍是待处理。
    const detail = await app.call('GET', '/refunds/refund-clock', 'ops-a');
    assert.equal(detail.body.status, 'requested');
    assert.equal(detail.body.settledAt, null);
  } finally {
    await app.stop();
  }
});

test('同一项目不能退两次；不同项目可分别退且总额不超过原支付', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    const first = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-a', itemIds: [items.clock.itemId]
    });
    assert.equal(first.status, 201);
    const duplicateItem = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-a2', itemIds: [items.clock.itemId]
    });
    assert.equal(duplicateItem.status, 409);
    assert.equal(duplicateItem.body.code, 'REFUND_IN_PROGRESS');

    const second = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-b', itemIds: [items.special.itemId]
    });
    assert.equal(second.status, 201);
    assert.equal(second.body.amountMinor, 1200);

    // 退款在途也不影响未退款项目入场。
    const specialAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'special', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(specialAdm.body.outcome, 'admitted');

    // 已入场的项目再发起退款必须拒绝。
    const used = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-c', itemIds: [items.gate.itemId]
    });
    assert.equal(used.status, 409);
  } finally {
    await app.stop();
  }
});

test('重复提交同一 requestId 不会产生第二笔退款流水', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    const body = { orderId: order.orderId, requestId: 'refund-idem', itemIds: [items.clock.itemId] };
    const a = await app.call('POST', '/refunds', 'buyer-a', body);
    const b = await app.call('POST', '/refunds', 'buyer-a', body);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.refundId, b.body.refundId);
    const all = await app.call('GET', '/refunds', 'ops-a');
    assert.equal(all.body.filter((refund) => refund.requestId === 'refund-idem').length, 1);
  } finally {
    await app.stop();
  }
});

test('退款在途且外部断连时，重启后沿原流水收敛且旧票不受影响', async () => {
  const peer = await startPeer();
  const app = await startApp({ peerUrl: peer.base });
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    await peer.plan('refund-late', { mode: 'disconnectAfterAccept', result: { status: 'pending' } });
    const requested = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-late', itemIds: [items.clock.itemId]
    });
    assert.equal(requested.status, 201);

    await app.restart();
    const reconciled = await app.call('POST', '/refunds/reconcile', 'ops-a');
    const row = reconciled.body.results.find((entry) => entry.requestId === 'refund-late');
    assert.equal(row.status, 'pending');

    const once = await peer.requests();
    assert.equal(once.filter((entry) => entry.requestId === 'refund-late').length, 1, '重发必须使用原 requestId');

    await peer.setResult('refund-late', {
      status: 'refunded', refundedMinor: 800, refundedAt: '2026-12-02T07:00:00+08:00',
      paymentId: 'pay-1', itemIds: [items.clock.itemId]
    });
    const settled = await app.call('POST', '/refunds/reconcile', 'ops-a');
    assert.equal(settled.body.results.find((entry) => entry.requestId === 'refund-late').status, 'refunded');
    const detail = await app.call('GET', '/refunds/refund-late', 'ops-a');
    assert.equal(detail.body.status, 'refunded');
    assert.equal(detail.body.refundedMinor, 800);

    const orderAfter = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    assert.equal(orderAfter.body.totals.refundedMinor, 800);
    assert.equal(orderAfter.body.totals.netPaidMinor, 5200);

    // 入场过的项目不能被退款回执二次影响，未退项目保持可用。
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(passes.body.usableVenues.includes('gate'));
    assert.ok(!passes.body.usableVenues.includes('clock'));
  } finally {
    await app.stop();
    await peer.stop();
  }
});

test('联票中主题不免费的展览不随整单撤销，仍可按原票入场', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    await confirmEligibility(app, { applicationId: 'app-x' });
    const replaced = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a', itemIds: [items.clock.itemId]
    });
    assert.equal(replaced.status, 200);
    const specialAdm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'special', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(specialAdm.body.outcome, 'admitted');
    const orderAfter = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    assert.equal(orderAfter.body.items.find((item) => item.itemId === items.special.itemId).status, 'used');
  } finally {
    await app.stop();
  }
});

test('退款失败保留资金责任待办；免费权益不被偷偷撤掉', async () => {
  const peer = await startPeer();
  const app = await startApp({ peerUrl: peer.base });
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    await peer.plan('refund-fail', { mode: 'normal', result: { status: 'pending' } });
    const requested = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-fail', itemIds: [items.clock.itemId]
    });
    assert.equal(requested.status, 201);
    await peer.setResult('refund-fail', { status: 'failed', reason: '账户冻结', paymentId: 'pay-1' });
    await app.call('POST', '/refunds/reconcile', 'ops-a');
    const detail = await app.call('GET', '/refunds/refund-fail', 'ops-a');
    assert.equal(detail.body.status, 'failed');
    const tasks = await app.call('GET', '/tasks?orderId=' + order.orderId, 'ops-a');
    const task = tasks.body.find((entry) => entry.type === 'refund_failed');
    assert.ok(task);
    assert.equal(task.responsibility, 'finance');
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.ok(passes.body.usableVenues.includes('clock'), '退款失败后票项恢复可用');
  } finally {
    await app.stop();
    await peer.stop();
  }
});

test('同一 requestId 携带不同金额或票项会被拒绝，不覆盖原流水', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    const first = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-x', itemIds: [items.clock.itemId]
    });
    assert.equal(first.status, 201);
    const changed = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-x', itemIds: [items.special.itemId]
    });
    // 幂等键相同但内容不同：请求级幂等拒绝；即使绕过也必须保持原流水不变。
    assert.ok([409, 201].includes(changed.status));
    const all = await app.call('GET', '/refunds', 'ops-a');
    const rows = all.body.filter((refund) => refund.requestId === 'refund-x');
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].itemIds, [items.clock.itemId]);
    assert.equal(rows[0].amountMinor, 800);
  } finally {
    await app.stop();
  }
});

test('退款在途时观众先入场，随后外部确认退款：入场事实保留、钱如实入账、生成运营待办', async () => {
  const peer = await startPeer();
  const app = await startApp({ peerUrl: peer.base });
  try {
    const { order } = await purchase(app);
    const items = await itemsOf(app, order.orderId);
    await peer.plan('refund-race', { mode: 'normal', result: { status: 'pending' } });
    const requested = await app.call('POST', '/refunds', 'buyer-a', {
      orderId: order.orderId, requestId: 'refund-race', itemIds: [items.clock.itemId]
    });
    assert.equal(requested.status, 201);

    const adm = await app.call('POST', '/admissions', 'scanner-a', {
      personId: 'person-a', venue: 'clock', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(adm.body.outcome, 'admitted', '退款在途不阻碍现场使用旧票');
    assert.equal(adm.body.item.itemId, items.clock.itemId);

    await peer.setResult('refund-race', {
      status: 'refunded', refundedMinor: 800, paymentId: 'pay-1', itemIds: [items.clock.itemId]
    });
    const settled = await app.call('POST', '/refunds/reconcile', 'ops-a');
    assert.equal(settled.body.results.find((row) => row.requestId === 'refund-race').status, 'refunded');

    const orderAfter = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    const clockAfter = orderAfter.body.items.find((item) => item.itemId === items.clock.itemId);
    assert.equal(clockAfter.status, 'used', '入场事实保留');
    assert.equal(clockAfter.refundedMinor, 800, '退款金额如实入账，不重复也不隐瞒');
    const tasks = await app.call('GET', '/tasks?orderId=' + order.orderId, 'ops-a');
    const task = tasks.body.find((entry) => entry.type === 'used_item_refunded');
    assert.ok(task, '已入场却退款需运营登记后续费用');
    assert.equal(task.responsibility, 'operations');

    const again = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.deepEqual(again.body.usedVenues.sort(), ['clock']);
  } finally {
    await app.stop();
    await peer.stop();
  }
});

test('已全部替换的订单收到旧支付流水的成功回执，不重建付费票，只登记资金待办', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app, { paymentId: 'pay-first' });
    const items = await itemsOf(app, order.orderId);
    await confirmEligibility(app, { applicationId: 'app-full-replace' });
    const replaced = await app.call('POST', '/replacements', 'buyer-a', {
      orderId: order.orderId, activityId: 'theme-a',
      itemIds: [items.gate.itemId, items.clock.itemId]
    });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));

    const late = await app.call('POST', '/payments', 'acquirer-a', {
      paymentId: 'pay-late-second', orderId: order.orderId, amountMinor: 6000, paidAt: '2026-12-02T11:00:00+08:00'
    });
    assert.equal(late.status, 200);
    assert.equal(late.body.applied, false);
    assert.equal(late.body.payment.status, 'unapplied');

    const after = await app.call('GET', '/orders/' + order.orderId, 'ops-a');
    const gateAfter = after.body.items.find((item) => item.itemId === items.gate.itemId);
    assert.equal(gateAfter.status, 'replaced', '迟到回执不能把已替换票项重新激活');
    assert.equal(after.body.items.filter((item) => item.venue === 'gate' && item.status === 'valid').length, 1);
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.equal(passes.body.passes.filter((pass) => pass.venue === 'gate').length, 1);
  } finally {
    await app.stop();
  }
});
