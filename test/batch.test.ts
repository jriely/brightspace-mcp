import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, json } from './helpers.js';
import { D2LError } from '../src/errors.js';
import { parseJson } from '../src/util.js';
import type { ApiRequest, BatchInput } from '../src/schemas.js';

const collection: ApiRequest = { method: 'GET', path: '/d2l/api/fixture/1.0/values/' };
const writes = [0, 1, 2].map(index => ({ key: `student-${index}`, request: {
  method: 'PUT' as const, path: `/d2l/api/fixture/1.0/values/${index}`, body: { Score: index + 10 }
} }));
type Row = { index: number; key: string; requestId: string; state: string; error?: { code: string } };
const rows = (report: Record<string, unknown>) => (report.writes as { data: Row[] }).data;
const status = (report: Record<string, unknown>) => (report.verification as { status: string }).status;
const code = (value: string) => (e: unknown) => e instanceof D2LError && e.code === value;

test('a batch reads shared state once on each side of N writes and links durable child records', async t => {
  const { client, auth } = await fixture(t);
  const scores = [0, 0, 0];
  auth.handler = (url, req) => {
    if (req.method === 'PUT') scores[Number(url.pathname.split('/').at(-1))] = (parseJson(req.body!) as { Score: number }).Score;
    return json({ Scores: scores, Next: null });
  };
  const result = await client.batch({ writes,
    before: [{ request: collection, checks: [{ pointer: '/Next', equals: null }, { pointer: '/Scores', equals: [0, 0, 0] }] }],
    verification: [{ request: collection, checks: [{ pointer: '/Next', equals: null }, { pointer: '/Scores', equals: [10, 11, 12] }] }] });
  assert.deepEqual(auth.calls.filter(c => !c.url.pathname.endsWith('/whoami')).map(c => [c.request.method, c.url.pathname]), [
    ['GET', collection.path], ...writes.map(w => ['PUT', w.request.path]), ['GET', collection.path]
  ]);
  assert.equal(result.state, 'completed'); assert.equal(status(result), 'verified');
  assert.deepEqual(result.counts, { planned: 3, attempted: 3, accepted: 3, failed: 0, uncertain: 0, notAttempted: 0 });
  for (const row of rows(result)) {
    const child = (await client.requestStatus(row.requestId)).data as Record<string, unknown>;
    assert.equal(child.parentRequestId, result.requestId); assert.equal(child.batchKey, row.key);
    assert.equal(child.batchIndex, row.index); assert.equal(child.state, 'accepted'); assert.equal(child.verification, 'unverified');
  }
  const parent = (await client.requestStatus(result.requestId as string)).data as { writes: Row[]; verification: string };
  assert.deepEqual(parent.writes.map(r => r.state), ['accepted', 'accepted', 'accepted']); assert.equal(parent.verification, 'verified');
});

test('all write and observation contracts are validated before any mutation', async t => {
  const { client, auth } = await fixture(t);
  const cases: BatchInput[] = [
    { writes: [...writes, { request: { method: 'PUT', path: '//evil.example/x' } }] },
    { writes, verification: [{ request: { ...collection, method: 'DELETE' } }] },
    { writes, verification: [{ request: { ...collection, responseType: 'text' } }] },
    { writes, verification: [{ request: collection, checks: [{ pointer: 'invalid-pointer', equals: 12 }] }] },
    { writes, verification: [{ request: collection, checks: [{ pointer: '/ID', equals: 9007199254740992 }] }] },
    { writes: [...writes, { request: { ...writes[0]!.request, body: { ID: 9007199254740992 } } }] },
    { writes: [writes[0]!, writes[0]!] }
  ];
  for (const input of cases) await assert.rejects(client.batch(input));
  assert.equal(auth.calls.length, 0);
});

