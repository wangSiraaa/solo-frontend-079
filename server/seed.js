// 古画长卷 / 病害 / 题跋 / 库房 / 借展批文的确定性种子数据。
// 纯函数：相同 seed 永远生成相同结构，便于测试断言与像素级定位复现。
// 注意：所有影像瓦片均在内存中按需绘制，不会向仓库写入任何缓存文件。

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const TILE_SIZE = 256;

// 瓦片金字塔：缩放级别 0.125 / 0.25 / 0.5 / 1，客户端按倍率就近取级。
export const TILE_LEVELS = [
  { level: 0, scale: 0.125 },
  { level: 1, scale: 0.25 },
  { level: 2, scale: 0.5 },
  { level: 3, scale: 1 },
  { level: 4, scale: 2 },
  { level: 5, scale: 4 },
];

const SCROLL_DEFS = [
  {
    id: 'scroll-qianli',
    title: '千里江山图',
    artist: '王希孟（传）',
    dynasty: '北宋',
    colophon: '青绿设色绢本，全卷以石青石绿铺陈，峰峦绵延千里，水天相接处青绿渐次晕染。',
    palette: ['#2f6b57', '#3c7d63', '#2a5d4c', '#87a06a', '#b7c08a', '#d8d2ac'],
  },
  {
    id: 'scroll-qingming',
    title: '清明上河图',
    artist: '张择端',
    dynasty: '北宋',
    colophon: '淡设色绢本，汴河两岸市井百态，舟桥屋宇人物络绎，笔致细密而气脉贯通。',
    palette: ['#8a6f4a', '#a8885c', '#6f5335', '#c3a878', '#d9c9a3', '#e7dcc0'],
  },
  {
    id: 'scroll-fuchun',
    title: '富春山居图',
    artist: '黄公望',
    dynasty: '元代',
    colophon: '水墨纸本，披麻皴写富春江两岸秋色，疏淡萧远，墨色由浓入淡，尽得山林野逸之气。',
    palette: ['#4a4a44', '#5d5d52', '#3a3a34', '#8b8a76', '#b4b19a', '#ddd8bf'],
  },
  {
    id: 'scroll-hanxi',
    title: '韩熙载夜宴图',
    artist: '顾闳中（传）',
    dynasty: '五代',
    colophon: '设色绢本，五段夜宴场景连环铺展，敷彩典丽，人物神情顾盼有致，器物陈设刻画入微。',
    palette: ['#7a3b3f', '#9a4d4a', '#5c2c34', '#c58f6e', '#d8b894', '#e9dcc4'],
  },
  {
    id: 'scroll-luohan',
    title: '五百罗汉图',
    artist: '林庭珪',
    dynasty: '南宋',
    colophon: '设色绢本，罗汉百态各具神通，衣纹铁线描挺劲，设色沉厚，山石树石相映成趣。',
    palette: ['#6a5a3a', '#8a7448', '#4c412a', '#b09a6a', '#cbbf96', '#e2d8b8'],
  },
];

const COLOPHON_TEXTS = [
  '右上钤「乾隆御览之宝」朱文方印',
  '卷首引首「溪山清远」四字',
  '拖尾有董其昌跋一段',
  '中段界画楼阁，界尺引线一丝不苟',
  '绢色微泛茶黄，包浆自然',
  '题签「神品上上」',
  '隔水绫本，接缝处见旧裱痕迹',
  '卷末「臣某某恭进」小楷一行',
];

// 病害类型：分层级，1 级最重。等级随批文一起封存。
const DISEASE_TYPES = [
  { code: 'crack', label: '绢丝开裂', level: 1 },
  { code: 'loss', label: '颜料剥落', level: 1 },
  { code: 'stain', label: '霉斑水渍', level: 2 },
  { code: 'fold', label: '折痕压伤', level: 2 },
  { code: 'insect', label: '虫蛀孔洞', level: 2 },
  { code: 'fading', label: '色层褪晕', level: 3 },
  { code: 'foxing', label: '褐斑返铅', level: 3 },
  { code: 'abrasion', label: '表面磨损', level: 3 },
];

const ROOMS = [
  { id: 'room-a', name: '甲字库房', temperature: 19.5, humidity: 52, sealed: false },
  { id: 'room-b', name: '乙字库房', temperature: 20.2, humidity: 58, sealed: false },
  { id: 'room-c', name: '丙字库房', temperature: 22.8, humidity: 66, sealed: true },
  { id: 'room-d', name: '丁字库房', temperature: 18.4, humidity: 48, sealed: false },
];

// 恒温恒湿书画库温湿度标准区间
export const CLIMATE_STANDARD = { tempMin: 16, tempMax: 22, humidityMin: 45, humidityMax: 60 };

