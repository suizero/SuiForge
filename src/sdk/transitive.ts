/**
 * Transitive Move dependency detection (Wave 10, SFR-06/07).
 *
 * Direct PTB inspection (detectFidelitySignals) sees only what the
 * transaction names: system-object inputs and framework targets. A
 * called package can still depend on fictional/frozen fork state
 * transitively. This module instruments the two places that
 * dependence leaves evidence after execution:
 *
 *  1. Post-execution evidence — tx effects/object changes naming a
 *     system object (0x5/0x7/0x8/0x9/0x403 mutated or touched), and
 *     events emitted by system packages (0x3, 0xb, 0x2::random /
 *     deny_list / bridge / authenticator_state). Presence in effects
 *     or events is PROOF the dependence happened in this execution,
 *     so it grades exactly like the direct touch.
 *  2. Called-package linkage — the package dependency graph fetched
 *     from the fork (MovePackageService getPackage linkage, which
 *     the proto defines as transitive dependencies; JSON-RPC
 *     linkage_table shapes are also parsed, and direct-linkage
 *     shapes are walked as a graph). Linkage to 0x3 (sui_system) or
 *     0xb (bridge) is CAPABILITY, not proof this execution took that
 *     path, so it grades YELLOW ('dependency-unknown'), never RED.
 *     Linkage to 0x2 proves nothing: every package links the
 *     framework, and randomness/deny-list live inside 0x2, so
 *     linkage cannot distinguish them (honest fence).
 *
 * What remains undetectable (docs/limitations.md §6): traceless
 * reads — ctx.epoch()/epoch_timestamp_ms() inside a package, and
 * read-only framework logic that emits no event and mutates no
 * system object. Note the bound that makes this narrower than it
 * looks: Move cannot fabricate a reference to a shared system
 * object from an address, so reading &Random/&SuiSystemState/
 * &DenyList/&Bridge requires the object as a PTB input (directly
 * detected) — the invisible residue is epoch/time and pure
 * computation over already-passed values.
 *
 * Downgrade policy: when linkage cannot be established for an
 * opaque (non-framework) package call, provenance is recorded as
 * 'unknown' and the stamp DISCLOSES it, but does not cap GREEN on
 * opacity alone — capping would make GREEN unreachable for every
 * real protocol call (all are opaque packages), destroying the
 * stamp's distinction for a possibility the GREEN summary already
 * fences. Specific evidence caps: proven post-execution touch
 * grades as the direct touch; sensitive linkage caps at YELLOW.
 */

import { normalizeObjectId } from './objects.js';

export type TransitiveKind =
  | 'epoch'
  | 'randomness'
  | 'validator-read'
  | 'denylist-read'
  | 'bridge-read';

export interface TransitiveSignal {
  kind: TransitiveKind;
  evidence: string[];
}

export interface SensitiveDependency {
  /** Called package whose linkage reaches the sensitive package. */
  calledPackage: string;
  /** Sensitive dependency package, short form ('0x3' | '0xb'). */
  dependency: string;
  /** Fidelity kind the dependency can reach. */
  kind: 'validator-read' | 'bridge-read';
}

export interface DependencyProvenance {
  status: 'linkage-checked' | 'unknown' | 'framework-only';
  /** Opaque (non-framework) packages called, normalized ids. */
  calledPackages: string[];
  /** All dependency package ids seen in linkage (normalized). */
  dependencies: string[];
  sensitiveDependencies: SensitiveDependency[];
  /** Called/dependency packages whose linkage could not be fetched. */
  unknownPackages: string[];
  detail?: string;
}

/** System objects whose fork state is fictional/frozen (not 0x6:
 *  Clock is a canonical permissionless argument and checkpoint
 *  sealing touches it; a Clock change alone is not dependence). */
