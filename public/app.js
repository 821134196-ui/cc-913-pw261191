const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const state = {
  versions: [],        // 已发布版本（来自 /api/state）
  batches: [['v1', 'v1', 'v2'], ['v2']],
  busy: false,
  recordsSeen: new Set(),
};

// ---------- 渲染 ----------

function renderStats(stats, frames, loading) {
  $('#s-reads').textContent = stats.realReads;
  $('#s-loads').textContent = stats.loadCount;
  $('#s-hits').textContent = stats.hits;
  $('#s-coalesced').textContent = stats.coalesced;
  $('#s-evict').textContent = stats.evictions;
  $('#s-pressure').textContent = stats.pressure;
  $('#s-resident').textContent = frames.length;
  $('#s-loading').textContent = loading.length;
}

function renderVersions(snapshot) {
  const wrap = $('#versions');
  wrap.replaceChildren();
  const versions = snapshot.published;
  if (versions.length === 0) {
    wrap.append(el('div', 'empty', '暂无已发布版本'));
    return;
  }
  const loadingSet = new Set(snapshot.loading.map((l) => l.version));
  for (const v of versions) {
    const card = el('div', 'version');
    const head = el('div', 'head');
    const dot = el('span', `dotp ${v.resident ? 'resident' : loadingSet.has(v.version) ? 'loading' : 'cold'}`);
    head.append(dot, el('span', 'name', v.version));
    if (v.label) head.append(el('span', 'pill', v.label));
    if (v.resident) head.append(el('span', `pill ${v.refCount > 0 ? 'inuse' : ''}`, v.refCount > 0 ? `使用中 ×${v.refCount}` : '驻留空闲'));
    if (loadingSet.has(v.version)) head.append(el('span', 'pill pending', '加载中'));
    if (v.stats?.realReads) head.append(el('span', 'pill', `真实读取 ${v.stats.realReads}`));
    if (v.stats?.hits) head.append(el('span', 'pill', `命中 ${v.stats.hits}`));

    const actions = el('div', 'actions');
    const sendBtn = el('button', 'btn ghost', '请求');
    sendBtn.onclick = () => sendBatch([[v.version]]);
    actions.append(sendBtn);
    head.append(actions);
    card.append(head);

    const meta = el('div', 'meta');
    meta.append(
      el('span', null, `${(v.bytes / 1024).toFixed(1)} KB`),
      el('span', null, `sha ${v.checksumSha256.slice(0, 12)}`),
      el('span', null, `发布 ${fmtTime(v.publishedAt)}`),
      v.loadedAt ? el('span', null, `加载于 ${fmtTime(v.loadedAt)}`) : el('span', null, '未加载'),
    );
    card.append(meta);
    wrap.append(card);
  }
  // 容量输入框跟随服务端
  const cap = $('#capacity');
  if (document.activeElement !== cap) cap.value = snapshot.capacity;
}

function renderFrames(frames) {
  const wrap = $('#frames');
  wrap.replaceChildren();
  if (frames.length === 0) {
    wrap.append(el('div', 'empty', '当前没有驻留帧'));
    return;
  }
  for (const f of frames) {
    const box = el('div', `frame ${f.inUse ? 'inuse' : 'idle'}`);
    const title = el('div', 'v', f.version);
    if (f.inUse) title.append(el('span', 'pill inuse', `引用 ${f.refCount}`));
    box.append(title);
    box.append(el('div', 'kv', `${f.label ? f.label + ' · ' : ''}大小 ${(f.bytes / 1024).toFixed(1)} KB`));
    box.append(el('div', 'kv', `命中 ${f.hits} · 引用 ${f.refCount}`));
    box.append(el('div', 'kv', `最近使用 ${fmtClock(f.lastUsedAt)}`));
    const bar = el('div', 'loadbar');
    const maxBytes = Math.max(...frames.map((x) => x.bytes), 1);
    const pct = Math.round((f.bytes / maxBytes) * 100);
    const i = el('i');
    i.style.width = `${pct}%`;
    bar.append(i);
    box.append(bar);
    wrap.append(box);
  }
}

const TYPE_TEXT = {
  read: '磁盘读取',
  load: '加载',
  hit: '命中',
  evict: '淘汰',
  pressure: '容量拒绝',
  publish: '发布',
  'publish-fail': '发布失败',
  'load-fail': '加载失败',
};

