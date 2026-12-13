// 0.1.6 Engineer B regressions: CLI/fork lifecycle audit fixes.
// Offline: fake engine shebang, injected fetch, loopback GraphQL stub.
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { main, sanitizeTerminal } from '../dist/cli/main.js';
import { validateConfig } from '../dist/cli/config-schema.js';
import { classifyError } from '../dist/cli/errors.js';
import { readCappedRegularFileSync } from '../dist/fs/safe-write.js';
import { discoverForkTests } from '../dist/runner/index.js';
import { runChildProcess } from '../dist/child-process.js';
import { Engine, execVerifiedBinary, resolveBinary } from '../dist/engine/index.js';
import {
  checkPinFreshness, createFork, verifyObjectAtCheckpoint,
} from '../dist/sdk/index.js';
import { deriveStateCompleteness } from '../dist/sdk/state-completeness.js';
import { computeStamp } from '../dist/stamp/index.js';
import { revertFailureMessage, snapshotFailureMessage } from '../dist/sdk/lifecycle-messages.js';

const ADDR = '0x' + 'a'.repeat(64);
const DIGEST = '11111111111111111111111111111111';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-fix016-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function capture() {
  const out = []; const err = [];
  return {
    out, err,
    opts: (cwd, env = {}) => ({
      cwd, stdout: (s) => out.push(s), stderr: (s) => err.push(s), env,
    }),
  };
}

// ---------------------------------------------------------- 05 L1 / I2
test('05L1: prototype flag names are unknown options, not inherited', async (t) => {
  const dir = tempDir(t);
  for (const flag of ['--toString', '--constructor', '--__proto__', '--hasOwnProperty']) {
    const c = capture();
    const code = await main(['start', flag, 'x'], c.opts(dir));
    assert.equal(code, 2, flag);
    assert.match(c.err.join('\n'), /unknown option/);
  }
});

test('05L1: config validator rejects prototype keys as unknown', () => {
  for (const key of ['__proto__', 'constructor', 'toString']) {
    const cfg = JSON.parse(`{"${key}": {"polluted": true}}`);
    const r = validateConfig(cfg);
    assert.equal(r.ok, false, key);
    assert.match(JSON.stringify(r), /unknown|unrecognised|not a known/i);
  }
  assert.equal({}.polluted, undefined);
});

test('05I2: --json/--help as flag values are not eaten by global scan', async (t) => {
  const dir = tempDir(t);
  let c = capture();
  assert.equal(await main(['report', '--out', '--json'], c.opts(dir)), 2);
  c = capture();
  assert.equal(await main(['verify', '--expected-bundle-id', '--help', 'x.json'], c.opts(dir)), 2);
  c = capture();
  assert.equal(await main(['publish', 'pkg', '--as', '--json'], c.opts(dir)), 2);
  // Standalone globals still work.
  c = capture();
  assert.equal(await main(['--help'], c.opts(dir)), 0);
  assert.match(c.out.join('\n'), /suiforge/i);
  c = capture();
  assert.equal(await main(['doctor', '--json'], c.opts(dir)), 3); // no engine: infra, JSON out
  assert.doesNotThrow(() => JSON.parse(c.out.join('\n')));
});

// ---------------------------------------------------------- 05 L4 reads
test('05L4: capped reader refuses oversized, symlink (when refused), directory', (t) => {
  const dir = tempDir(t);
  const big = join(dir, 'big.json');
  writeFileSync(big, 'x'.repeat(2048));
  assert.throws(() => readCappedRegularFileSync(big, 1024), /exceeding the .* cap/i);
  const link = join(dir, 'link.json');
  symlinkSync(big, link);
  assert.throws(
    () => readCappedRegularFileSync(link, 4096, { refuseSymlink: true }),
    /symlink/i,
  );
  assert.equal(readCappedRegularFileSync(link, 4096).length, 2048);
  assert.throws(() => readCappedRegularFileSync(dir, 4096), /not a regular file/i);
  assert.throws(
    () => readCappedRegularFileSync(join(dir, 'nope'), 4096),
    (e) => e.code === 'ENOENT',
  );
});

