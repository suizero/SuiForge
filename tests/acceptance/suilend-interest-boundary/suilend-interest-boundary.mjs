// SuiForge Wave 12 Track A — Suilend liquidation boundary + interest accrual.
// By SuiZero. Locally forked Sui mainnet state at a FRESH pin (env PIN).
// Exact state/execution — not network/time/randomness/economics. Only
// mainnet GREEN; deal caps YELLOW, warp caps further (stamp computed, not
// asserted). Boundary: deposit 5 SUI, bracket max USDC borrow (snapshot
// probes), liquidate healthy position (expect abort, code recorded).
// Interest: borrow 1 USDC, warp 30d, compound_interest (permissionless, no
// oracle arg), refresh attempt (expect stale abort), repay with buffer
// coin -> exact debt = paid; withdraw/redeem -> exact collateral returned.
import { writeFileSync } from 'node:fs';
import { createFork, selectCoinObjects } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { Transaction } from '@mysten/sui/transactions';
import { PKG, ORIG, LM, MAIN_POOL, SUI, USDC, PRICE_SUI, PRICE_USDC, WHALE, ENGINE,
  J, call, refreshTx, evTypes, abortInfo } from './suilend-common.mjs';

const PIN = Number(process.env.PIN);
if (!PIN) throw new Error('set PIN=<fresh checkpoint>');
const CETUS = { pkg: '0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd',
  pool: '0x51e883ba7c0b566a26cbc8a94cd33eb0abd418a77cc1e60ad22fd9b1f29cd2ab',
  config: '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f' };
const results = { pin: PIN, attempts: [] };
const log = (...a) => console.log(...a);
async function attempt(label, fn, describe) {
  try { const r = await fn();
    const row = { label, ok: true, digest: r.digest, events: evTypes(r).map(e => e.split('::').pop()),
      ...(describe ? describe(r) : {}) };
    results.attempts.push(row); log(label, 'SUCCESS', J(row).slice(0, 600)); return r;
  } catch (e) { const a = abortInfo(e);
    const row = { label, ok: false, ...a };
    results.attempts.push(row); log(label, 'ABORT', J(row).slice(0, 600)); return null; }
}

const fork = await createFork({ network: 'mainnet', checkpoint: PIN, port: 19314,
  dataDir: process.env.DATA_DIR ?? '.data-suilend-ib', whale: WHALE,
  seedAddresses: [WHALE], seedObjects: [LM, PRICE_SUI, PRICE_USDC, CETUS.pool, CETUS.config, '0x5', '0x6'],
  binaryPath: ENGINE });
const status = await fork.status(); log('fork status', J(status)); results.status = status;

fork.phase('setup');
const user = await fork.ephemeral(20_000_000_000n);
const liq = await fork.ephemeral(10_000_000_000n);
log('user', user.address, 'liq', liq.address);
results.user = user.address; results.liquidator = liq.address;
fork.phase('exploit');

await attempt('refresh SUI+USDC reserve prices', () => user.execute(refreshTx()));
let capId, obligationId;
{
  const tx = new Transaction();
  const cap = call(tx, 'create_obligation', [MAIN_POOL], [tx.object(LM)]);
  tx.transferObjects([cap], user.address);
  const r = await attempt('create_obligation', () => user.execute(tx));
  capId = (r.effects?.changedObjects ?? []).find(c => String(c.objectType).includes('ObligationOwnerCap'))?.objectId;
  obligationId = (r.effects?.changedObjects ?? []).find(c => String(c.objectType).includes('::obligation::Obligation<'))?.objectId;
  log('cap', capId, 'obligation', obligationId); results.capId = capId; results.obligationId = obligationId;
}
{
  const tx = new Transaction();
  const [coin] = tx.splitCoins(tx.gas, [5_000_000_000n]);
  const [ct] = call(tx, 'deposit_liquidity_and_mint_ctokens', [MAIN_POOL, SUI],
    [tx.object(LM), tx.pure.u64(0n), tx.object('0x6'), coin]);
  call(tx, 'deposit_ctokens_into_obligation', [MAIN_POOL, SUI],
    [tx.object(LM), tx.pure.u64(0n), tx.object(capId), tx.object('0x6'), ct]);
  call(tx, 'rebalance_staker', [MAIN_POOL], [tx.object(LM), tx.pure.u64(0n), tx.object('0x5')]);
  await attempt('deposit 5 SUI collateral', () => user.execute(tx, { minGasCoinTotal: 5_100_000_000n }));
}
const borrowTx = (amt) => { const tx = new Transaction();
  const [req] = call(tx, 'borrow_request', [MAIN_POOL, USDC],
    [tx.object(LM), tx.pure.u64(7n), tx.object(capId), tx.object('0x6'), tx.pure.u64(amt)]);
  const [coin] = call(tx, 'fulfill_liquidity_request', [MAIN_POOL, USDC],
    [tx.object(LM), tx.pure.u64(7n), req]);
  tx.transferObjects([coin], user.address); return tx; };

