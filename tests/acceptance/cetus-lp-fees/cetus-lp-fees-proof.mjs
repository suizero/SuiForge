// SuiForge Wave 12B Track 2 — Cetus CLMM LP fee/reward accrual fence closure.
// By SuiZero. Locally forked Sui mainnet state: exact state/execution at a
// fresh pinned checkpoint — not exact network/time/randomness/economics.
// Only mainnet can stamp GREEN; setup deals cap YELLOW and the mid-sequence
// clock warp caps RED (timing manufactured),
// and the fee-generating swap flow is manufactured (own trader), so no
// organic-flow/economics claim is made.
//
// Closes the cetus-lp fence ("fee/reward accrual over time or after swaps
// not proven; collected 0 by construction"):
//   1. open an in-range LP position at a FRESH pin (object-ID seeding only,
//      no seedAddresses — address seeding ages out ~1h, Wave 12 finding);
//   2. a separate trader swaps both directions through the pool
//      (manufactured flow, labelled as such);
//   3. collect_fee and verify the collected amounts EXACTLY against pool
//      fee-growth accounting read on the fork: PositionInfo
//      fee_growth_inside/fee_owned snapshots + Pool fee_growth_global_a/b,
//      collected == fee_owned_baseline + floor(Lp * delta_inside / 2^64),
//      delta_inside == delta_global (position range never crossed);
//   4. warp +86400s, collect_reward for every active rewarder read live
//      from the pool, verify EXACTLY the same way against
//      growth_global / PositionReward growth_inside/amount_owned, and
//      re-derive the warp-window growth increment from
//      emissions_per_second * dt / active_liquidity;
//   5. remove liquidity + close position.
//
// IDs/entrypoints are GraphQL-verified live at run start, never guessed:
// pool/config/vault/CLMM package from the cetus-lp proof, re-read here;
// pool::{open_position,add_liquidity,add_liquidity_pay_amount,
// repay_add_liquidity,flash_swap,repay_flash_swap,collect_fee,
// collect_reward,remove_liquidity,close_position} signatures checked;
// whale SUI coin object discovered live and seeded by object ID.
// Run from repo root:  npm install --ignore-scripts && npm run build &&
//   node bin/suiforge engine pull &&
//   node tests/acceptance/cetus-lp-fees/cetus-lp-fees-proof.mjs
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFork, fetchObjects, selectCoinObjects, objectContentBytes,
  contentUidOffset, getDynamicField } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { Transaction } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';

const GQL = 'https://graphql.mainnet.sui.io/graphql';
const POOL = '0xb8d7d9e66a60c239e7a60110efcf8de6c705580ed924d0dde141f4a0e2c90105';
const CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
const VAULT = '0xce7bceef26d3ad1f6d9b6f13a953f053e6ed3ca77907516481ce99ae8e588f2b';
const CLMM = '0x276cc3060ce52f746c711627dcc72fb859d75f0f31f6a0ed4cfe0ff32c7fdacd';
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const SUI = '0x2::sui::SUI';
const CETUS = '0x06864a6f921804860930db6ddbe2e16acdf8504495ea7481637a1c8b9a8fe54b::cetus::CETUS';
// Whale from cetus-lp proof (sender of a live OpenPositionEvent on this
// pool); re-verified live below to hold a large SUI coin object.
const WHALE = '0x4eee676f84c12c493d0bb0c5156858d5a55b2f4c4484a27d8ab9e732447ce003';
const LIQUIDITY = 600_000_000_000n; // u128 position liquidity
const WARP_SECONDS = 86_400;
const Q64 = 1n << 64n;
const ONE_SUI = 1_000_000_000n;