test('05L4/08L4: verify distinguishes missing (2) from directory (not "no such file")', async (t) => {
  const dir = tempDir(t);
  let c = capture();
  assert.equal(await main(['verify', 'nope.json'], c.opts(dir)), 2);
  assert.match(c.err.join('\n'), /no such file/);
  mkdirSync(join(dir, 'bundle.json'));
  c = capture();
  const code = await main(['verify', 'bundle.json'], c.opts(dir));
  assert.notEqual(code, 0);
  assert.doesNotMatch(c.err.join('\n'), /no such file/);
  assert.match(c.err.join('\n'), /not a regular file|invalid bundle/i);
});

test('05L4: config seed count over guard cap is a config error', () => {
  const seeds = Array.from({ length: 10001 }, (_, i) => '0x' + i.toString(16).padStart(64, '0'));
  const r = validateConfig({ seedAddresses: seeds });
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r), /10000|seed/i);
});

// ---------------------------------------------------------- 05 L5 / L7
test('05L5: terminal escapes stripped from human output', () => {
  const dirty = 'main\u001b[2Knet\u0007\rFAKE LOG';
  const clean = sanitizeTerminal(dirty);
  assert.doesNotMatch(clean, /[\u001b\u0007\r]/);
});

test('05L5: doctor human output carries no ESC from crafted config network', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'suiforge.toml'), 'network = "main\\u001b[2Knet"\n');
  const c = capture();
  await main(['doctor'], c.opts(dir));
  assert.doesNotMatch(c.out.join('\n') + c.err.join('\n'), /\u001b/);
});

test('05L7: discovery follows symlinked tests/dirs, dangling test throws, cycle throws', async (t) => {
  const dir = tempDir(t);
  const real = join(dir, 'real');
  mkdirSync(real);
  writeFileSync(join(real, 'a.fork.js'), 'export default async () => {};');
  const root = join(dir, 'root');
  mkdirSync(root);
  symlinkSync(join(real, 'a.fork.js'), join(root, 'linked.fork.js'));
  symlinkSync(real, join(root, 'linked-dir'));
  const found = await discoverForkTests(root);
  assert.ok(found.length >= 1, JSON.stringify(found));

  const dangling = join(dir, 'dangling');
  mkdirSync(dangling);
  symlinkSync(join(dir, 'gone.fork.js'), join(dangling, 'gone.fork.js'));
  await assert.rejects(discoverForkTests(dangling), /dangling|broken|symlink/i);

  const cyc = join(dir, 'cyc');
  mkdirSync(join(cyc, 'sub'), { recursive: true });
  symlinkSync(cyc, join(cyc, 'sub', 'loop'));
  await assert.rejects(discoverForkTests(cyc), /cycle/i);
});

// ---------------------------------------------------------- 08 L3
test('08L3: ambiguous execution classifies infra + do-not-retry', () => {
  const timeout = new Error('execute timed out');
  timeout.name = 'ExecuteTimeoutError';
  timeout.executedMaybe = true;
  const c1 = classifyError(timeout);
  assert.equal(c1.exitCode, 3);
  assert.match(c1.message + (c1.fix ?? ''), /may have executed|do not.*retry/i);

  const deal = new Error('deal failed');
  deal.name = 'DealError';
  deal.code = 'execution-failed';
  const c2 = classifyError(deal);
  assert.equal(c2.exitCode, 3);
  assert.match(c2.message + (c2.fix ?? ''), /may have executed|do not.*retry/i);
});

// ---------------------------------------------------------- 08 M3
test('08M3: SIGTERM-ignoring child is SIGKILLed and close awaited', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX signals');
  const dir = tempDir(t);
  const script = join(dir, 'ignore-term.sh');
  writeFileSync(script, '#!/bin/sh\ntrap "" TERM\necho $$\nwhile true; do sleep 1; done\n');
  chmodSync(script, 0o755);
  const started = Date.now();
  await assert.rejects(
    runChildProcess(script, [], { timeoutMs: 200, killGraceMs: 200 }),
    (e) => {
      assert.equal(e.killed, true);
      assert.equal(e.signal, 'SIGKILL');
      const pid = Number(String(e.stdout).trim());
      assert.ok(pid > 1);
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 5000);
});

