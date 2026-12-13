/**
 * SDK-internal capability token + bound-phase execution + the Fork
 * operation lock.
 *
 * This module is deliberately NOT in package.json "exports": npm
 * consumers cannot deep-import it, so the token cannot be used to
 * forge a non-impersonated actor, suppress impersonation taint, or
 * backdate an execute() phase. Only SDK-internal call sites
 * (fork.ephemeral, deal paths) and the Move publish/upgrade paths
 * (which bind the phase at publishPackage/upgradePackage entry,
 * before compilation/gas-selection awaits can let a phase flip
 * downgrade an exploit-phase publish to setup) import it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DEFAULT_EXECUTE_TIMEOUT_MS,
  DEFAULT_READ_TIMEOUT_MS,
  ReadTimeoutError,
  assertTimeoutMs,
  withTimeout,
} from '../timeouts.js';

export const INTERNAL = Symbol('suiforge.internal');

/**
 * Execute `tx` as `actor` with the taint/journal phase bound to
 * `phase` (captured by the internal caller at submission), instead
 * of whatever phase is current when execute() is finally reached.
 * Foreign actor shapes ignore the extra arguments; a missing/invalid
 * phase falls back to plain execute() (phase sampled at execute).
 */
export function executeAtBoundPhase(
  actor: { execute(tx: any, opts?: any, internalToken?: symbol): Promise<any> },
  tx: any,
  opts: Record<string, unknown> | undefined,
  phase: string | undefined,
): Promise<any> {
  if (phase !== 'setup' && phase !== 'exploit') {
    return actor.execute(tx, opts);
  }
  return actor.execute(tx, { ...opts, _phase: phase }, INTERNAL);
}

/** Phase bound at an internal caller's entry, or undefined. */
export function boundPhaseOf(fork: { currentPhase?: unknown } | null | undefined):
  | 'setup'
  | 'exploit'
  | undefined {
  const p = fork?.currentPhase;
  return p === 'setup' || p === 'exploit' ? p : undefined;
}

// ---------------------------------------------------------------------------
// Fork operation lock (Wave 9 cluster 4)
//
// One FIFO mutex per Fork serializes every state-mutating cheatcode /
// execution: Actor.execute, fork.deal, fork.dealCoin, fork.ephemeral
// (composite: deal + journal), fork.warp, fork.advanceCheckpoint,
// fork.snapshot, fork.revert, publishPackage and upgradePackage.
// Without it, concurrent submissions interleave at every await:
// deal() enumerates whale coins and a concurrent deal spends the same
// coin objects; warp() moves the Clock between an execute's gas
// selection and its submission; snapshot() stops the engine under a
// pending execute; and journal/taint `seq` order (the stamp's
// phase-flip ordering key) reflects completion order, not the
// submission order the researcher actually issued.
//
// Phase binding: SUBMISSION, not lock acquisition. Each public entry
// point samples fork.currentPhase synchronously when called, before
// enqueueing. A queued exploit-phase op therefore stays exploit even
// if the phase flips to setup while it waits (no downgrade/laundering),
// and a queued setup op stays setup if the phase flips to exploit
// while it waits (no upgrade). Because the queue is FIFO, execution
// order == submission order, so journal/taint seq order is the order
// ops were issued in their bound phases. (phase() itself is sync and
// unlocked by design: it only relabels FUTURE submissions, and its
// journal entry lands at flip time, which the stamp's interleaving
// guard already grades fail-closed.)
//
// Reentrancy: internal compositions (deal -> execute, ephemeral ->
// deal, dealCoin -> deal/execute, publish/upgrade -> execute) must
// run inline under the outer op's lock hold, not queue behind
// themselves. Reentry is granted ONLY to call sites presenting the
// INTERNAL token (execute/deal) or calling this helper from SDK code
// with `reentrant: true` — never merely because the async context
// happens to be inside a locked op. User callbacks invoked from
// within a locked op (tx build plugins, args builders, warn sinks)
// inherit the AsyncLocalStorage context, so ALS-presence alone would
// let them bypass serialization; instead a non-internal nested call
// on the same Fork FAILS FAST with a clear error rather than
// deadlocking (awaiting it) or interleaving (reentering). The token
// is a module-private symbol in a non-exported module, so user code
// cannot forge it (Symbol('suiforge.internal') is a different symbol).
//
// The lock instance lives in a WeakMap keyed by the Fork object, not
// on the Fork itself: no property/symbol reflection on a Fork reaches
// it, and foreign fork-shaped objects (publish/upgrade duck-typing)
// get their own per-object lock. A null/non-object fork runs unlocked
// here; an SDK Actor's execute still serializes on its real Fork.
//
// Release: the hold is released in a `finally`, so throws, Move
// aborts (TransactionAbortError) and RPC failures all free the queue;
// the next queued op then runs. Handoff is via queueMicrotask so a
// long queue of synchronously-throwing ops cannot recurse the stack.
// The fast path (lock free) starts the op synchronously, preserving
// the pre-lock sync side effects (submission-phase capture, pre-send
// taint) that callers may observe before awaiting.
// ---------------------------------------------------------------------------