// Boundary bracket: binary search max borrow, step 10,000 USDC units.
const BASE = await fork.snapshot();
let lo = 0n, hi = 3_000_000n; // SUI ~$0.58, 5 SUI ~$2.9, LTV70% ~2.03 USDC
while (hi - lo > 10_000n) {
  const mid = (lo + hi) / 2n;
  await fork.revert(BASE);
  const r = await attempt(`borrow probe ${mid}`, () => user.execute(borrowTx(mid)));
  if (r) lo = mid; else hi = mid;
}
results.boundary = { lastSafe: lo.toString(), firstAbort: hi.toString(), step: '10000' };
log('BOUNDARY lastSafe', String(lo), 'firstAbort', String(hi));

// Position at lastSafe; liquidate healthy (liq needs USDC: Cetus swap).
await fork.revert(BASE);
await attempt(`borrow lastSafe ${lo}`, () => user.execute(borrowTx(lo)));
{
  // liquidator swap 2 SUI -> USDC via Cetus flash_swap (sqrt limit generous)
  const { fetchObjects, objectContentBytes, contentUidOffset } = await import('suiforge');
  const { objects } = await fetchObjects(fork, [CETUS.pool]);
  const b = await objectContentBytes(objects.get(CETUS.pool));
  const off = contentUidOffset(b, CETUS.pool);
  const v = new DataView(b.buffer, b.byteOffset + off + 32);
  const sqrt = v.getBigUint64(44, true) + (v.getBigUint64(52, true) << 64n);
  const tx = new Transaction();
  const [usdcBal, suiBal, receipt] = tx.moveCall({ target: `${CETUS.pkg}::pool::flash_swap`,
    typeArguments: [USDC, SUI], arguments: [tx.object(CETUS.config), tx.object(CETUS.pool),
      tx.pure.bool(false), tx.pure.bool(true), tx.pure.u64(2_000_000_000n),
      tx.pure.u128(sqrt * 2n), tx.object('0x6')] });
  const [suiIn] = tx.splitCoins(tx.gas, [2_000_000_000n]);
  const [suiBalIn] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [SUI], arguments: [suiIn] });
  const [zeroUsdc] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC], arguments: [] });
  tx.moveCall({ target: `${CETUS.pkg}::pool::repay_flash_swap`, typeArguments: [USDC, SUI],
    arguments: [tx.object(CETUS.config), tx.object(CETUS.pool), zeroUsdc, suiBalIn, receipt] });
  const [usdcCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC], arguments: [usdcBal] });
  const [suiRem] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [SUI], arguments: [suiBal] });
  tx.transferObjects([usdcCoin, suiRem], liq.address);
  await attempt('liquidator swap 2 SUI->USDC', () => liq.execute(tx));
  log('liq USDC', String(await fork.balance(liq.address, USDC)));
}
{
  const coins = await selectCoinObjects(fork, liq.address, USDC);
  const tx = new Transaction();
  const [coin] = tx.splitCoins(tx.object(coins[0].objectId), [500_000n]);
  const [ct] = call(tx, 'liquidate', [MAIN_POOL, USDC, SUI],
    [tx.object(LM), tx.pure.id(obligationId), tx.pure.u64(7n), tx.pure.u64(0n),
     tx.object('0x6'), coin]);
  tx.transferObjects([ct, coin], liq.address);
  await attempt('liquidate healthy position repay 500000 USDC seize SUI', () => liq.execute(tx),
    r => ({ liqUsdc: String(0n) }));
}

// Interest accrual: fresh position borrow 1 USDC, warp 30d.
await fork.revert(BASE);
const borrowR = await attempt('borrow 1 USDC (interest leg)', () => user.execute(borrowTx(1_000_000n)));
log('user USDC after borrow', String(await fork.balance(user.address, USDC)));
// buffer USDC for interest: swap 1 SUI -> USDC now (pre-warp, oracle-clean pools)
{
  const { fetchObjects, objectContentBytes, contentUidOffset } = await import('suiforge');
  const { objects } = await fetchObjects(fork, [CETUS.pool]);
  const b = await objectContentBytes(objects.get(CETUS.pool));
  const off = contentUidOffset(b, CETUS.pool);
  const v = new DataView(b.buffer, b.byteOffset + off + 32);
  const sqrt = v.getBigUint64(44, true) + (v.getBigUint64(52, true) << 64n);
  const tx = new Transaction();
  const [usdcBal, suiBal, receipt] = tx.moveCall({ target: `${CETUS.pkg}::pool::flash_swap`,
    typeArguments: [USDC, SUI], arguments: [tx.object(CETUS.config), tx.object(CETUS.pool),
      tx.pure.bool(false), tx.pure.bool(true), tx.pure.u64(1_000_000_000n),
      tx.pure.u128(sqrt * 2n), tx.object('0x6')] });
  const [suiIn] = tx.splitCoins(tx.gas, [1_000_000_000n]);
  const [suiBalIn] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [SUI], arguments: [suiIn] });
  const [zeroUsdc] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC], arguments: [] });
  tx.moveCall({ target: `${CETUS.pkg}::pool::repay_flash_swap`, typeArguments: [USDC, SUI],
    arguments: [tx.object(CETUS.config), tx.object(CETUS.pool), zeroUsdc, suiBalIn, receipt] });
  const [usdcCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC], arguments: [usdcBal] });
  const [suiRem] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [SUI], arguments: [suiBal] });
  tx.transferObjects([usdcCoin, suiRem], user.address);
  await attempt('user swap 1 SUI->USDC buffer', () => user.execute(tx));
}
const usdcBeforeWarp = await fork.balance(user.address, USDC);
log('user USDC before warp', String(usdcBeforeWarp));
results.usdcBeforeWarp = usdcBeforeWarp.toString();

