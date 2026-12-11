// 长卷审阅工作台：拆包载入的画布视口 + 病害回溯侧栏。
// 通过 createReviewView 挂载，卸载时 destroy() 释放画布、离屏位图与事件监听。

import { api, el, fmt, clamp, toast, severityLabel, severityColor } from './api.js';
import { CanvasViewport } from './viewer.js';

export function createReviewView({ container, catalog, severity, initialScrollId, onNavigate, onOpenApproval }) {
  const sev = severity || catalog.severity || [];
  const scrollList = catalog.scrolls;
  let currentScrollId = initialScrollId || (scrollList[0] && scrollList[0].id);
  let scrollDetail = null;
  let activeMarkerId = null;
  let activeTab = 'disease';
  let filterLevels = new Set([1, 2, 3]);
  let showColophons = true;
  let searchText = '';
  let destroyed = false;
  let viewport = null;
  let collapsed = false; // 侧栏是否收起
  let stageObserver = null;
  let loadToken = 0;

  container.innerHTML = '';

  // ---------- 骨架 ----------
  const wrap = el('div', { class: 'review-wrap' });
  const bar = el('div', { class: 'review-bar' });
  const titleBlock = el('div', { class: 'title-block' }, [
    el('h2', { id: 'rv-title', text: '长卷审阅' }),
    el('div', { class: 'sub', id: 'rv-sub', text: '' }),
  ]);
  const selector = el('div', { class: 'scroll-selector', id: 'rv-selector' });

  const zoomGroup = el('div', { class: 'zoom-group' }, [
    el('button', { type: 'button', 'aria-label': '缩小', title: '缩小', onclick: () => viewport && viewport.zoomBy(1 / 1.35) }, '−'),
    el('span', { class: 'zoom-level', id: 'rv-zoom', text: '100%' }),
    el('button', { type: 'button', 'aria-label': '放大', title: '放大', onclick: () => viewport && viewport.zoomBy(1.35) }, '+'),
    el('button', { type: 'button', title: '适应高度', onclick: () => viewport && viewport.resetView('height') }, '↕'),
    el('button', { type: 'button', title: '适应宽度', onclick: () => viewport && viewport.resetView('width') }, '↔'),
    el('button', { type: 'button', title: '完整视图', onclick: () => viewport && viewport.resetView('both') }, '⤢'),
  ]);

  const approvalBtn = el('button', {
    class: 'btn small',
    type: 'button',
    title: '前往借展审批台',
    onclick: () => onOpenApproval && onOpenApproval(currentScrollId),
  }, '借展审批 ↗');

  const sidebarToggle = el('button', {
    class: 'btn small ghost',
    type: 'button',
    title: '收起/展开标注侧栏',
    onclick: () => {
      collapsed = !collapsed;
      sidebar.style.display = collapsed ? 'none' : '';
      setTimeout(() => viewport && viewport.layout(), 0);
    },
  }, '侧栏');

  bar.append(titleBlock, selector, zoomGroup, approvalBtn, sidebarToggle);

  const main = el('div', { class: 'review-main' });
  const stage = el('div', { class: 'canvas-stage' });
  const baseCanvas = el('canvas', { class: 'base-canvas' });
  const overlayCanvas = el('canvas', { class: 'overlay-canvas', style: { pointerEvents: 'none' } });
  const minimap = el('div', { class: 'minimap' }, [
    el('div', { class: 'mini-label' }, [
      el('span', { text: '全卷导览' }),
      el('span', { id: 'rv-mini-zoom', text: '' }),
    ]),
    el('canvas', { id: 'rv-minimap' }),
  ]);
  const hud = el('div', { class: 'hud', id: 'rv-hud' }, [el('span', { text: '就绪' })]);
  stage.append(baseCanvas, overlayCanvas, minimap, hud);

  const sidebar = el('aside', { class: 'sidebar' });
  const tabsHost = el('div', { class: 'sidebar-tabs' });
  const tabDisease = el('button', { type: 'button', class: 'active', onclick: () => switchTab('disease') }, ['病害', el('span', { class: 'count', id: 'rv-count-disease', text: '' })]);
  const tabColophon = el('button', { type: 'button', onclick: () => switchTab('colophon') }, ['题跋', el('span', { class: 'count', id: 'rv-count-colophon', text: '' })]);
  const tabInfo = el('button', { type: 'button', onclick: () => switchTab('info') }, '卷宗');
  tabsHost.append(tabDisease, tabColophon, tabInfo);
  const sidebarBody = el('div', { class: 'sidebar-body', id: 'rv-sidebar-body' });
  sidebar.append(tabsHost, sidebarBody);

  main.append(stage, sidebar);
  wrap.append(bar, main);
  container.appendChild(wrap);

  // ---------- 视口 ----------
  viewport = new CanvasViewport({
    stage,
    baseCanvas,
    overlayCanvas,
    minimapCanvas: minimap.querySelector('canvas'),
    severity: sev,
    onSelect: (m) => onViewportSelect(m),
    onHover: () => { /* hover 提示可选 */ },
    onStatus: () => updateHud(),
    onRender: () => { scheduleZoomLabel(); },
  });

  // 小地图点击定位
  minimap.querySelector('canvas').addEventListener('click', (e) => {
    if (!scrollDetail) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const fx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const fy = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    viewport.jumpTo(fx * scrollDetail.width, fy * scrollDetail.height, { animate: true });
  });

  // ---------- 数据加载 ----------
  const ready = (async () => {
    buildSelector();
    await loadScroll(currentScrollId, { initial: true });
  })();

  function buildSelector() {
    selector.innerHTML = '';
    for (const s of scrollList) {
      selector.appendChild(el('button', {
        type: 'button',
        class: `chip${s.id === currentScrollId ? ' active' : ''}`,
        title: `${s.title} · ${s.dynasty}`,
        onclick: () => {
          if (s.id === currentScrollId) return;
          loadScroll(s.id).then(() => {
            if (onNavigate) onNavigate(s.id);
          });
        },
      }, s.title));
    }
  }

  async function loadScroll(id, opts = {}) {
    if (destroyed) return;
    const token = ++loadToken;
    try {
      const detail = await api.scroll(id);
      if (destroyed || token !== loadToken) return;
      scrollDetail = detail;
      currentScrollId = id;
      activeMarkerId = null;
      // 同步选择器高亮
      for (const chip of selector.querySelectorAll('.chip')) {
        chip.classList.toggle('active', chip.textContent === detail.title);
      }
      document.getElementById('rv-title').textContent = `${detail.title} · ${detail.dynasty}`;
      document.getElementById('rv-sub').textContent = `${detail.artist}　|　${fmt(detail.width)} × ${fmt(detail.height)} px　|　v${detail.version} · 病害 ${detail.diseases.length} 处`;
      await viewport.setScroll(detail, { fit: 'height' });
      renderSidebar();
      updateCounts();
      updateHud();
      updateZoomLabel();
      if (opts.initial) {
        // 初次展卷后无阻塞地 preheat 当前级别（视口调度已自动触发）
      }
    } catch (err) {
      toast(`载入长卷失败：${err.message}`, 'bad');
    }
  }

  // ---------- 侧栏渲染 ----------
  function switchTab(tab) {
    activeTab = tab;
    tabDisease.classList.toggle('active', tab === 'disease');
    tabColophon.classList.toggle('active', tab === 'colophon');
    tabInfo.classList.toggle('active', tab === 'info');
    renderSidebar();
  }

  function updateCounts() {
    if (!scrollDetail) return;
    document.getElementById('rv-count-disease').textContent = String(scrollDetail.diseases.length);
    document.getElementById('rv-count-colophon').textContent = String(scrollDetail.colophons.length);
  }

  function renderSidebar() {
    if (!scrollDetail) return;
    sidebarBody.innerHTML = '';
    if (activeTab === 'disease') renderDiseaseTab();
    else if (activeTab === 'colophon') renderColophonTab();
    else renderInfoTab();
  }

  function renderDiseaseTab() {
    const counts = scrollDetail.levelCounts || {};
    sidebarBody.appendChild(el('div', { class: 'sev-summary' }, [1, 2, 3].map((lvl) =>
      el('div', { class: 'sev-cell' }, [
        el('div', { class: 'n', style: { color: severityColor(lvl, sev) }, text: String(counts[lvl] || 0) }),
        el('div', { class: 'l', text: severityLabel(lvl, sev) }),
      ]),
    )));

    // 过滤
    const filters = el('div', { class: 'row-badges', style: { marginBottom: '10px', gap: '6px', display: 'flex', flexWrap: 'wrap' } });
    for (const lvl of [1, 2, 3]) {
      const on = filterLevels.has(lvl);
      filters.appendChild(el('button', {
        type: 'button',
        class: `chip${on ? ' active' : ''}`,
        style: { fontSize: '11.5px', padding: '3px 9px' },
        onclick: () => {
          if (filterLevels.has(lvl)) filterLevels.delete(lvl);
          else filterLevels.add(lvl);
          if (filterLevels.size === 0) filterLevels.add(lvl);
          viewport.setFilter(filterLevels, showColophons);
          renderSidebar();
        },
      }, severityLabel(lvl, sev).replace(/（.*/, '')));
    }
    filters.appendChild(el('button', {
      type: 'button',
      class: `chip${showColophons ? ' active' : ''}`,
      style: { fontSize: '11.5px', padding: '3px 9px' },
      onclick: () => {
        showColophons = !showColophons;
        viewport.setFilter(filterLevels, showColophons);
        renderSidebar();
      },
    }, '题跋点'));
    sidebarBody.appendChild(filters);

    const search = el('input', {
      class: 'sidebar-search',
      type: 'search',
      placeholder: '按病害类型 / 编号筛选…',
      value: searchText,
    });
    search.addEventListener('input', () => {
      searchText = search.value.trim();
      renderDiseaseList(listHost);
    });
    sidebarBody.appendChild(search);

    const listHost = el('div', { id: 'rv-disease-list' });
    sidebarBody.appendChild(listHost);
    renderDiseaseList(listHost);
  }

  function renderDiseaseList(host) {
    host.innerHTML = '';
    const q = searchText.toLowerCase();
    const items = scrollDetail.diseases.filter((d) => {
      if (!filterLevels.has(d.level)) return false;
      if (!q) return true;
      return (
        d.typeLabel.toLowerCase().includes(q) ||
        d.id.toLowerCase().includes(q) ||
        String(d.level).includes(q)
      );
    });
    // 轻度列表：仅渲染可视区域附近不易实现（非虚拟滚动），但病害数量有限，直接渲染
    if (!items.length) {
      host.appendChild(el('div', { class: 'empty-hint', text: '没有匹配的病害记录' }));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const d of items) {
      const item = el('div', {
        class: `disease-item${d.id === activeMarkerId ? ' active' : ''}`,
        dataset: { id: d.id },
        onclick: () => jumpToMarker(d.id),
        onmouseenter: () => { viewport.hoverId = d.id; viewport.scheduleRender(); },
        onmouseleave: () => { if (viewport.hoverId === d.id) { viewport.hoverId = null; viewport.scheduleRender(); } },
      }, [
        el('span', { class: 'disease-dot', style: { background: severityColor(d.level, sev) } }),
        el('div', { class: 'disease-info' }, [
          el('div', { class: 'disease-name' }, [
            d.typeLabel,
            el('span', { class: 'lvl', style: { background: severityColor(d.level, sev) }, text: `L${d.level}` }),
            d.revised ? el('span', { class: 'tag gold', style: { fontSize: '10px', padding: '0 5px' }, text: '复核' }) : null,
          ]),
          el('div', { class: 'disease-note', text: d.note }),
          el('div', { class: 'disease-coord', text: `x ${fmt(d.x, 2)} · y ${fmt(d.y, 2)}` }),
        ]),
        el('span', { class: 'jump-arrow', text: '定位 →' }),
      ]);
      frag.appendChild(item);
    }
    host.appendChild(frag);
  }

  function renderColophonTab() {
    const list = el('div', {});
    for (const c of scrollDetail.colophons) {
      list.appendChild(el('div', {
        class: `colophon-item${c.id === activeMarkerId ? ' active' : ''}`,
        dataset: { id: c.id },
        onclick: () => jumpToMarker(c.id),
      }, [
        el('div', { class: 'cl-label', text: c.label }),
        el('div', { class: 'cl-coord', text: `x ${fmt(c.x, 2)} · y ${fmt(c.y, 2)}` }),
      ]));
    }
    sidebarBody.appendChild(list);
  }

  function renderInfoTab() {
    const d = scrollDetail;
    sidebarBody.appendChild(el('div', { class: 'panel-section' }, [
      el('div', { class: 'panel-title', text: '卷宗信息' }),
      infoRow('卷名', d.title),
      infoRow('作者', d.artist),
      infoRow('年代', d.dynasty),
      infoRow('尺寸', `${fmt(d.width)} × ${fmt(d.height)} px`),
      infoRow('卷次版本', `v${d.version}`),
      infoRow('复核次数', String(d.reviewCount)),
      infoRow('藏库', d.roomName || d.roomId),
      infoRow('库房温度', d.room ? `${d.room.temperature} ℃` : '—'),
      infoRow('库房湿度', d.room ? `${d.room.humidity} %` : '—'),
      infoRow('温湿度达标', d.room && d.room.climate ? (d.room.climate.ok ? '达标' : '未达标') : '—'),
      infoRow('年度配额', `${d.quota.used} / ${d.quota.total}`),
    ]));
    sidebarBody.appendChild(el('div', { class: 'panel-section' }, [
      el('div', { class: 'panel-title', text: '卷首题记' }),
      el('p', { class: 'card-desc', style: { WebkitLineClamp: 'unset', display: 'block' }, text: d.colophon }),
    ]));
    sidebarBody.appendChild(el('div', {
      class: 'panel-section',
    }, [
      el('button', {
        class: 'btn primary',
        type: 'button',
        style: { width: '100%' },
        onclick: () => onOpenApproval && onOpenApproval(currentScrollId),
      }, '携本卷前往借展审批 →'),
    ]));
  }

  function infoRow(k, v) {
    return el('div', { class: 'info-row' }, [el('span', { class: 'k', text: k }), el('span', { class: 'v', text: v })]);
  }

  // ---------- 定位交互 ----------
  function jumpToMarker(id) {
    if (!viewport) return;
    activeMarkerId = id;
    viewport.selectMarker(id, { center: true, animate: true, flash: true });
    refreshActive();
  }

  function onViewportSelect(m) {
    activeMarkerId = m.id;
    refreshActive();
  }

  function refreshActive() {
    for (const node of sidebarBody.querySelectorAll('.disease-item, .colophon-item')) {
      node.classList.toggle('active', node.dataset.id === activeMarkerId);
    }
    // 若当前项不在同标签页，切换过去
    if (activeMarkerId) {
      const m = viewport.markerById.get(activeMarkerId);
      if (m) {
        if (m.kind === 'disease' && activeTab !== 'disease' && false) switchTab('disease');
      }
    }
  }

  // ---------- HUD ----------
  function updateHud() {
    if (!viewport) return;
    const d = viewport.getDiag();
    const hudEl = document.getElementById('rv-hud');
    if (!hudEl) return;
    // 单帧主线程耗时（render 统计）是「一帧内真正干活」的指标；
    // 帧间隔反映出帧节奏。二者都需守 16ms。
    const workP95 = d.renderP95;
    const fpsClass = workP95 > 16 ? 'fps-bad' : workP95 > 8 ? 'fps-warn' : 'fps-good';
    hudEl.innerHTML = '';
    hudEl.append(
      el('div', { html: `级别 <b>L${d.level}</b> · 瓦片 <b>${d.tiles}</b> · 位图 <b>${d.tileMB.toFixed(1)}MB</b> · 长任务 <b>${d.longTasks}</b>` }),
      el('div', { class: fpsClass, html: `单帧 P95 <b>${workP95.toFixed(2)}ms</b> · 出帧 P95 <b>${d.frameP95.toFixed(1)}ms</b>` }),
    );
  }

  let zoomLabelRaf = 0;
  function scheduleZoomLabel() {
    if (zoomLabelRaf) return;
    zoomLabelRaf = requestAnimationFrame(() => {
      zoomLabelRaf = 0;
      updateZoomLabel();
    });
  }

  function updateZoomLabel() {
    if (!viewport) return;
    const z = viewport.zoom;
    const pct = Math.round(z * 100);
    const zb = document.getElementById('rv-zoom');
    if (zb) zb.textContent = `${pct}%`;
    const mini = document.getElementById('rv-mini-zoom');
    if (mini) mini.textContent = `${pct}%`;
  }

  // ---------- 键盘 ----------
  function onKey(e) {
    if (!viewport || destroyed) return;
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    switch (e.key) {
      case '+':
      case '=':
        viewport.zoomBy(1.35);
        e.preventDefault();
        break;
      case '-':
      case '_':
        viewport.zoomBy(1 / 1.35);
        e.preventDefault();
        break;
      case '0':
        viewport.resetView('height');
        break;
      case 'ArrowLeft':
        viewport.offsetX += 120 / viewport.zoom;
        viewport.clampOffsets();
        viewport.scheduleRender();
        e.preventDefault();
        break;
      case 'ArrowRight':
        viewport.offsetX -= 120 / viewport.zoom;
        viewport.clampOffsets();
        viewport.scheduleRender();
        e.preventDefault();
        break;
      default:
        break;
    }
  }
  window.addEventListener('keydown', onKey);

  // ---------- 对外诊断接口 ----------
  const apiHandle = {
    ready,
    viewport: () => viewport,
    jumpToMarker,
    measureMarker: (id) => (viewport ? viewport.measureMarker(id) : null),
    getDiag: () => (viewport ? viewport.getDiag() : null),
    selectScroll: (id) => loadScroll(id),
    currentScroll: () => scrollDetail,
    // 供自动化测试：精确跳转到世界坐标并返回落点
    jumpToWorld: (x, y) => {
      if (!viewport) return null;
      viewport.jumpTo(x, y, { animate: false });
      return viewport.measureMarker(null) || { worldX: x, worldY: y };
    },
    destroy: () => teardown(),
  };
  if (typeof window !== 'undefined') {
    window.__reviewView = apiHandle;
  }

  function teardown() {
    if (destroyed) return;
    destroyed = true;
    window.removeEventListener('keydown', onKey);
    loadToken += 1;
    if (stageObserver) stageObserver.disconnect();
    if (viewport) {
      viewport.destroy();
      viewport = null;
    }
    if (window.__reviewView === apiHandle) delete window.__reviewView;
    container.innerHTML = '';
  }

  return apiHandle;
}
