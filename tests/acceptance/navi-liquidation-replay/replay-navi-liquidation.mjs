// SuiForge Wave 12 Track A — event-capture liquidation replay (Navi).
// By SuiZero. Locally forked Sui mainnet state, pinned one checkpoint
// before a real mainnet liquidation tx; the exact mainnet PTB (fetched via
// GraphQL transactionJson, navi-liq-tx.json) is reconstructed and
// executed permissionlessly as a fresh ephemeral. Only manufactured step:
// setup-phase gas funding (impersonated transfer of a seeded coin object,
// because address enumeration at this pin has aged out of the archive).
// Stamp therefore caps at YELLOW, never GREEN. Exact state/execution —
// not network/time/randomness/economics.
import { readFileSync, writeFileSync } from 'node:fs';
import { createFork, fetchObjects } from 'suiforge';
import { computeStamp, formatStamp } from 'suiforge/stamp';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

const PIN = 355353188; // one before liquidation checkpoint 355353189
const SRC_DIGEST = '6iiw2m6VFoEj7s4Z4oLCi23cCTkcFYtmqryTshNoYfkY';
const SENDER = '0xf0d493fd1bf63ebce692f67fadea410807ea31b5e2a410033c59b0eac0315263';
const GAS_COIN = '0xe5d4b9a1f709dde77ab1b11f40a4a3935219d290afc0c7e47cad1739f25c0319'; // sender SUI coin, GraphQL-verified live
const OBLIGATION = '0xbb4e2f4b6205c2e2a2db47aeb4f830796ec7c005f88537ee775986639bc442fe'; // Navi storage (already a shared input)
const AUSD = '0x2053d08c1e2bd02791056171aab0fd12bd7cd7efad2ab8f6b9c8902f14df2ff2::ausd::AUSD';
const WAL = '0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL';
const SUI = '0x2::sui::SUI';
const J = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));

const src = JSON.parse(readFileSync(new URL('./navi-liq-tx.json', import.meta.url))).transaction;
const pt = src.transactionJson.kind.programmableTransaction;
const sharedIds = [...new Set(pt.inputs.filter(i => i.kind === 'SHARED').map(i => i.objectId))];
console.log('source', SRC_DIGEST, src.effects.timestamp, 'checkpoint', src.effects.checkpoint.sequenceNumber);
console.log('shared inputs', sharedIds.length, sharedIds);

const fork = await createFork({ network: 'mainnet', checkpoint: PIN, port: 19313,
  dataDir: process.env.DATA_DIR ?? '.data-replay-navi', seedAddresses: [], // sender enumeration at fresh pin is huge (bot); gas coin seeded by id
  seedObjects: [...sharedIds, OBLIGATION, GAS_COIN], whale: SENDER,
  binaryPath: process.env.SUIFORGE_ENGINE /* startTimeoutMs not exposed by createFork (engine ForkConfig only) — see docs/limitations.md */ });
const status = await fork.status();
console.log('fork status', J(status));
const { objects } = await fetchObjects(fork, [GAS_COIN, OBLIGATION]);
for (const [id, o] of objects) console.log('seeded', id, o ? `${o.type} v${o.version} owner=${J(o.owner)}` : 'MISSING');

