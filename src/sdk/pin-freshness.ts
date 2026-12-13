// Pin-freshness preflight (Wave 12 Track E).
//
// Root cause of the Dec 12 pin-ageing failure, measured 2026-12-13
// against public mainnet GraphQL (graphql.mainnet.sui.io):
//
//   - Checkpoint metadata and object-by-id reads at an old checkpoint
//     keep working: checkpoint 355050000 (2026-12-12T06:11:20Z, ~20 h
//     old at probe time) still returned its timestamp/epoch, and
//     object 0x6 atCheckpoint 355050000 still returned version/digest.
//   - ADDRESS-indexed reads at a checkpoint expire much sooner:
//     address(whale, atCheckpoint: 355050000) { balance, objects }
//     and the same at 355150000 (12:51Z, ~13.7 h old) both failed
//     with "Request is outside consistent range", while the same
//     address at latest returned balance + objects.
//   - Binary search at 2026-12-13T02:30Z put the consistent-range
//     boundary between checkpoint 355344240 (01:23:42Z, outside) and
//     355345886 (01:30:23Z, inside): the address-enumeration window
//     is roughly the last ~15-17k checkpoints, i.e. ~1.0-1.1 hours —
//     NOT the 2-5 epochs / 24 h the docs previously claimed.
//
// Address seeding enumerates owned objects at the pin, so a pin older
// than that window seeds an address EMPTY silently (measured Dec 12:
// pin 355050000 at 6.67 h old, same epoch, whale enumerated empty,
// deal() found 0 MIST; fresh pin 355150000 passed exact). Object-ID
// seeding / lazy fetch by id is not subject to the same window.
//
// This module probes the exact failing surface before boot so an
// aged-out pin fails loudly with the remedy (re-pin / seed object
// IDs) instead of booting a fork whose seeded addresses are empty.
// The probe is read-only GraphQL; a network failure is "unknown"
// (warn, never block), only a positive outside-consistent-range
// answer is "out".
import {
  assertGraphqlUrl,
  assertNetwork,
  graphqlUrlForNetwork,
  type Network,
} from '../network.js';
import { assertTimeoutMs } from '../timeouts.js';

/**
 * Measured address-enumeration consistent-range window (public
 * mainnet GraphQL, 2026-12-13): ~1.0-1.1 h. This is an upstream
 * property that can change; it is used only for warning wording,
 * never as a hard cutoff — the probe result decides.
 */
export const ADDRESS_ENUMERATION_WINDOW_MS = 60 * 60 * 1000;
/** Warn when a pin with address seeds is older than this. */
export const PIN_AGE_WARN_MS = 45 * 60 * 1000;

export type PinConsistentRange = 'in' | 'out' | 'unknown';

export interface PinFreshness {
  checkpoint: number;
  network: Network;
  graphqlUrl: string;
  /** Pinned checkpoint's own timestamp (ms), null if unreadable. */
  checkpointTimestampMs: number | null;
  /** now - checkpointTimestampMs, null if unreadable. */
  ageMs: number | null;
  /** Address-enumeration consistent-range verdict for the pin. */
  consistentRange: PinConsistentRange;
  /** Address probed, when one was supplied. */
  probeAddress: string | null;
  /** All addresses probed (capped); probeAddress is the first. */
  probeAddresses: string[];
  /** True when a non-default GraphQL endpoint supplied the verdict:
   *  endpoint-asserted, not the named network's public endpoint. */
  endpointAsserted: boolean;
  /** Why the verdict is unknown / extra context, when present. */
  detail: string | null;
  checkedAtMs: number;
}

export class PinAgedOutError extends Error {
  readonly freshness: PinFreshness;
  constructor(freshness: PinFreshness) {
    super(
      `SuiForge: pin checkpoint ${freshness.checkpoint} has aged out of ` +
        'the upstream consistent range for address enumeration' +
        (freshness.ageMs !== null
          ? ` (pin is ${formatPinAge(freshness.ageMs)} old; measured ` +
            'address-enumeration window on public GraphQL is ~1 h, ' +
            '2026-12-13 — checkpoint/object-by-id reads survive far ' +
            'longer, address seeding does not)'
          : '') +
        '. Seeding addresses at this pin would silently seed them ' +
        'EMPTY (deal()/ephemeral() then find 0 MIST). Remedy: re-pin ' +
        'to a recent checkpoint, or seed specific object IDs ' +
        '(seedObjects) instead of addresses, or pass ' +
        '{ allowAgedPin: true } if you run an archive upstream whose ' +
        'consistent range covers this pin.',
    );
    this.name = 'PinAgedOutError';
    this.freshness = freshness;
  }
}

export function formatPinAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return 'unknown-age';
  const mins = Math.round(ageMs / 60_000);
  if (mins < 90) return `${mins} min`;
  const hours = ageMs / 3_600_000;
  return `${hours.toFixed(hours < 10 ? 2 : 1)} h`;
}

function normalizeProbeAddress(address: string): string {
  const a = address.trim().toLowerCase();
  if (!/^0x[0-9a-f]{1,64}$/.test(a)) {
    throw new Error(
      `SuiForge: pin-freshness probe address ${JSON.stringify(address)} ` +
        'is not a hex address',
    );
  }
  return `0x${a.slice(2).padStart(64, '0')}`;
}

/**
 * Probe whether address enumeration at `checkpoint` is still inside
 * the upstream consistent range. Read-only; never throws for network
 * or upstream errors (verdict 'unknown' with detail) — only invalid
 * arguments throw.
 */
