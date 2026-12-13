// Wave 12 Track E — production fences:
//  1. pin-ageing: preflight probe + seed-check UX naming pin age/remedy
//  2. stamp: seed-check / unseeded-read / dynamic-field-limit journal
//     kinds are recognised (success neutral, completeness caps YELLOW,
//     never "unrecognised kind" noise / exploit RED for a read)
//  3. acceptance proofs read via instrumented SDK reads; passing the
//     fork to selectCoinObjects tracks the enumeration.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeStamp } from '../dist/stamp/index.js';
import {
  checkPinFreshness,
  createFork,
  PinAgedOutError,
  selectCoinObjects,
} from '../dist/sdk/index.js';

const WHALE =
  '0x3da9008becbe94a0e1e2971066bbb112c056ae0d48024a6be1f93340d68c0494';
const NOW = Date.parse('2026-12-13T02:30:00.000Z');
const pinOpts = {
  pinnedAt: NOW - 30 * 60_000,
  now: NOW,
  forkedAtCheckpoint: 355360000,
  network: 'mainnet',
};
const jentry = (kind, phase, detail, extra = {}) => ({
  kind,
  phase,
  detail,
  at: '2026-12-13T02:00:00.000Z',
  ...extra,
});
const exploitJournal = [
  jentry('phase', 'exploit', 'phase setup->exploit', {
    phaseFrom: 'setup',
    phaseTo: 'exploit',
  }),
  jentry('execute', 'exploit', 'sender=0xattacker impersonated=false', {
    digest: 'Digest111',
    impersonated: false,
  }),
];

// ------------------------------------------------------------- stamp (2)

test('stamp: successful seed-check is neutral, not unrecognised', () => {
  const stamp = computeStamp([], {
    ...pinOpts,
    journal: [
      jentry('seed-check', 'setup',
        'seed-check: 1 seeded address(es) enumerated non-empty'),
      ...exploitJournal,
    ],
  });
  assert.ok(!stamp.reasons.some((r) => /unrecognised/.test(r)),
    JSON.stringify(stamp.reasons));
  assert.ok(!stamp.reasons.some((r) => /seed-check|seeded address/.test(r)),
    JSON.stringify(stamp.reasons));
});

test('stamp: EMPTY seed-check caps YELLOW with re-pin remedy, any phase', () => {
  for (const phase of ['setup', 'exploit']) {
    const stamp = computeStamp([], {
      ...pinOpts,
      journal: [
        jentry('seed-check', phase,
          `seed-check: seeded address ${WHALE} enumerates EMPTY ` +
          '(no owned objects, no balances) — pin checkpoint 355050000 ' +
          'is 6.67 h old; remedy: re-pin'),
        ...exploitJournal,
      ],
    });
    assert.equal(stamp.color, 'YELLOW', phase);
    assert.ok(stamp.reasons.some((r) =>
      /seeded address enumerated EMPTY\/UNVERIFIABLE/.test(r) &&
      /re-pin/.test(r)), JSON.stringify(stamp.reasons));
    assert.ok(!stamp.reasons.some((r) => /unrecognised/.test(r)));
  }
});

test('stamp: malformed seed-check detail fails closed to YELLOW', () => {
  const stamp = computeStamp([], {
    ...pinOpts,
    journal: [
      jentry('seed-check', 'setup', 'seed-check: trust me, all good'),
      ...exploitJournal,
    ],
  });
  assert.equal(stamp.color, 'YELLOW');
});

test('stamp: unseeded-read / dynamic-field-limit cap YELLOW, never RED', () => {
  for (const [kind, detail] of [
    ['unseeded-read', `unseeded-read kind=balance address=${WHALE} seedStatus=unseeded — x`],
    ['dynamic-field-limit', 'dynamic-field-limit kind=closure — truncated'],
  ]) {
    const stamp = computeStamp([], {
      ...pinOpts,
      journal: [jentry(kind, 'exploit', detail), ...exploitJournal],
    });
    assert.equal(stamp.color, 'YELLOW', kind);
    assert.ok(!stamp.reasons.some((r) => /unrecognised/.test(r)), kind);
  }
});