const SYSTEM_OBJECTS: Record<string, { kind: TransitiveKind; label: string }> = {
  '0x5': { kind: 'validator-read', label: '0x5 (SuiSystemState)' },
  '0x7': { kind: 'epoch', label: '0x7 (AuthenticatorState/JWK)' },
  '0x8': { kind: 'randomness', label: '0x8 (Random)' },
  '0x9': { kind: 'bridge-read', label: '0x9 (Bridge)' },
  '0x403': { kind: 'denylist-read', label: '0x403 (DenyList)' },
};

/** Packages whose calls are direct-detected, never "opaque". */
const FRAMEWORK_PACKAGES = new Set(['0x1', '0x2', '0x3', '0xb']);

/** Linkage targets that are specific capability evidence. */
const SENSITIVE_DEPENDENCIES: Record<string, 'validator-read' | 'bridge-read'> = {
  '0x3': 'validator-read',
  '0xb': 'bridge-read',
};

export function shortId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const short = normalizeObjectId(raw).replace(/^0x0+/, '0x');
    return short === '0x' ? '0x0' : short;
  } catch {
    return null;
  }
}

function fullId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    return normalizeObjectId(raw);
  } catch {
    return null;
  }
}

/** Fidelity kind for a system package/module pair, or null. */
function kindForPackageModule(pkg: string, mod: string): TransitiveKind | null {
  if (pkg === '0x2' && mod === 'random') return 'randomness';
  if (pkg === '0x3') return 'validator-read';
  if (pkg === '0xb' || (pkg === '0x2' && mod === 'bridge')) return 'bridge-read';
  if (
    pkg === '0x2' &&
    (mod === 'deny_list' || mod === 'coin_regulation')
  ) {
    return 'denylist-read';
  }
  if (pkg === '0x2' && (mod === 'authenticator_state' || mod === 'jwk')) {
    return 'epoch';
  }
  return null;
}

/** Event type strings from any execute-result shape the SDK accepts. */
export function eventTypesFromResult(result: any): string[] {
  const buckets = [
    result?.events?.events,
    result?.events,
    result?.effects?.events,
    result?.transaction?.events?.events,
    result?.transaction?.events,
  ];
  const types: string[] = [];
  for (const bucket of buckets) {
    if (!Array.isArray(bucket)) continue;
    for (const e of bucket) {
      if (!e || typeof e !== 'object') continue;
      const t = e.type ?? e.eventType ?? e.typeName;
      if (typeof t === 'string' && t !== '') {
        if (!types.includes(t)) types.push(t);
      } else if (typeof e.packageId === 'string') {
        // Package-only event evidence (mock/partial shapes).
        const synth = `${e.packageId}::?::?`;
        if (!types.includes(synth)) types.push(synth);
      }
    }
    if (types.length > 0) break;
  }
  return types.slice(0, 256);
}

function objectChangeEntries(result: any): any[] {
  const buckets = [
    result?.objectChanges,
    result?.effects?.objectChanges,
    result?.effects?.changedObjects,
    result?.transaction?.effects?.changedObjects,
    result?.transaction?.objectChanges,
  ];
  for (const bucket of buckets) {
    if (Array.isArray(bucket) && bucket.length > 0) return bucket;
  }
  // Mutated/created/deleted buckets (JSON-RPC effects shape).
  const out: any[] = [];
  for (const key of ['mutated', 'created', 'deleted', 'unwrapped', 'wrapped']) {
    const bucket = result?.effects?.[key];
    if (Array.isArray(bucket)) {
      for (const c of bucket) out.push({ ...c, change: key });
    }
  }
  return out;
}

/**
 * Post-execution transitive signals from an execute result: system
 * objects in effects/object changes, and system-package events.
 * Pure. Absence is not proof of absence (traceless reads, above).
 */