export async function checkPinFreshness(
  checkpoint: number,
  opts?: {
    network?: Network;
    /** Seed address to probe enumeration for (the failing surface). */
    probeAddress?: string;
    /** Seed addresses to probe (all, up to a cap). Overrides probeAddress. */
    probeAddresses?: readonly string[];
    /** Override GraphQL endpoint (e.g. an archive provider). */
    graphqlUrl?: string;
    /** Explicit opt-in for loopback http GraphQL (local archive/test). */
    allowLoopbackGraphql?: boolean;
    fetchFn?: typeof fetch;
    nowMs?: number;
    timeoutMs?: number;
  },
): Promise<PinFreshness> {
  if (!Number.isSafeInteger(checkpoint) || checkpoint <= 0) {
    throw new Error(
      `SuiForge: pin-freshness checkpoint must be a positive integer, ` +
        `got ${JSON.stringify(checkpoint)}`,
    );
  }
  // 08 L1: invalid timeoutMs is a programmer error and throws, never
  // masked as "probe unreachable".
  const timeoutMs = assertTimeoutMs(opts?.timeoutMs, 'timeoutMs', {
    defaultMs: 5_000,
  });
  const network = assertNetwork(opts?.network, 'pin-freshness network');
  // 05 L3: validate override before any fetch; loopback http only
  // with explicit opt-in; non-default endpoint is endpoint-asserted.
  const endpoint =
    opts?.graphqlUrl !== undefined
      ? assertGraphqlUrl(opts.graphqlUrl, {
          network,
          allowLoopbackHttp: opts.allowLoopbackGraphql === true,
        })
      : { url: graphqlUrlForNetwork(network), isDefaultEndpoint: true, endpointAsserted: false };
  const graphqlUrl = endpoint.url;
  // Probe every seed address (capped): probing only the first missed
  // per-address upstream failures. The consistent range is global, so
  // the cap is generous; beyond it the verdict detail says so.
  const MAX_PROBE_ADDRESSES = 50;
  const requested = opts?.probeAddresses?.length
    ? [...opts.probeAddresses]
    : opts?.probeAddress
      ? [opts.probeAddress]
      : [];
  const probeAddresses = [...new Set(requested.map(normalizeProbeAddress))].slice(
    0,
    MAX_PROBE_ADDRESSES,
  );
  const probeTruncated = requested.length > probeAddresses.length;
  const probeAddress = probeAddresses[0] ?? null;
  const nowMs = opts?.nowMs ?? Date.now();
  const base: PinFreshness = {
    checkpoint,
    network,
    graphqlUrl,
    checkpointTimestampMs: null,
    ageMs: null,
    consistentRange: 'unknown',
    probeAddress,
    probeAddresses,
    endpointAsserted: !endpoint.isDefaultEndpoint,
    detail: null,
    checkedAtMs: nowMs,
  };
  const query =
    `{ checkpoint(sequenceNumber: ${checkpoint}) { timestamp }` +
    probeAddresses
      .map(
        (a, i) =>
          ` a${i}: address(address: "${a}", atCheckpoint: ${checkpoint})` +
          ' { objects(first: 1) { nodes { address } } }',
      )
      .join('') +
    ' }';
  let body: any;
  try {
    const fetchFn = opts?.fetchFn ?? fetch;
    const res = await fetchFn(graphqlUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
      return {
        ...base,
        detail:
          `pin-freshness probe HTTP ${typeof res.status === 'number' ? res.status : 'error'} ` +
          `from ${graphqlUrl}; freshness unverified`,
      };
    }
    body = await res.json();
  } catch (err) {
    return {
      ...base,
      detail:
        'pin-freshness probe unreachable (' +
        `${err instanceof Error ? err.message : String(err)}); ` +
        'freshness unverified',
    };
  }
  const tsRaw = body?.data?.checkpoint?.timestamp;
  const ts = typeof tsRaw === 'string' ? Date.parse(tsRaw) : NaN;
  if (Number.isFinite(ts)) {
    base.checkpointTimestampMs = ts;
    base.ageMs = Math.max(0, nowMs - ts);
  }
  const errors: unknown[] = Array.isArray(body?.errors) ? body.errors : [];
  const messages = errors.map((e: any) =>
    String(e?.message ?? e).slice(0, 300),
  );
  if (messages.some((m) => /outside consistent range/i.test(m))) {
    return { ...base, consistentRange: 'out', detail: messages.join('; ') };
  }
  const probedOk =
    probeAddresses.length > 0 &&
    probeAddresses.every((_, i) => {
      const v = body?.data?.[`a${i}`] ?? (i === 0 ? body?.data?.address : undefined);
      return v !== null && v !== undefined;
    });
  if (probedOk && messages.length === 0) {
    return {
      ...base,
      consistentRange: 'in',
      ...(probeTruncated
        ? {
            detail:
              `probed ${probeAddresses.length} of ${requested.length} seed ` +
              'addresses (cap); consistent range is global, per-address ' +
              'failures beyond the cap are unprobed',
          }
        : {}),
    };
  }
  return {
    ...base,
    detail:
      messages.length > 0
        ? `pin-freshness probe inconclusive: ${messages.join('; ')}`
        : probeAddresses.length > 0
          ? 'pin-freshness probe returned no address result; freshness unverified'
          : 'no probe address supplied; age only, consistent range unverified',
  };
}
