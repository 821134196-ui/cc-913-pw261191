import { EventEmitter } from 'node:events';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MANIFEST_FORMAT = 'tiny-model/v1';
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export class StoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const delay = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
const now = () => Date.now();

export function assertVersion(version) {
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new StoreError('bad_version', '版本名只能是字母/数字开头，可含 . _ -，最长 48 字符', 400);
  }
}

function assertFileName(name, field) {
  if (typeof name !== 'string' || !FILE_RE.test(name)) {
    throw new StoreError('bad_manifest', `${field} 必须是不含路径分隔符的文件名`, 422);
  }
}

function validateManifest(raw, version) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StoreError('bad_manifest', 'manifest.json 不是对象', 422);
  }
  if (raw.format !== MANIFEST_FORMAT) {
    throw new StoreError('bad_manifest', `不支持的模型格式：${raw.format}`, 422);
  }
  if (raw.version !== version) {
    throw new StoreError('bad_manifest', `清单版本 ${raw.version} 与目录 ${version} 不一致`, 422);
  }
  assertFileName(raw.weightsFile, 'weightsFile');
  assertFileName(raw.configFile, 'configFile');
  if (typeof raw.checksumSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.checksumSha256)) {
    throw new StoreError('bad_manifest', 'checksumSha256 必须是 64 位小写十六进制', 422);
  }
  if (!Number.isInteger(raw.bytes) || raw.bytes < 0) {
    throw new StoreError('bad_manifest', 'bytes 无效', 422);
  }
  return {
    format: raw.format,
    version: raw.version,
    label: typeof raw.label === 'string' ? raw.label.slice(0, 80) : '',
    weightsFile: raw.weightsFile,
    configFile: raw.configFile,
    checksumSha256: raw.checksumSha256,
    bytes: raw.bytes,
    publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : null,
  };
}

/**
 * 模型驻留管理器。
 *
 * 不变量：
 *  1. 同一版本首次加载只做一次真实磁盘读取（并发请求共享同一个加载 Promise）。
 *  2. 正在被租约持有的帧绝不会被回收；容量不足时宁可返回 503。
 *  3. 每个版本一个不可变目录，发布通过 staging + rename 原子生效，失败不影响旧版本。
 */
export class ModelStore extends EventEmitter {
  constructor({
    dir,
    capacity = 2,
    readDelayMs = 0,
    recordLimit = 500,
  }) {
    super();
    if (!dir) throw new Error('ModelStore 需要一个模型目录');
    this.dir = path.resolve(dir);
    this.capacity = Math.max(1, Number(capacity) || 1);
    this.readDelayMs = Math.max(0, Number(readDelayMs) || 0);
    this.recordLimit = recordLimit;

    this._frames = new Map();      // version -> frame，插入顺序 = 加载顺序（命中时移到末尾）
    this._loading = new Map();     // version -> { startedAt, promise, coalesced }
    this._reservations = new Map();// version -> 正在等待租约的请求数（含正在加载的）
    this._records = [];            // 事件环形缓冲，旧 -> 新
    this._seq = 0;
    this._leaseSeq = 0;
    this._manifestCache = new Map();

    this._stats = {
      realReads: 0,
      loadCount: 0,
      hits: 0,
      coalesced: 0,
      evictions: 0,
      bytesRead: 0,
      pressure: 0,
      loadErrors: 0,
      publishOk: 0,
      publishFail: 0,
    };
    this._perVersion = new Map(); // version -> 版本级统计
  }

  // ---------- 统计 & 事件 ----------

  _v(version) {
    let s = this._perVersion.get(version);
    if (!s) {
      s = {
        realReads: 0,
        loadCount: 0,
        hits: 0,
        coalesced: 0,
        evictions: 0,
        bytesRead: 0,
        acquisitions: 0,
        lastReadAt: null,
        lastLoadAt: null,
      };
      this._perVersion.set(version, s);
    }
    return s;
  }

  _bump(version, key, amount = 1) {
    this._stats[key] += amount;
    if (!version) return;
    const s = this._v(version);
    // 逐版本计数器按需初始化，避免出现 NaN。
    if (typeof s[key] !== 'number') s[key] = 0;
    s[key] += amount;
  }

  _record(type, version, detail = {}) {
    const rec = {
      seq: ++this._seq,
      type,
      version: version ?? null,
      at: new Date().toISOString(),
      ...detail,
    };
    this._records.push(rec);
    if (this._records.length > this.recordLimit) {
      this._records.splice(0, this._records.length - this.recordLimit);
    }
    this.emit('record', rec);
    return rec;
  }

  statsFor(version) {
    return { ...(this._perVersion.get(version) || {}) };
  }

  // ---------- 加载：单飞 + 引用计数 + LRU ----------

