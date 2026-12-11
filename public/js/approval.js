// 借展审批台：消费长卷定稿卷段、病害等级与卷次版本，
// 另核库房温湿度、封存开关及年度外借配额。
// 规则：
//   - 库房封存闭合 → 挡回
//   - 温湿度超出书画库标准 → 挡回
//   - 年度配额用尽 → 挡回
//   - 提交的卷次版本落后于当前版本（陈旧视图）→ 挡回，要求刷新
//   - 同卷病害复核升版后可凭新版本再次签发；既有批文原封留存，永不改写。

import { api, el, fmt, toast, severityLabel, severityColor } from './api.js';

export function createApprovalView({ container, catalog, severity, initialScrollId }) {
  const sev = severity || catalog.severity || [];
  let scrolls = catalog.scrolls.map((s) => ({ ...s }));
  let rooms = (catalog.rooms || []).map((r) => ({ ...r }));
  let currentScrollId = initialScrollId || (scrolls[0] && scrolls[0].id);
  let lastResult = null;
  let history = [];
  let historyLoading = false;
  let destroyed = false;

  container.innerHTML = '';
  const root = el('div', { class: 'approval' });
  const head = el('div', { class: 'approval-head' }, [
    el('h2', { text: '借展审批台' }),
    el('p', { text: '核验长卷定稿卷段、病害等级、卷次版本，并复核库房温湿度、封存状态与年度外借配额。既有批文铁锁留存，不因复核而改写。' }),
  ]);
  const grid = el('div', { class: 'approval-grid' });
  root.append(head, grid);

  // 左：卷轴清单 + 库房
  const left = el('div', {});
  const listPanel = el('div', { class: 'panel' });
  const listHd = el('div', { class: 'panel-hd' }, [
    el('h3', { text: '待审卷宗' }),
    el('button', { class: 'btn small', type: 'button', onclick: refreshAll }, '刷新'),
  ]);
  const listBd = el('div', { class: 'panel-bd', id: 'ap-list' });
  listPanel.append(listHd, listBd);

  const roomsPanel = el('div', { class: 'panel', style: { marginTop: '18px' } });
  const roomsHd = el('div', { class: 'panel-hd' }, [
    el('h3', { text: '库房温湿度 · 封存' }),
    el('span', { class: 'badge muted', text: `标准 ${catalog.climateStandard.tempMin}–${catalog.climateStandard.tempMax}℃ / ${catalog.climateStandard.humidityMin}–${catalog.climateStandard.humidityMax}%` }),
  ]);
  const roomsBd = el('div', { class: 'panel-bd', id: 'ap-rooms' });
  roomsPanel.append(roomsHd, roomsBd);

  left.append(listPanel, roomsPanel);

  // 右：审批表单 + 结果 + 历史
  const right = el('div', {});
  const formPanel = el('div', { class: 'panel' });
  const formHd = el('div', { class: 'panel-hd' }, [el('h3', { text: '签发借展批文' })]);
  const formBd = el('div', { class: 'panel-bd', id: 'ap-form' });
  formPanel.append(formHd, formBd);

  const historyPanel = el('div', { class: 'panel', style: { marginTop: '18px' } });
  const historyHd = el('div', { class: 'panel-hd' }, [el('h3', { text: '批文存根（铁锁）' })]);
  const historyBd = el('div', { class: 'panel-bd', id: 'ap-history' });
  historyPanel.append(historyHd, historyBd);

  right.append(formPanel, historyPanel);
  grid.append(left, right);
  container.appendChild(root);

  const ready = (async () => {
    renderList();
    renderRooms();
    renderForm();
    await loadHistory();
  })();

  // ---------- 卷宗清单 ----------
  function renderList() {
    const host = document.getElementById('ap-list');
    host.innerHTML = '';
    for (const s of scrolls) {
      const room = rooms.find((r) => r.id === s.roomId) || { sealed: false };
      const climate = roomClimate(room);
      const remaining = s.quota.total - s.quota.used;
      const selected = s.id === currentScrollId;
      const row = el('div', {
        class: `approval-scroll-row${selected ? ' selected' : ''}`,
        role: 'button',
        tabindex: '0',
        onclick: () => selectScroll(s.id),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectScroll(s.id); } },
      }, [
        el('div', { class: 'thumb' }, [el('img', { src: s.thumbnail, alt: `${s.title} 缩略`, loading: 'lazy' })]),
        el('div', { class: 'row-main' }, [
          el('div', { class: 'row-title' }, [
            s.title,
            el('span', {
              class: 'badge',
              style: { background: severityColor(s.severityLevel, sev), color: '#fff' },
              text: severityLabel(s.severityLevel, sev).replace(/（.*/, ''),
            }),
          ]),
          el('div', { class: 'row-sub' }, [
            el('span', { text: `v${s.version}` }),
            el('span', { text: `${s.dynasty} · ${s.artist}` }),
            el('span', { text: `病害 ${s.diseaseCount} 处` }),
          ]),
          el('div', { class: 'row-badges' }, [
            badge(room.sealed ? 'bad' : 'ok', room.sealed ? '库房封存' : '库房开放'),
            climate.ok ? badge('ok', '温湿度达标') : badge('bad', '温湿度超标'),
            remaining > 0 ? badge('ok', `配额余 ${remaining}`) : badge('bad', '配额用罄'),
          ]),
        ]),
        el('div', { class: 'row-sub', style: { flexDirection: 'column', alignItems: 'flex-end', gap: '4px', fontSize: '11.5px' } }, [
          el('span', { text: room.name || s.roomName || s.roomId }),
          el('span', { text: s.roomName || '' }),
        ]),
      ]);
      host.appendChild(row);
    }
  }

  function badge(kind, text) {
    return el('span', { class: `badge ${kind}`, text });
  }

  function roomClimate(room) {
    const std = catalog.climateStandard;
    const temperatureOk = room.temperature >= std.tempMin && room.temperature <= std.tempMax;
    const humidityOk = room.humidity >= std.humidityMin && room.humidity <= std.humidityMax;
    return { ok: temperatureOk && humidityOk, temperatureOk, humidityOk };
  }

  function renderRooms() {
    const host = document.getElementById('ap-rooms');
    host.innerHTML = '';
    for (const room of rooms) {
      const climate = roomClimate(room);
      const toggleId = `seal-${room.id}`;
      const row = el('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: 'auto 1fr auto',
          gap: '12px',
          alignItems: 'center',
          padding: '9px 4px',
          borderBottom: '1px dashed var(--line-soft)',
        },
      }, [
        el('label', { class: 'toggle', for: toggleId }, [
          el('input', {
            id: toggleId,
            type: 'checkbox',
            checked: room.sealed,
            onchange: (e) => toggleSeal(room.id, e.target.checked),
          }),
          el('span', { class: 'track' }),
        ]),
        el('div', {}, [
          el('div', { style: { fontSize: '13px', fontWeight: '600' }, text: room.name }),
          el('div', { style: { fontSize: '11.5px', color: 'var(--ink-soft)', marginTop: '2px' }, text: `${room.temperature}℃ · ${room.humidity}%` }),
        ]),
        el('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', justifyContent: 'flex-end' } }, [
          climate.ok ? badge('ok', '达标') : badge('bad', '超标'),
          room.sealed ? badge('bad', '已封存') : badge('muted', '开放'),
        ]),
      ]);
      host.appendChild(row);
    }
  }

  function selectScroll(id) {
    currentScrollId = id;
    renderList();
    renderForm();
    loadHistory();
  }

  // ---------- 审批表单 ----------
  function renderForm() {
    const host = document.getElementById('ap-form');
    host.innerHTML = '';
    const s = scrolls.find((x) => x.id === currentScrollId);
    if (!s) {
      host.appendChild(el('div', { class: 'empty-hint', text: '请选择一卷' }));
      return;
    }
    const room = rooms.find((r) => r.id === s.roomId) || {};
    const climate = roomClimate(room);
    const remaining = s.quota.total - s.quota.used;

    if (lastResult) host.appendChild(renderResult(lastResult));

    // 累了的信息卡
    const info = el('div', { style: { background: '#fff', border: '1px solid var(--line-soft)', borderRadius: '10px', padding: '11px 13px', marginBottom: '12px' } }, [
      el('div', { style: { fontFamily: 'var(--font)', fontSize: '16px', letterSpacing: '1.5px' }, text: `${s.title}` }),
      el('div', { class: 'row-sub', style: { fontSize: '12px', color: 'var(--ink-soft)', marginTop: '4px', display: 'flex', gap: '12px', flexWrap: 'wrap' } }, [
        el('span', { text: `卷次版本 v${s.version}` }),
        el('span', { text: `病害最高 ${severityLabel(s.severityLevel, sev)}` }),
        el('span', { text: `配额 ${s.quota.used}/${s.quota.total}` }),
      ]),
      el('div', { class: 'row-badges', style: { marginTop: '7px', display: 'flex', gap: '6px', flexWrap: 'wrap' } }, [
        room.sealed ? badge('bad', '库房封存') : badge('ok', '库房开放'),
        climate.ok ? badge('ok', '温湿度达标') : badge('bad', '温湿度超标'),
        remaining > 0 ? badge('ok', `配额余 ${remaining}`) : badge('bad', '配额用罄'),
      ]),
    ]);
    host.appendChild(info);

    const borrower = el('input', { type: 'text', placeholder: '借展单位', value: '故宫博物院借展部' });
    const segments = el('select', {}, [
      el('option', { value: 'full', text: '全卷' }),
      el('option', { value: 'head', text: '卷首段' }),
      el('option', { value: 'middle', text: '中段' }),
      el('option', { value: 'tail', text: '拖尾段' }),
    ]);
    const purpose = el('select', {}, [
      el('option', { value: '学术借展', text: '学术借展' }),
      el('option', { value: '公众陈列', text: '公众陈列' }),
      el('option', { value: '研究临摹', text: '研究临摹' }),
    ]);
    // 版本可显式指定，用于演示「陈旧视图未跟进」被挡回
    const versionInput = el('input', {
      type: 'number',
      min: '1',
      step: '1',
      value: String(s.version),
      title: '提交视图中记录的卷次版本',
    });

    const submit = el('button', {
      class: 'btn primary',
      type: 'button',
      style: { width: '100%', justifyContent: 'center', padding: '10px' },
      onclick: () => submitApproval({ borrower, segments, purpose, versionInput, s }),
    }, '签发借展批文');

    const form = el('div', { class: 'approval-form' }, [
      field('借展单位', borrower),
      field('借展卷段', segments),
      field('借展用途', purpose),
      field('提交版本（校验陈旧视图）', versionInput),
      submit,
    ]);
    host.appendChild(form);
  }

  function field(label, control) {
    return el('div', { class: 'field' }, [el('label', { text: label }), control]);
  }

  function renderResult(result) {
    const ok = result.ok;
    const banner = el('div', { class: `result-banner ${ok ? 'ok' : 'bad'}` });
    banner.appendChild(el('div', { class: 'rb-title', text: ok ? '✓ 核准签发' : '✕ 审批挡回' }));
    banner.appendChild(el('div', { text: result.message || '' }));
    if (!ok && Array.isArray(result.reasons) && result.reasons.length) {
      const ul = el('ul');
      for (const r of result.reasons) {
        ul.appendChild(el('li', { text: reasonText(r, result) }));
      }
      banner.appendChild(ul);
    }
    if (ok && result.approval) {
      banner.appendChild(el('div', { style: { marginTop: '6px', fontSize: '12px' }, text: `批文编号 ${result.approval.id}` }));
    }
    return banner;
  }

  function reasonText(code, result) {
    switch (code) {
      case 'ROOM_SEALED': return '库房封存闭合';
      case 'CLIMATE_OUT_OF_RANGE': return '库房温湿度未达书画库标准';
      case 'QUOTA_EXHAUSTED': return '年度外借配额已用罄';
      case 'STALE_VERSION': return `提交版本 v${result.expectedVersion} 落后于当前 v${result.currentVersion}，请刷新卷宗后重签`;
      case 'SCROLL_NOT_FOUND': return '未找到该画卷';
      default: return code;
    }
  }

  async function submitApproval({ borrower, segments, purpose, versionInput, s }) {
    try {
      const payload = {
        scrollId: s.id,
        expectedVersion: Number(versionInput.value) || s.version,
        borrower: borrower.value.trim(),
        purpose: purpose.value,
        segments: [segments.value],
      };
      const result = await api.createApproval(payload);
      lastResult = normalizeResult(result, s);
      if (lastResult.ok) {
        toast('已核准签发新批文', 'ok');
      } else {
        toast(lastResult.message || '审批挡回', 'bad');
      }
      await refreshAll();
    } catch (err) {
      toast(`审批请求失败：${err.message}`, 'bad');
    }
  }

  function normalizeResult(result, s) {
    const ok = result.ok === true || result.status === 201;
    const message = result.message || (ok ? `${s.title} 借展获批，已扣减年度配额` : '审批未通过');
    return { ...result, ok, message };
  }

  // ---------- 批文历史 ----------
  async function loadHistory() {
    historyLoading = true;
    renderHistory();
    try {
      const data = await api.approvals();
      if (destroyed) return;
      history = (data.approvals || []).slice().sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : -1));
    } catch (err) {
      toast(`批文载入失败：${err.message}`, 'bad');
      history = [];
    } finally {
      historyLoading = false;
      renderHistory();
    }
  }

  function renderHistory() {
    const host = document.getElementById('ap-history');
    if (!host) return;
    host.innerHTML = '';
    if (historyLoading && !history.length) {
      host.appendChild(el('div', { class: 'empty-hint', text: '载入批文存根…' }));
      return;
    }
    const relevant = history.filter((a) => a.scrollId === currentScrollId);
    const list = el('div', { class: 'approval-history' });
    if (!relevant.length) {
      host.appendChild(el('div', { class: 'empty-hint', text: '本卷暂无批文存根' }));
      return;
    }
    for (const a of relevant) {
      list.appendChild(el('div', { class: 'approval-card' }, [
        el('div', { class: 'ac-hd' }, [
          el('span', { class: 'badge ok', text: `v${a.scrollVersion}` }),
          el('span', { class: 'lock', text: '🔒 铁锁留存' }),
        ]),
        el('div', { class: 'ac-title', text: a.scrollTitle }),
        el('div', { class: 'ac-meta' }, [
          el('div', { text: `批文 ${a.id}` }),
          el('div', { text: `病害等级 ${severityLabel(a.diseaseSeverity, sev)} · ${a.roomName || a.roomId}` }),
          el('div', { text: `签发 ${fmtDate(a.issuedAt)}${a.borrower ? ' · ' + a.borrower : ''}` }),
        ]),
      ]));
    }
    host.appendChild(el('div', { style: { fontSize: '12px', color: 'var(--ink-soft)', marginBottom: '8px' }, text: `共 ${relevant.length} 件（含历史版本）` }));
    host.appendChild(list);
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch {
      return iso;
    }
  }

  // ---------- 库房封存 ----------
  async function toggleSeal(roomId, sealed) {
    try {
      const res = await api.setSeal(roomId, sealed);
      const idx = rooms.findIndex((r) => r.id === roomId);
      if (idx >= 0 && res.room) rooms[idx] = res.room;
      renderRooms();
      renderList();
      renderForm();
      toast(`「${res.room.name}」已${sealed ? '封存' : '解封'}`, sealed ? 'bad' : 'ok');
    } catch (err) {
      toast(`封存操作失败：${err.message}`, 'bad');
      renderRooms();
    }
  }

  // ---------- 刷新 ----------
  async function refreshAll() {
    try {
      const [cat, rms] = await Promise.all([api.catalog(), api.rooms()]);
      scrolls = cat.scrolls.map((s) => ({ ...s }));
      rooms = (rms.rooms || []).map((r) => ({ ...r }));
      renderList();
      renderRooms();
      renderForm();
      await loadHistory();
    } catch (err) {
      toast(`刷新失败：${err.message}`, 'bad');
    }
  }

  const apiHandle = {
    ready,
    refresh: refreshAll,
    selectScroll,
    submit: (payload) => api.createApproval(payload),
    getResult: () => lastResult,
    getHistory: () => history,
    destroy: () => teardown(),
  };
  if (typeof window !== 'undefined') window.__approvalView = apiHandle;

  function teardown() {
    if (destroyed) return;
    destroyed = true;
    if (window.__approvalView === apiHandle) delete window.__approvalView;
    container.innerHTML = '';
  }

  return apiHandle;
}