export function detectPostExecutionSignals(result: any): TransitiveSignal[] {
  const byKind = new Map<TransitiveKind, string[]>();
  const note = (kind: TransitiveKind, evidence: string) => {
    const list = byKind.get(kind) ?? [];
    if (!list.includes(evidence)) list.push(evidence);
    byKind.set(kind, list);
  };

  for (const c of objectChangeEntries(result)) {
    if (!c || typeof c !== 'object') continue;
    const id = c.objectId ?? c.id ?? c.object_id ?? c.reference?.objectId;
    const short = shortId(id);
    if (!short) continue;
    const hit = SYSTEM_OBJECTS[short];
    if (!hit) continue;
    const before = c.versionBefore ?? c.inputVersion ?? c.previousVersion;
    const after = c.versionAfter ?? c.outputVersion ?? c.version;
    const change = typeof (c.change ?? c.type ?? c.kind) === 'string'
      ? String(c.change ?? c.type ?? c.kind)
      : undefined;
    const mutated =
      (before !== undefined && after !== undefined && String(before) !== String(after)) ||
      (change !== undefined && /mutat|creat|delet|wrap/i.test(change));
    note(
      hit.kind,
      mutated
        ? `post-execution effects: system object ${hit.label} mutated`
        : `post-execution effects: system object ${hit.label} touched`,
    );
  }

  for (const type of eventTypesFromResult(result)) {
    const m = /^(0x[0-9a-fA-F]+)::([A-Za-z0-9_]+)::/.exec(type.trim());
    if (!m) continue;
    const pkg = shortId(m[1]);
    if (!pkg) continue;
    const kind = kindForPackageModule(pkg, (m[2] ?? '').toLowerCase());
    if (kind) note(kind, `post-execution event ${type.split('<')[0]}`);
  }

  return [...byKind.entries()].map(([kind, evidence]) => ({ kind, evidence }));
}

/** Opaque called packages from PTB data or journal target strings. */
export function opaqueCalledPackages(
  txDataOrTargets: any,
): string[] {
  const pkgs: string[] = [];
  const add = (raw: unknown) => {
    const full = fullId(raw);
    const short = shortId(raw);
    if (full && short && !FRAMEWORK_PACKAGES.has(short) && !pkgs.includes(full)) {
      pkgs.push(full);
    }
  };
  if (Array.isArray(txDataOrTargets)) {
    for (const t of txDataOrTargets) {
      if (typeof t === 'string') add(t.split('::')[0]);
    }
    return pkgs;
  }
  const commands: any[] = Array.isArray(txDataOrTargets?.commands)
    ? txDataOrTargets.commands
    : [];
  for (const command of commands) {
    const mc = command?.$kind === 'MoveCall' ? command.MoveCall : null;
    if (mc) add(mc.package);
  }
  return pkgs;
}

/**
 * Dependency ids from a package-fetch response, or null when the
 * shape carries no recognizable linkage (provenance unknown — an
 * explicitly empty linkage returns []). Handles gRPC
 * {package:{linkage:[{originalId,upgradedId}]}}, bare {linkage},
 * {dependencies:[ids]}, and JSON-RPC MovePackage content
 * linkage_table (VecMap contents or plain map).
 */
export function parsePackageLinkage(raw: any): string[] | null {
  const pkg = raw?.response?.package ?? raw?.package ?? raw;
  if (!pkg || typeof pkg !== 'object') return null;

  const collect = (values: unknown[]): string[] => {
    const out: string[] = [];
    for (const v of values) {
      const full = fullId(v);
      if (full && !out.includes(full)) out.push(full);
    }
    return out;
  };

  if (Array.isArray(pkg.linkage)) {
    return collect(
      pkg.linkage.flatMap((l: any) => [l?.originalId, l?.upgradedId, l?.original_id, l?.upgraded_id]),
    );
  }
  if (Array.isArray(pkg.dependencies)) return collect(pkg.dependencies);

  const table =
    pkg.linkage_table ??
    pkg.linkageTable ??
    pkg.content?.fields?.linkage_table ??
    pkg.data?.content?.fields?.linkage_table ??
    pkg.fields?.linkage_table;
  if (table !== undefined && table !== null) {
    const contents = table?.fields?.contents ?? table?.contents;
    if (Array.isArray(contents)) {
      return collect(
        contents.flatMap((e: any) => {
          const f = e?.fields ?? e;
          const v = f?.value?.fields ?? f?.value ?? {};
          return [f?.key, v.upgraded_id, v.upgradedId];
        }),
      );
    }
    if (typeof table === 'object') {
      return collect(
        Object.entries(table).flatMap(([k, v]: [string, any]) => [
          k,
          v?.upgraded_id,
          v?.upgradedId,
          v?.fields?.upgraded_id,
        ]),
      );
    }
    return null;
  }
  return null;
}

