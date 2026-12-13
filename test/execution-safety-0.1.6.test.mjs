// Engineer C (0.1.6) execution-safety regressions: audit lanes
// 02 M1-M4/L1-L9, 08 M1/M2/L1/L2/L5/L7, 05 L2/L3/L6, 06 SC-1,
// 01 F2, 09 P4/P5. Offline mocks only; no network, no real sui CLI.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

import {
  Fork, SUI_COIN_TYPE, analyzePackageDependencies, spotVerifyForkState,
  verifyObjectAtCheckpoint,
} from '../dist/sdk/index.js';
import {
  buildPackage, moveCall, probeSuiCompiler, publishPackage,
  runBoundedProcess, sanitizedCompilerEnv,
} from '../dist/move/index.js';
import { createPackageHandle, upgradePackage } from '../dist/move/upgrade.js';
import { assertGraphqlUrl } from '../dist/network.js';
import { assertTimeoutMs } from '../dist/timeouts.js';
import { computeStamp } from '../dist/stamp/index.js';

const ACTOR = '0x' + '11'.repeat(32);
const RECIP = '0x' + '22'.repeat(32);
const PKG = '0x' + 'aa'.repeat(32);
const CAP = '0x' + 'bb'.repeat(32);
const DIGEST = 'BbvPhyEDGsJaKDdbiHStukGoMWvNnB5kfRumDTCKvQ6K';
const id = (n) => '0x' + n.toString(16).padStart(64, '0');
const tick = () => new Promise((r) => setImmediate(r));
async function flush(n = 10) { for (let i = 0; i < n; i++) await tick(); }

function coinObject(objectId, balance, owner) {
  const content = Buffer.alloc(40);
  content.writeBigUInt64LE(BigInt(balance), 32);
  return {
    id: objectId, version: '7', digest: DIGEST,
    type: `0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<${SUI_COIN_TYPE}>`,
    owner: { AddressOwner: owner },
    content: Promise.resolve(new Uint8Array(content)),
  };
}

function mockClient({ executeImpl, ownedImpl, objectsImpl } = {}) {
  const calls = { execute: [], owned: [], objects: [] };
  const client = {
    core: {
      async getOwnedObjects({ address }) {
        calls.owned.push(address);
        if (ownedImpl) return ownedImpl(address);
        return {
          objects: [coinObject(id(0x9001), 5_000_000_000n, address)],
          hasNextPage: false, cursor: null,
        };
      },
      async getAllBalances() {
        return { balances: [], hasNextPage: false, cursor: null };
      },
      async getObjects({ objectIds }) {
        calls.objects.push([...objectIds]);
        if (objectsImpl) return objectsImpl(objectIds);
        return {
          objects: objectIds.map((objectId) => ({
            id: objectId, version: '7', digest: DIGEST,
            type: '0x2::coin::Coin<0x2::sui::SUI>',
            owner: { AddressOwner: ACTOR },
          })),
        };
      },
    },
    transactionExecutionService: {
      async executeTransaction(request) {
        calls.execute.push(request);
        if (executeImpl) return executeImpl(request, calls.execute.length);
        return {
          response: {
            transaction: {
              digest: `Digest${calls.execute.length}111111111111111111111111111`,
              effects: { status: { success: true } },
              balanceChanges: [],
            },
          },
        };
      },
    },
  };
  return { client, calls };
}

function mockFork(opts = {}, clientOpts = {}) {
  const { client, calls } = mockClient(clientOpts);
  const fork = new Fork({
    rpcUrl: 'http://127.0.0.1:19000', client, whale: ACTOR, ...opts,
  });
  return { fork, calls, client };
}

const drainTx = () => {
  const tx = new Transaction();
  tx.moveCall({ target: '0x2::coin::zero', typeArguments: ['0x2::sui::SUI'], arguments: [] });
  return tx;
};

// ---------------------------------------------------------- 02 M1
test('02 M1: custom client exposing non-loopback endpoint refused', () => {
  assert.throws(
    () => new Fork({
      rpcUrl: 'http://127.0.0.1:19000',
      client: { baseUrl: 'https://fullnode.mainnet.sui.io:443', core: {} },
    }),
    /non-loopback|mainnet|loopback/i,
  );
  const { fork } = mockFork();
  assert.throws(
    () => { fork.client = { core: { transport: { url: 'https://example.com' } } }; },
    /non-loopback|loopback/i,
  );
});

