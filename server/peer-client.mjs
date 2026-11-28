const KEY = 'local-synthetic-peer';

/**
 * 合成收单端客户端。它只负责传输与流水读取，不解释业务资格。
 * 退款按 requestId 幂等重发；查询同一 requestId 是收敛在途流水的唯一方式。
 */
export function createPeerClient(baseUrl, { key = KEY, timeoutMs = 5_000 } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', 'x-peer-key': key };

  async function request(method, pathname, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(base + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
      if (!response.ok) {
        const error = new Error('收单端 ' + response.status + '：' + (parsed?.error || text || '无响应内容'));
        error.status = response.status;
        error.body = parsed;
        throw error;
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    available: Boolean(base),
    base,
    /** 提交退款意图。同一 requestId 与相同内容可安全重发。 */
    submitRefund(refund) {
      return request('POST', '/operations/refund', {
        requestId: refund.requestId,
        paymentId: refund.paymentId,
        orderId: refund.orderId,
        itemIds: [...refund.itemIds],
        amountMinor: refund.amountMinor
      });
    },
    /** 查询同一流水的当前外部事实。受理不代表已退款。 */
    async queryRefund(requestId) {
      try {
        const item = await request('GET', '/requests/' + encodeURIComponent(requestId));
        return item;
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    }
  };
}