fork.phase('setup'); await fork.warp(30 * 86400); fork.phase('exploit');
log('warped 30d; status', J(await fork.status()));
for (const idx of [0n, 7n]) {
  const tx = new Transaction();
  call(tx, 'compound_interest', [MAIN_POOL], [tx.object(LM), tx.pure.u64(idx), tx.object('0x6')]);
  await attempt(`compound_interest reserve ${idx} after 30d warp`, () => user.execute(tx));
}
await attempt('refresh prices after warp (expect stale)', () => user.execute(refreshTx()));
{
  const coins = await selectCoinObjects(fork, user.address, USDC);
  log('user USDC coins', J(coins.map(c => ({ id: c.objectId, bal: String(c.balance ?? c.amount ?? '?') }))));
  // merge all USDC into first coin, repay with whole coin, leftover = buffer - interest
  const tx = new Transaction();
  if (coins.length > 1) tx.mergeCoins(tx.object(coins[0].objectId), coins.slice(1).map(c => tx.object(c.objectId)));
  call(tx, 'repay', [MAIN_POOL, USDC],
    [tx.object(LM), tx.pure.u64(7n), tx.pure.id(obligationId), tx.object('0x6'), tx.object(coins[0].objectId)]);
  tx.transferObjects([tx.object(coins[0].objectId)], user.address);
  const r = await attempt('repay after 30d warp (whole USDC coin)', () => user.execute(tx));
  const usdcAfter = await fork.balance(user.address, USDC);
  log('user USDC after repay', String(usdcAfter),
    'debt paid =', String(usdcBeforeWarp - usdcAfter),
    'interest over 1,000,000 =', String(usdcBeforeWarp - usdcAfter - 1_000_000n));
  results.usdcAfterRepay = usdcAfter.toString();
  results.debtPaid = (usdcBeforeWarp - usdcAfter).toString();
  results.interest30d = (usdcBeforeWarp - usdcAfter - 1_000_000n).toString();
}
{
  const suiBefore = await fork.balance(user.address, SUI);
  const tx = new Transaction();
  const [ct] = call(tx, 'withdraw_ctokens', [MAIN_POOL, SUI],
    [tx.object(LM), tx.pure.u64(0n), tx.object(capId), tx.object('0x6'),
     tx.pure.u64(18446744073709551615n)]);
  const [none] = tx.moveCall({ target: '0x1::option::none',
    typeArguments: [`${ORIG}::lending_market::RateLimiterExemption<${MAIN_POOL}, ${SUI}>`], arguments: [] });
  const [req] = call(tx, 'redeem_ctokens_and_withdraw_liquidity_request', [MAIN_POOL, SUI],
    [tx.object(LM), tx.pure.u64(0n), tx.object('0x6'), ct, none]);
  call(tx, 'unstake_sui_from_staker', [MAIN_POOL], [tx.object(LM), tx.pure.u64(0n), req, tx.object('0x5')]);
  const [coin] = call(tx, 'fulfill_liquidity_request', [MAIN_POOL, SUI], [tx.object(LM), tx.pure.u64(0n), req]);
  tx.transferObjects([coin], user.address);
  const r = await attempt('withdraw+redeem all cTokens after 30d warp', () => user.execute(tx));
  const suiAfter = await fork.balance(user.address, SUI);
  log('SUI before withdraw', String(suiBefore), 'after', String(suiAfter),
    'delta (incl gas)', String(suiAfter - suiBefore));
  results.withdrawDeltaInclGas = (suiAfter - suiBefore).toString();
}
results.taint = fork.taint;
const stamp = computeStamp(fork.taint, { network: 'mainnet', journal: fork.journal, forkedAtCheckpoint: PIN });
log('STAMP', formatStamp(stamp)); results.stamp = stamp;
writeFileSync(new URL('./suilend-interest-boundary-results.json', import.meta.url), J(results) + '\n');
await fork.close(); process.exit(0);
