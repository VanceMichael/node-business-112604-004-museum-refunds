import { fail } from './errors.mjs';
import { fingerprint } from './util.mjs';

/**
 * 请求级幂等。业务自身还用 requestId/paymentId/quoteId 做领域幂等；
 * 这里只处理"同一次点击被重复投递"，避免重复调用外部收单端。
 * 记录随状态仓持久化，服务重启后同键同内容仍返回原结果。
 */
export class Idempotency {
  #store;
  #locks = new Map();

  constructor(store) {
    this.#store = store;
  }

  async run({ actor, headerKey, scope, body }, execute) {
    if (typeof headerKey !== 'string' || !/^[\w.:-]{1,120}$/.test(headerKey)) {
      fail('INVALID_REQUEST', 'Idempotency-Key 格式无效');
    }
    const key = actor.id + '|' + scope + '|' + headerKey;
    const digest = fingerprint(body || {});
    const stored = this.#store.view().idempotency[key];
    if (stored) {
      if (stored.digest !== digest) fail('CONFLICT', '同一 Idempotency-Key 已用于不同请求内容');
      return { ...structuredClone(stored.response), replayed: true };
    }
    const previous = this.#locks.get(key);
    if (previous) {
      await previous.catch(() => {});
      const again = this.#store.view().idempotency[key];
      if (again) {
        if (again.digest !== digest) fail('CONFLICT', '同一 Idempotency-Key 已用于不同请求内容');
        return { ...structuredClone(again.response), replayed: true };
      }
    }
    const work = (async () => {
      const outcome = await execute();
      await this.#store.transaction((state) => {
        state.idempotency[key] = {
          digest,
          response: structuredClone(outcome),
          at: new Date().toISOString()
        };
      });
      return outcome;
    })();
    this.#locks.set(key, work.catch(() => {}));
    try {
      return await work;
    } finally {
      this.#locks.delete(key);
    }
  }
}
