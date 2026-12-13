// SuiForge Wave 12 Track A — Navi oracle prologue replication, fresh pin.
// By SuiZero. Locally forked Sui mainnet state. Exact state/execution —
// not network/time/randomness/economics. Only mainnet GREEN; deal +
// validator-read (0x5) cap YELLOW.
// Prologue identified from real mainnet tx DMHvcfMH5EvtD8k7MqVdF6fZpCTGiv2
// KR6iFjBQTH83L (2026-12-13T02:26:49Z, checkpoint 355359817, GraphQL
// transactionJson, navi-borrow-tx.json): commands 13/14 =
// oracle_pro::update_single_price_v3 (pkg 0xaadae801...39b5) with
// (0x6, OracleConfig 0x1afe1cb8..., PriceOracle 0x1568865e...,
// SupraHolder 0xaa0315f0..., Pyth PriceInfoObject, Switchboard
// 0x1fa7566f..., feed address) before incentive_v3 borrow. Same objects
// replicated here permissionlessly for SUI+USDC feeds; control leg omits
// the prologue (expect abort 1502 invalid_price, frozen oracle).
import { writeFileSync } from 'node:fs';
import { Transaction } from '@mysten/sui/transactions';
import { selectCoinObjects } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { PIN, ONE, SUI, USDC, NAVI, bootFork, oraclePrologue, depositSuiTx,
  borrowUsdcTx, liquidationTx, cetusSwapSuiToUsdcTx, deltaFor, eventTypes,
  abortInfo, gasOf } from './common.mjs';

const results = { pin: PIN, attempts: [] };
async function attempt(label, fn, describe) {
  try { const r = await fn();
    const row = { label, ok: true, digest: r.digest, gas: gasOf(r)?.toString(),
      events: eventTypes(r).map(e => e.split('::').pop()), ...(describe ? describe(r) : {}) };
    results.attempts.push(row); console.log(label, 'SUCCESS', JSON.stringify(row).slice(0, 600)); return r;
  } catch (e) { const a = abortInfo(e);
    const row = { label, ok: false, ...a };
    results.attempts.push(row); console.log(label, 'ABORT', JSON.stringify(row).slice(0, 600)); return null; }
}
const fork = await bootFork(19315, process.env.DATA_DIR ?? '.data-navi-prologue');
results.status = await fork.status();
fork.phase('setup');
const user = await fork.ephemeral(); await fork.deal(user.address, 15n * ONE);
const liq = await fork.ephemeral(); await fork.deal(liq.address, 12n * ONE);
console.log('user', user.address, 'liq', liq.address);
fork.phase('exploit');

// liquidator USDC via Cetus (sqrt from pool object, wave11c pattern)
{
  const { fetchObjects, objectContentBytes, contentUidOffset } = await import('suiforge');
  const { CETUS } = await import('./common.mjs');
  const { objects } = await fetchObjects(fork, [CETUS.pool]);
  const b = await objectContentBytes(objects.get(CETUS.pool));
  const off = contentUidOffset(b, CETUS.pool);
  const v = new DataView(b.buffer, b.byteOffset + off + 32);
  const sqrt = v.getBigUint64(44, true) + (v.getBigUint64(52, true) << 64n);
  await attempt('liquidator swap 5 SUI->USDC', () => liq.execute(cetusSwapSuiToUsdcTx(5n * ONE, liq.address, sqrt * 2n)));
  console.log('liq USDC', String(await fork.balance(liq.address, USDC)));
}
await attempt('user deposit 10 SUI (no oracle needed)', () => user.execute(depositSuiTx(10n * ONE)),
  r => ({ suiDelta: String(deltaFor(r, user.address, SUI)) }));
const POS = await fork.snapshot();
// Control: borrow WITHOUT prologue
{
  const tx = new Transaction();
  tx.moveCall({ target: `${NAVI.pkg}::incentive_v3::entry_borrow_v2`, typeArguments: [USDC],
    arguments: [tx.object('0x6'), tx.object(NAVI.oracle), tx.object(NAVI.storage),
      tx.object(NAVI.poolUsdc), tx.pure.u8(10), tx.pure.u64(1_000_000n),
      tx.object(NAVI.incV2), tx.object(NAVI.incV3), tx.object('0x5')] });
  await attempt('CONTROL borrow 1 USDC without prologue', () => user.execute(tx));
  await fork.revert(POS);
}
// With prologue: borrow near max, liquidate healthy, withdraw
let borrowed = 0n;
for (const amt of [4_400_000n, 4_300_000n, 4_200_000n, 4_000_000n]) {
  const snap = await fork.snapshot();
  const r = await attempt(`borrow USDC ${amt} with prologue`, () => user.execute(borrowUsdcTx(amt)),
    r => ({ usdcDelta: String(deltaFor(r, user.address, USDC)) }));
  if (r) { borrowed = amt; break; }
  await fork.revert(snap);
}
results.borrowedUsdc = borrowed.toString();
{
  const coins = await selectCoinObjects(fork, liq.address, USDC);
  await attempt('liquidate healthy position with prologue (expect 1606)',
    () => liq.execute(liquidationTx(coins[0].objectId, user.address, 1_000_000n)));
}
{
  const tx = new Transaction(); oraclePrologue(tx);
  tx.moveCall({ target: `${NAVI.pkg}::incentive_v3::entry_withdraw_v2`, typeArguments: [SUI],
    arguments: [tx.object('0x6'), tx.object(NAVI.oracle), tx.object(NAVI.storage),
      tx.object(NAVI.poolSui), tx.pure.u8(0), tx.pure.u64(ONE),
      tx.object(NAVI.incV2), tx.object(NAVI.incV3), tx.object('0x5')] });
  await attempt('withdraw 1 SUI with prologue', () => user.execute(tx),
    r => ({ suiDelta: String(deltaFor(r, user.address, SUI)) }));
}
results.taint = fork.taint;
const stamp = computeStamp(fork.taint, { network: 'mainnet', journal: fork.journal, forkedAtCheckpoint: PIN });
console.log('STAMP', formatStamp(stamp)); results.stamp = stamp;
writeFileSync(new URL('./navi-prologue-results.json', import.meta.url),
  JSON.stringify(results, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n');
await fork.close(); process.exit(0);