interface OpContext {
  lock: ForkOpLock;
  /** False once the outermost hold is released; stale contexts
   *  (timers/callbacks created inside an op but firing after it
   *  completed) are treated as fresh top-level submissions. */
  active: boolean;
}

const opContext = new AsyncLocalStorage<OpContext>();

class ForkOpLock {
  private held = false;
  // Head index into queue (shift() is O(waiters) per release, O(n^2)
  // for n queued operations — Wave 10). Compacted when drained.
  private queueHead = 0;
  private readonly queue: Array<{
    fn: () => Promise<unknown>;
    resolve: (v: any) => void;
    reject: (e: unknown) => void;
  }> = [];

  run<T>(fn: () => Promise<T>, reentrant: boolean): Promise<T> {
    const ctx = opContext.getStore();
    if (ctx && ctx.lock === this && ctx.active) {
      if (reentrant) return fn();
      throw new Error(
        'SuiForge: nested fork operation from within a running fork ' +
          'operation (e.g. calling execute/deal/warp/snapshot/' +
          'publishPackage inside a transaction build plugin or other ' +
          'callback of a pending operation) would deadlock or break ' +
          'operation serialization. Submit it after the current ' +
          'operation completes instead of awaiting it inside the callback.',
      );
    }
    if (!this.held) {
      this.held = true;
      return this.runHeld(fn);
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        fn: fn as () => Promise<unknown>,
        resolve,
        reject,
      });
    });
  }

  private async runHeld<T>(fn: () => Promise<T>): Promise<T> {
    const ctx: OpContext = { lock: this, active: true };
    try {
      return await opContext.run(ctx, fn);
    } finally {
      ctx.active = false;
      this.release();
    }
  }

  private release(): void {
    const next = this.queue[this.queueHead];
    if (!next) {
      this.queue.length = 0;
      this.queueHead = 0;
      this.held = false;
      return;
    }
    this.queueHead++;
    if (this.queueHead >= 1024 && this.queueHead * 2 >= this.queue.length) {
      this.queue.splice(0, this.queueHead);
      this.queueHead = 0;
    }
    // Held stays true across the handoff: submissions arriving before
    // the microtask runs queue behind `next`, preserving FIFO.
    queueMicrotask(() => {
      this.runHeld(next.fn).then(next.resolve, next.reject);
    });
  }
}

const locks = new WeakMap<object, ForkOpLock>();

/**
 * Run `fn` serialized on `fork`'s operation lock. `reentrant` must be
 * true only for SDK-internal compositions presenting the INTERNAL
 * token (or internal call sites composing a locked op); public entry
 * points pass false so nested user-callback submissions fail fast.
 */
export function runForkOperation<T>(
  fork: object | null | undefined,
  fn: () => Promise<T>,
  reentrant: boolean,
): Promise<T> {
  if (fork === null || (typeof fork !== 'object' && typeof fork !== 'function')) {
    return fn();
  }
  let lock = locks.get(fork);
  if (!lock) {
    lock = new ForkOpLock();
    locks.set(fork, lock);
  }
  if (reentrant) return lock.run(fn, true);
  // 02 M3/08 M1: a timed-out submission may still be in flight. The
  // next operation must not interleave with it (warp/deal/revert/
  // execute racing a landing tx resurrects reverted state and breaks
  // journal order). Wait for settlement inside the lock hold.
  return lock.run(async () => {
    await awaitPendingSubmissions(fork);
    return fn();
  }, false);
}