test('02 M1: signed execute via custom client refused by default, opt-in works', async () => {
  const { fork, calls } = mockFork();
  const actor = fork.signedActor(Ed25519Keypair.generate());
  await assert.rejects(actor.execute(drainTx()), /signed execution through a custom RPC client/);
  assert.equal(calls.execute.length, 0, 'nothing submitted');

  const ok = mockFork({ allowSignedViaCustomClient: true });
  const actor2 = ok.fork.signedActor(Ed25519Keypair.generate());
  await actor2.execute(drainTx());
  assert.equal(ok.calls.execute.length, 1);
  assert.equal(ok.calls.execute[0].signatures.length, 1);
});

// ---------------------------------------------------------- 02 M2
const BUILT = {
  modules: ['oRzrCw=='], dependencies: ['0x1', '0x2'],
  digest: Array(32).fill(1), digestHex: '0x' + '01'.repeat(32),
  dir: '/tmp/pkg', suiVersion: '1.85.3', usedBuildEnv: true, stderr: '',
};
const publishResult = () => ({
  digest: 'PublishDigest111',
  effects: {
    status: { success: true },
    changedObjects: [
      { objectId: PKG, inputState: 1, outputState: 3, idOperation: 2, outputOwner: { kind: 4 } },
      { objectId: CAP, inputState: 1, outputState: 2, idOperation: 2,
        outputOwner: { kind: 1, address: ACTOR }, objectType: '0x2::package::UpgradeCap' },
    ],
  },
});

test('02 M2: foreign actor/fork publish/upgrade/moveCall refused; opt-in works', async () => {
  const actor = { address: ACTOR, execute: async () => publishResult() };
  await assert.rejects(
    publishPackage(null, actor, '/tmp/pkg', { built: BUILT, recordPath: null }),
    /refusing foreign duck-typed actor/,
  );
  await assert.rejects(
    upgradePackage(null, actor, '/tmp/pkg', createPackageHandle(PKG, CAP),
      { built: BUILT, recordPath: null }),
    /refusing foreign duck-typed actor/,
  );
  await assert.rejects(
    moveCall(actor, { packageId: PKG, module: 'm', function: 'f', args: () => [] }),
    /refusing foreign duck-typed actor/,
  );
  // Non-loopback fork refused even with opt-in.
  await assert.rejects(
    publishPackage(
      { rpcUrl: 'https://fullnode.mainnet.sui.io:443' }, actor, '/tmp/pkg',
      { built: BUILT, recordPath: null, allowForeignActor: true },
    ),
    /loopback|mainnet/i,
  );
  const res = await publishPackage(null, actor, '/tmp/pkg', {
    built: BUILT, recordPath: null, allowForeignActor: true,
  });
  assert.equal(res.packageId, PKG);
  // 02 L4: caller-asserted provenance forced + warned.
  assert.ok(res.warnings.some((w) => /caller-asserted/.test(w)));
});

test('02 L9: absent effects status is failure, not success', async () => {
  const actor = {
    address: ACTOR,
    execute: async () => ({
      digest: 'D', effects: { changedObjects: publishResult().effects.changedObjects },
    }),
  };
  await assert.rejects(
    publishPackage(null, actor, '/tmp/pkg', {
      built: BUILT, recordPath: null, allowForeignActor: true,
    }),
    /FAILED|unrecognized|status/i,
  );
});

// ------------------------------------------------- 02 M3 + 08 M1
test('02 M3/08 M1: execute timeout unblocks caller, lock held till settlement', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const { fork, calls } = mockFork({}, {
    executeImpl: async (req, n) => {
      if (n === 1) await gate;
      return {
        response: {
          transaction: {
            digest: `Digest${n}111111111111111111111111111`,
            effects: { status: { success: true } }, balanceChanges: [],
          },
        },
      };
    },
  });
  const actor = fork.as(ACTOR);
  const first = actor.execute(drainTx(), { executeTimeoutMs: 60 });
  await assert.rejects(first, (e) => e.executedMaybe === true || /timed out/i.test(e.message));
  assert.equal(fork.pendingSubmissions, 1, 'timed-out submission tracked');
  // Next operation must not submit until the timed-out tx settles.
  const second = actor.execute(drainTx());
  await flush(20);
  assert.equal(calls.execute.length, 1, 'second execute queued behind settlement');
  release();
  await second;
  assert.equal(calls.execute.length, 2);
  assert.equal(await fork.awaitPendingSubmissions(1_000), true);
  assert.equal(fork.pendingSubmissions, 0);
});

