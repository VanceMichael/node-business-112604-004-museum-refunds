import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from './catalog.mjs';
import { Store } from './store.mjs';
import { Idempotency } from './idempotency.mjs';
import { createPeerClient } from './peer-client.mjs';
import { TicketService } from './service.mjs';
import { createServer } from './http.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function startServer({
  port = Number(process.env.PORT || 4310),
  host = process.env.HOST || '127.0.0.1',
  statePath = process.env.TICKET_STATE || '.local/ticket-state.json',
  catalogPath = process.env.TICKET_CATALOG || path.join(here, '../data/catalog.json'),
  peerUrl = process.env.PEER_URL || '',
  logger = console
} = {}) {
  const catalog = await loadCatalog(catalogPath);
  const store = new Store(statePath);
  await store.ready();
  const peer = peerUrl ? createPeerClient(peerUrl) : null;
  const service = new TicketService({ store, catalog, peer, logger });
  const idempotency = new Idempotency(store);
  const server = createServer({ service, catalog, idempotency, logger });
  if (process.env.TICKET_NOW) logger.warn?.('使用固定现场时间 TICKET_NOW=' + process.env.TICKET_NOW);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  logger.log?.(JSON.stringify({
    message: '票务后端已启动',
    url: 'http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + address.port,
    statePath: path.resolve(statePath),
    peer: peer ? peer.base : null
  }));

  const close = () => new Promise((resolve) => server.close(resolve));
  return { server, service, store, catalog, port: address.port, close };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const running = await startServer();
  const stop = async () => {
    await running.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
