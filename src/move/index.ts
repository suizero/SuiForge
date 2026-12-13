/**
 * SuiForge Move publish + call subsystem .
 *
 * Move testing on a mainnet fork is a core SuiForge surface: publish a new
 * (attacker/test) package onto forked mainnet state, then call it against
 * real mainnet objects (Clock 0x6, real coins, real protocol packages) in
 * multi-transaction sequences.
 *
 * Safety model — read before touching this file:
 *  - The Sui CLI is used as a COMPILER ONLY: `sui move build
 *    --dump-bytecode-as-base64`. We NEVER run `sui client publish` /
 *    `sui client upgrade`. A fork keeps mainnet chain identity, so the CLI
 *    believes the fork IS mainnet and a client publish would overwrite the
 *    user's real Published.toml [mainnet] entry (DECISION §1.8). The
 *    Publish PTB is built and submitted by SuiForge itself, over the fork's
 *    loopback gRPC endpoint, via Actor.execute (empty signatures).
 *  - Publish records go to `.suiforge/Pub.fork.toml` by default; an
 *    explicit recordPath is refused (preflight, before build/execute)
 *    if it is, resolves to, or hardlinks Published.toml, and a leaf
 *    symlink record target is never followed. buildPackage() hash-guards
 *    Published.toml (before/after, including compiler-error paths) and
 *    throws if the compiler touched it.
 *  - `--no-tree-shaking` is passed to the compiler: by default tree-shaking
 *    "makes calls to the RPC" (sui CLI help), and SuiForge must not let a
 *    compile talk to an RPC endpoint, let alone mainnet. Keeping all
 *    dependencies in the output is also what a publish PTB wants
 *    (framework linkage 0x1/0x2 included). NOTE: that does NOT make
 *    builds network-free — a Move.toml git dependency makes
 *    `sui move build` clone/fetch code into the Move package cache
 *    before compiling (a cold cache can also resolve the implicit
 *    framework). buildPackage/publishPackage/upgradePackage therefore
 *    scan Move.toml (transitively through local path dependencies)
 *    pre-build, warn prominently + journal when git dependencies are
 *    declared, and refuse outright under SUIFORGE_OFFLINE=1
 *    (see ./git-deps.ts).
 *  - `--build-env mainnet` is tried first (linkage against mainnet
 *    addresses is the whole point on a mainnet fork); older CLIs that do
 *    not support the flag are retried without it.
 *
 * Exact state, exact execution — not exact network, time, randomness, or
 * economics. A package published here exists only on the fork; its ID,
 * versions and digests are fork-local artifacts.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import { Transaction } from '@mysten/sui/transactions';
import { killChildEscalating } from '../child-process.js';
import {
  SUI_COIN_TYPE,
  fetchBalance,
  fetchObjects,
  parseObjectOwner,
  selectGasCoins,
} from '../sdk/index.js';
import {
  boundPhaseOf,
  clientOfFork,
  executeAtBoundPhase,
  isSdkActor,
  isSdkFork,
  runForkOperation,
} from '../sdk/internal.js';
import { INTERNAL, forkOfSdkActor } from '../sdk/internal.js';
import { assertLoopbackRpc } from '../engine/index.js';
import { assertTimeoutMs } from '../timeouts.js';
import { defaultGasPriceForNetwork, isNetwork } from '../network.js';
import {
  guardGitDependencies,
  hasMoveToml,
  type GitDependency,
} from './git-deps.js';
import {
  assertNotPublishedToml,
  assertSafeLeaf,
  assertSafeManagedPath,
  safeAppendFile,
} from '../fs/safe-write.js';

// ---------------------------------------------------------------------------
// Types (structural: SDK Actor/Fork are built in parallel; code to shape)
// ---------------------------------------------------------------------------

/** Minimal Actor shape (src/sdk Actor satisfies this). */
export interface MoveActor {
  address: string;
  execute(tx: any, opts?: any, internalToken?: symbol): Promise<any>;
  /** SDK Actor: false only for ephemeral (own-funds) actors. */
  impersonated?: boolean;
  execute(tx: any, opts?: any): Promise<any>;}

/** Minimal Fork shape (src/sdk Fork satisfies this). All fields optional
 *  so publishPackage also works with a bare { client } / journal-less fork. */
export interface MoveFork {
  /** Foreign/duck-typed forks only: a real Fork's client is #private
   *  (SFR-01, no public read) and is resolved internally. */
  client?: any;
  rpcUrl?: string;
  journal?: readonly unknown[];
  taint?: readonly unknown[];
  /** Fork network; publish builds for it by default (Wave 9). */
  network?: string;
  currentPhase?: string;
  logJournal?: (
    kind: string,
    detail: string,
    digest?: string,
    gasUsed?: string,
    extra?: {
      phase?: 'setup' | 'exploit';
      _internal?: symbol;
      sender?: string;
      impersonated?: boolean;
      status?: 'success' | 'abort' | 'error';
    },
  ) => void;
  logTaint?: (kind: any, detail: string, opts?: { phase?: 'setup' | 'exploit'; _internal?: symbol }) => void;
  status?: () => Promise<any>;
}

export interface BuildPackageOptions {
  /** Explicit sui CLI path. Default discovery: $SUIFORGE_SUI, PATH `sui`,
   *  then the documented dev fallback (see findSuiBinary). */
  suiBin?: string;
  /** Opt-in strictness (GAP 10): when set, the probed compiler version
   *  must equal this (a `-<suffix>` build suffix on the probed version
   *  still matches, e.g. expected `1.85.3` accepts `1.85.3-abc123`), or
   *  buildPackage throws before compiling. Unset = record + proceed. */
  expectedSuiVersion?: string | null;
  /** Explicit opt-in to execute an ambient PATH-discovered compiler.
   *  Default false: ambient compilers are never executed (06 SC-1) —
   *  name the binary (suiBin/$SUIFORGE_SUI) or set
   *  SUIFORGE_ALLOW_AMBIENT_SUI=1. */
  allowAmbientSui?: boolean;
  /** Expected sha256 of the sui binary; verified before any exec.
   *  Also SUIFORGE_SUI_SHA256. Mismatch refuses (06 SC-1). */
  expectedSuiSha256?: string;
  /** Build environment passed as --build-env. Default: the fork's
   *  network in publishPackage/upgradePackage, else 'mainnet' for a
   *  bare buildPackage. Pass null to never pass the flag. */
  buildEnv?: string | null;
  /** Compiler timeout. Default 300_000 ms (first build fetches/compiles
   *  framework dependencies on some setups). */
  timeoutMs?: number;
  /** Refuse to build when Move.toml declares git dependencies (the
   *  compiler would fetch code from the network). Default: the
   *  SUIFORGE_OFFLINE env var (`SUIFORGE_OFFLINE=1`). When off, git
   *  dependencies warn prominently (stderr + journal) and build. */
  offline?: boolean;
  /** Environment for SUIFORGE_OFFLINE (default process.env). */
  env?: Record<string, string | undefined>;
  /** Git-dependency warning sink. Default console.warn (stderr). */
  onWarn?: (message: string) => void;
  /** Fork whose journal receives the git-dependency warning/refusal.
   *  publishPackage/upgradePackage pass theirs automatically. */
  fork?: MoveFork | null;
  /** Phase tag for that journal entry (publish/upgrade bound phase). */
  journalPhase?: 'setup' | 'exploit';
  /** Internal: caller already warned/journaled for this dir; suppress
   *  the duplicate warning (never the offline refusal). */
  warnGitDependencies?: boolean;
}

export interface BuiltPackage {
  /** Base64 module bytecode, exactly as the compiler emitted it.
   *  tx.publish({ modules }) accepts these strings directly. */
  modules: string[];
  /** Dependency package IDs (padded 0x…), e.g. MoveStdlib 0x1, Sui 0x2. */
  dependencies: string[];
  /** Package digest bytes exactly as emitted by the compiler. */
  digest: number[];
  /** digest as 0x-prefixed hex, for records/logs. */
  digestHex: string;
  /** Absolute package directory that was built. */
  dir: string;
  /** sui binary that was used. */
  suiBin: string;
  /** Probed compiler version (`sui --version`), null when unprobeable.
   *  Recorded in journals/records for reproducibility (GAP 10); the
   *  binary *path* is deliberately not recorded there. */
  suiVersion: string | null;
  /** First line of `sui --version` output, when it ran. */
  suiVersionRaw?: string;
  /** True when --build-env was accepted; false on the fallback retry. */
  usedBuildEnv: boolean;
  /** The --build-env value requested (null = flag never passed). */
  buildEnv?: string | null;
  /** Compiler stderr (INCLUDING DEPENDENCY … / BUILDING … lines). */
  stderr: string;
  /** Git dependencies declared in Move.toml (transitively through
   *  local path dependencies) found by the pre-build scan. Non-empty
   *  means the compiler may have fetched code from the network. */
  gitDependencies: GitDependency[];
  /** Non-fatal build disclosures (dropped compiler flags, buildEnv
   *  mismatch). Surfaced in publish/upgrade result warnings (02 L3). */
  warnings?: string[];
  /** 'compiler' = produced by buildPackage here; 'caller-asserted' =
   *  opts.built supplied by the caller, provenance unverified (02 L4). */
  provenance?: 'compiler' | 'caller-asserted';
}

export interface PublishOptions extends BuildPackageOptions {
  /** Explicit opt-in for foreign duck-typed actor/fork (02 M2).
   *  Default false: only genuine SDK Actor/Fork are accepted. */
  allowForeignActor?: boolean;
  /** Pre-built package (skip compilation). */
  built?: BuiltPackage;
  /** Where to append the publish record. Default:
   *  <cwd>/.suiforge/Pub.fork.toml. Pass null to skip recording. */
  recordPath?: string | null;
  /** Gas budget for the publish PTB. When unset, DEFAULT_PUBLISH_GAS_BUDGET
   *  is preset on the transaction together with the actor's gas coins
   *  (see publishPackage: publish computation alone measured
   *  1,030,100,000 MIST at gas price 100 for the move-counter example on
   *  the fork @354795672, charged largely against address balance). */
  gasBudget?: bigint | number;
}