// ------------------------------------------------------- pin-ageing (1)

const mockFetch = (body) => async () => ({ json: async () => body });

test('pin freshness: outside consistent range is out, with pin age', async () => {
  const f = await checkPinFreshness(355050000, {
    probeAddress: WHALE,
    nowMs: NOW,
    fetchFn: mockFetch({
      data: { checkpoint: { timestamp: '2026-12-12T06:11:20.677Z' }, address: null },
      errors: [{ message: 'Request is outside consistent range' }],
    }),
  });
  assert.equal(f.consistentRange, 'out');
  assert.ok(Math.abs(f.ageMs - (NOW - Date.parse('2026-12-12T06:11:20.677Z'))) < 1000);
  const err = new PinAgedOutError(f);
  assert.match(err.message, /aged out/);
  assert.match(err.message, /re-pin to a recent checkpoint/);
  assert.match(err.message, /seedObjects/);
});

test('pin freshness: in-range and unreachable verdicts', async () => {
  const inRange = await checkPinFreshness(355360000, {
    probeAddress: WHALE,
    nowMs: NOW,
    fetchFn: mockFetch({
      data: {
        checkpoint: { timestamp: '2026-12-13T02:29:00.000Z' },
        address: { objects: { nodes: [{ address: '0x1' }] } },
      },
    }),
  });
  assert.equal(inRange.consistentRange, 'in');
  const unknown = await checkPinFreshness(355360000, {
    probeAddress: WHALE,
    nowMs: NOW,
    fetchFn: async () => { throw new Error('offline'); },
  });
  assert.equal(unknown.consistentRange, 'unknown');
  assert.match(unknown.detail, /unreachable/);
});

test('createFork: aged-out pin + address seeds refuses before boot', async () => {
  await assert.rejects(
    createFork({
      checkpoint: 355050000,
      seedAddresses: [WHALE],
      dataDir: '/tmp/suiforge-track-e-never-booted',
      pinPreflightFetchFn: mockFetch({
        data: { checkpoint: { timestamp: '2026-12-12T06:11:20.677Z' }, address: null },
        errors: [{ message: 'Request is outside consistent range' }],
      }),
    }),
    (err) => err instanceof PinAgedOutError && /allowAgedPin/.test(err.message),
  );
});

test('seed-check failure names pin checkpoint, age, and remedy', async () => {
  const fork = await createFork({ rpcUrl: 'http://127.0.0.1:19141' });
  fork.notePinInfo({
    checkpoint: 355050000,
    checkpointTimestampMs: Date.now() - 6.67 * 3_600_000,
    consistentRange: 'out',
  });
  fork.client = { core: {
    getOwnedObjects: async () => ({ objects: [], hasNextPage: false }),
    getAllBalances: async () => ({ balances: [], hasNextPage: false }),
  } };
  const [check] = await fork.checkSeededAddresses([WHALE]);
  assert.equal(check.empty, true);
  const entry = fork.journal.find((e) => e.kind === 'seed-check');
  assert.match(entry.detail, /pin checkpoint 355050000 is 6\.67 h old/);
  assert.match(entry.detail, /outside the address-enumeration consistent range/);
  assert.match(entry.detail, /Remedy: re-pin to a recent checkpoint or seed specific object IDs/);
});

// ------------------------------------------- instrumented reads (3)

test('selectCoinObjects(fork, ...) tracks unseeded enumeration', async () => {
  const fork = await createFork({ rpcUrl: 'http://127.0.0.1:19141' });
  fork.declareSeedManifest({ seedAddresses: [], seedObjects: [] });
  fork.client = { core: {
    getOwnedObjects: async () => ({ objects: [], hasNextPage: false }),
  } };
  const coins = await selectCoinObjects(fork, WHALE, '0x2::sui::SUI');
  assert.deepEqual(coins, []);
  assert.ok(
    fork.stateCompleteness.unseededReads.some(
      (w) => w.kind === 'owned-objects' && w.address === WHALE,
    ),
    JSON.stringify(fork.stateCompleteness.unseededReads),
  );
});
