'use strict';
/* FarmaNext CRM — SPA sin dependencias */

// ================= Utilidades =================
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = { me: null, settings: {}, users: [], wa: { unread: 0, waiting: 0, late: 0 }, followupsDue: 0, cleanup: [] };
const isSup = () => S.me && (S.me.role === 'admin' || S.me.role === 'gerente');
const isAdmin = () => S.me && S.me.role === 'admin';

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401 && path !== '/api/login') { S.me = null; renderLogin(); throw new Error('Sesión expirada'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error || `Error ${res.status}`);
  return data;
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? 6000 : 3500);
}
const fail = (e) => toast(e.message || String(e), 'error');

function money(n) {
  try { return new Intl.NumberFormat('es', { style: 'currency', currency: S.settings.currency || 'USD', maximumFractionDigits: 0 }).format(n || 0); }
  catch { return Math.round(n || 0).toLocaleString('es'); }
}
const num = (n) => (n ?? 0).toLocaleString('es');
function date(iso) { if (!iso) return '—'; const [y, m, d] = iso.slice(0, 10).split('-'); return `${d}/${m}/${y}`; }
const utc = (s) => (s ? new Date(s.replace(' ', 'T') + (s.length <= 19 ? 'Z' : '')) : null);
function dateTime(s) { const d = utc(s); return d ? d.toLocaleString('es', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'; }
function timeOnly(s) { const d = utc(s); return d ? d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }) : ''; }
function ago(s) {
  const d = utc(s); if (!d) return '';
  const m = Math.round((Date.now() - d) / 60000);
  if (m < 1) return 'ahora'; if (m < 60) return `${m} min`; if (m < 1440) return `${Math.floor(m / 60)} h`;
  return d.toLocaleDateString('es', { day: '2-digit', month: '2-digit' });
}
function mins(m) { if (m == null) return '—'; if (m < 60) return `${m} min`; const h = Math.floor(m / 60); return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`; }
const today = () => new Date().toLocaleDateString('sv');
const initials = (n) => String(n || '?').split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const userOptions = (sel, { empty = 'Sin asignar' } = {}) =>
  `<option value="">${esc(empty)}</option>` + S.users.filter((u) => u.active).map((u) => `<option value="${u.id}" ${Number(sel) === u.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('');
const opt = (list, sel) => list.map(([v, l]) => `<option value="${esc(v)}" ${String(sel ?? '') === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('');
function formData(form) {
  const o = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    o[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return o;
}
function download(path) { const a = document.createElement('a'); a.href = path; a.click(); }
function readFile(input) { return new Promise((res, rej) => { const f = input.files[0]; if (!f) return rej(new Error('Elija un archivo')); const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsText(f); }); }

const LEAD_STATUS = [['nuevo', 'Nuevo'], ['contactado', 'Contactado'], ['calificado', 'Calificado'], ['propuesta', 'Propuesta'], ['negociacion', 'Negociación'], ['ganado', 'Ganado'], ['perdido', 'Perdido']];
const STATUS_BADGE = { nuevo: 'info', contactado: 'violet', calificado: 'primary', propuesta: 'warn', negociacion: 'warn', ganado: 'ok', perdido: 'danger' };
const TEMPS = [['caliente', '🔥 Caliente'], ['tibio', '🌤 Tibio'], ['frio', '❄️ Frío']];
/** Listas configurables por empresa (Configuración → General). */
const list = (key) => String(S.settings[key] || '').split(',').map((x) => x.trim()).filter(Boolean);
const statusLabel = (s) => (LEAD_STATUS.find((x) => x[0] === s) || [, s])[1];
const statusBadge = (s) => `<span class="badge ${STATUS_BADGE[s] || ''}">${esc(statusLabel(s))}</span>`;
const tempBadge = (t) => ({ caliente: '<span class="badge danger">🔥 Caliente</span>', tibio: '<span class="badge warn">🌤 Tibio</span>', frio: '<span class="badge info">❄️ Frío</span>' }[t] || '');
const gradeEl = (g) => `<span class="grade ${g}" title="Clase ${g}">${g}</span>`;

// ================= Modal =================
const OPEN_MODALS = new Set();
const closeAllModals = () => [...OPEN_MODALS].forEach((c) => c());
function modal({ title, body, foot = '', wide = false, drawer = false, onMount }) {
  const root = document.createElement('div');
  root.className = `overlay ${drawer ? 'drawer' : ''}`;
  root.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h2>${title}</h2><button class="x" aria-label="Cerrar">×</button></div>
      <div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ''}</div>`;
  const close = () => { root.remove(); document.removeEventListener('keydown', onKey); OPEN_MODALS.delete(close); };
  OPEN_MODALS.add(close);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  root.addEventListener('mousedown', (e) => { if (e.target === root) close(); });
  $('.x', root).onclick = close;
  $$('[data-close]', root).forEach((b) => (b.onclick = close));
  $('#modal-root').append(root);
  onMount?.(root, close);
  $('input:not([type=hidden]), textarea, select', root)?.focus();
  return { root, close };
}
function confirmDialog(text, okLabel = 'Confirmar') {
  return new Promise((resolve) => {
    const m = modal({ title: 'Confirmar', body: `<p>${esc(text)}</p>`, foot: `<button class="btn" data-close>Cancelar</button><button class="btn primary" id="ok">${esc(okLabel)}</button>` });
    $('#ok', m.root).onclick = () => { m.close(); resolve(true); };
    $$('[data-close]', m.root).forEach((b) => b.addEventListener('click', () => resolve(false)));
  });
}

// ================= Login =================
/** Aplica la marca de la empresa (color, logo, nombre) — así el mismo CRM sirve para cualquier empresa. */
function applyBranding(b = S.settings) {
  const c = /^#[0-9a-f]{6}$/i.test(b.brand_color || '') ? b.brand_color : null;
  let st = $('#brand-style');
  if (!st) { st = document.createElement('style'); st.id = 'brand-style'; document.head.append(st); }
  st.textContent = c ? `:root{--primary:${c};--primary-600:color-mix(in srgb,${c} 85%,#000);--primary-50:color-mix(in srgb,${c} 8%,var(--surface));--primary-100:color-mix(in srgb,${c} 22%,var(--surface));}` : '';
  document.title = b.company_name ? `${b.company_name} · CRM` : 'CRM';
  $('meta[name=theme-color]')?.setAttribute('content', c || '#0f766e');
}
const logoSrc = (b = S.settings) => esc(b.logo_url || '/icon.svg');

async function renderLogin() {
  S.cleanup.forEach((f) => f()); S.cleanup = [];
  closeAllModals();
  const b = await fetch('/api/branding').then((r) => r.json()).catch(() => ({}));
  applyBranding(b);
  $('#app').innerHTML = `<div class="login"><form class="card stack" id="login">
      <div class="brand" style="padding:0"><img src="${logoSrc(b)}" alt=""> ${esc(b.company_name || '')} CRM</div>
      <p class="muted" style="margin:0">Ingrese con su cuenta para continuar.</p>
      <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" required></label>
      <label class="field"><span>Contraseña</span><input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn primary" style="width:100%;justify-content:center">Ingresar</button>
    </form></div>`;
  $('#login').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('/api/login', { body: formData(e.target) }); await boot(); } catch (err) { fail(err); }
  };
}

// ================= Layout y router =================
const ROUTES = {
  inicio: { label: 'Inicio', ico: '🏠', view: viewDashboard },
  chats: { label: 'Chats WhatsApp', ico: '💬', view: viewChats, full: true },
  equipo: { label: 'Supervisión', ico: '🛡️', view: viewTeam, sup: true },
  leads: { label: 'Leads', ico: '🎯', view: viewLeads },
  clientes: { label: 'Clientes', ico: '🏢', view: viewClients },
  fijos: { label: 'Compradores fijos', ico: '⭐', view: viewFixed },
  ventas: { label: 'Ventas', ico: '🧾', view: viewSales },
  seguimientos: { label: 'Seguimientos', ico: '🔁', view: viewFollowups },
  plantillas: { label: 'Plantillas', ico: '✉️', view: viewTemplates, sup: true },
  config: { label: 'Configuración', ico: '⚙️', view: viewSettings, admin: true },
  auditoria: { label: 'Auditoría', ico: '📜', view: viewAudit, sup: true },
};
const NAV = [['Comercial', ['inicio', 'chats', 'leads', 'clientes', 'fijos', 'ventas', 'seguimientos']], ['Gestión', ['equipo', 'plantillas', 'config', 'auditoria']]];

function navHtml(current) {
  return NAV.map(([section, keys]) => {
    const items = keys.filter((k) => (!ROUTES[k].sup || isSup()) && (!ROUTES[k].admin || isAdmin())).map((k) => {
      let badge = '';
      if (k === 'chats') badge = S.wa.late ? `<span class="badge solid" title="Clientes esperando más de ${S.wa.sla_minutes} min">${S.wa.late}</span>` : S.wa.unread ? `<span class="badge ok">${S.wa.unread}</span>` : '';
      if (k === 'seguimientos' && S.followupsDue) badge = `<span class="badge warn">${S.followupsDue}</span>`;
      if (k === 'equipo' && S.wa.late) badge = `<span class="badge danger">${S.wa.late}</span>`;
      return `<a href="#/${k}" class="${k === current ? 'active' : ''}" data-nav="${k}"><span class="ico">${ROUTES[k].ico}</span>${ROUTES[k].label}${badge}</a>`;
    }).join('');
    return items ? `<div class="section">${section}</div>${items}` : '';
  }).join('');
}

function renderShell(current) {
  if (!$('.layout')) {
    $('#app').innerHTML = `<div class="layout">
      <aside class="sidebar" id="sidebar">
        <div class="brand"><img src="${logoSrc()}" alt=""><span>${esc(S.settings.company_name || 'CRM')}</span></div>
        <nav class="nav" id="nav"></nav>
        <div class="userbox"><div class="avatar">${esc(initials(S.me.name))}</div>
          <div class="grow" style="min-width:0"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis">${esc(S.me.name)}</div>
          <div class="small muted">${esc({ admin: 'Administrador', gerente: 'Gerente', vendedor: 'Vendedor/a' }[S.me.role])}</div></div>
          <button class="btn ghost sm" id="logout" title="Cerrar sesión">⎋</button></div>
      </aside>
      <div class="main" id="main-wrap"><div class="mobile-top"><button class="btn sm" id="menu">☰</button><b id="mtitle"></b></div><div id="main"></div></div>
    </div>`;
    $('#logout').onclick = async () => { await api('/api/logout', { body: {} }).catch(() => {}); renderLogin(); };
    $('#menu').onclick = () => $('#sidebar').classList.toggle('open');
    $('#nav').addEventListener('click', () => $('#sidebar').classList.remove('open'));
  }
  $('#nav').innerHTML = navHtml(current);
  $('#mtitle').textContent = ROUTES[current]?.label || '';
}

async function route() {
  if (!S.me) return;
  S.cleanup.forEach((f) => f()); S.cleanup = [];
  closeAllModals();
  const [, name = 'inicio', ...rest] = location.hash.split('/');
  const r = ROUTES[name] && (!ROUTES[name].sup || isSup()) && (!ROUTES[name].admin || isAdmin()) ? name : 'inicio';
  renderShell(r);
  const main = $('#main');
  main.innerHTML = ROUTES[r].full ? '' : '<div class="page"><div class="empty">Cargando…</div></div>';
  $('#main-wrap').scrollTop = 0;
  try { await ROUTES[r].view(main, rest); } catch (e) { if (S.me) { main.innerHTML = `<div class="page"><div class="alert danger">${esc(e.message)}</div></div>`; } }
}
window.addEventListener('hashchange', route);

// Resumen global (badges + notificaciones de escritorio)
let lastInbound = null;
async function refreshSummary() {
  try {
    const [wa, fu] = await Promise.all([api('/api/wa/summary'), api('/api/followups')]);
    const newMsg = lastInbound && wa.last_inbound && wa.last_inbound > lastInbound;
    lastInbound = wa.last_inbound || lastInbound;
    S.wa = wa;
    S.followupsDue = fu.filter((f) => f.due_date <= today()).length;
    const cur = (location.hash.split('/')[1]) || 'inicio';
    if ($('#nav')) $('#nav').innerHTML = navHtml(ROUTES[cur] ? cur : 'inicio');
    document.title = (wa.unread ? `(${wa.unread}) ` : '') + `${S.settings.company_name || ''} · CRM`;
    if (newMsg && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      const n = new Notification('Nuevo mensaje de WhatsApp', { body: 'Tiene mensajes nuevos de clientes', icon: '/icon.svg', tag: 'wa' });
      n.onclick = () => { window.focus(); location.hash = '#/chats'; };
    }
  } catch { /* silencioso */ }
}

