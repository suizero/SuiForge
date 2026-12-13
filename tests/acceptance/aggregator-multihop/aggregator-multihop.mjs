// SuiForge Wave 12B Track 4 — Cetus aggregator MULTI-HOP route + EXIT-13 fence.
// BENIGN swaps only, locally forked Sui mainnet state, no mainnet submission.
// Claim discipline: exact state/execution at the pinned checkpoint only —
// not exact network, time, randomness, or economics. Only mainnet GREEN.
//
// Route discovery is live and never guessed: the official
// @cetusprotocol/aggregator-sdk findRouters(providers=[CETUS]) quote for
// SUI->BUCK is taken first; whatever pools/packages it returns are
// GraphQL-verified (pool object types, coin metadata, adapter/router
// entrypoint existence) and seeded by object ID before the fork boots.
// The script FAILS LOUD if the live route is not multi-hop (>=2 paths).
// A single-hop comparison (same SDK, includePools=[known SUI/USDC pool])
// executes on the same fork at the same pin.
//
// Exit-13 probes (after the swaps, same fork): stale AggregatorV2
// swap_b2a (expect clean abort 10, engine alive), a 513-command PTB,
// then SIGKILL of the engine pid and timed status/execute probes to
// audit what error surfaces (named vs silent vs hang). Mode "aged"
// boots the historical pin 354860000 and attempts the stale route.
//
// A ref'd keepalive interval runs for the whole script: Node exit 13 is
// "unsettled top-level await" (event loop drains while an await never
// settles; the engine child is unref'd by design). The keepalive makes
// any such hang loud instead of a silent exit 13. See README.
//
// Run (from repo root, engine pulled, dist built):
//   npm i && npm run build && node bin/suiforge engine pull
//   npm i --no-save @cetusprotocol/aggregator-sdk@1.7.6 bn.js
//   rm -rf tests/acceptance/aggregator-multihop/.suiforge-agg-multihop
//   node tests/acceptance/aggregator-multihop/aggregator-multihop.mjs
//   node tests/acceptance/aggregator-multihop/aggregator-multihop.mjs aged
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFork } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { Transaction } from '@mysten/sui/transactions';

const scrub = (s) => String(s).split(os.homedir()).join('<home>');
const log = (...a) => fs.writeSync(1, scrub(a.join(' ')) + '\n');
const MODE = process.argv[2] || 'multihop';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUI = '0x2::sui::SUI';
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
// Multi-hop target: BUCK (GraphQL coinMetadata-verified at runtime).
// Unrestricted CETUS SUI->BUCK quotes multi-hop (measured 3 hops
// SUI->USDC->USDB->BUCK); unrestricted SUI->USDC flips between direct
// and 3-hop with price, so BUCK is the stable natural multi-hop pair.
const BUCK = '0xce7ff77a83ea0cb6fd39bd8748e2ec89a3f41e8efdc3f4eb123e0ca37b184db2::buck::BUCK';
// Known single-hop Pool<USDC,SUI> from tests/acceptance/aggregator
// (GraphQL re-verified at runtime below, never trusted blind).
const SINGLE_POOL = '0x51e883ba7c0b566a26cbc8a94cd33eb0abd418a77cc1e60ad22fd9b1f29cd2ab';
const CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
const PARTNER = '0x639b5e433da31739e800cd085f356e64cae222966d0f1b11bd9dc76b322ff58b';
const STALE_AGG = '0x3a7fa58adcd7ff474ca0330c93068b139f5263c0cf9c64e702f5c4b17996ff10';
const WHALE = '0xc69be1643c03894535d653664282da5ef18ecce0c996c634d2cf012f0c66eb6f';
const AMOUNT = 1_000_000_000n; // 1 SUI per route
const keepalive = setInterval(() => {}, 1000); // anti exit-13 drain, see header

