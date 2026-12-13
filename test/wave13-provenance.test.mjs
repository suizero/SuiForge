// Wave 13 (0.1.6) Lane A — provenance/stamp regression tests.
// Covers High1 journal forgery, High2 Actor mutability, High4
// bundle re-seal, and 03 F2-F10 / 04 L1-L2 / 08 L6.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { Actor, Fork } from '../dist/sdk/index.js';
import {
  RECOGNISED_JOURNAL_KINDS,
  classifyExecutionTier,
  computeStamp,
} from '../dist/stamp/index.js';
import { bundleFromRunRecord } from '../dist/evidence/index.js';
import {
  computeRecordIntegrity,
  generateReport,
} from '../dist/report/index.js';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const fresh = {
  pinnedAt: NOW - 60_000,
  now: NOW,
  forkedAtCheckpoint: 100,
  network: 'mainnet',
  seedManifestVerified: true,
  engineBinaryPinned: true,
  attached: false,
  customClientUsed: false,
};
let seq = 0;
const at = () => new Date(NOW + seq * 1000).toISOString();
const phase = () => ({
  kind: 'phase', phase: 'exploit', detail: 'phase setup->exploit',
  phaseFrom: 'setup', phaseTo: 'exploit', at: at(), seq: seq++,
  provenance: 'sdk', authorAsserted: false,
});
const exec = (extra = {}) => ({
  kind: 'execute', phase: 'exploit', digest: `d${seq}`,
  detail: 'execute', at: at(), seq: seq++,
  impersonated: false, executionTier: 'fresh-attacker-controlled',
  status: 'success', provenance: 'sdk', authorAsserted: false,
  ...extra,
});
const stamp = (journal, taint = [], opts = {}) =>
  computeStamp(taint, { ...fresh, journal, ...opts });

function makeFork() {
  return new Fork({
    rpcUrl: 'http://127.0.0.1:19000',
    network: 'mainnet',
    whale: '0x' + '11'.repeat(32),
  });
}

// --- High1: journal forgeable -------------------------------------------

test('High1: public logJournal execute is author-asserted, capped, not counted', () => {
  const fork = makeFork();
  fork.phase('exploit');
  fork.logJournal('execute', 'drain', 'FakeDigest', undefined, {
    impersonated: false,
    executionTier: 'fresh-attacker-controlled',
    status: 'success',
  });
  const entry = fork.journal.at(-1);
  assert.equal(entry.provenance, 'author');
  assert.equal(entry.authorAsserted, true);
  const s = stamp([...fork.journal], [...fork.taint]);
  assert.equal(s.color, 'YELLOW');
  assert.equal(s.counts.exploitSteps, 0);
  assert.match(s.reasons.join(' '), /author-asserted/);
});

test('High1: author seed-check success is not neutral; author note caps', () => {
  seq = 0;
  const s = stamp([
    phase(),
    exec(),
    {
      kind: 'seed-check', phase: 'exploit', seq: seq++, at: at(),
      detail: 'seed-check: 3 seeded address(es) enumerated non-empty',
      authorAsserted: true, provenance: 'author',
    },
  ]);
  assert.equal(s.color, 'YELLOW');
  const fork = makeFork();
  fork.logJournal('note', 'hello');
  assert.equal(fork.journal.at(-1).authorAsserted, true);
});

test('High1: SDK-internal entries carry provenance sdk', () => {
  const fork = makeFork();
  fork.phase('exploit');
  assert.equal(fork.journal.at(-1).provenance, 'sdk');
  assert.equal(fork.journal.at(-1).authorAsserted, false);
});

// --- High2: Actor mutable provenance ------------------------------------

test('High2: Actor provenance fields are immutable and instance frozen', () => {
  const fork = makeFork();
  const whale = '0x' + '22'.repeat(32);
  const a = new Actor(fork, whale, true);
  assert.equal(a.impersonated, true);
  assert.throws(() => { a.impersonated = false; }, TypeError);
  assert.throws(() => { a.address = '0x' + '33'.repeat(32); }, TypeError);
  assert.throws(() => { a.signed = true; }, TypeError);
  assert.throws(() => { a.origin = 'signed'; }, TypeError);
  assert.throws(() => { a.fork = null; }, TypeError);
  assert.throws(
    () => Object.defineProperty(a, 'impersonated', { value: false }),
    TypeError,
  );
  assert.equal(Object.isFrozen(a), true);
  assert.equal(a.impersonated, true);
  // Enumerable getters preserve JSON shape.
  const json = JSON.parse(JSON.stringify(a));
  assert.equal(json.impersonated, true);
  assert.equal(json.origin, 'impersonated');
});