test('08M3: execVerifiedBinary timeout escalates to SIGKILL', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX signals');
  const dir = tempDir(t);
  const bin = join(dir, 'engine');
  writeFileSync(bin, '#!/bin/sh\ntrap "" TERM\necho $$\nwhile true; do sleep 1; done\n');
  chmodSync(bin, 0o755);
  const resolved = resolveBinary(bin, { cwd: dir, env: {} });
  assert.ok(resolved);
  await assert.rejects(
    execVerifiedBinary(resolved, ['--version'], { timeoutMs: 200, killGraceMs: 200 }),
    (e) => e.signal === 'SIGKILL' && e.killed === true,
  );
});

// ---------------------------------------------------------- 09 P7
test('09P7: engine start refuses oversized seed manifest before spawn', async (t) => {
  const dir = tempDir(t);
  const seeds = Array.from({ length: 10001 }, (_, i) => '0x' + i.toString(16).padStart(64, '0'));
  const engine = new Engine({
    port: 19401, dataDir: join(dir, 'data'),
    binaryPath: join(dir, 'missing-engine'), seedAddresses: seeds,
  });
  await assert.rejects(engine.start(), /seed/i);
});

// ---------------------------------------------------------- 01 F6/F8
test('01F6: pin freshness HTTP error / GraphQL errors are unknown, never in', async () => {
  const http500 = await checkPinFreshness(1000, {
    probeAddresses: [ADDR],
    fetchFn: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  assert.equal(http500.consistentRange, 'unknown');
  assert.match(http500.detail, /500/);

  const gqlErr = await checkPinFreshness(1000, {
    probeAddresses: [ADDR],
    fetchFn: async () => ({
      ok: true, status: 200,
      json: async () => ({
        data: { a0: { objects: { nodes: [] } } },
        errors: [{ message: 'boom' }],
      }),
    }),
  });
  assert.equal(gqlErr.consistentRange, 'unknown');

  const out = await checkPinFreshness(1000, {
    probeAddresses: [ADDR, '0x' + 'b'.repeat(64)],
    fetchFn: async (url, init) => {
      assert.match(init.body, /a1:/); // second address probed too
      return {
        ok: true, status: 200,
        json: async () => ({
          errors: [{ message: 'checkpoint outside consistent range' }],
        }),
      };
    },
  });
  assert.equal(out.consistentRange, 'out');
  assert.equal(out.probeAddresses.length, 2);

  await assert.rejects(
    checkPinFreshness(1000, { graphqlUrl: 'http://evil.example/graphql' }),
    /refusing GraphQL endpoint/i,
  );
  await assert.rejects(
    checkPinFreshness(1000, { timeoutMs: 0 }),
    /timeoutMs/,
  );
});

function verifyFork() {
  return {
    network: 'mainnet',
    status: async () => ({ forkedAtCheckpoint: 100 }),
    client: { core: { getObjects: async () => ({ objects: [{
      id: '0x6', version: '7', digest: DIGEST, type: '0x2::clock::Clock',
      owner: { Shared: { initial_shared_version: '1' } },
    }] }) } },
  };
}

test('01F8: verifyObjectAtCheckpoint fails closed on lax upstream', async () => {
  const fork = verifyFork();
  await assert.rejects(
    verifyObjectAtCheckpoint(fork, '0x6', 100, {
      fetchFn: async () => ({ ok: false, status: 502, json: async () => ({}) }),
    }),
    /HTTP 502/,
  );
  await assert.rejects(
    verifyObjectAtCheckpoint(fork, '0x6', 100, {
      fetchFn: async () => ({ ok: true, json: async () => ({
        data: { object: { version: '7', digest: DIGEST, owner: { __typename: 'Shared', initialSharedVersion: 1 }, asMoveObject: { contents: { type: { repr: '0x2::clock::Clock' } } } } },
        errors: [{ message: 'partial' }],
      }) }),
    }),
    /returned errors/,
  );
  await assert.rejects(
    verifyObjectAtCheckpoint(fork, '0x6', 100, {
      fetchFn: async () => ({ ok: true, json: async () => ({
        data: { object: { version: undefined, digest: undefined } },
      }) }),
    }),
    /malformed upstream/,
  );
  await assert.rejects(
    verifyObjectAtCheckpoint(fork, '0x6', 100, {
      graphqlUrl: 'http://evil.example/graphql',
      fetchFn: async () => { throw new Error('must not fetch'); },
    }),
    /refusing GraphQL endpoint/i,
  );
  // Owner/type mismatch is a mismatch, not a match.
  const mismatch = await verifyObjectAtCheckpoint(fork, '0x6', 100, {
    graphqlUrl: 'https://archive.example/graphql',
    fetchFn: async (url, init) => {
      assert.equal(init.redirect, 'error');
      return { ok: true, json: async () => ({
        data: { object: { version: '7', digest: DIGEST, owner: { __typename: 'AddressOwner', address: { address: ADDR } }, asMoveObject: { contents: { type: { repr: '0x2::clock::Clock' } } } } },
      }) };
    },
  });
  assert.equal(mismatch.matches, false);
  assert.equal(mismatch.endpointAsserted, true);
});

// ---------------------------------------------------------- 01 F3/F4 stamp+completeness
test('01F3: journal attach caps YELLOW without opts.attached; create-first does not', () => {
  const base = { network: 'mainnet', pinTimestampMs: Date.now() };
  const attached = computeStamp([], {
    ...base,
    journal: [{ kind: 'attach', detail: 'attach rpc=x' }],
  });
  assert.equal(attached.color, 'YELLOW');
  assert.match(attached.reasons.join(' '), /attached/i);

  const owned = computeStamp([], {
    ...base,
    journal: [
      { kind: 'create', detail: 'create' },
      { kind: 'attach', detail: 'attach rpc=x' },
    ],
  });
  assert.doesNotMatch(owned.reasons.join(' '), /attached to a fork/i);

  const pinUnknown = computeStamp([], {
    ...base,
    journal: [
      { kind: 'create', detail: 'create' },
      { kind: 'pin-freshness', detail: 'pin-freshness checkpoint=1 consistentRange=unknown' },
    ],
  });
  assert.equal(pinUnknown.color, 'YELLOW');
});

test('01F4: seeded-enumerated is presence-only, count not verified, caveat present', () => {
  const sc = deriveStateCompleteness({
    manifestKnown: true,
    seedAddresses: [ADDR],
    seedObjects: [],
    seedVerification: [{ address: ADDR, empty: false, unverifiable: false, objects: 1, countVerified: false }],
    seededObjectsVerified: true,
  });
  assert.equal(sc.status, 'seeded-enumerated');
  assert.equal(sc.enumerationCountVerified, false);
  assert.match(sc.caveats.join(' '), /presence\/non-emptiness only/);
});

test('01F3: attach with unverifiable checkpoint refuses', async () => {
  await assert.rejects(
    createFork({ rpcUrl: 'http://127.0.0.1:19499', checkpoint: 12345 }),
    /cannot be verified|mismatch/i,
  );
});

// ---------------------------------------------------------- 08 M6
test('08M6: revert message names stranded tree, never false-preserved', () => {
  const msg = revertFailureMessage({
    id: 'snap1', dataDir: '/x/data', src: '/x/snap', cause: 'rename failed',
    movedAside: true, restored: false, oldDir: '/x/data.old-abc', restarted: false,
  });
  assert.match(msg, /could NOT be restored/);
  assert.match(msg, /\/x\/data\.old-abc/);
  assert.match(msg, /ABSENT/);
  assert.doesNotMatch(msg, /original dataDir preserved/);
  const snap = snapshotFailureMessage({
    dataDir: '/x/data', dest: '/x/snap', cause: 'copy failed', restarted: false,
  });
  assert.match(snap, /ALSO FAILED/);
});

// ---------------------------------------------------------- High3 CLI start
function fakeEngine(dir, port) {
  const bin = join(dir, 'fake-engine');
  writeFileSync(bin, `#!/bin/sh
case "$1" in
  start)
    touch ${JSON.stringify(join(dir, 'running'))}
    trap 'rm -f ${join(dir, 'running')}; exit 0' TERM
    while true; do sleep 1; done
    ;;
  --version) echo "sui-fork 1.85.3-test" ;;
  --json)
    shift
    case "$1" in
      status)
        if [ -f ${JSON.stringify(join(dir, 'running'))} ]; then
          echo '{"epoch":10,"checkpoint":1005,"timestamp_ms":1700000000000,"forked_at_checkpoint":1000}'
        else echo "not running" >&2; exit 1; fi
        ;;
    esac
    ;;
esac
`);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, 'suiforge.toml'), [
    'network = "mainnet"',
    'checkpoint = 1000',
    `port = ${port}`,
    `seed_addresses = ["${ADDR}"]`,
    '',
  ].join('\n'));
  return bin;
}

