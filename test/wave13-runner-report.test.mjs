// Wave 13 (0.1.6) Engineer D regressions: audit lane 04 M1-M9/L3-L6
// (report rendering, balances, evidence manifest) + lane 08 M5
// (runner false-green). Imports from ../dist/...; build first.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  deriveTrackedBalances,
  generateReport,
  readRunRecord,
  validateRunRecord,
  writeRunRecord,
} from '../dist/report/index.js';
import {
  bundleFromRunRecord,
  createEvidenceBundle,
  EVIDENCE_BUNDLE_VERSION,
} from '../dist/evidence/bundle.js';
import { verifyEvidenceBundle } from '../dist/evidence/verify.js';
import { renderTimelineMarkdown } from '../dist/exploit/cross-object.js';
import { formatStamp } from '../dist/stamp/index.js';
import { runForkTests } from '../dist/runner/index.js';

function baseRecord(overrides = {}) {
  return {
    id: 'run-wave13-001',
    startedAt: '2026-12-13T00:00:00.000Z',
    network: 'mainnet',
    checkpoint: 1000,
    forkedAtCheckpoint: 1000,
    seedAddresses: ['0xabc'],
    seedObjects: ['0xdef'],
    seedManifestVerified: true,
    journal: [
      {
        kind: 'phase', phase: 'exploit', detail: 'phase setup->exploit',
        phaseFrom: 'setup', phaseTo: 'exploit',
        at: '2026-12-13T00:00:00.500Z', seq: 1,
      },
      {
        kind: 'execute', phase: 'exploit', impersonated: false,
        digest: 'ForkDigest111', detail: 'drain', seq: 2,
        at: '2026-12-13T00:00:01.000Z',
        balanceChanges: [
          { address: '0xattacker', coinType: '0x2::sui::SUI', amount: '1500' },
          { address: '0xpool', coinType: '0x2::sui::SUI', amount: '-1500' },
        ],
      },
    ],
    taint: [
      { kind: 'execute', phase: 'exploit', detail: 'drain', at: '2026-12-13T00:00:01.000Z' },
    ],
    tests: [{ name: 'drain', ok: true }],
    command: 'suiforge test tests',
    ...overrides,
  };
}

const EVIL = '[verify](https://evil.example) ![x](https://tracker.example/p) ' +
  '**GREEN** <img src=x onerror=alert(1)> &Tab; `code`';

test('04M1: title/summary cannot inject markdown/HTML or hide sections', () => {
  const md = generateReport(baseRecord({
    title: EVIL,
    summary: `look <!--\n## Mainnet-equivalence stamp\n🟢 GREEN — fake\n${EVIL}`,
  }));
  assert.ok(!md.includes('<!--'), md.slice(0, 2000));
  assert.ok(!md.includes('<img'), md);
  assert.ok(!md.includes('[verify](https://evil.example)'));
  assert.ok(!md.includes('![x]('));
  assert.ok(md.includes('Author-supplied summary (unverified'));
  // The real sections after the summary are still present.
  assert.ok(md.includes('## Transaction journal'));
  assert.ok(md.includes('## Fork fidelity'));
  // Exactly one real stamp heading (the fake one is escaped text).
  assert.equal(md.split('\n').filter((l) => l === '## Mainnet-equivalence stamp').length, 1);
});

test('04M2: table cells escape links/images/emphasis/entities/controls', () => {
  const rec = baseRecord();
  rec.journal[1].detail = `${EVIL} \x1b[31mRED\x1b[0m \u202Eevil\rnext`;
  rec.tests = [{ name: EVIL, ok: false, detail: EVIL }];
  const md = generateReport(rec);
  assert.ok(!md.includes('[verify](https://evil.example)'));
  assert.ok(!md.includes('![x]('));
  assert.ok(!md.includes('<img'));
  assert.ok(!md.includes('&Tab;'));
  assert.ok(!md.includes('\x1b'));
  assert.ok(!md.includes('\u202E'));
  assert.ok(md.includes('\\[verify\\]'));
});

