import http from 'node:http';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelStore, StoreError, assertVersion, sha256 } from './src/model-store.js';
import { buildWeights, modelConfig, forward } from './src/tiny-model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.resolve(process.env.MODEL_DIR || path.join(__dirname, 'data', 'models'));
const PORT = Number(process.env.PORT || 3000);
const CAPACITY = Number(process.env.MODEL_CAPACITY || 2);
const READ_DELAY_MS = Number(process.env.MODEL_READ_DELAY_MS || 300);
const MAX_BODY = 512 * 1024;

const store = new ModelStore({ dir: DATA_DIR, capacity: CAPACITY, readDelayMs: READ_DELAY_MS });

// ---------- SSE ----------

const sseClients = new Set();
let broadcastScheduled = false;

function scheduleBroadcast() {
  if (broadcastScheduled) return;
  broadcastScheduled = true;
  setImmediate(async () => {
    broadcastScheduled = false;
    if (sseClients.size === 0) return;
    let payload;
    try {
      payload = JSON.stringify(await store.snapshot());
    } catch {
      return;
    }
    for (const res of sseClients) {
      res.write(`event: state\ndata: ${payload}\n\n`);
    }
  });
}

store.on('record', (rec) => {
  const line = `event: record\ndata: ${JSON.stringify(rec)}\n\n`;
  for (const res of sseClients) res.write(line);
  scheduleBroadcast();
});

setInterval(() => {
  for (const res of sseClients) res.write(': ping\n\n');
}, 15000).unref();

// ---------- helpers ----------

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function fail(res, err) {
  if (err instanceof StoreError) {
    return sendJson(res, err.status, { error: err.code, message: err.message });
  }
  console.error(err);
  return sendJson(res, 500, { error: 'internal', message: err?.message || '服务器错误' });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new StoreError('body_too_large', '请求体过大', 413);
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new StoreError('bad_json', '请求体不是合法 JSON', 400);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 404, { error: 'not_found', message: '文件不存在' });
  }
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: 'not_found', message: '文件不存在' });
  }
}

// ---------- 业务 ----------

const evalDelay = (ms) => new Promise((r) => setTimeout(r, ms));
const DEVICE = 'inference-worker-0';
const CLOCK = () => new Date().toISOString();

async function inferOne(version, text) {
  const t0 = Date.now();
  try {
    const result = await store.run(version, async (lease) => {
      const delay = Math.min(2000, Number(lease.frame.config?.evalDelayMs ?? 80));
      await evalDelay(delay);
      const out = forward(lease.frame.weights, text, { topk: 5 });
      return {
        version,
        label: lease.frame.label,
        checksum: lease.checksumSha256.slice(0, 12),
        loadedAt: lease.loadedAt,
        mode: lease.kind,
        top: out.top,
        entropyBits: out.entropyBits,
        evalMs: delay,
      };
    });
    return {
      ok: true,
      ...result,
      lease: result.mode,
      totalMs: Date.now() - t0,
      at: CLOCK(),
    };
  } catch (err) {
    return {
      ok: false,
      version,
      error: err.code || 'error',
      message: err.message,
      totalMs: Date.now() - t0,
      at: CLOCK(),
    };
  }
}

async function handleInfer(req, res) {
  const body = await readJson(req);
  if (!body.version) throw new StoreError('bad_request', '缺少 version', 400);
  const text = String(body.text ?? '模型驻留');
  const result = await inferOne(body.version, text.slice(0, 400));
  sendJson(res, result.ok ? 200 : 503, { device: DEVICE, result });
}