  _evictable(frame) {
    return frame.refCount === 0 && !this._reservations.get(frame.version);
  }

  _evictOne(reason = 'lru') {
    for (const [version, frame] of this._frames) {
      if (!this._evictable(frame)) continue;
      this._frames.delete(version);
      this._bump(version, 'evictions');
      this._record('evict', version, {
        reason,
        bytes: frame.bytes,
        detail: `释放 ${frame.bytes} 字节，加载于 ${frame.loadedAt}`,
      });
      return frame;
    }
    return null;
  }

  _ensureSlot() {
    let guard = 0;
    while (this._frames.size + this._loading.size >= this.capacity) {
      if (!this._evictOne()) return false;
      if (++guard > 1000) return false;
    }
    return true;
  }

  _startLoad(version) {
    const entry = { version, startedAt: now(), coalesced: 0, promise: null };
    this._loading.set(version, entry);
    entry.promise = this._doLoad(version, entry).finally(() => {
      if (this._loading.get(version) === entry) this._loading.delete(version);
    });
    // 如果没有任何请求等待这次加载（理论上不会），避免未处理的拒绝。
    entry.promise.catch(() => {});
    return entry;
  }

  async _doLoad(version, entry) {
    const startedAt = now();
    try {
      const manifest = await this._readManifest(version);
      const weightsPath = path.join(this.dir, version, manifest.weightsFile);
      const configPath = path.join(this.dir, version, manifest.configFile);

      await delay(this.readDelayMs);
      const raw = await fsp.readFile(weightsPath);
      this._bump(version, 'realReads');
      this._bump(version, 'bytesRead', raw.length);
      this._v(version).lastReadAt = new Date().toISOString();
      this._record('read', version, {
        bytes: raw.length,
        detail: `从磁盘读取 ${raw.length} 字节`,
      });

      const digest = sha256(raw);
      if (digest !== manifest.checksumSha256) {
        throw new StoreError(
          'checksum_mismatch',
          `模型文件校验失败：期望 ${manifest.checksumSha256.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…`,
          502,
        );
      }

      const config = JSON.parse((await fsp.readFile(configPath, 'utf8')).toString());
      const weights = JSON.parse(raw.toString('utf8'));
      const loadedAt = new Date().toISOString();

      const frame = {
        version,
        label: manifest.label,
        bytes: raw.length,
        checksumSha256: digest,
        manifest,
        config,
        weights,
        loadedAt,
        lastUsedAt: loadedAt,
        refCount: 0,
        hits: 0,
        acquisitions: 0,
        readAt: startedAt,
      };
      this._frames.set(version, frame);
      this._bump(version, 'loadCount');
      this._v(version).lastLoadAt = loadedAt;
      this._record('load', version, {
        bytes: raw.length,
        tookMs: now() - startedAt,
        coalesced: entry.coalesced,
        detail:
          entry.coalesced > 0
            ? `真实加载完成，${entry.coalesced} 个并发请求合并等待`
            : '真实加载完成',
      });
      return frame;
    } catch (err) {
      this._bump(version, 'loadErrors');
      this._record('load-fail', version, {
        code: err.code || 'load_error',
        detail: err.message,
      });
      throw err instanceof StoreError
        ? err
        : new StoreError('load_error', `加载 ${version} 失败：${err.message}`, 502);
    }
  }

  _touch(frame) {
    // Map 的插入顺序充当 LRU：命中后移到末尾。
    this._frames.delete(frame.version);
    this._frames.set(frame.version, frame);
  }

  _lease(frame, kind) {
    frame.refCount += 1;
    frame.acquisitions += 1;
    frame.lastUsedAt = new Date().toISOString();
    this._touch(frame);
    this._bump(frame.version, 'acquisitions');
    if (kind === 'hit') {
      frame.hits += 1;
      this._bump(frame.version, 'hits');
      this._record('hit', frame.version, {
        refCount: frame.refCount,
        detail: `命中驻留模型（引用 ${frame.refCount}）`,
      });
    }
    const lease = {
      id: ++this._leaseSeq,
      version: frame.version,
      kind,
      frame,
      loadedAt: frame.loadedAt,
      checksumSha256: frame.checksumSha256,
      released: false,
      release: () => {
        if (lease.released) return;
        lease.released = true;
        frame.refCount = Math.max(0, frame.refCount - 1);
        frame.lastUsedAt = new Date().toISOString();
      },
    };
    return lease;
  }

  async _awaitLoad(version, entry, kind) {
    this._reservations.set(version, (this._reservations.get(version) || 0) + 1);
    try {
      await entry.promise;
      const frame = this._frames.get(version);
      if (!frame) {
        throw new StoreError('internal', `加载完成后找不到 ${version} 的驻留帧`, 500);
      }
      return this._lease(frame, kind);
    } finally {
      const left = (this._reservations.get(version) || 1) - 1;
      if (left <= 0) this._reservations.delete(version);
      else this._reservations.set(version, left);
    }
  }

