// SuiForge Wave 12 Track D — DeepBook market order / swap / DEEP fee / self-match.
// By SuiZero. Locally forked mainnet state only; exact state/execution at pin,
// not network/time/randomness/economics. Manufactured setup inputs cap stamp.
// IDs GraphQL/indexer-verified 2026-12-13 (see ../evidence/):
//  DeepBook pkg v9, SUI_USDC pool, DEEP_SUI pool, DEEP coin type.
import { createFork, selectCoinObjects } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { Transaction } from '@mysten/sui/transactions';

const PIN = Number(process.env.PIN);
const PIN_TS = process.env.PIN_TS;
const PRICE = BigInt(process.env.PRICE); // inside spread at pin, tick multiple 100
if (!PIN || !PRICE) throw new Error('PIN and PRICE env required');
const PKG = '0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8';
const ORIG = '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809';
const POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407'; // SUI_USDC
const POOL_INNER = '0x50997b5f1f6401674d3d881a61e09a71776ee19cd8b83114a0a21b3a82f130b5';
const DEEP_POOL = '0xb663828d6217467c8a1838a03793da896cbe745b150ebd57d82f814ca579fc22'; // DEEP_SUI
const DEEP_POOL_INNER = '0x0671fe438ef3a2291aa3a5d469a956a3579d54ed16f08d9402a75cb481ebcc89';
const SUI = '0x2::sui::SUI';
const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const DEEP = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';
const BM_TYPE = `${ORIG}::balance_manager::BalanceManager`;
const WHALE = '0xcde6dbe01902be1f200ff03dbbd149e586847be8cee15235f82750d9b06c0e04';
const J = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
let asserts = 0;
function assert(cond, msg) { asserts++; console.log((cond ? 'ASSERT-OK ' : 'ASSERT-FAIL ') + msg); if (!cond) throw new Error('assert failed: ' + msg); }

const fork = await createFork({
  checkpoint: PIN, port: 19241, dataDir: '.suiforge-deepbook-market/data', whale: WHALE,
  seedAddresses: [WHALE],
  seedObjects: [POOL, DEEP_POOL, '0x6'],
});
const status = await fork.status();
console.log('fork status', J(status), 'PRICE', PRICE.toString());
const expire = BigInt(status.timestampMs) + 86_400_000n;

// event decoding (layouts from Wave 11 deepbook-fill proof)
function reader(bytes) { let o = 0; const take = (n) => { const b = bytes.slice(o, o + n); o += n; return b; };
  const uint = (n) => { let v = 0n; take(n).forEach((b, i) => { v |= BigInt(b) << BigInt(8 * i); }); return v; };
  return { id: () => '0x' + [...take(32)].map((b) => b.toString(16).padStart(2, '0')).join(''),
    u64: () => uint(8), u128: () => uint(16), bool: () => take(1)[0] !== 0 }; }
function eventBytes(e) { const v = e.contents?.value ?? e.parsedJson ?? e.contents;
  if (Array.isArray(v)) return Uint8Array.from(v);
  if (v && typeof v === 'object') return Uint8Array.from(Object.values(v)); return new Uint8Array(); }
const evList = (r) => r.events?.events ?? r.events ?? [];
const evType = (e) => e.eventType ?? e.type ?? '';
function decodeFilled(e) { const r = reader(eventBytes(e)); return {
  pool_id: r.id(), maker_order_id: r.u128(), taker_order_id: r.u128(),
  maker_client_order_id: r.u64(), taker_client_order_id: r.u64(), price: r.u64(),
  taker_is_bid: r.bool(), taker_fee: r.u64(), taker_fee_is_deep: r.bool(),
  maker_fee: r.u64(), maker_fee_is_deep: r.bool(), base_quantity: r.u64(),
  quote_quantity: r.u64(), maker_balance_manager_id: r.id(),
  taker_balance_manager_id: r.id(), timestamp: r.u64() }; }
