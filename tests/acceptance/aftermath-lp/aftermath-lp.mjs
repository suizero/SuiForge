// SuiForge Wave 12 Track D — Aftermath LP deposit/withdraw + multi-asset +
// stable pool swap. By SuiZero. Locally forked mainnet state only; exact
// state/execution at pin, not network/time/randomness/economics.
// Manufactured setup inputs cap stamp. IDs GraphQL-verified 2026-12-13
// (see ../evidence/): AMM pkg v6, SUI/USDC pool, Algorithm 4-asset pool,
// USD (Wormhole) Stables 5-asset flatness=1e18 pool, SUI/wUSDC pool,
// shared registry/fee-vault/treasury/insurance/referral objects.
import { createFork, selectCoinObjects } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { Transaction } from '@mysten/sui/transactions';

const PIN = Number(process.env.PIN); const PIN_TS = process.env.PIN_TS;
if (!PIN) throw new Error('PIN env required');
const AMM = '0xe52057ba34734150ec14b6be4c7710a2ddf46dae5a962333617cf5cba8f8b9cf'; // v6
const REGISTRY = '0xfcc774493db2c45c79f688f88d28023a3e7d98e4ee9f48bbf5c7990f651577ae';
const FEE_VAULT = '0xf194d9b1bcad972e45a7dd67dd49b3ee1e3357a00a50850c52cd51bb450e13b4';
const TREASURY = '0x28e499dff5e864a2eafe476269a4f5035f1c16f338da7be18b103499abf271ce';
const INSURANCE = '0xf0c40d67b078000e18032334c3325c47b9ec9f3d9ae4128be820d54663d14e3b';
const REFERRAL = '0x35d35b0e5b177593d8c3a801462485572fc30861e6ce96a55af6dc4730709278';
const SHARED = [REGISTRY, FEE_VAULT, TREASURY, INSURANCE, REFERRAL];
const SUI = '0x2::sui::SUI';
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const USDSUI = '0x44f838219cf67b058f3b37907b655f226153c18e33dfcd0da559a844fea9b1c1::usdsui::USDSUI';
const WUSDC = '0x5d4b302506645c37ff133b98c4b50a5ae14841659738d6d733d59d0d217a93bf::coin::COIN';
const WUSDT = '0xc060006111016b8a020ad5b33834984a437aaa7d3c74c18e09a95d48aceab08c::coin::COIN';
const POOL_SUI_USDC = '0xb0cc4ce941a6c6ac0ca6d8e6875ae5d86edbec392c3333d008ca88f377e5e181';
const LP_SUI_USDC = '0xd1a3eab6e9659407cb2a5a529d13b4102e498619466fc2d01cb0a6547bbdb376::af_lp::AF_LP';
const POOL_ALGO = '0x3c1c65470fcad0d9d78d7a0268dfff724cb80624f84ff8dee49316ca9d138ac4'; // 4-asset
const LP_ALGO = '0x9d96deb6e96f2e7feee1292d2de83257cfc8cead6c9490c703b5599697f5bbe3::af_lp::AF_LP';
const POOL_STABLE = '0x41ef59cccc07e3422238cbd904de574610354e49e2e0b2193b461c6c25d50b35'; // 5 stables, flatness 1e18
const LP_STABLE = '0x3cb52b59860159e2bf0a3b3a4af2d338c89d7a69cac339bf3295fa7c31605089::af_lp::AF_LP';
const POOL_SUI_WUSDC = '0xfe25614a57b5979cfa37fc4f9d269b0aae16ba25718b82f72dcfe7b123e45607';
const LP_SUI_WUSDC = '0x5bb54b3a9d30e890eca8098832d2d4927abd47d466c73bed72d0dc5251660b2e::af_lp::AF_LP';
const WHALE = '0xcde6dbe01902be1f200ff03dbbd149e586847be8cee15235f82750d9b06c0e04';
const J = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
let asserts = 0;
function assert(cond, msg) { asserts++; console.log((cond ? 'ASSERT-OK ' : 'ASSERT-FAIL ') + msg); if (!cond) throw new Error('assert failed: ' + msg); }

const fork = await createFork({
  checkpoint: PIN, port: 19242, dataDir: '.suiforge-aftermath-lp/data', whale: WHALE,
  seedAddresses: [WHALE],
  seedObjects: [POOL_SUI_USDC, POOL_ALGO, POOL_STABLE, POOL_SUI_WUSDC, ...SHARED],
});
console.log('fork status', J(await fork.status()));

