# SuiForge vs Cetus aggregator MULTI-HOP route + EXIT-13 fence (Wave 12B Track 4)

**Verdicts: multi-hop PASS (2 hops recorded, exact). Exit-13 fence CLOSED as
explained — Node unsettled-top-level-await, not an engine crash — with one
residual surfacing gap named below.** Benign swaps only, locally forked Sui
mainnet state, no mainnet submission. Exact state/execution at the pin only;
not exact network, time, randomness, or economics. Only mainnet GREEN.

Prior fence (`tests/acceptance/aggregator`, pin 354860000): current SDK
partner route ×2 exact; stale package abort 10; historical silent exit-13
not reproduced; multi-hop unproven. This proof closes multi-hop and
exit-13. Full output: `proof-output.txt`; machine record: `results.json`
(+ `results-aged.json`); script: `aggregator-multihop.mjs` (scrubbed).

Run (repo root; engine 1.85.3-f396059cfb6f pulled, dist built):
```
npm i && npm run build && node bin/suiforge engine pull
npm i --no-save @cetusprotocol/aggregator-sdk@1.7.6 bn.js
rm -rf tests/acceptance/aggregator-multihop/.suiforge-agg-multihop
node tests/acceptance/aggregator-multihop/aggregator-multihop.mjs        # exit 0
node tests/acceptance/aggregator-multihop/aggregator-multihop.mjs aged   # exit 2, loud
node --check tests/acceptance/aggregator-multihop/aggregator-multihop.mjs
```
The script quotes live first, GraphQL-verifies every pool/coin/entrypoint
the quote returns, seeds those object IDs, then boots a fresh pin
(latest checkpoint − 100). It fails loud if the live route is not
multi-hop. Route choice is the aggregator's and varies with price:
across three runs this session SUI→BUCK quoted 3-hop
(SUI→USDC→USDB→BUCK), 2-hop (SUI→USDB→BUCK), and the recorded 2-hop
below; unrestricted SUI→USDC flipped direct↔3-hop, which is why BUCK is
the target pair. Only the recorded run is claimed as evidence.

## Recorded pin & route (2026-12-13, GraphQL-verified, never guessed)
- Checkpoint **355371922**, epoch 1340, 2026-12-13T03:15:57.681Z.
- Multi-hop (CETUS-only, unrestricted): 1 SUI → vSUI (CERT) → BUCK.
  Hop 1 pool `0x6c545e78…f535` Pool<CERT,SUI> fee_rate 100, tick 2;
  hop 2 pool `0x7e610a74…fb6` Pool<BUCK,CERT> fee_rate 500, tick 10.
  CERT = `0x549e8b69…3f55::cert::CERT` (vSUI, 9dp), BUCK =
  `0xce7ff77a…b2::buck::BUCK` (9dp) — coinMetadata-verified.
- Single-hop comparison: pool `0x51e883ba…cd2ab` Pool<USDC,SUI>
  fee_rate 500, tick 10 (same pool as the prior aggregator proof).
- PTB: `0xffd4058a…84e9::router::new_swap_context_v3` →
  `0x256bdef5…35d1::cetus::swap` ×2 (partner `0x639b5e43…58b`,
  config `0xdaa46292…3d8f`) → `router::confirm_swap_v3`.
  All three entrypoints GraphQL-verified PUBLIC before execution.
- Seeds (object IDs): both multi pools + single pool + config + partner
  + Clock `0x6`; whale address for the setup deal. Tick dynamic fields
  not seeded; lazy fetch served them.

## Exact results
| Leg | In | Quote out | Executed out | Fee (SwapEvent) | Digest |
|---|---|---|---|---|---|
| Hop 1 SUI→vSUI | 1,000,000,000 MIST | 933,913,031 | **933,913,031** | 100,000 MIST | — |
| Hop 2 vSUI→BUCK | 933,913,031 | 584,505,482 | **584,505,482** BUCK base | 466,957 vSUI base | — |
| Multi total | 1 SUI | 584,505,482 | **584,505,482 (0 bps vs quote)** | gas 1,423,993 MIST net | `8sCgWMxk1pyUisKxXbR6RBRiAkuDqUM4gBWYDwzpKzg9` |
| Single SUI→USDC | 1 SUI | 583,392 µUSDC | **583,701 µUSDC (+5 bps, pin-vs-quote drift)** | 500,000 MIST; gas 1,423,443 | `2cqJHJ1wGbD8r6ah5Ft31taySx61KbAWvcpjm3CBxdNM` |

