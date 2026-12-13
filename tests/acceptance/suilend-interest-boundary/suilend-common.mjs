// SuiForge Wave 12 Track A — Suilend helpers. By SuiZero.
// IDs GraphQL/SDK-verified in acceptance suilend README + wave12 scans.
import { Transaction } from '@mysten/sui/transactions';
export const PKG = '0xcb4f73954ee5b1429af01cd19e4175e3a93c4df3a663a65d79912b92599eb729';
export const ORIG = '0xf95b06141ed4a174f239417323bde3f209b972f5930d8521ea38a52aff3a6ddf';
export const LM = '0x84030d26d85eaa7035084a057f2f11f701b7e2e4eda87551becbc7c97505ece1';
export const MAIN_POOL = `${ORIG}::suilend::MAIN_POOL`;
export const SUI = '0x2::sui::SUI';
export const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
export const PRICE_SUI = '0x89b2add829cb6fcd017153fff428bc9faec4d06d643ecfc435af5b55a9e987f0';
export const PRICE_USDC = '0x6ddfc6f9921e55998cbc2e68f78eba897981d79ac17f66c5277bc38954a2a3f8';
export const WHALE = '0xc69be1643c03894535d653664282da5ef18ecce0c996c634d2cf012f0c66eb6f';
export const ENGINE = process.env.SUIFORGE_ENGINE;
export const J = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
export const call = (tx, fn, typeArguments, args) =>
  tx.moveCall({ target: `${PKG}::lending_market::${fn}`, typeArguments, arguments: args });
export function refreshTx() {
  const tx = new Transaction();
  call(tx, 'refresh_reserve_price_pro_compatible', [MAIN_POOL], [tx.object(LM), tx.pure.u64(0n), tx.object('0x6'), tx.object(PRICE_SUI)]);
  call(tx, 'refresh_reserve_price_pro_compatible', [MAIN_POOL], [tx.object(LM), tx.pure.u64(7n), tx.object('0x6'), tx.object(PRICE_USDC)]);
  return tx;
}
export const evTypes = (r) => ((r.events?.events) ?? r.events ?? []).map(e => e.eventType ?? e.type);
export const abortInfo = (e) => ({ digest: e?.digest ?? e?.result?.digest,
  abortCode: e?.abortCode !== undefined ? String(e.abortCode) : undefined,
  description: e?.description, message: String(e?.message ?? e).slice(0, 500) });