function renderRecords(records) {
  const wrap = $('#records');
  wrap.replaceChildren();
  for (const rec of records.slice(0, 200)) {
    const li = el('li');
    const t = el('time', null, fmtClock(rec.at));
    const tag = el('span', `tag ${rec.type}`, TYPE_TEXT[rec.type] || rec.type);
    const detail = el('span', 'detail');
    detail.textContent = `${rec.version ? rec.version + ' · ' : ''}${rec.detail || ''}`;
    li.append(t, tag, detail);
    wrap.append(li);
  }
}

function fmtClock(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}
function fmtTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

function applySnapshot(snapshot) {
  state.versions = snapshot.published.map((v) => v.version);
  renderStats(snapshot.stats, snapshot.frames, snapshot.loading);
  renderVersions(snapshot);
  renderFrames(snapshot.frames);
  renderRecords(snapshot.records);
  renderBatches();
}

// ---------- 并行请求面板 ----------

function renderBatches() {
  const wrap = $('#batches');
  wrap.replaceChildren();
  state.batches.forEach((batch, bi) => {
    const row = el('div', 'batch');
    row.append(el('span', 'tag', `组 ${bi + 1}`));
    for (const v of state.versions) {
      const chip = el('button', `chip ${batch.filter((x) => x === v).length ? 'on' : ''}`);
      const n = batch.filter((x) => x === v).length;
      chip.textContent = n > 1 ? `${v} ×${n}` : v;
      chip.onclick = (ev) => {
        if (ev.shiftKey || ev.altKey) {
          // 修饰键：追加一次（制造同一版本重复请求）
          batch.push(v);
        } else {
          // 每次点击移除一个实例（保持同一版本可重复出现）
          const idx = batch.indexOf(v);
          if (idx >= 0) batch.splice(idx, 1);
        }
        renderBatches();
      };
      row.append(chip);
    }
    if (batch.length) {
      const send = el('button', 'btn ghost', '单独发送');
      send.style.padding = '.18rem .5rem';
      send.style.fontSize = '.74rem';
      send.onclick = () => sendBatch([batch]);
      row.append(send);
    }
    const rm = el('button', 'rm', '×');
    rm.title = '删除本组';
    rm.onclick = () => {
      state.batches.splice(bi, 1);
      renderBatches();
    };
    row.append(rm);
    wrap.append(row);
  });
  if (state.batches.length === 0) wrap.append(el('div', 'empty', '还没有请求组，点“+ 增加一组”'));
}

function currentText() {
  return $('#text').value.trim() || '模型驻留';
}

async function sendBatch(batches) {
  if (state.busy) return;
  state.busy = true;
  const buttons = document.querySelectorAll('button');
  buttons.forEach((b) => (b.disabled = true));
  $('#results').replaceChildren();
  const text = currentText();
  try {
    const starts = await Promise.all(
      batches.map(async (versions) => {
        const r = await fetch('/api/infer-group', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ versions, text }),
        });
        const group = await r.json();
        // 503 且带 results 表示是逐条失败（如容量拒绝），仍要展示细节。
        if (!r.ok && !Array.isArray(group.results)) {
          throw new Error(group.message || group.error || `HTTP ${r.status}`);
        }
        return group;
      }),
    );
    for (const group of starts) renderGroup(group);
    const fastest = Math.min(...starts.map((g) => g.wallMs));
    const slowest = Math.max(...starts.map((g) => g.wallMs));
    const note = el('div', 'res-group');
    note.append(el('div', 'summary', `并行发送 ${starts.length} 组 · 最快 ${fastest}ms · 最慢 ${slowest}ms`));
    $('#results').prepend(note);
    refreshState();
  } catch (err) {
    const box = el('div', 'res-group');
    box.append(el('div', 'res err', `请求失败：${err.message}`));
    $('#results').append(box);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    state.busy = false;
  }
}

