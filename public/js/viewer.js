// 基于「离屏瓦片预渲染 + 有界淘汰池」的长卷视口。
// 拖曳/缩放时主线程只做位图搬运（drawImage）与少量标注绘制，
// 帧耗时平稳；标注与影像共用同一套世界→屏幕变换，落点误差 < 1px。
// 换卷/销毁时关闭全部 ImageBitmap、清零画布并丢弃引用，避免离屏残渣。

import { TilePool } from './tilepool.js';
import { clamp } from './api.js';

const MIN_ZOOM = 0.04;
const MAX_ZOOM = 8;
const TILE_PX = 256;

export class CanvasViewport {
  constructor(opts) {
    this.stage = opts.stage;
    this.base = opts.baseCanvas;
    this.overlay = opts.overlayCanvas;
    this.minimap = opts.minimapCanvas || null;
    this.severity = opts.severity || [];
    this.onSelect = opts.onSelect || (() => {});
    this.onHover = opts.onHover || (() => {});
    this.onStatus = opts.onStatus || (() => {});
    this.onRender = opts.onRender || (() => {});

    this.baseCtx = this.base.getContext('2d', { alpha: false });
    this.overlayCtx = this.overlay.getContext('2d');
    this.miniCtx = this.minimap ? this.minimap.getContext('2d') : null;

    this.scroll = null;
    this.zoom = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
    this.cssW = 1;
    this.cssH = 1;

    this.markers = [];
    this.markerById = new Map();
    this.activeId = null;
    this.hoverId = null;
    this.filterLevels = new Set([1, 2, 3]);
    this.showColophons = true;

    this.pool = new TilePool({
      maxTiles: 240,
      concurrency: 10,
      onUpdate: () => {
        this.scheduleRender();
        this.emitStatus(false);
      },
    });

    this.overview = null;
    this.overviewGen = 0;
    this.overviewUrl = null;

    this.dirty = false;
    this.rafId = 0;
    this.flash = null;
    this.frameSamples = [];
    this.rafSamples = [];
    this.lastRenderMs = 0;
    this.lastFrameAt = 0;
    this.anim = null;
    this.loadedSeq = 0;
    this._lastStatusAt = 0;

    this._pointer = new Map();
    this._drag = null;
    this._pinch = null;

    this._bound = {
      down: (e) => this.onPointerDown(e),
      move: (e) => this.onPointerMove(e),
      up: (e) => this.onPointerUp(e),
      wheel: (e) => this.onWheel(e),
      dbl: (e) => this.onDblClick(e),
      leave: () => { if (this.hoverId) { this.hoverId = null; this.scheduleRender(); this.onHover(null); } },
    };
    this.stage.addEventListener('pointerdown', this._bound.down);
    this.stage.addEventListener('pointermove', this._bound.move);
    window.addEventListener('pointerup', this._bound.up);
    window.addEventListener('pointercancel', this._bound.up);
    this.stage.addEventListener('wheel', this._bound.wheel, { passive: false });
    this.stage.addEventListener('dblclick', this._bound.dbl);
    this.stage.addEventListener('pointerleave', this._bound.leave);

    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.stage);
    this.layout();

