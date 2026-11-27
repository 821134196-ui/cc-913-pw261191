const VOCAB = 96;
const HIDDEN = 32;
const LAYERS = 2;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function modelConfig(seed) {
  return {
    kind: 'tiny-mlp',
    vocab: VOCAB,
    hidden: HIDDEN,
    layers: LAYERS,
    seed,
    evalDelayMs: 120,
  };
}

function randArray(rand, n, scale = 0.35) {
  return Array.from({ length: n }, () => Number(((rand() - 0.5) * 2 * scale).toFixed(5)));
}

/**
 * 生成一个确定性的小模型（纯 JSON，可入库、可校验）。
 */
export function buildWeights({ seed, hidden = HIDDEN, layers = LAYERS, vocab = VOCAB }) {
  const rand = mulberry32(seed);
  const emb = randArray(rand, vocab * hidden);
  const layerWeights = [];
  const layerBiases = [];
  for (let l = 0; l < layers; l += 1) {
    layerWeights.push(randArray(rand, hidden * hidden, 0.25));
    layerBiases.push(randArray(rand, hidden, 0.05));
  }
  const out = randArray(rand, hidden * vocab, 0.25);
  return {
    format: 'tiny-mlp/v1',
    vocab,
    hidden,
    layers,
    emb,
    layerWeights,
    layerBiases,
    out,
  };
}

function topK(probs, k) {
  return Array.from(probs, (p, i) => ({ token: i, p }))
    .sort((a, b) => b.p - a.p)
    .slice(0, k)
    .map(({ token, p }) => ({ token, char: String.fromCharCode(token + 32), p: Number(p.toFixed(4)) }));
}

/**
 * 推理：字符向量求和 -> 若干 Relu 全连接层 -> 词表 logits。
 */
export function forward(model, text, { topk = 5 } = {}) {
  const { vocab, hidden, layers } = model;
  const h = new Float64Array(hidden);
  const chars = [...String(text)];
  for (const ch of chars) {
    const idx = (ch.codePointAt(0) - 32 + vocab * 4) % vocab;
    const base = idx * hidden;
    for (let i = 0; i < hidden; i += 1) h[i] += model.emb[base + i];
  }
  if (chars.length > 0) {
    for (let i = 0; i < hidden; i += 1) h[i] /= Math.sqrt(chars.length);
  }

  for (let l = 0; l < layers; l += 1) {
    const w = model.layerWeights[l];
    const b = model.layerBiases[l];
    const next = new Float64Array(hidden);
    for (let o = 0; o < hidden; o += 1) {
      let sum = b[o];
      const row = o * hidden;
      for (let i = 0; i < hidden; i += 1) sum += w[row + i] * h[i];
      next[o] = sum > 0 ? sum : 0;
    }
    h.set(next);
  }

  const logits = new Float64Array(vocab);
  let max = -Infinity;
  for (let o = 0; o < vocab; o += 1) {
    let sum = 0;
    const row = o * hidden;
    for (let i = 0; i < hidden; i += 1) sum += model.out[row + i] * h[i];
    logits[o] = sum;
    if (sum > max) max = sum;
  }
  let total = 0;
  const probs = new Float64Array(vocab);
  for (let o = 0; o < vocab; o += 1) {
    const e = Math.exp(logits[o] - max);
    probs[o] = e;
    total += e;
  }
  let entropy = 0;
  for (let o = 0; o < vocab; o += 1) {
    probs[o] /= total;
    if (probs[o] > 0) entropy -= probs[o] * Math.log(probs[o]);
  }

  return {
    top: topK(probs, topk),
    entropyBits: Number((entropy / Math.LN2).toFixed(2)),
  };
}
