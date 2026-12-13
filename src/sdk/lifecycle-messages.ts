/**
 * Truthful snapshot/revert failure messages (audit 08 M6). The old
 * revert error always claimed "original dataDir preserved" — false
 * when the staging rename failed AND the restore rename failed too,
 * leaving dataDir absent and the original tree stranded at a random
 * oldDir path the message never named. These builders take the
 * actual outcomes and name every path the operator needs.
 * Internal module: not in package.json exports.
 */

export function revertFailureMessage(args: {
  id: string;
  dataDir: string;
  src: string;
  cause: string;
  /** Original tree was renamed aside to oldDir. */
  movedAside: boolean;
  /** Restore rename(oldDir -> dataDir) outcome; null = not attempted. */
  restored: boolean | null;
  oldDir: string;
  restarted: boolean;
}): string {
  const { id, dataDir, src, cause, movedAside, restored, oldDir, restarted } =
    args;
  let state: string;
  if (!movedAside) {
    state = `original dataDir preserved at ${dataDir}`;
  } else if (restored === true) {
    state = `original dataDir restored to ${dataDir}`;
  } else if (restored === false) {
    state =
      `original dataDir could NOT be restored: ${dataDir} is ABSENT and ` +
      `the original tree is stranded at ${oldDir} — move it back ` +
      `(\`mv ${oldDir} ${dataDir}\`) before restarting the fork`;
  } else {
    state =
      `original dataDir was moved aside to ${oldDir} and restore was ` +
      'not attempted; check both paths before restarting';
  }
  return (
    `SuiForge: revert to snapshot ${id} failed while replacing ` +
    `${dataDir}: ${cause}. Snapshot preserved at ${src}; ${state}; ` +
    (restarted ? 'engine restarted.' : 'engine restart also failed.')
  );
}

export function snapshotFailureMessage(args: {
  dataDir: string;
  dest: string;
  cause: string;
  restarted: boolean;
}): string {
  return (
    `SuiForge: snapshot copy ${args.dataDir} -> ${args.dest} failed: ` +
    `${args.cause} (engine restart ` +
    `${args.restarted ? 'succeeded; fork is running' : 'ALSO FAILED; fork may be stopped — run suiforge start / check state.json'})`
  );
}