export const DISEASE_SEVERITY = [
  { level: 1, label: '一级（重度）', color: '#c0392b' },
  { level: 2, label: '二级（中度）', color: '#c47f17' },
  { level: 3, label: '三级（轻度）', color: '#3f7d5a' },
];

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function buildSeed(seed = 20241211) {
  const rnd = mulberry32(seed);

  const scrolls = SCROLL_DEFS.map((def, si) => {
    const width = 6400 + si * 2048; // 超宽长卷：6400 ~ 14592 像素
    const height = 1200 + si * 96;
    const diseaseCount = 64 + si * 26; // 全馆合计数百处
    const diseases = [];
    for (let i = 0; i < diseaseCount; i++) {
      const t = DISEASE_TYPES[Math.floor(rnd() * DISEASE_TYPES.length)];
      const x = round2(70 + rnd() * (width - 140));
      const y = round2(55 + rnd() * (height - 110));
      diseases.push({
        id: `${def.id}-d${String(i + 1).padStart(3, '0')}`,
        scrollId: def.id,
        x,
        y,
        type: t.code,
        typeLabel: t.label,
        level: t.level,
        note: `${t.label}，长约 ${(2 + rnd() * 18).toFixed(1)} 毫米，第 ${Math.floor(x / 512) + 1} 段`,
        revised: 0,
      });
    }
    const colophons = [];
    const colophonCount = 4 + Math.floor(rnd() * 3);
    for (let i = 0; i < colophonCount; i++) {
      colophons.push({
        id: `${def.id}-c${String(i + 1).padStart(2, '0')}`,
        scrollId: def.id,
        x: round2(160 + rnd() * (width - 320)),
        y: round2(110 + rnd() * (height - 220)),
        label: COLOPHON_TEXTS[(si + i) % COLOPHON_TEXTS.length],
        kind: 'colophon',
      });
    }
    const room = ROOMS[si % ROOMS.length];
    const levelCounts = { 1: 0, 2: 0, 3: 0 };
    for (const d of diseases) levelCounts[d.level]++;
    const quotaTotal = 3 + (si % 3);
    let quotaUsed = 1 + (si % 2);
    if (si === 1) quotaUsed = quotaTotal; // 清明上河图年度配额用罄
    return {
      id: def.id,
      title: def.title,
      artist: def.artist,
      dynasty: def.dynasty,
      colophon: def.colophon,
      palette: def.palette,
      index: si,
      width,
      height,
      tileSize: TILE_SIZE,
      levels: TILE_LEVELS.map(({ level, scale }) => {
        const w = Math.ceil(width * scale);
        const h = Math.ceil(height * scale);
        return {
          level,
          scale,
          width: w,
          height: h,
          cols: Math.ceil(w / TILE_SIZE),
          rows: Math.ceil(h / TILE_SIZE),
        };
      }),
      version: 1,
      reviewCount: 0,
      roomId: room.id,
      diseases,
      colophons,
      levelCounts,
      maxDiseaseLevel: diseases.reduce((m, d) => Math.max(m, 4 - d.level), 0),
      severityLevel: Math.min(...diseases.map((d) => d.level)),
      quota: { year: 2024, total: quotaTotal, used: quotaUsed },
      thumbnail: `/api/scrolls/${def.id}/thumbnail.png`,
      overview: `/api/scrolls/${def.id}/overview.png`,
    };
  });

  const scrollById = new Map(scrolls.map((s) => [s.id, s]));

  // 既有批文：初始各卷 v1 批文，之后只增不改（铁锁留存）。
  const approvals = scrolls.map((s, i) => {
    const room = ROOMS.find((r) => r.id === s.roomId);
    return {
      id: `approval-${s.id}-v1`,
      scrollId: s.id,
      scrollTitle: s.title,
      scrollVersion: 1,
      diseaseSeverity: s.severityLevel,
      diseaseLevelCounts: { ...s.levelCounts },
      status: 'issued',
      issuedAt: `2024-0${(i % 9) + 1}-15`,
      approver: '文保借展审批台',
      roomId: room.id,
      roomName: room.name,
      climateSnapshot: { temperature: room.temperature, humidity: room.humidity },
      quotaSnapshot: { total: s.quota.total, usedBefore: Math.max(0, s.quota.used - 1) },
      note: '初始批文，随卷宗铁锁留存',
    };
  });

  return {
    seed,
    tileSize: TILE_SIZE,
    levels: TILE_LEVELS,
    climateStandard: CLIMATE_STANDARD,
    diseasesCatalog: DISEASE_TYPES,
    severity: DISEASE_SEVERITY,
    scrolls,
    scrollById,
    rooms: ROOMS.map((r) => ({ ...r })),
    approvals,
    generatedAt: '2024-01-01T00:00:00.000Z',
  };
}

export { SCROLL_DEFS, DISEASE_TYPES, ROOMS, COLOPHON_TEXTS };