function renderGroup(group) {
  const box = el('div', 'res-group');
  const summary = el('div', 'summary');
  const first = group.results?.find(Boolean);
  summary.append(
    el('span', null, `请求 ${group.totalRequested} 个 · 独立版本 ${group.uniqueRequested} 个`),
    el('span', null, `墙钟 ${group.wallMs}ms`),
    el('span', null, `设备 ${group.device || '—'}`),
    first?.label ? el('span', null, `模型 ${first.label}`) : '',
  );
  box.append(summary);
  for (const r of group.results || []) {
    if (!r) continue;
    const line = el('div', `res ${r.ok ? '' : 'err'}`);
    line.append(el('span', 'v', r.version));
    if (r.ok) {
      const tag = el('span', `tag ${r.lease === 'hit' ? 'hit' : 'load'}`,
        r.lease === 'hit' ? '命中' : r.lease === 'joined' ? '合并等待' : '加载');
      line.append(tag);
      const top = r.top.slice(0, 3).map((t) => `${t.char}${(t.p * 100).toFixed(0)}%`).join('  ') + `  · 熵 ${r.entropyBits}bit`;
      line.append(el('span', 'desc', `→ ${top}`));
      line.append(el('span', 'ms', `${r.totalMs}ms`));
      line.append(el('span', 'ms', `加载于 ${fmtClock(r.loadedAt)}`));
    } else {
      line.append(el('span', 'tag pressure', r.error));
      line.append(el('span', 'desc', r.message));
      line.append(el('span', 'ms', `${r.totalMs}ms`));
    }
    box.append(line);
  }
  $('#results').append(box);
}

async function refreshState() {
  try {
    const snap = await fetch('/api/state').then((r) => r.json());
    applySnapshot(snap);
  } catch {}
}

// ---------- 事件流 ----------

function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (ev) => {
    $('#conn-dot').classList.add('live');
    applySnapshot(JSON.parse(ev.data));
  });
  es.addEventListener('record', (ev) => {
    const rec = JSON.parse(ev.data);
    if (state.recordsSeen.has(rec.seq)) return;
    state.recordsSeen.add(rec.seq);
  });
  es.onerror = () => $('#conn-dot').classList.remove('live');
}

// ---------- 交互 ----------

$('#add-batch').onclick = () => {
  state.batches.push([]);
  renderBatches();
};

$('#send').onclick = () => {
  const batches = state.batches.filter((b) => b.length > 0);
  if (batches.length === 0) return;
  sendBatch(batches);
};

$('#cold-burst').onclick = () => {
  const rows = state.versions.map((v) => [v, v, v]);
  if (rows.length === 0) return;
  sendBatch(rows);
};

$('#capacity-apply').onclick = async () => {
  const capacity = Number($('#capacity').value);
  const hint = $('#capacity-hint');
  hint.className = 'hint';
  hint.textContent = '';
  try {
    const r = await fetch('/api/capacity', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capacity }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.message || '失败');
    hint.className = 'hint ok';
    hint.textContent = data.evicted.length
      ? `容量 → ${data.capacity}，淘汰 ${data.evicted.join(', ')}`
      : `容量 → ${data.capacity}`;
    refreshState();
  } catch (err) {
    hint.className = 'hint err';
    hint.textContent = err.message;
  }
};

$('#publish-form').onsubmit = async (ev) => {
  ev.preventDefault();
  const form = ev.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const hint = $('#publish-hint');
  hint.className = 'hint';
  hint.textContent = '发布中…';
  const payload = {
    version: data.version,
    label: data.label || undefined,
    hidden: Number(data.hidden),
    layers: Number(data.layers),
    evalDelayMs: Number(data.evalDelayMs),
    seed: Math.floor(Math.random() * 1e6),
  };
  if (data.fail) payload.declaredChecksum = '0'.repeat(64);
  try {
    const r = await fetch('/api/versions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await r.json();
    if (!r.ok) throw new Error(body.message || body.error || '发布失败');
    hint.className = 'hint ok';
    hint.textContent = `已发布 ${body.manifest.version}（${body.manifest.bytes} 字节，sha ${body.manifest.checksumSha256.slice(0, 12)}）`;
    form.reset();
    form.elements.hidden.value = 32;
    form.elements.layers.value = 2;
    form.elements.evalDelayMs.value = 120;
    refreshState();
  } catch (err) {
    hint.className = 'hint err';
    hint.textContent = `${err.message} · 旧版本仍可用`;
    refreshState();
  }
};

// ---------- 启动 ----------

connectEvents();
refreshState();