test('a shared precondition mismatch or read failure leaves every write unsent', async t => {
  const { client, auth } = await fixture(t);
  auth.handler = () => json({ MaxPoints: 44 });
  await assert.rejects(client.batch({ writes, before: [{ request: collection, checks: [{ pointer: '/MaxPoints', equals: 100 }] }] }), code('CONFLICT'));
  auth.handler = () => json({}, 403);
  await assert.rejects(client.batch({ writes, before: [{ request: collection }] }), code('PERMISSION_DENIED'));
  assert.equal(auth.calls.filter(c => c.request.method === 'PUT').length, 0);
});

test('preview uses shared preflight, redacts parsed exact JSON, and sends neither writes nor final reads', async t => {
  const { client, auth } = await fixture(t);
  auth.handler = () => json({ Password: 'private-before', Ready: true });
  const result = await client.batch({ writes: [{ key: 'exact', request: { method: 'PUT', path: writes[0]!.request.path,
    bodyJson: '{"Identifier":9007199254740993,"Password":"private-body"}' } }], preview: true,
    before: [{ request: collection }], verification: [{ request: collection }] });
  assert.equal(result.preview, true);
  assert.deepEqual(auth.calls.map(c => c.request.method), ['GET', 'GET']); // whoami and the shared preflight
  const rendered = JSON.stringify(result);
  assert.ok(!rendered.includes('private-body')); assert.ok(!rendered.includes('private-before'));
  assert.ok(rendered.includes('9007199254740993')); assert.ok(rendered.includes('[REDACTED]'));
});

test('a definitive rejection stops later writes but still performs the shared final read', async t => {
  const { client, auth } = await fixture(t);
  auth.handler = (url, req) => req.method === 'PUT' && url.pathname.endsWith('/1') ? json({ error: 'invalid score' }, 422) : json({ Saved: 1 });
  const result = await client.batch({ writes, verification: [{ request: collection, checks: [{ pointer: '/Saved', equals: 1 }] }] });
  assert.equal(result.state, 'stopped'); assert.equal(result.stoppedAt, 1); assert.equal(status(result), 'verified');
  assert.deepEqual(rows(result).map(r => r.state), ['accepted', 'failed', 'not-attempted']);
  assert.deepEqual(result.counts, { planned: 3, attempted: 2, accepted: 1, failed: 1, uncertain: 0, notAttempted: 1 });
  assert.equal(rows(result)[1]!.error!.code, 'VALIDATION_REJECTED');
  assert.deepEqual(auth.calls.filter(c => !c.url.pathname.endsWith('/whoami')).map(c => c.request.method), ['PUT', 'PUT', 'GET']);
});

test('a timeout after service acceptance remains uncertain even when final state matches', async t => {
  const { client, auth } = await fixture(t);
  let saved = false;
  auth.handler = (_url, req) => {
    if (req.method === 'PUT') { saved = true; throw new Error('connection lost after commit'); }
    return json({ Saved: saved });
  };
  const result = await client.batch({ writes, verification: [{ request: collection, checks: [{ pointer: '/Saved', equals: true }] }] });
  assert.equal(result.state, 'stopped'); assert.equal(status(result), 'verified');
  assert.deepEqual(rows(result).map(r => r.state), ['uncertain', 'not-attempted', 'not-attempted']);
  const child = (await client.requestStatus(rows(result)[0]!.requestId)).data as { state: string };
  assert.equal(child.state, 'uncertain'); assert.equal(auth.calls.filter(c => c.request.method === 'PUT').length, 1);
});

test('a received 2xx with an unsupported response retains acceptance and stops without replay', async t => {
  const { client, auth } = await fixture(t);
  auth.handler = () => json({ Saved: true });
  const result = await client.batch({ writes: writes.map(w => ({ ...w, request: { ...w.request, responseType: 'binary' } })),
    verification: [{ request: collection, checks: [{ pointer: '/Saved', equals: true }] }] });
  assert.equal(result.state, 'stopped'); assert.equal(status(result), 'verified');
  assert.deepEqual(rows(result).map(r => r.state), ['accepted', 'not-attempted', 'not-attempted']);
  assert.equal(rows(result)[0]!.error!.code, 'SERVER_FEATURE_MISSING');
  assert.equal(auth.calls.filter(c => c.request.method === 'PUT').length, 1);
});

