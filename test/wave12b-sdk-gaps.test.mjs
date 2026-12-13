// Wave 12B Track 5: SDK gaps — startTimeoutMs exposure, execute RPC
// timeout, stamp pin-freshness wording. Fully offline/deterministic:
// mock clients only, no fork boot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transaction } from '@mysten/sui/transactions';
import {
  createFork,
  Fork,
  ExecuteTimeoutError,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_EXECUTE_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  SUI_COIN_TYPE,
} from '../dist/sdk/index.js';
import { Engine } from '../dist/engine/index.js';
import { parseConfig, renderConfig } from '../dist/cli/config.js';
import { validateConfig, CONFIG_SCHEMA } from '../dist/cli/config-schema.js';
import { main } from '../dist/cli/main.js';
import { computeStamp } from '../dist/stamp/index.js';

const ACTOR = '0xc69be1643c03894535d653664282da5ef18ecce0c996c634d2cf012f0c66eb6f';
const RECIP = '0x1111111111111111111111111111111111111111111111111111111111111111';
const SUI_COIN_OBJECT =
  '0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<' +
  SUI_COIN_TYPE + '>';

function coinObject(id, balance) {
  const content = Buffer.alloc(40);
  content.writeBigUInt64LE(BigInt(balance), 32);
  return {
    id, version: '7', digest: 'BbvPhyEDGsJaKDdbiHStukGoMWvNnB5kfRumDTCKvQ6K',
    type: SUI_COIN_OBJECT, owner: { AddressOwner: ACTOR },
    content: Promise.resolve(new Uint8Array(content)),
  };
}

/** Mock client whose execute RPC settles after `delayMs` (or hangs). */
function mockFork({ delayMs = 0, forkOpts = {} } = {}) {
  const calls = { execute: 0 };
  const client = {
    core: {
      async getOwnedObjects() {
        return {
          objects: [{ ...coinObject('0xaaa', 100_000_000n), owner: { AddressOwner: ACTOR } }],
          hasNextPage: false, cursor: null,
        };
      },
      async getAllBalances() { return { balances: [], hasNextPage: false, cursor: null }; },
    },
    transactionExecutionService: {
      executeTransaction() {
        calls.execute++;
        const result = {
          response: {
            transaction: {
              digest: 'OkDigest11111111111111111111111111111111111',
              effects: { status: { success: true } },
              balanceChanges: [], events: { events: [] }, checkpoint: 1n,
            },
          },
        };
        if (delayMs === Infinity) return new Promise(() => {});
        return new Promise((r) => setTimeout(() => r(result), delayMs));
      },
    },
  };
  const fork = new Fork({ rpcUrl: 'http://127.0.0.1:19000', client, ...forkOpts });
  return { fork, calls };
}

function transferTx() {
  const tx = new Transaction();
  const [coin] = tx.splitCoins(tx.gas, [1_000_000]);
  tx.transferObjects([coin], RECIP);
  return tx;
}

// ---------------------------------------------------------- startTimeoutMs

test('startTimeoutMs: createFork owned (start:false) threads to engine config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'suiforge-w12b-'));
  const fork = await createFork({
    start: false, dataDir: join(dir, 'data'), port: 19001, startTimeoutMs: 600_000,
  });
  assert.equal(fork.engine.config.startTimeoutMs, 600_000);
  assert.equal(fork.startTimeoutMs, 600_000);
  assert.equal(fork.executeTimeoutMs, DEFAULT_EXECUTE_TIMEOUT_MS);
});

test('startTimeoutMs: default is the historical 180s; execute default 120s', async () => {
  assert.equal(DEFAULT_START_TIMEOUT_MS, 180_000);
  assert.equal(DEFAULT_EXECUTE_TIMEOUT_MS, 120_000);
  const dir = await mkdtemp(join(tmpdir(), 'suiforge-w12b-'));
  const fork = await createFork({ start: false, dataDir: join(dir, 'data'), port: 19002 });
  assert.equal(fork.startTimeoutMs, 180_000);
  const attached = await createFork({ rpcUrl: 'http://127.0.0.1:19000' });
  assert.equal(attached.startTimeoutMs, undefined);
  assert.equal(attached.executeTimeoutMs, 120_000);
});