export type PackageLinkageFetcher = (
  packageId: string,
) => Promise<string[] | null>;

const MAX_GRAPH_PACKAGES = 32;
const MAX_GRAPH_DEPTH = 4;

/**
 * Dependency-graph analysis for the opaque packages a PTB called.
 * Walks linkage (already transitive in the gRPC shape; the walk
 * also covers direct-linkage shapes), cycle-safe and capped.
 * Never throws: fetch failure/malformed linkage is 'unknown'.
 */
export async function analyzePackageDependencies(
  txDataOrTargets: any,
  fetchLinkage: PackageLinkageFetcher,
  opts?: { timeoutMs?: number },
): Promise<DependencyProvenance> {
  const calledPackages = opaqueCalledPackages(txDataOrTargets);
  if (calledPackages.length === 0) {
    return {
      status: 'framework-only',
      calledPackages: [],
      dependencies: [],
      sensitiveDependencies: [],
      unknownPackages: [],
    };
  }
  const dependencies = new Set<string>();
  const sensitive: SensitiveDependency[] = [];
  const unknownPackages: string[] = [];
  const visited = new Set<string>();
  // BFS with the called package that (transitively) reaches each node,
  // so sensitive evidence names the opaque entry point.
  let frontier = calledPackages.map((id) => ({ id, root: id, depth: 0 }));
  // 09 P-5: fetch each BFS frontier concurrently (bounded 8, like
  // fetchObjects) instead of strictly sequentially — cold worst case
  // was 32 x 2.5s = ~80s after the tx already executed. An overall
  // deadline bounds the whole analysis regardless of graph shape.
  const deadline = Date.now() + (opts?.timeoutMs ?? 30_000);
  while (frontier.length > 0) {
    const next: typeof frontier = [];
    const batch: typeof frontier = [];
    for (const node of frontier) {
      if (visited.has(node.id)) continue;
      if (visited.size + batch.length >= MAX_GRAPH_PACKAGES) {
        if (!unknownPackages.includes(node.id)) unknownPackages.push(node.id);
        continue;
      }
      visited.add(node.id);
      batch.push(node);
    }
    const results: (string[] | null)[] = new Array(batch.length).fill(null);
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(8, batch.length) },
      async () => {
        while (cursor < batch.length) {
          const i = cursor++;
          if (Date.now() > deadline) { results[i] = null; continue; }
          try {
            results[i] = await fetchLinkage((batch[i] as typeof frontier[number]).id);
          } catch {
            results[i] = null;
          }
        }
      },
    );
    await Promise.all(workers);
    for (let i = 0; i < batch.length; i++) {
      const node = batch[i] as typeof frontier[number];
      const deps = results[i] ?? null;
      if (deps === null) {
        if (!unknownPackages.includes(node.id)) unknownPackages.push(node.id);
        continue;
      }
      for (const dep of deps) {
        const full = fullId(dep);
        const short = shortId(dep);
        if (!full || !short || full === node.id) continue;
        dependencies.add(full);
        const sensitiveKind = SENSITIVE_DEPENDENCIES[short];
        if (sensitiveKind) {
          if (
            !sensitive.some(
              (s) => s.calledPackage === node.root && s.dependency === short,
            )
          ) {
            sensitive.push({
              calledPackage: node.root,
              dependency: short,
              kind: sensitiveKind,
            });
          }
          continue;
        }
        if (
          !FRAMEWORK_PACKAGES.has(short) &&
          !visited.has(full) &&
          node.depth < MAX_GRAPH_DEPTH
        ) {
          next.push({ id: full, root: node.root, depth: node.depth + 1 });
        }
      }
    }
    frontier = next;
  }
  return {
    status: unknownPackages.length > 0 ? 'unknown' : 'linkage-checked',
    calledPackages,
    dependencies: [...dependencies],
    sensitiveDependencies: sensitive,
    unknownPackages,
    ...(unknownPackages.length > 0
      ? {
          detail:
            'package linkage could not be established from the fork for ' +
            unknownPackages.join(', '),
        }
      : {}),
  };
}