for (const finalRead of ['mismatch', 'failed', 'observed', 'unverified'] as const) {
  test(`shared verification ${finalRead} does not erase accepted writes`, async t => {
    const { client, auth } = await fixture(t);
    auth.handler = (_url, req) => req.method === 'GET' && finalRead === 'failed' ? json({}, 403) : json({ Saved: false });
    const result = await client.batch({ writes, verification: finalRead === 'unverified' ? [] : [{ request: collection,
      checks: finalRead === 'observed' ? [] : [{ pointer: '/Saved', equals: true }] }] });
    assert.equal(result.state, 'completed'); assert.equal(status(result), finalRead);
    assert.ok(rows(result).every(r => r.state === 'accepted'));
    assert.equal(auth.calls.filter(c => c.request.method === 'PUT').length, 3);
  });
}

test('the parent links a durable child before the first network side effect', async t => {
  const { client, auth } = await fixture(t);
  const put = client.store.put.bind(client.store);
  let parentId = '', childId = '';
  client.store.put = async (value, id) => {
    const audit = value as Record<string, unknown>;
    if (audit.action === 'batch' && audit.state === 'sending') {
      parentId = id!; childId = (audit.writes as Row[])[0]!.requestId;
    }
    return put(value, id);
  };
  auth.handler = async (_url, req) => {
    if (req.method === 'PUT') {
      const parent = await client.store.get<{ state: string; writes: Row[] }>(parentId);
      const child = await client.store.get<{ state: string; parentRequestId: string }>(childId);
      assert.equal(parent.state, 'sending'); assert.equal(parent.writes[0]!.state, 'sending');
      assert.equal(child.state, 'sending'); assert.equal(child.parentRequestId, parentId);
    }
    return json({});
  };
  const result = await client.batch({ writes: [writes[0]!] });
  assert.equal(result.state, 'completed'); assert.ok(parentId); assert.ok(childId);
});

test('large batch reports use retrievable private exports while keeping counts inline', async t => {
  const { client, auth } = await fixture(t, { inlineBytes: 1024 });
  auth.handler = () => json({});
  const result = await client.batch({ writes: Array.from({ length: 20 }, (_, index) => ({
    key: String(index), request: { ...writes[0]!.request, path: `/d2l/api/fixture/1.0/values/${index}` }
  })) });
  assert.equal((result.counts as { accepted: number }).accepted, 20);
  const handle = (result.writes as { resultHandle: string }).resultHandle;
  assert.ok(handle);
  const exported = await client.store.result(handle, 0, 1);
  assert.ok(JSON.stringify(exported).includes('accepted'));
});

test('an interrupted parent checkpoint exposes uncertain children without replaying them', async t => {
  const { client, auth } = await fixture(t);
  const parentId = client.store.id(), childId = client.store.id();
  await client.store.put({ kind: 'request', action: 'batch', state: 'sending', requestId: parentId, verification: 'not-performed',
    writes: [{ index: 0, requestId: childId, state: 'sending' }] }, parentId);
  await client.store.put({ kind: 'request', action: 'write', state: 'accepted', requestId: childId, parentRequestId: parentId,
    verification: 'unverified' }, childId);
  const parent = (await client.requestStatus(parentId)).data as { state: string; writes: Row[]; recovery: string };
  assert.equal(parent.state, 'uncertain'); assert.equal(parent.writes[0]!.state, 'uncertain');
  assert.ok(parent.recovery.includes('newer outcome'));
  assert.equal(((await client.requestStatus(childId)).data as { state: string }).state, 'accepted');
  assert.equal(auth.calls.length, 0);
});