  /**
   * 获取一个版本的租约。返回的 lease 必须 release()。
   * - kind === 'hit'     直接命中驻留模型
   * - kind === 'loaded'  由本次调用触发真实加载
   * - kind === 'joined'  等待了别的请求触发的同一版本加载
   */
  async acquire(version) {
    assertVersion(version);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const frame = this._frames.get(version);
      if (frame) return this._lease(frame, 'hit');

      const pending = this._loading.get(version);
      if (pending) {
        pending.coalesced += 1;
        this._bump(version, 'coalesced');
        return this._awaitLoad(version, pending, 'joined');
      }

      if (!this._ensureSlot()) {
        this._bump(version, 'pressure');
        this._record('pressure', version, {
          capacity: this.capacity,
          resident: [...this._frames.keys()],
          detail: `容量 ${this.capacity} 已满且驻留模型都在使用中，拒绝加载`,
        });
        throw new StoreError(
          'capacity_exhausted',
          `容量已满：${this.capacity} 个驻留模型都在使用中，无法加载 ${version}`,
          503,
        );
      }

      const entry = this._startLoad(version);
      return this._awaitLoad(version, entry, 'loaded');
    }
    throw new StoreError('busy', '获取模型租约时发生竞争，请重试', 503);
  }

  async run(version, fn) {
    const lease = await this.acquire(version);
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  setCapacity(next) {
    const cap = Math.max(1, Math.floor(Number(next) || 0));
    this.capacity = cap;
    const evicted = [];
    while (this._frames.size > cap) {
      const frame = this._evictOne('shrink');
      if (!frame) break;
      evicted.push(frame.version);
    }
    return { capacity: cap, evicted };
  }

  // ---------- 版本目录 & 原子发布 ----------

  async _readManifest(version) {
    const cached = this._manifestCache.get(version);
    if (cached) return cached;
    const manifestPath = path.join(this.dir, version, 'manifest.json');
    let raw;
    try {
      raw = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    } catch (err) {
      throw new StoreError('manifest_missing', `读取 ${version} 的 manifest.json 失败：${err.message}`, 404);
    }
    const manifest = validateManifest(raw, version);
    this._manifestCache.set(version, manifest);
    return manifest;
  }

  async publishedVersions() {
    let entries;
    try {
      entries = await fsp.readdir(this.dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const versions = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!VERSION_RE.test(entry.name)) continue;
      try {
        versions.push(await this._readManifest(entry.name));
      } catch {
        // 目录不完整（例如手工放进来的杂物）不列为可发布版本。
      }
    }
    versions.sort((a, b) => String(a.publishedAt).localeCompare(String(b.publishedAt)));
    return versions;
  }

  /**
   * 原子发布：完整写入 staging 目录后 rename 到最终目录。
   * 同一版本已存在、或校验和不匹配时失败，旧版本目录保持不变。
   */
  async publish({ version, weights, config, checksumSha256, label = '' }) {
    assertVersion(version);
    if (!Buffer.isBuffer(weights) || weights.length === 0) {
      throw new StoreError('bad_weights', 'weights 必须是非空 Buffer', 400);
    }
    this.validateConfig(config);

    const digest = sha256(weights);
    if (checksumSha256 && checksumSha256 !== digest) {
      this._bump(version, 'publishFail');
      this._record('publish-fail', version, {
        reason: 'checksum',
        expected: String(checksumSha256).slice(0, 12),
        actual: digest.slice(0, 12),
        detail: `声明的校验和与实际内容不符，旧版本未受影响`,
      });
      throw new StoreError(
        'checksum_mismatch',
        `发布被拒绝：校验和不匹配（期望 ${String(checksumSha256).slice(0, 12)}…，实际 ${digest.slice(0, 12)}…）`,
        422,
      );
    }

    const target = path.join(this.dir, version);
    if (this._manifestCache.has(version) || (await this._pathExists(target))) {
      this._bump(version, 'publishFail');
      this._record('publish-fail', version, {
        reason: 'exists',
        detail: '版本已存在，发布被拒绝；旧版本保持可用',
      });
      throw new StoreError('version_exists', `版本 ${version} 已存在`, 409);
    }

    const staging = path.join(this.dir, `.staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    const manifest = {
      format: MANIFEST_FORMAT,
      version,
      label: typeof label === 'string' ? label.slice(0, 80) : '',
      weightsFile: 'weights.bin',
      configFile: 'config.json',
      checksumSha256: digest,
      bytes: weights.length,
      publishedAt: new Date().toISOString(),
    };

    try {
      await fsp.mkdir(staging, { recursive: true });
      this._record('publish', version, {
        stage: 'begin',
        bytes: weights.length,
        detail: `写入暂存目录 ${path.basename(staging)}`,
      });
      await this._writeFileDurable(path.join(staging, 'weights.bin'), weights);
      await this._writeFileDurable(
        path.join(staging, 'config.json'),
        Buffer.from(JSON.stringify(config)),
      );
      await this._writeFileDurable(
        path.join(staging, 'manifest.json'),
        Buffer.from(JSON.stringify(manifest, null, 2)),
      );

      const check = await fsp.readFile(path.join(staging, 'weights.bin'));
      if (sha256(check) !== digest) {
        throw new StoreError('publish_verify_failed', '暂存文件回读校验失败', 500);
      }

      await fsp.rename(staging, target); // 原子生效；目标已存在时 ENOTEMPTY
    } catch (err) {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
      if (err instanceof StoreError && err.code === 'version_exists') {
        this._bump(version, 'publishFail');
        throw err;
      }
      if (err.code === 'ENOTEMPTY' || err.code === 'EEXIST' || err.code === 'ENOTDIR') {
        this._bump(version, 'publishFail');
        this._record('publish-fail', version, {
          reason: 'exists',
          detail: '并发发布冲突，版本目录已存在；旧版本保持可用',
        });
        throw new StoreError('version_exists', `版本 ${version} 已存在（并发发布冲突）`, 409);
      }
      if (err instanceof StoreError) {
        this._bump(version, 'publishFail');
        this._record('publish-fail', version, { reason: err.code, detail: err.message });
        throw err;
      }
      this._bump(version, 'publishFail');
      this._record('publish-fail', version, {
        reason: err.code || 'io_error',
        detail: `发布失败：${err.message}`,
      });
      throw new StoreError('publish_failed', `发布失败：${err.message}`, 500);
    }

    this._manifestCache.set(version, manifest);
    this._bump(version, 'publishOk');
    this._record('publish', version, {
      stage: 'done',
      bytes: weights.length,
      checksum: digest.slice(0, 12),
      detail: `版本已原子发布（${weights.length} 字节）`,
    });
    return manifest;
  }

  validateConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new StoreError('bad_config', 'config 必须是对象', 400);
    }
    const { hidden, layers, evalDelayMs } = config;
    if (!Number.isInteger(hidden) || hidden < 1 || hidden > 64) {
      throw new StoreError('bad_config', 'config.hidden 必须是 1..64 的整数', 400);
    }
    if (!Number.isInteger(layers) || layers < 1 || layers > 8) {
      throw new StoreError('bad_config', 'config.layers 必须是 1..8 的整数', 400);
    }
    if (evalDelayMs !== undefined && (!Number.isInteger(evalDelayMs) || evalDelayMs < 0 || evalDelayMs > 2000)) {
      throw new StoreError('bad_config', 'config.evalDelayMs 必须是 0..2000 的整数', 400);
    }
  }

  async _writeFileDurable(file, buf) {
    const handle = await fsp.open(file, 'w');
    try {
      await handle.writeFile(buf);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async _pathExists(p) {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  }

  // ---------- 快照 ----------

  _frameView(frame) {
    return {
      version: frame.version,
      label: frame.label,
      bytes: frame.bytes,
      checksumSha256: frame.checksumSha256,
      loadedAt: frame.loadedAt,
      lastUsedAt: frame.lastUsedAt,
      refCount: frame.refCount,
      hits: frame.hits,
      acquisitions: frame.acquisitions,
      inUse: frame.refCount > 0,
    };
  }

  inspect() {
    return {
      capacity: this.capacity,
      readDelayMs: this.readDelayMs,
      frames: [...this._frames.values()].map((f) => this._frameView(f)),
      loading: [...this._loading.values()].map((e) => ({
        version: e.version,
        startedAt: new Date(e.startedAt).toISOString(),
        coalesced: e.coalesced,
      })),
      reservations: Object.fromEntries(this._reservations),
      stats: { ...this._stats },
      perVersion: Object.fromEntries(
        [...this._perVersion.entries()].map(([v, s]) => [v, { ...s }]),
      ),
      records: [...this._records].reverse(), // 最新在前
    };
  }

  async snapshot() {
    const base = this.inspect();
    const published = await this.publishedVersions();
    const resident = new Map(base.frames.map((f) => [f.version, f]));
    const loading = new Set(base.loading.map((l) => l.version));
    return {
      ...base,
      published: published.map((m) => {
        const frame = resident.get(m.version);
        return {
          ...m,
          resident: Boolean(frame),
          loading: loading.has(m.version),
          refCount: frame?.refCount ?? 0,
          hits: frame?.hits ?? 0,
          loadedAt: frame?.loadedAt ?? null,
          stats: this.statsFor(m.version),
        };
      }),
    };
  }
}
