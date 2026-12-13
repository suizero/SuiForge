/**
 * Shared timeout policy (Wave 12B SDK gaps).
 *
 * One validation rule for every user-facing timeout so the SDK, CLI
 * config and engine cannot drift apart:
 *  - startTimeoutMs: finite, > 0, <= MAX_TIMEOUT_MS. No disable value:
 *    a boot that never answers must fail, not hang a CI job forever.
 *  - executeTimeoutMs: same, plus 0 = explicitly disabled (the caller
 *    opts back into an unbounded submission RPC wait).
 * Defaults preserve prior behaviour where one existed (engine boot
 * 180s) and bound the one wait that previously had none (execute RPC
 * submission, 120s — generous for a loopback fork, finite so a wedged
 * engine surfaces as a named error instead of a silent hang).
 */

export const DEFAULT_START_TIMEOUT_MS = 180_000;
export const DEFAULT_EXECUTE_TIMEOUT_MS = 120_000;
/** Default bound for every non-submission RPC/read/prepare wait. */
export const DEFAULT_READ_TIMEOUT_MS = 30_000;
/** 24h: sanity ceiling shared with the engine's historical bound. */
export const MAX_TIMEOUT_MS = 86_400_000;

/**
 * Validate a timeout option. `undefined` returns the default.
 * Throws an Error naming the option and the accepted range — an
 * invalid timeout must never be silently ignored (a typo'd value
 * that quietly reverts to the default is how a boot still times out
 * after the user "raised" it).
 */
export function assertTimeoutMs(
  value: number | undefined,
  label: string,
  opts: { defaultMs?: number; allowZeroDisable?: boolean } = {},
): number {
  if (value === undefined) {
    if (opts.defaultMs === undefined) throw new Error(`SuiForge: ${label} is required`);
    return opts.defaultMs;
  }
  const zeroOk = opts.allowZeroDisable === true && value === 0;
  if (
    !zeroOk &&
    (typeof value !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value <= 0 ||
      value > MAX_TIMEOUT_MS)
  ) {
    // JSON.stringify(BigInt) throws a raw TypeError; format safely so
    // the named validation error is what the caller sees (08 L1).
    let shown: string;
    try { shown = JSON.stringify(value) ?? String(value); }
    catch { shown = String(value); }
    throw new Error(
      `SuiForge: invalid ${label} ${shown} ` +
        `(expected an integer number of milliseconds, ` +
        `${opts.allowZeroDisable ? '0 (disabled) or ' : ''}1..${MAX_TIMEOUT_MS})`,
    );
  }
  return value;
}

/**
 * Thrown when an execute submission RPC does not answer within
 * executeTimeoutMs. The transaction MAY have executed on the fork
 * (the request was sent; only the response is missing), so
 * `executedMaybe` is always true: never blindly retry — a retry can
 * double-execute. Check fork state/journal first. The timeout bounds
 * the caller's wait, not the engine: the underlying RPC is not
 * cancelled (the client exposes no abort for this call). The fork
 * operation lock is HELD until the submission settles (02 M3/08 M1):
 * the caller unblocks at the timeout, but no later fork operation,
 * record finalisation or close can interleave with the in-flight
 * submission. Its late outcome is journalled/tainted in the phase
 * bound at submission before the lock is released.
 */
export class ExecuteTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly executedMaybe = true;
  readonly code = 'SUIFORGE_EXECUTE_TIMEOUT';
  constructor(timeoutMs: number) {
    super(
      `SuiForge: execute RPC did not answer within ${timeoutMs}ms ` +
        '(executeTimeoutMs) — the transaction may or may not have ' +
        'executed on the fork; do not blindly retry (a retry can ' +
        'double-execute). Check fork state/journal for the digest, ' +
        'raise executeTimeoutMs for legitimately slow executions, ' +
        'or restart the fork if the engine is wedged.',
    );
    this.name = 'ExecuteTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Race a promise against a timeout. timeoutMs 0 = disabled (returns
 * the promise untouched). On timeout the underlying operation keeps
 * running (no cancellation is claimed); its late settlement is
 * observed by the race handlers, so a late rejection is never an
 * unhandled rejection.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  makeError: () => Error,
): Promise<T> {
  if (timeoutMs === 0) return promise;
  assertTimeoutMs(timeoutMs, 'timeoutMs', { defaultMs: timeoutMs });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        // Ref'd on purpose: an unref'd timer plus a hung RPC with no
        // other handles would let Node exit silently instead of
        // surfacing the timeout.
        timer = setTimeout(() => reject(makeError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Thrown when a non-submission read/prepare wait exceeds its bound. */
export class ReadTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly code = 'SUIFORGE_READ_TIMEOUT';
  constructor(label: string, timeoutMs: number) {
    super(
      `SuiForge: ${label} did not answer within ${timeoutMs}ms ` +
        '(readTimeoutMs) — the fork/RPC may be wedged. The underlying ' +
        'request is not cancelled (no abort on this call), but no ' +
        'further fork operation was interleaved with it. Raise ' +
        'readTimeoutMs for legitimately slow reads or restart the fork.',
    );
    this.name = 'ReadTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}
