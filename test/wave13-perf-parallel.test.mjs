// Wave 13 (0.1.6) Engineer E: performance / parallel-lane regressions.
// P-1 identity-cached verified exec, P-2 snapshot retention,
// P-3 type-filtered coin enumeration, P-6 auto-port/state-dir/reset/clean,
// P-8 bounded journal accessors, P-9 frontier concurrency.
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  Engine, allocateFreePort, execVerifiedBinary, hashBinaryFileAsync,
  resolveBinary,
} from '../dist/engine/index.js';
import {
  Fork, createFork, selectCoinObjects, selectCoinObjectsDetailed,
} from '../dist/sdk/index.js';
import { dynamicFieldClosure } from '../dist/sdk/dynamic-fields.js';
import { fetchObjects } from '../dist/sdk/objects.js';
import { main } from '../dist/cli/main.js';
import { loadConfig } from '../dist/cli/config.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-perf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const SUI = '0x2::sui::SUI';
const COIN_TYPE =
  '0x' + '0'.repeat(63) + '2::coin::Coin<0x' + '0'.repeat(63) + '2::sui::SUI>';
const addr = (n) => '0x' + n.toString(16).padStart(64, '0');

// ---- P-1 ---------------------------------------------------------------
test('P-1: verified exec identity cache; swap and in-place rewrite still refused', async (t) => {
  if (process.platform === 'win32') return t.skip('shebang fixture is POSIX; Windows requires native .exe engine/compiler');
  const dir = tempDir(t);
  const bin = join(dir, 'sui-fork');
  writeFileSync(bin, '#!/bin/sh\necho ok-v1\nexit 0\n#' + 'x'.repeat(2 * 1024 * 1024));
  chmodSync(bin, 0o755);
  const resolved = resolveBinary(bin, { env: {} });
  assert.equal((await execVerifiedBinary(resolved, [])).stdout.trim(), 'ok-v1');
  assert.equal((await execVerifiedBinary(resolved, [])).stdout.trim(), 'ok-v1');
  assert.equal(await hashBinaryFileAsync(bin), resolved.sha256);

  // In-place same-size rewrite with restored mtime: ctime moves, so
  // identity misses, bytes re-hash, digest mismatch refuses.
  const before = readFileSync(bin);
  const evil = Buffer.from(before);
  evil.write('echo ok-v2', 10);
  writeFileSync(bin, evil);
  const past = new Date(Date.now() - 60_000);
  utimesSync(bin, past, past);
  await assert.rejects(execVerifiedBinary(resolved, []), /changed after verification/);

  // Rename swap (new inode) also refused.
  writeFileSync(bin, before); chmodSync(bin, 0o755);
  const resolved2 = resolveBinary(bin, { env: {} });
  const other = join(dir, 'other');
  writeFileSync(other, '#!/bin/sh\necho evil\nexit 0\n');
  chmodSync(other, 0o755);
  renameSync(other, bin);
  await assert.rejects(execVerifiedBinary(resolved2, []), /changed after verification/);
});

// ---- P-6 engine/SDK ----------------------------------------------------
test('P-6: Engine port auto/0 placeholder, env port, stateDir', async (t) => {
  const dir = tempDir(t);
  const auto = new Engine({ dataDir: join(dir, 'a', 'data'), port: 'auto' });
  assert.equal(auto.rpcUrl, 'http://127.0.0.1:0');
  const zero = new Engine({ dataDir: join(dir, 'b', 'data'), port: 0 });
  assert.equal(zero.rpcUrl, 'http://127.0.0.1:0');
  assert.throws(() => new Engine({ dataDir: join(dir, 'c'), port: -1 }), /invalid port/);
  assert.throws(() => new Engine({ dataDir: join(dir, 'c'), port: 70000 }), /invalid port/);
  const p1 = await allocateFreePort();
  const p2 = await allocateFreePort();
  assert.ok(p1 > 0 && p2 > 0);

  const saved = process.env.SUIFORGE_PORT;
  try {
    process.env.SUIFORGE_PORT = 'auto';
    assert.equal(new Engine({ dataDir: join(dir, 'd', 'data') }).rpcUrl, 'http://127.0.0.1:0');
    process.env.SUIFORGE_PORT = '19099';
    assert.equal(new Engine({ dataDir: join(dir, 'd', 'data') }).rpcUrl, 'http://127.0.0.1:19099');
    process.env.SUIFORGE_PORT = 'bogus';
    assert.throws(() => new Engine({ dataDir: join(dir, 'd', 'data') }), /SUIFORGE_PORT/);
  } finally {
    if (saved === undefined) delete process.env.SUIFORGE_PORT;
    else process.env.SUIFORGE_PORT = saved;
  }
});

