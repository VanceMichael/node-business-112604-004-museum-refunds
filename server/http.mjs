import http from 'node:http';
import { actorOf } from './auth.mjs';
import { TicketError, fail } from './errors.mjs';
import { createRouter } from './router.mjs';

const MAX_BODY = 1_000_000;

/**
 * HTTP 传输层。身份取请求头 x-actor-id。并发写入由 Store 的串行事务保证，
 * 因此这里只做 JSON 解析、路由与错误映射，不自行加锁。
 */
export function createServer({ service, catalog, idempotency, logger = console }) {
  const route = createRouter({ service, catalog, idempotency });

  return http.createServer((request, response) => {
    (async () => {
      const url = new URL(request.url, 'http://localhost');
      try {
        if (request.method === 'GET' && url.pathname === '/health') {
          return send(response, 200, { ok: true, service: 'museum-tickets', now: new Date().toISOString() });
        }
        const actor = actorOf(catalog, request);
        request.actor = actor;
        const body = ['POST', 'PUT', 'PATCH'].includes(request.method) ? await readBody(request) : {};
        const outcome = await route(request, body);
        return send(response, outcome.status, outcome.body);
      } catch (error) {
        if (error instanceof TicketError) {
          return send(response, error.status, { error: error.message, code: error.code, details: error.details });
        }
        logger.error?.(error);
        return send(response, 500, { error: '服务内部错误', code: 'INTERNAL' });
      }
    })();
  });
}

async function readBody(request) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > MAX_BODY) fail('INVALID_REQUEST', '请求体过大');
  }
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('INVALID_REQUEST', 'JSON 格式无效');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('INVALID_REQUEST', '请求体需为 JSON 对象');
  }
  return parsed;
}

function send(response, status, body) {
  if (response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}
