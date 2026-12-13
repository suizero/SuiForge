// Release/packaging consistency: version, docs, tarball allowlist and
// CI guards must agree, so the 0.1.4-class defect (tarball without
// README, stale version claims) fails tests instead of shipping.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

test('version agrees everywhere it is pinned', () => {
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.match(read('src/cli/main.ts'), new RegExp(`export const VERSION = '${pkg.version.replaceAll('.', '\\.')}'`));
  assert.ok(read('docs/index.md').includes(`SuiForge ${pkg.version} is the current release line`));
  assert.ok(read('docs/cli-reference.md').includes(`\`suiforge\` ${pkg.version}`));
  const changelog = read('CHANGELOG.md');
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1]);
  // [Unreleased] is folded away at release time; when present it leads.
  const releases = headings.filter((h) => h !== 'Unreleased');
  assert.ok(headings[0] === 'Unreleased' || headings[0] === pkg.version);
  assert.equal(releases[0], pkg.version, 'newest changelog release is the package version');
});

test('description is one short sentence; engines and dep pin are current', () => {
  assert.ok(pkg.description.length <= 200, `description ${pkg.description.length} chars`);
  assert.equal(pkg.engines.node, '>=22');
  assert.match(pkg.dependencies['@mysten/sui'], /^\d+\.\d+\.\d+$/, 'exact pin, no range');
  for (const rel of ['README.md', 'docs/sdk-reference.md', 'docs/architecture.md', 'docs/index.md']) {
    assert.ok(!read(rel).includes('1.45.2'), `${rel} still claims @mysten/sui 1.45.2`);
    assert.ok(!/Node(\.js)? (≥|>=) ?20\b/.test(read(rel)), `${rel} still claims Node >=20`);
  }
  assert.ok(read('README.md').includes(pkg.dependencies['@mysten/sui']));
  assert.ok(!/Node\.js ≥ 20|CI runs Node 20/.test(read('CONTRIBUTING.md')));
  assert.ok(!read('src/cli/main.ts').includes('Node >=20'), 'doctor still claims Node >=20 floor');
});

test('README links are absolute (npm rendering) and tables are complete', () => {
  const readme = read('README.md');
  assert.ok(!/\]\((docs|examples|templates)\//.test(readme), 'relative doc/example link in README');
  assert.ok(!/\]\((LICENSE|CHANGELOG\.md|CONTRIBUTING\.md|SECURITY\.md|NOTICE\.md|CODE_OF_CONDUCT\.md)\)/.test(readme));
  assert.match(readme, /\| `verify <bundle\.json>` \|/);
  assert.match(readme, /\| `suiforge\/exploit` \|/);
  assert.match(readme, /\| `suiforge\/evidence` \|/);
  const index = read('docs/index.md');
  assert.ok(index.includes('/exploit') && index.includes('/evidence'));
  assert.match(read('docs/cli-reference.md'), /### `suiforge verify/);
});

test('files allowlist is explicit, exists, and excludes internal wave docs', () => {
  for (const entry of pkg.files) {
    assert.ok(!entry.endsWith('/'), `directory entry ${entry} ships whatever is on disk`);
    if (entry !== 'dist') {
      assert.ok(existsSync(new URL(`../${entry}`, import.meta.url)), `files entry missing: ${entry}`);
    }
  }
  for (const required of ['README.md', 'LICENSE', 'bin/suiforge']) {
    assert.ok(pkg.files.includes(required), `files missing ${required}`);
  }
  assert.ok(!pkg.files.some((f) => f.includes('wave11-') && f.startsWith('docs/')),
    'internal wave11 docs must not ship in the tarball');
  assert.match(pkg.scripts.build, /rmSync\('dist'/, 'build must clean dist first (no stale modules)');
});

test('CI actions are SHA-pinned and packaging guards are present', () => {
  const ci = read('.github/workflows/ci.yml');
  const action = read('.github/actions/install-sui-cli/action.yml');
  for (const [name, text] of [['ci.yml', ci], ['install-sui-cli', action]]) {
    for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
      if (m[1].startsWith('./')) continue;
      assert.match(m[1], /@[0-9a-f]{40}$/, `${name}: action not SHA-pinned: ${m[1]}`);
    }
  }
  assert.ok(ci.includes('package/README.md') && ci.includes('package/LICENSE'),
    'positive tarball assertions present');
  assert.ok(ci.includes('VERSION DRIFT'), '--version == package.json assertion present');
  assert.ok(ci.includes("from 'suiforge/exploit'") && ci.includes("from 'suiforge/evidence'"),
    'consumer typecheck covers exploit/evidence');
  assert.ok(ci.includes('--experimental-test-coverage'), 'coverage step present');
  assert.ok(ci.includes('macos-latest') && ci.includes('windows-latest'), 'OS matrix present');
  assert.ok(ci.includes('schedule:'), 'scheduled e2e present');
  assert.ok(!ci.includes('npx --yes publint'), 'publint must come from the lockfile, not npx fetch');
  const release = read('.github/workflows/release.yml');
  assert.ok(release.includes('--provenance') && release.includes('id-token: write'));
  assert.ok(!('provenance' in (pkg.publishConfig ?? {})), 'no local provenance flag');
});

test('cli deps loaders resolve to the real modules', async () => {
  const deps = await import('../dist/cli/deps.js');
  const engine = await deps.loadEngine();
  assert.equal(typeof engine.Engine, 'function');
  assert.ok(engine.ENGINE_PIN?.tag, 'engine pin present');
  const sdk = await deps.loadSdk();
  assert.equal(typeof sdk.createFork, 'function');
  const report = await deps.loadReport();
  assert.equal(typeof report.generateReport, 'function');
  const runner = await deps.loadRunner();
  assert.equal(typeof runner.runForkTests, 'function');
  const stamp = await deps.loadStamp();
  assert.equal(typeof stamp.computeStamp, 'function');
  const move = await deps.loadMove();
  assert.equal(typeof move.findSuiBinary, 'function');
});

test('exploit/evidence barrels export their headline surface', async () => {
  const exploit = await import('../dist/exploit/index.js');
  for (const name of ['findLiquidationBoundary', 'validateFlashLoanSteps', 'runScenario', 'applyManipulationRecord']) {
    assert.equal(typeof exploit[name], 'function', `suiforge/exploit missing ${name}`);
  }
  const evidence = await import('../dist/evidence/index.js');
  for (const name of ['deriveEvidenceStamp', 'verifyEvidenceBundleText']) {
    assert.equal(typeof evidence[name], 'function', `suiforge/evidence missing ${name}`);
  }
});
