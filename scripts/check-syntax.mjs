// Syntax-check every test/example/template JS module without running it.
// The .mjs test suite is untyped (tsconfig covers src/ only), so this is
// the cheap static gate: a parse error in any test file fails CI even if
// that file's tests would have skipped. It is NOT a typecheck.
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const roots = ['test', 'examples', 'templates', 'scripts'];
const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(mjs|js)$/.test(name)) files.push(path);
  }
}
for (const root of roots) walk(root);

let failed = 0;
for (const file of files.sort()) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    console.error(`syntax error: ${file}`);
    console.error(String(err.stderr ?? err.message));
  }
}
console.log(`check-syntax: ${files.length - failed}/${files.length} files parse`);
if (failed) process.exit(1);
