/**
 * Child-process timeout discipline (audit 08 M3): a timeout/maxBuffer
 * kill must escalate SIGTERM -> grace -> SIGKILL and await `close`
 * before the caller is told the child timed out. Rejecting immediately
 * after SIGTERM left SIGTERM-ignoring children running (a warp could
 * still apply, a compiler keep writing) while the error claimed death.
 * If even SIGKILL does not produce `close` within a second grace, the
 * result says exit is UNCONFIRMED instead of claiming a signal death.
 * argv-only spawn, never a shell.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export const DEFAULT_KILL_GRACE_MS = 1_000;

export interface KillResult {
  /** True when `close` was observed (exit confirmed). */
  closed: boolean;
  /** Last signal sent. */
  signalSent: 'SIGTERM' | 'SIGKILL';
  /** Signal reported by close, when closed by signal. */
  closeSignal: string | null;
  closeCode: number | null;
}

export function killChildEscalating(
  child: ChildProcess,
  graceMs: number = DEFAULT_KILL_GRACE_MS,
): Promise<KillResult> {
  const grace =
    Number.isSafeInteger(graceMs) && graceMs >= 0
      ? graceMs
      : DEFAULT_KILL_GRACE_MS;
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      closed: true,
      signalSent: 'SIGTERM',
      closeSignal: child.signalCode,
      closeCode: child.exitCode,
    });
  }
  return new Promise((resolvePromise) => {
    let signalSent: 'SIGTERM' | 'SIGKILL' = 'SIGTERM';
    let done = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = (r: KillResult) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      resolvePromise(r);
    };
    child.once('close', (code, signal) =>
      finish({
        closed: true,
        signalSent,
        closeSignal: signal,
        closeCode: code,
      }),
    );
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone; close handler / unconfirmed timer decides */
    }
    timers.push(
      setTimeout(() => {
        signalSent = 'SIGKILL';
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        timers.push(
          setTimeout(
            () =>
              finish({
                closed: false,
                signalSent,
                closeSignal: null,
                closeCode: null,
              }),
            grace,
          ),
        );
      }, grace),
    );
  });
}

export interface RunChildOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type ChildRunError = Error & {
  code?: number | string;
  signal?: string;
  killed?: boolean;
  killUnconfirmed?: boolean;
  stdout?: string;
  stderr?: string;
};

/** Spawn argv-only, collect capped output, escalate on timeout/overflow. */
export async function runChildProcess(
  file: string,
  args: string[],
  opts: RunChildOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  const child = spawn(file, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(opts.env ? { env: opts.env } : {}),
  });
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let outBytes = 0;
  let errBytes = 0;
  let failure: ChildRunError | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const closed = new Promise<{ code: number | null; signal: string | null }>(
    (resolvePromise, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolvePromise({ code, signal }));
    },
  );
  // The error path below awaits `closed`; keep a handler attached so a
  // spawn error never surfaces as an unhandled rejection first.
  closed.catch(() => undefined);

  const beginKill = (err: ChildRunError) => {
    if (failure) return;
    failure = err;
    void killChildEscalating(child, opts.killGraceMs).then((kill) => {
      err.killed = true;
      err.signal = kill.closeSignal ?? kill.signalSent;
      if (!kill.closed) {
        err.killUnconfirmed = true;
        err.message +=
          ' (SIGTERM+SIGKILL sent but child exit is UNCONFIRMED — ' +
          'it may still be running)';
      }
      // Settle the awaiting path even if close never arrives.
      settle?.();
    });
  };
  let settle: (() => void) | null = null;
  const killSettled = new Promise<void>((r) => {
    settle = r;
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    outBytes += chunk.length;
    if (outBytes > maxBuffer) {
      const err = new Error(
        `stdout maxBuffer length exceeded (${maxBuffer} bytes)`,
      ) as ChildRunError;
      err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      beginKill(err);
      return;
    }
    outChunks.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    errBytes += chunk.length;
    if (errBytes > maxBuffer) {
      const err = new Error(
        `stderr maxBuffer length exceeded (${maxBuffer} bytes)`,
      ) as ChildRunError;
      err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      beginKill(err);
      return;
    }
    errChunks.push(chunk);
  });
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error(
        `Command timed out after ${opts.timeoutMs}ms: ${file} ${args.join(' ')}`,
      ) as ChildRunError;
      beginKill(err);
    }, opts.timeoutMs);
  }

  try {
    const result = await Promise.race([
      closed.then((r) => ({ kind: 'closed' as const, ...r })),
      killSettled.then(() => ({ kind: 'killed' as const, code: null, signal: null })),
    ]);
    const failed = failure as ChildRunError | null;
    if (failed) {
      // Ensure escalation finished (close awaited or unconfirmed).
      await killSettled;
      failed.stdout = Buffer.concat(outChunks).toString('utf8');
      failed.stderr = Buffer.concat(errChunks).toString('utf8');
      throw failed;
    }
    const stdout = Buffer.concat(outChunks).toString('utf8');
    const stderr = Buffer.concat(errChunks).toString('utf8');
    if (result.code === 0) return { stdout, stderr };
    const err = new Error(
      result.signal
        ? `Command failed: ${file} ${args.join(' ')} (signal ${result.signal})`
        : `Command failed: ${file} ${args.join(' ')} (exit ${result.code})`,
    ) as ChildRunError;
    err.code = result.code ?? undefined;
    err.signal = result.signal ?? undefined;
    err.stdout = stdout;
    err.stderr = stderr;
    throw err;
  } catch (err) {
    const failed = failure as ChildRunError | null;
    if (failed && err !== failed) {
      await killSettled;
      failed.stdout = Buffer.concat(outChunks).toString('utf8');
      failed.stderr = Buffer.concat(errChunks).toString('utf8');
      throw failed;
    }
    const e = err as ChildRunError;
    if (e.stdout === undefined) {
      e.stdout = Buffer.concat(outChunks).toString('utf8');
      e.stderr = Buffer.concat(errChunks).toString('utf8');
    }
    throw e;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