test('High3: CLI start refuses aged-out pin before boot (loopback GraphQL stub)', async (t) => {
  if (process.platform === 'win32') return t.skip('shebang fixture is POSIX');
  const dir = tempDir(t);
  const bin = fakeEngine(dir, 19411);
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      errors: [{ message: 'checkpoint 1000 outside consistent range' }],
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const gql = `http://127.0.0.1:${server.address().port}/graphql`;
  const c = capture();
  const code = await main(['start'], c.opts(dir, {
    SUIFORGE_ENGINE: bin, SUIFORGE_GRAPHQL_URL: gql,
  }));
  assert.equal(code, 4);
  assert.match(c.err.join('\n'), /outside the .* consistent range|seed EMPTY/);
  assert.equal(existsSync(join(dir, 'running')), false);
});

test('High3: CLI start seed check surfaces unverifiable + records state', async (t) => {
  if (process.platform === 'win32') return t.skip('shebang fixture is POSIX');
  const dir = tempDir(t);
  const bin = fakeEngine(dir, 19412);
  const c = capture();
  const code = await main(['start', '--json'], c.opts(dir, {
    SUIFORGE_ENGINE: bin, SUIFORGE_PIN_PREFLIGHT: '0',
  }));
  // Fake engine serves no RPC: seeded address is unverifiable, loud on
  // stderr and in JSON, never silently "verified".
  assert.match(c.err.join('\n'), /preflight disabled|seed/i);
  const payload = JSON.parse(c.out.join('\n'));
  assert.ok(Array.isArray(payload.seedVerification));
  assert.equal(payload.seedVerification[0].unverifiable, true);
  assert.equal(code, 0);
  const stop = capture();
  await main(['stop'], stop.opts(dir, { SUIFORGE_ENGINE: bin }));
});