async function handleInferGroup(req, res) {
  const body = await readJson(req);
  const list = body.versions;
  if (!Array.isArray(list) || list.length === 0) {
    throw new StoreError('bad_request', 'versions 必须是非空数组', 400);
  }
  if (list.length > 8) throw new StoreError('bad_request', '一次最多 8 个版本', 400);
  for (const v of list) assertVersion(v);
  const text = String(body.text ?? '模型驻留').slice(0, 400);

  const t0 = Date.now();
  // 不去重：同一版本的并发请求交给 ModelStore 合并为一次真实读取。
  const results = await Promise.all(list.map((v) => inferOne(v, text)));
  const okCount = results.filter((r) => r.ok).length;
  // 全部失败（例如容量拒绝）时用 503，部分成功仍返回 200 并逐条标注。
  const status = okCount === 0 && results.length > 0 ? 503 : 200;
  sendJson(res, status, {
    device: DEVICE,
    uniqueRequested: new Set(list).size,
    totalRequested: list.length,
    wallMs: Date.now() - t0,
    results,
  });
}

async function handlePublish(req, res) {
  const body = await readJson(req);
  assertVersion(body.version);
  const seed = Number.isInteger(body.seed) ? body.seed : Math.floor(Math.random() * 1e6);
  const config = modelConfig(seed);
  if (body.hidden !== undefined) config.hidden = body.hidden;
  if (body.layers !== undefined) config.layers = body.layers;
  if (body.evalDelayMs !== undefined) config.evalDelayMs = body.evalDelayMs;
  store.validateConfig(config);

  const weightsObj = buildWeights({
    seed,
    hidden: config.hidden,
    layers: config.layers,
    vocab: config.vocab,
  });
  const weights = Buffer.from(JSON.stringify(weightsObj));
  const manifest = await store.publish({
    version: body.version,
    weights,
    config,
    checksumSha256: body.declaredChecksum,
    label: body.label || `tiny-mlp · ${config.layers} 层 · 隐藏 ${config.hidden}`,
  });
  scheduleBroadcast();
  sendJson(res, 201, {
    manifest,
    verify: { recomputedSha256: sha256(weights), bytes: weights.length },
    oldVersionsIntact: await store.snapshot().then((s) => s.published.map((p) => p.version)),
  });
}

async function handleCapacity(req, res) {
  const body = await readJson(req);
  const result = store.setCapacity(body.capacity);
  scheduleBroadcast();
  sendJson(res, 200, { ...result, note: '正在被使用的帧不会被回收；容量只影响之后可回收的帧' });
}

// ---------- 路由 ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;
  try {
    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, await store.snapshot());
    }
    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      res.write(`event: state\ndata: ${JSON.stringify(await store.snapshot())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (pathname === '/api/infer' && req.method === 'POST') return await handleInfer(req, res);
    if (pathname === '/api/infer-group' && req.method === 'POST') return await handleInferGroup(req, res);
    if (pathname === '/api/versions' && req.method === 'POST') return await handlePublish(req, res);
    if (pathname === '/api/capacity' && req.method === 'POST') return await handleCapacity(req, res);
    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'not_found', message: '接口不存在' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method_not_allowed', message: '不支持的请求方法' });
    }
    return await serveStatic(req, res, pathname);
  } catch (err) {
    return fail(res, err);
  }
});

// ---------- 种子数据 ----------

async function seedIfEmpty() {
  const existing = await store.publishedVersions().catch(() => []);
  // 模型目录使用小 JSON 权重文件替代真实模型文件。
  if (existing.length > 0) return;
  const seeds = [
    { version: 'v1', seed: 11, label: '基线小模型 v1' },
    { version: 'v2', seed: 22, label: '调优小模型 v2' },
  ];
  for (const s of seeds) {
    const config = modelConfig(s.seed);
    const weights = Buffer.from(
      JSON.stringify(buildWeights({ seed: s.seed, hidden: config.hidden, layers: config.layers })),
    );
    await store.publish({ version: s.version, weights, config, label: s.label });
  }
  await fsp.writeFile(
    path.join(DATA_DIR, 'README.txt'),
    '这些是用于演示驻留策略的小型 JSON 权重文件，不是真实模型。\n',
  );
  console.log(`已生成种子版本：${seeds.map((s) => s.version).join(', ')}`);
}

await fsp.mkdir(DATA_DIR, { recursive: true });
await seedIfEmpty();

server.listen(PORT, () => {
  console.log(`模型驻留控制台 http://localhost:${PORT}  (dir=${DATA_DIR}, capacity=${CAPACITY})`);
});