test('P-6: createFork stateDir lanes get distinct auto ports + isolated dirs (not started)', async (t) => {
  const dir = tempDir(t);
  const a = await createFork({ stateDir: join(dir, 'lane-a'), start: false });
  const b = await createFork({ stateDir: join(dir, 'lane-b'), start: false });
  assert.notEqual(a.rpcUrl, b.rpcUrl);
  assert.match(a.rpcUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!a.rpcUrl.endsWith(':9000') || !b.rpcUrl.endsWith(':9000'));
  await assert.rejects(
    createFork({ rpcUrl: 'http://127.0.0.1:19001', stateDir: join(dir, 'x') }),
    /port\/stateDir cannot be applied when attaching/,
  );
});

// ---- P-3 ---------------------------------------------------------------
function whaleClient(objs, counter) {
  return {
    core: {
      listOwnedObjects: async ({ limit, cursor, type }) => {
        counter.pages++;
        counter.types.push(type);
        const pool = type ? objs.filter((o) => o.type === type) : objs;
        const off = cursor ? Number(cursor) : 0;
        const next = off + limit < pool.length ? String(off + limit) : null;
        return { objects: pool.slice(off, off + limit), hasNextPage: !!next, cursor: next };
      },
    },
  };
}

test('P-3: whale >1000 objects enumerates via type filter, no hard fail', async () => {
  const objs = [];
  for (let i = 0; i < 5000; i++) {
    const isCoin = i % 500 === 0;
    objs.push({
      objectId: addr(i + 1), version: '1',
      digest: '11111111111111111111111111111111',
      type: isCoin ? COIN_TYPE : '0x' + '0'.repeat(63) + '2::other::Thing',
      ...(isCoin ? { balance: '1000000000' } : {}),
    });
  }
  const counter = { pages: 0, types: [] };
  const coins = await selectCoinObjects(whaleClient(objs, counter), addr(0xaa), SUI);
  assert.equal(coins.length, 10);
  assert.equal(counter.pages, 1);
  assert.equal(counter.types[0], COIN_TYPE);
});

test('P-3: targetBalance early-stop marks incomplete; objectIds early-stop', async () => {
  const objs = Array.from({ length: 300 }, (_, i) => ({
    objectId: addr(i + 1), version: '1',
    digest: '11111111111111111111111111111111',
    type: COIN_TYPE, balance: '1000000000',
  }));
  const c1 = { pages: 0, types: [] };
  const d = await selectCoinObjectsDetailed(whaleClient(objs, c1), addr(0xaa), SUI, {
    targetBalance: 60_000_000_000n,
  });
  assert.equal(d.complete, false);
  assert.ok(d.totalBalance >= 60_000_000_000n);
  assert.ok(c1.pages < 6, `pages=${c1.pages}`);

  const c2 = { pages: 0, types: [] };
  const d2 = await selectCoinObjectsDetailed(whaleClient(objs, c2), addr(0xaa), SUI, {
    objectIds: [addr(3)],
  });
  assert.equal(d2.complete, false);
  assert.equal(c2.pages, 1);
});

// ---- P-8 ---------------------------------------------------------------
test('P-8: bounded journal/taint accessors; impersonate dedupe', () => {
  const fork = new Fork({ rpcUrl: 'http://127.0.0.1:19001' });
  for (let i = 0; i < 100; i++) fork.logJournal('execute', 'x' + i);
  assert.equal(fork.journalLength, 100);
  assert.equal(fork.journalSlice(98).length, 2);
  assert.equal(fork.journalSlice(0, 1)[0].detail, 'x0');
  assert.ok(Object.isFrozen(fork.journalSlice(0, 1)));
  fork.as(addr(0xbb));
  fork.as(addr(0xbb));
  assert.equal(fork.taintLength, 1);
  assert.equal(fork.taintSlice(0).length, 1);
});

// ---- P-2 ---------------------------------------------------------------
test('P-2: list/delete/prune snapshots with planted-link refusal', async (t) => {
  const dir = tempDir(t);
  const dataDir = join(dir, 'state', 'data');
  mkdirSync(dataDir, { recursive: true });
  const fork = await createFork({ dataDir, port: 19077, start: false });
  const snapRoot = `${dataDir}.snapshots`;
  for (const id of ['snap-a', 'snap-b', 'snap-c']) {
    mkdirSync(join(snapRoot, id), { recursive: true });
    writeFileSync(join(snapRoot, id, 'f'), id);
  }
  mkdirSync(join(snapRoot, '.staging-junk'), { recursive: true });
  assert.deepEqual(await fork.listSnapshots(), ['snap-a', 'snap-b', 'snap-c']);
  assert.deepEqual(await fork.pruneSnapshots({ keep: 1 }), ['snap-a', 'snap-b']);
  assert.deepEqual(await fork.listSnapshots(), ['snap-c']);
  await fork.deleteSnapshot('snap-c');
  assert.deepEqual(await fork.listSnapshots(), []);
  await assert.rejects(fork.deleteSnapshot('snap-c'), /not found/);
  await assert.rejects(fork.deleteSnapshot('../evil'), /invalid snapshot id/);
  symlinkSync(dir, join(snapRoot, 'snap-link'));
  await assert.rejects(fork.deleteSnapshot('snap-link'), /not a real snapshot/);
  await assert.rejects(fork.pruneSnapshots({ keep: -1 }), /non-negative/);
});