    // 记录主线程长任务（>50ms），用于证明渲染无卡顿/无长任务。
    this.longTasks = [];
    this._ltObserver = null;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        this._ltObserver = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            this.longTasks.push({ start: e.startTime, dur: e.duration });
            if (this.longTasks.length > 60) this.longTasks.shift();
          }
        });
        this._ltObserver.observe({ type: 'longtask', buffered: false });
      } catch { this._ltObserver = null; }
    }
  }

  // ---------- 尺寸/布局 ----------
  layout() {
    const rect = this.stage.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
    // 以视口中心为锚，保持视野不跳
    const anchorWorld = this.scroll ? this.screenToWorld(w / 2, h / 2) : null;
    this.cssW = w;
    this.cssH = h;
    this.dpr = dpr;
    this.base.width = Math.round(w * dpr);
    this.base.height = Math.round(h * dpr);
    this.overlay.width = Math.round(w * dpr);
    this.overlay.height = Math.round(h * dpr);
    if (this.minimap) {
      const mw = Math.round(this.minimap.clientWidth || 260);
      const mh = this.scroll ? Math.max(1, Math.round((mw * this.scroll.height) / this.scroll.width)) : 40;
      this.minimap.width = Math.round(mw * dpr);
      this.minimap.height = Math.round(mh * dpr);
      this.minimap.style.height = `${mh}px`;
      this.miniCssW = mw;
      this.miniCssH = mh;
    }
    if (this.scroll && anchorWorld) {
      this.offsetX = anchorWorld.x - w / 2 / this.zoom;
      this.offsetY = anchorWorld.y - h / 2 / this.zoom;
      this.clampOffsets();
    }
    this.scheduleRender();
  }

  emitStatus(force) {
    const now = performance.now();
    if (!force && now - this._lastStatusAt < 180) return;
    this._lastStatusAt = now;
    this.onStatus(this.getDiag());
  }

  // ---------- 载入画卷 ----------
  async setScroll(scroll, options = {}) {
    this.loadedSeq += 1;
    const seq = this.loadedSeq;
    this.pool.setScroll(scroll);
    this.scroll = scroll;
    this.activeId = null;
    this.hoverId = null;
    this.flash = null;
    this.overviewGen += 1;
    const gen = this.overviewGen;
    if (this.overview && typeof this.overview.close === 'function') this.overview.close();
    this.overview = null;
    this.overviewUrl = scroll.overview;

    this.buildMarkers(scroll);
    this.resetView(options.fit || 'height');

    // 总览底图：先铺一层，保证任何时刻不空白
    const ovUrl = scroll.overview;
    if (ovUrl) {
      fetch(ovUrl, { cache: 'no-store' })
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`overview ${r.status}`))))
        .then((blob) => createImageBitmap(blob))
        .then((bmp) => {
          if (gen !== this.overviewGen || seq !== this.loadedSeq) {
            bmp.close();
            return;
          }
          this.overview = bmp;
          this.scheduleRender();
        })
        .catch(() => { /* 静默：瓦片仍会补齐 */ });
    }

    // 预取当前可见级别与降一级兜底
    this.prefetchVisible();
    this.emitStatus(true);
    this.scheduleRender();
  }

  buildMarkers(scroll) {
    const markers = [];
    for (const d of scroll.diseases) {
      markers.push({
        id: d.id,
        kind: 'disease',
        x: d.x,
        y: d.y,
        level: d.level,
        label: d.typeLabel,
        note: d.note,
        color: this.colorFor(d.level),
      });
    }
    if (this.showColophons) {
      for (const c of scroll.colophons) {
        markers.push({
          id: c.id,
          kind: 'colophon',
          x: c.x,
          y: c.y,
          level: 0,
          label: c.label,
          note: c.label,
          color: '#e6c15a',
        });
      }
    }
    this.markers = markers;
    this.markerById = new Map(markers.map((m) => [m.id, m]));
  }

  colorFor(level) {
    const found = this.severity.find((s) => s.level === level);
    return found ? found.color : level === 1 ? '#c0392b' : level === 2 ? '#c47f17' : '#3f7d5a';
  }

  // ---------- 视图变换 ----------
  resetView(mode = 'height') {
    if (!this.scroll) return;
    this.zoom = this.fitZoom(mode);
    this.offsetX = 0;
    this.offsetY = (this.scroll.height - this.cssH / this.zoom) / 2;
    if (mode === 'width') this.offsetX = (this.scroll.width - this.cssW / this.zoom) / 2;
    this.clampOffsets();
    this.prefetchVisible();
    this.scheduleRender();
  }

  fitZoom(mode) {
    if (!this.scroll) return 1;
    if (mode === 'width') return clamp(this.cssW / this.scroll.width, MIN_ZOOM, MAX_ZOOM);
    if (mode === 'both') {
      return clamp(Math.min(this.cssW / this.scroll.width, this.cssH / this.scroll.height), MIN_ZOOM, MAX_ZOOM);
    }
    return clamp(this.cssH / this.scroll.height, MIN_ZOOM, MAX_ZOOM);
  }

  setZoom(z, anchorCss) {
    if (!this.scroll) return;
    const nz = clamp(z, MIN_ZOOM, MAX_ZOOM);
    const ax = anchorCss ? anchorCss.x : this.cssW / 2;
    const ay = anchorCss ? anchorCss.y : this.cssH / 2;
    const world = this.screenToWorld(ax, ay);
    this.zoom = nz;
    this.offsetX = world.x - ax / nz;
    this.offsetY = world.y - ay / nz;
    this.clampOffsets();
    this.prefetchVisible();
    this.scheduleRender();
  }

  zoomBy(factor, anchorCss) {
    this.setZoom(this.zoom * factor, anchorCss);
  }

  screenToWorld(sx, sy) {
    return { x: this.offsetX + sx / this.zoom, y: this.offsetY + sy / this.zoom };
  }

  worldToScreen(x, y) {
    return { x: (x - this.offsetX) * this.zoom, y: (y - this.offsetY) * this.zoom };
  }

  worldToDevice(x, y) {
    return { x: (x - this.offsetX) * this.zoom * this.dpr, y: (y - this.offsetY) * this.zoom * this.dpr };
  }

  getVisibleWorld() {
    return {
      x0: this.offsetX,
      y0: this.offsetY,
      x1: this.offsetX + this.cssW / this.zoom,
      y1: this.offsetY + this.cssH / this.zoom,
      w: this.cssW / this.zoom,
      h: this.cssH / this.zoom,
    };
  }

  clampOffsets() {
    if (!this.scroll) return;
    const vw = this.cssW / this.zoom;
    const vh = this.cssH / this.zoom;
    const W = this.scroll.width;
    const H = this.scroll.height;
    // 允许每侧留半屏，确保任意标注都能被精确居中
    const minX = -vw / 2;
    const maxX = W - vw / 2;
    const minY = -vh / 2;
    const maxY = H - vh / 2;
    this.offsetX = minX > maxX ? (W - vw) / 2 : clamp(this.offsetX, minX, maxX);
    this.offsetY = minY > maxY ? (H - vh) / 2 : clamp(this.offsetY, minY, maxY);
  }

  // ---------- 级别/瓦片 ----------
  chooseLevel() {
    const target = this.zoom * this.dpr;
    const levels = this.scroll.levels;
    let chosen = levels[levels.length - 1];
    for (const l of levels) {
      if (l.scale >= target) {
        chosen = l;
        break;
      }
    }
    return chosen;
  }

  visibleTiles(level, extraPad = 0) {
    const tileWorld = TILE_PX / level.scale;
    const left = this.offsetX - extraPad;
    const top = this.offsetY - extraPad;
    const right = this.offsetX + this.cssW / this.zoom + extraPad;
    const bottom = this.offsetY + this.cssH / this.zoom + extraPad;
    const c0 = Math.max(0, Math.floor(left / tileWorld));
    const c1 = Math.min(level.cols - 1, Math.floor((right - 1e-6) / tileWorld));
    const r0 = Math.max(0, Math.floor(top / tileWorld));
    const r1 = Math.min(level.rows - 1, Math.floor((bottom - 1e-6) / tileWorld));
    return { c0, c1, r0, r1, tileWorld };
  }

  prefetchVisible() {
    if (!this.scroll) return;
    const level = this.chooseLevel();
    const vis = this.visibleTiles(level, 128 / this.zoom);
    for (let r = vis.r0; r <= vis.r1; r++) {
      for (let c = vis.c0; c <= vis.c1; c++) this.pool.ensure(level.level, c, r, 0);
    }
    // 降一级兜底
    const idx = this.scroll.levels.indexOf(level);
    if (idx > 0) {
      const lower = this.scroll.levels[idx - 1];
      const lv = this.visibleTiles(lower, 64 / this.zoom);
      for (let r = lv.r0; r <= lv.r1; r++) {
        for (let c = lv.c0; c <= lv.c1; c++) this.pool.ensure(lower.level, c, r, 1);
      }
    }
  }

  // ---------- 渲染 ----------
  scheduleRender() {
    if (this.dirty) return;
    this.dirty = true;
    this.rafId = requestAnimationFrame((now) => {
      this.dirty = false;
      if (this.lastFrameAt) {
        this.rafSamples.push(now - this.lastFrameAt);
        if (this.rafSamples.length > 240) this.rafSamples.shift();
      }
      this.lastFrameAt = now;
      this.render(now);
    });
  }

  render() {
    if (!this.scroll) return;
    const t0 = performance.now();
    const ctx = this.baseCtx;
    const W = this.base.width;
    const H = this.base.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#241f19';
    ctx.fillRect(0, 0, W, H);

    const level = this.chooseLevel();

    // 1) 总览底图（仅裁剪可见区域，避免超大缩放的巨幅拉伸）
    if (this.overview) this.drawOverview(ctx, W, H);

    // 2) 兜底级：选一个可见瓦片全部就绪的更低级别，保证无缝不空白
    const idx = this.scroll.levels.indexOf(level);
    let fallbackDrawn = false;
    for (let i = idx - 1; i >= 0; i--) {
      const lower = this.scroll.levels[i];
      if (this.drawLevelIfComplete(ctx, lower)) {
        fallbackDrawn = true;
        break;
      }
    }

    // 3) 目标级：已缓存的瓦片覆盖其上
    this.drawLevelVisible(ctx, level);

    // 确保新进入视野的瓦片被加载
    this.ensureVisible(level);

    // 4) 标注
    this.drawMarkers();
    this.drawFlash(t0);

    // 5) 小地图
    if (this.miniCtx) this.drawMinimap();

    const dt = performance.now() - t0;
    this.lastRenderMs = dt;
    this.frameSamples.push(dt);
    if (this.frameSamples.length > 240) this.frameSamples.shift();
    this.onRender();
    this.emitStatus(false);
    if (this.flash) this.scheduleRender();
  }

  drawOverview(ctx, W, H) {
    const ow = this.overview.width;
    const oh = this.overview.height;
    const vw = this.getVisibleWorld();
    const sx0 = clamp((vw.x0 / this.scroll.width) * ow, 0, ow);
    const sy0 = clamp((vw.y0 / this.scroll.height) * oh, 0, oh);
    const sx1 = clamp((vw.x1 / this.scroll.width) * ow, 0, ow);
    const sy1 = clamp((vw.y1 / this.scroll.height) * oh, 0, oh);
    if (sx1 <= sx0 || sy1 <= sy0) return;
    const dx0 = this.worldToDevice(vw.x0, vw.y0).x;
    const dy0 = this.worldToDevice(vw.x0, vw.y0).y;
    const dx1 = this.worldToDevice(vw.x1, vw.y1).x;
    const dy1 = this.worldToDevice(vw.x1, vw.y1).y;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(
      this.overview,
      sx0, sy0, Math.max(1e-3, sx1 - sx0), Math.max(1e-3, sy1 - sy0),
      dx0, dy0, dx1 - dx0, dy1 - dy0,
    );
  }

  drawLevelVisible(ctx, level) {
    const vis = this.visibleTiles(level);
    const tileWorld = vis.tileWorld;
    for (let r = vis.r0; r <= vis.r1; r++) {
      for (let c = vis.c0; c <= vis.c1; c++) {
        const bmp = this.pool.get(level.level, c, r);
        if (bmp) this.drawTile(ctx, bmp, c, r, tileWorld);
      }
    }
  }

  drawLevelIfComplete(ctx, level) {
    const vis = this.visibleTiles(level);
    const tileWorld = vis.tileWorld;
    const tiles = [];
    for (let r = vis.r0; r <= vis.r1; r++) {
      for (let c = vis.c0; c <= vis.c1; c++) {
        const bmp = this.pool.get(level.level, c, r);
        if (!bmp) return false;
        tiles.push([bmp, c, r]);
      }
    }
    if (!tiles.length) return false;
    for (const [bmp, c, r] of tiles) this.drawTile(ctx, bmp, c, r, tileWorld);
    return true;
  }

  drawTile(ctx, bmp, col, row, tileWorld) {
    // 使用浮点目标坐标：相邻瓦片共享同一条世界边，天然无缝，
    // 且影像与标注共用同一变换，避免逐块取整带来的亚像素漂移。
    const d0 = this.worldToDevice(col * tileWorld, row * tileWorld);
    const d1 = this.worldToDevice((col + 1) * tileWorld, (row + 1) * tileWorld);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, d0.x, d0.y, d1.x - d0.x, d1.y - d0.y);
  }

  ensureVisible(level) {
    const vis = this.visibleTiles(level, 180 / this.zoom);
    for (let r = vis.r0; r <= vis.r1; r++) {
      for (let c = vis.c0; c <= vis.c1; c++) this.pool.ensure(level.level, c, r, 0);
    }
  }

  drawMarkers() {
    const ctx = this.overlayCtx;
    const W = this.overlay.width;
    const H = this.overlay.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const dpr = this.dpr;
    const zoom = this.zoom;
    const margin = 30 * dpr;
    for (const m of this.markers) {
      if (m.kind === 'disease' && !this.filterLevels.has(m.level)) continue;
      if (m.kind === 'colophon' && !this.showColophons) continue;
      const d = this.worldToDevice(m.x, m.y);
      if (d.x < -margin || d.y < -margin || d.x > W + margin || d.y > H + margin) continue;
      const active = m.id === this.activeId;
      const hover = m.id === this.hoverId;
      this.drawMarker(ctx, d.x, d.y, m, dpr, active, hover);
    }
  }

  drawMarker(ctx, x, y, m, dpr, active, hover) {
    if (m.kind === 'colophon') {
      const s = (active ? 8 : 6.2) * dpr;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(Math.PI / 4);
      if (active || hover) {
        ctx.shadowColor = 'rgba(255,214,106,.9)';
        ctx.shadowBlur = 14 * dpr;
      }
      ctx.fillStyle = m.color;
      ctx.strokeStyle = 'rgba(255,255,255,.9)';
      ctx.lineWidth = Math.max(1, 1.4 * dpr);
      ctx.fillRect(-s / 2, -s / 2, s, s);
      ctx.strokeRect(-s / 2, -s / 2, s, s);
      ctx.restore();
      return;
    }
    const r = (active ? 8.5 : hover ? 7 : 5.6) * dpr;
    ctx.save();
    if (active || hover) {
      ctx.shadowColor = m.color;
      ctx.shadowBlur = 16 * dpr;
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = m.color;
    ctx.fill();
    ctx.lineWidth = Math.max(1, 1.5 * dpr);
    ctx.strokeStyle = active ? '#ffd76a' : 'rgba(255,255,255,.88)';
    ctx.stroke();
    if (active) {
      ctx.beginPath();
      ctx.arc(x, y, r + 5 * dpr, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,214,106,.8)';
      ctx.lineWidth = Math.max(1, 1.6 * dpr);
      ctx.stroke();
    }
    // 中心白点
    ctx.beginPath();
    ctx.arc(x, y, Math.max(1, r * 0.32), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,.9)';
    ctx.fill();
    ctx.restore();
  }

  drawFlash(t0) {
    if (!this.flash) return;
    const elapsed = t0 - this.flash.t0;
    if (elapsed > 900) {
      this.flash = null;
      return;
    }
    const ctx = this.overlayCtx;
    const d = this.worldToDevice(this.flash.x, this.flash.y);
    const p = elapsed / 900;
    const r = (12 + p * 46) * this.dpr;
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - p);
    ctx.strokeStyle = '#ffd76a';
    ctx.lineWidth = 3 * this.dpr;
    ctx.shadowColor = 'rgba(255,214,106,.9)';
    ctx.shadowBlur = 18 * this.dpr;
    ctx.beginPath();
    ctx.arc(d.x, d.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  drawMinimap() {
    if (!this.overview || !this.miniCtx) return;
    const ctx = this.miniCtx;
    const W = this.minimap.width;
    const H = this.minimap.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(this.overview, 0, 0, W, H);
    // 病害点
    for (const m of this.markers) {
      if (m.kind === 'disease' && !this.filterLevels.has(m.level)) continue;
      const x = (m.x / this.scroll.width) * W;
      const y = (m.y / this.scroll.height) * H;
      ctx.fillStyle = m.color;
      ctx.globalAlpha = 0.75;
      ctx.fillRect(x - 0.5 * this.dpr, y - 0.5 * this.dpr, this.dpr, this.dpr);
    }
    ctx.globalAlpha = 1;
    // 视口框
    const vw = this.getVisibleWorld();
    const x0 = (vw.x0 / this.scroll.width) * W;
    const y0 = (vw.y0 / this.scroll.height) * H;
    const x1 = (vw.x1 / this.scroll.width) * W;
    const y1 = (vw.y1 / this.scroll.height) * H;
    ctx.strokeStyle = '#ffd76a';
    ctx.lineWidth = Math.max(1, 1.5 * this.dpr);
    ctx.strokeRect(
      clamp(x0, 0, W), clamp(y0, 0, H),
      Math.max(1, Math.min(x1, W) - Math.max(x0, 0)),
      Math.max(1, Math.min(y1, H) - Math.max(y0, 0)),
    );
  }

  // ---------- 交互 ----------
  pointerCss(e) {
    const rect = this.stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  onPointerDown(e) {
    if (!this.scroll) return;
    // 小地图等交互浮层自行处理指针，勿被视口拖曳捕获。
    if (e.target && e.target.closest && e.target.closest('.minimap')) return;
    this.cancelAnim();
    this.cancelFlash();
    const p = this.pointerCss(e);
    this._pointer.set(e.pointerId, p);
    try { this.stage.setPointerCapture(e.pointerId); } catch { /* noop */ }
    if (this._pointer.size === 2) {
      const pts = [...this._pointer.values()];
      this._pinch = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        zoom: this.zoom,
        mid: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
      };
      this._drag = null;
      return;
    }
    this._drag = {
      startX: p.x,
      startY: p.y,
      lastX: p.x,
      lastY: p.y,
      moved: 0,
      pointerId: e.pointerId,
    };
  }

  onPointerMove(e) {
    if (!this.scroll) return;
    if (e.target && e.target.closest && e.target.closest('.minimap')) return;
    const p = this.pointerCss(e);
    const has = this._pointer.has(e.pointerId);
    if (has) this._pointer.set(e.pointerId, p);

    if (this._pinch && this._pointer.size === 2) {
      const pts = [...this._pointer.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      if (this._pinch.dist > 0) {
        const nz = clamp((this._pinch.zoom * dist) / this._pinch.dist, MIN_ZOOM, MAX_ZOOM);
        const world = this.screenToWorld(this._pinch.mid.x, this._pinch.mid.y);
        this.zoom = nz;
        this.offsetX = world.x - mid.x / nz;
        this.offsetY = world.y - mid.y / nz;
        this.clampOffsets();
        this.prefetchVisible();
        this.scheduleRender();
      }
      return;
    }

    if (this._drag && this._drag.pointerId === e.pointerId) {
      const dx = p.x - this._drag.lastX;
      const dy = p.y - this._drag.lastY;
      this._drag.lastX = p.x;
      this._drag.lastY = p.y;
      this._drag.moved += Math.abs(dx) + Math.abs(dy);
      if (this._drag.moved > 4) {
        this.stage.classList.add('dragging');
        this.offsetX -= dx / this.zoom;
        this.offsetY -= dy / this.zoom;
        this.clampOffsets();
        this.prefetchVisible();
        this.scheduleRender();
      }
      return;
    }

    // hover 命中
    const hit = this.hitTest(p.x * this.dpr, p.y * this.dpr);
    const id = hit ? hit.id : null;
    if (id !== this.hoverId) {
      this.hoverId = id;
      this.onHover(hit);
      this.stage.style.cursor = id ? 'pointer' : 'grab';
      this.scheduleRender();
    }
  }

  onPointerUp(e) {
    if (!this.scroll) return;
    if (e.target && e.target.closest && e.target.closest('.minimap')) {
      this._pointer.delete(e.pointerId);
      return;
    }
    const wasDrag = this._drag && this._drag.moved > 4;
    const pointerId = this._drag ? this._drag.pointerId : null;
    this.stage.classList.remove('dragging');
    this._pointer.delete(e.pointerId);
    try { this.stage.releasePointerCapture(e.pointerId); } catch { /* noop */ }
    if (this._pointer.size < 2) this._pinch = null;
    if (this._drag && e.pointerId === pointerId) {
      const p = this.pointerCss(e);
      this._drag = null;
      if (!wasDrag) {
        const hit = this.hitTest(p.x * this.dpr, p.y * this.dpr);
        if (hit) {
          this.selectMarker(hit.id, { center: false, flash: true });
        }
      }
    }
  }

  onWheel(e) {
    if (!this.scroll) return;
    if (e.target && e.target.closest && e.target.closest('.minimap')) return;
    e.preventDefault();
    this.cancelAnim();
    const p = this.pointerCss(e);
    if (e.shiftKey) {
      this.offsetX += (e.deltaY || e.deltaX) / this.zoom;
      this.clampOffsets();
      this.scheduleRender();
      return;
    }
    const factor = Math.exp(-e.deltaY * 0.0016);
    const nz = clamp(this.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(nz - this.zoom) < 1e-6) return;
    this.setZoom(nz, p);
  }

  onDblClick(e) {
    if (!this.scroll) return;
    if (e.target && e.target.closest && e.target.closest('.minimap')) return;
    const p = this.pointerCss(e);
    const factor = e.shiftKey ? 1 / 1.8 : 1.8;
    const world = this.screenToWorld(p.x, p.y);
    this.animateTo(this.zoom * factor, world.x, world.y, 260);
  }

  hitTest(devX, devY) {
    let best = null;
    let bestD = Infinity;
    const maxD = 15 * this.dpr;
    const md2 = maxD * maxD;
    for (const m of this.markers) {
      if (m.kind === 'disease' && !this.filterLevels.has(m.level)) continue;
      if (m.kind === 'colophon' && !this.showColophons) continue;
      const d = this.worldToDevice(m.x, m.y);
      const dx = d.x - devX;
      const dy = d.y - devY;
      const dd = dx * dx + dy * dy;
      if (dd <= md2 && dd < bestD) {
        bestD = dd;
        best = m;
      }
    }
    return best;
  }

  // ---------- 标注定位/回跳 ----------
  selectMarker(id, opts = {}) {
    const m = this.markerById.get(id);
    if (!m) return;
    this.activeId = id;
    if (opts.center) {
      this.jumpTo(m.x, m.y, { animate: opts.animate !== false });
    } else {
      this.scheduleRender();
    }
    if (opts.flash !== false) {
      this.flash = { x: m.x, y: m.y, t0: performance.now() };
      this.scheduleRender();
    }
    this.onSelect(m);
  }

  jumpTo(worldX, worldY, opts = {}) {
    const targetOffsetX = worldX - this.cssW / 2 / this.zoom;
    const targetOffsetY = worldY - this.cssH / 2 / this.zoom;
    if (opts.animate !== false) {
      this.animateTo(this.zoom, worldX, worldY, 300);
    } else {
      this.offsetX = targetOffsetX;
      this.offsetY = targetOffsetY;
      this.clampOffsets();
      this.prefetchVisible();
      this.scheduleRender();
    }
    this.flash = { x: worldX, y: worldY, t0: performance.now() };
    this.scheduleRender();
    return { x: worldX, y: worldY };
  }

  // 将某世界点精确居中：先固定 zoom 做缓动，最终严格落到精确像素
  animateTo(targetZoom, worldX, worldY, duration = 300) {
    this.cancelAnim();
    const z0 = this.zoom;
    const z1 = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM);
    // 目标 pan 以鼠标下的世界点为锚，若给了居中则可选
    const midX = worldX;
    const midY = worldY;
    const x0 = this.offsetX;
    const y0 = this.offsetY;
    const x1 = midX - this.cssW / 2 / z1;
    const y1 = midY - this.cssH / 2 / z1;
    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const e = 1 - Math.pow(1 - t, 3);
      this.zoom = z0 + (z1 - z0) * e;
      this.offsetX = x0 + (x1 - x0) * e;
      this.offsetY = y0 + (y1 - y0) * e;
      this.clampOffsets();
      this.prefetchVisible();
      this.scheduleRender();
      if (t < 1) {
        this.anim = requestAnimationFrame(step);
      } else {
        // 收尾：严格对齐到精确像素，消除缓动累计误差
        this.zoom = z1;
        this.offsetX = z1 === this.zoom ? x1 : midX - this.cssW / 2 / z1;
        this.offsetY = midY - this.cssH / 2 / z1;
        this.clampOffsets();
        this.prefetchVisible();
        this.scheduleRender();
        this.anim = null;
      }
    };
    this.anim = requestAnimationFrame(step);
  }

  cancelAnim() {
    if (this.anim) {
      cancelAnimationFrame(this.anim);
      this.anim = null;
    }
  }

  cancelFlash() {
    if (this.flash) {
      this.flash = null;
      this.scheduleRender();
    }
  }

  setFilter(levels, showColophons) {
    if (levels) this.filterLevels = new Set(levels);
    if (typeof showColophons === 'boolean') this.showColophons = showColophons;
    if (this.scroll) this.buildMarkers(this.scroll);
    this.scheduleRender();
  }

  // ---------- 诊断 ----------
  percentile(samples, q) {
    if (!samples.length) return 0;
    const arr = samples.slice().sort((a, b) => a - b);
    return arr[Math.min(arr.length - 1, Math.floor(arr.length * q))];
  }

  getDiag() {
    // rAF 间隔反映真实出帧节奏；renderMs 反映单帧主线程绘制耗时。
    const raf = this.rafSamples;
    const work = this.frameSamples;
    return {
      scrollId: this.scroll ? this.scroll.id : null,
      zoom: this.zoom,
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      dpr: this.dpr,
      viewW: this.cssW,
      viewH: this.cssH,
      level: this.scroll ? this.chooseLevel().level : null,
      tiles: this.pool.size,
      tileMB: this.pool.megabytes,
      loaded: this.pool.loaded,
      pending: this.pool.pending.size,
      lastRenderMs: this.lastRenderMs,
      renderP50: this.percentile(work, 0.5),
      renderP95: this.percentile(work, 0.95),
      frameP50: this.percentile(raf, 0.5),
      frameP95: this.percentile(raf, 0.95),
      frameMax: raf.length ? Math.max(...raf) : 0,
      samples: raf.length,
      longTasks: this.longTasks.length,
      longestTaskMs: this.longTasks.reduce((m, t) => Math.max(m, t.dur), 0),
      markerCount: this.markers.length,
    };
  }

  measureMarker(id) {
    const m = this.markerById.get(id);
    if (!m) return null;
    const s = this.worldToScreen(m.x, m.y);
    return { id, worldX: m.x, worldY: m.y, screenX: s.x, screenY: s.y, zoom: this.zoom };
  }

  destroy() {
    this.cancelAnim();
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.dirty = false;
    this.ro.disconnect();
    if (this._ltObserver) { try { this._ltObserver.disconnect(); } catch { /* noop */ } this._ltObserver = null; }
    this.stage.removeEventListener('pointerdown', this._bound.down);
    this.stage.removeEventListener('pointermove', this._bound.move);
    window.removeEventListener('pointerup', this._bound.up);
    window.removeEventListener('pointercancel', this._bound.up);
    this.stage.removeEventListener('wheel', this._bound.wheel);
    this.stage.removeEventListener('dblclick', this._bound.dbl);
    this.stage.removeEventListener('pointerleave', this._bound.leave);
    this.pool.clear();
    this.loadedSeq += 1;
    this.overviewGen += 1;
    if (this.overview && typeof this.overview.close === 'function') this.overview.close();
    this.overview = null;
    this.scroll = null;
    this.markers = [];
    this.markerById.clear();
    this._pointer.clear();
    // 释放画布后备存储
    for (const c of [this.base, this.overlay, this.minimap]) {
      if (c) {
        c.width = 1;
        c.height = 1;
      }
    }
    this.baseCtx = null;
    this.overlayCtx = null;
    this.miniCtx = null;
  }
}
