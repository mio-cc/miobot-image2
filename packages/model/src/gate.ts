import { ModelError } from './ports.js';

/**
 * 按节点的并发闸门。
 *
 * 上游的并发额度是按 key 发的，所以限流的单位是**节点**，不是模型：
 * 同一个 key 上开 8 个 gpt-4o-mini 和开 8 个 gpt-image-2，对上游是一回事。
 * 之前配置里按「节点 + 模型」逐条存限制，一个 12 节点的账号能摊出上百行，
 * 而且没有任何一行对应真实存在的约束。
 *
 * 语义：limit <= 0 表示不限制；否则同一节点最多 limit 个请求在飞。
 * 排队等待不计入请求超时——超时从真正发出请求那一刻才开始算。
 */

interface PendingEntry {
  resolve: () => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  cancelled: boolean;
  admitted: boolean;
  settled: boolean;
  cleanup: () => void;
}

interface GateState {
  running: number;
  pending: PendingEntry[];
  /** 现读上限。存解析器而不是数值，用户在后台调整后已排队的请求也能跟着收敛。 */
  getLimit: () => number;
}

export interface GateSnapshotItem {
  nodeIndex: number;
  running: number;
  queued: number;
  limit: number;
}

export type ConcurrencyLimit = number | (() => number);

function capOf(value: unknown): number {
  const n = Math.trunc(Number(value) || 0);
  return n > 0 ? n : 0;
}

function cancelledError(): ModelError {
  return new ModelError('Model request was cancelled', {
    category: 'cancelled',
    retryable: false,
    code: 'request_aborted',
  });
}

export class NodeConcurrencyGate {
  private readonly states = new Map<number, GateState>();

  async run<T>(
    nodeIndex: number,
    limit: ConcurrencyLimit,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const getLimit = typeof limit === 'function' ? limit : () => limit;
    const cap = capOf(getLimit());
    if (signal?.aborted) throw cancelledError();
    if (cap <= 0) return task();

    const state = this.stateOf(nodeIndex, getLimit);
    // 每次调用都刷新解析器：上限改动要对已经排在队里的请求同样生效。
    state.getLimit = getLimit;

    if (state.running < cap) {
      state.running += 1;
    } else {
      await this.waitForSlot(nodeIndex, state, signal);
    }

    // drain 会预占 running 后才唤醒等待者；取消可能发生在唤醒和这里之间。
    if (signal?.aborted) {
      state.running -= 1;
      this.drain(nodeIndex, state);
      throw cancelledError();
    }

    try {
      return await task();
    } finally {
      state.running -= 1;
      this.drain(nodeIndex, state);
    }
  }

  snapshot(): GateSnapshotItem[] {
    return [...this.states.entries()].map(([nodeIndex, state]) => ({
      nodeIndex,
      running: state.running,
      queued: state.pending.length,
      limit: capOf(state.getLimit()),
    }));
  }

  private drain(nodeIndex: number, state: GateState): void {
    const cap = capOf(state.getLimit());
    // cap 为 0 表示用户中途把限制取消了，把积压的全放出去。
    while (state.pending.length && (cap <= 0 || state.running < cap)) {
      const next = state.pending.shift();
      if (!next) continue;

      // 先占位再复查 signal，确保被取消的项目绝不会拿走一个永久名额。
      state.running += 1;
      next.admitted = true;
      if (next.cancelled || next.signal?.aborted) {
        state.running -= 1;
        next.admitted = false;
        this.rejectPending(next);
        continue;
      }

      next.settled = true;
      next.cleanup();
      next.resolve();
    }
    if (!state.running && !state.pending.length) this.states.delete(nodeIndex);
  }

  private waitForSlot(nodeIndex: number, state: GateState, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry: PendingEntry = {
        resolve,
        reject,
        signal,
        cancelled: false,
        admitted: false,
        settled: false,
        cleanup: () => undefined,
      };
      const onAbort = () => {
        if (entry.settled || entry.admitted) return;
        entry.cancelled = true;
        const index = state.pending.indexOf(entry);
        if (index >= 0) state.pending.splice(index, 1);
        this.rejectPending(entry);
        if (!state.running && !state.pending.length) this.states.delete(nodeIndex);
      };

      entry.cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      state.pending.push(entry);
      // addEventListener 不会替已 aborted 的 signal 补发事件。
      if (signal?.aborted) onAbort();
    });
  }

  private rejectPending(entry: PendingEntry): void {
    if (entry.settled) return;
    entry.cancelled = true;
    entry.settled = true;
    entry.cleanup();
    entry.reject(cancelledError());
  }

  private stateOf(nodeIndex: number, getLimit: () => number): GateState {
    let state = this.states.get(nodeIndex);
    if (!state) {
      state = { running: 0, pending: [], getLimit };
      this.states.set(nodeIndex, state);
    }
    return state;
  }
}
