// Direct unit tests for public exports that previously had no test
// naming them (audit lane 10, L1/L2): object-id helpers, state
// completeness derivation, flash-loan step validation.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  contentUidOffset,
  deriveStateCompleteness,
  normalizeObjectId,
  stateCompletenessFromRecord,
} from '../dist/sdk/index.js';
import { validateFlashLoanSteps } from '../dist/exploit/index.js';

test('normalizeObjectId pads and lowercases; rejects malformed ids', () => {
  assert.equal(normalizeObjectId('0x2'), `0x${'0'.repeat(63)}2`);
  assert.equal(normalizeObjectId(' 0xAB '), `0x${'0'.repeat(62)}ab`);
  assert.throws(() => normalizeObjectId('2'), /invalid Sui address/);
  assert.throws(() => normalizeObjectId('0xzz'), /invalid Sui address/);
  assert.throws(() => normalizeObjectId(`0x${'a'.repeat(65)}`), /invalid Sui address/);
});

test('contentUidOffset finds the UID bytes or returns -1', () => {
  const id = `0x${'0'.repeat(62)}ab`;
  const uid = Buffer.from(id.slice(2), 'hex');
  const content = Buffer.concat([Buffer.from([1, 2, 3]), uid, Buffer.from([4])]);
  assert.equal(contentUidOffset(content, id), 3);
  assert.equal(contentUidOffset(Buffer.from([1, 2, 3]), id), -1);
  assert.equal(contentUidOffset(content, 'not-an-id'), -1);
});

test('deriveStateCompleteness: known empty manifest vs unknown manifest', () => {
  const known = deriveStateCompleteness({ seedAddresses: [], seedObjects: [] });
  assert.equal(known.manifestKnown, true);
  const unknown = deriveStateCompleteness({});
  assert.equal(unknown.manifestKnown, false);
});

test('stateCompletenessFromRecord tolerates legacy/garbage records', () => {
  const fromEmpty = stateCompletenessFromRecord({});
  assert.equal(typeof fromEmpty, 'object');
  assert.equal(fromEmpty.manifestKnown, false);
  const fromNull = stateCompletenessFromRecord(null);
  assert.equal(fromNull.manifestKnown, false);
});

test('validateFlashLoanSteps: undefined is empty, malformed steps fail', () => {
  assert.deepEqual(validateFlashLoanSteps(undefined), []);
  const steps = validateFlashLoanSteps([{ name: 'borrow' }, { name: 'repay', detail: 'exact' }]);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].name, 'borrow');
  assert.throws(() => validateFlashLoanSteps('nope'), /steps must be an array/);
  assert.throws(() => validateFlashLoanSteps([null]), /steps\[0\] must be an object/);
  assert.throws(() => validateFlashLoanSteps([{ name: 'a\nb' }]), /single|line/i);
});