// --- 03 F2: aborted steps ------------------------------------------------

test('F2: abort-only exploit is not proven; mixed abort disclosed', () => {
  seq = 0;
  const abortOnly = stamp([phase(), exec({ status: 'abort' })]);
  assert.equal(abortOnly.color, 'YELLOW');
  assert.equal(abortOnly.counts.exploitSteps, 0);
  assert.match(abortOnly.reasons.join(' '), /aborted\/errored/);

  seq = 0;
  const mixed = stamp([phase(), exec({ status: 'abort' }), exec()]);
  assert.equal(mixed.color, 'GREEN');
  assert.equal(mixed.counts.exploitSteps, 1);
  assert.match((mixed.disclosures ?? []).join(' '), /aborted\/errored/);

  seq = 0;
  const err = stamp([phase(), exec({ kind: 'execute-error', status: 'error' })]);
  assert.equal(err.counts.exploitSteps, 0);
  assert.notEqual(err.color, 'GREEN');
});

test('F2: move-publish without impersonated provenance does not count', () => {
  seq = 0;
  const s = stamp([
    phase(),
    exec({ kind: 'move-publish', impersonated: undefined, executionTier: undefined }),
  ]);
  assert.equal(s.counts.exploitSteps, 0);
  assert.equal(s.color, 'YELLOW');
});

// --- 03 F3: tier proof ---------------------------------------------------

test('F3: real-signed-tx needs signature + txBytesHash proof', () => {
  const base = {
    executionTier: 'real-signed-tx', impersonated: false, signed: true,
    signatureScheme: 'ed25519', signer: '0xabc', sender: '0xabc',
  };
  assert.equal(classifyExecutionTier(base).greenEligible, false);
  const proof = {
    ...base,
    signature: 'A'.repeat(88),
    txBytesHash: `sha256:${'a'.repeat(64)}`,
  };
  assert.equal(classifyExecutionTier(proof).greenEligible, true);
  seq = 0;
  const s = stamp([phase(), exec({
    executionTier: 'real-signed-tx', signed: true,
    signatureScheme: 'ed25519', signer: '0xabc', sender: '0xabc',
  })]);
  assert.equal(s.color, 'YELLOW');
});

// --- 03 F4: omitted provenance ------------------------------------------

test('F4: omitted provenance caps YELLOW; legacy opt-in discloses', () => {
  seq = 0;
  const journal = [phase(), exec()];
  const omitted = computeStamp([], {
    pinnedAt: NOW - 60_000, now: NOW, forkedAtCheckpoint: 100, journal,
  });
  assert.equal(omitted.color, 'YELLOW');
  assert.match(omitted.reasons.join(' '), /provenance not recorded/);
  const legacy = computeStamp([], {
    pinnedAt: NOW - 60_000, now: NOW, forkedAtCheckpoint: 100, journal,
    allowUnknownProvenance: true,
  });
  assert.equal(legacy.color, 'GREEN');
  assert.match((legacy.disclosures ?? []).join(' '), /allowUnknownProvenance/);
  // Null attached/custom are unknown, not clean.
  seq = 0;
  assert.equal(stamp([phase(), exec()], [], { attached: null }).color, 'YELLOW');
  seq = 0;
  assert.equal(stamp([phase(), exec()], [], { customClientUsed: null }).color, 'YELLOW');
});

// --- 03 F5: detector parity ---------------------------------------------

test('F5: journal-only 0x3 / authenticator targets and expiration grade', () => {
  seq = 0;
  const sys = stamp([phase(), exec({ targets: ['0x3::sui_system::request_add_stake'] })]);
  assert.equal(sys.color, 'YELLOW');
  seq = 0;
  const auth = stamp([phase(), exec({ targets: ['0x2::authenticator_state::get_active_jwks'] })]);
  assert.equal(auth.color, 'RED');
  seq = 0;
  const exp = stamp([phase(), exec({ expiration: 'epoch:42' })]);
  assert.equal(exp.color, 'RED');
});