const results = { pin: PIN, sourceDigest: SRC_DIGEST, status };
try {
  fork.phase('setup');
  const user = fork.signedActor(Ed25519Keypair.generate()); // fresh, unfunded
  console.log('signed ephemeral', user.address);
  // Fund gas: impersonated sender transfers the seeded coin (setup taint).
  const whale = fork.as(SENDER);
  console.log('impersonate actor', whale?.address ?? whale);
  const gasRef = objects.get(GAS_COIN);
  const fundTx = new Transaction();
  fundTx.setGasPayment([{ objectId: GAS_COIN, version: String(gasRef.version), digest: gasRef.digest }]);
  const [split] = fundTx.splitCoins(fundTx.gas, [1_000_000_000n]);
  fundTx.transferObjects([split], user.address);
  const fr = await whale.execute(fundTx);
  console.log('fund changed', J(fr.effects?.changedObjects ?? []).slice(0,1500));
  console.log('fund digest', fr.digest, 'user SUI', String(await fork.balance(user.address, SUI)));
  results.fundDigest = fr.digest; results.user = user.address;
  results.userSuiBefore = String(await fork.balance(user.address, SUI));

  // Reconstruct exact PTB.
  const tx = new Transaction();
  const inputs = pt.inputs.map(inp => {
    if (inp.kind === 'PURE') return tx.pure(Buffer.from(inp.pure, 'base64'));
    if (inp.kind === 'SHARED') return tx.object(inp.objectId);
    if (inp.kind === 'FUNDS_WITHDRAWAL') return null; // substituted at redeem_funds command
    throw new Error('unsupported input ' + J(inp));
  });
  const arg = (a) => {
    if (a.kind === 'INPUT') return inputs[a.input];
    if (a.kind === 'RESULT') return a.subresult !== undefined ? results_[a.result][a.subresult] : results_[a.result];
    if (a.kind === 'GAS_COIN') return tx.gas;
    throw new Error('unsupported arg ' + J(a));
  };
  const results_ = [];
  for (const c of pt.commands) {
    const [kind, v] = Object.entries(c)[0];
    if (kind === 'moveCall' && v.function === 'redeem_funds') {
      // mainnet: coin::redeem_funds(FUNDS_WITHDRAWAL 2 MIST from sender address balance)
      // fork substitute: split 2 MIST from gas (same amount, own funds)
      const amt = BigInt(pt.inputs[v.arguments[0].input].fundsWithdrawal.amount);
      const [c] = tx.splitCoins(tx.gas, [amt]); results_.push(c);
    } else if (kind === 'mergeCoins') {
      results_.push(tx.mergeCoins(arg(v.coin), v.coinsToMerge.map(arg)));
    } else if (kind === 'moveCall') {
      results_.push(tx.moveCall({ target: `${v.package}::${v.module}::${v.function}`,
        typeArguments: v.typeArguments ?? [], arguments: (v.arguments ?? []).map(arg) }));
    } else if (kind === 'transferObjects') {
      results_.push(tx.transferObjects(v.objects.map(arg), arg(v.address)));
    } else throw new Error('unsupported command ' + kind);
  }
  const userCoin = (fr.effects?.changedObjects ?? []).find(c =>
    String(c.objectType).includes('::coin::Coin<') && (c.outputOwner?.address ?? c.outputOwner?.AddressOwner) === user.address)
    ?? (fr.effects?.changedObjects ?? []).find(c => String(c.objectType).includes('::coin::Coin<'));
  console.log('user gas coin candidate', J(userCoin));
  if (userCoin) tx.setGasPayment([{ objectId: userCoin.objectId,
    version: String(userCoin.outputVersion ?? userCoin.version), digest: userCoin.outputDigest ?? userCoin.digest }]);
  fork.phase('exploit');
  // Execute may RPC-timeout while engine lazily fetches unseeded DFs from
  // archive; snapshot/revert + retry with warm cache (state restored).
  let r;
  for (let attemptN = 1; ; attemptN++) {
    const snap = await fork.snapshot();
    try { r = await user.execute(tx); console.log('execute attempt', attemptN, 'ok'); break; }
    catch (e) {
      console.log('execute attempt', attemptN, 'failed', String(e).slice(0, 200));
      await fork.revert(snap);
      if (attemptN >= 4) throw e;
    }
  }
  console.log('REPLAY digest', r.digest);
  console.log('balanceChanges', J(r.balanceChanges ?? []));
  const evs = (r.events?.events ?? r.events ?? []).map(e => e.eventType ?? e.type);
  console.log('events', J(evs));
  console.log('user SUI after', String(await fork.balance(user.address, SUI)),
    'AUSD', String(await fork.balance(user.address, AUSD)),
    'WAL', String(await fork.balance(user.address, WAL)));
  results.replayDigest = r.digest; results.balanceChanges = r.balanceChanges;
  results.events = evs;
  results.userSuiAfter = String(await fork.balance(user.address, SUI));
  results.userAusdAfter = String(await fork.balance(user.address, AUSD));
  results.userWalAfter = String(await fork.balance(user.address, WAL));
  results.verdict = evs.some(e => e.includes('Liquidat')) ? 'LIQUIDATION EXECUTED' : 'executed, no LiquidateEvent?!';
} catch (e) {
  console.log('REPLAY FAILED', String(e).slice(0, 2000), J(e.result ?? {}).slice(0, 2000));
  results.verdict = 'FAILED: ' + String(e).slice(0, 500);
}
results.taint = fork.taint;
const stamp = computeStamp(fork.taint, { network: 'mainnet', journal: fork.journal, forkedAtCheckpoint: PIN });
console.log('STAMP', formatStamp(stamp)); console.log('stamp detail', J(stamp));
results.stamp = stamp;
console.log('VERDICT', results.verdict);
writeFileSync(new URL('./replay-navi-results.json', import.meta.url), J(results) + '\n');
await fork.close(); process.exit(0);