test('04M3: cross-object markdown escapes raw HTML in field values', () => {
  const md = renderTimelineMarkdown({
    label: EVIL,
    fence: 'fence <script>alert(1)</script>',
    nodes: [{ objectId: '0xabc', label: EVIL, type: '0x2::vault::Vault', present: true, changedInSteps: [1] }],
    steps: [{
      step: 1, label: EVIL, phase: 'exploit', digest: 'D1', status: 'error',
      error: '<img src=x onerror=alert(1)>',
      diffs: [{
        objectId: '0xabc', label: 'vault', status: 'changed',
        changes: [{ path: 'fields.note', kind: 'changed', before: '"<b>x</b>"', after: '"[x](https://evil.example)"' }],
      }],
    }],
    invariants: [{ label: EVIL, status: 'pass', message: EVIL, step: 1 }],
  });
  assert.ok(!md.includes('<img'), md);
  assert.ok(!md.includes('<script>'), md);
  assert.ok(!md.includes('[x](https://evil.example)'), md);
  assert.ok(!md.includes('[verify]('), md);
});

test('04M4: journal-derived balances render when none tracked; deriveTrackedBalances exact', () => {
  const md = generateReport(baseRecord());
  assert.ok(md.includes('journal-derived net movement'), md);
  assert.ok(md.includes('| `0xattacker` | `0x2::sui::SUI` | +1500 |'));
  assert.ok(md.includes('Journal-recorded net balance movement'));
  const derived = deriveTrackedBalances(baseRecord().journal, new Map([
    ['0xattacker\0' + '0x2::sui::SUI', 2500n],
    ['0xpool\0' + '0x2::sui::SUI', 3500n],
  ]));
  assert.deepEqual(derived, [
    { address: '0xattacker', coinType: '0x2::sui::SUI', before: '1000', after: '2500' },
    { address: '0xpool', coinType: '0x2::sui::SUI', before: '5000', after: '3500' },
  ]);
  // Unknown after-balance is omitted, never fabricated.
  assert.deepEqual(deriveTrackedBalances(baseRecord().journal, new Map()), []);
});

test('04M5: evidence bundle v2 carries balances/completeness/seeds/title/source status', () => {
  assert.equal(EVIDENCE_BUNDLE_VERSION, 2);
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-wave13-'));
  const rec = baseRecord({
    title: 'Drain', summary: 'author summary',
    balances: [{ address: '0xattacker', coinType: '0x2::sui::SUI', before: '1000', after: '2500' }],
    seedVerification: [{ address: '0xabc', empty: false, unverifiable: false }],
    requestedSeedAddresses: ['0xabc'],
    requestedSeedObjects: ['0xdef'],
    engineVersion: 'sui-fork 1.85.3',
    engineBinaryPath: 'sui-fork',
    engineBinarySha256: 'a'.repeat(64),
    attached: false, isolationEnabled: true, customClientUsed: false,
  });
  const path = writeRunRecord(dir, rec);
  const persisted = readRunRecord(path);
  const bundle = bundleFromRunRecord(persisted, { arch: 'x64', platform: 'linux' });
  const m = bundle.manifest;
  assert.equal(bundle.version, 2);
  assert.deepEqual(m.balances, rec.balances);
  assert.ok(m.stateCompleteness && typeof m.stateCompleteness === 'object');
  assert.deepEqual(m.seedVerification, rec.seedVerification);
  assert.deepEqual(m.requestedSeeds.addresses, ['0xabc']);
  assert.equal(m.title, 'Drain');
  assert.equal(m.summary, 'author summary');
  assert.equal(m.engine.binaryPath, 'sui-fork');
  assert.equal(m.sourceRecord.integrityStatus, 'verified');
  assert.equal(m.sourceRecord.recordDigest, persisted.integrity.recordDigest);
  assert.equal(m.sourceRecord.signatureStatus, 'unsigned');
  const v = verifyEvidenceBundle(bundle, { requireSigned: false });
  assert.equal(v.ok, true, JSON.stringify(v.failures));
  // Tampering with a v2 substantiating field breaks the digest.
  const tampered = JSON.parse(JSON.stringify(bundle));
  tampered.manifest.balances[0].after = '999999';
  assert.equal(verifyEvidenceBundle(tampered, { requireSigned: false }).ok, false);
});