// ---- P-9 ---------------------------------------------------------------
test('P-9: dynamic-field closure frontier concurrency, deterministic order', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const roots = Array.from({ length: 16 }, (_, i) => addr(i + 1));
  const fork = {
    client: {
      core: {
        getDynamicFields: async ({ parentId }) => {
          inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return {
            dynamicFields: parentId && BigInt(parentId) <= 16n ? [{
              id: addr(1000 + Number(BigInt(parentId))),
              name: { type: 'u64', bcs: new Uint8Array([1]) },
            }] : [],
            hasNextPage: false, cursor: null,
          };
        },
      },
    },
  };
  const res = await dynamicFieldClosure(fork, roots, {});
  assert.ok(maxInFlight > 1, `maxInFlight=${maxInFlight}`);
  assert.deepEqual(res.seedObjects.slice(0, 16), roots);
  assert.equal(res.fields.length, 16);
});

test('P-9: fetchObjects getObject fallback bounded concurrency', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const ids = Array.from({ length: 100 }, (_, i) => addr(i + 1));
  const client = {
    core: {
      getObject: async ({ objectId }) => {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return { object: { objectId, version: '1', digest: '11111111111111111111111111111111', type: '0x2::coin::Coin<0x2::sui::SUI>' } };
      },
    },
  };
  const res = await fetchObjects(client, ids);
  assert.equal(res.objects.size, 100);
  assert.ok(maxInFlight <= 64, `maxInFlight=${maxInFlight}`);
});

// ---- P-6 CLI -----------------------------------------------------------
function capture(cwd, env = {}) {
  const out = []; const err = [];
  return { out, err, opts: { cwd, stdout: (s) => out.push(s), stderr: (s) => err.push(s), env } };
}

test('P-6 CLI: loadConfig state-dir override; reset archives; clean prunes', async (t) => {
  const dir = tempDir(t);
  const loaded = loadConfig(dir, 'lane1');
  assert.equal(loaded.stateDir, join(dir, 'lane1'));
  assert.equal(loaded.dataDir, join(dir, 'lane1', 'data'));
  assert.equal(loaded.stateDirExplicit, true);

  // Seed a lane state tree (no fork running).
  const state = join(dir, 'lane1');
  mkdirSync(join(state, 'data'), { recursive: true });
  writeFileSync(join(state, 'data', 'db'), 'x');
  mkdirSync(join(state, 'data.snapshots', 'snap-1'), { recursive: true });
  mkdirSync(join(state, 'runs'), { recursive: true });
  for (let i = 0; i < 3; i++) writeFileSync(join(state, 'runs', `run-${i}.json`), '{}');
  writeFileSync(join(state, 'state.json'), JSON.stringify({ pid: 999999 }));

  let cap = capture(dir);
  assert.equal(await main(['--state-dir', 'lane1', 'clean', '--keep-runs', '1'], cap.opts), 0, cap.err.join('\n'));
  assert.equal(existsSync(join(state, 'data.snapshots', 'snap-1')), false);
  assert.equal(existsSync(join(state, 'data', 'db')), true);

  cap = capture(dir);
  assert.equal(await main(['reset', '--state-dir', 'lane1'], cap.opts), 0, cap.err.join('\n'));
  assert.equal(existsSync(join(state, 'data')), false);
  assert.equal(existsSync(join(state, 'state.json')), false);
  assert.match(cap.out.join('\n'), /archived/);
});

test('P-6 CLI: --port auto parses; bogus port is usage error', async (t) => {
  const dir = tempDir(t);
  const cap = capture(dir);
  assert.equal(await main(['status', '--port', 'bogus'], cap.opts), 2);
  const cap2 = capture(dir);
  // No binary/fork: status reports not running (exit 3), not usage.
  const code = await main(['--state-dir', 'laneX', 'status'], cap2.opts);
  assert.ok(code === 3 || code === 0, `code=${code} err=${cap2.err.join('\n')}`);
});
