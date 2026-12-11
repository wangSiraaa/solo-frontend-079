// 极小的 API 客户端 + 通用 UI 辅助。首页仅静态引入本文件，保持初始体积轻量。

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function request(path, options = {}) {
  const res = await fetch(path, options);
  const type = res.headers.get('content-type') || '';
  let body = null;
  if (type.includes('application/json')) {
    body = await res.json().catch(() => null);
  }
  if (!res.ok) {
    const err = new Error((body && (body.message || body.error)) || `请求失败 (${res.status})`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export const api = {
  catalog() {
    return request('/api/catalog');
  },
  severity() {
    return request('/api/severity');
  },
  scroll(id) {
    return request(`/api/scrolls/${encodeURIComponent(id)}`);
  },
  review(id, payload) {
    return request(`/api/scrolls/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(payload || {}),
    });
  },
  approvals(scrollId) {
    const q = scrollId ? `?scrollId=${encodeURIComponent(scrollId)}` : '';
    return request(`/api/approvals${q}`);
  },
  createApproval(payload) {
    // 审批拒绝也是合法业务响应：这里直接返回 body，由调用方判断 ok。
    return fetch('/api/approvals', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(payload || {}),
    }).then(async (res) => {
      const body = await res.json().catch(() => ({}));
      body.__httpStatus = res.status;
      if (!res.ok && !body.code) {
        const err = new Error(body.message || `审批请求失败 (${res.status})`);
        err.status = res.status;
        err.body = body;
        throw err;
      }
      return body;
    });
  },
  rooms() {
    return request('/api/rooms');
  },
  setSeal(roomId, sealed) {
    return request(`/api/rooms/${encodeURIComponent(roomId)}/seal`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ sealed: !!sealed }),
    });
  },
  setClimate(roomId, patch) {
    return request(`/api/rooms/${encodeURIComponent(roomId)}/climate`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(patch || {}),
    });
  },
  stats() {
    return request('/api/stats');
  },
};

export function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
      else node.setAttribute(k, v === true ? '' : v);
    }
  }
  if (children != null) {
    const list = Array.isArray(children) ? children : [children];
    for (const c of list) {
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
  }
  return node;
}

export function fmt(n, digits = 0) {
  if (n == null || Number.isNaN(n)) return '—';
  return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

let toastTimer = 0;
export function toast(message, kind = '') {
  const host = document.getElementById('toast-host');
  if (!host) return;
  const node = el('div', { class: `toast ${kind}`.trim(), text: message });
  host.appendChild(node);
  clearTimeout(toastTimer);
  setTimeout(() => {
    node.style.transition = 'opacity .25s, transform .25s';
    node.style.opacity = '0';
    node.style.transform = 'translateY(-6px)';
    setTimeout(() => node.remove(), 260);
  }, 2600);
}

export function showLoading(text) {
  const overlay = document.getElementById('loading-overlay');
  if (!overlay) return;
  const label = document.getElementById('loading-text');
  if (label && text) label.textContent = text;
  overlay.hidden = false;
}

export function hideLoading() {
  const overlay = document.getElementById('loading-overlay');
  if (overlay) overlay.hidden = true;
}

export function severityColor(level, severityList) {
  const found = (severityList || []).find((s) => s.level === level);
  if (found) return found.color;
  return level === 1 ? '#c0392b' : level === 2 ? '#c47f17' : '#3f7d5a';
}

export function severityLabel(level, severityList) {
  const found = (severityList || []).find((s) => s.level === level);
  return found ? found.label : `病害等级 ${level}`;
}
