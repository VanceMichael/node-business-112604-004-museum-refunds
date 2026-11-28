import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';

/**
 * 业务测试使用联调端真实进程，覆盖"部分入场、资格更正、退款未明"交错场景。
 * 每个测试使用独立临时状态目录，结束后清理。
 */

const PEER_KEY = 'local-synthetic-peer';

export async function startPeer() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'museum-peer-'));
  const statePath = path.join(dir, 'peer-state.json');
  const child = spawn(process.execPath, ['support/peer.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PEER_STATE: statePath, PEER_PORT: '0', PEER_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const lines = readline.createInterface({ input: child.stdout });
  const failed = new Promise((_, reject) => child.once('exit', (code) => reject(new Error('联调端提前退出：' + code))));
  const line = await Promise.race([once(lines, 'line').then(([value]) => value), failed]);
  const port = JSON.parse(line).port;
  const base = 'http://127.0.0.1:' + port;
  const headers = { 'content-type': 'application/json', 'x-peer-key': PEER_KEY };
  return {
    base,
    statePath,
    async plan(requestId, plan) {
      const response = await fetch(base + '/admin/plans/' + requestId, { method: 'PUT', headers, body: JSON.stringify(plan) });
      assert.equal(response.status, 200);
    },
    async requests() {
      return fetch(base + '/admin/requests', { headers }).then((response) => response.json());
    },
    async setResult(requestId, result) {
      const response = await fetch(base + '/admin/results/' + requestId, { method: 'PUT', headers, body: JSON.stringify(result) });
      assert.equal(response.status, 200);
    },
    async stop() {
      const ended = once(child, 'exit');
      child.kill('SIGTERM');
      await ended;
      lines.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

export async function startApp({ peerUrl = '' } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'museum-app-'));
  const statePath = path.join(dir, 'state.json');
  const { startServer } = await import('../server/index.mjs');
  const running = await startServer({
    port: 0,
    host: '127.0.0.1',
    statePath,
    peerUrl,
    logger: { log() {}, warn() {}, error() {} }
  });
  let base = 'http://127.0.0.1:' + running.port;

  async function call(method, pathname, actor, body, extraHeaders = {}) {
    const response = await fetch(base + pathname, {
      method,
      headers: { 'content-type': 'application/json', 'x-actor-id': actor, ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  const app = {
    ...running,
    get base() { return base; },
    get port() { return running.port; },
    get service() { return running.service; },
    statePath,
    call,
    async restart() {
      await running.close();
      const again = await startServer({ port: 0, host: '127.0.0.1', statePath, peerUrl, logger: { log() {}, warn() {}, error() {} } });
      Object.assign(running, again);
      base = 'http://127.0.0.1:' + again.port;
      return app;
    },
    async stop() {
      await running.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
  return app;
}

/** 常用流程：报价 → 确认逐项金额 → 下单 → 支付。 */
export async function purchase(app, { actor = 'buyer-a', audienceId = 'person-a', offerId = 'bundle-a', date = '2026-12-02', slot = 'morning', paymentId = 'pay-1' } = {}) {
  const quote = await app.call('POST', '/quotes', actor, { offerId, date, slot });
  assert.equal(quote.status, 201, JSON.stringify(quote.body));
  const confirmation = { paymentMinor: quote.body.totalMinor, items: quote.body.items };
  const order = await app.call('POST', '/orders', actor, { quoteId: quote.body.quoteId, audienceId, confirmation });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const payment = await app.call('POST', '/payments', 'acquirer-a', {
    paymentId,
    orderId: order.body.orderId,
    amountMinor: quote.body.totalMinor,
    paidAt: date + 'T08:05:00+08:00'
  });
  assert.equal(payment.status, 200, JSON.stringify(payment.body));
  return { quote: quote.body, order: order.body.order, payment: payment.body };
}

export async function confirmEligibility(app, { personId = 'person-a', reviewer = 'reviewer-a', applicationId = 'app-1', submitter = 'visitor-a' } = {}) {
  const submitted = await app.call('POST', '/eligibility/applications', submitter, {
    applicationId,
    personId,
    activityId: 'theme-a',
    material: { reference: 'mat-' + applicationId, validOn: '2026-12-02' }
  });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const reviewed = await app.call('POST', '/eligibility/reviews', reviewer, {
    applicationId,
    eligible: true,
    material: { reference: 'mat-' + applicationId, validOn: '2026-12-02' }
  });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  return { applicationId, review: reviewed.body.review };
}

export function fixedNow(value) {
  process.env.TICKET_NOW = value;
}

export function clearNow() {
  delete process.env.TICKET_NOW;
}