Balances: before 3,000,000,000 MIST / 0 USDC / 0 BUCK → after multi
1,998,576,007 / 0 / 584,505,482 → after single 997,152,564 / 583,701 /
584,505,482. SwapEvent amount_in/out chain exactly (hop1 out = hop2 in),
balanceChanges match, one `ConfirmSwapEventV3` per route. Engine pid
92613 throughout; script exit 0.

**Stamp: 🟡 YELLOW** — sole reason: setup-phase whale deal (funds real,
sender consent manufactured). Pin fresh, journal supplied, 4 exploit-phase
permissionless-entry executions. (Summary line's generic
"stale pin/validator-system read" wording is template text; the reasons
array contains only the deal — wording nit, not a second downgrade.)

## Exit-13 findings
**Mechanism (proven): Node exit 13 = unsettled top-level await.** The
process exits 13 when the event loop drains while a top-level `await`
never settles. Reproduced in isolation on Node v24.22.1
(`await new Promise(()=>{})` → exit 13, stderr warning on this Node;
older Node was silent). The engine child is `unref()`'d by design
(detached fork outlives `suiforge start`), so a script awaiting a
never-settling engine/RPC promise with nothing else ref'd drains and
exits 13 — misread historically as a silent engine crash. The repo
already records this: CHANGELOG "same drain shape as the historical
aggregator exit-13 unsettled-await", fixed for `stop()` (grace timer
now ref'd) and the CLI (explicit `runCli()` + keepalive). **Residual
exposure: SDK library scripts** get no keepalive automatically — this
proof script carries a ref'd keepalive interval + timed races, turning
any such hang loud. That pattern should be documented for SDK users.

Reproduction attempts this run — **exit 13 not reproduced in any**:
| Condition | Result |
|---|---|
| Stale AggregatorV2 `swap_b2a` `0x3a7fa58a…ff10`, 0.1 SUI, fresh pin | Clean `TransactionAbortError` abort 10 `checked_package_version`, digest `8EUmB5Rv…Von`; recovery status OK, same pid 92613, checkpoint advanced |
| Large PTB, 513 commands (512 split + merge) | Success, digest `6QoacemQ…iQXi`, net −100,099 MIST; engine alive, same pid |
| Aged pin 354860000 (33.7 h old, historical pin) | Loud named `PinAgedOutError` at `createFork` (address enumeration window ~1 h; object-by-id survives), script exit **2** — fail-closed, not silent |
| Engine SIGKILL mid-run (surfacing audit) | `status()` rejects in 139 ms: named `SuiForge: sui-fork --json status … Connection refused (os error 111)`; `execute()` rejects in 5 ms: raw `RpcError: fetch failed` |

**Exit-code/error surfacing audit** (`src/engine/index.ts`,
`src/sdk/index.ts`): engine death *during start* surfaces named with
code+signal (`sui-fork exited during start (code …, signal …)` + log
detail); spawn failure named; stale-package abort named
(`TransactionAbortError` + code); aged pin named (`PinAgedOutError`).
**Gap:** post-start engine death records `childExit {code, signal}` but
nothing surfaces it — no named `EngineDiedError`, exit code/signal never
reported; `execute()` rethrows the raw gRPC `RpcError: fetch failed`
(journalled, `executedMaybe` set, impersonation taint fail-closed) and
only `status()` names SuiForge. A user cannot distinguish "engine died
(code 13/OOM/SIGKILL)" from a transient RPC failure without calling
`status()` and reading `engine.log`. Recommended fix (not done here):
surface `childExit` in execute/status errors as a named error carrying
code/signal/log tail. OOM specifically: no OOM handling or mention in
repo; an OOM-killed engine would present exactly as the SIGKILL case
above (signal recorded, not surfaced).

## Proven / not proven
Proven: Cetus aggregator **multi-hop** partner route (2 hops recorded;
route chosen live by the SDK, CETUS provider only) executes on fork
against real pool/config/partner state at a fresh pin, exact per-hop
in/out/fees, quote-exact total, vs single-hop same-fork comparison;
stale-package, large-PTB, and aged-pin conditions fail loud and named
with the engine alive or the process exiting 2 — no silent exit 13;
exit-13 mechanism identified and reproduced in isolation.
Not proven: multi-DEX routes (CETUS-only by design), routes at size /
tick-crossing, FlowX aggregator, partner ref-fee amounts beyond the
confirm event's presence, mainnet submission (fork only, by design).
Wording limit: say "multi-hop Cetus aggregator route exact on fork at
pin 355371922", not "aggregator routes work" generally; say "exit 13
explained as unsettled-await drain; not reproduced under stale/large/
aged conditions", not "engine cannot crash".
