// SuiForge Wave 12B Track 1 — Scallop BORROW SUCCESS fence closure.
// By SuiZero. Product: SuiForge.
//
// Executes against locally forked Sui mainnet state at a fresh pinned
// checkpoint. Exact state, exact execution — not exact network, time,
// randomness, or economics. Only mainnet can stamp GREEN; manufactured
// setup (ephemeral + whale deal) caps the stamp at YELLOW. Labels alone
// never GREEN. Fork digests are fork-local artifacts, not mainnet ids.
//
// Fence being closed: tests/acceptance/scallop (pin 354859942) proved
// deposit/withdraw but borrow aborted 1025 in price::get_price — the
// xOracle price frozen at the pin was stale vs the pin Clock, and no
// oracle refresh was attempted.
//
// Refresh prologue identified from a real recent mainnet Scallop borrow
// tx DQg49T8VhVmyT4Ug1Z3fdJFE1UmYtwjBA32hxDx6Knw8 (SUCCESS, checkpoint
// 355269165, 2026-12-12T20:24:27.989Z, Sui GraphQL transactionJson;
// see graphql-verification.txt). That tx first updates Pyth
// PriceInfoObjects from a signed VAA (wormhole vaa::parse_and_verify +
// pyth::create_authenticated_price_infos_using_accumulator +
// pyth::update_single_price_feed, fee split 0), then per asset:
//   x_oracle::price_update_request<T>(xOracle)
//   rule::set_price_as_primary<T>(request, pythState, priceInfoObject,
//                                 pythRegistry, clock)
//   x_oracle::confirm_price_update_request<T>(xOracle, request, clock)
// for USDC, SUI, USDSUI, SCA_SUI, then borrow::borrow<USDC>(...,
// 1_100_000, xOracle, clock).
//
// On the fork the Clock freezes at pin time and the seeded Pyth
// PriceInfoObjects are fresh at the pin (kept current by other
// protocols), so the permissionless xOracle leg above — the same three
// calls, same objects, for SUI + USDC — re-stamps xOracle from Pyth
// state at the pin without needing a live VAA. The control leg omits
// the prologue and must abort 1025 (stale xOracle), exactly as the
// original fence recorded.
//
// IDs GraphQL-verified 2026-12-13 (graphql-verification.txt), never
// guessed: protocol pkg, Version, Market, CoinDecimalsRegistry,
// XOracle, Pyth State, PythRegistry, Pyth PriceInfoObjects (SUI/USDC),
// x_oracle/rule package ids from the real borrow tx commands, and
// repay/withdraw_collateral signatures from the protocol package.
//
// Run: PIN=<fresh checkpoint> SUIFORGE_ENGINE=/path/to/sui-fork \
//        node scallop-borrow.mjs   (writes results.json)
import { writeFileSync } from 'node:fs';
import { Transaction } from '@mysten/sui/transactions';
import { createFork, selectCoinObjects, fetchObjects, objectContentBytes, contentUidOffset } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';

const PKG = '0x560a9732944dbed51a46036558e452431c25392765e7e3da02506bc6a226c825';
const XORACLE_PKG = '0xbf926dd6ecdd3bb5231659b739e20cf864dc12f13c5b4c8b939d00fa70350b3a';
const RULE_PKG = '0x71fddacc6ecf164bd8f6c081092beeef20945c5da2c74e0b9f3e1d3c7003fadd';
const VERSION = '0x07871c4b3c847a0f674510d4978d5cf6f960452795e8ff6f189fd2088a3f6ac7';
const MARKET = '0xa757975255146dc9686aa823b7838b507f315d704f428cbadad2f4ea061939d9';
const REGISTRY = '0x200abe9bf19751cc566ae35aa58e2b7e4ff688fc1130f8d8909ea09bc137d668';
const XORACLE = '0x93d5bf0936b71eb27255941e532fac33b5a5c7759e377b4923af0a1359ad494f';
const PYTH_STATE = '0x03719fae774ddab3cfcaa53bbc046f0cbe21410019b6280811bf3f9f4b05839d';
const PYTH_REGISTRY = '0xdf5a879c4a572c7a143839c019ca114eaaf696426b6c95a052b865c06f12e279';
const PYTH_SUI = '0x89b2add829cb6fcd017153fff428bc9faec4d06d643ecfc435af5b55a9e987f0';
const PYTH_USDC = '0x6ddfc6f9921e55998cbc2e68f78eba897981d79ac17f66c5277bc38954a2a3f8';
const WHALE = '0x3da9008becbe94a0e1e2971066bbb112c056ae0d48024a6be1f93340d68c0494';
const SUI = '0x2::sui::SUI';
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const ONE = 1_000_000_000n;
const COLLATERAL = 10n * ONE;      // deposit exactly 10 SUI collateral
const BORROW = 1_000_000n;         // borrow exactly 1 USDC (6 dp)
// Cetus SUI/USDC pool — only to source the exact USDC borrow-fee
// top-up for repay (borrow proceeds are net of fee; debt is the full
// requested amount). IDs/pattern from tests/acceptance/navi-oracle-
// prologue/common.mjs (proven there), re-used verbatim.
const CETUS = {
  pkg: '0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd',
  pool: '0x51e883ba7c0b566a26cbc8a94cd33eb0abd418a77cc1e60ad22fd9b1f29cd2ab',
  config: '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f',
  partner: '0x639b5e433da31739e800cd085f356e64cae222966d0f1b11bd9dc76b322ff58b',
};
const SEED_OBJECTS = [VERSION, MARKET, REGISTRY, XORACLE, PYTH_STATE,
  PYTH_REGISTRY, PYTH_SUI, PYTH_USDC, CETUS.pool, CETUS.config,
  CETUS.partner, '0x6'];

