// verifyObjectAtCheckpoint against the REAL Sui GraphQL response
// shape, live-verified 2026-12-13 against graphql.mainnet.sui.io
// (Clock 0x6 at checkpoint 355353054): owner is the Owner union
// discriminated by __typename, type repr lives under
// asMoveObject.contents.type.repr. The previous flat query
// (owner { address } type { repr }) fails GraphQL validation live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyObjectAtCheckpoint } from '../dist/sdk/index.js';

const DIGEST = 'AEJ3nizHPp9rUgsXDSYb8f7iVFbGZDHT4x6LscJrrkSw';
const ADDR = '0x' + 'a'.repeat(64);

function forkWith(owner, type = '0x2::clock::Clock') {
  return {
    network: 'mainnet',
    status: async () => ({ forkedAtCheckpoint: 100 }),
    client: {
      core: {
        getObjects: async () => ({
          objects: [{ id: '0x6', version: '1069079502', digest: DIGEST, type, owner }],
        }),
      },
    },
  };
}

const sharedFork = () =>
  forkWith({ Shared: { initial_shared_version: '1' } });

// Exact live response shape for Clock 0x6 (version/digest live values).
const liveClock = {
  version: 1069079502,
  digest: DIGEST,
  owner: { __typename: 'Shared', initialSharedVersion: 1 },
  asMoveObject: {
    contents: {
      type: {
        repr: '0x0000000000000000000000000000000000000000000000000000000000000002::clock::Clock',
      },
    },
  },
};

const fetchReturning = (object, seen) => async (url, init) => {
  if (seen) seen.push(JSON.parse(init.body).query);
  return { ok: true, json: async () => ({ data: { object } }) };
};

test('real GraphQL shape: shared Clock matches, query uses union fragments', async () => {
  const queries = [];
  const r = await verifyObjectAtCheckpoint(sharedFork(), '0x6', 100, {
    fetchFn: fetchReturning(liveClock, queries),
  });
  assert.equal(r.matches, true);
  assert.equal(r.forkOwnerKind, 'shared');
  assert.equal(r.upstreamOwnerKind, 'shared');
  assert.equal(r.upstreamOwner, null);
  assert.match(queries[0], /__typename/);
  assert.match(queries[0], /\.\.\. on Shared \{ initialSharedVersion \}/);
  assert.match(queries[0], /asMoveObject \{ contents \{ type \{ repr \} \} \}/);
  assert.doesNotMatch(queries[0], /owner \{ address \}/);
});

test('shared vs immutable never matches (both owner-null)', async () => {
  const r = await verifyObjectAtCheckpoint(sharedFork(), '0x6', 100, {
    fetchFn: fetchReturning({ ...liveClock, owner: { __typename: 'Immutable' } }),
  });
  assert.equal(r.matches, false);
  assert.equal(r.upstreamOwnerKind, 'immutable');
});

test('shared initialSharedVersion mismatch does not match', async () => {
  const r = await verifyObjectAtCheckpoint(sharedFork(), '0x6', 100, {
    fetchFn: fetchReturning({
      ...liveClock,
      owner: { __typename: 'Shared', initialSharedVersion: 2 },
    }),
  });
  assert.equal(r.matches, false);
});

test('AddressOwner fragment address.address parsed and compared', async () => {
  const fork = forkWith({ AddressOwner: ADDR });
  const ok = await verifyObjectAtCheckpoint(fork, '0x6', 100, {
    fetchFn: fetchReturning({
      ...liveClock,
      owner: { __typename: 'AddressOwner', address: { address: ADDR } },
    }),
  });
  assert.equal(ok.matches, true);
  assert.equal(ok.upstreamOwnerKind, 'address');
  const wrongKind = await verifyObjectAtCheckpoint(fork, '0x6', 100, {
    fetchFn: fetchReturning({
      ...liveClock,
      owner: { __typename: 'ObjectOwner', address: { address: ADDR } },
    }),
  });
  assert.equal(wrongKind.matches, false);
});

test('package (asMoveObject: null) handled explicitly, not thrown/matched blindly', async () => {
  const pkgFork = forkWith({ Immutable: true }, 'package');
  const r = await verifyObjectAtCheckpoint(pkgFork, '0x6', 100, {
    fetchFn: fetchReturning({
      version: 1069079502,
      digest: DIGEST,
      owner: { __typename: 'Immutable' },
      asMoveObject: null,
    }),
  });
  assert.equal(r.upstreamType, null);
  assert.equal(r.matches, true);
  // A typed fork object against a package upstream must not match.
  const typed = await verifyObjectAtCheckpoint(
    forkWith({ Immutable: true }),
    '0x6',
    100,
    {
      fetchFn: fetchReturning({
        version: 1069079502,
        digest: DIGEST,
        owner: { __typename: 'Immutable' },
        asMoveObject: null,
      }),
    },
  );
  assert.equal(typed.matches, false);
  // Fork type-unknown (no type) is NOT a package match.
  const unknown = await verifyObjectAtCheckpoint(
    forkWith({ Immutable: true }, null),
    '0x6',
    100,
    {
      fetchFn: fetchReturning({
        version: 1069079502,
        digest: DIGEST,
        owner: { __typename: 'Immutable' },
        asMoveObject: null,
      }),
    },
  );
  assert.equal(unknown.matches, false);
});

test('consensus startVersion compared like shared initialSharedVersion', async () => {
  const fork = forkWith({
    ConsensusAddressOwner: { owner: ADDR, startVersion: '5' },
  });
  const base = {
    ...liveClock,
    owner: {
      __typename: 'ConsensusAddressOwner',
      startVersion: 5,
      address: { address: ADDR },
    },
  };
  const ok = await verifyObjectAtCheckpoint(fork, '0x6', 100, {
    fetchFn: fetchReturning(base),
  });
  assert.equal(ok.matches, true);
  const bad = await verifyObjectAtCheckpoint(fork, '0x6', 100, {
    fetchFn: fetchReturning({
      ...base,
      owner: { ...base.owner, startVersion: 9 },
    }),
  });
  assert.equal(bad.matches, false);
});

test('unknown/missing owner __typename fails closed', async () => {
  await assert.rejects(
    verifyObjectAtCheckpoint(sharedFork(), '0x6', 100, {
      fetchFn: fetchReturning({ ...liveClock, owner: { __typename: 'FutureOwner' } }),
    }),
    /unknown upstream owner __typename/,
  );
  await assert.rejects(
    verifyObjectAtCheckpoint(sharedFork(), '0x6', 100, {
      fetchFn: fetchReturning({ ...liveClock, owner: null }),
    }),
    /unknown upstream owner __typename/,
  );
  const { asMoveObject, ...noMove } = liveClock;
  await assert.rejects(
    verifyObjectAtCheckpoint(sharedFork(), '0x6', 100, {
      fetchFn: fetchReturning(noMove),
    }),
    /lacks asMoveObject/,
  );
});
