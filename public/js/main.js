// 主入口 + 路由。首页仅静态引入首页组件所需代码；
// 审阅台与审批台在首次进入对应路由时才动态 import 拆包，
// 保证初次进入的初始 JS 体积可控（≤ 126KB）。

import { api, el, fmt, toast, showLoading, hideLoading, severityColor } from './api.js';

const view = document.getElementById('view');
const navLinks = Array.from(document.querySelectorAll('.topnav a'));

const state = {
  route: 'home',
  catalog: null,
  severity: null,
  currentCleanup: null,
  mountToken: 0,
  cache: { catalog: null },
};

const SEV_FALLBACK = [
  { level: 1, label: '一级（重度）', color: '#c0392b' },
  { level: 2, label: '二级（中度）', color: '#c47f17' },
  { level: 3, label: '三级（轻度）', color: '#3f7d5a' },
];

function setActiveNav(route) {
  for (const a of navLinks) {
    const nav = a.dataset.nav;
    const active = nav === route || (route === 'scroll-review' && nav === 'review');
    a.classList.toggle('active', active);
  }
}

function parseRoute() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = hash.split('?');
  const params = new URLSearchParams(queryPart || '');
  const segments = pathPart.split('/').filter(Boolean);
  if (segments.length === 0) return { name: 'home', params };
  if (segments[0] === 'review') {
    return { name: 'review', scrollId: segments[1] || params.get('scroll') || null, params };
  }
  if (segments[0] === 'approval') {
    return { name: 'approval', scrollId: segments[1] || params.get('scroll') || null, params };
  }
  return { name: 'home', params };
}

async function ensureCatalog() {
  if (state.cache.catalog) return state.cache.catalog;
  const [catalog, severity] = await Promise.all([api.catalog(), api.severity()]);
  state.cache.catalog = catalog;
  state.severity = severity;
  state.catalog = catalog;
  return catalog;
}

// ---------------- 首页：馆藏目录 ----------------
async function mountHome() {
  view.innerHTML = '';
  const root = el('div', { class: 'catalog' });
  root.appendChild(
    el('div', { class: 'catalog-head' }, [
      el('div', {}, [
        el('h2', { text: '馆藏书画目录' }),
        el('p', { text: '择一卷入内审看高清拼接长卷，逐处回溯病害与题跋。长卷影像瓦片与病害记录由后端启动时自动铺设。' }),
      ]),
      el('div', { class: 'catalog-stats', id: 'catalog-stats' }, [
        el('span', { class: 'stat-pill', text: '载入中…' }),
      ]),
    ]),
  );
  const cards = el('div', { class: 'cards' });
  for (let i = 0; i < 5; i++) {
    cards.appendChild(el('div', { class: 'card', 'aria-hidden': 'true' }, [
      el('div', { class: 'card-media skeleton' }),
      el('div', { class: 'card-body' }, [
        el('div', { class: 'skeleton', style: { height: '22px', width: '55%', borderRadius: '6px' } }),
        el('div', { class: 'skeleton', style: { height: '14px', width: '80%', borderRadius: '6px' } }),
      ]),
    ]));
  }
  root.appendChild(cards);
  view.appendChild(root);

  let catalog;
  try {
    catalog = await ensureCatalog();
  } catch (err) {
    cards.innerHTML = '';
    cards.appendChild(el('div', { class: 'empty-hint', text: `目录载入失败：${err.message}` }));
    return;
  }

  const sev = catalog.severity || SEV_FALLBACK;
  const stats = catalog.stats || {};
  const statsHost = root.querySelector('#catalog-stats');
  statsHost.innerHTML = '';
  statsHost.append(
    el('span', { class: 'stat-pill', html: `馆藏 <b>${fmt(catalog.scrolls.length)}</b> 卷` }),
    el('span', { class: 'stat-pill', html: `病害 <b>${fmt(stats.diseases || 0)}</b> 处` }),
    el('span', { class: 'stat-pill', html: `批文 <b>${fmt(stats.approvals || 0)}</b> 件` }),
  );

  cards.innerHTML = '';
  for (const scroll of catalog.scrolls) {
    const sevColor = severityColor(scroll.severityLevel, sev);
    const card = el('button', {
      class: 'card',
      type: 'button',
      'aria-label': `审阅 ${scroll.title}`,
      onclick: () => { location.hash = `#/review/${scroll.id}`; },
    }, [
      el('div', { class: 'card-media' }, [
        el('img', {
          src: scroll.thumbnail,
          alt: `${scroll.title} 缩略`,
          loading: 'lazy',
          decoding: 'async',
        }),
        el('span', { class: 'card-dynasty', text: scroll.dynasty }),
        el('span', {
          class: 'card-sev',
          style: { background: sevColor },
          text: `${sev.find((s) => s.level === scroll.severityLevel)?.label || '病害'} `,
        }),
      ]),
      el('div', { class: 'card-body' }, [
        el('h3', { class: 'card-title', text: scroll.title }),
        el('div', { class: 'card-meta' }, [
          el('span', { text: scroll.artist }),
          el('span', { text: `${fmt(scroll.width)} × ${fmt(scroll.height)} px` }),
          el('span', { text: `v${scroll.version}` }),
        ]),
        el('p', { class: 'card-desc', text: scroll.colophon }),
        el('div', { class: 'card-tags' }, [
          el('span', { class: 'tag red', text: `病害 ${scroll.diseaseCount} 处` }),
          el('span', { class: 'tag gold', text: `题跋 ${scroll.colophonCount} 处` }),
          el('span', { class: 'tag', text: scroll.roomName || scroll.roomId }),
        ]),
      ]),
    ]);
    cards.appendChild(card);
  }
}