async function boot() {
  try {
    const me = await api('/api/me');
    S.me = me.user; S.settings = me.settings;
    applyBranding();
    S.users = await api('/api/users');
  } catch { return renderLogin(); }
  $('#app').innerHTML = '';
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  await refreshSummary();
  if (!location.hash) location.hash = S.me.role === 'vendedor' ? '#/chats' : '#/inicio';
  route();
}
setInterval(() => { if (S.me) refreshSummary(); }, 15000);

// ================= Dashboard =================
function barChart(data) {
  if (!data.length) return '<div class="empty">Sin ventas todavía</div>';
  const W = 640, H = 220, pad = 30, max = Math.max(...data.map((d) => d.total)) || 1;
  const bw = (W - pad) / data.length;
  const MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const bars = data.map((d, i) => {
    const h = Math.max(2, (d.total / max) * (H - 50));
    const x = pad + i * bw + bw * 0.18, y = H - 22 - h;
    return `<g><title>${MONTHS[+d.month.slice(5) - 1]} ${d.month.slice(0, 4)}: ${money(d.total)} (${d.count} ventas)</title>
      <rect x="${x}" y="${y}" width="${bw * 0.64}" height="${h}" rx="4" fill="var(--primary)" opacity="${i === data.length - 1 ? 1 : 0.55}"/>
      <text x="${x + bw * 0.32}" y="${H - 6}" text-anchor="middle">${MONTHS[+d.month.slice(5) - 1]}</text></g>`;
  }).join('');
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Ventas por mes">${bars}</svg></div>`;
}

async function viewDashboard(main) {
  const d = await api('/api/dashboard');
  const delta = d.month.prev_total ? ((d.month.total - d.month.prev_total) / d.month.prev_total) * 100 : null;
  const openStatuses = ['nuevo', 'contactado', 'calificado', 'propuesta', 'negociacion'];
  const byStatus = Object.fromEntries(d.leads_by_status.map((r) => [r.status, r]));
  const maxN = Math.max(1, ...openStatuses.map((s) => byStatus[s]?.n || 0));
  main.innerHTML = `<div class="page">
    <div class="page-head"><div><h1>Hola, ${esc(S.me.name.split(' ')[0])} 👋</h1><div class="muted">Meta: vender con calidad y no dejar ningún cliente sin seguimiento.</div></div>
      <div class="actions"><button class="btn" onclick="location.hash='#/leads';setTimeout(()=>openLeadForm(),50)">+ Lead</button><button class="btn primary" onclick="openSaleForm()">+ Registrar venta</button></div></div>
    ${S.wa.late ? `<div class="alert danger" style="margin-bottom:12px">⏰ <div class="grow"><b>${S.wa.late} cliente(s)</b> esperan respuesta por WhatsApp hace más de ${S.wa.sla_minutes} min.</div><a class="btn sm" href="#/${isSup() ? 'equipo' : 'chats'}">Ver ahora</a></div>` : ''}
    ${d.pending_followups ? `<div class="alert warn" style="margin-bottom:16px">🔁 <div class="grow"><b>${d.pending_followups} seguimiento(s) post-compra</b> pendientes: clientes que compraron hace ${esc(S.settings.followup_days)} días o más.</div><a class="btn sm" href="#/seguimientos">Enviar</a></div>` : ''}
    <div class="grid g4">
      <div class="card kpi"><div class="label">Ventas del mes</div><div class="value">${money(d.month.total)}</div>
        <div class="delta ${delta == null ? 'muted' : delta >= 0 ? 'up' : 'down'}">${delta == null ? 'Sin datos del mes anterior' : `${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(0)}% vs. mes anterior`}</div></div>
      <div class="card kpi"><div class="label">Operaciones del mes</div><div class="value">${num(d.month.count)}</div><div class="delta muted">Ticket promedio ${money(d.month.count ? d.month.total / d.month.count : 0)}</div></div>
      <div class="card kpi"><div class="label">Pipeline abierto</div><div class="value">${money(d.pipeline_value)}</div><div class="delta muted">Tasa de cierre ${d.win_rate == null ? '—' : Math.round(d.win_rate * 100) + '%'}</div></div>
      <div class="card kpi"><div class="label">Compradores fijos</div><div class="value">${num(d.fixed_buyers)} <span class="muted" style="font-size:14px;font-weight:500">/ ${num(d.clients_total)}</span></div><div class="delta muted">clientes que recompran</div></div>
    </div>
    <div class="grid g3" style="margin-top:16px;grid-template-columns:2fr 1fr">
      <div class="card"><h2>Ventas por mes</h2>${barChart(d.monthly)}</div>
      <div class="card"><h2>Embudo de leads</h2>
        ${openStatuses.map((s) => `<div class="bar-row"><span>${statusLabel(s)}</span><div class="bar-track"><div class="bar-fill" style="width:${((byStatus[s]?.n || 0) / maxN) * 100}%"></div></div><span class="right small">${byStatus[s]?.n || 0} · ${money(byStatus[s]?.v || 0)}</span></div>`).join('')}
        <div class="row small muted" style="margin-top:10px">${d.leads_by_temp.map((t) => `${tempBadge(t.temperature)} ${t.n}`).join(' &nbsp; ')}</div>
      </div>
    </div>
    <div class="grid ${isSup() ? 'g3' : 'g2'}" style="margin-top:16px">
      <div class="card flush"><div style="padding:16px 16px 0"><h2>Leads prioritarios</h2></div><table><tbody>
        ${d.hot_leads.map((l) => `<tr class="clickable" onclick="openLead(${l.id})"><td>${gradeEl(l.grade)}</td><td><b>${esc(l.name)}</b><div class="small muted">${esc(l.company || '')}</div></td><td class="right">${money(l.estimated_value)}<div class="small muted">${l.next_action_date ? 'Próx.: ' + date(l.next_action_date) : ''}</div></td></tr>`).join('') || '<tr><td class="empty">Sin leads abiertos</td></tr>'}
      </tbody></table></div>
      <div class="card flush"><div style="padding:16px 16px 0"><h2>Mejores clientes</h2></div><table><tbody>
        ${d.top_clients.map((c) => `<tr class="clickable" onclick="openClient(${c.id})"><td><b>${esc(c.company || c.name)}</b><div class="small muted">${c.purchases} compras</div></td><td class="right">${money(c.total_spent)}</td></tr>`).join('') || '<tr><td class="empty">Sin clientes</td></tr>'}
      </tbody></table></div>
      ${isSup() ? `<div class="card flush"><div style="padding:16px 16px 0"><h2>Ranking del mes</h2></div><table><tbody>
        ${d.top_sellers.map((s, i) => `<tr><td>${['🥇', '🥈', '🥉'][i] || i + 1}</td><td><b>${esc(s.name)}</b><div class="small muted">${s.n} ventas</div></td><td class="right">${money(s.total)}</td></tr>`).join('') || '<tr><td class="empty">Sin ventas este mes</td></tr>'}
      </tbody></table></div>` : ''}
    </div></div>`;
}

// ================= Chats WhatsApp =================
const CHAT = { filter: 'todas', number: '', q: '', openId: null, lastMsgId: 0, numbers: [], templates: [], user: '' };

async function viewChats(main, rest) {
  if (rest[0]) CHAT.openId = Number(rest[0]);
  const qs = new URLSearchParams(location.hash.split('?')[1] || '');
  if (qs.get('user')) { CHAT.user = qs.get('user'); CHAT.filter = 'todas'; }
  [CHAT.numbers, CHAT.templates] = await Promise.all([api('/api/wa/numbers'), api('/api/templates')]);
  const myNumbers = isSup() ? CHAT.numbers : CHAT.numbers.filter((n) => n.user_ids.includes(S.me.id));
  const filters = [['todas', isSup() ? 'Todas' : 'Mis chats'], ...(isSup() ? [['mias', 'Asignadas a mí']] : []), ['esperando', 'Sin responder'], ['demoradas', 'Demoradas'], ['sin_asignar', 'Sin asignar'], ['cerradas', 'Cerradas']];
  main.innerHTML = `<div class="chat-layout" id="chat-layout">
    <section class="chat-list">
      <div class="chat-list-head">
        <div class="row"><h2 style="margin:0" class="grow">Chats</h2><button class="btn sm primary" id="new-chat">+ Nuevo</button></div>
        <div class="row" style="margin-top:10px">
          <input type="search" id="chat-q" placeholder="Buscar nombre, teléfono o texto…" value="${esc(CHAT.q)}" style="flex:1">
        </div>
        <div class="row" style="margin-top:8px">
          <select id="chat-number" style="flex:1"><option value="">Todos los números</option>${myNumbers.map((n) => `<option value="${n.id}" ${String(CHAT.number) === String(n.id) ? 'selected' : ''}>${esc(n.label)} · ${esc(n.phone_display)}</option>`).join('')}</select>
          ${isSup() ? `<select id="chat-user" style="flex:1"><option value="">Todas las vendedoras</option>${S.users.filter((u) => u.active).map((u) => `<option value="${u.id}" ${String(CHAT.user) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>` : ''}
        </div>
        <div class="tabs" id="chat-tabs">${filters.map(([k, l]) => `<button data-f="${k}" class="${CHAT.filter === k ? 'active' : ''}">${l}${k === 'demoradas' && S.wa.late ? ` <span class="badge solid">${S.wa.late}</span>` : ''}</button>`).join('')}</div>
      </div>
      <div class="chat-items" id="chat-items"><div class="empty">Cargando…</div></div>
    </section>
    <section class="chat-main" id="chat-main"><div class="empty" style="margin:auto">${myNumbers.length ? 'Seleccione una conversación' : 'No tiene números de WhatsApp asignados. Pida a un administrador que le asigne uno en Configuración → WhatsApp.'}</div></section>
    <aside class="chat-side" id="chat-side"></aside>
  </div>`;
  $('#chat-tabs').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; CHAT.filter = b.dataset.f; $$('#chat-tabs button').forEach((x) => x.classList.toggle('active', x === b)); loadChatList(); };
  let t; $('#chat-q').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { CHAT.q = e.target.value; loadChatList(); }, 250); };
  $('#chat-number').onchange = (e) => { CHAT.number = e.target.value; loadChatList(); };
  if ($('#chat-user')) $('#chat-user').onchange = (e) => { CHAT.user = e.target.value; loadChatList(); };
  $('#new-chat').onclick = () => openNewChat(myNumbers);
  $('#chat-items').onclick = (e) => { const it = e.target.closest('.chat-item'); if (it) openChat(Number(it.dataset.id)); };
  await loadChatList();
  if (CHAT.openId) openChat(CHAT.openId);
  const poll = setInterval(async () => {
    if (document.hidden) return;
    await loadChatList();
    if (CHAT.openId) await pollMessages();
  }, 4000);
  S.cleanup.push(() => clearInterval(poll));
}

async function loadChatList() {
  const p = new URLSearchParams({ filter: CHAT.filter });
  if (CHAT.number) p.set('number', CHAT.number);
  if (CHAT.q) p.set('q', CHAT.q);
  if (CHAT.user) p.set('user', CHAT.user);
  const list = await api('/api/wa/conversations?' + p).catch((e) => { fail(e); return []; });
  const box = $('#chat-items'); if (!box) return;
  box.innerHTML = list.map((c) => {
    const waiting = c.awaiting_reply ? `<span class="wait-pill ${c.is_late ? 'late' : 'waiting'}" title="Esperando respuesta">${c.is_late ? '⏰ ' : ''}${mins(c.waiting_minutes)}</span>` : '';
    return `<div class="chat-item ${c.id === CHAT.openId ? 'active' : ''} ${c.is_late ? 'late' : ''}" data-id="${c.id}">
      <div class="avatar">${esc(initials(c.contact_name || c.client_name || c.contact_phone))}</div>
      <div class="grow" style="min-width:0">
        <div class="name">${esc(c.contact_name || c.client_name || '+' + c.contact_phone)}</div>
        <div class="preview">${esc(c.last_message_preview || '')}</div>
        <div class="small muted" style="margin-top:2px">${esc(c.number_label)}${isSup() ? ` · ${c.assigned_name ? esc(c.assigned_name) : '<b>sin asignar</b>'}` : ''}</div>
      </div>
      <div class="meta"><span>${ago(c.last_message_at)}</span>${c.unread ? `<span class="unread-dot">${c.unread}</span>` : ''}${waiting}</div>
    </div>`;
  }).join('') || '<div class="empty">No hay conversaciones en esta vista</div>';
}

function msgHtml(m, prevDay) {
  const day = utc(m.created_at)?.toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'long' });
  const sep = day !== prevDay ? `<div class="day-sep">${esc(day)}</div>` : '';
  const tick = { simulado: '✓ (simulado)', enviado: '✓', entregado: '✓✓', leido: '<span style="color:#53bdeb">✓✓</span>', fallido: '⚠️ no enviado' }[m.status] || '';
  return { day, html: `${sep}<div class="msg ${m.direction} ${m.is_supervisor ? 'sup' : ''} ${m.status === 'fallido' ? 'failed' : ''}" ${m.error ? `title="${esc(m.error)}"` : ''}><div class="mbody">${esc(m.body)}</div><div class="mmeta">${m.direction === 'out' && m.user_name ? `<span>${m.is_supervisor ? '🛡️ ' : ''}${esc(m.user_name)}</span>` : ''}<span>${timeOnly(m.created_at)}</span>${m.direction === 'out' ? `<span>${tick}</span>` : ''}</div>
    ${m.status === 'fallido' && m.error ? `<div class="small" style="color:var(--danger)">${esc(m.error)}</div>` : ''}</div>` };
}

let lastDay = null;
function renderMessages(msgs, append) {
  const box = $('#chat-msgs'); if (!box) return;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (!append) { box.innerHTML = ''; lastDay = null; }
  let html = '';
  for (const m of msgs) { const r = msgHtml(m, lastDay); lastDay = r.day; html += r.html; CHAT.lastMsgId = Math.max(CHAT.lastMsgId, m.id); }
  box.insertAdjacentHTML('beforeend', html);
  if (!append || atBottom) box.scrollTop = box.scrollHeight;
}

async function openChat(id) {
  CHAT.openId = id; CHAT.lastMsgId = 0;
  history.replaceState(null, '', `#/chats/${id}`);
  $$('.chat-item').forEach((x) => x.classList.toggle('active', Number(x.dataset.id) === id));
  $('#chat-layout')?.classList.add('has-open');
  let c;
  try { c = await api(`/api/wa/conversations/${id}`); } catch (e) { fail(e); return; }
  const mine = c.assigned_user_id === S.me.id;
  const supNote = isSup() && c.assigned_user_id && !mine
    ? `<div class="alert info small" style="margin:8px 14px 0;padding:8px 10px">🛡️ <div>Está viendo el chat de <b>${esc(c.assigned_name)}</b>. Si responde, quedará registrado como intervención de supervisión.</div></div>` : '';
  $('#chat-main').innerHTML = `
    <div class="chat-head">
      <button class="btn sm ghost" id="back" title="Volver">←</button>
      <div class="avatar">${esc(initials(c.contact_name || c.contact_phone))}</div>
      <div class="grow" style="min-width:0"><b>${esc(c.contact_name || '+' + c.contact_phone)}</b>
        <div class="small muted chat-sub">+${esc(c.contact_phone)} · vía ${esc(c.number_label)} (${esc(c.number_phone)})</div></div>
      ${c.awaiting_reply ? `<span class="wait-pill ${c.is_late ? 'late' : 'waiting'}">Esperando ${mins(c.waiting_minutes)}</span>` : ''}
      <button class="btn sm" id="toggle-status" title="${c.status === 'abierta' ? 'Cerrar chat' : 'Reabrir'}">${c.status === 'abierta' ? '✓<span class="hide-sm"> Cerrar chat</span>' : 'Reabrir'}</button>
    </div>
    ${supNote}
    <div class="chat-msgs" id="chat-msgs"></div>
    <div class="quick" id="quick">${CHAT.templates.filter((t) => t.channel === 'whatsapp').map((t) => `<button class="btn sm" data-tpl="${t.id}">⚡ ${esc(t.name)}</button>`).join('')}</div>
    <form class="composer" id="composer">
      <textarea name="body" rows="1" placeholder="Escriba un mensaje… (Enter envía, Shift+Enter salto de línea)"></textarea>
      <button class="btn wa">Enviar</button>
    </form>`;
  renderMessages(c.messages);
  $('#back').onclick = () => { CHAT.openId = null; $('#chat-layout').classList.remove('has-open'); history.replaceState(null, '', '#/chats'); };
  $('#toggle-status').onclick = async () => { await api(`/api/wa/conversations/${id}`, { method: 'PATCH', body: { status: c.status === 'abierta' ? 'cerrada' : 'abierta' } }).catch(fail); loadChatList(); openChat(id); };
  const ta = $('#composer textarea');
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(160, ta.scrollHeight) + 'px'; });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); } });
  $('#quick').onclick = (e) => {
    const b = e.target.closest('[data-tpl]'); if (!b) return;
    const t = CHAT.templates.find((x) => x.id === Number(b.dataset.tpl));
    ta.value = t.body.replace('{cliente}', (c.contact_name || '').split(' ')[0]).replace('{vendedor}', S.me.name.split(' ')[0]).replace('{mi_empresa}', S.settings.company_name || '');
    ta.focus(); ta.dispatchEvent(new Event('input'));
  };
  $('#composer').onsubmit = async (e) => {
    e.preventDefault();
    const body = ta.value.trim(); if (!body) return;
    const btn = $('#composer button'); btn.disabled = true;
    try {
      const r = await api(`/api/wa/conversations/${id}/messages`, { body: { body } });
      if (r.status === 'fallido') toast('No se pudo enviar: ' + r.error, 'error');
      ta.value = ''; ta.style.height = 'auto';
      if (r.status !== 'fallido') $('.chat-head .wait-pill')?.remove();
      await pollMessages(); loadChatList(); refreshSummary();
    } catch (err) { fail(err); } finally { btn.disabled = false; ta.focus(); }
  };
  renderChatSide(c);
  loadChatList(); refreshSummary();
}

