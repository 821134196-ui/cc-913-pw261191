# 模型驻留控制台

一个零依赖的 Node.js 演示服务：推理进程按需把模型版本加载进内存，并发请求共享同一次加载，在用版本受引用计数保护，空闲版本按 LRU 淘汰，新版本以原子方式发布且失败不影响旧版本。

## 运行

```bash
npm start            # http://localhost:3000
npm test             # 12 项不变量测试
```

环境变量：`PORT`、`MODEL_DIR`、`MODEL_CAPACITY`（默认 2）、`MODEL_READ_DELAY_MS`（默认 300，用于放大加载过程便于观察）。

首次启动会在 `data/models/` 生成 `v1`、`v2` 两个小版本。

## 关键行为

| 需求 | 实现 | 位置 |
| --- | --- | --- |
| 模型文件用本地小数据代替 | 每版本一个目录，内含 JSON 权重 `weights.bin`、`config.json`、`manifest.json`；种子版约 68 KB | `src/tiny-model.js`、`server.js:seedIfEmpty` |
| 同版本首次加载只允许一次真实读取 | `_loading` 表保存版本 → 加载 Promise（单飞）；并发请求 `joined` 到同一个 Promise，`realReads` 只 +1 | `src/model-store.js:acquire` |
| 在用版本不得被内存回收 | 每个租约给帧 `refCount + 1`；`_evictable` 要求 `refCount === 0` 且没有等待中的租约 | `src/model-store.js:_evictable` |
| 容量不足且无空闲帧 | 返回 `503 capacity_exhausted`，并记录 `pressure` 事件，不静默丢弃在用版本 | `src/model-store.js:_ensureSlot` |
| 空闲版本回收 | Map 插入顺序即 LRU，命中时移到末尾；只淘汰空闲帧 | `src/model-store.js:_evictOne` / `_touch` |
| 发布失败保留旧版可用 | 先写 `.staging-*` 目录并回读校验，再 `rename` 原子生效；同名版本、校验和不符均在生效前失败，旧目录不动 | `src/model-store.js:publish` |

## 页面

- **版本与驻留帧**：每个已发布版本的驻留/加载中/使用中状态、逐版本真实读取与命中次数。
- **并行请求**：可配置多组，点击"并行发送"同时发出；"冷启动并发 ×3"对每个版本各发 3 个请求，可观察到 3 个请求只产生 1 次磁盘读取，其余标记为"合并等待"。
- **驻留帧**：按 LRU 顺序展示，标注引用数与命中数。
- **事件记录**：读取 / 加载 / 命中 / 淘汰 / 容量拒绝 / 发布 / 发布失败，实时经 SSE 推送。

页面通过 `EventSource` 订阅 `/api/events`，因此多个标签页看到的是同一份驻留状态。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 驻留帧、加载中、统计、逐版本统计、事件记录、已发布版本 |
| GET | `/api/events` | SSE：`state` 全量快照 + `record` 增量事件 |
| POST | `/api/infer` | `{version, text}` 单次推理 |
| POST | `/api/infer-group` | `{versions: string[], text}` 并行推理，逐条返回 `lease: hit / loaded / joined` |
| POST | `/api/versions` | `{version, hidden?, layers?, evalDelayMs?, declaredChecksum?}` 发布新版本 |
| POST | `/api/capacity` | `{capacity}` 运行时调整容量，立即淘汰多余的空闲帧 |

## 测试覆盖

`test/model-store.test.js` 覆盖单飞读取、热命中、在用保护、LRU 顺序、缩容、原子发布、重复/校验和失败、加载失败可重试；`test/ui-smoke.test.js` 用最小 DOM 桩把真实 `snapshot()` 喂给页面渲染逻辑，验证统计与记录正确落到 DOM。