const J = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));
const results = { track: 'cetus-lp-fees', checks: [], steps: {} };
let failures = 0;
function check(name, actual, expected) {
  const ok = String(actual) === String(expected);
  if (!ok) failures++;
  results.checks.push({ name, actual: String(actual), expected: String(expected), ok });
  console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}: actual=${actual} expected=${expected}`);
  return ok;
}
function note(name, value) { results.steps[name] = value; console.log(name, J(value)); }

async function gql(query, variables) {
  const r = await fetch(GQL, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }) });
  const j = await r.json();
  if (j.errors) throw new Error('GraphQL: ' + JSON.stringify(j.errors).slice(0, 800));
  return j.data;
}

// ---------- live discovery (GraphQL), then fresh pin ----------
const poolLive = (await gql(
  `query($id:SuiAddress!){ object(address:$id){ version digest
     asMoveObject{ contents{ type{repr} json } } } }`, { id: POOL })).object;
const pj = poolLive.asMoveObject.contents.json;
note('livePool', { type: poolLive.asMoveObject.contents.type.repr, version: poolLive.version,
  digest: poolLive.digest, tick: pj.current_tick_index.bits, tickSpacing: pj.tick_spacing,
  feeRate: pj.fee_rate, liquidity: pj.liquidity, sqrtPrice: pj.current_sqrt_price,
  feeGrowthGlobalA: pj.fee_growth_global_a, feeGrowthGlobalB: pj.fee_growth_global_b,
  isPause: pj.is_pause, rewarders: pj.rewarder_manager.rewarders,
  rewarderLastUpdatedTime: pj.rewarder_manager.last_updated_time });
if (pj.is_pause) throw new Error('pool paused live');
const cfgLive = (await gql(
  `query($id:SuiAddress!){ object(address:$id){ version
     asMoveObject{ contents{ type{repr} json } } } }`, { id: CONFIG })).object;
note('liveConfig', { type: cfgLive.asMoveObject.contents.type.repr,
  protocolFeeRate: cfgLive.asMoveObject.contents.json.protocol_fee_rate,
  packageVersion: cfgLive.asMoveObject.contents.json.package_version });
const vaultLive = (await gql(
  `query($id:SuiAddress!){ object(address:$id){ version
     asMoveObject{ contents{ type{repr} json } } } }`, { id: VAULT })).object;
note('liveVault', { type: vaultLive.asMoveObject.contents.type.repr,
  balancesTable: vaultLive.asMoveObject.contents.json.balances.id,
  balancesSize: vaultLive.asMoveObject.contents.json.balances.size });
// Entrypoint signatures (parameter counts) verified, never guessed.
const FN_PARAMS = { open_position: 5, add_liquidity: 5, add_liquidity_pay_amount: 1,
  repay_add_liquidity: 5, flash_swap: 7, repay_flash_swap: 5, collect_fee: 4,
  collect_reward: 6, remove_liquidity: 5, close_position: 3 };
for (const [fn, n] of Object.entries(FN_PARAMS)) {
  const d = await gql(`query($p:SuiAddress!,$f:String!){ package(address:$p){
    module(name:"pool"){ function(name:$f){ name visibility parameters{repr} } } } }`,
    { p: CLMM, f: fn });
  const f = d.package.module.function;
  check(`entrypoint pool::${fn} params`, f.parameters.length, n);
}
// Whale SUI coin objects, discovered live; largest seeded by object ID.
const whaleCoins = (await gql(
  `query($a:SuiAddress!){ address(address:$a){
     balance(coinType:"0x2::sui::SUI"){ totalBalance }
     objects(first:10, filter:{type:"0x2::coin::Coin<0x2::sui::SUI>"}){ nodes{
       address version digest contents{ json } } } } }`, { a: WHALE })).address;
const coinNodes = whaleCoins.objects.nodes
  .map((n) => ({ id: n.address, version: n.version, balance: BigInt(n.contents.json.balance) }))
  .sort((a, b) => (b.balance > a.balance ? 1 : -1));
note('liveWhale', { address: WHALE, suiBalance: whaleCoins.balance.totalBalance,
  coinObjects: coinNodes });
const whaleCoin = coinNodes[0];
if (!whaleCoin || whaleCoin.balance < 2_000n * ONE_SUI)
  throw new Error('whale has no >=2000 SUI coin object live');
// Fresh pin LAST, so seeded object IDs are current at the pin.
const latest = (await gql(
  `{ checkpoint{ sequenceNumber timestamp epoch{ epochId } } }`)).checkpoint;
const CHECKPOINT = latest.sequenceNumber;
const PIN_TS = latest.timestamp;
note('pin', { checkpoint: CHECKPOINT, timestamp: PIN_TS, epoch: latest.epoch.epochId });

// ---------- BCS schemas (field order GraphQL-verified, see README) ----------
// @mysten/bcs u64/u128 parse to string by default; transform to BigInt
// so all fee-growth arithmetic below is exact integer math.
const U64 = bcs.u64().transform({ input: (v) => v.toString(), output: (v) => BigInt(v) });
const U128 = bcs.u128().transform({ input: (v) => v.toString(), output: (v) => BigInt(v) });
const I32 = bcs.struct('I32', { bits: bcs.u32() });
const TypeName = bcs.struct('TypeName', { name: bcs.string() });
const Rewarder = bcs.struct('Rewarder', { reward_coin: TypeName,
  emissions_per_second: U128, growth_global: U128 });
const PoolBcs = bcs.struct('Pool', {
  id: bcs.Address, coin_a: U64, coin_b: U64, tick_spacing: bcs.u32(),
  fee_rate: U64, liquidity: U128, current_sqrt_price: U128,
  current_tick_index: I32, fee_growth_global_a: U128, fee_growth_global_b: U128,
  fee_protocol_coin_a: U64, fee_protocol_coin_b: U64,
  tick_manager: bcs.struct('TickManager', { tick_spacing: bcs.u32(),
    ticks: bcs.struct('SkipList', { id: bcs.Address,
      // head/tail pointers are a custom {is_none: bool, v: u64} struct
      // (GraphQL json shape), not Move Option<u64> — measured run 1.
      head: bcs.vector(bcs.struct('ScoreOption', { is_none: bcs.bool(), v: U64 })),
      tail: bcs.struct('ScoreOption', { is_none: bcs.bool(), v: U64 }),
      level: U64, max_level: U64, list_p: U64, size: U64,
      random: bcs.struct('Random', { seed: U64 }) }) }),
  rewarder_manager: bcs.struct('RewarderManager', {
    rewarders: bcs.vector(Rewarder), points_released: U128,
    points_growth_global: U128, last_updated_time: U64 }),
  position_manager: bcs.struct('PositionManager', { tick_spacing: bcs.u32(),
    position_index: U64,
    positions: bcs.struct('LinkedTable', { id: bcs.Address,
      head: bcs.option(bcs.Address), tail: bcs.option(bcs.Address), size: U64 }) }),
  is_pause: bcs.bool(), index: U64, url: bcs.string(),
});
const PositionReward = bcs.struct('PositionReward',
  { growth_inside: U128, amount_owned: U64 });
const PositionInfoNode = bcs.struct('Node', {
  prev: bcs.option(bcs.Address), next: bcs.option(bcs.Address),
  value: bcs.struct('PositionInfo', {
    position_id: bcs.Address, liquidity: U128,
    tick_lower_index: I32, tick_upper_index: I32,
    fee_growth_inside_a: U128, fee_growth_inside_b: U128,
    fee_owned_a: U64, fee_owned_b: U64,
    points_owned: U128, points_growth_inside: U128,
    rewards: bcs.vector(PositionReward) }),
});

// ---------- fork boot: object-ID seeding only ----------
const dataDir = mkdtempSync(join(tmpdir(), 'suiforge-cetus-lp-fees-'));
const fork = await createFork({
  checkpoint: CHECKPOINT, port: 19342, dataDir, whale: WHALE,
  seedObjects: [POOL, CONFIG, VAULT, '0x6', whaleCoin.id],
});
const status = await fork.status();
note('forkStatus', status);
// Never orphan the engine on a crash path.
process.on('exit', () => { try { process.kill(status.pid); } catch { /* already closed */ } });
check('forkedAtCheckpoint == pin', status.forkedAtCheckpoint, CHECKPOINT);

async function readPool(label) {
  const { objects } = await fetchObjects(fork, [POOL]);
  const obj = objects.get(POOL);
  const bytes = await objectContentBytes(obj);
  const off = contentUidOffset(bytes, POOL);
  const p = PoolBcs.parse(bytes.slice(off));
  const view = { label, version: obj.version, tick: p.current_tick_index.bits,
    liquidity: p.liquidity, sqrtPrice: p.current_sqrt_price,
    feeGrowthGlobalA: p.fee_growth_global_a, feeGrowthGlobalB: p.fee_growth_global_b,
    feeProtocolA: p.fee_protocol_coin_a, feeProtocolB: p.fee_protocol_coin_b,
    coinA: p.coin_a, coinB: p.coin_b, feeRate: p.fee_rate,
    rewarders: p.rewarder_manager.rewarders.map((r) => ({
      coin: r.reward_coin.name, emissionsPerSecond: r.emissions_per_second,
      growthGlobal: r.growth_global })),
    rewarderLastUpdatedTime: p.rewarder_manager.last_updated_time,
    positionsTable: p.position_manager.positions.id,
    ticksTable: p.tick_manager.ticks.id };
  note(`pool@${label}`, view);
  return { ...p, view };
}
async function readClock(label) {
  // Clock (0x6) content bytes come back null via fetchObjects on this
  // engine (measured); fork status timestampMs is the engine clock.
  const st = await fork.status();
  const ts = BigInt(st.timestampMs);
  note(`clock@${label}`, { timestampMs: ts, checkpoint: st.checkpoint });
  return ts;
}
async function readPositionInfo(label, positionsTable, positionId) {
  const nameBcs = bcs.Address.serialize(positionId).toBytes();
  const field = await getDynamicField(fork, positionsTable,
    { type: '0x2::object::ID', bcs: nameBcs });
  const node = PositionInfoNode.parse(field.value.bcs);
  const info = node.value;
  note(`positionInfo@${label}`, { fieldId: field.fieldId, type: field.type, ...info,
    tick_lower_index: info.tick_lower_index.bits, tick_upper_index: info.tick_upper_index.bits });
  check(`positionInfo@${label} position_id`, info.position_id, positionId);
  return info;
}
function evList(r) { return Array.isArray(r.events) ? r.events : (r.events?.events ?? []); }
function flatJson(v) {
  if (!v || typeof v !== 'object') return v;
  if (v.kind?.oneofKind === 'stringValue') return v.kind.stringValue;
  if (v.kind?.oneofKind === 'numberValue') return v.kind.numberValue;
  if (v.kind?.oneofKind === 'boolValue') return v.kind.boolValue;
  const fields = v.kind?.structValue?.fields ?? v.structValue?.fields;
  if (fields) { const o = {}; for (const [k, x] of Object.entries(fields)) o[k] = flatJson(x); return o; }
  return {};
}
const evSummary = (r) => evList(r).map((e) => ({ type: e.eventType ?? e.type, fields: flatJson(e.json) }));
const findEvent = (r, suffix) => evSummary(r).find((e) => String(e.type).endsWith(suffix));
async function balances(label, addr) {
  const b = { sui: await fork.balance(addr, SUI), usdc: await fork.balance(addr, USDC),
    cetus: await fork.balance(addr, CETUS) };
  note(`balances:${label}`, { address: addr, ...b });
  return b;
}

const poolAtPin = await readPool('pin');
await readClock('pin');
check('pool fee_rate at pin', poolAtPin.fee_rate, 2500n);
check('pool tick_spacing at pin', poolAtPin.tick_spacing, 60);

// ---------- setup: manufactured capital (whale-transfer deals) ----------
fork.phase('setup');
const lp = await fork.ephemeral(800n * ONE_SUI);
const trader = await fork.ephemeral(500n * ONE_SUI);
note('actors', { lp: lp.address, trader: trader.address });

// ---------- exploit phase (manufactured flow labelled) ----------
fork.phase('exploit');
// Swap helper: flash_swap + exact repay. atob=true: USDC in; false: SUI in.
async function swap(actor, atob, amountIn, label) {
  const poolNow = await readPool(`pre-${label}`);
  const sqrtLimit = atob ? poolNow.current_sqrt_price / 2n : poolNow.current_sqrt_price * 2n;
  const tx = new Transaction();
  const [balA, balB, receipt] = tx.moveCall({
    target: `${CLMM}::pool::flash_swap`, typeArguments: [USDC, SUI],
    arguments: [tx.object(CONFIG), tx.object(POOL), tx.pure.bool(atob), tx.pure.bool(true),
      tx.pure.u64(amountIn), tx.pure.u128(sqrtLimit), tx.object('0x6')],
  });
  let payA, payB;
  if (atob) {
    const coins = await selectCoinObjects(fork, actor.address, USDC);
    if (!coins.length) throw new Error('no USDC coin to swap from');
    const [payCoin] = tx.splitCoins(tx.object(coins[0].objectId), [amountIn]);
    [payA] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [USDC], arguments: [payCoin] });
    [payB] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [SUI], arguments: [] });
  } else {
    const [payCoin] = tx.splitCoins(tx.gas, [amountIn]);
    [payB] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [SUI], arguments: [payCoin] });
    [payA] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC], arguments: [] });
  }
  tx.moveCall({ target: `${CLMM}::pool::repay_flash_swap`, typeArguments: [USDC, SUI],
    arguments: [tx.object(CONFIG), tx.object(POOL), payA, payB, receipt] });
  const [outA] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC], arguments: [balA] });
  const [outB] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [SUI], arguments: [balB] });
  tx.transferObjects([outA, outB], actor.address);
  const r = await actor.execute(tx, { minGasCoinTotal: amountIn + 10n * ONE_SUI });
  const ev = findEvent(r, '::pool::SwapEvent');
  note(`swap:${label}`, { digest: r.digest, atob, amountIn, event: ev?.fields ?? null,
    balanceChanges: r.balanceChanges ?? [] });
  const poolAfter = await readPool(`post-${label}`);
  return { r, ev: ev?.fields, poolBefore: poolNow, poolAfter };
}

// LP funding conversion (manufactured): 400 SUI -> USDC for the USDC leg.
await balances('lp-before-preswap', lp.address);
const pre = await swap(lp, false, 400n * ONE_SUI, 'lp-preswap-400SUI');
const lpAfterPre = await balances('lp-after-preswap', lp.address);

// Range straddling current tick, width 360 (6 spacings), in-range.
const tickNow = pre.poolAfter.current_tick_index.bits;
const TICK_LOWER = Math.floor(tickNow / 60) * 60 - 180;
const TICK_UPPER = TICK_LOWER + 360;
note('positionRange', { tickNow, TICK_LOWER, TICK_UPPER, liquidity: LIQUIDITY });

// Open + add, exact pay via receipt amounts (cetus-lp pattern).
const usdcCoins = await selectCoinObjects(fork, lp.address, USDC);
const tx1 = new Transaction();
const [pos] = tx1.moveCall({ target: `${CLMM}::pool::open_position`, typeArguments: [USDC, SUI],
  arguments: [tx1.object(CONFIG), tx1.object(POOL),
    tx1.pure.u32(TICK_LOWER), tx1.pure.u32(TICK_UPPER)] });
const [receipt] = tx1.moveCall({ target: `${CLMM}::pool::add_liquidity`, typeArguments: [USDC, SUI],
  arguments: [tx1.object(CONFIG), tx1.object(POOL), pos, tx1.pure.u128(LIQUIDITY), tx1.object('0x6')] });
const [amtA, amtB] = tx1.moveCall({ target: `${CLMM}::pool::add_liquidity_pay_amount`,
  typeArguments: [USDC, SUI], arguments: [receipt] });
const [usdcPay] = tx1.splitCoins(tx1.object(usdcCoins[0].objectId), [amtA]);
const [suiPay] = tx1.splitCoins(tx1.gas, [amtB]);
const [balA] = tx1.moveCall({ target: '0x2::coin::into_balance', typeArguments: [USDC], arguments: [usdcPay] });
const [balB] = tx1.moveCall({ target: '0x2::coin::into_balance', typeArguments: [SUI], arguments: [suiPay] });
tx1.moveCall({ target: `${CLMM}::pool::repay_add_liquidity`, typeArguments: [USDC, SUI],
  arguments: [tx1.object(CONFIG), tx1.object(POOL), balA, balB, receipt] });
tx1.transferObjects([pos], lp.address);
const r1 = await lp.execute(tx1, { minGasCoinTotal: 300n * ONE_SUI });
note('openAdd', { digest: r1.digest, events: evSummary(r1), balanceChanges: r1.balanceChanges ?? [] });
const posChange = (r1.effects?.changedObjects ?? []).find(
  (c) => String(c.objectType).endsWith('::position::Position'));
const positionId = posChange?.objectId ??
  findEvent(r1, '::pool::OpenPositionEvent')?.fields?.position;
if (!positionId) throw new Error('position id not found');
note('position', { positionId, owner: posChange?.outputOwner ?? null });
const lpAfterOpen = await balances('lp-after-open', lp.address);
const poolOpen = await readPool('after-open');
const infoOpen = await readPositionInfo('after-open', poolOpen.view.positionsTable, positionId);
check('positionInfo liquidity == Lp', infoOpen.liquidity, LIQUIDITY);
check('pool liquidity increased by Lp (in-range)',
  poolOpen.liquidity - pre.poolAfter.liquidity, LIQUIDITY);
check('fee_owned_a baseline', infoOpen.fee_owned_a, 0n);
check('fee_owned_b baseline', infoOpen.fee_owned_b, 0n);

// Manufactured fee-generating flow: trader swaps both directions.
await balances('trader-before', trader.address);
const swap1 = await swap(trader, false, 300_000_001_337n, 'trader-b2a-300SUI');
const traderMid = await balances('trader-after-swap1', trader.address);
const swap2Amount = traderMid.usdc > 160_000_000n ? 150_000_001n : traderMid.usdc - 10_000_000n;
const swap2 = await swap(trader, true, swap2Amount, 'trader-a2b-USDC');
await balances('trader-after-swap2', trader.address);
const poolSwapped = swap2.poolAfter;
check('tick stayed in position range',
  poolSwapped.current_tick_index.bits > TICK_LOWER &&
  poolSwapped.current_tick_index.bits < TICK_UPPER, true);
check('pool liquidity unchanged by swaps', poolSwapped.liquidity, poolOpen.liquidity);

// Per-swap fee accounting re-derivation (measured relations, asserted).
for (const [label, s, dir] of [['swap1-b2a', swap1, 'b'], ['swap2-a2b', swap2, 'a']]) {
  const fee = BigInt(s.ev.fee_amount);
  const amountIn = BigInt(s.ev.amount_in);
  const protocolDelta = dir === 'b'
    ? s.poolAfter.fee_protocol_coin_b - s.poolBefore.fee_protocol_coin_b
    : s.poolAfter.fee_protocol_coin_a - s.poolBefore.fee_protocol_coin_a;
  const growthDelta = dir === 'b'
    ? s.poolAfter.fee_growth_global_b - s.poolBefore.fee_growth_global_b
    : s.poolAfter.fee_growth_global_a - s.poolBefore.fee_growth_global_a;
  const lpFee = fee - protocolDelta - BigInt(s.ev.ref_amount ?? 0);
  note(`feeAccounting:${label}`, { amountIn, feeAmount: fee, refAmount: s.ev.ref_amount,
    steps: s.ev.steps, protocolDelta, lpFee, growthDelta,
    activeLiquidity: s.poolBefore.liquidity,
    feeRateFormulaFloor: (amountIn * 2500n) / 1_000_000n,
    feeRateFormulaCeil: (amountIn * 2500n + 999_999n) / 1_000_000n,
    protocolFormulaFloor: (fee * 2000n) / 10_000n,
    growthFormula: (lpFee * Q64) / s.poolBefore.liquidity });
  check(`${label} feeAmount == ceil(amountIn*feeRate/1e6)`,
    fee, (amountIn * 2500n + 999_999n) / 1_000_000n);
  check(`${label} protocolDelta == ceil(fee*protocolRate/1e4)`,
    protocolDelta, (fee * 2000n + 9_999n) / 10_000n);
  check(`${label} growthDelta == floor(lpFee*2^64/L)`,
    growthDelta, (lpFee * Q64) / s.poolBefore.liquidity);
}

// PositionInfo before collect: owed not yet crystallized.
const infoPreCollect = await readPositionInfo('pre-fee-collect',
  poolSwapped.view.positionsTable, positionId);
check('fee_growth_inside_a unchanged pre-collect',
  infoPreCollect.fee_growth_inside_a, infoOpen.fee_growth_inside_a);
check('fee_owned_a still baseline pre-collect', infoPreCollect.fee_owned_a, 0n);

// Predict collected fees from global growth delta since open.
const dGlobalA = poolSwapped.fee_growth_global_a - poolOpen.fee_growth_global_a;
const dGlobalB = poolSwapped.fee_growth_global_b - poolOpen.fee_growth_global_b;
const predictedFeeA = infoOpen.fee_owned_a + (LIQUIDITY * dGlobalA) / Q64;
const predictedFeeB = infoOpen.fee_owned_b + (LIQUIDITY * dGlobalB) / Q64;
note('feePrediction', { dGlobalA, dGlobalB, predictedFeeA, predictedFeeB });
check('predicted fee A > 0', predictedFeeA > 0n, true);
check('predicted fee B > 0', predictedFeeB > 0n, true);

const lpBeforeFeeCollect = await balances('lp-before-fee-collect', lp.address);
const txFee = new Transaction();
const [feeA, feeB] = txFee.moveCall({ target: `${CLMM}::pool::collect_fee`,
  typeArguments: [USDC, SUI],
  arguments: [txFee.object(CONFIG), txFee.object(POOL), txFee.object(positionId),
    txFee.pure.bool(true)] });
const [feeCoinA] = txFee.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC], arguments: [feeA] });
const [feeCoinB] = txFee.moveCall({ target: '0x2::coin::from_balance', typeArguments: [SUI], arguments: [feeB] });
txFee.transferObjects([feeCoinA, feeCoinB], lp.address);
const rFee = await lp.execute(txFee);
const feeEv = findEvent(rFee, '::pool::CollectFeeEvent');
note('collectFee', { digest: rFee.digest, event: feeEv?.fields ?? null,
  balanceChanges: rFee.balanceChanges ?? [] });
const lpAfterFeeCollect = await balances('lp-after-fee-collect', lp.address);
check('collected fee A (USDC balance delta) == predicted',
  lpAfterFeeCollect.usdc - lpBeforeFeeCollect.usdc, predictedFeeA);
check('CollectFeeEvent amount_a == predicted', feeEv.fields.amount_a, predictedFeeA);
check('CollectFeeEvent amount_b == predicted', feeEv.fields.amount_b, predictedFeeB);
const infoPostFee = await readPositionInfo('post-fee-collect',
  poolSwapped.view.positionsTable, positionId);
check('fee_growth_inside_a delta == global delta A',
  infoPostFee.fee_growth_inside_a - infoOpen.fee_growth_inside_a, dGlobalA);
check('fee_growth_inside_b delta == global delta B',
  infoPostFee.fee_growth_inside_b - infoOpen.fee_growth_inside_b, dGlobalB);
check('fee_owned_a reset', infoPostFee.fee_owned_a, 0n);
check('fee_owned_b reset', infoPostFee.fee_owned_b, 0n);

// ---------- rewards: warp, then collect every active rewarder ----------
const poolPreWarp = await readPool('pre-warp');
const clockPreWarp = await readClock('pre-warp');
note('rewardersPreWarp', poolPreWarp.view.rewarders);
// Warp is manufactured timing and caps the stamp RED under current
// stamp rules (mid-sequence cheatcode; phase-flipping it to 'setup'
// does not launder it — measured). It proves what 86400s of emission
// at pin state accrues, not that emissions, vault balance or pool
// liquidity stay constant over a real day. All Cetus calls themselves
// are permissionless entries by fresh ephemeral actors.
await fork.warp(WARP_SECONDS);
const clockPostWarp = await readClock('post-warp');
check('clock advanced by warp seconds (ms)', clockPostWarp - clockPreWarp,
  BigInt(WARP_SECONDS) * 1000n);
const infoPreReward = await readPositionInfo('pre-reward-collect',
  poolPreWarp.view.positionsTable, positionId);

const rewardCoins = poolPreWarp.rewarder_manager.rewarders.map((r) => '0x' + r.reward_coin.name);
// Vault balances (dynamic field by TypeName) — evidence the vault covers
// the payout; failure to read is logged, collect success is the proof.
async function vaultBalance(label, typeName) {
  try {
    const name = typeName;
    const field = await getDynamicField(fork,
      vaultLive.asMoveObject.contents.json.balances.id,
      { type: '0x1::type_name::TypeName',
        bcs: TypeName.serialize({ name }).toBytes() });
    const bal = U64.parse(field.value.bcs);
    note(`vaultBalance:${label}`, { typeName, balance: bal, fieldId: field.fieldId });
    return bal;
  } catch (e) {
    note(`vaultBalance:${label}`, { typeName, error: String(e).slice(0, 300) });
    return null;
  }
}
const vaultCetusPre = await vaultBalance('pre-reward-CETUS',
  poolPreWarp.rewarder_manager.rewarders[0].reward_coin.name);
const vaultSuiPre = await vaultBalance('pre-reward-SUI',
  poolPreWarp.rewarder_manager.rewarders[1].reward_coin.name);
const lpBeforeReward = await balances('lp-before-reward-collect', lp.address);
const txRew = new Transaction();
const rewCoins = [];
for (const rc of rewardCoins) {
  const [bal] = txRew.moveCall({ target: `${CLMM}::pool::collect_reward`,
    typeArguments: [USDC, SUI, rc],
    arguments: [txRew.object(CONFIG), txRew.object(POOL), txRew.object(positionId),
      txRew.object(VAULT), txRew.pure.bool(true), txRew.object('0x6')] });
  const [coin] = txRew.moveCall({ target: '0x2::coin::from_balance', typeArguments: [rc], arguments: [bal] });
  rewCoins.push(coin);
}
txRew.transferObjects(rewCoins, lp.address);
const rRew = await lp.execute(txRew);
note('collectReward', { digest: rRew.digest, events: evSummary(rRew),
  balanceChanges: rRew.balanceChanges ?? [] });
const lpAfterReward = await balances('lp-after-reward-collect', lp.address);
const poolPostReward = await readPool('post-reward-collect');
const infoPostReward = await readPositionInfo('post-reward-collect',
  poolPostReward.view.positionsTable, positionId);

// Exact reward verification per rewarder.
const dtWarpWindow = clockPostWarp / 1000n - poolPreWarp.rewarder_manager.last_updated_time;
note('rewardWindow', { dtWarpWindow,
  lastUpdatedPreWarp: poolPreWarp.rewarder_manager.last_updated_time,
  lastUpdatedPost: poolPostReward.rewarder_manager.last_updated_time,
  activeLiquidity: poolPreWarp.liquidity });
for (let i = 0; i < rewardCoins.length; i++) {
  const rc = rewardCoins[i];
  const label = rc.endsWith('::CETUS') ? 'CETUS' : rc.endsWith('::SUI') ? 'SUI' : rc;
  const growthOpen = poolOpen.rewarder_manager.rewarders[i].growth_global;
  const growthPreWarp = poolPreWarp.rewarder_manager.rewarders[i].growth_global;
  const growthPost = poolPostReward.rewarder_manager.rewarders[i].growth_global;
  const emissions = poolPreWarp.rewarder_manager.rewarders[i].emissions_per_second;
  const insideBase = infoOpen.rewards[i];
  const insidePost = infoPostReward.rewards[i];
  const dInside = insidePost.growth_inside - insideBase.growth_inside;
  const predicted = insideBase.amount_owned + (LIQUIDITY * dInside) / Q64;
  const collectedDelta = label === 'CETUS'
    ? lpAfterReward.cetus - lpBeforeReward.cetus : null;
  note(`reward:${label}`, { coin: rc, emissionsPerSecond: emissions, growthOpen,
    growthPreWarp, growthPost, dInside, insideBase, insidePost, predicted, collectedDelta });
  check(`reward ${label} emissions > 0 (active)`, emissions > 0n, true);
  check(`reward ${label} inside delta == global delta since open`,
    dInside, growthPost - growthOpen);
  check(`reward ${label} warp-window growth == floor(emissions*dt/L)`,
    growthPost - growthPreWarp, (emissions * dtWarpWindow) / poolPreWarp.liquidity);
  check(`reward ${label} predicted > 0`, predicted > 0n, true);
  if (collectedDelta !== null)
    check(`reward ${label} collected (balance delta) == predicted`, collectedDelta, predicted);
  check(`reward ${label} amount_owned reset`, insidePost.amount_owned, 0n);
  results.steps[`rewardPredicted:${label}`] = predicted.toString();
}
// SUI reward collected: balance delta + gas; use balanceChanges + event.
function netGas(r) {
  const g = r.effects?.gasUsed;
  if (!g) return null;
  return BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate);
}
note('collectFeeGas', { gasUsed: rFee.effects?.gasUsed ?? null, netGas: netGas(rFee) });
check('collected fee B (SUI delta + gas) == predicted',
  (lpAfterFeeCollect.sui - lpBeforeFeeCollect.sui) + netGas(rFee), predictedFeeB);
note('collectRewardGas', { gasUsed: rRew.effects?.gasUsed ?? null, netGas: netGas(rRew) });
check('collected reward SUI (balance delta + gas) == predicted',
  (lpAfterReward.sui - lpBeforeReward.sui) + netGas(rRew),
  BigInt(results.steps['rewardPredicted:SUI']));
const vaultCetusPost = await vaultBalance('post-reward-CETUS',
  poolPreWarp.rewarder_manager.rewarders[0].reward_coin.name);
const vaultSuiPost = await vaultBalance('post-reward-SUI',
  poolPreWarp.rewarder_manager.rewarders[1].reward_coin.name);
if (vaultCetusPre !== null && vaultCetusPost !== null)
  check('vault CETUS decrease == collected CETUS reward',
    vaultCetusPre - vaultCetusPost, BigInt(results.steps['rewardPredicted:CETUS']));
if (vaultSuiPre !== null && vaultSuiPost !== null)
  check('vault SUI decrease == collected SUI reward',
    vaultSuiPre - vaultSuiPost, BigInt(results.steps['rewardPredicted:SUI']));
const suiRewardChange = (rRew.balanceChanges ?? [])
  .find((c) => c.address === lp.address && String(c.coinType).endsWith('::sui::SUI'));
note('suiRewardBalanceChange', suiRewardChange ?? null);

// ---------- remove + close ----------
const lpBeforeRemove = await balances('lp-before-remove', lp.address);
const tx2 = new Transaction();
const [remA, remB] = tx2.moveCall({ target: `${CLMM}::pool::remove_liquidity`,
  typeArguments: [USDC, SUI],
  arguments: [tx2.object(CONFIG), tx2.object(POOL), tx2.object(positionId),
    tx2.pure.u128(LIQUIDITY), tx2.object('0x6')] });
const [remCoinA] = tx2.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC], arguments: [remA] });
const [remCoinB] = tx2.moveCall({ target: '0x2::coin::from_balance', typeArguments: [SUI], arguments: [remB] });
tx2.transferObjects([remCoinA, remCoinB], lp.address);
const r2 = await lp.execute(tx2);
note('remove', { digest: r2.digest, events: evSummary(r2), balanceChanges: r2.balanceChanges ?? [] });
await balances('lp-after-remove', lp.address);
const tx3 = new Transaction();
tx3.moveCall({ target: `${CLMM}::pool::close_position`, typeArguments: [USDC, SUI],
  arguments: [tx3.object(CONFIG), tx3.object(POOL), tx3.object(positionId)] });
const r3 = await lp.execute(tx3);
note('close', { digest: r3.digest, events: evSummary(r3) });
await balances('lp-final', lp.address);
const poolFinal = await readPool('final');
check('pool liquidity back to pre-open after remove',
  poolFinal.liquidity, pre.poolAfter.liquidity);
await balances('trader-final', trader.address);

results.pin = { checkpoint: CHECKPOINT, timestamp: PIN_TS, epoch: latest.epoch.epochId };
results.position = { positionId, tickLower: TICK_LOWER, tickUpper: TICK_UPPER,
  liquidity: LIQUIDITY.toString() };
results.fees = { predictedFeeA: predictedFeeA.toString(), predictedFeeB: predictedFeeB.toString(),
  dGlobalA: dGlobalA.toString(), dGlobalB: dGlobalB.toString() };
results.taint = fork.taint;
results.journal = fork.journal;
const stamp = computeStamp(fork.taint, { pinnedAt: PIN_TS, now: Date.now(),
  journal: fork.journal, forkedAtCheckpoint: CHECKPOINT });
results.stamp = stamp;
console.log('taint', J(fork.taint));
console.log('journal', J(fork.journal));
console.log('STAMP', formatStamp(stamp));
console.log('stamp detail', J(stamp));
console.log(`CHECKS ${results.checks.filter((c) => c.ok).length}/${results.checks.length} passed`);
writeFileSync(new URL('./results.json', import.meta.url),
  JSON.stringify(results, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2) + '\n');
await Promise.race([fork.close(), new Promise((r) => setTimeout(r, 5000))]);
process.exit(failures ? 2 : 0);
