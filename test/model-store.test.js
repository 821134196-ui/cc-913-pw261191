import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelStore, StoreError, sha256 } from '../src/model-store.js';
import { buildWeights, modelConfig } from '../src/tiny-model.js';

async function tempStore(opts = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'residency-test-'));
  const store = new ModelStore({ dir, readDelayMs: 25, ...opts });
  return { store, dir };
}

function fixture(version, seed = 1) {
  const config = modelConfig(seed);
  const weights = Buffer.from(
    JSON.stringify(buildWeights({ seed, hidden: config.hidden, layers: config.layers })),
  );
  return { version, weights, config, label: `fixture ${version}` };
}

async function publishFixture(store, version, seed = 1) {
  const f = fixture(version, seed);
  return store.publish({ ...f, checksumSha256: sha256(f.weights) });
}

function recordTypes(store) {
  return store.inspect().records.map((r) => r.type).reverse();
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('并发首次加载同一版本只发生一次真实读取', async () => {
  const { store, dir } = await tempStore();
  await publishFixture(store, 'v1');

  const [a, b, c] = await Promise.all([
    store.acquire('v1'),
    store.acquire('v1'),
    store.acquire('v1'),
  ]);

  const stats = store.inspect().stats;
  assert.equal(stats.realReads, 1, '只允许一次真实磁盘读取');
  assert.equal(stats.loadCount, 1);
  assert.equal(stats.hits, 0, '并发等待不算命中');
  assert.equal(stats.coalesced, 2);

  const records = store.inspect().records;
  assert.equal(records.filter((r) => r.type === 'read').length, 1);
  const load = records.find((r) => r.type === 'load');
  assert.equal(load.coalesced, 2);

  const kinds = [a.kind, b.kind, c.kind].sort();
  assert.deepEqual(kinds, ['joined', 'joined', 'loaded']);
  assert.equal(a.checksumSha256, b.checksumSha256);

  a.release();
  b.release();
  c.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('已驻留版本再次请求命中，不重复读取', async () => {
  const { store, dir } = await tempStore();
  await publishFixture(store, 'v1');

  const first = await store.acquire('v1');
  first.release();
  const second = await store.acquire('v1');
  assert.equal(second.kind, 'hit');
  second.release();

  const stats = store.inspect().stats;
  assert.equal(stats.realReads, 1);
  assert.equal(stats.hits, 1);
  assert.equal(recordTypes(store).filter((t) => t === 'hit').length, 1);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('被租约持有的版本不会被内存回收', async () => {
  const { store, dir } = await tempStore({ capacity: 1 });
  await publishFixture(store, 'v1');
  await publishFixture(store, 'v2');

  const held = await store.acquire('v1');
  await assert.rejects(
    () => store.acquire('v2'),
    (err) => err instanceof StoreError && err.code === 'capacity_exhausted' && err.status === 503,
  );

  const snap = store.inspect();
  assert.deepEqual(snap.frames.map((f) => f.version), ['v1']);
  assert.equal(snap.frames[0].refCount, 1);
  assert.equal(snap.stats.evictions, 0, '在用帧不得被淘汰');
  assert.equal(snap.stats.pressure, 1);
  assert.equal(snap.perVersion.v2.pressure, 1, '逐版本计数不得为 NaN');
  assert.equal(recordTypes(store).filter((t) => t === 'pressure').length, 1);

  held.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('容量耗尽时，空闲的 LRU 帧被淘汰以腾出空间', async () => {
  const { store, dir } = await tempStore({ capacity: 1 });
  await publishFixture(store, 'v1');
  await publishFixture(store, 'v2');

  (await store.acquire('v1')).release();
  const b = await store.acquire('v2');
  assert.equal(b.kind, 'loaded');
  b.release();

  const snap = store.inspect();
  assert.deepEqual(snap.frames.map((f) => f.version), ['v2']);
  assert.equal(snap.stats.evictions, 1);
  const evict = snap.records.find((r) => r.type === 'evict');
  assert.equal(evict.version, 'v1');
  assert.equal(evict.reason, 'lru');

  await fsp.rm(dir, { recursive: true, force: true });
});

test('LRU 顺序由使用情况决定而非加载顺序', async () => {
  const { store, dir } = await tempStore({ capacity: 2 });
  for (const v of ['v1', 'v2', 'v3']) await publishFixture(store, v);

  (await store.acquire('v1')).release();
  (await store.acquire('v2')).release();
  (await store.acquire('v1')).release(); // v1 变成最近使用
  (await store.acquire('v3')).release(); // 应淘汰 v2

  const versions = store.inspect().frames.map((f) => f.version);
  assert.deepEqual(versions, ['v1', 'v3']);
  assert.equal(store.inspect().stats.evictions, 1);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('新版本发布成功后，旧版本内容与驻留态都不受影响', async () => {
  const { store, dir } = await tempStore({ capacity: 3 });
  const oldManifest = await publishFixture(store, 'v1', 1);
  const held = await store.acquire('v1');
  const oldChecksum = held.checksumSha256;

  const newManifest = await publishFixture(store, 'v2', 999);
  assert.notEqual(newManifest.checksumSha256, oldChecksum);

  const v1 = await fsp.readFile(path.join(dir, 'v1', 'weights.bin'));
  assert.equal(sha256(v1), oldManifest.checksumSha256, '旧版本文件未被改写');
  assert.equal(held.checksumSha256, oldChecksum);

  const snap = store.inspect();
  assert.deepEqual(snap.frames.map((f) => f.version), ['v1']);
  assert.equal(snap.frames[0].refCount, 1, '在用的旧版本帧保持驻留');

  const again = await store.acquire('v1');
  assert.equal(again.kind, 'hit');
  again.release();
  held.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('发布同名版本失败（409），旧版仍可加载且内容不变', async () => {
  const { store, dir } = await tempStore();
  const original = await publishFixture(store, 'v1', 1);

  const replacement = fixture('v1', 777);
  await assert.rejects(
    () => store.publish({ ...replacement, checksumSha256: sha256(replacement.weights) }),
    (err) => err instanceof StoreError && err.code === 'version_exists' && err.status === 409,
  );

  const onDisk = await fsp.readFile(path.join(dir, 'v1', 'weights.bin'));
  assert.equal(sha256(onDisk), original.checksumSha256);

  const lease = await store.acquire('v1');
  assert.equal(lease.checksumSha256, original.checksumSha256);
  lease.release();

  const rec = store.inspect().records.find((r) => r.type === 'publish-fail');
  assert.equal(rec.reason, 'exists');
  assert.match(rec.detail, /旧版本/);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('校验和不匹配的发布被拒绝，且不产生新版本目录', async () => {
  const { store, dir } = await tempStore();
  await publishFixture(store, 'v1');

  const bad = fixture('v2', 5);
  await assert.rejects(
    () => store.publish({ ...bad, checksumSha256: '0'.repeat(64) }),
    (err) => err instanceof StoreError && err.code === 'checksum_mismatch' && err.status === 422,
  );

  const names = await fsp.readdir(dir);
  assert.deepEqual(names.filter((n) => !n.startsWith('.')), ['v1']);
  assert.equal(store.inspect().stats.publishFail, 1);
  assert.equal(store.inspect().perVersion.v2.publishFail, 1);
  assert.equal(store.inspect().perVersion.v1.publishOk, 1);
  assert.ok(store.inspect().records.some((r) => r.type === 'publish-fail' && r.reason === 'checksum'));

  // 旧版本依旧可加载
  const lease = await store.acquire('v1');
  lease.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('运行时缩容只淘汰空闲帧，在用帧保留', async () => {
  const { store, dir } = await tempStore({ capacity: 3 });
  for (const v of ['v1', 'v2', 'v3']) await publishFixture(store, v);
  (await store.acquire('v1')).release();
  (await store.acquire('v2')).release();
  const held = await store.acquire('v3');

  const result = store.setCapacity(1);
  assert.equal(result.capacity, 1);
  assert.deepEqual(result.evicted, ['v1', 'v2']);
  assert.deepEqual(store.inspect().frames.map((f) => f.version), ['v3']);
  assert.equal(store.inspect().frames[0].refCount, 1);

  held.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('加载失败不会留下驻留帧，且可重试成功', async () => {
  const { store, dir } = await tempStore();
  await publishFixture(store, 'v1');

  const weightsPath = path.join(dir, 'v1', 'weights.bin');
  const good = await fsp.readFile(weightsPath);
  await fsp.writeFile(weightsPath, Buffer.from('{"tampered":true}'));

  await assert.rejects(() => store.acquire('v1'), (err) => err.code === 'checksum_mismatch');
  assert.deepEqual(store.inspect().frames, []);
  assert.equal(store.inspect().stats.realReads, 1);

  await fsp.writeFile(weightsPath, good);
  const lease = await store.acquire('v1');
  assert.equal(lease.kind, 'loaded');
  lease.release();
  await fsp.rm(dir, { recursive: true, force: true });
});

test('snapshot 正确标记发布/驻留/加载状态并给出逐版本统计', async () => {
  const { store, dir } = await tempStore({ capacity: 2 });
  await publishFixture(store, 'v1');
  await publishFixture(store, 'v2');

  const lease = await store.acquire('v1');
  const snap = await store.snapshot();
  const v1 = snap.published.find((p) => p.version === 'v1');
  const v2 = snap.published.find((p) => p.version === 'v2');
  assert.equal(v1.resident, true);
  assert.equal(v1.refCount, 1);
  assert.equal(v2.resident, false);
  assert.equal(v2.stats.realReads, 0);

  const pending = store.acquire('v2'); // 触发加载
  await wait(5);
  const mid = await store.snapshot();
  assert.ok(mid.loading.some((l) => l.version === 'v2'));
  assert.equal(mid.published.find((p) => p.version === 'v2').loading, true);

  (await pending).release();
  lease.release();
  await fsp.rm(dir, { recursive: true, force: true });
});