function cetusSwapSuiToUsdcTx(amountMist, recipient, sqrtPriceLimit) {
  const tx = new Transaction();
  const [usdcBalOut, suiBalOut, receipt] = tx.moveCall({
    target: `${CETUS.pkg}::pool::flash_swap`, typeArguments: [USDC, SUI],
    arguments: [tx.object(CETUS.config), tx.object(CETUS.pool), tx.pure.bool(false),
      tx.pure.bool(true), tx.pure.u64(amountMist), tx.pure.u128(sqrtPriceLimit), tx.object('0x6')],
  });
  const [suiIn] = tx.splitCoins(tx.gas, [amountMist]);
  const [suiBalanceIn] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [SUI], arguments: [suiIn] });
  const [zeroUsdc] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC], arguments: [] });
  tx.moveCall({ target: `${CETUS.pkg}::pool::repay_flash_swap`, typeArguments: [USDC, SUI],
    arguments: [tx.object(CETUS.config), tx.object(CETUS.pool), zeroUsdc, suiBalanceIn, receipt] });
  const [usdcCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC], arguments: [usdcBalOut] });
  const [suiRem] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [SUI], arguments: [suiBalOut] });
  tx.transferObjects([usdcCoin, suiRem], recipient);
  return tx;
}

// Permissionless xOracle refresh for one asset: the exact 3-call leg
// from the real mainnet borrow tx (commands 6-8 USDC / 9-11 SUI).
function refreshAsset(tx, coinType, priceInfoObject) {
  const [request] = tx.moveCall({
    target: `${XORACLE_PKG}::x_oracle::price_update_request`,
    typeArguments: [coinType],
    arguments: [tx.object(XORACLE)],
  });
  tx.moveCall({
    target: `${RULE_PKG}::rule::set_price_as_primary`,
    typeArguments: [coinType],
    arguments: [request, tx.object(PYTH_STATE), tx.object(priceInfoObject),
      tx.object(PYTH_REGISTRY), tx.object('0x6')],
  });
  tx.moveCall({
    target: `${XORACLE_PKG}::x_oracle::confirm_price_update_request`,
    typeArguments: [coinType],
    arguments: [tx.object(XORACLE), request, tx.object('0x6')],
  });
}
function oraclePrologue(tx) {
  refreshAsset(tx, SUI, PYTH_SUI);
  refreshAsset(tx, USDC, PYTH_USDC);
}

// open_obligation -> deposit_collateral<SUI> -> borrow<USDC> ->
// return_obligation; obligation key + borrowed coin to the user.
function borrowTx(user, { refresh }) {
  const tx = new Transaction();
  if (refresh) oraclePrologue(tx);
  const [obligation, obligationKey, hotPotato] = tx.moveCall({
    target: `${PKG}::open_obligation::open_obligation`,
    arguments: [tx.object(VERSION)],
  });
  const [coll] = tx.splitCoins(tx.gas, [COLLATERAL]);
  tx.moveCall({
    target: `${PKG}::deposit_collateral::deposit_collateral`,
    typeArguments: [SUI],
    arguments: [tx.object(VERSION), obligation, tx.object(MARKET), coll],
  });
  const [borrowed] = tx.moveCall({
    target: `${PKG}::borrow::borrow`,
    typeArguments: [USDC],
    arguments: [tx.object(VERSION), obligation, obligationKey,
      tx.object(MARKET), tx.object(REGISTRY), tx.pure.u64(BORROW),
      tx.object(XORACLE), tx.object('0x6')],
  });
  tx.moveCall({
    target: `${PKG}::open_obligation::return_obligation`,
    arguments: [tx.object(VERSION), obligation, hotPotato],
  });
  tx.transferObjects([obligationKey, borrowed], user);
  return tx;
}