test('08L4: engine status version-probe failure is degraded infra', async (t) => {
  if (process.platform === 'win32') return t.skip('shebang fixture is POSIX');
  const dir = tempDir(t);
  const bin = join(dir, 'broken-engine');
  writeFileSync(bin, '#!/bin/sh\necho boom >&2\nexit 3\n');
  chmodSync(bin, 0o755);
  const c = capture();
  const code = await main(['engine', 'status', '--json'], c.opts(dir, {
    SUIFORGE_ENGINE: bin,
  }));
  assert.equal(code, 3);
  const payload = JSON.parse(c.out.join('\n'));
  assert.equal(payload.ok, false);
  assert.ok(payload.versionError);
});

test('08M4: Fork.close failure is retryable, not latched success', async () => {
  const { Fork } = await import('../dist/sdk/index.js');
  let stops = 0;
  const engine = {
    rpcUrl: 'http://127.0.0.1:19421',
    stop: async () => {
      stops += 1;
      if (stops === 1) throw new Error('stop failed once');
    },
  };
  const fork = new Fork({ rpcUrl: 'http://127.0.0.1:19421', engine });
  await assert.rejects(fork.close(), /stop failed once/);
  await fork.close(); // retries the stop
  assert.equal(stops, 2);
  await fork.close(); // now latched success, no third stop
  assert.equal(stops, 2);
});

test('05L1: trace keeps __proto__ keys as data', async () => {
  const { buildTrace } = await import('../dist/cli/trace.js');
  const payload = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
  const report = buildTrace({ effects: { status: { status: 'success' } }, objectChanges: [], balanceChanges: [], events: [{ type: '0x2::x::E', parsedJson: payload }] });
  assert.equal({}.polluted, undefined);
  assert.match(JSON.stringify(report), /__proto__/);
});

test('01F4: seeded parent empty dynamic-field list is tracked + journalled', async () => {
  const fork = await createFork({ rpcUrl: 'http://127.0.0.1:19422' });
  fork.declareSeedManifest({ seedAddresses: [], seedObjects: ['0x6'] });
  fork.noteDynamicFieldRead('0x6', 0);
  const sc = fork.stateCompleteness;
  assert.equal(sc.dynamicFieldEmptySeededParents.length, 1);
  assert.match(sc.caveats.join(' '), /dynamic-field/);
  assert.ok(fork.journal.some((e) => e.kind === 'dynamic-field-empty-seeded'));
});