// generic Aftermath V2 event parser (pool_id, issuer, referrer?, vecs..., lp?)
function parseAfEvent(r, suffix) {
  const evs = r.events?.events ?? r.events ?? [];
  for (const e of evs) {
    if (!String(e.eventType ?? e.type).includes(suffix)) continue;
    const v = e.contents?.value ?? e.contents; const b = Uint8Array.from(Object.values(v));
    let o = 64; const u8 = () => b[o++];
    const str = () => { const n = u8(); const s = new TextDecoder().decode(b.slice(o, o + n)); o += n; return s; };
    const u64 = () => { let x = 0n; for (let i = 7; i >= 0; i--) x = (x << 8n) | BigInt(b[o + i]); o += 8; return x.toString(); };
    const referrerTag = u8(); if (referrerTag) o += 32;
    const vecStr = () => Array.from({ length: u8() }, str);
    const vecU64 = () => Array.from({ length: u8() }, u64);
    if (suffix === 'SwapEventV2') return { referrerTag, typesIn: vecStr(), amountsIn: vecU64(), typesOut: vecStr(), amountsOut: vecU64(), reservesAfter: vecU64() };
    return { referrerTag, types: vecStr(), amounts: vecU64(), reservesAfter: vecU64(), lp: u64() };
  } return null;
}
async function tryExecute(label, actor, tx) {
  try { const r = await actor.execute(tx);
    console.log(label, 'digest', r.digest);
    for (const s of ['SwapEventV2', 'DepositEventV2', 'WithdrawEventV2']) {
      const p = parseAfEvent(r, s); if (p) console.log(label, s, J(p));
    }
    console.log(label, 'balanceChanges', J(r.balanceChanges ?? []));
    console.log(label, 'gasUsed', J(r.effects?.gasUsed ?? null));
    return r;
  } catch (e) { console.log(label, 'ABORT/ERROR', String(e).slice(0, 1000)); return null; }
}
async function pickCoin(actor, coinType, amount, tx) {
  const coins = await selectCoinObjects(fork, actor.address, coinType);
  console.log('wallet coins', coinType, J(coins.map((c) => ({ id: c.objectId ?? c.id, balance: c.balance }))));
  return tx.splitCoins(tx.object(coins[0].objectId ?? coins[0].id), [amount])[0];
}
const sharedArgs = (tx, pool) => [tx.object(pool), ...SHARED.map((s) => tx.object(s))];
async function swapExactIn(label, actor, pool, lp, coinInType, coinOutType, coinInFn, minOut = 1n) {
  const tx = new Transaction();
  const [out] = tx.moveCall({ target: `${AMM}::swap::swap_exact_in`, typeArguments: [lp, coinInType, coinOutType],
    arguments: [...sharedArgs(tx, pool), await coinInFn(tx), tx.pure.u64(minOut), tx.pure.u64(1_000_000_000_000_000_000n)] });
  tx.transferObjects([out], actor.address);
  return tryExecute(label, actor, tx);
}

fork.phase('setup');
const trader = await fork.ephemeral(10_000_000_000n); // 10 SUI
console.log('usdc deal', J(await fork.dealCoin(trader.address, USDC, 10_000_000n)));
console.log('trader', trader.address);
const bal = async (t) => fork.balance(trader.address, t);

