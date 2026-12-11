// 程序化绘制古画长卷影像（绢本/纸本）。所有颜色仅由「世界坐标」决定，
// 因此相邻瓦片天然无缝拼接；同一 seed 生成结果完全一致。
// 全部在内存中生成，不落盘，不产生缓存文件。

function hash2(ix, iy, seed) {
  let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function smoothNoise(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
const mix = (a, b, t) => a + (b - a) * t;

function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function createPainter(scroll) {
  const W = scroll.width;
  const H = scroll.height;
  const seed = 1000 + scroll.index * 7919;

  const pal = scroll.palette.map(rgb);
  const paper0 = pal[5];
  const paper1 = pal[4];
  const mountain = [pal[0], pal[1], pal[2]];
  const accent = pal[3];

  const phase = [];
  for (let k = 0; k < 6; k++) phase.push(hash2(scroll.index + 7, k, seed) * Math.PI * 2);

  // 少数老化褐斑，位置固定
  const stains = [];
  const stainCount = 5 + scroll.index;
  for (let i = 0; i < stainCount; i++) {
    stains.push({
      x: hash2(i, 11, seed) * W,
      y: hash2(i, 23, seed) * H,
      r: (0.02 + hash2(i, 31, seed) * 0.05) * H,
      a: 0.05 + hash2(i, 41, seed) * 0.12,
    });
  }

  const waterLine = 0.74;

  function sample(wx, wy, detail) {
    const d = detail == null ? 1 : detail;
    const u = wx / W;
    const v = wy / H;

    // 纸/绢底色：缓慢渐变 + 颗粒
    const paperN = smoothNoise(wx * 0.012, wy * 0.012, seed + 1);
    const grain = (hash2(wx | 0, wy | 0, seed + 2) - 0.5) * 7 * d;
    const base = v * 0.55 + paperN * 0.45;
    let r = mix(paper1[0], paper0[0], base) + grain;
    let g = mix(paper1[1], paper0[1], base) + grain;
    let b = mix(paper1[2], paper0[2], base) + grain * 0.85;

    // 远景雾霭
    const mist = Math.max(0, 0.22 - v) * 1.6;
    r = mix(r, 238, mist * 0.34);
    g = mix(g, 236, mist * 0.34);
    b = mix(b, 226, mist * 0.34);

    // 层叠山峦：远到近
    for (let k = 0; k < 5; k++) {
      const f1 = 3.2 + k * 2.1;
      const f2 = 11 + k * 5.4;
      const f3 = 27 + k * 9.7;
      const ridge =
        0.2 +
        k * 0.095 +
        0.055 * Math.sin(u * f1 + phase[k]) +
        0.028 * Math.sin(u * f2 + phase[k] * 2.1 + wy * 0.0008) +
        0.013 * d * Math.sin(u * f3 + phase[k] * 3.7);
      if (v < ridge) {
        const depth = (ridge - v) * 12 + 0.3;
        const shade = smoothNoise(wx * 0.02 + k * 10, wy * 0.02, seed + 10 + k);
        const c = mountain[k % mountain.length];
        const t = Math.min(1, depth) * 0.6 + shade * 0.4;
        r = mix(c[0] * 0.72, c[0] * 1.08, t);
        g = mix(c[1] * 0.72, c[1] * 1.08, t);
        b = mix(c[2] * 0.72, c[2] * 1.08, t);
        // 皴线
        if (d > 0.45) {
          const cuff = Math.sin(u * 240 + v * 90 + shade * 6);
          if (cuff > 0.93 && k >= 2) {
            const f = 0.82 + (1 - d) * 0.1;
            r *= f;
            g *= f;
            b *= f;
          }
        }
        // 远山偏淡
        if (k <= 1) {
          r = mix(r, 212, 0.28);
          g = mix(g, 210, 0.28);
          b = mix(b, 198, 0.28);
        }
      }
    }

    // 江水
    const wl = waterLine + 0.012 * Math.sin(u * 23 + phase[0]);
    if (v > wl) {
      const dd = (v - wl) / (1 - wl);
      const wave = Math.sin(wy * 0.09 + u * 60 + Math.sin(wx * 0.01) * 2);
      r = mix(accent[0] * 0.84, accent[0] * 0.98, dd * 0.5 + 0.2);
      g = mix(accent[1] * 0.86, accent[1] * 0.99, dd * 0.5 + 0.2);
      b = mix(accent[2] * 0.9, accent[2] * 1.0, dd * 0.5 + 0.2);
      if (wave > 0.86) {
        r += 18 * d;
        g += 16 * d;
        b += 11 * d;
      }
    }

    // 近岸树石
    if (v > 0.52 && v < waterLine + 0.03 && d > 0.4) {
      const cell = 46;
      const cx = Math.floor(wx / cell);
      const cy = Math.floor(wy / cell);
      if (hash2(cx, cy, seed + 5) > 0.86) {
        const tx = (cx + hash2(cx, cy, seed + 6)) * cell;
        const ty = (cy + hash2(cx, cy, seed + 7)) * cell;
        const dx = wx - tx;
        const dy = wy - ty;
        if (Math.abs(dx) < 2.2 && dy > -16 && dy < 10) {
          const t = (dy + 16) / 26;
          r = mix(30, 70, t);
          g = mix(52, 86, t);
          b = mix(40, 55, t);
        }
      }
    }

    // 老化褐斑
    for (let i = 0; i < stains.length; i++) {
      const s = stains[i];
      const dx = wx - s.x;
      const dy = wy - s.y;
      const q = (dx * dx + dy * dy) / (s.r * s.r);
      if (q < 1) {
        const a = (1 - q) * s.a;
        r = mix(r, 150, a);
        g = mix(g, 118, a);
        b = mix(b, 76, a);
      }
    }

    // 绢丝横向接缝
    const seam = Math.abs((((wx % 1536) + 1536) % 1536) - 768);
    if (seam < 1.2) {
      r *= 0.94;
      g *= 0.93;
      b *= 0.9;
    }

    return [clamp(r), clamp(g), clamp(b)];
  }

  return { sample, W, H };
}

function detailFor(scale) {
  // 低倍率瓦片跳过最高频细节，既减少锯齿也降低预绘耗时
  return Math.min(1, 0.18 + Math.sqrt(scale) * 0.82);
}

// 生成一块瓦片（RGBA）。levelScale 为该级影像相对世界坐标的比例。
export function renderTileToRGBA(painter, levelScale, tileX, tileY, size, supersample) {
  const data = new Uint8Array(size * size * 4);
  const ss = supersample || 1;
  const inv = 1 / levelScale;
  const detail = detailFor(levelScale);
  let p = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      if (ss === 1) {
        const c = painter.sample((tileX * size + x + 0.5) * inv, (tileY * size + y + 0.5) * inv, detail);
        r = c[0];
        g = c[1];
        b = c[2];
      } else {
        for (let sy = 0; sy < ss; sy++) {
          for (let sx = 0; sx < ss; sx++) {
            const c = painter.sample(
              (tileX * size + x + (sx + 0.5) / ss) * inv,
              (tileY * size + y + (sy + 0.5) / ss) * inv,
              detail,
            );
            r += c[0];
            g += c[1];
            b += c[2];
          }
        }
        const n = ss * ss;
        r /= n;
        g /= n;
        b /= n;
      }
      data[p++] = r;
      data[p++] = g;
      data[p++] = b;
      data[p++] = 255;
    }
  }
  return data;
}

// 生成缩略图（按世界坐标等比缩放）
export function renderThumbnail(painter, outW, outH) {
  const data = new Uint8Array(outW * outH * 4);
  const sx = painter.W / outW;
  const sy = painter.H / outH;
  const detail = detailFor(outW / painter.W);
  let p = 0;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const c = painter.sample((x + 0.5) * sx, (y + 0.5) * sy, detail);
      data[p++] = c[0];
      data[p++] = c[1];
      data[p++] = c[2];
      data[p++] = 255;
    }
  }
  return data;
}