async function pollMessages() {
  const id = CHAT.openId; if (!id || !$('#chat-msgs')) return;
  try {
    const c = await api(`/api/wa/conversations/${id}?after=${CHAT.lastMsgId}`);
    if (id !== CHAT.openId) return;
    if (c.messages.length) renderMessages(c.messages, true);
  } catch { /* ignore */ }
}

async function renderChatSide(c) {
  const side = $('#chat-side'); if (!side) return;
  let client = null;
  if (c.client_id) client = await api(`/api/clients/${c.client_id}`).catch(() => null);
  side.innerHTML = `<div class="stack">
    <div style="text-align:center"><div class="avatar" style="width:64px;height:64px;font-size:20px;margin:0 auto 8px">${esc(initials(c.contact_name || c.contact_phone))}</div>
      <b>${esc(c.contact_name || '+' + c.contact_phone)}</b><div class="small muted">+${esc(c.contact_phone)}</div></div>
    <label class="field"><span>Responsable del chat</span>
      ${isSup() ? `<select id="assign">${userOptions(c.assigned_user_id)}</select>`
        : c.assigned_user_id ? `<div>${esc(c.assigned_name)}</div>` : `<button class="btn sm primary" id="take">Tomar este chat</button>`}</label>
    ${client ? `<div class="card" style="padding:12px">
        <div class="row"><b class="grow">${esc(client.company || client.name)}</b>${client.is_fixed_buyer ? '<span class="badge ok">⭐ Fijo</span>' : ''}</div>
        <div class="stat-list small" style="margin-top:6px">
          <div><span class="muted">Compras</span><b>${client.purchases}</b></div>
          <div><span class="muted">Total</span><b>${money(client.total_spent)}</b></div>
          <div><span class="muted">Última</span><b>${date(client.last_purchase)}</b></div>
          ${client.next_expected ? `<div><span class="muted">Próxima esperada</span><b>${date(client.next_expected)}</b></div>` : ''}
        </div>
        <div class="row" style="margin-top:8px"><button class="btn sm" onclick="openClient(${client.id})">Ver ficha</button><button class="btn sm primary" onclick="openSaleForm({client_id:${client.id}})">+ Venta</button></div>
      </div>
      ${client.sales.length ? `<div><h3>Últimas compras</h3>${client.sales.slice(0, 4).map((s) => `<div class="small" style="padding:4px 0;border-bottom:1px solid var(--border)">${date(s.date)} · <b>${money(s.total)}</b><div class="muted">${esc(s.products || '')}</div></div>`).join('')}</div>` : ''}`
      : `<div class="alert info small">Este contacto no está vinculado a un cliente.</div>
        <div class="row"><button class="btn sm" id="link-client">Vincular cliente</button><button class="btn sm" id="mk-lead">Crear lead</button><button class="btn sm" id="mk-client">Crear cliente</button></div>`}
  </div>`;
  $('#assign')?.addEventListener('change', async (e) => { await api(`/api/wa/conversations/${c.id}`, { method: 'PATCH', body: { assigned_user_id: e.target.value || null } }).then(() => toast('Chat reasignado')).catch(fail); loadChatList(); });
  $('#take')?.addEventListener('click', async () => { await api(`/api/wa/conversations/${c.id}`, { method: 'PATCH', body: { assigned_user_id: S.me.id } }).catch(fail); openChat(c.id); });
  $('#mk-lead')?.addEventListener('click', () => openLeadForm({ name: c.contact_name || '', phone: '+' + c.contact_phone, source: 'WhatsApp' }));
  $('#mk-client')?.addEventListener('click', () => openClientForm({ name: c.contact_name || '', phone: '+' + c.contact_phone }, async (id) => {
    await api(`/api/wa/conversations/${c.id}`, { method: 'PATCH', body: { client_id: id } }); openChat(c.id);
  }));
  $('#link-client')?.addEventListener('click', async () => {
    const clients = await api('/api/clients');
    const m = modal({ title: 'Vincular a cliente', body: `<input list="cl-list" id="cl-pick" placeholder="Buscar cliente…"><datalist id="cl-list">${clients.map((x) => `<option value="${esc(x.name)}${x.company ? ' — ' + esc(x.company) : ''} #${x.id}">`).join('')}</datalist>`, foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="ok">Vincular</button>' });
    $('#ok', m.root).onclick = async () => {
      const id = Number(($('#cl-pick', m.root).value.match(/#(\d+)$/) || [])[1]);
      if (!id) return toast('Elija un cliente de la lista', 'error');
      await api(`/api/wa/conversations/${c.id}`, { method: 'PATCH', body: { client_id: id } }).catch(fail); m.close(); openChat(c.id);
    };
  });
}

async function openNewChat(numbers) {
  if (!numbers.length) return toast('No hay números de WhatsApp disponibles', 'error');
  const clients = await api('/api/clients');
  const m = modal({
    title: 'Nueva conversación',
    body: `<form class="form-grid" id="f">
      <label class="field full"><span>Enviar desde</span><select name="number_id">${numbers.map((n) => `<option value="${n.id}">${esc(n.label)} · ${esc(n.phone_display)}${n.connected ? '' : ' (simulado)'}</option>`).join('')}</select></label>
      <label class="field full"><span>Cliente (opcional)</span><input list="nc-list" name="client" placeholder="Buscar cliente…"><datalist id="nc-list">${clients.filter((x) => x.phone).map((x) => `<option value="${esc(x.name)}${x.company ? ' — ' + esc(x.company) : ''} #${x.id}">`).join('')}</datalist></label>
      <label class="field"><span>O teléfono con código de país</span><input name="phone" placeholder="595981123456"></label>
      <label class="field"><span>Nombre</span><input name="name"></label>
      <label class="field full"><span>Mensaje</span><textarea name="body" required></textarea></label>
      <p class="small muted full" style="margin:0">Si el cliente no le escribió en las últimas 24 h, WhatsApp exige una plantilla aprobada (se usa la configurada en el número).</p>
    </form>`,
    foot: '<button class="btn" data-close>Cancelar</button><button class="btn wa" id="ok">Enviar</button>',
  });
  $('#ok', m.root).onclick = async () => {
    const d = formData($('#f', m.root));
    d.client_id = Number((d.client.match(/#(\d+)$/) || [])[1]) || null;
    try {
      const r = await api('/api/wa/conversations', { body: d });
      if (r.sent?.status === 'fallido') toast('No se pudo enviar: ' + r.sent.error, 'error');
      m.close(); await loadChatList(); openChat(r.id);
    } catch (e) { fail(e); }
  };
}

// ================= Supervisión =================
async function viewTeam(main) {
  const [team, sum] = await Promise.all([api('/api/wa/team'), api('/api/wa/summary')]);
  main.innerHTML = `<div class="page">
    <div class="page-head"><div><h1>Supervisión del equipo</h1><div class="muted">Tiempo de respuesta objetivo: <b>${sum.sla_minutes} min</b>. Se actualiza cada 15 s.</div></div>
      <div class="actions"><a class="btn" href="#/chats">Ver todos los chats</a></div></div>
    <div class="grid g3" style="margin-bottom:16px">
      <div class="card kpi"><div class="label">Clientes esperando respuesta</div><div class="value">${sum.waiting}</div></div>
      <div class="card kpi"><div class="label">Demorados (+${sum.sla_minutes} min)</div><div class="value ${sum.late ? 'down' : ''}">${sum.late}</div></div>
      <div class="card kpi"><div class="label">Mensajes sin leer</div><div class="value">${sum.unread}</div></div>
    </div>
    <div class="card flush table-wrap"><table>
      <thead><tr><th>Vendedora</th><th class="right">Chats abiertos</th><th class="right">Sin responder</th><th class="right">Demorados</th><th class="right">Mayor espera</th><th class="right">Resp. promedio (7 d)</th><th class="right">Enviados hoy</th><th class="right">Intervenciones (7 d)</th><th></th></tr></thead>
      <tbody>${team.map((u) => `<tr>
        <td><div class="row"><div class="avatar">${esc(initials(u.name))}</div><b>${esc(u.name)}</b></div></td>
        <td class="right">${u.open_chats}</td>
        <td class="right">${u.waiting ? `<span class="badge warn">${u.waiting}</span>` : '0'}</td>
        <td class="right">${u.late ? `<span class="badge solid">⏰ ${u.late}</span>` : '<span class="badge ok">0</span>'}</td>
        <td class="right">${u.max_wait_min != null ? mins(u.max_wait_min) : '—'}</td>
        <td class="right">${u.avg_response_min != null ? mins(Math.round(u.avg_response_min)) : '—'}</td>
        <td class="right">${u.sent_today}</td>
        <td class="right">${u.interventions_7d}</td>
        <td class="right"><a class="btn sm" href="#/chats?user=${u.id}">Ver chats</a></td></tr>`).join('') || '<tr><td colspan="9" class="empty">Sin vendedoras activas</td></tr>'}</tbody>
    </table></div>
    <p class="small muted">Las respuestas de supervisores en chats de otra persona se marcan con 🛡️ y quedan en la auditoría.</p>
  </div>`;
  const t = setInterval(() => { if (!document.hidden) viewTeam(main).catch(() => {}); }, 15000);
  S.cleanup.push(() => clearInterval(t));
}

// ================= Leads =================
const LEADS = { view: localStorage.getItem('leadsView') || 'tabla', filters: {} };

async function viewLeads(main) {
  main.innerHTML = `<div class="page">
    <div class="page-head"><h1>Leads</h1>
      <div class="actions">
        <div class="seg"><button data-v="tabla" class="${LEADS.view === 'tabla' ? 'active' : ''}">Tabla</button><button data-v="kanban" class="${LEADS.view === 'kanban' ? 'active' : ''}">Embudo</button></div>
        <button class="btn" id="imp">Importar CSV</button><button class="btn" onclick="download('/api/leads/export')">Exportar</button>
        <button class="btn primary" onclick="openLeadForm()">+ Nuevo lead</button></div></div>
    <form class="filters" id="lf">
      <input type="search" name="q" placeholder="Buscar nombre, empresa, email, etiqueta…" value="${esc(LEADS.filters.q || '')}">
      <select name="status"><option value="">Todos los estados</option>${opt(LEAD_STATUS, LEADS.filters.status)}</select>
      <select name="temperature"><option value="">Toda temperatura</option>${opt(TEMPS, LEADS.filters.temperature)}</select>
      <select name="grade"><option value="">Toda clase</option>${opt([['A', 'Clase A (prioridad)'], ['B', 'Clase B'], ['C', 'Clase C']], LEADS.filters.grade)}</select>
      ${isSup() ? `<select name="owner">${userOptions(LEADS.filters.owner, { empty: 'Todos los responsables' })}</select>` : ''}
    </form>
    <div id="leads-body"><div class="empty">Cargando…</div></div></div>`;
  $$('.seg button', main).forEach((b) => (b.onclick = () => { LEADS.view = b.dataset.v; localStorage.setItem('leadsView', LEADS.view); viewLeads(main); }));
  const lf = $('#lf');
  let t; lf.oninput = () => { clearTimeout(t); t = setTimeout(() => { LEADS.filters = formData(lf); loadLeads(); }, 200); };
  lf.onsubmit = (e) => e.preventDefault();
  $('#imp').onclick = () => importDialog('leads', 'nombre, empresa, email, telefono, fuente, estado, temperatura, valor_estimado, etiquetas', loadLeads);
  await loadLeads();
}

async function loadLeads() {
  const p = new URLSearchParams(Object.entries(LEADS.filters).filter(([, v]) => v));
  const leads = await api('/api/leads?' + p);
  const box = $('#leads-body'); if (!box) return;
  if (LEADS.view === 'kanban') {
    box.innerHTML = `<div class="kanban">${LEAD_STATUS.map(([s, l]) => {
      const items = leads.filter((x) => x.status === s);
      return `<div class="kcol" data-status="${s}"><div class="kcol-head"><span>${l} <span class="muted">${items.length}</span></span><span class="small muted">${money(items.reduce((a, x) => a + x.estimated_value, 0))}</span></div>
        ${items.map((x) => `<div class="kcard" draggable="true" data-id="${x.id}"><div class="row"><span class="t grow">${esc(x.name)}</span>${gradeEl(x.grade)}</div>
          <div class="small muted">${esc(x.company || '')}</div><div class="row small" style="margin-top:6px">${tempBadge(x.temperature)}<span class="grow right"><b>${money(x.estimated_value)}</b></span></div></div>`).join('')}</div>`;
    }).join('')}</div>`;
    $$('.kcard', box).forEach((c) => {
      c.ondragstart = (e) => e.dataTransfer.setData('text/plain', c.dataset.id);
      c.onclick = () => openLead(Number(c.dataset.id));
    });
    $$('.kcol', box).forEach((col) => {
      col.ondragover = (e) => { e.preventDefault(); col.classList.add('over'); };
      col.ondragleave = () => col.classList.remove('over');
      col.ondrop = async (e) => {
        e.preventDefault(); col.classList.remove('over');
        const id = e.dataTransfer.getData('text/plain');
        try { await api(`/api/leads/${id}`, { method: 'PUT', body: { status: col.dataset.status } }); loadLeads(); } catch (err) { fail(err); }
      };
    });
    return;
  }
  box.innerHTML = `<div class="card flush table-wrap"><table>
    <thead><tr><th>Clase</th><th>Lead</th><th>Estado</th><th>Temperatura</th><th>Puntaje</th><th class="right">Valor</th><th>Fuente</th><th>Responsable</th><th>Próx. acción</th></tr></thead>
    <tbody>${leads.map((l) => `<tr class="clickable" data-id="${l.id}">
      <td>${gradeEl(l.grade)}</td><td><b>${esc(l.name)}</b><div class="small muted">${esc(l.company || '')}${l.tags ? ` · <span class="badge">${esc(l.tags)}</span>` : ''}</div></td>
      <td>${statusBadge(l.status)}</td><td>${tempBadge(l.temperature)}</td>
      <td><span class="score-bar"><i style="width:${l.score}%"></i></span> <span class="small">${l.score}</span></td>
      <td class="right nowrap">${money(l.estimated_value)}</td><td>${esc(l.source || '—')}</td><td>${esc(l.owner_name || '—')}</td>
      <td class="nowrap ${l.next_action_date && l.next_action_date < today() && !['ganado', 'perdido'].includes(l.status) ? 'down' : ''}">${date(l.next_action_date)}</td></tr>`).join('') || '<tr><td colspan="9" class="empty">No hay leads con estos filtros</td></tr>'}</tbody></table></div>
    <p class="small muted">${leads.length} leads · La clase (A/B/C) se calcula con temperatura, etapa, valor potencial, fuente y datos de contacto.</p>`;
  $('tbody', box).onclick = (e) => { const tr = e.target.closest('tr[data-id]'); if (tr) openLead(Number(tr.dataset.id)); };
}

function openLeadForm(lead = {}, onSaved) {
  const editing = !!lead.id;
  const m = modal({
    title: editing ? 'Editar lead' : 'Nuevo lead',
    body: `<form class="form-grid" id="f">
      <label class="field"><span>Nombre del contacto *</span><input name="name" value="${esc(lead.name)}" required></label>
      <label class="field"><span>Empresa</span><input name="company" value="${esc(lead.company)}"></label>
      <label class="field"><span>Email</span><input name="email" type="email" value="${esc(lead.email)}"></label>
      <label class="field"><span>Teléfono / WhatsApp</span><input name="phone" value="${esc(lead.phone)}"></label>
      <label class="field"><span>Estado</span><select name="status">${opt(LEAD_STATUS, lead.status || 'nuevo')}</select></label>
      <label class="field"><span>Temperatura</span><select name="temperature">${opt(TEMPS, lead.temperature || 'tibio')}</select></label>
      <label class="field"><span>Valor estimado</span><input name="estimated_value" type="number" min="0" step="any" value="${esc(lead.estimated_value ?? '')}"></label>
      <label class="field"><span>Fuente</span><input name="source" list="src" value="${esc(lead.source)}"><datalist id="src">${list('lead_sources').map((s) => `<option value="${esc(s)}">`).join('')}</datalist></label>
      <label class="field"><span>Responsable</span><select name="owner_id" ${isSup() ? '' : 'disabled'}>${userOptions(lead.owner_id ?? S.me.id)}</select></label>
      <label class="field"><span>Próxima acción</span><input name="next_action_date" type="date" value="${esc(lead.next_action_date || '')}"></label>
      <label class="field full"><span>Etiquetas</span><input name="tags" value="${esc(lead.tags)}" placeholder="licitación, cadena, volumen alto…"></label>
      ${editing && lead.status === 'perdido' ? `<label class="field full"><span>Motivo de pérdida</span><input name="lost_reason" value="${esc(lead.lost_reason)}"></label>` : ''}
      <label class="field full"><span>Notas</span><textarea name="notes">${esc(lead.notes)}</textarea></label></form>`,
    foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="save">Guardar</button>',
  });
  $('#save', m.root).onclick = async () => {
    const f = $('#f', m.root); if (!f.reportValidity()) return;
    const d = formData(f); if (!isSup()) delete d.owner_id;
    try {
      const r = editing ? await api(`/api/leads/${lead.id}`, { method: 'PUT', body: d }) : await api('/api/leads', { body: d });
      m.close(); toast('Lead guardado'); onSaved ? onSaved(r) : $('#leads-body') && loadLeads();
    } catch (e) { fail(e); }
  };
}
window.openLeadForm = openLeadForm;

async function openLead(id) {
  const l = await api(`/api/leads/${id}`).catch(fail); if (!l) return;
  const m = modal({
    title: `${gradeEl(l.grade)} ${esc(l.name)}`, drawer: true,
    body: `<div class="stack">
      <div class="row">${statusBadge(l.status)} ${tempBadge(l.temperature)} <span class="badge">Puntaje ${l.score}</span>${l.client_id ? `<a class="badge ok" href="#" onclick="openClient(${l.client_id});return false">Cliente #${l.client_id}</a>` : ''}</div>
      <div class="grid g2">
        <div class="stat-list"><div><span class="muted">Empresa</span><b>${esc(l.company || '—')}</b></div><div><span class="muted">Email</span><span>${l.email ? `<a href="mailto:${esc(l.email)}">${esc(l.email)}</a>` : '—'}</span></div>
          <div><span class="muted">Teléfono</span><span>${esc(l.phone || '—')}</span></div><div><span class="muted">Fuente</span><span>${esc(l.source || '—')}</span></div></div>
        <div class="stat-list"><div><span class="muted">Valor estimado</span><b>${money(l.estimated_value)}</b></div><div><span class="muted">Responsable</span><span>${esc(l.owner_name || '—')}</span></div>
          <div><span class="muted">Próxima acción</span><span>${date(l.next_action_date)}</span></div><div><span class="muted">Creado</span><span>${dateTime(l.created_at)}</span></div></div>
      </div>
      ${l.notes ? `<div class="card" style="white-space:pre-wrap">${esc(l.notes)}</div>` : ''}
      <div class="row">
        <button class="btn" id="edit">Editar</button>
        ${l.status !== 'ganado' ? '<button class="btn primary" id="convert">✓ Ganado → convertir en cliente</button>' : ''}
        ${l.client_id ? `<button class="btn primary" onclick="openSaleForm({client_id:${l.client_id},lead_id:${l.id}})">+ Registrar venta</button>` : ''}
        ${l.status !== 'perdido' ? '<button class="btn" id="lost">Marcar perdido</button>' : ''}
        <button class="btn danger" id="del">Eliminar</button>
      </div>
      <h2 style="margin-top:20px">Actividad</h2>
      <form class="row" id="act"><select name="type" style="width:130px">${opt([['nota', '📝 Nota'], ['llamada', '📞 Llamada'], ['reunion', '🤝 Reunión'], ['email', '✉️ Email'], ['whatsapp', '💬 WhatsApp'], ['tarea', '✅ Tarea']])}</select>
        <input name="content" class="grow" placeholder="Registrar actividad…" required style="flex:1"><button class="btn primary">Agregar</button></form>
      <ul class="timeline">${l.activities.map((a) => `<li><div><b>${esc(a.type)}</b> · <span class="small muted">${dateTime(a.created_at)} · ${esc(a.user_name || '')}</span></div><div style="white-space:pre-wrap">${esc(a.content)}</div></li>`).join('') || '<li class="muted">Sin actividad todavía</li>'}</ul>
    </div>`,
  });
  const refresh = () => { m.close(); openLead(id); if ($('#leads-body')) loadLeads(); };
  $('#edit', m.root).onclick = () => { m.close(); openLeadForm(l, () => { openLead(id); if ($('#leads-body')) loadLeads(); }); };
  $('#convert', m.root)?.addEventListener('click', async () => { try { const r = await api(`/api/leads/${id}/convert`, { body: {} }); toast('¡Lead ganado! Cliente creado'); m.close(); if ($('#leads-body')) loadLeads(); openSaleForm({ client_id: r.client_id, lead_id: id }); } catch (e) { fail(e); } });
  $('#lost', m.root)?.addEventListener('click', async () => { const reason = prompt('Motivo de pérdida (opcional):'); if (reason === null) return; await api(`/api/leads/${id}`, { method: 'PUT', body: { status: 'perdido', lost_reason: reason } }).catch(fail); refresh(); });
  $('#del', m.root).onclick = async () => { if (await confirmDialog('¿Eliminar este lead? No se puede deshacer.', 'Eliminar')) { await api(`/api/leads/${id}`, { method: 'DELETE' }).catch(fail); m.close(); if ($('#leads-body')) loadLeads(); } };
  $('#act', m.root).onsubmit = async (e) => { e.preventDefault(); await api('/api/activities', { body: { ...formData(e.target), entity_type: 'lead', entity_id: id } }).catch(fail); refresh(); };
}
window.openLead = openLead;

// ================= Clientes =================
async function viewClients(main, _rest, fixedOnly = false) {
  main.innerHTML = `<div class="page">
    <div class="page-head"><h1>${fixedOnly ? 'Compradores fijos' : 'Clientes'}</h1>
      <div class="actions">${fixedOnly ? '' : '<button class="btn" onclick="download(\'/api/clients/export\')">Exportar</button>'}<button class="btn primary" id="new">+ Nuevo cliente</button></div></div>
    ${fixedOnly ? `<div class="alert info" style="margin-bottom:14px">⭐ <div>Clientes marcados como fijos o que compraron al menos <b>${esc(S.settings.fixed_min_purchases || 3)} veces</b> en los últimos ${esc(S.settings.fixed_window_days || 180)} días. "Atrasado" = ya pasó su fecha habitual de recompra.</div></div>` : ''}
    <div class="filters"><input type="search" id="q" placeholder="Buscar por nombre, empresa, RUC, ciudad…"></div>
    <div id="cl-body"><div class="empty">Cargando…</div></div></div>`;
  $('#new').onclick = () => openClientForm({ is_fixed: fixedOnly ? 1 : 0 }, () => load());
  let all = [];
  const render = () => {
    const q = $('#q').value.toLowerCase();
    const rows = all.filter((c) => !q || [c.name, c.company, c.email, c.phone, c.tax_id, c.city].some((v) => String(v || '').toLowerCase().includes(q)));
    if (fixedOnly) {
      rows.sort((a, b) => (a.next_expected || '9') .localeCompare(b.next_expected || '9'));
      $('#cl-body').innerHTML = `<div class="grid g3">${rows.map((c) => {
        const late = c.next_expected && c.next_expected < today();
        return `<div class="card fixed-card clickable" style="cursor:pointer" data-id="${c.id}">
          <div class="row"><b class="grow">${esc(c.company || c.name)}</b>${late ? '<span class="badge danger">Atrasado</span>' : '<span class="badge ok">Al día</span>'}</div>
          <div class="small muted">${esc(c.name)} · ${esc(c.city || '')} ${c.fixed_reason === 'manual' ? '· marcado manualmente' : ''}</div>
          <div class="grid g3" style="margin-top:12px;gap:8px">
            <div><div class="small muted">Compras</div><div class="big">${c.purchases}</div></div>
            <div><div class="small muted">Total</div><div class="big">${money(c.total_spent)}</div></div>
            <div><div class="small muted">Cada</div><div class="big">${c.avg_days_between ? c.avg_days_between + ' d' : '—'}</div></div></div>
          <div class="small" style="margin-top:10px">Última: <b>${date(c.last_purchase)}</b> · Próxima esperada: <b class="${late ? 'down' : ''}">${date(c.next_expected)}</b></div>
          <div class="small muted">Responsable: ${esc(c.owner_name || '—')}</div></div>`;
      }).join('') || '<div class="empty card">Todavía no hay compradores fijos</div>'}</div>`;
    } else {
      $('#cl-body').innerHTML = `<div class="card flush table-wrap"><table>
        <thead><tr><th>Cliente</th><th>Contacto</th><th>Segmento</th><th class="right">Compras</th><th class="right">Total comprado</th><th>Última compra</th><th>Responsable</th></tr></thead>
        <tbody>${rows.map((c) => `<tr class="clickable" data-id="${c.id}"><td><b>${esc(c.company || c.name)}</b> ${c.is_fixed_buyer ? '<span class="badge ok">⭐ Fijo</span>' : ''}<div class="small muted">${esc(c.name)}${c.city ? ' · ' + esc(c.city) : ''}</div></td>
          <td class="small">${esc(c.email || '')}<div>${esc(c.phone || '')}</div></td><td>${c.segment ? `<span class="badge">${esc(c.segment)}</span>` : '—'}</td>
          <td class="right">${c.purchases}</td><td class="right nowrap"><b>${money(c.total_spent)}</b></td><td>${date(c.last_purchase)}</td><td>${esc(c.owner_name || '—')}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">Sin clientes</td></tr>'}</tbody></table></div>
        <p class="small muted">${rows.length} clientes</p>`;
    }
  };
  const load = async () => { all = await api(fixedOnly ? '/api/clients?fixed=1' : '/api/clients'); render(); };
  $('#q').oninput = render;
  $('#cl-body').onclick = (e) => { const el = e.target.closest('[data-id]'); if (el) openClient(Number(el.dataset.id), load); };
  await load();
}
function viewFixed(main) { return viewClients(main, [], true); }

function openClientForm(c = {}, onSaved) {
  const editing = !!c.id;
  const m = modal({
    title: editing ? 'Editar cliente' : 'Nuevo cliente',
    body: `<form class="form-grid" id="f">
      <label class="field"><span>Nombre del contacto *</span><input name="name" value="${esc(c.name)}" required></label>
      <label class="field"><span>Empresa / razón social</span><input name="company" value="${esc(c.company)}"></label>
      <label class="field"><span>Email</span><input name="email" type="email" value="${esc(c.email)}"></label>
      <label class="field"><span>Teléfono / WhatsApp</span><input name="phone" value="${esc(c.phone)}" placeholder="+595 981 123 456"></label>
      <label class="field"><span>RUC / ID fiscal</span><input name="tax_id" value="${esc(c.tax_id)}"></label>
      <label class="field"><span>Ciudad</span><input name="city" value="${esc(c.city)}"></label>
      <label class="field"><span>Segmento</span><input name="segment" list="segs" value="${esc(c.segment)}"><datalist id="segs">${list('segments').map((s) => `<option value="${esc(s)}">`).join('')}</datalist></label>
      <label class="field"><span>Responsable</span><select name="owner_id">${userOptions(c.owner_id ?? S.me.id)}</select></label>
      <label class="row full"><input type="checkbox" name="is_fixed" ${c.is_fixed ? 'checked' : ''}> Marcar como comprador fijo</label>
      <label class="row full"><input type="checkbox" name="followup_opt_out" ${c.followup_opt_out ? 'checked' : ''}> No enviar seguimientos automáticos a este cliente</label>
      <label class="field full"><span>Notas</span><textarea name="notes">${esc(c.notes)}</textarea></label></form>`,
    foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="save">Guardar</button>',
  });
  $('#save', m.root).onclick = async () => {
    const f = $('#f', m.root); if (!f.reportValidity()) return;
    try {
      const r = editing ? await api(`/api/clients/${c.id}`, { method: 'PUT', body: formData(f) }) : await api('/api/clients', { body: formData(f) });
      m.close(); toast('Cliente guardado'); onSaved?.(r.id || c.id);
    } catch (e) { fail(e); }
  };
}
window.openClientForm = openClientForm;

async function openClient(id, onChange) {
  const c = await api(`/api/clients/${id}`).catch(fail); if (!c) return;
  const m = modal({
    title: `${esc(c.company || c.name)} ${c.is_fixed_buyer ? '<span class="badge ok">⭐ Comprador fijo</span>' : ''}`, drawer: true,
    body: `<div class="stack">
      <div class="small muted">${esc(c.name)} · ${esc(c.email || 'sin email')} · ${esc(c.phone || 'sin teléfono')}${c.tax_id ? ' · RUC ' + esc(c.tax_id) : ''}${c.city ? ' · ' + esc(c.city) : ''}</div>
      <div class="grid g4" style="gap:10px">
        <div class="card kpi"><div class="label">Compras</div><div class="value">${c.purchases}</div></div>
        <div class="card kpi"><div class="label">Total</div><div class="value" style="font-size:18px">${money(c.total_spent)}</div></div>
        <div class="card kpi"><div class="label">Ticket prom.</div><div class="value" style="font-size:18px">${money(c.avg_ticket)}</div></div>
        <div class="card kpi"><div class="label">Recompra cada</div><div class="value" style="font-size:18px">${c.avg_days_between ? c.avg_days_between + ' días' : '—'}</div></div>
      </div>
      <div class="row">
        <button class="btn primary" id="sale">+ Registrar venta</button>
        ${c.phone ? '<button class="btn wa" id="wa">💬 WhatsApp</button>' : ''}
        <button class="btn" id="msg">✉️ Enviar mensaje</button>
        <button class="btn" id="edit">Editar</button>
        ${isSup() ? '<button class="btn danger" id="del">Eliminar</button>' : ''}
      </div>
      ${c.top_products.length ? `<div><h3>Productos que más compra</h3><div class="row">${c.top_products.map((p) => `<span class="badge primary">${esc(p.product)} · ${num(p.qty)} u.</span>`).join('')}</div></div>` : ''}
      <div><h3>Historial de compras</h3><div class="card flush table-wrap"><table><thead><tr><th>Fecha</th><th>Productos</th><th>Vendedor/a</th><th>Estado</th><th class="right">Total</th></tr></thead><tbody>
        ${c.sales.map((s) => `<tr><td class="nowrap">${date(s.date)}</td><td class="small">${esc(s.products || '')}</td><td>${esc(s.seller_name || '—')}</td><td>${saleStatus(s.status)}</td><td class="right nowrap">${money(s.total)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">Sin compras</td></tr>'}
      </tbody></table></div></div>
      <div><h3>Mensajes enviados</h3>${c.messages.map((x) => `<div class="small" style="padding:6px 0;border-bottom:1px solid var(--border)"><span class="badge">${esc(x.channel)}</span> ${dateTime(x.created_at)} · ${esc(x.user_name || '')} ${x.status === 'error' ? '<span class="badge danger">error</span>' : ''}<div class="muted" style="white-space:pre-wrap">${esc((x.subject ? x.subject + ' — ' : '') + x.body.slice(0, 200))}</div></div>`).join('') || '<div class="muted small">Sin mensajes</div>'}</div>
      <div><h3>Actividad</h3>
        <form class="row" id="act"><select name="type" style="width:130px">${opt([['nota', '📝 Nota'], ['llamada', '📞 Llamada'], ['reunion', '🤝 Reunión'], ['tarea', '✅ Tarea']])}</select><input name="content" placeholder="Registrar actividad…" required style="flex:1"><button class="btn primary">Agregar</button></form>
        <ul class="timeline">${c.activities.map((a) => `<li><b>${esc(a.type)}</b> · <span class="small muted">${dateTime(a.created_at)} · ${esc(a.user_name || '')}</span><div>${esc(a.content)}</div></li>`).join('')}</ul></div>
      ${c.notes ? `<div class="card" style="white-space:pre-wrap">${esc(c.notes)}</div>` : ''}
    </div>`,
  });
  const reload = () => { m.close(); openClient(id, onChange); onChange?.(); };
  $('#sale', m.root).onclick = () => openSaleForm({ client_id: id }, reload);
  $('#edit', m.root).onclick = () => openClientForm(c, reload);
  $('#msg', m.root).onclick = () => openMessageForm(c, reload);
  $('#wa', m.root)?.addEventListener('click', async () => {
    const numbers = (await api('/api/wa/numbers')).filter((n) => n.active && (isSup() || n.user_ids.includes(S.me.id)));
    if (!numbers.length) { window.open(`https://wa.me/${String(c.phone).replace(/\D/g, '')}`, '_blank', 'noopener'); return; }
    const convs = await api('/api/wa/conversations?q=' + encodeURIComponent(String(c.phone).replace(/\D/g, '').slice(-8)));
    m.close();
    if (convs[0]) location.hash = `#/chats/${convs[0].id}`;
    else { location.hash = '#/chats'; setTimeout(() => openNewChat(numbers).then(() => { const i = $('input[name=client]'); if (i) i.value = `${c.name}${c.company ? ' — ' + c.company : ''} #${c.id}`; }), 300); }
  });
  $('#del', m.root)?.addEventListener('click', async () => { if (await confirmDialog('¿Eliminar el cliente y todo su historial de ventas? No se puede deshacer.', 'Eliminar')) { await api(`/api/clients/${id}`, { method: 'DELETE' }).catch(fail); m.close(); onChange?.(); } });
  $('#act', m.root).onsubmit = async (e) => { e.preventDefault(); await api('/api/activities', { body: { ...formData(e.target), entity_type: 'client', entity_id: id } }).catch(fail); reload(); };
}
window.openClient = openClient;

async function openMessageForm(c, onSent) {
  const templates = await api('/api/templates');
  const m = modal({
    title: `Mensaje a ${esc(c.company || c.name)}`,
    body: `<form class="stack" id="f">
      <div class="form-grid"><label class="field"><span>Canal</span><select name="channel">${opt([['email', 'Email'], ['whatsapp', 'WhatsApp']])}</select></label>
      <label class="field"><span>Plantilla</span><select id="tpl"><option value="">— Escribir libre —</option>${templates.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></label></div>
      <label class="field"><span>Asunto</span><input name="subject"></label>
      <label class="field"><span>Mensaje</span><textarea name="body" rows="8" required></textarea></label>
      <p class="small muted">Variables: {cliente} {empresa} {fecha_compra} {productos} {total} {vendedor} {mi_empresa} {dias}</p></form>`,
    foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="send">Enviar</button>',
  });
  $('#tpl', m.root).onchange = (e) => { const t = templates.find((x) => x.id === Number(e.target.value)); if (!t) return; const f = $('#f', m.root); f.subject.value = t.subject || ''; f.body.value = t.body; f.channel.value = t.channel === 'whatsapp' ? 'whatsapp' : 'email'; };
  $('#send', m.root).onclick = async () => {
    const f = $('#f', m.root); if (!f.reportValidity()) return;
    try {
      const r = await api(`/api/clients/${c.id}/message`, { body: formData(f) });
      if (r.status === 'error') return toast('Error al enviar: ' + r.error, 'error');
      if (r.wa_link) window.open(r.wa_link, '_blank', 'noopener');
      toast('Mensaje enviado'); m.close(); onSent?.();
    } catch (e) { fail(e); }
  };
}

// ================= Ventas =================
const saleStatus = (s) => ({ pagada: '<span class="badge ok">Pagada</span>', pendiente: '<span class="badge warn">Pendiente</span>', anulada: '<span class="badge danger">Anulada</span>' }[s] || esc(s));

async function viewSales(main) {
  const first = new Date(); first.setDate(1);
  main.innerHTML = `<div class="page">
    <div class="page-head"><h1>Ventas</h1><div class="actions">
      <button class="btn" id="imp">Importar CSV</button><button class="btn" onclick="download('/api/sales/export')">Exportar</button>
      <button class="btn primary" id="new">+ Registrar venta</button></div></div>
    <form class="filters" id="sf">
      <input type="search" name="q" placeholder="Cliente, factura o producto…">
      <input type="date" name="from" value="${first.toLocaleDateString('sv').slice(0, 8)}01" title="Desde">
      <input type="date" name="to" title="Hasta">
      <select name="status"><option value="">Todos los estados</option>${opt([['pagada', 'Pagada'], ['pendiente', 'Pendiente'], ['anulada', 'Anulada']])}</select>
      ${isSup() ? `<select name="seller">${userOptions('', { empty: 'Todos los vendedores' })}</select>` : ''}
    </form>
    <div class="grid g3" id="sales-kpi" style="margin-bottom:14px"></div>
    <div id="sales-body"></div></div>`;
  const load = async () => {
    const p = new URLSearchParams(Object.entries(formData($('#sf'))).filter(([, v]) => v));
    const sales = await api('/api/sales?' + p);
    const valid = sales.filter((s) => s.status !== 'anulada');
    const total = valid.reduce((a, s) => a + s.total, 0);
    $('#sales-kpi').innerHTML = `<div class="card kpi"><div class="label">Total en el período</div><div class="value">${money(total)}</div></div>
      <div class="card kpi"><div class="label">Ventas</div><div class="value">${valid.length}</div></div>
      <div class="card kpi"><div class="label">Ticket promedio</div><div class="value">${money(valid.length ? total / valid.length : 0)}</div></div>`;
    $('#sales-body').innerHTML = `<div class="card flush table-wrap"><table>
      <thead><tr><th>Fecha</th><th>N°</th><th>Cliente</th><th>Productos</th><th>Vendedor/a</th><th>Estado</th><th class="right">Total</th><th></th></tr></thead>
      <tbody>${sales.map((s) => `<tr><td class="nowrap">${date(s.date)}</td><td class="small">${esc(s.invoice_number || '#' + s.id)}</td>
        <td><a href="#" data-client="${s.client_id}"><b>${esc(s.client_company || s.client_name)}</b></a></td><td class="small">${esc(s.products || '')}</td>
        <td>${esc(s.seller_name || '—')}</td><td>${saleStatus(s.status)}</td><td class="right nowrap"><b>${money(s.total)}</b></td>
        <td class="right"><select data-sale="${s.id}" class="small" style="width:auto;padding:3px 6px">${opt([['pagada', 'Pagada'], ['pendiente', 'Pendiente'], ['anulada', 'Anulada']], s.status)}</select></td></tr>`).join('') || '<tr><td colspan="8" class="empty">Sin ventas en este período</td></tr>'}</tbody></table></div>`;
  };
  $('#sf').oninput = () => load();
  $('#sf').onsubmit = (e) => e.preventDefault();
  $('#new').onclick = () => openSaleForm({}, load);
  $('#imp').onclick = () => importDialog('sales', 'fecha, cliente, email, telefono, producto, cantidad, precio_unitario (opcionales: factura, empresa, vendedor)', load);
  $('#sales-body').addEventListener('click', (e) => { const a = e.target.closest('[data-client]'); if (a) { e.preventDefault(); openClient(Number(a.dataset.client), load); } });
  $('#sales-body').addEventListener('change', async (e) => { const s = e.target.closest('[data-sale]'); if (s) { await api(`/api/sales/${s.dataset.sale}`, { method: 'PATCH', body: { status: s.value } }).then(() => toast('Venta actualizada')).catch(fail); load(); } });
  await load();
}

async function openSaleForm(pre = {}, onSaved) {
  const [clients, products] = await Promise.all([api('/api/clients'), api('/api/sales/products')]);
  const preClient = clients.find((c) => c.id === pre.client_id);
  const clientLabel = (c) => `${c.company ? c.company + ' — ' : ''}${c.name} #${c.id}`;
  const m = modal({
    title: 'Registrar venta', wide: true,
    body: `<form class="stack" id="f">
      <div class="form-grid">
        <label class="field full"><span>Cliente *</span><div class="row"><input list="cls" name="client" required value="${preClient ? esc(clientLabel(preClient)) : ''}" placeholder="Buscar cliente…" style="flex:1"><button type="button" class="btn" id="newc">+ Nuevo</button></div>
          <datalist id="cls">${clients.map((c) => `<option value="${esc(clientLabel(c))}">`).join('')}</datalist></label>
        <label class="field"><span>Fecha</span><input type="date" name="date" value="${today()}" required></label>
        <label class="field"><span>N° factura</span><input name="invoice_number"></label>
        <label class="field"><span>Forma de pago</span><input name="payment_method" list="pm"><datalist id="pm">${list('payment_methods').map((x) => `<option value="${esc(x)}">`).join('')}</datalist></label>
        <label class="field"><span>Estado</span><select name="status">${opt([['pagada', 'Pagada'], ['pendiente', 'Pendiente de pago']])}</select></label>
        ${isSup() ? `<label class="field"><span>Vendedor/a</span><select name="seller_id">${userOptions(S.me.id)}</select></label>` : ''}
      </div>
      <div><h3>Productos</h3>
        <table id="items"><thead><tr><th>Producto</th><th style="width:110px">Cantidad</th><th style="width:140px">Precio unit.</th><th style="width:120px" class="right">Subtotal</th><th style="width:40px"></th></tr></thead><tbody></tbody>
        <tfoot><tr><td><button type="button" class="btn sm" id="add">+ Agregar producto</button></td><td colspan="2" class="right"><b>Total</b></td><td class="right"><b id="total">0</b></td><td></td></tr></tfoot></table>
        <datalist id="prods">${products.map((p) => `<option value="${esc(p.product)}">`).join('')}</datalist></div>
      <label class="field"><span>Notas</span><textarea name="notes" rows="2"></textarea></label></form>`,
    foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="save">Guardar venta</button>',
  });
  const tbody = $('#items tbody', m.root);
  const recalc = () => {
    let t = 0;
    $$('tr', tbody).forEach((tr) => { const st = (+$('[name=q]', tr).value || 0) * (+$('[name=p]', tr).value || 0); t += st; $('.st', tr).textContent = money(st); });
    $('#total', m.root).textContent = money(t);
  };
  const addRow = () => {
    tbody.insertAdjacentHTML('beforeend', `<tr><td><input name="prod" list="prods" placeholder="Producto o servicio"></td><td><input name="q" type="number" min="0" step="any" value="1"></td><td><input name="p" type="number" min="0" step="any"></td><td class="right st">0</td><td><button type="button" class="btn sm ghost rm">✕</button></td></tr>`);
    const tr = tbody.lastElementChild;
    $('[name=prod]', tr).onchange = (e) => { const p = products.find((x) => x.product === e.target.value); if (p && !$('[name=p]', tr).value) { $('[name=p]', tr).value = p.price; recalc(); } };
    $('.rm', tr).onclick = () => { tr.remove(); recalc(); };
    $('[name=prod]', tr).focus();
  };
  tbody.oninput = recalc;
  $('#add', m.root).onclick = addRow;
  addRow();
  $('#newc', m.root).onclick = () => openClientForm({}, async (id) => {
    const c = await api(`/api/clients/${id}`); clients.push(c);
    $('#cls', m.root).insertAdjacentHTML('beforeend', `<option value="${esc(clientLabel(c))}">`);
    $('[name=client]', m.root).value = clientLabel(c);
  });
  $('#save', m.root).onclick = async () => {
    const f = $('#f', m.root); if (!f.reportValidity()) return;
    const d = formData(f);
    d.client_id = Number((d.client.match(/#(\d+)$/) || [])[1]);
    if (!d.client_id) return toast('Elija un cliente de la lista o cree uno nuevo', 'error');
    d.items = $$('tr', tbody).map((tr) => ({ product: $('[name=prod]', tr).value, quantity: $('[name=q]', tr).value, unit_price: $('[name=p]', tr).value })).filter((i) => i.product.trim());
    if (pre.lead_id) d.lead_id = pre.lead_id;
    try { await api('/api/sales', { body: d }); m.close(); toast('Venta registrada ✔'); onSaved?.(); if (!onSaved && location.hash.startsWith('#/ventas')) route(); } catch (e) { fail(e); }
  };
}
window.openSaleForm = openSaleForm;

function importDialog(kind, columns, onDone) {
  const m = modal({
    title: kind === 'sales' ? 'Importar ventas' : 'Importar leads',
    body: `<div class="stack"><p>Suba un archivo CSV (Excel → Guardar como CSV) con encabezados:</p><code class="box">${esc(columns)}</code>
      <p class="small muted">Fechas en formato dd/mm/aaaa o aaaa-mm-dd. ${kind === 'sales' ? 'Los clientes que no existan se crean automáticamente (se buscan por email o nombre). Filas con la misma factura se agrupan en una sola venta.' : ''}</p>
      <input type="file" accept=".csv,text/csv" id="file"><div id="res"></div></div>`,
    foot: '<button class="btn" data-close>Cerrar</button><button class="btn primary" id="go">Importar</button>',
  });
  $('#go', m.root).onclick = async () => {
    try {
      const csv = await readFile($('#file', m.root));
      const r = await api(`/api/${kind}/import`, { body: { csv } });
      $('#res', m.root).innerHTML = `<div class="alert info"><div>✔ ${kind === 'sales' ? `${r.created_sales} ventas y ${r.created_clients} clientes nuevos importados` : `${r.created} leads importados`}${r.errors.length ? `<br>${r.errors.length} filas con error:<br><span class="small">${r.errors.slice(0, 10).map(esc).join('<br>')}</span>` : ''}</div></div>`;
      onDone?.();
    } catch (e) { fail(e); }
  };
}

// ================= Seguimientos =================
async function viewFollowups(main) {
  let status = 'pendiente';
  const templates = await api('/api/templates');
  main.innerHTML = `<div class="page">
    <div class="page-head"><div><h1>Seguimientos post-compra</h1><div class="muted">Clientes que compraron hace ${esc(S.settings.followup_days)} días y no volvieron a comprar. Se generan automáticamente cada hora.</div></div>
      <div class="actions"><button class="btn" id="gen">↻ Buscar nuevos</button></div></div>
    <div class="tabs" id="ft"><button data-s="pendiente" class="active">Pendientes</button><button data-s="enviado">Enviados</button><button data-s="omitido">Omitidos</button></div>
    <div class="row" id="bulk" style="margin-bottom:12px">
      <select id="b-tpl" style="width:auto">${templates.map((t) => `<option value="${t.id}" data-ch="${t.channel}">${esc(t.name)}</option>`).join('')}</select>
      <button class="btn primary" id="b-send" disabled>Enviar a seleccionados</button><span class="small muted" id="b-count"></span></div>
    <div id="fu-body"></div></div>`;
  const load = async () => {
    const list = await api('/api/followups?status=' + status);
    $('#bulk').style.display = status === 'pendiente' && list.length ? '' : 'none';
    $('#fu-body').innerHTML = `<div class="card flush table-wrap"><table>
      <thead><tr>${status === 'pendiente' ? '<th style="width:32px"><input type="checkbox" id="all"></th>' : ''}<th>Cliente</th><th>Última compra</th><th>Productos</th><th class="right">Total</th><th>Vendedor/a</th><th>${status === 'pendiente' ? 'Vence' : 'Procesado'}</th><th></th></tr></thead>
      <tbody>${list.map((f) => `<tr>
        ${status === 'pendiente' ? `<td><input type="checkbox" class="sel" value="${f.id}"></td>` : ''}
        <td><a href="#" data-client="${f.client_id}"><b>${esc(f.company || f.client_name)}</b></a><div class="small muted">${esc(f.client_name)} · ${esc(f.phone || f.email || 'sin contacto')}</div></td>
        <td class="nowrap">${date(f.sale_date)}<div class="small muted">hace ${f.days_since} días</div></td>
        <td class="small">${esc(f.products || '')}</td><td class="right nowrap">${money(f.sale_total)}</td><td>${esc(f.seller_name || '—')}</td>
        <td class="nowrap">${status === 'pendiente' ? `<span class="${f.due_date <= today() ? 'badge warn' : 'badge'}">${date(f.due_date)}</span>` : `${dateTime(f.sent_at)}${f.channel ? ` <span class="badge">${esc(f.channel)}</span>` : ''}<div class="small muted">${esc(f.sent_by_name || '')}</div>`}</td>
        <td class="right nowrap">${status === 'pendiente' ? `<button class="btn sm primary" data-send="${f.id}">Enviar</button> <button class="btn sm ghost" data-skip="${f.id}" title="Omitir">Omitir</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="8" class="empty">${status === 'pendiente' ? '🎉 No hay seguimientos pendientes' : 'Nada por aquí'}</td></tr>`}</tbody></table></div>`;
    const upd = () => { const n = $$('.sel:checked').length; $('#b-send').disabled = !n; $('#b-count').textContent = n ? `${n} seleccionados` : ''; };
    $('#all')?.addEventListener('change', (e) => { $$('.sel').forEach((c) => (c.checked = e.target.checked)); upd(); });
    $$('.sel').forEach((c) => (c.onchange = upd)); upd();
  };
  $('#ft').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; status = b.dataset.s; $$('#ft button').forEach((x) => x.classList.toggle('active', x === b)); load(); };
  $('#gen').onclick = async () => { const r = await api('/api/followups/generate', { body: {} }).catch(fail); if (r) toast(`${r.created} seguimientos nuevos`); load(); refreshSummary(); };
  $('#fu-body').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-client]'); if (a) { e.preventDefault(); return openClient(Number(a.dataset.client)); }
    const s = e.target.closest('[data-send]'); if (s) return openFollowupSend(Number(s.dataset.send), templates, () => { load(); refreshSummary(); });
    const k = e.target.closest('[data-skip]'); if (k) { await api(`/api/followups/${k.dataset.skip}/skip`, { body: {} }).catch(fail); load(); refreshSummary(); }
  });
  $('#b-send').onclick = async () => {
    const ids = $$('.sel:checked').map((c) => Number(c.value));
    const tplSel = $('#b-tpl');
    if (!(await confirmDialog(`¿Enviar "${tplSel.selectedOptions[0].text}" a ${ids.length} cliente(s)?`, 'Enviar'))) return;
    try {
      const r = await api('/api/followups/bulk-send', { body: { ids, template_id: Number(tplSel.value), channel: tplSel.selectedOptions[0].dataset.ch } });
      toast(`${r.sent} enviados${r.failed ? `, ${r.failed} con error` : ''}`, r.failed ? 'error' : '');
      if (r.failed) console.table(r.results.filter((x) => !x.ok));
      load(); refreshSummary();
    } catch (e) { fail(e); }
  };
  await load();
}

async function openFollowupSend(id, templates, onDone) {
  const pv = await api(`/api/followups/${id}/preview`).catch(fail); if (!pv) return;
  const m = modal({
    title: 'Enviar seguimiento',
    body: `<form class="stack" id="f">
      <div class="form-grid"><label class="field"><span>Plantilla</span><select id="tpl">${templates.map((t) => `<option value="${t.id}" ${t.id === pv.template_id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
      <label class="field"><span>Canal</span><select name="channel">${opt([['email', 'Email'], ['whatsapp', 'WhatsApp']], pv.channel)}</select></label></div>
      <label class="field"><span>Asunto (email)</span><input name="subject" value="${esc(pv.subject)}"></label>
      <label class="field"><span>Mensaje (puede editarlo)</span><textarea name="body" rows="9">${esc(pv.body)}</textarea></label></form>`,
    foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="send">Enviar</button>',
  });
  $('#tpl', m.root).onchange = async (e) => {
    const p = await api(`/api/followups/${id}/preview?template_id=${e.target.value}`);
    const f = $('#f', m.root); f.subject.value = p.subject || ''; f.body.value = p.body; f.channel.value = p.channel === 'whatsapp' ? 'whatsapp' : 'email';
  };
  $('#send', m.root).onclick = async () => {
    try {
      const r = await api(`/api/followups/${id}/send`, { body: formData($('#f', m.root)) });
      if (r.status === 'error') return toast('Error: ' + r.error, 'error');
      if (r.wa_link) window.open(r.wa_link, '_blank', 'noopener');
      toast(r.provider === 'whatsapp_business' ? 'Enviado por WhatsApp Business ✔' : 'Seguimiento enviado ✔'); m.close(); onDone?.();
    } catch (e) { fail(e); }
  };
}

// ================= Plantillas =================
async function viewTemplates(main) {
  const list = await api('/api/templates');
  main.innerHTML = `<div class="page">
    <div class="page-head"><div><h1>Plantillas de mensajes</h1><div class="muted">Variables: {cliente} {cliente_completo} {empresa} {fecha_compra} {productos} {total} {vendedor} {mi_empresa} {dias}</div></div>
      <div class="actions"><button class="btn primary" id="new">+ Nueva plantilla</button></div></div>
    <div class="grid g2">${list.map((t) => `<div class="card"><div class="row"><b class="grow">${esc(t.name)}</b><span class="badge ${t.channel === 'whatsapp' ? 'ok' : 'info'}">${esc(t.channel)}</span>${t.is_default ? '<span class="badge primary">Predeterminada</span>' : ''}</div>
      ${t.subject ? `<div class="small" style="margin-top:6px"><b>Asunto:</b> ${esc(t.subject)}</div>` : ''}<div class="small muted" style="white-space:pre-wrap;margin-top:6px">${esc(t.body)}</div>
      <div class="row" style="margin-top:10px"><button class="btn sm" data-edit="${t.id}">Editar</button><button class="btn sm danger" data-del="${t.id}">Eliminar</button></div></div>`).join('') || '<div class="empty card">Sin plantillas</div>'}</div></div>`;
  const form = (t = {}) => {
    const m = modal({
      title: t.id ? 'Editar plantilla' : 'Nueva plantilla',
      body: `<form class="form-grid" id="f"><label class="field"><span>Nombre</span><input name="name" value="${esc(t.name)}" required></label>
        <label class="field"><span>Canal</span><select name="channel">${opt([['email', 'Email'], ['whatsapp', 'WhatsApp']], t.channel)}</select></label>
        <label class="field full"><span>Asunto (email)</span><input name="subject" value="${esc(t.subject)}"></label>
        <label class="field full"><span>Mensaje</span><textarea name="body" rows="8" required>${esc(t.body)}</textarea></label>
        <label class="row full"><input type="checkbox" name="is_default" ${t.is_default ? 'checked' : ''}> Predeterminada para seguimientos de este canal</label></form>`,
      foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="save">Guardar</button>',
    });
    $('#save', m.root).onclick = async () => {
      const f = $('#f', m.root); if (!f.reportValidity()) return;
      try { await api(t.id ? `/api/templates/${t.id}` : '/api/templates', { method: t.id ? 'PUT' : 'POST', body: formData(f) }); m.close(); viewTemplates(main); } catch (e) { fail(e); }
    };
  };
  $('#new').onclick = () => form();
  main.onclick = async (e) => {
    const ed = e.target.closest('[data-edit]'); if (ed) form(list.find((t) => t.id === Number(ed.dataset.edit)));
    const dl = e.target.closest('[data-del]'); if (dl && await confirmDialog('¿Eliminar esta plantilla?', 'Eliminar')) { await api(`/api/templates/${dl.dataset.del}`, { method: 'DELETE' }).catch(fail); viewTemplates(main); }
  };
}

// ================= Configuración =================
async function viewSettings(main) {
  const [st, users, numbers, wacfg] = await Promise.all([api('/api/settings'), api('/api/users'), api('/api/wa/numbers'), api('/api/wa/config')]);
  S.users = users;
  const sellers = users.filter((u) => u.active);
  const webhookUrl = `${location.origin}/webhooks/whatsapp`;
  const admins = users.filter((u) => u.role === 'admin' && u.active).length;
  main.innerHTML = `<div class="page">
    <div class="page-head"><h1>Configuración</h1></div>
    <div class="tabs" id="st-tabs"><button data-t="wa" class="active">💬 WhatsApp Business</button><button data-t="users">👥 Usuarios</button><button data-t="gen">⚙️ General y seguimientos</button></div>

    <section data-p="wa">
      <div class="page-head" style="margin-bottom:10px"><div><h2 style="margin:0">Números conectados (${numbers.filter((n) => n.active).length} / ${esc(wacfg.max_numbers)})</h2>
        <div class="small muted">Cada número se asigna a una o varias vendedoras. Los administradores ven todos.</div></div>
        <div class="actions"><button class="btn" id="sim">Simular mensaje entrante</button><button class="btn primary" id="add-num">+ Conectar número</button></div></div>
      <div class="card flush table-wrap" style="margin-bottom:16px"><table><thead><tr><th>Número</th><th>Estado</th><th>Atendido por</th><th>Plantilla (+24 h)</th><th class="right">Chats abiertos</th><th></th></tr></thead><tbody>
        ${numbers.map((n) => `<tr><td><b>${esc(n.label)}</b><div class="small muted">${esc(n.phone_display)}${n.phone_number_id ? ' · ID ' + esc(n.phone_number_id) : ''}</div></td>
          <td>${!n.active ? '<span class="badge">Inactivo</span>' : n.connected ? '<span class="badge ok">● Conectado</span>' : '<span class="badge warn">Simulado (sin token)</span>'}</td>
          <td class="small">${n.user_ids.map((id) => esc(users.find((u) => u.id === id)?.name || '?')).join(', ') || '<span class="down">Nadie asignado</span>'}</td>
          <td class="small">${esc(n.template_name || '—')}</td><td class="right">${n.open_chats}</td>
          <td class="right"><button class="btn sm" data-num="${n.id}">Editar</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">Sin números conectados</td></tr>'}
      </tbody></table></div>
      <div class="grid g2">
        <div class="card stack"><h2>Conexión con Meta (webhook)</h2>
          <p class="small">En <b>developers.facebook.com → su App → WhatsApp → Configuración</b>, cargue:</p>
          <label class="field"><span>URL de devolución de llamada (debe ser HTTPS público)</span><code class="box">${esc(webhookUrl)}</code></label>
          <label class="field"><span>Token de verificación</span><code class="box">${esc(wacfg.verify_token)}</code></label>
          <p class="small muted">Suscriba el campo <b>messages</b>. Todos los números de la misma cuenta usan este mismo webhook.</p></div>
        <form class="card stack" id="wacfg"><h2>Seguridad y tiempos</h2>
          <label class="field"><span>App Secret de Meta (valida que los mensajes vienen de Meta) ${wacfg.app_secret_set ? '<span class="badge ok">configurado</span>' : '<span class="badge danger">sin configurar</span>'}</span><input name="app_secret" type="password" placeholder="${wacfg.app_secret_set ? '•••••••• (dejar vacío para mantener)' : 'Pegue el App Secret'}" autocomplete="off"></label>
          <label class="field"><span>Tiempo máximo de respuesta antes de alertar (minutos)</span><input name="sla_minutes" type="number" min="1" value="${esc(wacfg.sla_minutes)}"></label>
          <label class="field"><span>Versión Graph API</span><input name="graph_version" value="${esc(wacfg.graph_version)}"></label>
          <div><button class="btn primary">Guardar</button></div></form>
      </div>
    </section>

    <section data-p="users" hidden>
      <div class="page-head" style="margin-bottom:10px"><div><h2 style="margin:0">Usuarios</h2><div class="small muted">${admins} administrador(es) activos. Administradores y gerentes supervisan todos los chats y ventas.</div></div>
        <div class="actions"><button class="btn primary" id="add-user">+ Nuevo usuario</button></div></div>
      <div class="card flush table-wrap"><table><thead><tr><th>Nombre</th><th>Email</th><th>Rol</th><th>Estado</th><th></th></tr></thead><tbody>
        ${users.map((u) => `<tr><td><div class="row"><div class="avatar">${esc(initials(u.name))}</div><b>${esc(u.name)}</b></div></td><td>${esc(u.email)}</td>
          <td>${{ admin: '<span class="badge violet">Administrador</span>', gerente: '<span class="badge info">Gerente</span>', vendedor: '<span class="badge">Vendedor/a</span>' }[u.role]}</td>
          <td>${u.active ? '<span class="badge ok">Activo</span>' : '<span class="badge">Inactivo</span>'}</td>
          <td class="right"><button class="btn sm" data-user="${u.id}">Editar</button></td></tr>`).join('')}
      </tbody></table></div>
    </section>

    <section data-p="gen" hidden>
      <form class="card stack" id="gen" style="max-width:720px">
        <h2 style="margin:0">Marca</h2>
        <div class="form-grid">
          <label class="field"><span>Nombre de la empresa</span><input name="company_name" value="${esc(st.company_name)}" required></label>
          <label class="field"><span>Color principal</span><div class="row"><input type="color" name="brand_color" value="${esc(st.brand_color || '#0f766e')}" style="width:56px;padding:2px;height:36px"><span class="small muted">Se aplica a botones, menú y destacados</span></div></label>
          <label class="field full"><span>URL del logo (cuadrado, PNG/SVG)</span><input name="logo_url" value="${esc(st.logo_url)}" placeholder="https://miempresa.com/logo.png"></label>
        </div>
        <h2 style="margin:8px 0 0">Listas del negocio <span class="small muted" style="font-weight:400">(separadas por coma)</span></h2>
        <div class="form-grid">
          <label class="field full"><span>Segmentos de clientes</span><input name="segments" value="${esc(st.segments)}"></label>
          <label class="field full"><span>Fuentes de leads</span><input name="lead_sources" value="${esc(st.lead_sources)}"></label>
          <label class="field full"><span>Formas de pago</span><input name="payment_methods" value="${esc(st.payment_methods)}"></label>
        </div>
        <h2 style="margin:8px 0 0">Seguimientos y reglas</h2>
        <div class="form-grid">
          <label class="field"><span>Moneda (código ISO)</span><input name="currency" value="${esc(st.currency)}" maxlength="3" placeholder="USD, PYG, ARS…"></label>
          <label class="field"><span>Días después de la compra para el seguimiento</span><input name="followup_days" type="number" min="1" value="${esc(st.followup_days)}"></label>
          <label class="field"><span>Ventana extra para compras atrasadas (días)</span><input name="followup_lookback_days" type="number" min="1" value="${esc(st.followup_lookback_days)}"></label>
          <label class="field"><span>Compras mínimas para "comprador fijo"</span><input name="fixed_min_purchases" type="number" min="1" value="${esc(st.fixed_min_purchases)}"></label>
          <label class="field"><span>…dentro de los últimos (días)</span><input name="fixed_window_days" type="number" min="1" value="${esc(st.fixed_window_days)}"></label>
          <label class="field"><span>Envío de emails</span><select name="message_provider">${opt([['simulado', 'Simulado (solo registrar)'], ['webhook', 'Webhook (Zapier, Make, n8n, SendGrid…)']], st.message_provider)}</select></label>
          <label class="field"><span>URL del webhook de emails</span><input name="webhook_url" value="${esc(st.webhook_url)}" placeholder="https://hooks.zapier.com/…"></label>
        </div>
        <p class="small muted" style="margin:0">Los mensajes por WhatsApp salen por WhatsApp Business cuando hay números conectados; los emails usan el proveedor elegido.</p>
        <div><button class="btn primary">Guardar</button></div></form>
    </section></div>`;

  $('#st-tabs').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; $$('#st-tabs button').forEach((x) => x.classList.toggle('active', x === b)); $$('[data-p]', main).forEach((p) => (p.hidden = p.dataset.p !== b.dataset.t)); };
  $('#gen').onsubmit = async (e) => { e.preventDefault(); try { const r = await api('/api/settings', { method: 'PUT', body: formData(e.target) }); Object.assign(S.settings, r); applyBranding(); $('#app').innerHTML = ''; await route(); $('[data-t=gen]')?.click(); toast('Configuración guardada'); } catch (err) { fail(err); } };
  $('#wacfg').onsubmit = async (e) => { e.preventDefault(); try { await api('/api/wa/config', { method: 'PUT', body: formData(e.target) }); toast('Guardado'); viewSettings(main); } catch (err) { fail(err); } };

  const numberForm = (n = { active: 1, user_ids: [], template_lang: 'es' }) => {
    const m = modal({
      title: n.id ? `Editar ${esc(n.label)}` : 'Conectar número de WhatsApp Business',
      body: `<form class="form-grid" id="f">
        <label class="field"><span>Nombre interno *</span><input name="label" value="${esc(n.label)}" placeholder="Ventas Carla" required></label>
        <label class="field"><span>Número visible *</span><input name="phone_display" value="${esc(n.phone_display)}" placeholder="+595 981 000 000" required></label>
        <label class="field"><span>Phone Number ID (Meta)</span><input name="phone_number_id" value="${esc(n.phone_number_id)}" placeholder="1234567890"></label>
        <label class="field"><span>Token de acceso permanente ${n.connected ? '<span class="badge ok">guardado</span>' : ''}</span><input name="access_token" type="password" autocomplete="off" placeholder="${n.connected ? 'Dejar vacío para mantener' : 'EAAG…'}"></label>
        <label class="field"><span>Plantilla aprobada para +24 h</span><input name="template_name" value="${esc(n.template_name)}" placeholder="seguimiento_cliente"></label>
        <label class="field"><span>Idioma de la plantilla</span><input name="template_lang" value="${esc(n.template_lang || 'es')}"></label>
        <div class="field full"><span class="small muted" style="display:block;margin-bottom:6px">Atendido por</span><div class="row">${sellers.map((u) => `<label class="badge" style="cursor:pointer;padding:5px 10px"><input type="checkbox" name="u" value="${u.id}" ${n.user_ids.includes(u.id) ? 'checked' : ''}> ${esc(u.name)}</label>`).join('')}</div></div>
        <label class="row full"><input type="checkbox" name="active" ${n.active ? 'checked' : ''}> Número activo</label>
        <p class="small muted full" style="margin:0">Sin Phone Number ID y token, el número funciona en modo simulado (para capacitar al equipo). Los datos se obtienen en Meta Business → WhatsApp → Configuración de la API.</p></form>`,
      foot: `${n.connected ? '<button class="btn danger" id="clear">Desconectar token</button>' : ''}<button class="btn" data-close>Cancelar</button><button class="btn primary" id="save">Guardar</button>`,
    });
    const save = async (extra = {}) => {
      const f = $('#f', m.root); if (!f.reportValidity()) return;
      const d = formData(f); delete d.u;
      d.user_ids = $$('[name=u]:checked', m.root).map((x) => Number(x.value));
      try { await api(n.id ? `/api/wa/numbers/${n.id}` : '/api/wa/numbers', { method: n.id ? 'PUT' : 'POST', body: { ...d, ...extra } }); m.close(); toast('Número guardado'); viewSettings(main); } catch (e) { fail(e); }
    };
    $('#save', m.root).onclick = () => save();
    $('#clear', m.root)?.addEventListener('click', () => save({ clear_token: true }));
  };
  $('#add-num').onclick = () => numberForm();
  $('#sim').onclick = () => {
    if (!numbers.length) return toast('Primero conecte un número', 'error');
    const m = modal({
      title: 'Simular mensaje entrante', body: `<form class="form-grid" id="f"><p class="small muted full" style="margin:0">Sirve para probar el flujo y capacitar al equipo sin conectar Meta.</p>
        <label class="field full"><span>Llega al número</span><select name="number_id">${numbers.map((n) => `<option value="${n.id}">${esc(n.label)} · ${esc(n.phone_display)}</option>`).join('')}</select></label>
        <label class="field"><span>Teléfono del cliente</span><input name="phone" value="595981${Math.floor(100000 + Math.random() * 899999)}"></label>
        <label class="field"><span>Nombre</span><input name="name" value="Cliente de prueba"></label>
        <label class="field full"><span>Mensaje</span><textarea name="body">Hola, quisiera hacer un pedido</textarea></label></form>`,
      foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="ok">Simular</button>',
    });
    $('#ok', m.root).onclick = async () => { try { const r = await api('/api/wa/simulate-inbound', { body: formData($('#f', m.root)) }); m.close(); toast('Mensaje recibido'); location.hash = `#/chats/${r.id}`; } catch (e) { fail(e); } };
  };

  const userForm = (u = { role: 'vendedor', active: 1 }) => {
    const m = modal({
      title: u.id ? 'Editar usuario' : 'Nuevo usuario',
      body: `<form class="form-grid" id="f"><label class="field"><span>Nombre</span><input name="name" value="${esc(u.name)}" required></label>
        <label class="field"><span>Email</span><input name="email" type="email" value="${esc(u.email)}" required></label>
        <label class="field"><span>Rol</span><select name="role">${opt([['vendedor', 'Vendedor/a — ve sus chats, leads y ventas'], ['gerente', 'Gerente — supervisa todo'], ['admin', 'Administrador — supervisa y configura']], u.role)}</select></label>
        <label class="field"><span>${u.id ? 'Nueva contraseña (opcional)' : 'Contraseña (mín. 8)'}</span><input name="password" type="password" autocomplete="new-password" ${u.id ? '' : 'required minlength="8"'}></label>
        ${u.id ? `<label class="row full"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Usuario activo</label>` : ''}</form>`,
      foot: '<button class="btn" data-close>Cancelar</button><button class="btn primary" id="save">Guardar</button>',
    });
    $('#save', m.root).onclick = async () => {
      const f = $('#f', m.root); if (!f.reportValidity()) return;
      try { await api(u.id ? `/api/users/${u.id}` : '/api/users', { method: u.id ? 'PUT' : 'POST', body: formData(f) }); m.close(); toast('Usuario guardado'); S.users = await api('/api/users'); viewSettings(main).then(() => $('[data-t=users]').click()); } catch (e) { fail(e); }
    };
  };
  $('#add-user').onclick = () => userForm();
  main.addEventListener('click', (e) => {
    const nb = e.target.closest('[data-num]'); if (nb) numberForm(numbers.find((n) => n.id === Number(nb.dataset.num)));
    const ub = e.target.closest('[data-user]'); if (ub) userForm(users.find((u) => u.id === Number(ub.dataset.user)));
  });
}

// ================= Auditoría =================
async function viewAudit(main) {
  const rows = await api('/api/audit');
  const label = { login: 'Inició sesión', crear: 'Creó', editar: 'Editó', eliminar: 'Eliminó', convertir: 'Convirtió', importar: 'Importó', enviar_mensaje: 'Envió mensaje', omitir: 'Omitió', reasignar: 'Reasignó', intervencion_supervisor: '🛡️ Intervino en chat', generar_seguimientos: 'Generó seguimientos' };
  main.innerHTML = `<div class="page"><div class="page-head"><h1>Auditoría</h1><div class="muted">Últimas 300 acciones</div></div>
    <div class="card flush table-wrap"><table><thead><tr><th>Fecha</th><th>Usuario</th><th>Acción</th><th>Entidad</th><th>Detalle</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td class="nowrap small">${dateTime(r.created_at)}</td><td>${esc(r.user_name || '—')}</td><td>${esc(label[r.action] || r.action)}</td>
      <td class="small">${esc(r.entity || '')} ${r.entity_id ? '#' + r.entity_id : ''}</td><td class="small muted">${esc(r.details || '')}</td></tr>`).join('')}</tbody></table></div></div>`;
}

window.download = download;
boot();
