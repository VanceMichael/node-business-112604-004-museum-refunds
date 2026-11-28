import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';

/**
 * 单文件 JSON 状态仓。所有变更串行执行；写入先落临时文件并 fsync，再原子改名。
 * 因此外部退款流水、免费权益、名额占位与业务状态在同一次提交中持久化，
 * 服务重启或容器重建后继续核对原流水，而不是生成新的退款意图。
 */
export class Store {
  #file;
  #state = null;
  #queue = Promise.resolve();

  constructor(file) {
    this.#file = path.resolve(file);
  }

  async ready() {
    if (!this.#state) {
      this.#state = await readState(this.#file);
    }
    return this;
  }

  /** 只读快照。 */
  view() {
    if (!this.#state) throw new Error('状态仓尚未加载');
    return structuredClone(this.#state);
  }

  /**
   * 在独占上下文中变更状态。fn 收到可变草稿；返回后一次性落盘。
   * 抛错时不落盘，调用方看到的仍是上一次成功提交。
   */
  async transaction(fn) {
    const run = this.#queue.then(async () => {
      await this.ready();
      const draft = structuredClone(this.#state);
      const outcome = await fn(draft);
      await writeState(this.#file, draft);
      this.#state = draft;
      return outcome === undefined ? undefined : structuredClone(outcome);
    });
    this.#queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

export function emptyState() {
  return {
    version: 1,
    sequence: 0,
    offers: {},
    quotes: {},
    orders: {},
    items: {},
    payments: {},
    slots: {},
    admissions: {},
    eligibility: {},
    eligibilityReviews: {},
    refunds: {},
    refundExternal: {},
    supplements: {},
    corrections: {},
    identityAliases: {},
    tasks: {},
    idempotency: {},
    audit: []
  };
}

async function readState(file) {
  let raw;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
  if (!raw || raw.version !== 1) {
    throw new Error('状态仓版本不受支持：' + (raw && raw.version));
  }
  const base = emptyState();
  for (const key of Object.keys(base)) {
    if (raw[key] === undefined) continue;
    const defaults = base[key];
    if (Array.isArray(defaults)) {
      if (Array.isArray(raw[key])) base[key] = raw[key];
    } else if (defaults && typeof defaults === 'object') {
      if (raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key])) base[key] = raw[key];
    } else {
      base[key] = raw[key];
    }
  }
  return base;
}

async function writeState(file, state) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp';
  const handle = await open(temporary, 'w');
  try {
    await handle.writeFile(JSON.stringify(state));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

export function nextSeq(state, prefix) {
  state.sequence += 1;
  return prefix + '-' + String(state.sequence).padStart(6, '0');
}

export function audit(state, entry) {
  const record = { id: nextSeq(state, 'audit'), at: new Date().toISOString(), ...entry };
  state.audit.push(record);
  if (state.audit.length > 50_000) state.audit.splice(0, state.audit.length - 50_000);
  return record;
}