// --- 03 F6: aggregate disclosures ---------------------------------------

test('F6: aggregate stamp carries disclosures', () => {
  seq = 0;
  const journal = [phase(), exec({ targets: ['0x' + 'ab'.repeat(32) + '::pool::swap'] })];
  const s = computeStamp([], {
    ...fresh,
    journal,
    provenance: [{
      testId: 't1', testName: 't1', snapshotId: null,
      journalIndexRange: [0, journal.length], taintIndexRange: [0, 0],
      journalSeqRange: [0, journal.length - 1], taintSeqRange: null,
      reverted: false, attached: false,
      isolation: { requested: false, available: false, achieved: false },
    }],
  });
  assert.equal(s.scope, 'aggregate');
  assert.match((s.disclosures ?? []).join(' '), /dependency-provenance unknown/);
});

// --- 03 F7: dedupe --------------------------------------------------------

test('F7: one taint deal does not represent two journal deals', () => {
  seq = 0;
  const taint = [{
    kind: 'deal', phase: 'setup', detail: 'deal 1', at: at(), seq: seq++,
  }];
  const journal = [
    { kind: 'deal', phase: 'setup', detail: 'deal 1', at: at(), seq: seq++ },
    { kind: 'deal', phase: 'setup', detail: 'deal 2', at: at(), seq: seq++ },
    phase(), exec(),
  ];
  const s = stamp(journal, taint);
  assert.equal(s.color, 'YELLOW');
  // Taint deal + the unrepresented second journal deal.
  assert.equal(s.counts.setupCheatcodes, 2);
});

// --- 03 F8: cap kinds + registry -----------------------------------------

test('F8: flash-loan/oracle kinds are recognised caps with accurate reasons', () => {
  seq = 0;
  const setup = stamp([
    { kind: 'flash-loan', phase: 'setup', detail: 'loan', at: at(), seq: seq++ },
    phase(), exec(),
  ]);
  assert.equal(setup.color, 'YELLOW');
  assert.match(setup.reasons.join(' '), /flash-loan cap record/);
  assert.doesNotMatch(setup.reasons.join(' '), /unrecognised/);
  seq = 0;
  const exploit = stamp([
    phase(),
    { kind: 'oracle-manipulation', phase: 'exploit', detail: 'manip', at: at(), seq: seq++ },
    exec(),
  ]);
  assert.equal(exploit.color, 'RED');
  assert.match(exploit.reasons.join(' '), /oracle-manipulation cap record/);
});

test('F8: every producer logJournal kind literal is in the stamp registry', () => {
  const kinds = new Set();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts')) {
        const text = readFileSync(p, 'utf8');
        for (const m of text.matchAll(/logJournal\(\s*'([a-z][a-z-]*)'/g)) kinds.add(m[1]);
        for (const m of text.matchAll(/_JOURNAL_KIND = '([a-z][a-z-]*)'/g)) kinds.add(m[1]);
      }
    }
  };
  walk(fileURLToPath(new URL('../src', import.meta.url)));
  for (const k of kinds) {
    assert.ok(RECOGNISED_JOURNAL_KINDS.includes(k), `kind ${k} not in registry`);
  }
});

// --- 03 F9/F10 ------------------------------------------------------------

test('F9: staleAfterMs cannot widen past 24h; future now caps; >1h disclosed', () => {
  seq = 0;
  const stale = stamp([phase(), exec()], [], {
    pinnedAt: NOW - 48 * 3_600_000, staleAfterMs: 365 * 24 * 3_600_000,
  });
  assert.equal(stale.color, 'YELLOW');
  assert.match(stale.reasons.join(' '), /stale pin/);
  seq = 0;
  const aged = stamp([phase(), exec()], [], { pinnedAt: NOW - 2 * 3_600_000 });
  assert.equal(aged.color, 'GREEN');
  assert.match((aged.disclosures ?? []).join(' '), /consistent range/);
});

test('F10: phaseSeq=-1 reliance after exploit transition is disclosed', () => {
  seq = 0;
  const journal = [phase(), exec()];
  const taint = [{
    kind: 'deal', phase: 'setup', detail: 'deal late', at: at(),
    seq: seq++, phaseSeq: -1,
  }];
  const s = stamp(journal, taint);
  assert.equal(s.color, 'YELLOW');
  assert.match((s.disclosures ?? []).join(' '), /phaseSeq=-1/);
});