function decodeCanceled(e) { const r = reader(eventBytes(e)); return {
  balance_manager_id: r.id(), pool_id: r.id(), order_id: r.u128(),
  client_order_id: r.u64(), trader: r.id(), price: r.u64(), is_bid: r.bool(),
  original_quantity: r.u64(), base_asset_quantity_canceled: r.u64(), timestamp: r.u64() }; }
function logEvents(label, r) {
  console.log(label, 'digest', r.digest, 'events', evList(r).map(evType).join(' | '));
  for (const e of evList(r)) {
    if (evType(e).endsWith('::OrderFilled')) console.log(label, 'OrderFilled', J(decodeFilled(e)));
    if (evType(e).endsWith('::OrderCanceled')) console.log(label, 'OrderCanceled', J(decodeCanceled(e)));
  }
  console.log(label, 'balanceChanges', J(r.balanceChanges ?? []));
  console.log(label, 'gasUsed', J(r.effects?.gasUsed ?? null));
}
async function tryExecute(label, actor, tx) {
  try { const r = await actor.execute(tx); logEvents(label, r); return r; }
  catch (e) { console.log(label, 'ABORT/ERROR', String(e).slice(0, 1200)); return null; }
}
async function pickCoin(actor, coinType, amount, tx) {
  const coins = await selectCoinObjects(fork, actor.address, coinType);
  console.log('wallet coins', coinType, J(coins.map((c) => ({ id: c.objectId ?? c.id, balance: c.balance }))));
  const big = coins[0]; if (!big) throw new Error('no coin ' + coinType);
  return tx.splitCoins(tx.object(big.objectId ?? big.id), [amount])[0];
}
async function createBm(actor, deposits) {
  const tx = new Transaction();
  const bm = tx.moveCall({ target: `${PKG}::balance_manager::new`, arguments: [] });
  for (const d of deposits) {
    const coin = d.fromGas ? tx.splitCoins(tx.gas, [d.amount])[0] : await pickCoin(actor, d.coinType, d.amount, tx);
    tx.moveCall({ target: `${PKG}::balance_manager::deposit`, typeArguments: [d.coinType], arguments: [bm, coin] });
  }
  tx.moveCall({ target: '0x2::transfer::public_share_object', typeArguments: [BM_TYPE], arguments: [bm] });
  const r = await actor.execute(tx);
  const bmId = (r.effects?.changedObjects ?? []).filter((c) => String(c.objectType).includes('::balance_manager::BalanceManager')).map((c) => c.objectId)[0];
  console.log('BM created', bmId, 'digest', r.digest); return bmId;
}
async function withdrawAll(actor, bmId, coinType, label) {
  const before = await fork.balance(actor.address, coinType);
  const tx = new Transaction();
  const out = tx.moveCall({ target: `${PKG}::balance_manager::withdraw_all`, typeArguments: [coinType], arguments: [tx.object(bmId)] });
  tx.transferObjects([out], actor.address);
  const r = await actor.execute(tx);
  const after = await fork.balance(actor.address, coinType);
  const g = r.effects.gasUsed; const netGas = BigInt(g.computationCost) + BigInt(g.storageCost) - BigInt(g.storageRebate);
  const exact = coinType === SUI ? (after - before) + netGas : (after - before);
  console.log(`${label} withdraw_all ${coinType} digest=${r.digest} walletDelta=${after - before} netGas=${netGas} BMexact=${exact}`);
  return exact;
}
function limitOrderTx(bmId, { clientId, isBid, qty, selfMatch = 0, payDeep = false, price = PRICE }) {
  const tx = new Transaction();
  const proof = tx.moveCall({ target: `${PKG}::balance_manager::generate_proof_as_owner`, arguments: [tx.object(bmId)] });
  tx.moveCall({ target: `${PKG}::pool::place_limit_order`, typeArguments: [SUI, USDC], arguments: [
    tx.object(POOL), tx.object(bmId), proof, tx.pure.u64(clientId), tx.pure.u8(0),
    tx.pure.u8(selfMatch), tx.pure.u64(price), tx.pure.u64(qty), tx.pure.bool(isBid),
    tx.pure.bool(payDeep), tx.pure.u64(expire), tx.object('0x6')] });
  return tx;
}
function cancelAllTx(bmId) {
  const tx = new Transaction();
  const proof = tx.moveCall({ target: `${PKG}::balance_manager::generate_proof_as_owner`, arguments: [tx.object(bmId)] });
  tx.moveCall({ target: `${PKG}::pool::cancel_all_orders`, typeArguments: [SUI, USDC],
    arguments: [tx.object(POOL), tx.object(bmId), proof, tx.object('0x6')] });
  return tx;
}

