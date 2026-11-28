import { assert } from './errors.mjs';
import { isDateText } from './time.mjs';

/**
 * 路由表。路径与 HTTP 只是传输形态，所有业务规则仍在领域层。
 * 写接口支持 Idempotency-Key；它只防止重复执行，不替代业务幂等键。
 */
export function createRouter({ service, catalog, idempotency }) {
  return async function route(request, body) {
    const parts = request.url.split('?')[0].split('/').filter(Boolean).map(decodeURIComponent);
    const method = request.method;
    const query = new URL(request.url, 'http://localhost').searchParams;
    const actor = request.actor;

    const wrap = (handler, { status = 200, key } = {}) => {
      const execute = async () => ({ status, body: await handler() });
      const headerKey = request.headers['idempotency-key'];
      if (!headerKey) return execute();
      assert(typeof headerKey === 'string', 'INVALID_REQUEST', 'Idempotency-Key 格式无效');
      return idempotency.run({ actor, headerKey, scope: key || method + ':' + request.url, body }, execute).then((outcome) =>
        outcome.replayed ? { status: outcome.status, body: { ...outcome.body, replayed: true } } : outcome);
    };

    if (method === 'GET' && parts.length === 1 && parts[0] === 'health') {
      return { status: 200, body: { ok: true, service: 'museum-tickets', now: new Date().toISOString() } };
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'routes') {
      return { status: 200, body: routeTable() };
    }

    if (method === 'POST' && parts.length === 1 && parts[0] === 'quotes') {
      return wrap(() => service.quote(actor, body), { status: 201, key: 'quote' });
    }
    if (method === 'POST' && parts.length === 1 && parts[0] === 'orders') {
      return wrap(() => service.purchase(actor, body), { status: 201, key: 'purchase' });
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'orders') {
      return { status: 200, body: await service.orders(actor) };
    }
    if (method === 'GET' && parts.length === 2 && parts[0] === 'orders') {
      return { status: 200, body: await service.order(actor, parts[1]) };
    }
    if (method === 'POST' && parts.length === 3 && parts[0] === 'orders' && parts[2] === 'cancel') {
      return wrap(() => service.cancel(actor, parts[1]), { key: 'cancel:' + parts[1] });
    }
    if (method === 'POST' && parts.length === 3 && parts[0] === 'orders' && parts[2] === 'identity') {
      return wrap(() => service.correctIdentity(actor, parts[1], body), { key: 'identity:' + parts[1] });
    }

    if (method === 'POST' && parts.length === 1 && parts[0] === 'payments') {
      return wrap(() => service.payment(actor, body), { key: 'payment:' + (body.paymentId || '') });
    }
    if (method === 'POST' && parts.length === 3 && parts[0] === 'payments' && parts[1] === 'supplement') {
      return wrap(() => service.supplementPayment(actor, { ...body, supplementId: parts[2] }), { key: 'supplement-payment:' + (body.paymentId || '') });
    }

    if (method === 'POST' && parts.length === 2 && parts[0] === 'eligibility' && parts[1] === 'applications') {
      return wrap(() => service.submitEligibility(actor, body), { status: 201, key: 'eligibility-submit' });
    }
    if (method === 'POST' && parts.length === 2 && parts[0] === 'eligibility' && parts[1] === 'reviews') {
      return wrap(() => service.reviewEligibility(actor, body), { key: 'eligibility-review' });
    }
    if (method === 'POST' && parts.length === 2 && parts[0] === 'eligibility' && parts[1] === 'corrections') {
      return wrap(() => service.correctEligibility(actor, body), { key: 'eligibility-correction' });
    }
    if (method === 'GET' && parts.length === 2 && parts[0] === 'eligibility') {
      return { status: 200, body: await service.eligibilityView(actor, parts[1]) };
    }

    if (method === 'POST' && parts.length === 1 && parts[0] === 'replacements') {
      return wrap(() => service.replace(actor, body), { key: 'replacement:' + (body.orderId || '') });
    }

    if (method === 'POST' && parts.length === 1 && parts[0] === 'admissions') {
      const result = await service.admit(actor, body);
      return { status: 200, body: result };
    }
    if (method === 'GET' && parts.length === 3 && parts[0] === 'passes') {
      assert(isDateText(parts[2]), 'INVALID_REQUEST', '日期需为 YYYY-MM-DD');
      return { status: 200, body: await service.passes(actor, parts[1], parts[2]) };
    }

    if (method === 'POST' && parts.length === 1 && parts[0] === 'refunds') {
      return wrap(() => service.requestRefund(actor, body), { status: 201, key: 'refund:' + (body.requestId || '') });
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'refunds') {
      return { status: 200, body: await service.refunds(actor) };
    }
    if (method === 'POST' && parts.length === 2 && parts[0] === 'refunds' && parts[1] === 'reconcile') {
      return { status: 200, body: { results: await service.reconcileRefunds(actor) } };
    }
    if (method === 'POST' && parts.length === 3 && parts[0] === 'refunds' && parts[2] === 'result') {
      return wrap(() => service.refundCallback(actor, parts[1], body), { key: 'refund-result:' + parts[1] });
    }
    if (method === 'GET' && parts.length === 2 && parts[0] === 'refunds') {
      return { status: 200, body: await service.refundView(actor, parts[1]) };
    }

    if (method === 'GET' && parts.length === 1 && parts[0] === 'tasks') {
      return { status: 200, body: await service.tasks(actor, { orderId: query.get('orderId'), status: query.get('status') }) };
    }
    if (method === 'POST' && parts.length === 2 && parts[0] === 'tasks') {
      return wrap(() => service.resolveTask(actor, { ...body, taskId: parts[1] }), { key: 'task:' + parts[1] });
    }

    if (method === 'GET' && parts.length === 3 && parts[0] === 'people' && parts[2] === 'snapshot') {
      assert(isDateText(query.get('date')), 'INVALID_REQUEST', '需要 date=YYYY-MM-DD');
      return { status: 200, body: await service.snapshot(actor, parts[1], query.get('date')) };
    }
    if (method === 'GET' && parts.length === 2 && parts[0] === 'admissions') {
      return { status: 200, body: await service.history(actor, parts[1], query.get('date')) };
    }

    return { status: 404, body: { error: '接口不存在', code: 'NOT_FOUND' } };
  };
}

function routeTable() {
  return {
    quote: 'POST /quotes',
    purchase: 'POST /orders',
    cancel: 'POST /orders/:orderId/cancel',
    identityCorrection: 'POST /orders/:orderId/identity',
    pay: 'POST /payments',
    eligibilityApplication: 'POST /eligibility/applications',
    eligibilityReview: 'POST /eligibility/reviews',
    eligibilityCorrection: 'POST /eligibility/corrections',
    eligibilityView: 'GET /eligibility/:personId',
    replacement: 'POST /replacements',
    admission: 'POST /admissions',
    passes: 'GET /passes/:personId/:date',
    order: 'GET /orders/:orderId',
    refund: 'POST /refunds',
    refundList: 'GET /refunds',
    refundDetail: 'GET /refunds/:requestId',
    refundResult: 'POST /refunds/:requestId/result',
    reconcile: 'POST /refunds/reconcile',
    tasks: 'GET /tasks?orderId=&status=',
    resolveTask: 'POST /tasks/:taskId',
    snapshot: 'GET /people/:personId/snapshot?date=',
    history: 'GET /admissions/:personId?date='
  };
}