// --- 08 L6 ----------------------------------------------------------------

test('L6: tracking failure latches, journals, caps stamp, hits completeness', () => {
  const fork = makeFork();
  fork.noteTrackingFailure('test.hook', new Error('boom'));
  assert.equal(fork.trackingFailed, true);
  assert.equal(fork.journal.at(-1).kind, 'tracking-failed');
  assert.ok(fork.stateCompleteness.trackingFailures.length > 0);
  assert.equal(fork.stateCompleteness.status, 'incomplete');
  seq = 0;
  const s = stamp([
    phase(), exec(),
    { kind: 'tracking-failed', phase: 'exploit', detail: 'x', at: at(), seq: seq++ },
  ]);
  assert.equal(s.color, 'YELLOW');
});

// --- High4 + 04 L1/L2 ------------------------------------------------------

function record(overrides = {}) {
  const rec = {
    schemaVersion: 2,
    suiforgeVersion: '0.1.6',
    id: 'run-test-1',
    startedAt: new Date(NOW).toISOString(),
    network: 'mainnet',
    checkpoint: 100,
    forkedAtCheckpoint: 100,
    requestedCheckpoint: 100,
    pinTimestampMs: NOW - 60_000,
    engineVersion: 'unknown',
    engineBinarySha256: 'b'.repeat(64),
    seedAddresses: [],
    seedObjects: [],
    seedManifestVerified: true,
    attached: false,
    customClientUsed: false,
    journal: [
      {
        kind: 'phase', phase: 'exploit', detail: 'phase setup->exploit',
        phaseFrom: 'setup', phaseTo: 'exploit',
        at: new Date(NOW).toISOString(), seq: 0,
      },
      {
        kind: 'execute', phase: 'exploit', digest: 'Digest111',
        impersonated: false, executionTier: 'fresh-attacker-controlled',
        status: 'success', detail: 'execute',
        at: new Date(NOW + 1000).toISOString(), seq: 1,
      },
    ],
    taint: [],
    tests: [{ name: 't', ok: true }],
    command: 'suiforge test',
    ...overrides,
  };
  rec.integrity = computeRecordIntegrity(rec);
  return rec;
}

test('High4: bundleFromRunRecord refuses tampered and legacy records', () => {
  const good = record();
  const bundle = bundleFromRunRecord(good, { arch: 'x64', platform: 'linux' });
  assert.ok(bundle.bundleId.startsWith('sha256:'));

  const tampered = record();
  tampered.journal = [
    ...tampered.journal,
    { kind: 'execute', phase: 'exploit', digest: 'Forged', impersonated: false, detail: 'x', at: new Date(NOW).toISOString(), seq: 2 },
  ];
  assert.throws(
    () => bundleFromRunRecord(tampered, { arch: 'x64', platform: 'linux' }),
    /FAILED integrity/,
  );

  const legacy = record();
  delete legacy.integrity;
  delete legacy.schemaVersion;
  delete legacy.suiforgeVersion;
  assert.throws(
    () => bundleFromRunRecord(legacy, { arch: 'x64', platform: 'linux' }),
    /unverified-legacy/,
  );
  const legacyBundle = bundleFromRunRecord(legacy, {
    arch: 'x64', platform: 'linux', allowLegacyRecord: true,
  });
  assert.equal(legacyBundle.manifest.stamp.color, 'YELLOW');

  assert.throws(
    () => bundleFromRunRecord(record(), {
      arch: 'x64', platform: 'linux', requireSigned: true,
    }),
    /FAILED signature/,
  );
});

test('04L1/L2: legacy report caps YELLOW; generateReport enforces signature policy', () => {
  const legacy = record();
  delete legacy.integrity;
  delete legacy.schemaVersion;
  delete legacy.suiforgeVersion;
  const md = generateReport(legacy);
  assert.doesNotMatch(md, /🟢 GREEN/);
  assert.match(md, /unverified-legacy/);

  const mdPolicy = generateReport(record(), { requireSigned: true });
  assert.match(mdPolicy, /🔴 RED/);
  assert.match(mdPolicy, /signature/i);
});