// ---------------------------------------------------------- 02 M4
function fakeBinary(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-fake-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'sui-fork');
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test('02 M4/L1: attach warp/advance unverified when Clock/checkpoint do not move', async (t) => {
  if (process.platform === 'win32') return t.skip('shebang fixture is POSIX; Windows requires native .exe engine/compiler');
  const bin = fakeBinary(t,
    `echo '{"epoch":1,"checkpoint":100,"timestamp_ms":1700000000000,"forked_at_checkpoint":100}'`);
  const { fork } = mockFork({ binaryPath: bin });
  await assert.rejects(fork.warp(60), /warp unverified/);
  await assert.rejects(fork.advanceCheckpoint(), /advanceCheckpoint unverified/);
  await assert.rejects(fork.warp(1e20), /safe integer|too large/);
});

test('02 L5: system addresses cannot be impersonated', () => {
  const { fork } = mockFork();
  for (const a of ['0x0', '0x5', '0x6', '0x8', '0x403']) {
    assert.throws(() => fork.as(a), /system|zero/i, a);
  }
});

// ------------------------------------------------- 08 M2 + 09 P4
test('08 M2/09 P4: hanging gRPC read bounded by readTimeoutMs', async () => {
  const { fork } = mockFork({ readTimeoutMs: 60 }, {
    ownedImpl: () => new Promise(() => {}),
  });
  const t0 = Date.now();
  await assert.rejects(fork.as(ACTOR).execute(drainTx()), /did not answer within/);
  assert.ok(Date.now() - t0 < 3_000, 'bounded, not hung');
});

test('05 L3/08 M2: graphqlUrl validation + bounded verify fetch', async () => {
  assert.throws(() => assertGraphqlUrl('http://example.com/graphql'), /https/);
  assert.throws(() => assertGraphqlUrl('https://user:pass@example.com/graphql'), /credentials/);
  assert.throws(() => assertGraphqlUrl('http://127.0.0.1:8080/graphql'), /https|loopback/);
  assert.equal(
    assertGraphqlUrl('http://127.0.0.1:8080/graphql', { allowLoopbackHttp: true }).endpointAsserted,
    true,
  );
  const { fork } = mockFork();
  await assert.rejects(
    verifyObjectAtCheckpoint(fork, '0x6', 100, {
      allowArbitraryCheckpoint: true, timeoutMs: 60,
      fetchFn: () => new Promise(() => {}),
    }),
    /did not answer within/,
  );
  await assert.rejects(
    verifyObjectAtCheckpoint(fork, '0x6', 100, {
      allowArbitraryCheckpoint: true, graphqlUrl: 'http://example.com/graphql',
      fetchFn: async () => { throw new Error('must not fetch'); },
    }),
    /https/,
  );
});

// ---------------------------------------------------------- 09 P5
test('09 P5: linkage frontier fetched concurrently, deadline bounds analysis', async () => {
  const targets = Array.from({ length: 8 }, (_, i) =>
    `0x${(0xa00 + i).toString(16)}::m::f`);
  let inFlight = 0; let maxInFlight = 0;
  const t0 = Date.now();
  const prov = await analyzePackageDependencies(targets, async () => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 60));
    inFlight--;
    return ['0x2'];
  }, { timeoutMs: 5_000 });
  assert.equal(prov.status, 'linkage-checked');
  assert.ok(maxInFlight > 1, `concurrent frontier (max ${maxInFlight})`);
  assert.ok(Date.now() - t0 < 400, 'not 8x sequential');
});

// ---------------------------------------------- 06 SC-1 + 05 L2/L6
function tempPackage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-pkg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'Move.toml'), '[package]\nname = "x"\nedition = "2024"\n');
  mkdirSync(join(dir, 'sources'));
  return dir;
}
const BUILD_JSON = JSON.stringify({
  modules: ['oRzrCw=='], dependencies: ['0x1', '0x2'],
  digest: Array.from({ length: 32 }, (_, i) => i + 1),
});