export interface PublishResult {
  packageId: string;
  upgradeCapId?: string;
  digest?: string;
  effects: any;
  /** Full execute() result (digest, effects, events, balanceChanges…). */
  result: any;
  built: BuiltPackage;
  /** Path of the .suiforge/Pub.fork.toml record, if written. */
  recordPath?: string;
  /** Non-fatal post-execute problems (e.g. record append failed after
   *  the publish executed — the publish DID happen; do not retry it). */
  warnings: string[];
}

export interface MoveCallSpec {
  packageId: string;
  module: string;
  /** Entry/public function name. `function` is the contract spelling;
   *  `fn` is accepted as an alias. */
  function?: string;
  fn?: string;
  typeArguments?: string[];
  /**
   * Build the argument list. Receives the Transaction so callers can use
   * tx.object(id), tx.pure.u64(n), tx.splitCoins(tx.gas, [n]), … and
   * return the argument array. May also be a ready-made array.
   */
  args?: ((tx: Transaction) => any[]) | any[];
  /** Alias for `args` . */
  arguments?: ((tx: Transaction) => any[]) | any[];
}

/**
 * Publish budget request: 2 SUI. Measured on the fork @354795672
 * publishing examples/move-counter (1 module, ~1.2 KB bytecode):
 * computationCost 1,030,100,000 MIST at gas price 100, storageCost
 * 15,633,200 MIST. A 500M budget aborts InsufficientGas. Unused budget
 * is not spent; the budget is capped at the actor's total SUI balance
 * (coin objects + address balance) when that can be read.
 */
export const DEFAULT_PUBLISH_GAS_BUDGET = 2_000_000_000n;

/** The real mainnet Clock shared object. */
export const CLOCK_OBJECT_ID =
  '0x0000000000000000000000000000000000000000000000000000000000000006';

// ---------------------------------------------------------------------------
// sui binary discovery
// ---------------------------------------------------------------------------

/**
 * Ambient compiler policy (06 SC-1 / 05 L2): a `sui` found on PATH is
 * ambient code — under npm/npx, node_modules/.bin precedes the system
 * PATH, so any installed package shipping a `sui` bin would otherwise
 * be executed by doctor/builds. Therefore:
 *  - PATH search skips relative entries and node_modules/.bin dirs;
 *  - the old dev-VM fallback path is REMOVED from shipped code;
 *  - an ambient PATH compiler is never executed without explicit
 *    opt-in (allowAmbientSui / SUIFORGE_ALLOW_AMBIENT_SUI=1);
 *  - a named binary (explicit/$SUIFORGE_SUI) is executed only after
 *    optional sha256 verification, with a sanitized environment, and
 *    buildPackage enforces the version pin by default.
 */

