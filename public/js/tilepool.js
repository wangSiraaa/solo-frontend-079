// 离屏瓦片池：有界 LRU + 并发限流 + 可中断加载。
// 采用「离屏瓦片预渲染 + 有界淘汰池」策略：拖曳时仅做位图搬运（drawImage），
// 帧耗时平稳；代价是额外解码位图显存与首次展卷的预绘/预取耗时。
// 换卷时整池 close() 回收 ImageBitmap，确保不残留离屏图像。

const TILE_PX = 256;
const TILE_BYTES = TILE_PX * TILE_PX * 4;

export class TilePool {
  constructor({ maxTiles = 220, concurrency = 8, onUpdate = null } = {}) {
    this.maxTiles = maxTiles;
    this.concurrency = concurrency;
    this.onUpdate = onUpdate;
    this.scroll = null;
    this.gen = 0;
    this.map = new Map(); // key -> { bmp, level, col, row, bytes }
    this.pending = new Set();
    this.high = [];
    this.low = [];
    this.inflight = 0;
    this.aborts = new Set();
    this.bytes = 0;
    this.loaded = 0;
    this.failed = 0;
  }

  setScroll(scroll) {
    this.clear();
    this.scroll = scroll;
    this.gen += 1;
  }

  clear() {
    this.gen += 1;
    for (const entry of this.map.values()) closeEntry(entry);
    this.map.clear();
    this.bytes = 0;
    this.pending.clear();
    this.high.length = 0;
    this.low.length = 0;
    for (const ctrl of this.aborts) {
      try { ctrl.abort(); } catch { /* noop */ }
    }
    this.aborts.clear();
    this.inflight = 0;
    this.loaded = 0;
    this.failed = 0;
  }

  get size() { return this.map.size; }
  get megabytes() { return this.bytes / (1024 * 1024); }

  key(level, col, row) {
    return `${this.scroll ? this.scroll.id : ''}|${level}|${col}|${row}`;
  }

  get(level, col, row) {
    const k = this.key(level, col, row);
    const entry = this.map.get(k);
    if (!entry) return null;
    // LRU 触碰：移到队尾
    this.map.delete(k);
    this.map.set(k, entry);
    return entry.bmp;
  }

  ensure(level, col, row, priority = 0) {
    if (!this.scroll) return;
    const k = this.key(level, col, row);
    if (this.map.has(k) || this.pending.has(k)) return;
    this.pending.add(k);
    const job = { level, col, row, key: k, gen: this.gen, scrollId: this.scroll.id };
    if (priority > 0) this.low.push(job);
    else this.high.push(job);
    this.pump();
  }

  prefetchLevel(level, priority = 1) {
    if (!this.scroll) return;
    const info = this.scroll.levels.find((l) => l.level === level);
    if (!info) return;
    const step = info.cols > 40 ? 2 : 1; // 超大级别隔点预取，降低首卷压力
    for (let r = 0; r < info.rows; r++) {
      for (let c = 0; c < info.cols; c += step) {
        this.ensure(level, c, r, priority);
      }
    }
  }

  pump() {
    while (this.inflight < this.concurrency && (this.high.length || this.low.length)) {
      const job = this.high.length ? this.high.pop() : this.low.pop();
      if (!this.pending.has(job.key)) continue;
      if (job.gen !== this.gen) {
        this.pending.delete(job.key);
        continue;
      }
      // 若已缓存（等待期间命中）则跳过
      if (this.map.has(job.key)) {
        this.pending.delete(job.key);
        continue;
      }
      this.inflight += 1;
      this.load(job).finally(() => {
        this.inflight -= 1;
        this.pump();
      });
    }
  }

  async load(job) {
    const ctrl = new AbortController();
    this.aborts.add(ctrl);
    let bmp = null;
    try {
      const url = `/api/tiles/${encodeURIComponent(job.scrollId)}/${job.level}/${job.col}/${job.row}.png`;
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`tile ${res.status}`);
      const blob = await res.blob();
      bmp = await createImageBitmap(blob);
      if (job.gen !== this.gen) {
        bmp.close();
        return;
      }
      this.insert(job, bmp);
      this.loaded += 1;
      if (this.onUpdate) this.onUpdate();
    } catch (err) {
      if (bmp) closeEntry({ bmp });
      if (!(err && err.name === 'AbortError')) this.failed += 1;
    } finally {
      this.aborts.delete(ctrl);
      this.pending.delete(job.key);
    }
  }

  insert(job, bmp) {
    const k = job.key;
    if (this.map.has(k)) {
      closeEntry(this.map.get(k));
      this.map.delete(k);
    }
    const entry = { bmp, level: job.level, col: job.col, row: job.row, bytes: TILE_BYTES };
    this.map.set(k, entry);
    this.bytes += TILE_BYTES;
    // 有界淘汰：超出上限从最旧开始 close
    while (this.map.size > this.maxTiles) {
      const oldestKey = this.map.keys().next().value;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      this.bytes -= oldest.bytes;
      closeEntry(oldest);
    }
  }
}

function closeEntry(entry) {
  if (entry && entry.bmp && typeof entry.bmp.close === 'function') {
    try { entry.bmp.close(); } catch { /* noop */ }
  }
}
