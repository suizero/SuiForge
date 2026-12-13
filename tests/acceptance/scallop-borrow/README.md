# SuiForge vs real Scallop — borrow success (oracle-refresh prologue)

By SuiZero. Product: SuiForge.

**Verdict: FENCE CLOSED.** The borrow fence from
`tests/acceptance/scallop` (pin 354859942: borrow aborted 1025 in
`price::get_price`, stale xOracle, refresh unproven) is closed:
replicating the permissionless xOracle refresh prologue from a real
mainnet borrow tx makes deposit-collateral + borrow + repay +
withdraw-collateral execute exactly on locally forked Sui mainnet
state, and the identical PTB without the prologue still aborts 1025.

Pin: checkpoint **355371567**, epoch **1340**,
2026-12-13T03:14:31.553Z (GraphQL latest seconds before the run;
fork status matched exactly). Exact state, exact execution — not
exact network, time, randomness, or economics. Only mainnet can
stamp GREEN; manufactured setup caps the stamp (**YELLOW** here).
Labels alone never GREEN. Fork digests are fork-local artifacts,
not mainnet identifiers.

## Oracle-refresh prologue — sourced from a real borrow tx, never guessed

Real mainnet Scallop borrow tx
`DQg49T8VhVmyT4Ug1Z3fdJFE1UmYtwjBA32hxDx6Knw8` (SUCCESS, checkpoint
355269165, 2026-12-12T20:24:27.989Z; Sui GraphQL `transactionJson`,
full decode in `graphql-verification.txt`): Pyth VAA leg
(`vaa::parse_and_verify` → `pyth::create_authenticated_price_infos_using_accumulator`
→ `pyth::update_single_price_feed` ×2, fee 0), then per asset
(USDC/SUI/USDSUI/SCA_SUI) the xOracle leg, then
`borrow::borrow<USDC>(…, 1_100_000, xOracle, clock)`.

On the fork the Clock freezes at pin time and the seeded Pyth
PriceInfoObjects are fresh at the pin, so the proof replicates the
permissionless xOracle leg — same three calls, same objects, for
SUI + USDC — without a live VAA:

```
x_oracle::price_update_request<T>(xOracle)            pkg 0xbf926dd6…50b3a
rule::set_price_as_primary<T>(request, pythState,
  priceInfoObject, pythRegistry, clock)               pkg 0x71fddacc…3fadd
x_oracle::confirm_price_update_request<T>(xOracle, request, clock)
```

Objects (all Shared, GraphQL-verified 2026-12-13): XOracle
`0x93d5bf09…94f`, Pyth State `0x03719fae…39d`, PythRegistry
`0xdf5a879c…279`, PriceInfoObject SUI `0x89b2add8…0f0` / USDC
`0x6ddfc6f9…2f8`, Version `0x07871c4b…ac7`, Market
`0xa7579752…9d9`, CoinDecimalsRegistry `0x200abe9b…668`, protocol
pkg `0x560a9732…825`. Seeding is by object ID (plus whale address
for the setup deal). Repay/withdraw signatures GraphQL-verified
from the protocol package (`graphql-verification.txt`).

## Run

```sh
PIN=<fresh checkpoint> SUIFORGE_ENGINE=/path/to/sui-fork node scallop-borrow.mjs
```

Writes `results.json`. Re-pin fresh before re-running: the Pyth
PriceInfo publish time must be within the staleness bound of the
pin Clock, and address-seeding ages out (~1h); the script also
fetches the latest checkpoint itself when `PIN` is unset.
Canonical run: `PIN=355371567 … node scallop-borrow.mjs`, exit 0,
output in `proof-output.txt`.

## Results (exact; `results.json`, `proof-output.txt`)

Setup (manufactured, caps YELLOW): ephemeral user
`0xad9b6c43…5ab` funded exactly 15,010,000,000 MIST (0.01 SUI
ephemeral + 15 SUI whale deal, consent manufactured).

| Step | Digest (fork-local) | Exact result |
|---|---|---|
| CONTROL: open + deposit 10 SUI coll. + borrow 1 USDC, **no refresh** | `7PjeWwGUxL4D9Phskz5x6rM2BscTRA3Rtt2kE7dFPKCX` | **abort 1025** `price::get_price` command 3 — original fence reproduced; reverted, balances restored exact |
| Refresh SUI+USDC + open + deposit 10 SUI + borrow 1 USDC (1,000,000 micro-USDC) + return obligation (1 PTB) | `Ei85u66n5cK8SW9PRR3CUP7s1r5iAU9JonLk5RJA9NkB` | SUCCESS; USDC **+997,001 micro-USDC** (borrow fee **2,999 micro-USDC** deducted from proceeds), SUI −10,019,568,773 = −(10 SUI coll. + 19,568,773 gas) exact; events ObligationCreated/CollateralDeposit/BorrowEventV3; SUI bal 4,990,431,227 |
| Cetus swap 2 SUI → USDC (repay fee top-up) | `8tvqEaTEgVBQFFHJhuW3SeCXQoY9kbLkCE81LJgT3eWE` | USDC +1,168,217, SUI −2,002,411,250 (gas 2,411,250) |
| Refresh + repay exactly 1,000,000 micro-USDC (full principal) | `8JhAbtNCWPy8hPvLXM4WDS1BfeGPAbtQLvkUWid55KiD` | SUCCESS; USDC −1,000,000 micro-USDC exact, leftover 1,165,218 micro-USDC = swap proceeds − borrow fee exact; SUI +4,651,263 (net storage rebate, gas −4,651,263); RepayEvent |
| Refresh + withdraw 10 SUI collateral | `3phdiZz9LHjfpdfQNMLCmQmsJyEvtzVLEKsPUYCTeM9W` | SUCCESS; SUI +10,002,344,185 MIST = 10 SUI − gas (−2,344,185 rebate) exact; CollateralWithdrawEvent |

Final balances: SUI **12,995,015,425** MIST, USDC **1,165,218**.
Net SUI cost vs funded: 2,014,984,575 MIST (2 SUI swapped for the
USDC still held + net gas/rebates). All balance identities asserted
exact in-script. Clock frozen at the pin, so no borrow interest
accrued between borrow and repay — repay of exactly the requested
principal cleared the debt, proven by full collateral withdrawal.

**Stamp: 🟡 YELLOW** — "mainnet fork — real path, but setup
cheatcodes/stale pin/validator-system read — amounts/timing may
differ; re-pin + rerun" (setup-phase deal ×2, pin freshness not
supplied to `computeStamp`; exploit tiers fresh-attacker-controlled
×2, permissionless-entry ×3).

## Not proven / wording limits

- The Pyth VAA leg (`parse_and_verify` + accumulator update from a
  signed payload) was **not** executed on the fork — only the
  xOracle leg, fed by Pyth PriceInfoObjects already fresh at the
  pin. Do not claim VAA ingestion on fork.
- No interest accrual over time (Clock frozen), no liquidation, no
  health-factor boundary, no other collateral/debt assets, amounts
  at any later checkpoint, or live-mainnet execution.
- Borrow fee 2,999/1,000,000 is Scallop's USDC terms at the pin,
  measured from the balance delta, not a SuiForge assumption.
- Cetus swap is only a USDC source for the fee top-up; its rate is
  pin state, not a price claim.