// ---------- setup (manufactured funding, caps stamp) ----------
fork.phase('setup');
const maker = await fork.ephemeral(5_000_000_000n);
const taker = await fork.ephemeral(5_000_000_000n);
const selfTrader = await fork.ephemeral(5_000_000_000n);
const swapper = await fork.ephemeral(3_000_000_000n);
for (const a of [taker, selfTrader, swapper]) console.log('usdc deal', J(await fork.dealCoin(a.address, USDC, 5_000_000n)));
console.log('maker', maker.address, 'taker', taker.address, 'self', selfTrader.address, 'swapper', swapper.address);

fork.phase('exploit');
// ---------- 1. Acquire DEEP on fork via DEEP_SUI swap entrypoint ----------
{
  const tx = new Transaction();
  const [suiIn] = tx.splitCoins(tx.gas, [1_000_000_000n]); // 1 SUI quote in
  const zeroDeep = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DEEP], arguments: [] });
  const [deepOut, suiLeft, deepLeft] = tx.moveCall({
    target: `${PKG}::pool::swap_exact_quote_for_base`, typeArguments: [DEEP, SUI],
    arguments: [tx.object(DEEP_POOL), suiIn, zeroDeep, tx.pure.u64(10_000_000n), tx.object('0x6')] });
  tx.transferObjects([deepOut, suiLeft, deepLeft], taker.address);
  const r = await tryExecute('acquire-DEEP swap_exact_quote_for_base DEEP_SUI 1SUI', taker, tx);
  assert(r, 'DEEP acquisition swap executed');
  console.log('taker DEEP balance', (await fork.balance(taker.address, DEEP)).toString());
  assert((await fork.balance(taker.address, DEEP)) >= 10_000_000n, 'acquired >=10 DEEP on fork');
}
// refresh DEEP price point for SUI_USDC from DEEP_SUI pool (intended maintenance call)
{
  const tx = new Transaction();
  tx.moveCall({ target: `${PKG}::pool::add_deep_price_point`, typeArguments: [SUI, USDC, DEEP, SUI],
    arguments: [tx.object(POOL), tx.object(DEEP_POOL), tx.object('0x6')] });
  await tryExecute('add_deep_price_point SUI_USDC<-DEEP_SUI', taker, tx);
}
// ---------- 2. Maker ask inside spread, taker MARKET bid paying DEEP ----------
const makerBm = await createBm(maker, [{ coinType: SUI, amount: 3_000_000_000n, fromGas: true }]);
const takerBm = await createBm(taker, [
  { coinType: USDC, amount: 2_000_000n },
  { coinType: DEEP, amount: 10_000_000n },
]);
const rAsk = await tryExecute('maker ask 2SUI limit', maker,
  limitOrderTx(makerBm, { clientId: 1001n, isBid: false, qty: 2_000_000_000n }));