// ---------------------------------------------------------------------------
// Private RPC client registry (Wave 10 SFR-01)
//
// Fork#client is a #private field: there is no public `fork.client`
// read any more, because handing out the live stock client let a PoC
// execute/read entirely outside Actor.execute — invisible to the
// journal, taint and stamp, beside an otherwise clean GREEN. SDK-
// internal modules that legitimately need the client for instrumented
// paths (Actor.execute, balance/object/dynamic-field reads, Move
// publish/upgrade gas selection) resolve it through this WeakMap,
// keyed by the Fork object with a getter so custom-client assignment
// and stock-client recreation are always seen current. Like the lock
// WeakMap above, no property/symbol reflection on a Fork reaches it,
// and this module is not in package.json "exports", so npm consumers
// cannot import the resolver. The only public raw access left is
// Fork.rawClient(), which journals + caps the stamp at YELLOW.
//
// Foreign fork-shaped objects (plain-object mocks in tests, duck-typed
// publish/upgrade forks) are not registered: clientOfFork falls back
// to their own `.client` property (undefined when absent — the caller
// decides whether that is fatal), and clientOfForkOrClient falls back
// to `.client ?? itself` for helpers documented as fork-or-client.
// ---------------------------------------------------------------------------

const forkClients = new WeakMap<
  object,
  () => { client: any; readTimeoutMs?: number; executeTimeoutMs?: number } | any
>();

/** Register a real Fork's private-client getter. SDK-internal only.
 *  The getter may return the client directly or {client, readTimeoutMs,
 *  executeTimeoutMs} so every wait through it is bounded (08 M2/09 P-4). */
export function registerForkClient(fork: object, getter: () => any): void {
  forkClients.set(fork, getter);
}

/** True when `fork` is a real Fork with a registered private client. */
export function hasForkClient(fork: unknown): boolean {
  return (
    fork !== null &&
    (typeof fork === 'object' || typeof fork === 'function') &&
    forkClients.has(fork as object)
  );
}

// ---------------------------------------------------------------------------
// Bounded client (08 M2 / 09 P-4): EVERY promise-returning method call
// through an instrumented client is raced against readTimeoutMs
// (executeTransaction against executeTimeoutMs, 0 = explicit disable).
// Previously only the submission RPC was bounded; gRPC reads, gas
// selection, pagination pages and linkage could hang forever inside
// the FIFO fork lock. The proxy is recursive (client.core.*,
// client.stateService.*, …), identity-cached per target+timeouts, and
// binds methods to the real target so #private fields keep working.
// It does not cancel the underlying request (no abort on these calls);
// it bounds the caller's wait and names the wedged surface.
// ---------------------------------------------------------------------------

const boundedCache = new WeakMap<object, Map<string, any>>();
const boundedTargets = new WeakMap<object, object>();

export function unwrapBoundedClient(value: any): any {
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    return boundedTargets.get(value as object) ?? value;
  }
  return value;
}

export function boundedClient(
  client: any,
  opts: { readTimeoutMs?: number; executeTimeoutMs?: number } = {},
): any {
  if (client === null || (typeof client !== 'object' && typeof client !== 'function')) {
    return client;
  }
  if (boundedTargets.has(client as object)) return client;
  const readTimeoutMs = assertTimeoutMs(opts.readTimeoutMs, 'readTimeoutMs', {
    defaultMs: DEFAULT_READ_TIMEOUT_MS,
  });
  const executeTimeoutMs = assertTimeoutMs(
    opts.executeTimeoutMs,
    'executeTimeoutMs',
    { defaultMs: DEFAULT_EXECUTE_TIMEOUT_MS, allowZeroDisable: true },
  );
  const wrap = (target: any, path: string): any => {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
      return target;
    }
    if (boundedTargets.has(target as object)) return target;
    let byKey = boundedCache.get(target as object);
    if (!byKey) {
      byKey = new Map();
      boundedCache.set(target as object, byKey);
    }
    const key = `${readTimeoutMs}:${executeTimeoutMs}:${path}`;
    const hit = byKey.get(key);
    if (hit) return hit;
    const proxy = new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === 'then') return undefined; // never thenable
        const value = Reflect.get(t, prop, t);
        if (typeof value === 'function') {
          const name = typeof prop === 'string' ? prop : String(prop);
          return (...args: unknown[]) => {
            const result = value.apply(t, args);
            if (result !== null && typeof result?.then === 'function') {
              // executeTransaction is bounded by Actor.execute with
              // the per-call executeTimeoutMs + executedMaybe/pending
              // semantics; bounding it here at the fork default could
              // pre-empt a larger per-call bound with the wrong error.
              if (name === 'executeTransaction') return result;
              return withTimeout(Promise.resolve(result), readTimeoutMs, () =>
                new ReadTimeoutError(`RPC read (${path}${name})`, readTimeoutMs),
              );
            }
            return wrap(result, `${path}${name}.`);
          };
        }
        if (value !== null && typeof value === 'object') {
          return wrap(value, `${path}${typeof prop === 'string' ? prop : ''}.`);
        }
        return value;
      },
    });
    boundedTargets.set(proxy as object, target as object);
    byKey.set(key, proxy);
    return proxy;
  };
  return wrap(client, '');
}

