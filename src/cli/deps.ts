/**
 * Lazy loaders for the sibling areas (engine / sdk / report / runner /
 * stamp / move).
 *
 * The CLI imports them dynamically: `help`, `init` and the config half
 * of `doctor` must work offline and instantly, without loading the Sui
 * SDK or requiring the engine binary to exist.
 *
 * Types are the REAL module types (`typeof import(...)`), not
 * hand-duplicated mirrors: a sibling contract change is a compile
 * error here, not a runtime surprise. Type-only imports are erased,
 * so this file still loads nothing at runtime.
 */

export type EngineModule = typeof import('../engine/index.js');
export type SdkModule = typeof import('../sdk/index.js');
export type ReportModule = typeof import('../report/index.js');
export type RunnerModule = typeof import('../runner/index.js');
export type StampModule = typeof import('../stamp/index.js');
export type MoveModule = typeof import('../move/index.js');

export type ResolvedBinary = import('../engine/index.js').ResolvedBinary;
export type EngineInstance = InstanceType<EngineModule['Engine']>;
export type ForkHandle = InstanceType<SdkModule['Fork']>;
export type RunRecord = import('../report/index.js').RunRecord;

export async function loadEngine(): Promise<EngineModule> {
  return import('../engine/index.js');
}
export async function loadSdk(): Promise<SdkModule> {
  return import('../sdk/index.js');
}
export async function loadReport(): Promise<ReportModule> {
  return import('../report/index.js');
}
export async function loadRunner(): Promise<RunnerModule> {
  return import('../runner/index.js');
}
export async function loadStamp(): Promise<StampModule> {
  return import('../stamp/index.js');
}

/** Lazy: move pulls @mysten/sui; doctor must not pay that for help/init. */
export async function loadMove(): Promise<MoveModule> {
  return import('../move/index.js');
}