function isExecutable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    // Windows X_OK succeeds for any existing file; executability there
    // is by extension. A native compiler is sui.exe.
    if (process.platform === 'win32' && !/\.(?:exe|com|bat|cmd)$/i.test(path)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function onPath(
  name: string,
  env: Record<string, string | undefined>,
): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue; // relative PATH = cwd shadowing
    const segments = dir.split(sep);
    if (segments.includes('node_modules')) continue; // npm bin shadowing
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Sanitized environment for compiler execution: allowlist only, so
 *  parent secrets/keys never reach the compiler process. */
export function sanitizedCompilerEnv(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  const keys =
    platform === 'win32'
      ? // A native sui.exe needs SystemRoot/TEMP/profile dirs to run at
        // all; still an allowlist — no secrets, no wholesale parent env.
        ['SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT']
      : ['HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'LOGNAME'];
  for (const key of keys) {
    if (env[key]) out[key] = env[key] as string;
  }
  const path = (env.PATH ?? '')
    .split(delimiter)
    .filter((d) => d && isAbsolute(d) && !d.split(sep).includes('node_modules'))
    .join(delimiter);
  out.PATH =
    path ||
    (platform === 'win32'
      ? `${env.SystemRoot ?? 'C:\\Windows'}\\System32;${env.SystemRoot ?? 'C:\\Windows'}`
      : '/usr/bin:/bin');
  return out;
}

function ambientAllowed(
  opts: { allowAmbientSui?: boolean; env?: Record<string, string | undefined> },
): boolean {
  if (opts.allowAmbientSui === true) return true;
  const env = opts.env ?? process.env;
  return env.SUIFORGE_ALLOW_AMBIENT_SUI === '1';
}

function expectedSha256(
  opts: { expectedSuiSha256?: string; env?: Record<string, string | undefined> },
): string | undefined {
  const raw = opts.expectedSuiSha256 ?? (opts.env ?? process.env).SUIFORGE_SUI_SHA256;
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(norm)) {
    throw new Error(
      'SuiForge: expectedSuiSha256/SUIFORGE_SUI_SHA256 must be 64 hex chars',
    );
  }
  return norm;
}

/** Verify binary digest before exec; returns error string or null. */
function verifyCompilerDigest(
  path: string,
  opts: { expectedSuiSha256?: string; env?: Record<string, string | undefined> },
): string | null {
  const expected = expectedSha256(opts);
  if (!expected) return null;
  let actual: string;
  try {
    actual = createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch (err) {
    return `cannot read sui binary for digest check: ${err instanceof Error ? err.message : String(err)}`;
  }
  return actual === expected
    ? null
    : `sui binary sha256 mismatch: got ${actual}, expected ${expected} — refusing to execute`;
}

/**
 * Pinned Move compiler version (GAP 10), aligned with the engine pin
 * `mainnet-v1.85.3` (ENGINE_PIN in src/engine/index.ts) so compiler,
 * framework linkage and fork protocol tell one story. Duplicated as a
 * literal — importing the engine here risks a cycle and pulls the
 * engine module into every move consumer; a sync test pins the two
 * together. Enforced by default in buildPackage (06 SC-1): another
 * compiler requires explicit expectedSuiVersion (or null to opt out).
 */
export const SUI_COMPILER_PIN = '1.85.3';

export type SuiBinarySource = 'explicit' | 'env' | 'path' | 'dev-fallback';

export interface FindSuiBinaryOptions {
  env?: Record<string, string | undefined>;
  /** @deprecated dev fallback removed (06 SC-1); ignored. */
  allowDevFallback?: boolean;
  allowAmbientSui?: boolean;
  expectedSuiSha256?: string;
}

export function findSuiBinaryWithSource(
  explicit?: string,
  opts: FindSuiBinaryOptions = {},
): { path: string; source: SuiBinarySource } | null {
  const env = opts.env ?? process.env;
  if (explicit) return { path: explicit, source: 'explicit' };
  if (env.SUIFORGE_SUI) return { path: env.SUIFORGE_SUI, source: 'env' };
  const pathHit = onPath(process.platform === 'win32' ? 'sui.exe' : 'sui', env);
  if (pathHit) return { path: pathHit, source: 'path' };
  return null;
}

export function findSuiBinary(
  explicit?: string,
  opts: FindSuiBinaryOptions = {},
): string | null {
  return findSuiBinaryWithSource(explicit, opts)?.path ?? null;
}

export interface SuiCompilerInfo {
  path: string;
  source: SuiBinarySource;
  version: string | null;
  raw: string | null;
  error?: string;
  /** True when the binary was NOT executed (ambient, no opt-in). */
  notExecuted?: boolean;
}

/**
 * Run a process argv-only with timeout kill escalation
 * (SIGTERM -> grace -> SIGKILL -> await close; 08 M3 shape) and a
 * sanitized environment. Never rejects on non-zero exit.
 */
export function runBoundedProcess(
  bin: string,
  args: string[],
  opts: {
    timeoutMs: number;
    env?: Record<string, string | undefined>;
    killGraceMs?: number;
    maxBuffer?: number;
  },
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; spawnError?: string; killUnconfirmed?: boolean }> {
  const timeoutMs = assertTimeoutMs(opts.timeoutMs, 'timeoutMs', {
    defaultMs: opts.timeoutMs,
  });
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, {
        env: sanitizedCompilerEnv(opts.env ?? process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolvePromise({
        code: null, signal: null, stdout: '', stderr: '',
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const out: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    const MAX = opts.maxBuffer ?? 64 * 1024 * 1024;
    let timedOut = false;
    let settled = false;
    let killing = false;
    const finish = (r: {
      code: number | null; signal: string | null; spawnError?: string;
      killUnconfirmed?: boolean;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        code: r.code, signal: r.signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        ...(r.spawnError !== undefined ? { spawnError: r.spawnError } : {}),
        ...(r.killUnconfirmed ? { killUnconfirmed: true } : {}),
      });
    };
    // SIGTERM -> grace -> SIGKILL -> await close (08 M3); if even
    // SIGKILL does not confirm exit, disclose killUnconfirmed instead
    // of claiming the child is dead.
    const beginKill = () => {
      if (killing || settled) return;
      killing = true;
      void killChildEscalating(child, opts.killGraceMs).then((kill) => {
        finish({
          code: kill.closeCode,
          signal: kill.closeSignal ?? kill.signalSent,
          killUnconfirmed: !kill.closed,
        });
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      beginKill();
    }, timeoutMs);
    child.stdout?.on('data', (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > MAX) { beginKill(); return; }
      out.push(c);
    });
    child.stderr?.on('data', (c: Buffer) => {
      errBytes += c.length;
      if (errBytes > MAX) { beginKill(); return; }
      errChunks.push(c);
    });
    child.once('error', (err) => {
      if (killing) return; // beginKill settles with the kill outcome
      finish({
        code: null, signal: null,
        spawnError: (err as NodeJS.ErrnoException).code ?? err.message,
      });
    });
    child.once('close', (code, signal) => {
      if (killing) return; // beginKill settles (close awaited there)
      finish({ code, signal });
    });
  });
}

/**
 * Probe the sui compiler's version. Ambient PATH compilers are NOT
 * executed without explicit opt-in (doctor must not run whatever
 * `sui` resolves first). Named binaries are digest-checked when a
 * sha256 is configured, then probed with sanitized env.
 */
export async function probeSuiCompiler(
  explicit?: string,
  opts: FindSuiBinaryOptions & { timeoutMs?: number; killGraceMs?: number } = {},
): Promise<SuiCompilerInfo | null> {
  const found = findSuiBinaryWithSource(explicit, opts);
  if (!found) return null;
  const timeoutMs = assertTimeoutMs(opts.timeoutMs, 'timeoutMs', {
    defaultMs: 5_000,
  });
  if (found.source === 'path' && !ambientAllowed(opts)) {
    return {
      path: found.path,
      source: found.source,
      version: null,
      raw: null,
      notExecuted: true,
      error:
        'ambient sui on PATH not executed (06 SC-1): set SUIFORGE_SUI ' +
        'to the compiler path, or SUIFORGE_ALLOW_AMBIENT_SUI=1 to opt in',
    };
  }
  const digestError = verifyCompilerDigest(found.path, opts);
  if (digestError) {
    return {
      path: found.path, source: found.source, version: null, raw: null,
      notExecuted: true, error: digestError,
    };
  }
  const run = await runBoundedProcess(found.path, ['--version'], {
    timeoutMs,
    env: opts.env,
    killGraceMs: opts.killGraceMs,
  });
  const output = `${run.stdout}${run.stderr ? `\n${run.stderr}` : ''}`.trim();
  const first = output.split('\n')[0]?.trim() ?? '';
  const raw = first ? (first.length > 200 ? `${first.slice(0, 200)}…` : first) : null;
  if (run.spawnError || run.code !== 0) {
    const why = run.timedOut
      ? run.killUnconfirmed
        ? `timed out after ${timeoutMs}ms (SIGTERM+SIGKILL sent, exit UNCONFIRMED)`
        : `timed out after ${timeoutMs}ms (kill escalated, exit confirmed)`
      : run.signal
        ? `killed by signal ${run.signal}`
        : run.spawnError ?? `exited with code ${run.code}`;
    return { path: found.path, source: found.source, version: null, raw, error: String(why) };
  }
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(output);
  if (!match) {
    return {
      path: found.path,
      source: found.source,
      version: null,
      raw,
      error: 'could not parse a version from --version output',
    };
  }
  return { path: found.path, source: found.source, version: match[1], raw };
}

/** Version equality with build-suffix tolerance: `1.85.3` matches
 *  `1.85.3-abc123`; an expected value carrying its own suffix must
 *  match exactly. */
export function suiVersionMatches(
  actual: string | null,
  expected: string,
): boolean {
  return (
    actual !== null &&
    (actual === expected || actual.startsWith(`${expected}-`))
  );
}

// ---------------------------------------------------------------------------
// buildPackage
// ---------------------------------------------------------------------------

async function runCompiler(
  suiBin: string,
  args: string[],
  timeoutMs: number,
  env?: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string }> {
  // argv-only, sanitized env; timeout escalates SIGTERM -> SIGKILL
  // and awaits close before rejecting, so a timed-out compiler is
  // not still writing build artifacts when the caller retries.
  const run = await runBoundedProcess(suiBin, args, { timeoutMs, env });
  if (run.spawnError || run.code !== 0) {
    const err: any = new Error(
      run.timedOut
        ? run.killUnconfirmed
          ? `compiler timed out after ${timeoutMs}ms (SIGTERM+SIGKILL sent, exit UNCONFIRMED — it may still be running)`
          : `compiler timed out after ${timeoutMs}ms (kill escalated, exit confirmed)`
        : run.spawnError ?? `compiler exited with code ${run.code}`,
    );
    err.stdout = run.stdout;
    err.stderr = run.stderr;
    err.code = run.spawnError ?? run.code;
    err.killed = run.timedOut;
    err.killUnconfirmed = run.killUnconfirmed;
    err.signal = run.signal;
    throw err;
  }
  return { stdout: run.stdout, stderr: run.stderr };
}

/** sha256 of a file, or null when it does not exist. */
export async function hashFileIfExists(path: string): Promise<string | null> {
  try {
    const bytes = await readFile(path);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Which optional compiler flags did the CLI reject as unknown? Wave 8:
 * a real clap rejection names the flag (`unexpected argument
 * '--build-env'`). A Move compile error whose source snippet merely
 * contains "unexpected argument" must NOT trigger a retry — least of
 * all one that drops --client.config isolation and lets the compiler
 * load the user's real ~/.sui config/keystore. Only a named-flag
 * rejection drops that one flag.
 */
function unsupportedCompilerFlags(err: any): Set<string> {
  // stderr/stdout only: err.message embeds the full argv, which
  // contains both flag names and would drop isolation spuriously.
  const text = `${err?.stderr ?? ''}\n${err?.stdout ?? ''}`;
  const out = new Set<string>();
  if (!/unexpected argument|unrecognized|unknown argument|unexpected.*found/i.test(text)) {
    return out;
  }
  for (const flag of ['--build-env', '--client.config']) {
    if (text.includes(flag)) out.add(flag);
  }
  return out;
}

function parseBuildOutput(stdout: string, dir: string): {
  modules: string[];
  dependencies: string[];
  digest: number[];
} {
  // The compiler prints the JSON object on stdout; be tolerant of any
  // leading/trailing noise by extracting the outermost { … }.
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error(
      `SuiForge buildPackage: sui move build produced no JSON for ${dir}. ` +
        `stdout head: ${JSON.stringify(stdout.slice(0, 400))}`,
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch (err) {
    throw new Error(
      `SuiForge buildPackage: could not parse sui move build JSON for ${dir}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const modules = parsed?.modules;
  const dependencies = parsed?.dependencies;
  const digest = parsed?.digest;
  if (
    !Array.isArray(modules) ||
    modules.length === 0 ||
    !modules.every(
      (m: unknown) =>
        typeof m === 'string' &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(m) &&
        Buffer.from(m, 'base64').length > 0,
    )
  ) {
    throw new Error(
      `SuiForge buildPackage: ${dir} compiled to no modules ` +
        `(modules=${JSON.stringify(modules)?.slice(0, 200)}). ` +
        'Check sources/ contains at least one module.',
    );
  }
  if (
    !Array.isArray(dependencies) ||
    !dependencies.every((d: unknown) => typeof d === 'string')
  ) {
    throw new Error(
      `SuiForge buildPackage: malformed dependencies in build output for ${dir}: ` +
        JSON.stringify(dependencies)?.slice(0, 200),
    );
  }
  const digestHex =
    typeof digest === 'string' ? digest.trim().replace(/^0x/i, '') : null;
  const digestBytes: number[] = Array.isArray(digest)
    ? digest.map((b: unknown) => Number(b))
    : digestHex !== null &&
        /^[0-9a-fA-F]+$/.test(digestHex) &&
        digestHex.length % 2 === 0
      ? Array.from(Buffer.from(digestHex, 'hex'))
      : [];
  // Wave 7: a malformed build output must fail HERE with the compiler
  // named, not as an opaque fork publish/upgrade abort. The real
  // compiler always emits a 32-byte digest and padded dependency IDs.
  if (
    digestBytes.length !== 32 ||
    !digestBytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  ) {
    throw new Error(
      `SuiForge buildPackage: sui move build for ${dir} emitted a ` +
        `malformed digest (expected 32 bytes, got ${digestBytes.length}); ` +
        'refusing to publish/upgrade with it — check the sui CLI version ' +
        `(pinned ${SUI_COMPILER_PIN}) and the package sources.`,
    );
  }
  for (const dep of dependencies) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(dep) || /^0x0+$/.test(dep)) {
      throw new Error(
        `SuiForge buildPackage: sui move build for ${dir} emitted a ` +
          `malformed dependency id ${JSON.stringify(dep)}; refusing to ` +
          'publish/upgrade with it.',
      );
    }
  }
  return { modules, dependencies: [...new Set(dependencies)], digest: digestBytes };
}

/**
 * Compile a Move package with the sui CLI as compiler only:
 *   sui move build --dump-bytecode-as-base64 --no-tree-shaking
 *                  --build-env mainnet --path <dir>
 * Retries without --build-env when the installed CLI rejects the flag.
 * NEVER runs `sui client publish`. Pre-build, Move.toml is scanned for
 * git dependencies (transitively through local path dependencies):
 * found = prominent stderr/journal warning that the compiler may fetch
 * network code; SUIFORGE_OFFLINE=1 (or opts.offline) = refusal before
 * the compiler is probed. Hash-guards <dir>/Published.toml:
 * if compilation created or modified it, this throws — that file is the
 * user's real mainnet deployment record and SuiForge must not touch it.
 */
export async function buildPackage(
  dir: string,
  opts: BuildPackageOptions = {},
): Promise<BuiltPackage> {
  const absDir = resolve(dir);
  if (!existsSync(join(absDir, 'Move.toml'))) {
    throw new Error(
      `SuiForge buildPackage: no Move.toml in ${absDir} — ` +
        'pass the Move package directory (the one containing Move.toml).',
    );
  }
  const dependencyScan = await guardGitDependencies(absDir, {
    offline: opts.offline,
    env: opts.env,
    onWarn: opts.onWarn,
    warn: opts.warnGitDependencies,
    context: 'buildPackage',
    journal: opts.fork
      ? (detail) => journal(opts.fork, 'move-build', detail, undefined, opts.journalPhase)
      : undefined,
  });
  const found = findSuiBinaryWithSource(opts.suiBin, opts);
  if (!found) {
    throw new Error(
      'SuiForge buildPackage: no sui CLI found (needed only to compile ' +
        'Move for publish/upgrade). Install the pinned Sui CLI ' +
        `${SUI_COMPILER_PIN} ` +
        '(https://docs.sui.io/guides/developer/getting-started/sui-install) ' +
        'and set SUIFORGE_SUI=/path/to/sui (ambient PATH compilers are ' +
        'not executed without SUIFORGE_ALLOW_AMBIENT_SUI=1). ' +
        'SuiForge uses it as a compiler only (`sui move build`), never ' +
        '`sui client publish`.',
    );
  }
  const suiBin = found.path;
  if (found.source === 'path' && !ambientAllowed(opts)) {
    throw new Error(
      `SuiForge buildPackage: refusing to execute ambient sui compiler ` +
        `found on PATH (${suiBin}) — PATH shadowing (node_modules/.bin) ` +
        'makes ambient execution unsafe (06 SC-1). Set ' +
        'SUIFORGE_SUI=/path/to/sui to name the compiler, or ' +
        'SUIFORGE_ALLOW_AMBIENT_SUI=1 / { allowAmbientSui: true } to opt in.',
    );
  }
  const digestError = verifyCompilerDigest(suiBin, opts);
  if (digestError) {
    throw new Error(`SuiForge buildPackage: ${digestError} (binary: ${suiBin})`);
  }
  const buildEnv = opts.buildEnv === undefined ? 'mainnet' : opts.buildEnv;
  // 05 L6: buildEnv allowlist (argv flag-confusion hardening).
  if (
    buildEnv !== null &&
    buildEnv !== 'mainnet' &&
    buildEnv !== 'testnet' &&
    buildEnv !== 'devnet'
  ) {
    throw new Error(
      `SuiForge buildPackage: invalid buildEnv ${JSON.stringify(buildEnv)} ` +
        '(expected mainnet | testnet | devnet | null)',
    );
  }
  const timeoutMs = assertTimeoutMs(opts.timeoutMs, 'timeoutMs', {
    defaultMs: 300_000,
  });
  const buildWarnings: string[] = [];
  if (
    buildEnv !== null &&
    opts.fork?.network &&
    isNetwork(opts.fork.network) &&
    buildEnv !== opts.fork.network
  ) {
    buildWarnings.push(
      `SuiForge buildPackage: buildEnv ${buildEnv} differs from fork ` +
        `network ${opts.fork.network} — linkage may not match the fork`,
    );
  }
  // Probe BEFORE compiling; version pin enforced BY DEFAULT (06 SC-1).
  // expectedSuiVersion: undefined = pin, string = that version,
  // null = explicit unpinned opt-out (recorded, warned).
  const compiler = await probeSuiCompiler(suiBin, opts);
  const expectedVersion =
    opts.expectedSuiVersion === undefined
      ? SUI_COMPILER_PIN
      : opts.expectedSuiVersion;
  if (expectedVersion === null) {
    buildWarnings.push(
      'SuiForge buildPackage: compiler version pin explicitly disabled ' +
        `(expectedSuiVersion: null); probed ${compiler?.version ?? 'unknown'} ` +
        `vs pin ${SUI_COMPILER_PIN} — bytecode reproducibility not claimed`,
    );
  } else if (!suiVersionMatches(compiler?.version ?? null, expectedVersion)) {
    throw new Error(
      `SuiForge buildPackage: sui compiler version ` +
        `${compiler?.version ?? 'unknown'} does not match expected ` +
        `${expectedVersion} (binary: ${suiBin}` +
        `${compiler?.error ? `, probe: ${compiler.error}` : ''}); install ` +
        'the pinned Sui CLI (set SUIFORGE_SUI=/path/to/sui), pass expectedSuiVersion for another ' +
        'compiler, or expectedSuiVersion: null to explicitly opt out — ' +
        'bytecode reproducibility is only claimed against the pinned ' +
        `compiler (${SUI_COMPILER_PIN})`,
    );
  }
  const publishedToml = join(absDir, 'Published.toml');
  const hashBefore = await hashFileIfExists(publishedToml);

  // Wave 7: isolate the compiler from the user's sui config. A first
  // `sui move build` on a fresh machine otherwise prompts to create
  // ~/.sui/sui_config and generates a real keypair — SuiForge must
  // neither hang on that prompt nor create/load real keys for a
  // compile. Point --client.config at a disposable temp file instead
  // (older CLIs rejecting the flag fall back, below).
  const configDir = await mkdtemp(join(tmpdir(), 'suiforge-sui-config-'));
  // Wave 8: variants are derived by dropping ONLY the flag(s) the CLI
  // named as unknown. Dropping --client.config isolation because
  // --build-env was rejected (or because a compile error mentioned
  // "unexpected argument") would let the compiler load real keys.
  // --flag=value form for free-string values (05 L6 argv hardening).
  const makeArgs = (isolated: boolean, withBuildEnv: boolean): string[] => [
    'move',
    ...(isolated ? [`--client.config=${join(configDir, 'client.yaml')}`] : []),
    'build',
    '--dump-bytecode-as-base64',
    '--no-tree-shaking',
    `--path=${absDir}`,
    ...(withBuildEnv && buildEnv !== null ? [`--build-env=${buildEnv}`] : []),
  ];
  let stdout = '';
  let stderr = '';
  let usedBuildEnv = false;
  let compileFailure: Error | null = null;
  try {
    let isolated = true;
    let withBuildEnv = buildEnv !== null;
    // Total deadline across flag-drop retries (08 L1: previously each
    // retry re-armed the full timeout, worst case ~3x).
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`compiler timed out after ${timeoutMs}ms (total, incl. retries)`);
        }
        ({ stdout, stderr } = await runCompiler(
          suiBin,
          makeArgs(isolated, withBuildEnv),
          remaining,
          opts.env,
        ));
        usedBuildEnv = withBuildEnv;
        compileFailure = null;
        break;
      } catch (err: any) {
        const unsupported = unsupportedCompilerFlags(err);
        let dropped = false;
        if (unsupported.has('--build-env') && withBuildEnv) {
          withBuildEnv = false;
          dropped = true;
          // 02 L3: never silent — wrong-environment linkage risk.
          buildWarnings.push(
            'SuiForge buildPackage: compiler rejected --build-env; ' +
              'retried without it — linkage environment is unverified',
          );
        }
        if (unsupported.has('--client.config') && isolated) {
          isolated = false;
          dropped = true;
          buildWarnings.push(
            'SuiForge buildPackage: compiler rejected --client.config; ' +
              'retried WITHOUT config isolation — the compiler may load ' +
              'your real sui config/keys',
          );
        }
        if (dropped) continue;
        compileFailure = compilerError(suiBin, absDir, err);
        break;
      }
    }
  } finally {
    await rm(configDir, { recursive: true, force: true }).catch(() => {});
  }

  // GAP 9: the after-hash runs on EVERY path, compiler failure
  // included — a compiler (or wrapper) that modifies Published.toml
  // and then exits non-zero must not slip past undetected. Detection
  // only, deliberately: rewriting the user's file ourselves would be
  // another write through a possible link, so refuse + instruct
  // restore from version control. If the hash is unchanged the
  // original compiler error surfaces untouched; if it changed, the
  // REFUSING error wins and chains the compiler failure.
  let hashAfter: string | null;
  try {
    hashAfter = await hashFileIfExists(publishedToml);
  } catch (hashErr: any) {
    throw new Error(
      `SuiForge buildPackage: REFUSING — ${publishedToml} became ` +
        `unreadable during compilation (${hashErr?.message ?? hashErr}). ` +
        'Published.toml is your real mainnet deployment record; SuiForge ' +
        'records fork publishes in .suiforge/Pub.fork.toml only. ' +
        'Restore Published.toml from version control and report this.' +
        (compileFailure ? ` Compiler also failed: ${compileFailure.message}` : ''),
    );
  }
  if (hashAfter !== hashBefore) {
    throw new Error(
      `SuiForge buildPackage: REFUSING — compilation ` +
        `${hashBefore === null ? 'created' : 'modified'} ${publishedToml}. ` +
        'Published.toml is your real mainnet deployment record; SuiForge ' +
        'records fork publishes in .suiforge/Pub.fork.toml only. ' +
        'Restore Published.toml from version control and report this.' +
        (compileFailure ? ` Compiler also failed: ${compileFailure.message}` : ''),
    );
  }
  if (compileFailure) throw compileFailure;

  const { modules, dependencies, digest } = parseBuildOutput(stdout, absDir);
  return {
    modules,
    dependencies,
    digest,
    digestHex: `0x${Buffer.from(digest).toString('hex')}`,
    dir: absDir,
    suiBin,
    suiVersion: compiler?.version ?? null,
    suiVersionRaw: compiler?.raw ?? undefined,
    usedBuildEnv,
    buildEnv,
    stderr,
    gitDependencies: dependencyScan.gitDependencies,
    warnings: buildWarnings,
    provenance: 'compiler',
  };
}

function compilerError(suiBin: string, dir: string, err: any): Error {
  const detail = [err?.stderr, err?.stdout]
    .filter((s) => typeof s === 'string' && s.trim().length > 0)
    .join('\n')
    .trim();
  const hint =
    err?.code === 'ENOENT'
      ? ` (binary not found/executable: ${suiBin} — set SUIFORGE_SUI or pass { suiBin })`
      : err?.killed
        ? ' (compiler timed out — first builds can be slow; raise { timeoutMs })'
        : '';
  return new Error(
    `SuiForge buildPackage: \`sui move build\` failed for ${dir}${hint}` +
      (detail ? `:\n${detail.slice(0, 4000)}` : `: ${err?.message ?? err}`),
  );
}

// ---------------------------------------------------------------------------
// Effects parsing (package / UpgradeCap discovery)
// ---------------------------------------------------------------------------

// gRPC enum values (sui.rpc.v2): OutputObjectState.PACKAGE_WRITE = 3,
// OwnerKind.IMMUTABLE = 4, IdOperation.CREATED = 2. String forms appear
// in JSON-RPC-shaped effects. Handle both; never guess from position.
const PACKAGE_WRITE = 3;
const OWNER_IMMUTABLE = 4;
const ID_CREATED = 2;

function changedObjectsOf(result: any): any[] {
  const buckets = [
    result?.effects?.changedObjects,
    result?.effects?.created,
    result?.changedObjects,
    result?.objectChanges,
  ];
  for (const bucket of buckets) {
    if (Array.isArray(bucket) && bucket.length > 0) return bucket;
  }
  return [];
}

function objectIdOf(entry: any): string | undefined {
  const id = entry?.objectId ?? entry?.id ?? entry?.object_id;
  return typeof id === 'string' && id.startsWith('0x') ? id : undefined;
}

function typeOf(entry: any): string {
  const aliases = [entry?.objectType, entry?.object_type].filter(
    (v) => typeof v === 'string' && v !== '',
  );
  if (new Set(aliases).size > 1) return ''; // conflicting: trust neither
  if (aliases.length > 0) return aliases[0];
  // `type` doubles as the JSON-RPC lifecycle word ('created',
  // 'published', …): only a struct-tag-shaped value is a type.
  const t = entry?.type;
  return typeof t === 'string' && t.includes('::') ? t : t === 'package' ? t : '';
}

function isPositivelyNotCreated(entry: any): boolean {
  if (
    entry?.idOperation !== undefined &&
    entry.idOperation !== ID_CREATED &&
    entry.idOperation !== 'CREATED'
  ) return true;
  if (
    entry?.inputState !== undefined &&
    entry.inputState !== 1 &&
    entry.inputState !== 'DOES_NOT_EXIST'
  ) return true;
  return ['mutated', 'deleted', 'wrapped', 'transferred'].includes(entry?.type);
}

function isCreated(entry: any): boolean {
  return (
    entry?.idOperation === ID_CREATED ||
    entry?.idOperation === 'CREATED' ||
    entry?.type === 'created' ||
    entry?.inputState === 1 || // DOES_NOT_EXIST
    entry?.inputState === 'DOES_NOT_EXIST'
  );
}

function ownerAddressOf(entry: any): string | undefined {
  // Shared owner parser: numeric kind, consensus and contradictory
  // spellings resolve exactly as object resolution does (Wave 9 c14:
  // {kind:1,address} worked only by accident via owner.address, and
  // a contradictory AddressOwner+Shared owner counted as actor-owned).
  const parsed = parseObjectOwner(entry?.outputOwner ?? entry?.owner);
  return parsed.kind === 'address' || parsed.kind === 'consensus'
    ? parsed.address
    : undefined;
}

function normalizeId(id: string): string {
  return `0x${id.replace(/^0x/i, '').toLowerCase().padStart(64, '0')}`;
}

async function lookupObjectTypes(
  fork: MoveFork | null | undefined,
  ids: string[],
): Promise<Map<string, string>> {
  const types = new Map<string, string>();
  const client = clientOfFork(fork);
  const core = client?.core ?? client;
  if (!core || ids.length === 0) return types;
  try {
    const uniqueIds = [...new Set(ids.map((id) => normalizeId(id)))];
    if (typeof core.getObjects === 'function') {
      // Chunk like fetchObjects: one oversized request failing would
      // silently drop every type (best-effort catch below). Identity
      // is positional (Wave 9 c14): an entry naming a different id
      // than its slot must not donate its type to that id — that is
      // how a non-cap object acquired UpgradeCap type.
      for (let i = 0; i < uniqueIds.length; i += 50) {
        const chunk = uniqueIds.slice(i, i + 50);
        const res = await core.getObjects({ objectIds: chunk, include: { content: true } });
        const entries = Array.isArray(res?.objects) ? res.objects : [];
        if (entries.length > chunk.length) continue;
        entries.forEach((obj: any, index: number) => {
          if (!obj || obj instanceof Error || obj.error) return;
          const declared = [obj.id, obj.objectId].filter(
            (v) => v !== undefined && v !== null,
          );
          if (
            declared.some(
              (v) => typeof v !== 'string' || normalizeId(v) !== chunk[index],
            )
          ) return;
          const typeAliases = [obj.type, obj.objectType].filter(
            (v) => typeof v === 'string' && v !== '',
          );
          if (new Set(typeAliases).size !== 1) return;
          types.set(chunk[index] as string, typeAliases[0]);
        });
      }
    } else if (typeof core.getObject === 'function') {
      for (const id of uniqueIds) {
        const res = await core.getObject({ objectId: id, include: { content: true } });
        const obj = res?.object ?? res;
        const declared = [obj?.id, obj?.objectId].filter(
          (v) => v !== undefined && v !== null,
        );
        if (
          declared.some(
            (v) => typeof v !== 'string' || normalizeId(v) !== id,
          )
        ) continue;
        const typeAliases = [obj?.type, obj?.objectType].filter(
          (v) => typeof v === 'string' && v !== '',
        );
        if (new Set(typeAliases).size === 1) types.set(id, typeAliases[0]);
      }
    }
  } catch {
    // Type lookup is best-effort enrichment; effects alone usually decide.
  }
  return types;
}

/**
 * Extract { packageId, upgradeCapId } from an executed publish result.
 * Package: STRONG signals first (PACKAGE_WRITE output state, type
 * 'package', JSON-RPC published entry). Immutable owner alone is WEAK
 * — a package whose init freezes an object (e.g. CoinMetadata) creates
 * another immutable object, and picking the first immutable entry
 * returned the metadata id as the "package" (Wave 8). Weak is used
 * only as sole candidate; multiple strong candidates are ambiguous
 * (`candidates`, no packageId — guessing corrupts every later call).
 * UpgradeCap: created object of EXACT type 0x2::package::UpgradeCap —
 * a published module named `package` with a struct `UpgradeCap` must
 * not impersonate the real cap (Wave 8). Preferring actor-owned.
 */
export async function parsePublishEffects(
  result: any,
  opts: { fork?: MoveFork | null; actorAddress?: string } = {},
): Promise<{ packageId?: string; upgradeCapId?: string; candidates?: string[]; capCandidates?: string[] }> {
  const changed = changedObjectsOf(result);
  const created = changed.filter((e) => isCreated(e) && objectIdOf(e));
  const needTypes = created
    .filter((e) => !typeOf(e))
    .map((e) => objectIdOf(e) as string);
  const lookedUp = await lookupObjectTypes(opts.fork, needTypes);
  const typeFor = (entry: any): string =>
    typeOf(entry) || lookedUp.get(normalizeId(objectIdOf(entry) as string)) || '';

  const strong: string[] = [];
  const weak: string[] = [];
  for (const entry of changed) {
    const rawId =
      entry?.type === 'published'
        ? (entry?.packageId ?? entry?.objectId ?? entry?.id)
        : objectIdOf(entry);
    if (typeof rawId !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(rawId)) continue;
    // A positively pre-existing object (mutated input, idOperation
    // NONE) is not the published package, whatever its output state
    // or owner claims (Wave 9 c14). Entries with no creation markers
    // at all (minimal mocks) still count.
    if (entry?.type !== 'published' && isPositivelyNotCreated(entry)) continue;
    const id = normalizeId(rawId);
    const owner = entry?.outputOwner ?? entry?.owner;
    const isStrong =
      entry?.outputState === PACKAGE_WRITE ||
      entry?.outputState === 'PACKAGE_WRITE' ||
      typeFor(entry) === 'package' ||
      entry?.type === 'published';
    const isWeak =
      owner?.kind === OWNER_IMMUTABLE ||
      owner?.kind === 'IMMUTABLE' ||
      owner === 'Immutable' ||
      owner?.$kind === 'Immutable';
    if (isStrong && !strong.includes(id)) strong.push(id);
    else if (isWeak && !weak.includes(id)) weak.push(id);
  }
  let packageId: string | undefined;
  let candidates: string[] | undefined;
  if (strong.length === 1) packageId = strong[0];
  else if (strong.length > 1) candidates = strong;
  else if (weak.length === 1) packageId = weak[0];
  else if (weak.length > 1) candidates = weak;

  const capIds = [
    ...new Set(
      created
        .filter((e) => isUpgradeCapType(typeFor(e)))
        .map((e) => normalizeId(objectIdOf(e) as string)),
    ),
  ];
  let upgradeCapId: string | undefined;
  let capCandidates: string[] | undefined;
  if (capIds.length > 0) {
    const wanted = opts.actorAddress ? normalizeId(opts.actorAddress) : undefined;
    // Provenance (Wave 9 c14): with a known publisher, only a cap
    // the publisher owns is THE cap — previously caps[0] was
    // returned even when owned by someone else, and multiple
    // actor-owned caps silently picked the first. Ambiguity is
    // reported, never guessed.
    const eligible = wanted
      ? capIds.filter((capId) =>
          created.some(
            (e) =>
              normalizeId(objectIdOf(e) as string) === capId &&
              ownerAddressOf(e) === wanted,
          ),
        )
      : capIds;
    if (eligible.length === 1) upgradeCapId = eligible[0];
    else capCandidates = eligible.length > 0 ? eligible : capIds;
  }
  return {
    packageId,
    upgradeCapId,
    ...(candidates ? { candidates } : {}),
    ...(capCandidates ? { capCandidates } : {}),
  };
}

/** Exact framework UpgradeCap type (short or padded 0x2), nothing else. */
export function isUpgradeCapType(type: string): boolean {
  const m = /^(0x[0-9a-fA-F]{1,64})::package::UpgradeCap$/.exec(type.trim());
  return m !== null && normalizeId(m[1]) === normalizeId('0x2');
}

// ---------------------------------------------------------------------------
// publishPackage
// ---------------------------------------------------------------------------

function journal(
  fork: MoveFork | null | undefined,
  kind: string,
  detail: string,
  digest?: string,
  phase?: 'setup' | 'exploit',
  extra?: { sender?: string; impersonated?: boolean; status?: 'success' | 'abort' | 'error' },
): boolean {
  try {
    fork?.logJournal?.(kind, detail, digest, undefined, {
      ...(phase ? { phase } : {}),
      ...extra,
      _internal: INTERNAL,
    });
    return true;
  } catch {
    return false;
  }
}

/** Brand/provenance grading for publish actors (0.1.6 High2/08L6). */
function actorProvenance(
  fork: MoveFork | null,
  actor: MoveActor,
): { impersonated: boolean; foreign: boolean } {
  if (isSdkActor(actor)) {
    const actorFork = forkOfSdkActor(actor);
    if (fork && isSdkFork(fork) && actorFork !== (fork as unknown as object)) {
      throw new Error(
        'SuiForge publishPackage: actor belongs to a different Fork ' +
          'than the fork argument — refusing to journal publish ' +
          'provenance on one fork for execution on another',
      );
    }
    return { impersonated: actor.impersonated !== false, foreign: false };
  }
  // Foreign/duck-typed actor: impersonation state is unverifiable,
  // so it grades as asserted-sender, never permissionless evidence.
  return { impersonated: true, foreign: true };
}

/** Pre-execute journal (08 L6): failure refuses the execute — a
 *  publish must never execute unjournalled on a genuine Fork. The
 *  entry is SDK-internal (provenance 'sdk', High1) and carries
 *  sender/impersonation grading (High2). */
function journalPreExecute(
  fork: MoveFork | null | undefined,
  kind: string,
  detail: string,
  phase?: 'setup' | 'exploit',
  extra?: { sender?: string; impersonated?: boolean },
): void {
  if (!fork || typeof fork.logJournal !== 'function') return;
  const ok = journal(fork, kind, detail, undefined, phase, extra);
  if (!ok) {
    throw new Error(
      'SuiForge publishPackage: pre-execute journal entry failed; ' +
        'refusing to execute unjournalled. Nothing was submitted.',
    );
  }
}


/** Failure embedded in a returned (non-throwing) execute result. */
function publishEffectsFailure(result: any): string | undefined {
  const status = result?.effects?.status ?? result?.status;
  if (status && typeof status === 'object') {
    if (status.success === false || status.status === 'failure' || status.status === 'failed') {
      const err = status.error;
      return typeof err === 'string'
        ? err
        : err
          ? JSON.stringify(err, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
          : 'transaction effects report failure';
    }
    if (status.success === true || status.status === 'success') {
      if (typeof result?.error === 'string' && result.error) return result.error;
      return undefined;
    }
  }
  if (typeof result?.error === 'string' && result.error) return result.error;
  // 02 L9: absent/unrecognized status is NOT success — fabricated
  // minimal effects must not yield a "published" result.
  return 'effects carry no recognizable success status (refusing to treat unknown outcome as published)';
}

/**
 * Validate a (possibly caller-injected) built package before execute,
 * mirroring upgrade's validateBuilt (Wave 8: publish executed empty /
 * non-base64 modules, zero/duplicate deps and forged digestHex).
 * Returns a normalized copy: deps padded+deduped, digestHex recomputed
 * from digest bytes (never trusted from the caller, it lands in the
 * Pub.fork.toml record).
 */
function validateBuiltForPublish(built: BuiltPackage): BuiltPackage {
  if (!built || !Array.isArray(built.modules) || built.modules.length === 0) {
    throw new Error('SuiForge publishPackage: built package has no modules.');
  }
  for (const [i, m] of built.modules.entries()) {
    if (
      typeof m !== 'string' ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(m) ||
      Buffer.from(m, 'base64').length === 0
    ) {
      throw new Error(
        `SuiForge publishPackage: built.modules[${i}] is not non-empty base64 bytecode.`,
      );
    }
  }
  if (!Array.isArray(built.dependencies)) {
    throw new Error('SuiForge publishPackage: built.dependencies must be an array.');
  }
  const deps: string[] = [];
  for (const d of built.dependencies) {
    if (typeof d !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(d)) {
      throw new Error(
        `SuiForge publishPackage: malformed dependency id ${JSON.stringify(d)}.`,
      );
    }
    const norm = normalizeId(d);
    if (norm === normalizeId('0x0')) {
      throw new Error('SuiForge publishPackage: built.dependencies contains the zero id.');
    }
    if (!deps.includes(norm)) deps.push(norm);
  }
  const digest = Array.isArray(built.digest)
    ? built.digest.map((b: unknown) => Number(b))
    : [];
  if (
    digest.length !== 32 ||
    !digest.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  ) {
    throw new Error(
      `SuiForge publishPackage: built.digest must be 32 bytes, got ${digest.length}.`,
    );
  }
  if (typeof built.dir !== 'string' || !built.dir) {
    throw new Error('SuiForge publishPackage: built.dir is required (record provenance).');
  }
  return {
    ...built,
    dependencies: deps,
    digest,
    digestHex: `0x${Buffer.from(digest).toString('hex')}`,
    // 02 L4: caller-supplied built is author-asserted provenance
    // unless it came from buildPackage in this process.
    provenance: built.provenance === 'compiler' ? 'compiler' : 'caller-asserted',
  };
}

interface RecordTarget {
  recordPath: string;
  /** Set for the default (managed) record path under cwd. */
  anchor?: string;
}

/**
 * GAP 9 preflight: resolve and validate the record target BEFORE any
 * compilation or execution, so a refusal never happens after the
 * publish has already executed (and opts.built cannot bypass it).
 * Refuses Published.toml in direct / case-variant / symlink / hardlink
 * form, a leaf-symlink record target, and — for the default managed
 * path — a planted `.suiforge` link. Returns undefined when recording
 * is disabled (recordPath: null). Creates nothing.
 */
function preflightRecordTarget(
  opts: { recordPath?: string | null },
  packageDirs: (string | undefined)[],
): RecordTarget | undefined {
  if (opts.recordPath === null) return undefined;
  const isDefault = opts.recordPath === undefined;
  const recordPath = resolve(
    opts.recordPath ?? join(process.cwd(), '.suiforge', 'Pub.fork.toml'),
  );
  for (const packageDir of packageDirs) {
    assertNotPublishedToml(recordPath, packageDir);
  }
  if (isDefault) {
    assertSafeManagedPath(recordPath, process.cwd());
    return { recordPath, anchor: process.cwd() };
  }
  assertSafeLeaf(recordPath);
  return { recordPath };
}

async function appendPublishRecord(
  target: RecordTarget,
  packageDir: string,
  fields: Record<string, string | undefined>,
): Promise<void> {
  const lines = ['[[publish]]'];
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      lines.push(`${key} = ${JSON.stringify(value)}`);
    }
  }
  lines.push('');
  // Belt-and-braces re-check at append time (the path could have been
  // swapped since preflight); safeAppendFile never follows a leaf link
  // and, for the managed default, refuses a linked `.suiforge`.
  await safeAppendFile(target.recordPath, lines.join('\n'), {
    anchor: target.anchor,
    forbidPublishedToml: packageDir,
  });
}

/**
 * Publish a Move package onto the fork:
 *   build (compiler only) -> PTB tx.publish({modules, dependencies})
 *   + transfer the UpgradeCap to the actor -> actor.execute(tx)
 *   (empty signatures; impersonation taint is logged by Actor itself).
 * Records the publish in .suiforge/Pub.fork.toml (never Published.toml)
 * and journals it on the fork when available.
 *
 * The published package exists ONLY on the fork. Its ID is a fork-local
 * artifact; linkage is against the real mainnet framework (0x1/0x2) and
 * any mainnet dependencies the package was built against.
 */
/**
 * 02 M2 brand/loopback gate shared by publish/upgrade/moveCall.
 * Genuine SDK Actor/Fork only by default; foreign duck-typed shapes
 * require explicit allowForeignActor opt-in (their execute could be
 * a mainnet signer — none of the SDK safety properties apply).
 * A fork rpcUrl, when present, must be loopback regardless.
 */
export function assertMoveActorFork(
  fork: MoveFork | null | undefined,
  actor: MoveActor,
  opts: { allowForeignActor?: boolean },
  context: string,
): void {
  if (fork && typeof fork.rpcUrl === 'string' && fork.rpcUrl !== '') {
    assertLoopbackRpc(fork.rpcUrl);
  }
  if (opts.allowForeignActor === true) return;
  if (!isSdkActor(actor)) {
    throw new Error(
      `SuiForge ${context}: refusing foreign duck-typed actor — pass a ` +
        'genuine SDK Actor (fork.as/ephemeral/signedActor), or ' +
        '{ allowForeignActor: true } if you accept that its execute() ' +
        'carries none of the SDK loopback/journal/taint guarantees ' +
        '(a foreign signer could publish/upgrade/call on a real network).',
    );
  }
  if (fork !== null && fork !== undefined && !isSdkFork(fork)) {
    throw new Error(
      `SuiForge ${context}: refusing foreign duck-typed fork — pass a ` +
        'genuine SDK Fork (createFork), null, or ' +
        '{ allowForeignActor: true } to opt in explicitly.',
    );
  }
}

export async function publishPackage(
  fork: MoveFork | null,
  actor: MoveActor,
  dir: string,
  opts: PublishOptions = {},
): Promise<PublishResult> {
  // Phase bound at submission, before enqueueing on the fork
  // operation lock and before compilation/gas-selection awaits: a
  // flip while queued/pending must not downgrade an exploit-phase
  // publish (impersonation taint + journal) to setup, nor upgrade a
  // queued setup publish. The whole publish (build, gas selection,
  // execute, record) serializes against other fork operations; its
  // execute reenters via the internal token. A null fork has no lock
  // to take here — an SDK actor's execute still serializes on its
  // own Fork.
  const phase = boundPhaseOf(fork);
  return runForkOperation(
    fork,
    () => publishPackageLocked(fork, actor, dir, opts, phase),
    false,
  );
}

async function publishPackageLocked(
  fork: MoveFork | null,
  actor: MoveActor,
  dir: string,
  opts: PublishOptions,
  phase: 'setup' | 'exploit' | undefined,
): Promise<PublishResult> {
  if (!actor || typeof actor.execute !== 'function' || !actor.address) {
    throw new Error(
      'SuiForge publishPackage: actor must be an SDK Actor ' +
        '(fork.as(address) / fork.ephemeral()) with address + execute().',
    );
  }
  assertMoveActorFork(fork, actor, opts, 'publishPackage');
  const boundPhase = phase;
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(actor.address) || /^0x0+$/.test(actor.address)) {
    throw new Error(
      `SuiForge publishPackage: actor.address is not a valid non-zero Sui address: ${JSON.stringify(actor.address)}`,
    );
  }
  if (
    opts.gasBudget !== undefined &&
    !(typeof opts.gasBudget === 'bigint'
      ? opts.gasBudget > 0n
      : Number.isInteger(opts.gasBudget) && opts.gasBudget > 0)
  ) {
    throw new Error(
      `SuiForge publishPackage: gasBudget must be a positive integer, got ${opts.gasBudget}.`,
    );
  }
  // Record-target preflight first: before compilation (opts.built
  // included) and before execute, so a Published.toml / symlink record
  // target refuses with nothing built and nothing executed.
  const recordTarget = preflightRecordTarget(opts, [resolve(dir), opts.built?.dir]);
  // Pre-build git-dependency guard (skipped for opts.built: no
  // compilation happens, so nothing can fetch). Warns on stderr and
  // journals on the fork; SUIFORGE_OFFLINE=1 refuses before compile
  // or execute. A missing Move.toml is left for buildPackage's error.
  if (!opts.built && hasMoveToml(dir)) {
    await guardGitDependencies(dir, {
      offline: opts.offline,
      env: opts.env,
      onWarn: opts.onWarn,
      context: 'publishPackage',
      journal: (detail) => journal(fork, 'move-build', detail, undefined, phase),
    });
  }
  const built = validateBuiltForPublish(
    opts.built ??
      (await buildPackage(dir, {
        ...opts,
        fork: undefined,
        warnGitDependencies: false,
        buildEnv:
          opts.buildEnv ??
          (fork?.network === 'testnet' || fork?.network === 'devnet'
            ? fork.network
            : 'mainnet'),
      })),
  );
  if (opts.built) built.provenance = 'caller-asserted';
  const publishWarnings: string[] = [...(built.warnings ?? [])];
  if (
    opts.buildEnv !== undefined &&
    opts.buildEnv !== null &&
    fork?.network &&
    isNetwork(fork.network) &&
    opts.buildEnv !== fork.network
  ) {
    publishWarnings.push(
      `SuiForge publishPackage: buildEnv ${opts.buildEnv} differs from ` +
        `fork network ${fork.network} — linkage may not match the fork`,
    );
  }
  if (built.provenance === 'caller-asserted') {
    publishWarnings.push(
      'SuiForge publishPackage: opts.built provenance is caller-asserted ' +
        '(digest/dir/compiler version not independently verified)',
    );
  }

  const tx = new Transaction();
  const [upgradeCap] = tx.publish({
    modules: built.modules,
    dependencies: built.dependencies,
  });
  tx.transferObjects([upgradeCap as any], actor.address);

  // Preset gas payment + budget on the PTB. Actor.execute caps an
  // unpreset budget at the selected gas coins' total, but a seeded
  // mainnet actor may hold almost all its SUI as address balance
  // (SIP-58): the Gate0 actor @354795672 holds 109 SUI total but only
  // 32,604,000 MIST in coin objects, while publish computation alone
  // measured 1,030,100,000 MIST. With gas payment preset to the actor's
  // coin objects and a budget backed by coin objects + address balance,
  // the fork charges the difference against address balance (verified
  // e2e: publish succeeded, packageId parsed from effects). Actor
  // respects preset payment/budget/price. Without a fork client we
  // fall back to Actor's own gas selection.
  const desiredBudget =
    opts.gasBudget !== undefined
      ? BigInt(opts.gasBudget)
      : DEFAULT_PUBLISH_GAS_BUDGET;
  if (clientOfFork(fork)) {
    try {
      const coins = await selectGasCoins(fork, actor.address);
      if (coins.length > 0) {
        const coinTotal = coins.reduce((sum, c) => sum + c.balance, 0n);
        let available = coinTotal;
        try {
          // getAllBalances total includes coin objects + address balance.
          const total = await fetchBalance(
            fork as any,
            actor.address,
            SUI_COIN_TYPE,
          );
          if (total > available) available = total;
        } catch {
          // Balance read is seed-bounded/best-effort; coin total stands.
        }
        const budget =
          available > 0n && available < desiredBudget
            ? available
            : desiredBudget;
        if (opts.gasBudget !== undefined && budget < desiredBudget) {
          // 02 L2: explicit budget silently capped -> warn loudly.
          publishWarnings.push(
            `SuiForge publishPackage: explicit gasBudget ${desiredBudget} ` +
              `capped at readable balance ${available} — publish may abort ` +
              'InsufficientGas; fund the actor or lower gasBudget',
          );
        }
        tx.setGasPayment(
          coins.slice(0, 256).map((c) => ({
            objectId: c.objectId,
            version: c.version,
            digest: c.digest,
          })),
        );
        tx.setGasPrice(
          isNetwork(fork?.network)
            ? defaultGasPriceForNetwork(fork.network)
            : 100,
        );
        tx.setGasBudget(budget);
      }
    } catch {
      // Gas pre-selection is best-effort; Actor.execute will select and
      // surface its own clear error if the actor cannot pay.
    }
  }

  const provenance = actorProvenance(fork, actor);
  if (provenance.foreign && typeof fork?.logTaint === 'function') {
    fork.logTaint(
      'execute',
      `impersonated execute as ${actor.address} (publishPackage with ` +
        'foreign/non-SDK actor — impersonation state unverifiable, ' +
        'graded asserted-sender)',
      { phase: phase ?? 'setup', _internal: INTERNAL },
    );
  }
  journalPreExecute(
    fork,
    'move-publish',
    `publishing ${basename(built.dir)} (${built.modules.length} module(s), ` +
      `deps ${built.dependencies.join(',') || 'none'}, digest ${built.digestHex}, ` +
      `compiler sui ${built.suiVersion ?? 'unknown'}, ` +
      `provenance ${built.provenance ?? 'caller-asserted'}) ` +
      `as ${actor.address}`,
    phase,
    { sender: actor.address, impersonated: provenance.impersonated },
  );

  // Foreign-actor phase-flip guard: SDK Actors taint under the bound
  // phase via executeAtBoundPhase; a foreign MoveActor may not, so if
  // phase flipped exploit->setup during preparation and the actor
  // does not declare impersonation state, record the taint ourselves.
  if (
    boundPhase === 'exploit' &&
    (fork as any)?.currentPhase === 'setup' &&
    !isSdkActor(actor)
  ) {
    if (typeof fork?.logTaint !== 'function') {
      throw new Error(
        'SuiForge publishPackage: phase flipped exploit -> setup while the ' +
          'transaction was being prepared and this fork cannot record ' +
          'taint under the bound phase; refusing an execute that would ' +
          'stamp as setup. Re-run in a single phase.',
      );
    }
    fork.logTaint(
      'execute',
      `impersonated execute as ${actor.address} (publishPackage submitted in ` +
        'exploit phase; phase flipped to setup during preparation)',
      { phase: 'exploit', _internal: INTERNAL },
    );
  }
  const result = await executeAtBoundPhase(
    actor,
    tx,
    { gasBudget: opts.gasBudget ?? DEFAULT_PUBLISH_GAS_BUDGET },
    phase,
  );
  const digest: string | undefined =
    typeof result?.digest === 'string' ? result.digest : undefined;
  const effects = result?.effects ?? result;
  const failure = publishEffectsFailure(result);
  if (failure !== undefined) {
    throw new Error(
      'SuiForge publishPackage: publish transaction FAILED on the fork' +
        (digest ? ` (digest ${digest})` : '') +
        `: ${failure}. No package was published; do not record or ` +
        'upgrade against any id in the failed effects.',
    );
  }

  const { packageId, upgradeCapId, candidates, capCandidates } = await parsePublishEffects(result, {
    fork,
    actorAddress: actor.address,
  });
  if (!packageId) {
    throw new Error(
      'SuiForge publishPackage: publish executed' +
        (digest ? ` (digest ${digest})` : '') +
        (candidates?.length
          ? ` but effects contain ${candidates.length} candidate package ` +
            `objects (${candidates.join(', ')}) and guessing would ` +
            'corrupt every later call. '
          : ' but no package object (PACKAGE_WRITE / Immutable owner) was ' +
            'found in effects.changedObjects. ') +
        'Effects head: ' +
        JSON.stringify(effects, (_k, v) =>
          typeof v === 'bigint' ? v.toString() : v,
        )?.slice(0, 800),
    );
  }

  journal(
    fork,
    'move-publish',
    `published ${basename(built.dir)} packageId=${packageId}` +
      (upgradeCapId ? ` upgradeCapId=${upgradeCapId}` : ' upgradeCapId=unknown') +
      ` publisher=${actor.address}`,
    digest,
    phase,
    { sender: actor.address, impersonated: provenance.impersonated, status: 'success' },
  );

  const warnings: string[] = [...publishWarnings];
  if (!upgradeCapId) {
    warnings.push(
      'SuiForge publishPackage: published ' + packageId + ' but no ' +
        'actor-owned UpgradeCap could be proven from effects' +
        (capCandidates?.length
          ? ` (candidate cap(s): ${capCandidates.join(', ')})`
          : '') +
        '; upgradeCapId is unknown — do not upgrade against a guessed cap.',
    );
  }
  let recordPath: string | undefined;
  if (recordTarget) {
    recordPath = recordTarget.recordPath;
    let checkpoint: string | undefined;
    try {
      const status = await fork?.status?.();
      if (status?.forkedAtCheckpoint !== undefined) {
        checkpoint = String(status.forkedAtCheckpoint);
      }
    } catch {
      // Record without checkpoint rather than failing the publish.
    }
    try {
      await appendPublishRecord(recordTarget, built.dir, {
        package: basename(built.dir),
        package_dir: built.dir,
        package_id: packageId,
        upgrade_cap_id: upgradeCapId,
        publisher: actor.address,
        digest,
        build_digest: built.digestHex,
        build_provenance: built.provenance ?? 'caller-asserted',
        compiler_version: built.suiVersion ?? 'unknown',
        compiler_build_env:
          built.usedBuildEnv === undefined
            ? 'unknown'
            : built.usedBuildEnv
              ? (built.buildEnv ?? 'mainnet')
              : 'none',
        fork_network: fork?.network,
        fork_rpc: fork?.rpcUrl,
        forked_at_checkpoint: checkpoint,
        published_at: new Date().toISOString(),
        note: `fork-local publish; not a ${fork?.network ?? 'mainnet'} deployment`,
      });
    } catch (err) {
      // Wave 7 (mirrors upgradePackage): the publish EXECUTED. Throwing
      // here would look like publish failure, lose the packageId, and
      // invite a blind double-publish retry — warn instead.
      const warning =
        `SuiForge publishPackage: published ${packageId} but writing ` +
        `the record to ${recordTarget.recordPath} failed: ` +
        `${err instanceof Error ? err.message : String(err)}. ` +
        'The publish DID execute on the fork; do not retry it.';
      warnings.push(warning);
      journal(fork, 'move-publish', warning, digest, phase, { sender: actor.address, impersonated: provenance.impersonated, status: 'success' });
      recordPath = undefined;
    }
  }

  return {
    packageId,
    upgradeCapId,
    digest,
    effects,
    result,
    built,
    recordPath,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// moveCall helpers
// ---------------------------------------------------------------------------

function resolveCallSpec(spec: MoveCallSpec): {
  packageId: string;
  module: string;
  fn: string;
  typeArguments?: string[];
  argsBuilder?: ((tx: Transaction) => any[]) | any[];
} {
  const fn = spec.function ?? spec.fn;
  if (!spec.packageId || !spec.module || !fn) {
    throw new Error(
      'SuiForge moveCall: spec needs { packageId, module, function } ' +
        `(got packageId=${JSON.stringify(spec.packageId)}, ` +
        `module=${JSON.stringify(spec.module)}, function=${JSON.stringify(fn)})`,
    );
  }
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(spec.packageId) || /^0x0+$/.test(spec.packageId)) {
    throw new Error(
      `SuiForge moveCall: packageId is not a valid non-zero package id: ${JSON.stringify(spec.packageId)}`,
    );
  }
  for (const [kind, value] of [['module', spec.module], ['function', fn]] as const) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
      throw new Error(
        `SuiForge moveCall: invalid Move ${kind} ${JSON.stringify(value)} ` +
          `(expected a plain identifier, no '::', spaces or generics).`,
      );
    }
  }
  return {
    packageId: normalizeId(spec.packageId),
    module: spec.module,
    fn,
    typeArguments: spec.typeArguments,
    argsBuilder: spec.args ?? spec.arguments,
  };
}

/**
 * Build (but do not execute) a PTB containing one Move call. Compose
 * further commands on the returned Transaction, or hand it to
 * actor.execute(tx). Arguments are built by the `args` callback so
 * tx.object / tx.pure / tx.splitCoins(tx.gas, …) all work:
 *
 *   const tx = buildMoveCallTx({
 *     packageId, module: 'counter', function: 'deposit',
 *     args: (tx) => {
 *       const [coin] = tx.splitCoins(tx.gas, [1_000_000]);
 *       return [tx.object(counterId), coin];
 *     },
 *   });
 *   await actor.execute(tx);
 */
export function buildMoveCallTx(
  spec: MoveCallSpec,
  tx: Transaction = new Transaction(),
): Transaction {
  const { packageId, module, fn, typeArguments, argsBuilder } =
    resolveCallSpec(spec);
  const args =
    typeof argsBuilder === 'function'
      ? argsBuilder(tx)
      : (argsBuilder ?? []);
  tx.moveCall({
    package: packageId,
    module,
    function: fn,
    typeArguments,
    arguments: args,
  });
  return tx;
}

/**
 * Build and execute one Move call as `actor`. Resolves with the executed
 * result {digest, effects, events, balanceChanges}; Move aborts throw
 * (SDK TransactionAbortError) — assert them with expectAbort from the SDK.
 *
 *   await moveCall(actor, {
 *     packageId, module: 'counter', function: 'increment_by',
 *     args: (tx) => [tx.object(counterId), tx.pure.u64(41)],
 *   });
 */
export async function moveCall(
  actor: MoveActor,
  spec: MoveCallSpec,
  opts?: { gasBudget?: bigint | number; allowForeignActor?: boolean },
): Promise<any> {
  if (!actor || typeof actor.execute !== 'function') {
    throw new Error('SuiForge moveCall: actor must have execute() (SDK Actor).');
  }
  assertMoveActorFork(null, actor, opts ?? {}, 'moveCall');
  const tx = buildMoveCallTx(spec);
  return actor.execute(tx, opts);
}

/** Alias spelling. */
export const callEntry = moveCall;

// ---------------------------------------------------------------------------
// Object arguments for offline PTB building
// ---------------------------------------------------------------------------

/**
 * Fetch an object from the fork and return the right PTB ref for it:
 * sharedObjectRef (mutable default true) for shared/consensus objects,
 * objectRef for owned/immutable, receivingRef for object-owned.
 * Delegates fetching/owner parsing to the SDK's shared fetchObjects
 * wrapper (Wave 4). Note bare `tx.object(id)` in actor.execute now
 * auto-resolves too (Gap 3); this helper remains for building refs
 * explicitly / offline.
 */
export async function resolveObjectArg(
  fork: MoveFork,
  tx: Transaction,
  objectId: string,
  opts: { mutable?: boolean } = {},
): Promise<any> {
  let result;
  try {
    result = await fetchObjects(fork as any, [objectId]);
  } catch (err) {
    if (err instanceof Error && /getObjects is unavailable/.test(err.message)) {
      throw new Error(
        'SuiForge resolveObjectArg: fork getObjects read is unavailable',
      );
    }
    throw err;
  }
  const normalized = objectId.trim().toLowerCase().replace(/^0x0*/, '0x');
  const obj =
    [...result.objects.values()][0] ??
    result.objects.get(normalized);
  if (!obj) {
    throw new Error(
      `SuiForge resolveObjectArg: object ${objectId} not found on fork` +
        (result.missing[0]?.error ? `: ${result.missing[0].error}` : '') +
        ' (seed it at fork start if it is a mainnet object)',
    );
  }
  if (obj.owner.kind === 'unknown') {
    throw new Error(
      `SuiForge resolveObjectArg: object ${objectId} has an ` +
        'unknown/contradictory owner on the fork; refusing to guess ' +
        'owned vs shared vs receiving',
    );
  }
  if (obj.owner.kind === 'shared' || obj.owner.kind === 'consensus') {
    return tx.sharedObjectRef({
      objectId: obj.objectId,
      initialSharedVersion:
        obj.owner.kind === 'shared'
          ? obj.owner.initialSharedVersion
          : obj.owner.startVersion,
      mutable: opts.mutable ?? true,
    });
  }
  if (opts.mutable !== undefined) {
    throw new Error(
      `SuiForge resolveObjectArg: mutable=${opts.mutable} for object ` +
        `${objectId}, but it is not shared on the fork (owner kind ` +
        `${obj.owner.kind}); owned/receiving/immutable refs carry no ` +
        'mutability, so the assumption cannot be honored',
    );
  }
  const ref = {
    objectId: obj.objectId,
    version: obj.version,
    digest: obj.digest,
  };
  return obj.owner.kind === 'object'
    ? tx.receivingRef(ref)
    : tx.objectRef(ref);
}

/**
 * Argument for the real mainnet Clock (0x6): a shared object with
 * initialSharedVersion 1, read-only. No fork lookup needed.
 *   args: (tx) => [counterArg, clockArg(tx)]
 */
export function clockArg(tx: Transaction): any {
  return tx.sharedObjectRef({
    objectId: CLOCK_OBJECT_ID,
    initialSharedVersion: '1',
    mutable: false,
  });
}

export * from './git-deps.js';
export * from './upgrade.js';
export * from './ptb-helpers.js';