// ---------------- 审阅台：动态拆包 ----------------
async function mountReview(route) {
  showLoading('正在拆包载入长卷审阅组件…');
  try {
    const catalog = await ensureCatalog();
    const mod = await import('./review.js');
    hideLoading();
    const target = route.scrollId || (catalog.scrolls[0] && catalog.scrolls[0].id);
    const instance = mod.createReviewView({
      container: view,
      catalog,
      severity: state.severity && state.severity.levels ? state.severity.levels : (catalog.severity || []),
      initialScrollId: target,
      onNavigate: (scrollId) => {
        const next = `#/review/${scrollId}`;
        if (location.hash !== next) history.replaceState(null, '', next);
      },
      onOpenApproval: (scrollId) => {
        location.hash = `#/approval/${scrollId}`;
      },
    });
    state.currentCleanup = () => instance.destroy();
    await instance.ready;
  } catch (err) {
    hideLoading();
    view.innerHTML = '';
    view.appendChild(el('div', { class: 'empty-hint', text: `审阅组件载入失败：${err.message}` }));
    console.error(err);
  }
}

// ---------------- 审批台：动态拆包 ----------------
async function mountApproval(route) {
  showLoading('正在载入借展审批台…');
  try {
    const catalog = await ensureCatalog();
    const mod = await import('./approval.js');
    hideLoading();
    const instance = mod.createApprovalView({
      container: view,
      catalog,
      severity: state.severity && state.severity.levels ? state.severity.levels : (catalog.severity || []),
      initialScrollId: route.scrollId,
    });
    state.currentCleanup = () => instance.destroy();
    await instance.ready;
  } catch (err) {
    hideLoading();
    view.innerHTML = '';
    view.appendChild(el('div', { class: 'empty-hint', text: `审批台载入失败：${err.message}` }));
    console.error(err);
  }
}

async function teardown() {
  if (typeof state.currentCleanup === 'function') {
    try {
      await state.currentCleanup();
    } catch (err) {
      console.error('cleanup failed', err);
    }
  }
  state.currentCleanup = null;
  view.innerHTML = '';
}

async function route() {
  const parsed = parseRoute();
  const token = ++state.mountToken;
  await teardown();
  if (token !== state.mountToken) return;
  state.route = parsed.name;
  if (parsed.name === 'home') {
    setActiveNav('home');
    document.getElementById('app').dataset.route = 'home';
    await mountHome();
  } else if (parsed.name === 'review') {
    setActiveNav('review');
    document.getElementById('app').dataset.route = 'review';
    await mountReview(parsed);
  } else if (parsed.name === 'approval') {
    setActiveNav('approval');
    document.getElementById('app').dataset.route = 'approval';
    await mountApproval(parsed);
  }
}

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', () => { teardown(); });

// 启动
route();

// 暴露少量只读信息，便于真机/自动化诊断（不污染全局命名）
window.__reviewApp = {
  get route() { return state.route; },
  get catalog() { return state.catalog; },
};