async function gql(query) {
  const r = await fetch('https://graphql.mainnet.sui.io/graphql', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const j = await r.json();
  if (j.errors) throw new Error('GraphQL errors: ' + JSON.stringify(j.errors).slice(0, 400));
  return j.data;
}
const norm = (t) => t.replace(/^0x0+/, '0x');
function fieldVal(f) {
  const k = f?.kind;
  if (!k) return undefined;
  if (k.oneofKind === 'stringValue') return k.stringValue;
  if (k.oneofKind === 'boolValue') return k.boolValue;
  if (k.oneofKind === 'numberValue') return k.numberValue;
  return undefined;
}
function swapEvents(r) {
  const evs = r.events?.events ?? r.events ?? [];
  return evs.filter((e) => String(e.eventType || '').endsWith('::pool::SwapEvent')).map((e) => {
    const fields = e.json?.kind?.structValue?.fields ?? {};
    const out = { eventType: e.eventType, packageId: e.packageId };
    for (const k of ['pool', 'atob', 'amount_in', 'amount_out', 'fee_amount', 'vault_a_amount', 'vault_b_amount'])
      if (fields[k]) out[k] = fieldVal(fields[k]);
    return out;
  });
}
function allEventTypes(r) {
  const evs = r.events?.events ?? r.events ?? [];
  return evs.map((e) => e.eventType);
}
const race = (p, ms, label) => Promise.race([
  p.then((v) => ({ label, outcome: 'resolved', value: v }), (e) => ({ label, outcome: 'rejected', error: scrub(String(e?.stack || e)).slice(0, 600) })),
  new Promise((res) => setTimeout(() => res({ label, outcome: `timeout-${ms}ms` }), ms)),
]);

let fork, exitCode = 0;
const results = { mode: MODE, startedAt: new Date().toISOString() };
try {
  // ---- fresh pin (or historical pin in aged mode) ----
  let pin, pinTs, epoch;
  if (MODE === 'aged') {
    pin = 354860000;
    const d = await gql(`{ checkpoint(sequenceNumber: ${pin}) { sequenceNumber timestamp epoch { epochId } } }`);
    pinTs = d.checkpoint.timestamp; epoch = d.checkpoint.epoch.epochId;
  } else {
    const latest = await gql('{ checkpoint { sequenceNumber timestamp epoch { epochId } } }');
    pin = latest.checkpoint.sequenceNumber - 100; // ~seconds old, archive-safe
    const d = await gql(`{ checkpoint(sequenceNumber: ${pin}) { sequenceNumber timestamp epoch { epochId } } }`);
    pinTs = d.checkpoint.timestamp; epoch = d.checkpoint.epoch.epochId;
    results.latestAtStart = latest.checkpoint;
  }
  results.pin = { checkpoint: pin, timestamp: pinTs, epoch };
  log('pin', String(pin), 'epoch', String(epoch), 'pinTs', pinTs, 'mode', MODE);

  // ---- live quotes (multi-hop unrestricted CETUS; single-hop pool-restricted) ----
  const { AggregatorClient } = await import('@cetusprotocol/aggregator-sdk');
  const BN = (await import('bn.js')).default;
  const client = new AggregatorClient({});
  const multi = await client.findRouters({ from: SUI, target: BUCK, amount: new BN(AMOUNT.toString()), byAmountIn: true, providers: ['CETUS'] });
  if (!multi) throw new Error('no multi-hop router quote');
  const single = await client.findRouters({ from: SUI, target: USDC, amount: new BN(AMOUNT.toString()), byAmountIn: true, providers: ['CETUS'], includePools: [SINGLE_POOL] });
  if (!single) throw new Error('no single-hop router quote');
  const quoteSummary = (r) => ({
    amountIn: r.amountIn?.toString(), amountOut: r.amountOut?.toString(),
    paths: r.paths.map((p) => ({ id: p.id, provider: p.provider, from: norm(p.from), target: norm(p.target), feeRate: p.feeRate, amountIn: p.amountIn, amountOut: p.amountOut, publishedAt: p.publishedAt })),
  });
  results.quotes = { multi: quoteSummary(multi), single: quoteSummary(single) };
  log('multi quote', JSON.stringify(results.quotes.multi));
  log('single quote', JSON.stringify(results.quotes.single));
  if (MODE !== 'aged' && multi.paths.length < 2)
    throw new Error(`live CETUS SUI->BUCK route is not multi-hop (${multi.paths.length} path(s)); fence not closable this run`);

  // ---- GraphQL verification: pools, coins, entrypoints (never guessed) ----
  const poolIds = [...new Set([...multi.paths.map((p) => p.id), ...single.paths.map((p) => p.id)])];
  const verified = { pools: {}, coins: {}, entrypoints: {} };
  for (const id of poolIds) {
    const d = await gql(`{ object(address: "${id}") { asMoveObject { contents { type { repr } json } } } }`);
    const repr = d.object?.asMoveObject?.contents?.type?.repr;
    const j = d.object?.asMoveObject?.contents?.json ?? {};
    if (!repr || !repr.includes('::pool::Pool<')) throw new Error(`pool ${id} GraphQL type unexpected: ${repr}`);
    verified.pools[id] = { type: repr, fee_rate: j.fee_rate, tick_spacing: j.tick_spacing, is_pause: j.is_pause };
    log('graphql pool', id, repr, 'fee_rate', String(j.fee_rate), 'tick_spacing', String(j.tick_spacing));
  }
  const coinTypes = [...new Set(multi.paths.flatMap((p) => [norm(p.from), norm(p.target)]))];
  for (const ct of coinTypes) {
    if (ct === SUI) { verified.coins[ct] = { symbol: 'SUI', decimals: 9 }; continue; }
    const d = await gql(`{ coinMetadata(coinType: "${ct}") { symbol name decimals } }`);
    if (!d.coinMetadata) throw new Error(`coinMetadata missing for ${ct}`);
    verified.coins[ct] = d.coinMetadata;
    log('graphql coin', ct, JSON.stringify(d.coinMetadata));
  }
  // Adapter + router packages come from the quote/PTB, verified by function lookup.
  const adapterPkgs = [...new Set(multi.paths.map((p) => p.publishedAt))];
  for (const pkg of adapterPkgs) {
    const d = await gql(`{ package(address: "${pkg}") { module(name: "cetus") { function(name: "swap") { name visibility } } } }`);
    const fn = d.package?.module?.function;
    if (!fn) throw new Error(`adapter ${pkg}::cetus::swap not found via GraphQL`);
    verified.entrypoints[`${pkg}::cetus::swap`] = fn;
    log('graphql entrypoint', `${pkg}::cetus::swap`, JSON.stringify(fn));
  }

  // ---- dry-build PTBs to discover every object input for seeding ----
  async function buildRouteTx(router, recipient) {
    const tx = new Transaction();
    const [coinIn] = tx.splitCoins(tx.gas, [AMOUNT]);
    const outCoin = await client.routerSwap({ router, inputCoin: coinIn, slippage: 0.05, txb: tx });
    tx.transferObjects([outCoin], recipient);
    return tx;
  }
  const dryMulti = await buildRouteTx(multi, WHALE);
  const drySingle = await buildRouteTx(single, WHALE);
  const objectInputs = (tx) => tx.getData().inputs
    .filter((i) => i.$kind === 'UnresolvedObject' || i.UnresolvedObject)
    .map((i) => (i.UnresolvedObject?.objectId ?? i.objectId));
  const moveCalls = (tx) => tx.getData().commands
    .filter((c) => c.$kind === 'MoveCall' || c.MoveCall)
    .map((c) => { const m = c.MoveCall ?? c; return `${m.package}::${m.module}::${m.function}`; });
  results.ptb = { multiMoveCalls: moveCalls(dryMulti), singleMoveCalls: moveCalls(drySingle) };
  log('multi PTB moveCalls', JSON.stringify(results.ptb.multiMoveCalls));
  log('single PTB moveCalls', JSON.stringify(results.ptb.singleMoveCalls));
  // Verify router entrypoints from the built PTB via GraphQL too.
  for (const mc of [...new Set(results.ptb.multiMoveCalls)]) {
    const [pkg, mod, fn] = mc.split('::');
    const d = await gql(`{ package(address: "${pkg}") { module(name: "${mod}") { function(name: "${fn}") { name visibility } } } }`);
    if (!d.package?.module?.function) throw new Error(`PTB entrypoint ${mc} not found via GraphQL`);
    verified.entrypoints[mc] = d.package.module.function;
    log('graphql entrypoint', mc, JSON.stringify(d.package.module.function));
  }
  results.graphqlVerified = verified;
  const seedObjects = [...new Set([...poolIds, CONFIG, PARTNER, '0x6',
    ...objectInputs(dryMulti), ...objectInputs(drySingle)])];
  results.seedObjects = seedObjects;
  log('seedObjects', JSON.stringify(seedObjects));

  // ---- fork at pin, object-ID seeding ----
  const port = MODE === 'aged' ? 19331 : 19329;
  fork = await createFork({
    checkpoint: pin, port,
    dataDir: path.join(HERE, `.suiforge-agg-${MODE}`, 'data'),
    whale: WHALE, seedAddresses: [WHALE], seedObjects,
  });
  const st = await fork.status();
  const pid = st.pid;
  results.forkStatus = st;
  log('fork status', JSON.stringify(st), 'engine pid', String(pid));

  fork.phase('setup');
  const trader = await fork.ephemeral(3_000_000_000n);
  log('trader', trader.address);
  const bal = async () => ({
    SUI: (await fork.balance(trader.address, SUI)).toString(),
    USDC: (await fork.balance(trader.address, USDC)).toString(),
    BUCK: (await fork.balance(trader.address, BUCK)).toString(),
  });
  results.balancesBefore = await bal();
  log('balances before', JSON.stringify(results.balancesBefore));

  fork.phase('exploit');
  async function executeRoute(label, router) {
    const tx = await buildRouteTx(router, trader.address);
    const t0 = Date.now();
    const r = await trader.execute(tx, { minGasCoinTotal: AMOUNT + 100_000_000n });
    const rec = {
      label, digest: r.digest, elapsedMs: Date.now() - t0,
      effects: r.effects?.status ?? r.effects,
      balanceChanges: r.balanceChanges, swapEvents: swapEvents(r),
      eventTypes: allEventTypes(r), balancesAfter: await bal(),
    };
    log(label, 'digest', r.digest, 'elapsedMs', String(rec.elapsedMs));
    log(label, 'swapEvents', JSON.stringify(rec.swapEvents));
    log(label, 'balanceChanges', JSON.stringify(rec.balanceChanges));
    log(label, 'eventTypes', JSON.stringify(rec.eventTypes));
    log(label, 'balancesAfter', JSON.stringify(rec.balancesAfter));
    return rec;
  }

  if (MODE === 'aged') {
    // Aged-pin reproduction attempt: stale route only, record whatever happens.
    results.agedStaleAttempt = await race((async () => {
      const tx = new Transaction();
      const [coinIn] = tx.splitCoins(tx.gas, [100_000_000n]);
      const [out] = tx.moveCall({
        target: `${STALE_AGG}::cetus::swap_b2a`, typeArguments: [USDC, SUI],
        arguments: [tx.object(CONFIG), tx.object(SINGLE_POOL), tx.object(PARTNER), coinIn, tx.object('0x6')],
      });
      tx.transferObjects([out], trader.address);
      const r = await trader.execute(tx, { minGasCoinTotal: 200_000_000n });
      return { digest: r.digest, effects: r.effects?.status ?? r.effects };
    })(), 60_000, 'aged-stale-swap_b2a');
    log('aged stale attempt', JSON.stringify(results.agedStaleAttempt));
    const rec = await race(fork.status(), 15_000, 'aged-recovery-status');
    results.agedRecovery = rec;
    log('aged recovery status', JSON.stringify(rec));
  } else {
    results.multiExec = await executeRoute('MULTI', multi);
    results.singleExec = await executeRoute('SINGLE', single);
    const outOf = (rec, ct) => BigInt(rec.balanceChanges.find((b) => norm(b.coinType) === ct).amount);
    const multiOut = outOf(results.multiExec, BUCK), singleOut = outOf(results.singleExec, USDC);
    // Hop-1 of the multi route vs the single-hop execution: same first
    // pool in the measured route; sequential execution moves price
    // slightly, stated in README. Per-hop quote-vs-executed is exact.
    const hop1 = results.multiExec.swapEvents[0];
    results.comparison = {
      amountInMist: AMOUNT.toString(),
      multiOutBuckBase: multiOut.toString(), multiQuoteOutBuckBase: results.quotes.multi.amountOut,
      multiExecVsQuoteBps: Number(((multiOut - BigInt(results.quotes.multi.amountOut)) * 10000n) / BigInt(results.quotes.multi.amountOut)),
      singleOutMicroUsdc: singleOut.toString(), singleQuoteOutMicroUsdc: results.quotes.single.amountOut,
      singleExecVsQuoteBps: Number(((singleOut - BigInt(results.quotes.single.amountOut)) * 10000n) / BigInt(results.quotes.single.amountOut)),
      multiHop1AmountIn: hop1?.amount_in, multiHop1AmountOut: hop1?.amount_out,
      multiHops: multi.paths.length, singleHops: single.paths.length,
    };
    log('comparison', JSON.stringify(results.comparison));
    if (results.multiExec.swapEvents.length !== multi.paths.length)
      throw new Error(`multi SwapEvent count ${results.multiExec.swapEvents.length} != hops ${multi.paths.length}`);

    // ---- exit-13 probe 1: stale package route, engine must stay alive ----
    const stale = await race((async () => {
      const tx = new Transaction();
      const [coinIn] = tx.splitCoins(tx.gas, [100_000_000n]);
      const [out] = tx.moveCall({
        target: `${STALE_AGG}::cetus::swap_b2a`, typeArguments: [USDC, SUI],
        arguments: [tx.object(CONFIG), tx.object(SINGLE_POOL), tx.object(PARTNER), coinIn, tx.object('0x6')],
      });
      tx.transferObjects([out], trader.address);
      const r = await trader.execute(tx, { minGasCoinTotal: 200_000_000n });
      return { digest: r.digest, effects: r.effects?.status ?? r.effects };
    })(), 60_000, 'stale-swap_b2a');
    results.staleProbe = stale;
    log('stale probe', JSON.stringify(stale));
    const rec1 = await race(fork.status(), 15_000, 'post-stale-status');
    results.postStaleStatus = rec1;
    log('post-stale status (same pid expected)', JSON.stringify(rec1));

    // ---- exit-13 probe 2: large PTB (513 commands), benign split/merge ----
    const large = await race((async () => {
      const tx = new Transaction();
      const coins = [];
      for (let i = 0; i < 512; i++) coins.push(tx.splitCoins(tx.gas, [1000n])[0]);
      tx.mergeCoins(tx.gas, coins);
      const r = await trader.execute(tx, { minGasCoinTotal: 100_000_000n });
      return { digest: r.digest, effects: r.effects?.status ?? r.effects, balanceChanges: r.balanceChanges };
    })(), 90_000, 'large-ptb-513');
    results.largePtbProbe = large;
    log('large PTB probe', JSON.stringify(large).slice(0, 800));
    const rec2 = await race(fork.status(), 15_000, 'post-large-status');
    results.postLargeStatus = rec2;
    log('post-large status', JSON.stringify(rec2));

    // ---- stamp before the kill probe (kill is an audit, not part of proof) ----
    results.taint = fork.taint;
    const stamp = computeStamp(fork.taint, {
      pinnedAt: pinTs, now: Date.now(), journal: fork.journal,
      forkedAtCheckpoint: pin, pinnedCheckpoint: pin, requestedCheckpoint: pin,
      network: 'mainnet',
    });
    results.stamp = stamp;
    log('STAMP', formatStamp(stamp));
    log('stamp detail', JSON.stringify(stamp));

    // ---- exit-13 probe 3: SIGKILL engine, audit error surfacing ----
    log('killing engine pid', String(pid), 'SIGKILL (surfacing audit)');
    process.kill(pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    const tStatus = Date.now();
    const killStatus = await race(fork.status(), 20_000, 'post-kill-status');
    killStatus.elapsedMs = Date.now() - tStatus;
    results.postKillStatus = killStatus;
    log('post-kill status', JSON.stringify(killStatus).slice(0, 900));
    const tExec = Date.now();
    const killExec = await race((async () => {
      const tx = new Transaction();
      const [c] = tx.splitCoins(tx.gas, [1000n]);
      tx.transferObjects([c], trader.address);
      const r = await trader.execute(tx, { minGasCoinTotal: 10_000_000n });
      return { digest: r.digest };
    })(), 30_000, 'post-kill-execute');
    killExec.elapsedMs = Date.now() - tExec;
    results.postKillExecute = killExec;
    log('post-kill execute', JSON.stringify(killExec).slice(0, 900));
  }

  results.verdict = MODE === 'aged' ? 'AGED-PROBE-DONE' : 'PASS';
  log('RESULT', results.verdict, 'mode=' + MODE);
} catch (e) {
  exitCode = 2;
  results.verdict = 'FAIL';
  results.error = scrub(String(e?.stack || e)).slice(0, 1500);
  log('ERROR', results.error);
  if (fork) {
    const rec = await race(fork.status(), 10_000, 'error-recovery-status');
    results.errorRecovery = rec;
    log('error recovery status', JSON.stringify(rec).slice(0, 600));
  }
  log('RESULT FAIL mode=' + MODE);
} finally {
  if (fork) {
    const c = await race(fork.close().then(() => 'closed'), 10_000, 'fork-close');
    log('fork close', JSON.stringify(c).slice(0, 400));
  }
  results.finishedAt = new Date().toISOString();
  results.exitCode = exitCode;
  const outName = MODE === 'aged' ? 'results-aged.json' : 'results.json';
  fs.writeFileSync(path.join(HERE, outName), JSON.stringify(results, null, 2) + '\n');
  log('wrote', outName);
  clearInterval(keepalive);
  process.exit(exitCode);
}