fork.phase('exploit');
// ---------- 1. LP deposit into SUI/USDC 20/80 pool (proportional) ----------
let lpMinted = 0n;
{
  // reserves at discovery 20,648.84 SUI / 48,160.618 USDC -> 0.5 SUI pairs ~1.166 USDC
  const variants = [
    ['deposit_2_coins_direct u64=1', (tx, suiCoin, usdcCoin) => tx.moveCall({
      target: `${AMM}::deposit::deposit_2_coins_direct`, typeArguments: [LP_SUI_USDC, SUI, USDC],
      arguments: [...sharedArgs(tx, POOL_SUI_USDC), suiCoin, usdcCoin, tx.pure.u64(1n)] })[0]],
    ['deposit_2_coins_direct u64=0.99e18', (tx, suiCoin, usdcCoin) => tx.moveCall({
      target: `${AMM}::deposit::deposit_2_coins_direct`, typeArguments: [LP_SUI_USDC, SUI, USDC],
      arguments: [...sharedArgs(tx, POOL_SUI_USDC), suiCoin, usdcCoin, tx.pure.u64(990_000_000_000_000_000n)] })[0]],
    ['deposit_2_coins u128=1e18 u64=0.99e18', (tx, suiCoin, usdcCoin) => tx.moveCall({
      target: `${AMM}::deposit::deposit_2_coins`, typeArguments: [LP_SUI_USDC, SUI, USDC],
      arguments: [...sharedArgs(tx, POOL_SUI_USDC), suiCoin, usdcCoin, tx.pure.u128(1_000_000_000_000_000_000n), tx.pure.u64(990_000_000_000_000_000n)] })[0]],
  ];
  let done = false;
  for (const [label, build] of variants) {
    const tx = new Transaction();
    const [suiCoin] = tx.splitCoins(tx.gas, [500_000_000n]);
    const usdcCoin = await pickCoin(trader, USDC, 1_166_000n, tx);
    const lpCoin = build(tx, suiCoin, usdcCoin);
    tx.transferObjects([lpCoin], trader.address);
    const r = await tryExecute('LP ' + label + ' 0.5SUI+1.166USDC', trader, tx);
    if (r) { done = true; break; }
  }
  assert(done, 'LP deposit executed (one variant)');
  lpMinted = await bal(LP_SUI_USDC);
  console.log('LP balance exact after deposit', lpMinted.toString());
  assert(lpMinted > 0n, 'LP coins minted > 0');
}
// ---------- 2. LP withdraw half ----------
{
  const half = lpMinted / 2n;
  const variants = [
    ['all_coin_withdraw_2_coins', null, null],
    ['withdraw_2_coins_direct vec[250000000,583000] vec[0,0]', [250_000_000n, 583_000n], [0n, 0n]],
  ];
  const suiBefore = await bal(SUI), usdcBefore = await bal(USDC);
  let done = false;
  for (const [label, v1, v2] of variants) {
    const tx = new Transaction();
    const lpCoin = await pickCoin(trader, LP_SUI_USDC, half, tx);
    const [suiOut, usdcOut] = v1 === null
      ? tx.moveCall({ target: `${AMM}::withdraw::all_coin_withdraw_2_coins`, typeArguments: [LP_SUI_USDC, SUI, USDC],
          arguments: [...sharedArgs(tx, POOL_SUI_USDC), lpCoin] })
      : tx.moveCall({ target: `${AMM}::withdraw::withdraw_2_coins_direct`, typeArguments: [LP_SUI_USDC, SUI, USDC],
          arguments: [...sharedArgs(tx, POOL_SUI_USDC), lpCoin,
            tx.pure.vector('u64', v1), tx.pure.vector('u64', v2)] });
    tx.transferObjects([suiOut, usdcOut], trader.address);
    const r = await tryExecute('LP ' + label + ` burn ${half}`, trader, tx);
    if (r) { done = true; break; }
  }
  assert(done, 'LP withdraw executed (one variant)');
  console.log('LP remaining exact', (await bal(LP_SUI_USDC)).toString(), 'expected', (lpMinted - half).toString());
  assert((await bal(LP_SUI_USDC)) === lpMinted - half, 'LP burned exact half');
  console.log('withdraw SUI delta incl gas', ((await bal(SUI)) - suiBefore).toString(),
    'USDC delta exact', ((await bal(USDC)) - usdcBefore).toString());
  assert((await bal(USDC)) > usdcBefore, 'USDC withdrawn > 0');
}
// ---------- 3. Multi-asset (>2) pool swap: Algorithm 4-asset SUI->USDSUI ----------
{
  const before = await bal(USDSUI);
  const r = await swapExactIn('multi Algorithm(4) swap 0.1SUI->USDSUI', trader, POOL_ALGO, LP_ALGO, SUI, USDSUI,
    async (tx) => tx.splitCoins(tx.gas, [100_000_000n])[0]);
  assert(r, 'multi-asset pool swap executed');
  console.log('USDSUI out exact', ((await bal(USDSUI)) - before).toString());
  assert((await bal(USDSUI)) > before, 'USDSUI received from 4-asset pool');
}
// ---------- 4. Stable pool swap: acquire wUSDC, swap wUSDC->wUSDT in 5-stable flatness=1e18 pool ----------
{
  const r1 = await swapExactIn('acquire wUSDC swap 1SUI->wUSDC (SUI/wUSDC pool)', trader, POOL_SUI_WUSDC, LP_SUI_WUSDC, SUI, WUSDC,
    async (tx) => tx.splitCoins(tx.gas, [1_000_000_000n])[0]);
  assert(r1, 'wUSDC acquisition swap executed');
  const wusdc = await bal(WUSDC);
  console.log('wUSDC balance exact', wusdc.toString());
  assert(wusdc > 100_000n, 'acquired wUSDC');
  const inAmt = wusdc / 2n;
  const before = await bal(WUSDT);
  const r2 = await swapExactIn(`stable USD-Wormhole-Stables(5,flatness=1e18) swap ${inAmt} wUSDC->wUSDT`,
    trader, POOL_STABLE, LP_STABLE, WUSDC, WUSDT,
    async (tx) => pickCoin(trader, WUSDC, inAmt, tx));
  assert(r2, 'stable pool swap executed');
  console.log('wUSDT out exact', ((await bal(WUSDT)) - before).toString(), 'for wUSDC in', inAmt.toString());
  assert((await bal(WUSDT)) > before, 'wUSDT received from stable pool');
}
console.log('asserts passed', asserts);
console.log('taint', J(fork.taint));
const stamp = computeStamp(fork.taint, { pinTimestampMs: Date.parse(PIN_TS), judgedAtMs: Date.now() });
console.log('STAMP', formatStamp(stamp));
console.log('stamp detail', J(stamp));
await Promise.race([fork.close(), new Promise((r) => setTimeout(r, 5000))]);
process.exit(0);