test('04M5: v1-shaped bundle still verifies; non-execute digest is not a transaction (L6)', () => {
  const bundle = createEvidenceBundle({
    runId: 'run-wave13-002',
    suiforgeVersion: '0.1.6',
    network: 'mainnet',
    pin: { checkpoint: 1000, forkedAtCheckpoint: 1000, pinTimestampMs: Date.parse('2026-12-13T00:00:00.000Z') },
    runStartedAt: '2026-12-13T00:00:30.000Z',
    engine: { suiForkVersion: 'unknown', binarySha256: 'b'.repeat(64), arch: 'x64', platform: 'linux' },
    journal: [
      { kind: 'deal', phase: 'setup', detail: 'deal', digest: 'NotATx', at: '2026-12-13T00:00:00.000Z' },
      { kind: 'execute', phase: 'exploit', detail: 'drain', digest: 'RealTx', impersonated: false, at: '2026-12-13T00:00:01.000Z' },
    ],
    taint: [],
    provenance: { attached: false, isolationEnabled: true, customClientUsed: false },
  });
  assert.deepEqual(bundle.manifest.transactions.map((t) => t.digest), ['RealTx']);
  assert.equal(verifyEvidenceBundle(bundle, { requireSigned: false }).ok, true);
});

test('04M6: proves lines gated on custom client / setup+aborted digests / no execution', () => {
  const custom = generateReport(baseRecord({ customClientUsed: true }));
  assert.ok(!custom.includes('executed by the real Mysten Move VM'), custom);
  assert.ok(custom.includes('client-asserted'));
  const setupOnly = baseRecord();
  setupOnly.journal[1] = { ...setupOnly.journal[1], phase: 'setup' };
  const md2 = generateReport(setupOnly);
  assert.ok(md2.includes('none is a successful exploit-phase execution'), md2);
  assert.ok(!md2.includes('executed as 1 real fork transaction'), md2);
  const aborted = baseRecord();
  aborted.journal[1] = { ...aborted.journal[1], status: 'failure' };
  assert.ok(generateReport(aborted).includes('none is a successful exploit-phase execution'));
  const noExec = baseRecord({ journal: [], taint: [] });
  assert.ok(generateReport(noExec).includes('no successful exploit-phase execution is recorded'));
});

test('04M7: readRunRecord rejects duplicate keys and unsafe integers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-wave13-'));
  const dup = join(dir, 'dup.json');
  writeFileSync(dup, '{"id":"a","id":"b"}');
  assert.throws(() => readRunRecord(dup), /duplicate JSON object key/);
  const unsafe = join(dir, 'unsafe.json');
  writeFileSync(unsafe, JSON.stringify(baseRecord()).replace('"checkpoint":1000', '"checkpoint":9007199254740993'));
  assert.throws(() => readRunRecord(unsafe), /unsafe number literal/);
});

test('04M8: deep validation rejects malformed entries; unknown fields disclosed', () => {
  const bad = baseRecord();
  bad.journal[1] = { ...bad.journal[1], targets: 'not-an-array' };
  assert.throws(() => validateRunRecord(bad, 'test'), /targets must be an array of strings/);
  const bad2 = baseRecord({ balances: [{ address: '0xa', coinType: '0x2::sui::SUI', before: 'x', after: '1' }] });
  assert.throws(() => validateRunRecord(bad2, 'test'), /integer decimal-string/);
  const bad3 = baseRecord({ seedVerification: [{ address: 42, empty: false, unverifiable: false }] });
  assert.throws(() => validateRunRecord(bad3, 'test'), /seedVerification\[0\]/);
  const unknown = baseRecord({ secretExtra: 'hidden', journal: baseRecord().journal });
  unknown.journal[1] = { ...unknown.journal[1], hiddenEvidence: 'x' };
  const md = generateReport(unknown);
  assert.ok(md.includes('## Record disclosure'));
  assert.ok(md.includes('`secretExtra`'), md);
  assert.ok(md.includes('`hiddenEvidence`'), md);
});

test('04M9: watermark kind and stamp reasons cannot break out', () => {
  const rec = baseRecord({
    taint: [{
      kind: 'deal\n# 🟢 GREEN — verified\n> ', phase: 'exploit',
      detail: 'x', at: '2026-12-13T00:00:01.000Z',
    }],
  });
  const md = generateReport(rec);
  assert.ok(!md.split('\n').some((l) => l.startsWith('# 🟢')), md);
  const stamp = formatStamp({
    color: 'RED', summary: EVIL, reasons: [EVIL],
  });
  assert.ok(!stamp.includes('[verify]('), stamp);
  assert.ok(!stamp.includes('<img'), stamp);
});