// Linkage cache (09 P-5 / 08 L7): keyed by caller-supplied stable key
// (fork rpcUrl+network+pin) when given so it survives stock-client
// recreation across snapshot/revert, else per-client. Failures (null)
// are NOT cached forever — a transient timeout must not permanently
// mark provenance unknown; the entry is dropped once it settles null.
// Capped FIFO so a long-lived process cannot grow it unboundedly.
const linkageCaches = new WeakMap<object, Map<string, Promise<string[] | null>>>();
const linkageCachesByKey = new Map<string, Map<string, Promise<string[] | null>>>();
const MAX_LINKAGE_CACHE_ENTRIES = 4096;

const FETCH_TIMEOUT_MS = 2500;

function withTimeout<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      // Ref'd + cleared (08 L7): an unref'd, never-cleared timer is
      // the silent-exit shape timeouts.ts warns against.
      timer = setTimeout(
        () => reject(new Error('package linkage fetch timed out')),
        FETCH_TIMEOUT_MS,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function packageLinkageFetcher(
  client: any,
  cacheKey?: string | object,
): PackageLinkageFetcher {
  return (packageId: string) => {
    let cache: Map<string, Promise<string[] | null>> | undefined;
    if (typeof cacheKey === 'string' && cacheKey) {
      cache = linkageCachesByKey.get(cacheKey);
      if (!cache) {
        cache = new Map();
        linkageCachesByKey.set(cacheKey, cache);
      }
    } else if (cacheKey && typeof cacheKey === 'object') {
      // Fork-scoped cache: survives stock-client recreation across
      // snapshot/revert, never leaks across Fork instances that
      // happen to share an rpcUrl (different pin/state).
      cache = linkageCaches.get(cacheKey);
      if (!cache) {
        cache = new Map();
        linkageCaches.set(cacheKey, cache);
      }
    } else if (
      client !== null &&
      (typeof client === 'object' || typeof client === 'function')
    ) {
      cache = linkageCaches.get(client as object);
      if (!cache) {
        cache = new Map();
        linkageCaches.set(client as object, cache);
      }
    }
    const cached = cache?.get(packageId);
    if (cached) return cached;
    const promise = (async (): Promise<string[] | null> => {
      try {
        if (typeof client?.movePackageService?.getPackage === 'function') {
          const res: any = await withTimeout(
            Promise.resolve(
              client.movePackageService.getPackage({ packageId }),
            ).then(async (r: any) => (await r?.response) ?? r),
          );
          return parsePackageLinkage(res);
        }
        const core = client?.core ?? client;
        if (typeof core?.getMovePackage === 'function') {
          const res: any = await withTimeout(
            core.getMovePackage({ packageId }),
          );
          return parsePackageLinkage(res);
        }
        if (typeof client?.getObject === 'function') {
          const res: any = await withTimeout(
            client.getObject({
              id: packageId,
              options: { showContent: true },
            }),
          );
          return parsePackageLinkage(res?.data ?? res);
        }
      } catch {
        return null;
      }
      return null;
    })();
    if (cache) {
      if (cache.size >= MAX_LINKAGE_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(packageId, promise);
      void promise.then((v) => {
        if (v === null && cache.get(packageId) === promise) {
          cache.delete(packageId);
        }
      });
    }
    return promise;
  };
}