function resolveRegistered(fork: any): any {
  const got = forkClients.get(fork as object)!();
  if (got !== null && typeof got === 'object' && 'client' in got) {
    return boundedClient(got.client, {
      readTimeoutMs: got.readTimeoutMs,
      executeTimeoutMs: got.executeTimeoutMs,
    });
  }
  return boundedClient(got);
}

/**
 * The RPC client behind a Fork-shaped value: a real Fork's #private
 * client, else a foreign object's own `.client` (possibly undefined).
 * Always bounded (08 M2): no instrumented read can hang forever.
 */
export function clientOfFork(fork: any): any {
  if (hasForkClient(fork)) return resolveRegistered(fork);
  const client = fork?.client;
  return client === undefined ? undefined : boundedClient(client);
}

/**
 * The RPC client behind a fork-or-client value: a real Fork's
 * #private client, else `.client` when present, else the value
 * itself (a bare client/mock passed directly). Always bounded.
 */
export function clientOfForkOrClient(forkOrClient: any): any {
  if (hasForkClient(forkOrClient)) return resolveRegistered(forkOrClient);
  return boundedClient(forkOrClient?.client ?? forkOrClient);
}

// ---------------------------------------------------------------------------
// Pending (timed-out but unsettled) submissions (02 M3 / 08 M1).
// When execute() times out the caller unblocks, but the submission may
// still land. It is tracked here: the next non-reentrant fork
// operation waits for settlement before running (no interleave, no
// state resurrection after revert, journal order == execution order),
// and Fork.close()/record finalisation can await/disclose it.
// ---------------------------------------------------------------------------

const pendingByFork = new WeakMap<object, Set<Promise<unknown>>>();

export function trackPendingSubmission(
  fork: object,
  settlement: Promise<unknown>,
): void {
  let set = pendingByFork.get(fork);
  if (!set) {
    set = new Set();
    pendingByFork.set(fork, set);
  }
  // Guarded: settlement handlers must never reject unhandled.
  const guarded = settlement.then(
    () => undefined,
    () => undefined,
  );
  set.add(guarded);
  void guarded.then(() => {
    set.delete(guarded);
  });
}

export function pendingSubmissionCount(fork: unknown): number {
  if (fork === null || (typeof fork !== 'object' && typeof fork !== 'function')) {
    return 0;
  }
  return pendingByFork.get(fork as object)?.size ?? 0;
}

/** Wait until no tracked submission is in flight (loop: a settlement
 *  handler may itself submit). Bounded when timeoutMs > 0. */
export async function awaitPendingSubmissions(
  fork: unknown,
  timeoutMs = 0,
): Promise<boolean> {
  if (fork === null || (typeof fork !== 'object' && typeof fork !== 'function')) {
    return true;
  }
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  for (;;) {
    const set = pendingByFork.get(fork as object);
    if (!set || set.size === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const waits = [...set];
    if (timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timed = await Promise.race([
        Promise.allSettled(waits).then(() => true),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), remaining);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (!timed) return false;
    } else {
      await Promise.allSettled(waits);
    }
  }
}

// ---------------------------------------------------------------------------
// Actor/Fork brand registry (0.1.6 High2 + 02 M2 foreign-actor rail)
//
// Duck-typed actor/fork shapes must not inherit SDK provenance claims.
// Real Actor/Fork instances register here at construction (WeakMap/
// WeakSet keyed by identity — no property reflection reaches it, and
// this module is not exported). Publish/upgrade consult the brand:
// a foreign actor's impersonation state is unknown, so it is graded
// as asserted-sender (tainted), never as permissionless evidence.
// ---------------------------------------------------------------------------

const sdkActors = new WeakMap<object, object>(); // actor -> its Fork
const sdkForks = new WeakSet<object>();

export function registerSdkActor(actor: object, fork: object): void {
  sdkActors.set(actor, fork);
}
export function isSdkActor(actor: unknown): boolean {
  return (
    actor !== null &&
    (typeof actor === 'object' || typeof actor === 'function') &&
    sdkActors.has(actor as object)
  );
}
/** The Fork a real SDK Actor belongs to, else undefined. */
export function forkOfSdkActor(actor: unknown): object | undefined {
  return isSdkActor(actor) ? sdkActors.get(actor as object) : undefined;
}
export function registerSdkFork(fork: object): void {
  sdkForks.add(fork);
}
export function isSdkFork(fork: unknown): boolean {
  return (
    fork !== null &&
    (typeof fork === 'object' || typeof fork === 'function') &&
    sdkForks.has(fork as object)
  );
}