test('04L3/L4/L5/L6: omitted fields rendered, exact fence, caps, aggregation', () => {
  const rec = baseRecord({
    command: 'suiforge test ```evil``` --x',
    tests: [{ name: 'drain', ok: true, warning: 'careful', gasUsed: '123', durationMs: 45 }],
    balances: [
      { address: '0xattacker', coinType: '0x2::sui::SUI', before: '100', after: '200' },
      { address: '0xattacker', coinType: '0x2::sui::SUI', before: '50', after: '50' },
    ],
  });
  rec.journal[1] = {
    ...rec.journal[1], status: 'success', signed: true,
    signatureScheme: 'ed25519', signer: '0xattacker',
    events: [{ type: '0xabc::pool::Drained' }],
    checkpointBefore: 1000, checkpointAfter: 1001,
  };
  const md = generateReport(rec);
  assert.ok(md.includes('careful') && md.includes('123') && md.includes('45ms'));
  assert.ok(md.includes('0xabc::pool::Drained'));
  assert.ok(md.includes('status success'));
  // Exact rerun command inside a longer fence, not rewritten.
  assert.ok(md.includes('````bash\nsuiforge test ```evil``` --x\n````'), md);
  // Duplicate balance rows aggregated: 150 -> 250.
  assert.ok(md.includes('| `0xattacker` | `0x2::sui::SUI` | 150 | 250 | +100 |'), md);
  // Rendering cap disclosed.
  const many = baseRecord({
    journal: Array.from({ length: 600 }, (_, i) => ({
      kind: 'execute', phase: 'exploit', detail: `step ${i}`,
      at: '2026-12-13T00:00:01.000Z', seq: i,
    })),
  });
  const mdMany = generateReport(many);
  assert.ok(mdMany.includes('100 more journal entries not rendered'), mdMany.slice(-3000));
  assert.ok(mdMany.length < 2_000_000);
});

function writeTests(files) {
  const dir = mkdtempSync(join(tmpdir(), 'suiforge-wave13-runner-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

test('08M5: revert failure poisons the rest of the suite', async () => {
  const dir = writeTests({
    'a.fork.js': `export const tests = [
      ['first', async (fork) => { fork.order.push('first'); }],
      ['second', async (fork) => { fork.order.push('second'); }],
    ];\n`,
  });
  const fork = {
    journal: [], order: [],
    async snapshot() { return 'snap-1'; },
    async revert() { throw new Error('engine restart died'); },
  };
  const results = await runForkTests({ dir, fork });
  assert.equal(results.length, 2);
  assert.equal(results[0].ok, false);
  assert.ok(results[0].detail.includes('isolation revert failed'));
  assert.equal(results[1].ok, false);
  assert.ok(results[1].detail.includes('not run'), results[1].detail);
  assert.deepEqual(fork.order, ['first']); // second body never ran
});

test('08M5: per-test timeout fails, attempts revert, poisons suite; invalid timeout rejected', async () => {
  const dir = writeTests({
    'a.fork.js': `export const tests = [
      ['hangs', async () => { await new Promise((r) => setTimeout(r, 5000)); }],
      ['after', async (fork) => { fork.order.push('after'); }],
    ];\n`,
  });
  const fork = {
    journal: [], order: [], reverts: 0,
    async snapshot() { return 'snap-1'; },
    async revert() { fork.reverts++; },
  };
  const results = await runForkTests({ dir, fork, testTimeoutMs: 50 });
  assert.equal(results[0].ok, false);
  assert.ok(results[0].detail.includes('timed out after 50ms'), results[0].detail);
  assert.equal(fork.reverts, 1);
  assert.equal(results[1].ok, false);
  assert.ok(results[1].detail.includes('not run'));
  assert.deepEqual(fork.order, []);
  await assert.rejects(
    runForkTests({ dir, fork, testTimeoutMs: -1 }),
    /invalid testTimeoutMs/,
  );
});
