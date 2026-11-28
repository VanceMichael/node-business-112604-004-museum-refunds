import { assert, fail } from './errors.mjs';
import { nowIso, isDateText } from './time.mjs';
import { newId } from './util.mjs';
import { audit } from './store.mjs';
import {
  makeQuote,
  makeOrder,
  applyPayment,
  cancelOrder,
  orderView,
  itemView,
  itemTotals,
  taskView
} from './orders.mjs';
import {
  submitEligibility,
  reviewEligibility,
  replaceItems,
  correctEligibility,
  resolveCorrectionTask,
  applySupplementPayment
} from './eligibility.mjs';
import { admit, currentPasses, admissionHistory } from './admission.mjs';
import { requestRefund, markRefundAccepted, markRefundUnreachable, applyRefundResult, refundView } from './refunds.mjs';

/**
 * 业务服务层。所有状态变更走 Store 的串行事务；外部收单调用在事务外，
 * 并且总能由 requestId 重新核对，进程重启不会丢流水。
 */
export class TicketService {
  constructor({ store, catalog, peer = null, logger = console }) {
    this.store = store;
    this.catalog = catalog;
    this.peer = peer;
    this.logger = logger;
  }

  async #write(actor, action, target, fn) {
    return this.store.transaction((state) => {
      const outcome = fn(state);
      audit(state, { actor: actor ? actor.id : 'system', action, target: target || null });
      return outcome;
    });
  }

  // ---- 报价与购票 ----

  async quote(actor, input) {
    return this.#write(actor, 'quote.create', input.offerId, (state) => makeQuote(state, this.catalog, input));
  }

  async purchase(actor, input) {
    return this.#write(actor, 'order.create', input.quoteId, (state) => {
      const buyerId = input.buyerId || actor.id;
      const purchaserId = input.purchaserId || actor.id;
      if (actor.role !== 'operations') {
        assert(buyerId === actor.id, 'FORBIDDEN', '购买人只能以自己的身份下单');
        assert(purchaserId === actor.id, 'FORBIDDEN', '付款人只能以自己的身份付款');
      }
      const order = makeOrder(state, this.catalog, {
        quoteId: input.quoteId,
        buyerId,
        audienceId: input.audienceId,
        purchaserId,
        confirmation: input.confirmation
      });
      return { order: orderView(state, order), orderId: order.orderId, status: order.status };
    });
  }

  async cancel(actor, orderId) {
    return this.#write(actor, 'order.cancel', orderId, (state) => {
      const order = state.orders[orderId];
      assert(order, 'NOT_FOUND', '订单不存在');
      this.#assertOrderAccess(actor, order);
      cancelOrder(state, order);
      return orderView(state, order);
    });
  }

  /** 支付回执入口。同 paymentId 重放安全；迟到回执只登记资金事实。 */
  async payment(actor, receipt) {
    return this.#write(actor, 'payment.apply', receipt.orderId, (state) => {
      const order = state.orders[receipt.orderId];
      const involved = order && (order.buyerId === actor.id || order.purchaserId === actor.id);
      assert(['acquirer', 'operations'].includes(actor.role) || (actor.role === 'buyer' && involved), 'FORBIDDEN', '该身份不能登记支付回执');
      const outcome = applyPayment(state, this.catalog, receipt);
      return {
        applied: outcome.applied,
        payment: outcome.payment,
        order: orderView(state, outcome.order),
        task: outcome.taskId ? taskView(state.tasks[outcome.taskId]) : null
      };
    });
  }

  // ---- 资格 ----

  async submitEligibility(actor, input) {
    return this.#write(actor, 'eligibility.submit', input.personId, (state) => submitEligibility(state, this.catalog, actor, input));
  }

  async reviewEligibility(actor, input) {
    return this.#write(actor, 'eligibility.review', input.applicationId, (state) => {
      const review = reviewEligibility(state, this.catalog, actor, input);
      return { review, application: state.eligibility[input.applicationId] };
    });
  }

  /** 复核员只看资格材料与版本；这里刻意不返回任何订单金额或消费明细。 */
  async eligibilityView(actor, personId) {
    const state = this.store.view();
    if (actor.role === 'visitor') assert(actor.personId === personId, 'FORBIDDEN', '观众只能查询本人的资格');
    if (actor.role === 'buyer' || actor.role === 'acquirer') {
      assert(Object.values(state.orders).some((order) => order.audienceId === personId &&
        (order.buyerId === actor.id || order.purchaserId === actor.id)), 'FORBIDDEN', '只能查询相关观众的资格');
    }
    assert(['visitor', 'buyer', 'acquirer', 'eligibility', 'operations'].includes(actor.role), 'FORBIDDEN', '无权查询资格');
    return Object.values(state.eligibility)
      .filter((item) => item.personId === personId)
      .map((application) => ({
        applicationId: application.applicationId,
        personId: application.personId,
        activityId: application.activityId,
        date: application.date,
        status: application.status,
        revision: application.revision,
        submittedBy: application.submittedBy,
        submittedAt: application.submittedAt,
        reviewerId: application.reviewerId,
        reviewedAt: application.reviewedAt,
        materials: application.materials,
        history: application.history
      }));
  }

  async replace(actor, input) {
    return this.#write(actor, 'rights.replace', input.orderId, (state) => {
      const outcome = replaceItems(state, this.catalog, actor, input);
      return {
        order: orderView(state, outcome.order),
        replaced: outcome.replaced.map((item) => itemView(state, item)),
        freeItems: outcome.freeItems.map((item) => itemView(state, item)),
        refundable: outcome.refundable,
        note: outcome.note
      };
    });
  }

  async correctEligibility(actor, input) {
    return this.#write(actor, 'eligibility.correct', input.applicationId, (state) =>
      correctEligibility(state, this.catalog, actor, input));
  }

  async resolveTask(actor, input) {
    return this.#write(actor, 'task.resolve', input.taskId, (state) => {
      const outcome = resolveCorrectionTask(state, this.catalog, actor, input);
      return {
        task: taskView(outcome.task),
        supplements: outcome.supplements || (outcome.supplement ? [outcome.supplement] : [])
      };
    });
  }

  async supplementPayment(actor, receipt) {
    return this.#write(actor, 'supplement.pay', receipt.supplementId, (state) => {
      assert(['acquirer', 'operations'].includes(actor.role), 'FORBIDDEN', '该身份不能登记补款回执');
      const outcome = applySupplementPayment(state, this.catalog, receipt);
      return {
        supplement: outcome.supplement,
        item: outcome.item ? itemView(state, outcome.item) : null,
        replayed: Boolean(outcome.replayed)
      };
    });
  }

  // ---- 检票与通行 ----

  async admit(actor, input) {
    return this.#write(actor, 'gate.admit', input.personId, (state) => admit(state, this.catalog, actor, input));
  }

  async passes(actor, personId, date) {
    const state = this.store.view();
    assert(isDateText(date), 'INVALID_REQUEST', '日期需为 YYYY-MM-DD');
    const canonical = canonicalPerson(this.catalog, state, personId);
    assert(this.#canSeePerson(actor, canonical, state), 'FORBIDDEN', '无权查看该观众的通行凭证');
    return currentPasses(state, this.catalog, canonical, date);
  }

  async history(actor, personId, date) {
    const state = this.store.view();
    if (date) assert(isDateText(date), 'INVALID_REQUEST', '日期需为 YYYY-MM-DD');
    const canonical = canonicalPerson(this.catalog, state, personId);
    assert(this.#canSeePerson(actor, canonical, state), 'FORBIDDEN', '无权查看该观众的入场记录');
    return admissionHistory(state, canonical, date || null);
  }

  #canSeePerson(actor, personId, state) {
    if (actor.role === 'operations' || actor.role === 'gate') return true;
    if (actor.role === 'visitor') return sameIdentity(this.catalog, state, actor.personId, personId);
    if (actor.role === 'buyer' || actor.role === 'acquirer') {
      return Object.values(state.orders).some((order) =>
        order.audienceId === personId && (order.buyerId === actor.id || order.purchaserId === actor.id));
    }
    return false;
  }

  // ---- 退款 ----

  async requestRefund(actor, input) {
    const outcome = await this.#write(actor, 'refund.request', input.orderId, (state) =>
      requestRefund(state, this.catalog, actor, input));
    if (!outcome.replayed && this.peer?.available) {
      await this.#submitToPeer(outcome.refund.requestId);
    }
    return this.refundView(actor, input.requestId);
  }

  async #submitToPeer(requestId) {
    const state = this.store.view();
    const refund = state.refunds[requestId];
    if (!refund || ['refunded', 'failed'].includes(refund.status)) return;
    let receipt;
    try {
      receipt = await this.peer.submitRefund(refund);
    } catch (error) {
      if (error.status === 409) {
        await this.#write(null, 'refund.peer_conflict', requestId, (draft) => {
          const current = draft.refunds[requestId];
          current.lastError = error.message;
          current.lastCheckedAt = nowIso();
          const taskId = newId('task');
          draft.tasks[taskId] = {
            taskId,
            type: 'refund_peer_conflict',
            status: 'open',
            responsibility: 'finance',
            orderId: current.orderId,
            refundId: requestId,
            paymentId: current.paymentId,
            amountMinor: current.amountMinor,
            choices: ['manual'],
            message: '收单端流水号已被不同内容占用，需人工核对；不得另起一笔退款。',
            createdAt: nowIso()
          };
        });
        return;
      }
      await this.#write(null, 'refund.peer_unreachable', requestId, (draft) => {
        markRefundUnreachable(draft.refunds[requestId], error);
      });
      this.logger.error?.('退款提交失败，保留原流水等待核对：' + error.message);
      return;
    }
    await this.#write(null, 'refund.peer_accepted', requestId, (draft) => {
      const current = draft.refunds[requestId];
      if (!current) return;
      markRefundAccepted(current, receipt || {});
      if (receipt?.result && ['pending', 'refunded', 'failed'].includes(receipt.result.status)) {
        applyRefundResult(draft, current, { ...receipt.result, requestId: current.requestId });
      }
    });
  }

  /** 外部结果回执入口（迟到通知）。只允许运营/财务或合成收单端登记。 */
  async refundCallback(actor, requestId, remote) {
    assert(['operations', 'finance'].includes(actor.role), 'FORBIDDEN', '只有运营或财务可以登记退款结果');
    return this.#write(actor, 'refund.result', requestId, (state) => {
      const refund = state.refunds[requestId];
      assert(refund, 'NOT_FOUND', '退款流水不存在');
      applyRefundResult(state, refund, { ...remote, requestId });
      const order = state.orders[refund.orderId];
      return { refund: this.#refundDetail(state, refund), order: orderView(state, order) };
    });
  }

  /**
   * 退款对账：只沿原 requestId 查询，不另起流水。
   * 未被受理的原流水用相同 requestId 重发（收单端幂等）；
   * 已受理的查询结果并收敛 pending/refunded/failed。
   */
  async reconcileRefunds(actor) {
    if (actor) assert(['operations', 'finance'].includes(actor.role), 'FORBIDDEN', '只有运营或财务可以核对退款');
    const state = this.store.view();
    // failed 是已确认的外部失败，保留流水与资金责任，但不自动反复查询；
    // 未明（requested/pending）的才需要沿原流水持续收敛。
    const outstanding = Object.values(state.refunds).filter((refund) => !['refunded', 'failed'].includes(refund.status));
    const results = [];
    for (const refund of outstanding) {
      if (!this.peer?.available) {
        results.push({ requestId: refund.requestId, outcome: 'peer_not_configured' });
        continue;
      }
      try {
        let record = await this.peer.queryRefund(refund.requestId);
        if (!record && refund.status === 'requested') {
          await this.peer.submitRefund(refund);
          record = await this.peer.queryRefund(refund.requestId);
        }
        if (!record) {
          results.push({ requestId: refund.requestId, outcome: 'missing_at_peer' });
          continue;
        }
        await this.#write(null, 'refund.reconcile', refund.requestId, (draft) => {
          const current = draft.refunds[refund.requestId];
          markRefundAccepted(current, record);
          const remote = record.result || {};
          if (['pending', 'refunded', 'failed'].includes(remote.status)) {
            applyRefundResult(draft, current, { ...remote, requestId: current.requestId });
          }
        });
        results.push({ requestId: refund.requestId, outcome: 'checked', status: this.store.view().refunds[refund.requestId].status });
      } catch (error) {
        await this.#write(null, 'refund.reconcile_error', refund.requestId, (draft) => {
          markRefundUnreachable(draft.refunds[refund.requestId], error);
        });
        results.push({ requestId: refund.requestId, outcome: 'error', error: error.message });
      }
    }
    return results;
  }

  #refundDetail(state, refund) {
    return { ...refundView(refund), external: state.refundExternal[refund.requestId] || null };
  }

  async refundView(actor, requestId) {
    const state = this.store.view();
    const refund = state.refunds[requestId];
    assert(refund, 'NOT_FOUND', '退款流水不存在');
    const order = state.orders[refund.orderId];
    assert(this.#canSeeRefund(actor, order, refund), 'FORBIDDEN', '无权查看该退款');
    return this.#refundDetail(state, refund);
  }

  async refunds(actor) {
    assert(['operations', 'finance', 'buyer', 'acquirer', 'visitor'].includes(actor.role), 'FORBIDDEN', '该身份不能查看退款台账');
    const state = this.store.view();
    return Object.values(state.refunds)
      .filter((refund) => this.#canSeeRefund(actor, state.orders[refund.orderId], refund))
      .map((refund) => this.#refundDetail(state, refund));
  }

  #canSeeRefund(actor, order, refund) {
    if (!order) return actor.role === 'operations' || actor.role === 'finance';
    if (actor.role === 'operations' || actor.role === 'finance') return true;
    if (actor.role === 'visitor') return order.audienceId === actor.personId;
    if (actor.role === 'buyer' || actor.role === 'acquirer') return order.buyerId === actor.id || order.purchaserId === actor.id;
    return false;
  }

  // ---- 订单与经营视图 ----

  async order(actor, orderId) {
    const state = this.store.view();
    const order = state.orders[orderId];
    assert(order, 'NOT_FOUND', '订单不存在');
    this.#assertOrderAccess(actor, order);
    return orderView(state, order);
  }

  async orders(actor) {
    const state = this.store.view();
    return Object.values(state.orders)
      .filter((order) => this.#maySeeOrder(actor, order))
      .map((order) => orderView(state, order));
  }

  #maySeeOrder(actor, order) {
    if (actor.role === 'operations' || actor.role === 'finance') return true;
    if (actor.role === 'visitor') return order.audienceId === actor.personId;
    if (actor.role === 'buyer' || actor.role === 'acquirer') return order.buyerId === actor.id || order.purchaserId === actor.id;
    return false;
  }

  #assertOrderAccess(actor, order) {
    if (this.#maySeeOrder(actor, order)) return;
    if (actor.role === 'gate') fail('FORBIDDEN', '检票身份不能查看订单消费明细');
    if (actor.role === 'eligibility') fail('FORBIDDEN', '复核员不能查看订单消费明细');
    fail('FORBIDDEN', '无权查看该订单');
  }

  async tasks(actor, { orderId, status } = {}) {
    assert(['operations', 'finance', 'buyer', 'acquirer'].includes(actor.role), 'FORBIDDEN', '无权查看待办');
    const state = this.store.view();
    return Object.values(state.tasks)
      .filter((task) => {
        if (status && task.status !== status) return false;
        if (orderId && task.orderId !== orderId) return false;
        if (actor.role === 'operations' || actor.role === 'finance') return true;
        const order = state.orders[task.orderId];
        return order && (order.buyerId === actor.id || order.purchaserId === actor.id);
      })
      .map(taskView);
  }

  /**
   * 实名更正。只允许同一身份组内更正（确认是同一人）；
   * 不能把订单或权益转给另一身份组的人。
   */
  async correctIdentity(actor, orderId, input) {
    return this.#write(actor, 'identity.correct', orderId, (state) => {
      assert(['operations', 'buyer', 'acquirer'].includes(actor.role), 'FORBIDDEN', '该身份不能更正实名');
      const order = state.orders[orderId];
      assert(order, 'NOT_FOUND', '订单不存在');
      if (actor.role !== 'operations') {
        assert(actor.id === order.buyerId || actor.id === order.purchaserId, 'FORBIDDEN', '只有购买人或付款人可以办理实名更正');
      }
      assert(input.confirmSamePerson === true, 'IDENTITY_MISMATCH', '实名更正需确认更正后仍为同一人');
      const target = this.catalog.person(input.personId);
      assert(target, 'NOT_FOUND', '更正后的观众不存在');
      const current = this.catalog.person(order.audienceId);
      assert(current, 'NOT_FOUND', '订单当前观众不存在');
      assert(target.identityGroup && target.identityGroup === current.identityGroup, 'IDENTITY_MISMATCH', '更正后的身份与订单观众不是同一人；实名更正不能用于转票');
      assert(typeof input.document === 'string' && input.document === target.document, 'IDENTITY_MISMATCH', '证件与更正对象不符或缺失');

      const from = order.audienceId;
      order.audienceId = target.id;
      for (const itemId of order.itemIds) state.items[itemId].audienceId = target.id;
      for (const admission of Object.values(state.admissions)) if (admission.personId === from) admission.personId = target.id;
      for (const list of Object.values(state.slots)) for (const entry of list) if (entry.personId === from) entry.personId = target.id;
      state.identityAliases[from] = target.id;
      const correctionId = newId('idcorr');
      state.corrections[correctionId] = {
        correctionId,
        orderId,
        from,
        to: target.id,
        document: target.document,
        by: actor.id,
        at: nowIso(),
        note: typeof input.note === 'string' ? input.note.slice(0, 300) : null
      };
      return { correction: state.corrections[correctionId], order: orderView(state, order) };
    });
  }

  /** 观众当日全景：当前凭证、订单逐项金额、资格与待办。 */
  async snapshot(actor, personId, date) {
    const state = this.store.view();
    assert(isDateText(date), 'INVALID_REQUEST', '日期需为 YYYY-MM-DD');
    assert(['operations', 'finance', 'buyer', 'acquirer', 'visitor'].includes(actor.role), 'FORBIDDEN', '检票身份不能查看订单消费明细');
    const canonical = canonicalPerson(this.catalog, state, personId);
    assert(this.#canSeePerson(actor, canonical, state), 'FORBIDDEN', '无权查看该观众的凭证');
    const orders = Object.values(state.orders).filter((order) => order.audienceId === canonical);
    return {
      personId: canonical,
      date,
      passes: currentPasses(state, this.catalog, canonical, date),
      orders: orders.map((order) => orderView(state, order)),
      eligibility: Object.values(state.eligibility)
        .filter((item) => item.personId === canonical)
        .map((item) => ({
          applicationId: item.applicationId,
          activityId: item.activityId,
          status: item.status,
          revision: item.revision,
          reviewerId: item.reviewerId
        })),
      tasks: Object.values(state.tasks)
        .filter((task) => task.personId === canonical || (task.orderId && state.orders[task.orderId]?.audienceId === canonical))
        .map(taskView),
      refunds: Object.values(state.refunds)
        .filter((refund) => state.orders[refund.orderId]?.audienceId === canonical)
        .map((refund) => this.#refundDetail(state, refund))
    };
  }

  async auditLog(actor, { target, limit } = {}) {
    assert(actor.role === 'operations', 'FORBIDDEN', '只有运营可以读取审计');
    const state = this.store.view();
    const entries = state.audit.filter((entry) => !target || entry.target === target || entry.orderId === target);
    const take = Math.min(Number(limit) || 200, 1000);
    return entries.slice(-take);
  }
}

export function canonicalPerson(catalog, state, personId) {
  let current = personId;
  const seen = new Set();
  while (state.identityAliases[current] && !seen.has(current)) {
    seen.add(current);
    current = state.identityAliases[current];
  }
  return current;
}

export function sameIdentity(catalog, state, a, b) {
  const pa = catalog.person(a);
  const pb = catalog.person(b);
  if (pa && pb && pa.identityGroup && pa.identityGroup === pb.identityGroup) return true;
  return canonicalPerson(catalog, state, a) === canonicalPerson(catalog, state, b);
}
