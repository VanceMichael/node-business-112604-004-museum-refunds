import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, purchase, fixedNow, clearNow } from '../support/test-helpers.mjs';

test.beforeEach(() => fixedNow('2026-12-02T08:00:00+08:00'));
test.afterEach(() => clearNow());

test('报价必须由购买人逐项确认，合计等于实收', async () => {
  const app = await startApp();
  try {
    const quote = await app.call('POST', '/quotes', 'buyer-a', { offerId: 'bundle-a', date: '2026-12-02', slot: 'morning' });
    assert.equal(quote.status, 201);
    assert.deepEqual(quote.body.items.map((item) => item.amountMinor), [4000, 800, 1200]);
    assert.equal(quote.body.totalMinor, 6000);

    const missing = await app.call('POST', '/orders', 'buyer-a', {
      quoteId: quote.body.quoteId, audienceId: 'person-a', confirmation: { paymentMinor: 6000 }
    });
    assert.equal(missing.status, 409);

    const shifted = await app.call('POST', '/orders', 'buyer-a', {
      quoteId: quote.body.quoteId,
      audienceId: 'person-a',
      confirmation: { paymentMinor: 6000, items: [{ venue: 'gate', amountMinor: 4000 }, { venue: 'clock', amountMinor: 3200 }, { venue: 'special', amountMinor: -1200 }] }
    });
    assert.equal(shifted.status, 409);
    assert.equal(shifted.body.code, 'PRICE_NOT_CONFIRMED');

    const ok = await app.call('POST', '/orders', 'buyer-a', {
      quoteId: quote.body.quoteId,
      audienceId: 'person-a',
      confirmation: { paymentMinor: 6000, items: quote.body.items }
    });
    assert.equal(ok.status, 201);
    const totals = ok.body.order.totals;
    assert.equal(totals.paidMinor, 6000);
    assert.equal(totals.netPaidMinor, 6000);
  } finally {
    await app.stop();
  }
});

test('代购人付款不产生同行者身份，观众本人才能持证入场', async () => {
  const app = await startApp();
  try {
    const { order } = await purchase(app, { actor: 'acquirer-a' });
    assert.equal(order.acquiredBy, 'proxy');
    assert.equal(order.purchaserId, 'acquirer-a');
    assert.equal(order.audienceId, 'person-a');

    const proxyPass = await app.call('GET', '/passes/acquirer-a/2026-12-02', 'scanner-a');
    assert.equal(proxyPass.status, 200);
    assert.equal(proxyPass.body.passes.length, 0);

    const audiencePass = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.deepEqual(audiencePass.body.usableVenues.sort(), ['clock', 'gate', 'special']);

    const buyerCannotScan = await app.call('POST', '/admissions', 'buyer-a', {
      personId: 'person-a', venue: 'gate', date: '2026-12-02', slot: 'morning'
    });
    assert.equal(buyerCannotScan.status, 403);
  } finally {
    await app.stop();
  }
});

test('支付金额与确认实收不符时不生成权益', async () => {
  const app = await startApp();
  try {
    const quote = await app.call('POST', '/quotes', 'buyer-a', { offerId: 'bundle-a', date: '2026-12-02', slot: 'morning' });
    const order = await app.call('POST', '/orders', 'buyer-a', {
      quoteId: quote.body.quoteId,
      audienceId: 'person-a',
      confirmation: { paymentMinor: quote.body.totalMinor, items: quote.body.items }
    });
    const wrong = await app.call('POST', '/payments', 'acquirer-a', {
      paymentId: 'pay-wrong', orderId: order.body.orderId, amountMinor: 5000
    });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.code, 'AMOUNT_MISMATCH');
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.equal(passes.body.passes.length, 0);
  } finally {
    await app.stop();
  }
});

test('同一观众同日同馆的第二笔支付不形成第二份可用权益', async () => {
  const app = await startApp();
  try {
    await purchase(app, { paymentId: 'pay-first' });
    const second = await purchase(app, { paymentId: 'pay-second' });
    const passes = await app.call('GET', '/passes/person-a/2026-12-02', 'scanner-a');
    assert.equal(passes.body.passes.filter((pass) => pass.venue === 'gate' && pass.status === 'valid').length, 1);
    assert.equal(second.payment.applied, false);
    assert.equal(second.payment.payment.status, 'unapplied');
    assert.ok(second.payment.task, '未生效的资金需生成财务待办');
  } finally {
    await app.stop();
  }
});

test('Idempotency-Key 防止同一次点击重复下单，内容不同则拒绝', async () => {
  const app = await startApp();
  try {
    const quote = await app.call('POST', '/quotes', 'buyer-a', { offerId: 'bundle-a', date: '2026-12-02', slot: 'morning' });
    const body = {
      quoteId: quote.body.quoteId,
      audienceId: 'person-a',
      confirmation: { paymentMinor: 6000, items: quote.body.items }
    };
    const first = await app.call('POST', '/orders', 'buyer-a', body, { 'idempotency-key': 'click-1' });
    const second = await app.call('POST', '/orders', 'buyer-a', body, { 'idempotency-key': 'click-1' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.body.replayed, true);
    assert.equal(first.body.orderId, second.body.orderId);
    const orders = await app.call('GET', '/orders', 'ops-a');
    assert.equal(orders.body.length, 1);

    const changed = await app.call('POST', '/orders', 'buyer-a', { ...body, audienceId: 'person-b' }, { 'idempotency-key': 'click-1' });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, 'CONFLICT');
  } finally {
    await app.stop();
  }
});