test('startTimeoutMs: invalid values rejected before boot, both modes', async () => {
  for (const bad of [0, -1, NaN, Infinity, MAX_TIMEOUT_MS + 1, '600000', null]) {
    await assert.rejects(
      createFork({ start: false, startTimeoutMs: bad }),
      /invalid startTimeoutMs/,
      String(bad),
    );
    await assert.rejects(
      createFork({ rpcUrl: 'http://127.0.0.1:19000', startTimeoutMs: bad }),
      /invalid startTimeoutMs/,
      String(bad),
    );
  }
  // Engine layer keeps the same rule/message shape.
  assert.throws(
    () => new Engine({ dataDir: '/tmp/x', startTimeoutMs: 0 }),
    /invalid startTimeoutMs 0 \(expected an integer number of milliseconds, 1\.\.86400000\)/,
  );
});

test('startTimeoutMs: attach mode refuses loudly instead of ignoring', async () => {
  await assert.rejects(
    createFork({ rpcUrl: 'http://127.0.0.1:19000', startTimeoutMs: 600_000 }),
    /startTimeoutMs cannot be applied when attaching/,
  );
});

// -------------------------------------------------------- execute timeout

test('executeTimeoutMs: fork default bounds a hung submission RPC', async () => {
  const { fork, calls } = mockFork({ delayMs: Infinity, forkOpts: { executeTimeoutMs: 30 } });
  fork.phase('exploit');
  const err = await fork.as(ACTOR).execute(transferTx()).then(
    () => null, (e) => e,
  );
  assert.ok(err instanceof ExecuteTimeoutError);
  assert.equal(err.name, 'ExecuteTimeoutError');
  assert.equal(err.timeoutMs, 30);
  assert.equal(err.executedMaybe, true);
  assert.match(err.message, /may or may not have executed/);
  assert.match(err.message, /do not blindly retry/);
  assert.equal(calls.execute, 1);
  // Fail-closed provenance: impersonated attempt tainted + journalled
  // as execute-error in its bound phase; catching cannot launder it.
  assert.ok(fork.taint.some((t) => t.kind === 'execute' && t.phase === 'exploit'));
  assert.ok(fork.journal.some((j) => j.kind === 'execute-error' && j.status === 'error'));
});

test('executeTimeoutMs: per-call override wins over fork default (both ways)', async () => {
  // Fork default would time out; per-call raise lets it land.
  const a = mockFork({ delayMs: 60, forkOpts: { executeTimeoutMs: 10 } });
  const res = await a.fork.as(ACTOR).execute(transferTx(), { executeTimeoutMs: 5_000 });
  assert.equal(res.digest, 'OkDigest11111111111111111111111111111111111');
  // Fork default generous; per-call tight bound times out.
  const b = mockFork({ delayMs: 200, forkOpts: { executeTimeoutMs: 5_000 } });
  await assert.rejects(
    b.fork.as(ACTOR).execute(transferTx(), { executeTimeoutMs: 20 }),
    ExecuteTimeoutError,
  );
});

test('executeTimeoutMs: 0 disables (fork-level and per-call)', async () => {
  const a = mockFork({ delayMs: 40, forkOpts: { executeTimeoutMs: 0 } });
  assert.equal(a.fork.executeTimeoutMs, 0);
  assert.ok((await a.fork.as(ACTOR).execute(transferTx())).digest);
  const b = mockFork({ delayMs: 40, forkOpts: { executeTimeoutMs: 5 } });
  assert.ok((await b.fork.as(ACTOR).execute(transferTx(), { executeTimeoutMs: 0 })).digest);
});

test('executeTimeoutMs: invalid values rejected before anything is sent', async () => {
  for (const bad of [-1, NaN, Infinity, MAX_TIMEOUT_MS + 1, '30', null]) {
    assert.throws(
      () => new Fork({ rpcUrl: 'http://127.0.0.1:19000', client: {}, executeTimeoutMs: bad }),
      /invalid executeTimeoutMs/,
      String(bad),
    );
    await assert.rejects(
      createFork({ rpcUrl: 'http://127.0.0.1:19000', executeTimeoutMs: bad }),
      /invalid executeTimeoutMs/,
      String(bad),
    );
    const { fork, calls } = mockFork({});
    await assert.rejects(
      fork.as(ACTOR).execute(transferTx(), { executeTimeoutMs: bad }),
      /invalid executeTimeoutMs/,
      String(bad),
    );
    assert.equal(calls.execute, 0, 'nothing submitted on invalid timeout');
  }
});