const norm = (t) => String(t).replace(/^0x0+/, '0x');
function deltaFor(res, addr, coinType) {
  let s = 0n;
  for (const c of res?.balanceChanges ?? []) {
    const owner = c.address ?? c.owner?.AddressOwner ?? c.owner?.address;
    if (owner?.toLowerCase() === addr.toLowerCase() &&
        norm(c.coinType) === norm(coinType)) s += BigInt(c.amount);
  }
  return s;
}
function eventTypes(res) {
  const evs = res?.events?.events ?? res?.events ?? [];
  return (Array.isArray(evs) ? evs : []).map((e) => e.eventType ?? e.type ?? '?');
}
function gasOf(res) {
  const g = res?.effects?.gasUsed;
  return g ? BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate) : null;
}
function abortInfo(e) {
  return {
    digest: e?.digest ?? e?.result?.digest,
    abortCode: e?.abortCode !== undefined ? String(e.abortCode) : undefined,
    description: e?.description,
    message: String(e?.message ?? e).slice(0, 600),
  };
}
function assertEq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: ${actual} != ${expected}`);
  console.log(`assert ${label} == ${expected} OK`);
}

async function freshPin() {
  if (process.env.PIN) return Number(process.env.PIN);
  const r = await fetch('https://graphql.mainnet.sui.io/graphql', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ checkpoint { sequenceNumber } }' }),
  });
  const j = await r.json();
  return j.data.checkpoint.sequenceNumber;
}

const PIN = await freshPin();
const results = { pin: PIN, collateralMist: String(COLLATERAL),
  borrowUsdc: String(BORROW), attempts: [] };
async function attempt(label, fn, describe) {
  try {
    const r = await fn();
    const row = { label, ok: true, digest: r.digest,
      gas: gasOf(r)?.toString(),
      events: eventTypes(r).map((e) => e.split('::').slice(-2).join('::')),
      ...(describe ? describe(r) : {}) };
    results.attempts.push(row);
    console.log(label, 'SUCCESS', JSON.stringify(row).slice(0, 700));
    return r;
  } catch (e) {
    const row = { label, ok: false, ...abortInfo(e) };
    results.attempts.push(row);
    console.log(label, 'ABORT', JSON.stringify(row).slice(0, 700));
    return null;
  }
}

const fork = await createFork({
  network: 'mainnet', checkpoint: PIN,
  port: Number(process.env.PORT ?? 19321),
  dataDir: process.env.DATA_DIR ?? '.data-scallop-borrow',
  seedAddresses: [WHALE], seedObjects: SEED_OBJECTS,
  whale: WHALE, binaryPath: process.env.SUIFORGE_ENGINE,
});
try {
  const status = await fork.status();
  console.log('fork status:', JSON.stringify(status));
  results.status = status;
  if (status.forkedAtCheckpoint !== PIN) {
    throw new Error(`pin mismatch ${status.forkedAtCheckpoint} != ${PIN}`);
  }

  fork.phase('setup');
  const user = await fork.ephemeral();
  await fork.deal(user.address, 15n * ONE);
  const funded = await fork.balance(user.address, SUI);
  console.log('user', user.address, 'funded', funded.toString(), 'MIST');
  results.user = user.address;
  results.fundedMist = String(funded);

  fork.phase('exploit');
  const BASE = await fork.snapshot();

  // ---- Control: identical borrow PTB WITHOUT the oracle prologue.
  // xOracle prices frozen at the pin are stale vs the pin Clock:
  // expect abort 1025 in price::get_price (the original fence).
  const control = await attempt(
    'CONTROL borrow 1 USDC without oracle refresh (expect abort 1025)',
    () => user.execute(borrowTx(user.address, { refresh: false })));
  results.controlAborted1025 =
    !control && results.attempts.at(-1).abortCode === '1025';
  await fork.revert(BASE);
  fork.phase('exploit');
  assertEq(await fork.balance(user.address, SUI), funded,
    'SUI balance restored after control revert');
  assertEq(await fork.balance(user.address, USDC), 0n,
    'USDC balance zero after control revert');

  // ---- Main: refresh prologue + deposit 10 SUI collateral + borrow
  // exactly 1 USDC, single PTB (same shape as the real mainnet tx).
  const suiBefore = await fork.balance(user.address, SUI);
  const borrowRes = await attempt(
    'borrow 1 USDC with xOracle refresh prologue (SUI+USDC)',
    () => user.execute(borrowTx(user.address, { refresh: true })),
    (r) => ({
      suiDelta: String(deltaFor(r, user.address, SUI)),
      usdcDelta: String(deltaFor(r, user.address, USDC)),
    }));
  if (!borrowRes) throw new Error('borrow with refresh prologue failed — fence stands');
  const usdcBorrowed = deltaFor(borrowRes, user.address, USDC);
  const suiBorrowDelta = deltaFor(borrowRes, user.address, SUI);
  const borrowGas = gasOf(borrowRes);
  console.log(`borrowed USDC delta=${usdcBorrowed} SUI delta=${suiBorrowDelta} gas=${borrowGas}`);
  console.log('borrow balanceChanges', JSON.stringify(borrowRes.balanceChanges).slice(0, 900));
  assertEq(suiBorrowDelta, -(COLLATERAL + borrowGas),
    'SUI delta = -(collateral + gas) exact');
  const suiAfterBorrow = await fork.balance(user.address, SUI);
  const usdcAfterBorrow = await fork.balance(user.address, USDC);
  assertEq(suiAfterBorrow, suiBefore + suiBorrowDelta, 'SUI balance after borrow');
  assertEq(usdcAfterBorrow, usdcBorrowed, 'USDC balance after borrow');
  results.borrowedUsdcDelta = String(usdcBorrowed);
  results.borrowFeeUsdc = String(BORROW - usdcBorrowed);

  // Obligation + key ids from the borrow tx effects (fork-local).
  const changed = borrowRes.effects?.changedObjects ?? [];
  console.log('changedObjects', JSON.stringify(changed, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 1200));
  const obligationId = changed.find((c) =>
    String(c.objectType).includes('::obligation::Obligation') &&
    !String(c.objectType).includes('ObligationKey'))?.objectId;
  const keyId = changed.find((c) =>
    String(c.objectType).includes('ObligationKey'))?.objectId;
  console.log('obligation', obligationId, 'key', keyId);
  if (!obligationId || !keyId) throw new Error('obligation/key not in changedObjects');
  results.obligation = obligationId;
  results.obligationKey = keyId;

  // ---- Source the borrow-fee top-up: proceeds were net of fee
  // (997001 of 1000000 in the first run = 2999 fee), debt is the
  // full requested 1_000_000. Swap 2 SUI -> USDC on Cetus, merge,
  // split exactly BORROW, repay that exact coin; leftover USDC
  // (swap proceeds - fee) stays with the user and is asserted exact.
  const { objects } = await fetchObjects(fork, [CETUS.pool]);
  const poolBytes = await objectContentBytes(objects.get(CETUS.pool));
  const uidOff = contentUidOffset(poolBytes, CETUS.pool);
  const dv = new DataView(poolBytes.buffer, poolBytes.byteOffset + uidOff + 32);
  const sqrt = dv.getBigUint64(44, true) + (dv.getBigUint64(52, true) << 64n);
  const swapRes = await attempt('Cetus swap 2 SUI -> USDC (repay fee top-up)',
    () => user.execute(cetusSwapSuiToUsdcTx(2n * ONE, user.address, sqrt * 2n)),
    (r) => ({
      suiDelta: String(deltaFor(r, user.address, SUI)),
      usdcDelta: String(deltaFor(r, user.address, USDC)),
    }));
  if (!swapRes) throw new Error('Cetus top-up swap failed');
  const swapUsdc = deltaFor(swapRes, user.address, USDC);
  console.log(`swap USDC out=${swapUsdc}`);
  if (swapUsdc <= BORROW - usdcBorrowed) throw new Error('swap proceeds do not cover borrow fee');
  results.swapUsdcOut = String(swapUsdc);
  assertEq(await fork.balance(user.address, USDC), usdcBorrowed + swapUsdc,
    'USDC balance after swap');

  // ---- Repay exactly BORROW (requested principal) into
  // repay<USDC>(version, obligation, market, coin, clock). Clock is
  // frozen at the pin, so no interest accrues borrow -> repay.
  const usdcCoins = await selectCoinObjects(fork, user.address, USDC);
  console.log('USDC coin objects', JSON.stringify(usdcCoins,
    (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 500));
  const repayTx = new Transaction();
  oraclePrologue(repayTx);
  let merged = repayTx.object(usdcCoins[0].objectId);
  if (usdcCoins.length > 1) {
    repayTx.mergeCoins(merged,
      usdcCoins.slice(1).map((c) => repayTx.object(c.objectId)));
  }
  const [exactRepay] = repayTx.splitCoins(merged, [BORROW]);
  repayTx.moveCall({
    target: `${PKG}::repay::repay`,
    typeArguments: [USDC],
    arguments: [repayTx.object(VERSION), repayTx.object(obligationId),
      repayTx.object(MARKET), exactRepay, repayTx.object('0x6')],
  });
  repayTx.transferObjects([merged], user.address);
  const suiBeforeRepay = await fork.balance(user.address, SUI);
  const repayRes = await attempt('repay exactly 1000000 USDC (full principal)',
    () => user.execute(repayTx),
    (r) => ({
      suiDelta: String(deltaFor(r, user.address, SUI)),
      usdcDelta: String(deltaFor(r, user.address, USDC)),
    }));
  if (!repayRes) throw new Error('repay failed');
  assertEq(deltaFor(repayRes, user.address, USDC), -BORROW,
    'repay USDC delta exact');
  const usdcAfterRepay = await fork.balance(user.address, USDC);
  const suiAfterRepay = await fork.balance(user.address, SUI);
  console.log(`after repay: SUI=${suiAfterRepay} USDC=${usdcAfterRepay}`);
  assertEq(usdcAfterRepay, usdcBorrowed + swapUsdc - BORROW,
    'USDC leftover = swap proceeds - borrow fee exact');
  assertEq(suiAfterRepay,
    suiBeforeRepay + deltaFor(repayRes, user.address, SUI),
    'SUI balance after repay');
  results.usdcAfterRepay = String(usdcAfterRepay);

  // ---- Withdraw collateral: exact 10 SUI back (proves debt cleared
  // and the health check passes with refreshed prices).
  const wdTx = new Transaction();
  oraclePrologue(wdTx);
  const [collOut] = wdTx.moveCall({
    target: `${PKG}::withdraw_collateral::withdraw_collateral`,
    typeArguments: [SUI],
    arguments: [wdTx.object(VERSION), wdTx.object(obligationId),
      wdTx.object(keyId), wdTx.object(MARKET), wdTx.object(REGISTRY),
      wdTx.pure.u64(COLLATERAL), wdTx.object(XORACLE), wdTx.object('0x6')],
  });
  wdTx.transferObjects([collOut], user.address);
  const suiBeforeWd = await fork.balance(user.address, SUI);
  const wdRes = await attempt('withdraw 10 SUI collateral',
    () => user.execute(wdTx),
    (r) => ({ suiDelta: String(deltaFor(r, user.address, SUI)) }));
  if (!wdRes) throw new Error('withdraw collateral failed');
  const suiWdDelta = deltaFor(wdRes, user.address, SUI);
  assertEq(suiWdDelta, COLLATERAL - gasOf(wdRes),
    'withdraw SUI delta = collateral - gas exact');
  const suiFinal = await fork.balance(user.address, SUI);
  const usdcFinal = await fork.balance(user.address, USDC);
  assertEq(suiFinal, suiBeforeWd + suiWdDelta, 'final SUI balance');
  console.log(`final balances: SUI=${suiFinal} USDC=${usdcFinal}`);
  results.finalSuiMist = String(suiFinal);
  results.finalUsdc = String(usdcFinal);
  results.netSuiCostMist = String(funded - suiFinal);

  const stamp = computeStamp(fork.taint, {
    network: 'mainnet', journal: fork.journal, forkedAtCheckpoint: PIN,
  });
  console.log('STAMP', formatStamp(stamp));
  results.stamp = { color: stamp.color, summary: stamp.summary,
    reasons: stamp.reasons };
  results.taint = fork.taint.map((t) => ({ kind: t.kind, phase: t.phase, detail: t.detail }));
  if (stamp.color !== 'YELLOW') {
    throw new Error(`expected YELLOW stamp (setup deal caps), got ${stamp.color}`);
  }
  writeFileSync(new URL('./results.json', import.meta.url),
    JSON.stringify(results, (k, v) => (typeof v === 'bigint' ? String(v) : v), 2) + '\n');
  console.log(`RESULT: PASS pin=${PIN} control1025=${results.controlAborted1025} ` +
    `borrowedUsdc=${usdcBorrowed} borrowFee=${BORROW - usdcBorrowed} ` +
    `usdcAfterRepay=${usdcAfterRepay} finalSui=${suiFinal} stamp=${stamp.color}`);
} finally {
  await fork.close();
}