test('06 SC-1/05 L2: ambient PATH compiler never executed without opt-in', async (t) => {
  const dir = tempPackage(t);
  const binDir = mkdtempSync(join(tmpdir(), 'suiforge-ambient-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const marker = join(binDir, 'executed');
  const bin = join(binDir, process.platform === 'win32' ? 'sui.exe' : 'sui');
  writeFileSync(bin, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho "sui 1.85.3"\n`);
  chmodSync(bin, 0o755);
  const env = { PATH: binDir };
  const info = await probeSuiCompiler(undefined, { env });
  assert.equal(info.notExecuted, true);
  assert.equal(existsSync(marker), false, 'probe did not execute ambient sui');
  await assert.rejects(buildPackage(dir, { env }), /ambient|opt-in|SUIFORGE_SUI/i);
  assert.equal(existsSync(marker), false, 'build did not execute ambient sui');
  // Relative PATH entries and node_modules/.bin are skipped entirely.
  const rel = await probeSuiCompiler(undefined, { env: { PATH: 'relative/bin' } });
  assert.equal(rel, null);
  const nmDir = join(binDir, 'node_modules', '.bin');
  mkdirSync(nmDir, { recursive: true });
  const nmBin = join(nmDir, process.platform === 'win32' ? 'sui.exe' : 'sui');
  writeFileSync(nmBin, '#!/bin/sh\necho "sui 1.85.3"\n');
  chmodSync(nmBin, 0o755);
  assert.equal(await probeSuiCompiler(undefined, { env: { PATH: nmDir } }), null);
});

test('06 SC-1: digest pin + version pin fail closed; env sanitized', async (t) => {
  const dir = tempPackage(t);
  const bin = fakeBinary(t,
    'if [ "$1" = "--version" ]; then echo "sui 1.85.3-abc"; exit 0; fi\n' +
    `printf '%s' '${BUILD_JSON}'`);
  const sha = createHash('sha256').update(readFileSync(bin)).digest('hex');
  await assert.rejects(
    buildPackage(dir, { suiBin: bin, expectedSuiSha256: '0'.repeat(64) }),
    /sha256|digest/i,
  );
  if (process.platform === 'win32') {
    // Shebang compiler cannot execute on Windows (native .exe
    // required): digest pin above still applies, and the version pin
    // must fail closed on the unprobeable compiler.
    await assert.rejects(
      buildPackage(dir, { suiBin: bin, expectedSuiSha256: sha }),
      /does not match expected/,
    );
  } else {
    const built = await buildPackage(dir, { suiBin: bin, expectedSuiSha256: sha });
    assert.equal(built.provenance, 'compiler');
    // Wrong version refused by default pin.
    const old = fakeBinary(t,
      'if [ "$1" = "--version" ]; then echo "sui 1.80.0"; exit 0; fi\n' +
      `printf '%s' '${BUILD_JSON}'`);
    await assert.rejects(buildPackage(dir, { suiBin: old }), /does not match expected/);
  }
  // Sanitized env: parent secrets not passed. PATH entries are built
  // with the platform delimiter/absolute form so the relative and
  // node_modules entries are the ones under test on every platform.
  const absBin = join(tmpdir(), 'suiforge-abs-bin');
  const env = sanitizedCompilerEnv({
    PATH: [absBin, 'relative', join(absBin, 'node_modules', '.bin')].join(delimiter),
    SECRET: 'x', HOME: '/home/u',
  });
  assert.equal(env.SECRET, undefined);
  assert.ok(!env.PATH.includes('relative') && !env.PATH.includes('node_modules'));
  // Windows: native sui.exe gets SystemRoot/TEMP allowlist + System32
  // PATH fallback, never POSIX /usr/bin:/bin, secrets still dropped.
  const winEnv = sanitizedCompilerEnv(
    { PATH: '', SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', SECRET: 'x' },
    'win32',
  );
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.TEMP, 'C:\\Temp');
  assert.equal(winEnv.SECRET, undefined);
  assert.equal(winEnv.PATH, 'C:\\Windows\\System32;C:\\Windows');
  // buildEnv allowlist (05 L6 flag confusion).
  await assert.rejects(
    buildPackage(dir, { suiBin: bin, buildEnv: '--client.config=/tmp/x' }),
    /buildEnv/,
  );
});

test('05 L6/08 L1: bounded process argv-only, timeout validation', async () => {
  assert.throws(
    () => runBoundedProcess(process.execPath, ['-e', ''], { timeoutMs: 0 }),
    /timeoutMs/,
  );
  const out = await runBoundedProcess(
    process.execPath,
    ['-e', 'process.stdout.write(process.argv[1])', 'a; rm -rf /'],
    { timeoutMs: 5_000 },
  );
  assert.match(out.stdout, /a; rm -rf \//, 'argv passed literally, no shell');
  assert.throws(() => assertTimeoutMs(10n, 'timeoutMs'), /integer/);
  assert.throws(() => assertTimeoutMs(1.5, 'timeoutMs'), /integer/);
  assert.throws(() => assertTimeoutMs(Number.NaN, 'timeoutMs'), /integer/);
});

// ---------------------------------------------------------- 01 F2
test('01 F2: spot verification verified/mismatch/unverified + stamp cap', async () => {
  const { fork } = mockFork({}, {
    objectsImpl: (objectIds) => ({
      objects: objectIds.map((objectId) => ({
        id: objectId, version: '7', digest: DIGEST,
        type: '0x2::clock::Clock', owner: { $kind: 'Shared', Shared: { initialSharedVersion: '1' } },
      })),
    }),
  });
  const fetchOk = async () => ({
    json: async () => ({ data: { object: { version: '7', digest: DIGEST } } }),
  });
  const verified = await spotVerifyForkState(fork, 100, { fetchFn: fetchOk });
  assert.equal(verified.outcome, 'verified');
  const fetchBad = async () => ({
    json: async () => ({ data: { object: { version: '8', digest: 'OtherDigest111111111111111111111111111' } } }),
  });
  assert.equal((await spotVerifyForkState(fork, 100, { fetchFn: fetchBad })).outcome, 'mismatch');
  const fetchDown = async () => { throw new Error('unreachable'); };
  assert.equal((await spotVerifyForkState(fork, 100, { fetchFn: fetchDown })).outcome, 'unverified');

  const stamp = computeStamp([], {
    pinnedAt: Date.now(), now: Date.now(), forkedAtCheckpoint: 100,
    journal: [
      { kind: 'phase', phase: 'exploit', detail: 'phase setup->exploit', phaseFrom: 'setup', phaseTo: 'exploit', at: new Date().toISOString(), seq: 0 },
      { kind: 'state-verification-unverified', phase: 'setup', detail: 'unverified', at: new Date().toISOString(), seq: 1 },
    ],
  });
  assert.equal(stamp.color, 'YELLOW');
  assert.match(stamp.reasons.join('\n'), /spot-verified|state/i);
});

// ------------------------------------------------------- 02 L6/L7
test('02 L6: invalid gasPrice rejected before submission', async () => {
  const { fork, calls } = mockFork();
  await assert.rejects(
    fork.as(ACTOR).execute(drainTx(), { gasPrice: 0 }),
    /gasPrice|gas price/i,
  );
  assert.equal(calls.execute.length, 0);
});

test('02 L2/L3: network gas price; dropped --build-env warns', async (t) => {
  let seenTx;
  const actor = {
    address: ACTOR,
    execute: async (tx) => { seenTx = tx; return publishResult(); },
  };
  const fork = {
    rpcUrl: 'http://127.0.0.1:19000', network: 'testnet',
    logJournal: () => {}, logTaint: () => {},
    client: mockClient().client,
    status: async () => ({ forkedAtCheckpoint: 100 }),
  };
  await publishPackage(fork, actor, '/tmp/pkg', {
    built: BUILT, recordPath: null, allowForeignActor: true,
  });
  assert.equal(String(seenTx.getData().gasData.price), '1000',
    'testnet RGP, not hardcoded mainnet 100');

  // Dropped --build-env leg needs the shebang compiler fixture,
  // which cannot execute on Windows (native .exe required).
  if (process.platform === 'win32') return;
  const dir = tempPackage(t);
  const bin = fakeBinary(t,
    'if [ "$1" = "--version" ]; then echo "sui 1.85.3"; exit 0; fi\n' +
    'case " $* " in *"--build-env="*) echo "error: unexpected argument \'--build-env\'" >&2; exit 2;; esac\n' +
    `printf '%s' '${BUILD_JSON}'`);
  const built = await buildPackage(dir, { suiBin: bin });
  assert.equal(built.usedBuildEnv, false);
  assert.ok(built.warnings?.some((w) => /build-env/.test(w)),
    `dropped flag warned: ${JSON.stringify(built.warnings)}`);
});