test('executeTimeoutMs: fast execute unaffected; late success still journals', async () => {
  const { fork } = mockFork({ delayMs: 50, forkOpts: { executeTimeoutMs: 10 } });
  await assert.rejects(fork.as(ACTOR).execute(transferTx()), ExecuteTimeoutError);
  // The underlying RPC was not cancelled: when it settles, the
  // execution is journalled (provenance catches up, never vanishes).
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(fork.journal.some((j) => j.kind === 'execute' && j.digest));
});

// ------------------------------------------------------------- config/CLI

test('config: start_timeout_ms / execute_timeout_ms parse, render, validate', () => {
  const cfg = parseConfig('start_timeout_ms = 600_000\nexecute_timeout_ms = 0\n');
  assert.equal(cfg.startTimeoutMs, 600_000);
  assert.equal(cfg.executeTimeoutMs, 0);
  const round = parseConfig(renderConfig(cfg));
  assert.equal(round.startTimeoutMs, 600_000);
  assert.equal(round.executeTimeoutMs, 0);
  // Absent = undefined (defaults applied downstream, commented in render).
  const bare = parseConfig(renderConfig(parseConfig('')));
  assert.equal(bare.startTimeoutMs, undefined);
  assert.equal(bare.executeTimeoutMs, undefined);

  for (const bad of [
    'start_timeout_ms = 0', 'start_timeout_ms = -5',
    'start_timeout_ms = 86400001', 'execute_timeout_ms = -1',
    'execute_timeout_ms = 86400001', 'start_timeout_ms = "600"',
  ]) {
    assert.throws(() => parseConfig(bad + '\n'), /suiforge\.toml:1:/, bad);
  }
  // Semantic validator: both spellings, ranges, double-spelling error.
  assert.equal(validateConfig({ start_timeout_ms: 600_000, executeTimeoutMs: 0 }).ok, true);
  assert.equal(validateConfig({ startTimeoutMs: 0 }).ok, false);
  assert.equal(validateConfig({ execute_timeout_ms: -1 }).ok, false);
  assert.equal(validateConfig({ startTimeoutMs: 1.5 }).ok, false);
  assert.equal(
    validateConfig({ start_timeout_ms: 1000, startTimeoutMs: 1000 }).ok, false,
  );
  const keys = CONFIG_SCHEMA.fields.map((f) => f.tomlKey);
  assert.ok(keys.includes('start_timeout_ms') && keys.includes('execute_timeout_ms'));
});

test('CLI init: --start-timeout-ms / --execute-timeout-ms write config; bad = exit 2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'suiforge-w12b-init-'));
  const out = [], err = [];
  const opts = { cwd: dir, out: (s) => out.push(s), err: (s) => err.push(s), env: {} };
  assert.equal(
    await main(['init', '--start-timeout-ms', '600000', '--execute-timeout-ms', '0'], opts),
    0,
  );
  const cfg = parseConfig(await readFile(join(dir, 'suiforge.toml'), 'utf8'));
  assert.equal(cfg.startTimeoutMs, 600_000);
  assert.equal(cfg.executeTimeoutMs, 0);
  for (const argv of [
    ['init', '--start-timeout-ms', '0'],
    ['init', '--start-timeout-ms', '86400001'],
    ['init', '--execute-timeout-ms', '-1'],
    ['init', '--execute-timeout-ms', 'soon'],
  ]) {
    const d2 = await mkdtemp(join(tmpdir(), 'suiforge-w12b-init-'));
    assert.equal(
      await main(argv, { cwd: d2, out: () => {}, err: () => {}, env: {} }),
      2, argv.join(' '),
    );
  }
});

// ------------------------------------------------------- stamp wording

test('stamp: missing pin freshness is actionable, not "stale"', () => {
  const tx = { kind: 'execute', phase: 'exploit', detail: 'drain', at: new Date().toISOString() };
  const s = computeStamp([tx], { journal: [] });
  assert.equal(s.color, 'YELLOW');
  const reasons = s.reasons.join(' ');
  assert.match(reasons, /pin freshness was not supplied to computeStamp/);
  assert.match(reasons, /pinnedAt/);
  assert.match(reasons, /checkpointAgeMs/);
  assert.match(reasons, /does not mean the pin is stale/);
  // Supplying freshness removes exactly that downgrade.
  const fresh = computeStamp([tx], { journal: [], checkpointAgeMs: 0 });
  assert.doesNotMatch(fresh.reasons.join(' '), /pin freshness was not supplied/);
});
