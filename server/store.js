// 服务端内存状态：启动时由种子生成，全部驻留内存，不写任何文件。
// 影像瓦片按需程序化绘制，并以有界 LRU 缓存在内存中。

import { buildSeed } from './seed.js';
import { createPainter, renderTileToRGBA, renderThumbnail } from './paint.js';
import { encodePNG } from './png.js';
import { TILE_LEVELS } from './seed.js';

const MAX_TILE_CACHE_BYTES = 96 * 1024 * 1024; // 96MB 有界瓦片缓存
const MAX_IMAGE_CACHE_BYTES = 24 * 1024 * 1024; // 缩略图/总览

function lruGet(map, key) {
  if (!map.has(key)) return null;
  const v = map.get(key);
  map.delete(key);
  map.set(key, v);
  return v;
}

function lruSet(map, key, value, bytes, maxBytes, onEvict) {
  if (map.has(key)) {
    const old = map.get(key);
    map.delete(key);
    if (old && old.bytes) value.total = (value.total || 0);
  }
  map.set(key, value);
  let total = 0;
  for (const v of map.values()) total += v.bytes;
  while (total > maxBytes && map.size > 1) {
    const oldestKey = map.keys().next().value;
    const oldest = map.get(oldestKey);
    map.delete(oldestKey);
    total -= oldest.bytes;
    if (onEvict) onEvict(oldest);
  }
  return total;
}