assert(rAsk && !evList(rAsk).some((e) => evType(e).endsWith('::OrderFilled')), 'maker ask rested inside spread, no fill');
let takerFill;
{
  const tx = new Transaction();
  const proof = tx.moveCall({ target: `${PKG}::balance_manager::generate_proof_as_owner`, arguments: [tx.object(takerBm)] });
  tx.moveCall({ target: `${PKG}::pool::place_market_order`, typeArguments: [SUI, USDC], arguments: [
    tx.object(POOL), tx.object(takerBm), proof, tx.pure.u64(2002n), tx.pure.u8(0),
    tx.pure.u64(1_000_000_000n), tx.pure.bool(true), tx.pure.bool(true), tx.object('0x6')] });
  const r = await tryExecute('taker MARKET bid 1SUI pay_with_deep=true', taker, tx);
  assert(r, 'market order executed');
  const fills = evList(r).filter((e) => evType(e).endsWith('::OrderFilled')).map(decodeFilled);
  assert(fills.length === 1, `exactly one market fill (got ${fills.length})`);
  takerFill = fills[0];
  assert(takerFill.maker_balance_manager_id === makerBm && takerFill.taker_balance_manager_id === takerBm, 'market fill maker/taker BMs ours');
  assert(takerFill.price === PRICE && takerFill.base_quantity === 1_000_000_000n && takerFill.quote_quantity === PRICE, 'market fill price/base/quote exact');
  console.log(`MARKET+DEEP fee: taker_fee=${takerFill.taker_fee} is_deep=${takerFill.taker_fee_is_deep} maker_fee=${takerFill.maker_fee} maker_is_deep=${takerFill.maker_fee_is_deep}`);
  assert(takerFill.taker_fee_is_deep === true && takerFill.taker_fee > 0n, 'taker fee charged in DEEP');
}
// cancel maker remainder, exact BM balances
const rCancel = await tryExecute('maker cancel remainder', maker, cancelAllTx(makerBm));
assert(rCancel, 'maker cancel executed');
const mSui = await withdrawAll(maker, makerBm, SUI, 'maker');
const mUsdc = await withdrawAll(maker, makerBm, USDC, 'maker');
const tSui = await withdrawAll(taker, takerBm, SUI, 'taker');
const tUsdc = await withdrawAll(taker, takerBm, USDC, 'taker');
const tDeep = await withdrawAll(taker, takerBm, DEEP, 'taker');
console.log(`BM exact maker SUI=${mSui} USDC=${mUsdc} | taker SUI=${tSui} USDC=${tUsdc} DEEP=${tDeep}`);
assert(mSui === 2_000_000_000n, 'maker BM SUI exact 2');
assert(mUsdc === PRICE - (takerFill.maker_fee_is_deep ? 0n : takerFill.maker_fee), 'maker BM USDC exact proceeds-fee');
assert(tSui === 1_000_000_000n, 'taker BM SUI exact 1 (market buy)');
assert(tUsdc === 2_000_000n - PRICE, 'taker BM USDC exact: no quote fee (fee in DEEP)');
assert(tDeep === 10_000_000n - takerFill.taker_fee, 'taker BM DEEP exact: deposit - DEEP fee');

// ---------- 3. Self-match: same BM, options 0/1/2 ----------
const selfBm = await createBm(selfTrader, [
  { coinType: SUI, amount: 4_000_000_000n, fromGas: true },
  { coinType: USDC, amount: 3_000_000n },
]);
for (const opt of [0, 1, 2]) {
  const rA = await tryExecute(`self[${opt}] rest ask 1SUI`, selfTrader,
    limitOrderTx(selfBm, { clientId: BigInt(3000 + opt * 10), isBid: false, qty: 1_000_000_000n }));
  if (!rA) { console.log(`self[${opt}] ask failed, skipping crossing`); continue; }
  assert(!evList(rA).some((e) => evType(e).endsWith('::OrderFilled')), `self[${opt}] ask rested`);
  const rB = await tryExecute(`self[${opt}] crossing bid 1SUI self_matching=${opt}`, selfTrader,
    limitOrderTx(selfBm, { clientId: BigInt(3001 + opt * 10), isBid: true, qty: 1_000_000_000n, selfMatch: opt }));
  if (rB) {
    const fills = evList(rB).filter((e) => evType(e).endsWith('::OrderFilled')).map(decodeFilled);
    const cancels = evList(rB).filter((e) => evType(e).endsWith('::OrderCanceled')).map(decodeCanceled);
    console.log(`self[${opt}] RESULT fills=${fills.length} cancels=${cancels.length} ` +
      fills.map((f) => `makerBM==takerBM:${f.maker_balance_manager_id === f.taker_balance_manager_id} fee=${f.taker_fee} is_deep=${f.taker_fee_is_deep}`).join(' ') +
      cancels.map((c) => `canceled client=${c.client_order_id} qty=${c.base_asset_quantity_canceled} is_bid=${c.is_bid}`).join(' '));
    if (opt === 0) assert(fills.length === 1 && fills[0].maker_balance_manager_id === selfBm && fills[0].taker_balance_manager_id === selfBm,
      'self-match option 0: own order filled against itself');
  } else console.log(`self[${opt}] RESULT crossing bid aborted (see ABORT line)`);
  await tryExecute(`self[${opt}] cleanup cancel_all`, selfTrader, cancelAllTx(selfBm));
}
const sSui = await withdrawAll(selfTrader, selfBm, SUI, 'self');
const sUsdc = await withdrawAll(selfTrader, selfBm, USDC, 'self');
console.log(`self BM exact final SUI=${sSui} USDC=${sUsdc} (deposited 4 SUI / 3 USDC; delta = fees paid)`);

