import { AsyncLocalStorage } from 'node:async_hooks';

/** Serialize Agent turns and control operations (such as clearing) per session. */
const sessionTails = new Map<string, Promise<void>>();
const sessionOperationContext = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();

export async function acquireSessionOperation(sessionId: string): Promise<() => void> {
  const key = String(sessionId);
  const previous = sessionTails.get(key) || Promise.resolve();
  let releaseGate!: () => void;
  let released = false;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const tail = previous.catch(() => {}).then(() => gate);
  sessionTails.set(key, tail);
  await previous.catch(() => {});

  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (sessionTails.get(key) === tail) sessionTails.delete(key);
  };
}

export async function withSessionOperation<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
  const key = String(sessionId);
  const current = sessionOperationContext.getStore();
  // session.clear may be invoked by a tool during an Agent turn which already
  // owns this session gate. Re-entering the same gate would wait forever.
  if (current?.get(key)?.active) return await operation();
  const release = await acquireSessionOperation(key);
  try {
    return await runInSessionOperationContext(key, operation);
  } finally {
    release();
  }
}

/** Run a callback under an already acquired session gate. */
export async function runInSessionOperationContext<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
  const key = String(sessionId);
  const current = sessionOperationContext.getStore();
  if (current?.get(key)?.active) return await operation();
  const ownership = { active: true };
  const next = new Map(current || []);
  next.set(key, ownership);
  try {
    return await sessionOperationContext.run(next, operation);
  } finally {
    // Detached async work inherits this context even after its owner returns.
    // Expire the shared token so it cannot bypass a later turn's session gate.
    ownership.active = false;
  }
}