export function createStore(seedValue = 20241211) {
  const seed = buildSeed(seedValue);
  const painters = new Map();
  const tileCache = new Map(); // key -> { bytes, png, level, col, row, scrollId }
  const imageCache = new Map(); // key -> { bytes, png }
  const tileInflight = new Map();
  let approvalSeq = 0;

  for (const scroll of seed.scrolls) painters.set(scroll.id, createPainter(scroll));

  function painterFor(scrollId) {
    return painters.get(scrollId) || null;
  }

  function scrollById(id) {
    return seed.scrollById.get(id) || null;
  }

  function tileKey(scrollId, level, col, row) {
    return `${scrollId}|${level}|${col}|${row}`;
  }

  function levelInfo(scroll, level) {
    return scroll.levels.find((l) => l.level === level) || null;
  }

  function renderTile(scroll, level, col, row) {
    const info = levelInfo(scroll, level);
    if (!info) return null;
    if (col < 0 || row < 0 || col >= info.cols || row >= info.rows) return null;
    const painter = painterFor(scroll.id);
    // 低倍率做 2x2 超采样，消除细线锯齿
    const ss = level === 0 ? 2 : 1;
    const rgba = renderTileToRGBA(painter, info.scale, col, row, 256, ss);
    const png = encodePNG(256, 256, rgba);
    return { png, bytes: png.length + 256 * 256 * 4 };
  }

  function getTilePng(scrollId, level, col, row) {
    const scroll = scrollById(scrollId);
    if (!scroll) return Promise.resolve(null);
    const key = tileKey(scrollId, level, col, row);
    const hit = lruGet(tileCache, key);
    if (hit) return Promise.resolve(hit);
    if (tileInflight.has(key)) return tileInflight.get(key);
    const p = new Promise((resolve) => {
      // 让出事件循环，避免连续瓦片请求形成单次长阻塞
      setImmediate(() => {
        try {
          const rendered = renderTile(scroll, level, col, row);
          if (!rendered) return resolve(null);
          const entry = {
            ...rendered,
            scrollId,
            level,
            col,
            row,
            contentType: 'image/png',
          };
          lruSet(tileCache, key, entry, entry.bytes, MAX_TILE_CACHE_BYTES);
          resolve(entry);
        } catch (err) {
          resolve(null);
        } finally {
          tileInflight.delete(key);
        }
      });
    });
    tileInflight.set(key, p);
    return p;
  }

  function getThumbnail(scroll) {
    const key = `${scroll.id}|thumb`;
    const hit = lruGet(imageCache, key);
    if (hit) return hit;
    const png = buildThumb(scroll, 360);
    const entry = { png, bytes: png.length + 360 * 140 * 4, contentType: 'image/png' };
    lruSet(imageCache, key, entry, entry.bytes, MAX_IMAGE_CACHE_BYTES);
    return entry;
  }

  function getOverview(scroll) {
    const key = `${scroll.id}|overview`;
    const hit = lruGet(imageCache, key);
    if (hit) return hit;
    const png = buildThumb(scroll, 1400);
    const entry = { png, bytes: png.length + 1400 * 400 * 4, contentType: 'image/png' };
    lruSet(imageCache, key, entry, entry.bytes, MAX_IMAGE_CACHE_BYTES);
    return entry;
  }

  function buildThumb(scroll, width) {
    const height = Math.max(1, Math.round((width * scroll.height) / scroll.width));
    const rgba = renderThumbnail(painterFor(scroll.id), width, height);
    return encodePNG(width, height, rgba);
  }

  function climateStatus(room) {
    const std = seed.climateStandard;
    const temperatureOk = room.temperature >= std.tempMin && room.temperature <= std.tempMax;
    const humidityOk = room.humidity >= std.humidityMin && room.humidity <= std.humidityMax;
    return {
      temperatureOk,
      humidityOk,
      ok: temperatureOk && humidityOk,
      tempMin: std.tempMin,
      tempMax: std.tempMax,
      humidityMin: std.humidityMin,
      humidityMax: std.humidityMax,
    };
  }

  function roomById(id) {
    return seed.rooms.find((r) => r.id === id) || null;
  }

  function scrollSummary(scroll) {
    const room = roomById(scroll.roomId);
    return {
      id: scroll.id,
      title: scroll.title,
      artist: scroll.artist,
      dynasty: scroll.dynasty,
      colophon: scroll.colophon,
      index: scroll.index,
      width: scroll.width,
      height: scroll.height,
      tileSize: scroll.tileSize,
      levels: scroll.levels,
      version: scroll.version,
      reviewCount: scroll.reviewCount,
      diseaseCount: scroll.diseases.length,
      colophonCount: scroll.colophons.length,
      levelCounts: { ...scroll.levelCounts },
      severityLevel: scroll.severityLevel,
      roomId: scroll.roomId,
      roomName: room ? room.name : '',
      quota: { ...scroll.quota },
      thumbnail: scroll.thumbnail,
      overview: scroll.overview,
    };
  }

  function scrollDetail(scroll) {
    let room = roomById(scroll.roomId);
    if (room) {
      const climate = climateStatus(room);
      const remaining = scroll.quota.total - scroll.quota.used;
      room = { ...room, climate, blocked: room.sealed || !climate.ok || remaining <= 0 };
    }
    return {
      ...scrollSummary(scroll),
      room,
      diseases: scroll.diseases.map((d) => ({ ...d })),
      colophons: scroll.colophons.map((c) => ({ ...c })),
      lastReviewedAt: scroll.lastReviewedAt || null,
    };
  }

  function recomputeSeverity(scroll) {
    const counts = { 1: 0, 2: 0, 3: 0 };
    let worst = 3;
    for (const d of scroll.diseases) {
      const lvl = d.level;
      if (counts[lvl] != null) counts[lvl]++;
      if (lvl < worst) worst = lvl;
    }
    scroll.levelCounts = counts;
    scroll.severityLevel = scroll.diseases.length ? worst : 3;
  }

  // 病害复核：可更新指定病害等级，卷次版本升一版。
  function reviewScroll(scrollId, updates = {}) {
    const scroll = scrollById(scrollId);
    if (!scroll) return null;
    let changed = 0;
    if (Array.isArray(updates.diseases)) {
      const map = new Map(scroll.diseases.map((d) => [d.id, d]));
      for (const u of updates.diseases) {
        const d = map.get(u.id);
        if (!d) continue;
        if (u.level && u.level >= 1 && u.level <= 3) {
          d.level = u.level;
          const cat = seed.diseasesCatalog.find((c) => c.code === u.type) || seed.diseasesCatalog.find((c) => c.level === u.level);
          if (u.type) {
            d.type = u.type;
            const tc = seed.diseasesCatalog.find((c) => c.code === u.type);
            if (tc) d.typeLabel = tc.label;
          } else if (cat) {
            d.typeLabel = cat.label;
          }
          d.revised = (d.revised || 0) + 1;
          changed++;
        }
      }
    }
    if (updates.severityLevel && updates.severityLevel >= 1 && updates.severityLevel <= 3) {
      // 整体定级：把最高等级病害调整到目标级别（仅演示用）
      const worst = scroll.diseases.reduce((m, d) => (d.level < m.level ? d : m), scroll.diseases[0]);
      if (worst && worst.level !== updates.severityLevel) {
        worst.level = updates.severityLevel;
        worst.revised = (worst.revised || 0) + 1;
        changed++;
      }
    }
    scroll.version += 1;
    scroll.reviewCount += 1;
    scroll.lastReviewedAt = new Date().toISOString();
    recomputeSeverity(scroll);
    return { scroll, changed };
  }

  function createApproval(input = {}) {
    const scrollId = input.scrollId;
    const scroll = scrollById(scrollId);
    if (!scroll) {
      return { ok: false, status: 404, code: 'SCROLL_NOT_FOUND', message: '未找到该画卷', reasons: ['SCROLL_NOT_FOUND'] };
    }
    const expectedRaw =
      input.expectedVersion != null
        ? input.expectedVersion
        : input.scrollVersion != null
          ? input.scrollVersion
          : input.version != null
            ? input.version
            : null;
    const expectedVersion = expectedRaw == null ? null : Number(expectedRaw);
    if (expectedVersion != null && expectedVersion !== scroll.version) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_VERSION',
        message: `视图版本已过期：提交 v${expectedVersion}，当前 v${scroll.version}`,
        reasons: ['STALE_VERSION'],
        currentVersion: scroll.version,
        expectedVersion,
        scroll: scrollSummary(scroll),
      };
    }

    const room = roomById(scroll.roomId);
    const climate = climateStatus(room);
    const reasons = [];

    if (room.sealed) reasons.push('ROOM_SEALED');
    if (!climate.ok) reasons.push('CLIMATE_OUT_OF_RANGE');
    const remaining = scroll.quota.total - scroll.quota.used;
    if (remaining <= 0) reasons.push('QUOTA_EXHAUSTED');

    if (reasons.length) {
      const first = reasons[0];
      return {
        ok: false,
        status: 403,
        code: first,
        message: approvalMessage(first, scroll, room, climate),
        reasons,
        scrollVersion: scroll.version,
        currentVersion: scroll.version,
        room: { ...room, climate },
        quota: { ...scroll.quota, remaining: Math.max(0, remaining) },
        scroll: scrollSummary(scroll),
      };
    }

    // 审批通过：扣减年度外借配额，签发新批文；既有批文保持原封不动。
    scroll.quota.used += 1;
    approvalSeq += 1;
    const approval = deepFreeze({
      id: `approval-${scroll.id}-v${scroll.version}-r${approvalSeq}`,
      scrollId: scroll.id,
      scrollTitle: scroll.title,
      scrollVersion: scroll.version,
      diseaseSeverity: scroll.severityLevel,
      diseaseLevelCounts: { ...scroll.levelCounts },
      status: 'issued',
      issuedAt: new Date().toISOString(),
      approver: '文保借展审批台',
      borrower: typeof input.borrower === 'string' && input.borrower.trim() ? input.borrower.trim() : '借展单位',
      purpose: typeof input.purpose === 'string' ? input.purpose : '学术借展',
      roomId: room.id,
      roomName: room.name,
      climateSnapshot: { temperature: room.temperature, humidity: room.humidity },
      climateStatus: climate,
      quotaSnapshot: { year: scroll.quota.year, total: scroll.quota.total, usedBefore: scroll.quota.used - 1 },
      segments: Array.isArray(input.segments) ? input.segments.slice() : ['full'],
      note: typeof input.note === 'string' ? input.note : '借展审批签发',
    });
    seed.approvals.push(approval);
    return {
      ok: true,
      status: 201,
      approval,
      quota: { ...scroll.quota, remaining: scroll.quota.total - scroll.quota.used },
      scrollVersion: scroll.version,
    };
  }

  function approvalMessage(code, scroll, room, climate) {
    switch (code) {
      case 'ROOM_SEALED':
        return `库房「${room.name}」封存闭合，暂缓外借`;
      case 'CLIMATE_OUT_OF_RANGE':
        return `库房「${room.name}」温湿度 ${room.temperature}℃ / ${room.humidity}% 未达书画库标准`;
      case 'QUOTA_EXHAUSTED':
        return `${scroll.title} 本年度外借配额已用罄（${scroll.quota.used}/${scroll.quota.total}）`;
      default:
        return '审批未通过';
    }
  }

  function setRoomSeal(roomId, sealed) {
    const room = roomById(roomId);
    if (!room) return null;
    room.sealed = Boolean(sealed);
    return { ...room, climate: climateStatus(room) };
  }

  function setRoomClimate(roomId, patch) {
    const room = roomById(roomId);
    if (!room) return null;
    if (typeof patch.temperature === 'number') room.temperature = patch.temperature;
    if (typeof patch.humidity === 'number') room.humidity = patch.humidity;
    return { ...room, climate: climateStatus(room) };
  }

  function listApprovals(scrollId) {
    const list = scrollId ? seed.approvals.filter((a) => a.scrollId === scrollId) : seed.approvals;
    return list.map((a) => JSON.parse(JSON.stringify(a)));
  }

  function stats() {
    let tileBytes = 0;
    for (const v of tileCache.values()) tileBytes += v.bytes;
    let imageBytes = 0;
    for (const v of imageCache.values()) imageBytes += v.bytes;
    return {
      scrolls: seed.scrolls.length,
      diseases: seed.scrolls.reduce((n, s) => n + s.diseases.length, 0),
      approvals: seed.approvals.length,
      tileCacheEntries: tileCache.size,
      tileCacheBytes: tileBytes,
      imageCacheEntries: imageCache.size,
      imageCacheBytes: imageBytes,
      seed: seed.seed,
    };
  }

  return {
    seed,
    scrolls: seed.scrolls,
    scrollById,
    scrollSummary,
    scrollDetail,
    getTilePng,
    getThumbnail,
    getOverview,
    levelInfo,
    listApprovals,
    createApproval,
    reviewScroll,
    recomputeSeverity,
    setRoomSeal,
    setRoomClimate,
    climateStatus,
    roomById,
    stats,
    levels: TILE_LEVELS,
  };
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}