// ---------- 4. Swap entrypoints vs real book (zero DEEP fee coin) ----------
{
  const tx = new Transaction();
  const usdcIn = await pickCoin(swapper, USDC, 600_000n, tx);
  const zeroDeep = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DEEP], arguments: [] });
  const [baseOut, quoteLeft, deepLeft] = tx.moveCall({
    target: `${PKG}::pool::swap_exact_quote_for_base`, typeArguments: [SUI, USDC],
    arguments: [tx.object(POOL), usdcIn, zeroDeep, tx.pure.u64(1_000_000_000n), tx.object('0x6')] });
  tx.transferObjects([baseOut, quoteLeft, deepLeft], swapper.address);
  const before = await fork.balance(swapper.address, SUI);
  const r = await tryExecute('swap_exact_quote_for_base 0.6USDC->SUI zero-DEEP', swapper, tx);
  assert(r, 'swap quote->base executed vs real book');
  const fills = evList(r).filter((e) => evType(e).endsWith('::OrderFilled')).map(decodeFilled);
  console.log('swap fills vs real book:', J(fills));
  console.log('swapper SUI before/after (incl gas)', before.toString(), (await fork.balance(swapper.address, SUI)).toString(),
    'USDC', (await fork.balance(swapper.address, USDC)).toString());
}
{
  const tx = new Transaction();
  const [suiIn] = tx.splitCoins(tx.gas, [1_000_000_000n]);
  const zeroDeep = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DEEP], arguments: [] });
  const [quoteOut, baseLeft, deepLeft] = tx.moveCall({
    target: `${PKG}::pool::swap_exact_base_for_quote`, typeArguments: [SUI, USDC],
    arguments: [tx.object(POOL), suiIn, zeroDeep, tx.pure.u64(500_000n), tx.object('0x6')] });
  tx.transferObjects([quoteOut, baseLeft, deepLeft], swapper.address);
  const r = await tryExecute('swap_exact_base_for_quote 1SUI->USDC zero-DEEP', swapper, tx);
  assert(r, 'swap base->quote executed vs real book');
  const fills = evList(r).filter((e) => evType(e).endsWith('::OrderFilled')).map(decodeFilled);
  console.log('swap fills vs real book:', J(fills));
  console.log('swapper balances SUI', (await fork.balance(swapper.address, SUI)).toString(),
    'USDC', (await fork.balance(swapper.address, USDC)).toString());
}
console.log('asserts passed', asserts);
console.log('taint', J(fork.taint));
const stamp = computeStamp(fork.taint, { pinTimestampMs: Date.parse(PIN_TS), judgedAtMs: Date.now() });
console.log('STAMP', formatStamp(stamp));
console.log('stamp detail', J(stamp));
await Promise.race([fork.close(), new Promise((r) => setTimeout(r, 5000))]);
process.exit(0);
