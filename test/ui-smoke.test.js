import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 没有浏览器可用，这里用最小 DOM 桩运行 public/app.js，
 * 并喂入 ModelStore 生成的真实 snapshot，验证渲染路径与数据绑定。
 */

class ClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  contains(c) { return this.set.has(c); }
}

class El {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.className = '';
    this.style = {};
    this.classList = new ClassList();
    this._text = '';
    this.value = '';
    this.disabled = false;
    this.onclick = null;
    this.onsubmit = null;
    this.title = '';
  }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() { return this._text; }
  append(...nodes) { this.children.push(...nodes); }
  prepend(node) { this.children.unshift(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener() {}
  setAttribute() {}
  get elements() { return this.value === undefined ? {} : this.value; }
}

const registry = new Map();
function get(sel) {
  if (!registry.has(sel)) {
    const e = new El(sel.includes('input') || sel === '#text' || sel === '#capacity' ? 'input' : 'div');
    registry.set(sel, e);
  }
  return registry.get(sel);
}

globalThis.document = {
  querySelector: (sel) => get(sel),
  querySelectorAll: () => [],
  createElement: (tag) => new El(tag),
  activeElement: null,
};

let stateHandler = null;
globalThis.EventSource = class {
  constructor() { this.listeners = {}; }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
    if (type === 'state') stateHandler = fn;
  }
};

const REAL_SNAPSHOT = { current: null };
globalThis.fetch = async (url) => ({
  ok: true,
  status: 200,
  json: async () => REAL_SNAPSHOT.current,
});

const flat = (node) => {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') { out.push(String(n)); return; }
    if (n._text) out.push(n._text);
    for (const c of n.children || []) walk(c);
  };
  walk(node);
  return out.join(' ');
};

test('页面渲染真实 snapshot：统计、版本、驻留帧、记录', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ui-snap-'));
  const { ModelStore, sha256 } = await import('../src/model-store.js');
  const { buildWeights, modelConfig } = await import('../src/tiny-model.js');
  const store = new ModelStore({ dir, capacity: 2, readDelayMs: 5 });

  for (const [v, seed] of [['v1', 1], ['v2', 2], ['v3', 3]]) {
    const config = modelConfig(seed);
    const weights = Buffer.from(JSON.stringify(buildWeights({ seed, hidden: config.hidden, layers: config.layers })));
    await store.publish({ version: v, weights, config, label: `${v} 标签`, checksumSha256: sha256(weights) });
  }
  (await store.acquire('v1')).release();
  (await store.acquire('v2')).release();
  (await store.acquire('v1')).release();
  (await store.acquire('v3')).release(); // 淘汰 v2
  const held = await store.acquire('v3');

  REAL_SNAPSHOT.current = await store.snapshot();
  assert.equal(REAL_SNAPSHOT.current.stats.evictions, 1);

  await import('../public/app.js');
  assert.ok(stateHandler, 'app.js 应订阅 state 事件');
  stateHandler({ data: JSON.stringify(REAL_SNAPSHOT.current) });

  const statsText = ['#s-reads', '#s-hits', '#s-evict', '#s-resident', '#s-loading']
    .map((sel) => get(sel).textContent).join(',');
  // 真实读取 3 次（v1/v2/v3 各一次），命中 2 次（v1 二次、v3 二次）
  assert.equal(statsText, '3,2,1,2,0');

  const versionsText = flat(get('#versions'));
  assert.match(versionsText, /v1/);
  assert.match(versionsText, /v2/);
  assert.match(versionsText, /v3/);
  assert.match(versionsText, /使用中/); // v3 被持有
  assert.match(versionsText, /v3 标签/);

  const framesText = flat(get('#frames'));
  assert.match(framesText, /引用 1/);
  assert.match(framesText, /KB/);

  const recordsText = flat(get('#records'));
  assert.match(recordsText, /磁盘读取/);
  assert.match(recordsText, /加载/);
  assert.match(recordsText, /命中/);
  assert.match(recordsText, /淘汰/);

  held.release();
  await fsp.rm(dir, { recursive: true, force: true });
});
