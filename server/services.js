'use strict';
const { db, getSettings, audit } = require('./db');

// ---------- Fechas ----------
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(isoDate, days) {
  const d = new Date(isoDate + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------- Clasificación de leads ----------
const STATUS_POINTS = { nuevo: 0, contactado: 10, calificado: 20, propuesta: 30, negociacion: 35, ganado: 40, perdido: 0 };
const TEMP_POINTS = { frio: 0, tibio: 15, caliente: 30 };
const SOURCE_POINTS = { referido: 10, 'cliente existente': 10, web: 5, evento: 5, 'redes sociales': 3 };

/** Puntaje 0-100 que combina temperatura, etapa, valor potencial, fuente y calidad de datos. */
function scoreLead(lead) {
  if (lead.status === 'perdido') return 0;
  let s = 0;
  s += TEMP_POINTS[lead.temperature] ?? 0;
  s += STATUS_POINTS[lead.status] ?? 0;
  const v = Number(lead.estimated_value) || 0;
  s += v >= 50000 ? 15 : v >= 10000 ? 10 : v >= 1000 ? 5 : 0;
  s += SOURCE_POINTS[String(lead.source || '').toLowerCase()] ?? 0;
  if (lead.email) s += 3;
  if (lead.phone) s += 2;
  return Math.max(0, Math.min(100, s));
}

/** Clase A/B/C según puntaje (A = prioridad máxima). */
function leadGrade(score) {
  return score >= 65 ? 'A' : score >= 35 ? 'B' : 'C';
}

// ---------- Compradores fijos ----------
/**
 * Estadísticas de compra por cliente y bandera de "comprador fijo":
 * marcado manualmente, o con >= N compras en la ventana configurada.
 */
function clientStatsQuery(whereSql = '', params = []) {
  const st = getSettings();
  const minPurchases = Number(st.fixed_min_purchases) || 3;
  const windowStart = addDays(today(), -(Number(st.fixed_window_days) || 180));
  const rows = db.prepare(`
    SELECT c.*, u.name AS owner_name,
      COUNT(s.id) AS purchases,
      COALESCE(SUM(s.total), 0) AS total_spent,
      MAX(s.date) AS last_purchase,
      MIN(s.date) AS first_purchase,
      SUM(CASE WHEN s.date >= ? THEN 1 ELSE 0 END) AS purchases_in_window
    FROM clients c
    LEFT JOIN users u ON u.id = c.owner_id
    LEFT JOIN sales s ON s.client_id = c.id AND s.status != 'anulada'
    ${whereSql}
    GROUP BY c.id
    ORDER BY c.name COLLATE NOCASE`).all(windowStart, ...params);
  return rows.map((r) => enrichClient(r, minPurchases));
}

function enrichClient(r, minPurchases) {
  const purchases = Number(r.purchases) || 0;
  let avgDays = null;
  if (purchases > 1 && r.first_purchase && r.last_purchase) {
    const span = (new Date(r.last_purchase) - new Date(r.first_purchase)) / 864e5;
    avgDays = Math.round(span / (purchases - 1));
  }
  const autoFixed = (Number(r.purchases_in_window) || 0) >= minPurchases;
  return {
    ...r,
    purchases,
    total_spent: Number(r.total_spent) || 0,
    avg_ticket: purchases ? (Number(r.total_spent) || 0) / purchases : 0,
    avg_days_between: avgDays,
    next_expected: avgDays && r.last_purchase ? addDays(r.last_purchase, avgDays) : null,
    is_fixed_buyer: !!r.is_fixed || autoFixed,
    fixed_reason: r.is_fixed ? 'manual' : autoFixed ? 'automatico' : null,
  };
}

// ---------- Seguimientos post-compra ----------
/**
 * Crea un seguimiento "pendiente" para la ÚLTIMA compra de cada cliente cuando ya pasaron
 * `followup_days` días y el cliente no volvió a comprar. Solo mira compras recientes
 * (followup_days + followup_lookback_days) para no generar avalanchas de compras viejas.
 */
function generateFollowups() {
  const st = getSettings();
  const days = Number(st.followup_days) || 30;
  const lookback = Number(st.followup_lookback_days) || 30;
  const cutoff = addDays(today(), -days);
  const oldest = addDays(today(), -(days + lookback));
  const candidates = db.prepare(`
    SELECT s.id AS sale_id, s.client_id, s.date
    FROM sales s
    JOIN clients c ON c.id = s.client_id
    WHERE s.status != 'anulada' AND c.followup_opt_out = 0
      AND s.date <= ? AND s.date >= ?
      AND s.date = (SELECT MAX(s2.date) FROM sales s2 WHERE s2.client_id = s.client_id AND s2.status != 'anulada')
      AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.sale_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.client_id = s.client_id AND f.status = 'pendiente')`)
    .all(cutoff, oldest);
  const ins = db.prepare('INSERT OR IGNORE INTO followups (client_id, sale_id, due_date) VALUES (?, ?, ?)');
  let created = 0;
  const seenClients = new Set();
  for (const c of candidates) {
    if (seenClients.has(c.client_id)) continue; // varias ventas el mismo día: un solo seguimiento
    seenClients.add(c.client_id);
    created += Number(ins.run(c.client_id, c.sale_id, addDays(c.date, days)).changes);
  }
  // Si el cliente volvió a comprar, los seguimientos pendientes de compras anteriores ya no aplican.
  db.prepare(`
    UPDATE followups SET status = 'omitido'
    WHERE status = 'pendiente' AND sale_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM sales s2 JOIN sales s1 ON s1.id = followups.sale_id
      WHERE s2.client_id = followups.client_id AND s2.status != 'anulada' AND s2.date > s1.date)`).run();
  return created;
}

function fmtMoney(n, currency) {
  try {
    return new Intl.NumberFormat('es', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 0 }).format(n || 0);
  } catch {
    return `${currency || ''} ${Math.round(n || 0)}`;
  }
}
function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

/** Variables disponibles en plantillas: {cliente} {empresa} {fecha_compra} {productos} {total} {vendedor} {mi_empresa} {dias} */
function templateContext(clientId, saleId) {
  const st = getSettings();
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  const sale = saleId
    ? db.prepare('SELECT s.*, u.name AS seller_name FROM sales s LEFT JOIN users u ON u.id = s.seller_id WHERE s.id = ?').get(saleId)
    : db.prepare(`SELECT s.*, u.name AS seller_name FROM sales s LEFT JOIN users u ON u.id = s.seller_id
                  WHERE s.client_id = ? AND s.status != 'anulada' ORDER BY s.date DESC, s.id DESC LIMIT 1`).get(clientId);
  const items = sale ? db.prepare('SELECT product FROM sale_items WHERE sale_id = ?').all(sale.id) : [];
  const daysSince = sale ? Math.round((new Date(today()) - new Date(sale.date)) / 864e5) : '';
  return {
    cliente: client?.name?.split(' ')[0] || client?.name || '',
    cliente_completo: client?.name || '',
    empresa: client?.company || '',
    fecha_compra: sale ? fmtDate(sale.date) : '',
    productos: items.map((i) => i.product).join(', '),
    total: sale ? fmtMoney(sale.total, st.currency) : '',
    vendedor: sale?.seller_name || '',
    mi_empresa: st.company_name || '',
    dias: String(daysSince),
  };
}

function renderTemplate(text, ctx) {
  return String(text || '').replace(/\{(\w+)\}/g, (m, k) => (k in ctx ? ctx[k] : m));
}

function waLink(phone, body) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits ? `https://wa.me/${digits}?text=${encodeURIComponent(body)}` : null;
}

function mailtoLink(email, subject, body) {
  if (!email) return null;
  const q = [subject ? `subject=${encodeURIComponent(subject)}` : '', `body=${encodeURIComponent(body)}`].filter(Boolean).join('&');
  return `mailto:${encodeURIComponent(email).replace(/%40/g, '@')}?${q}`;
}

/**
 * Envía un mensaje al cliente. Nunca marca como enviado algo que no salió de verdad:
 *  - WhatsApp con el número conectado a Meta  → se envía por WhatsApp Business.
 *  - Webhook configurado (Zapier, Make, n8n…) → se envía por el webhook.
 *  - En cualquier otro caso (número sin conectar, email en modo simulado) → modo "a mano":
 *    se devuelve un enlace (wa.me / mailto) con el mensaje listo y queda pendiente
 *    hasta que la persona confirma que lo envió (confirmManualMessage).
 */
async function sendMessage({ clientId, followupId, channel, subject, body, userId }) {
  const st = getSettings();
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  if (!client) throw Object.assign(new Error('Cliente no encontrado'), { status: 404 });
  const recipient = channel === 'email' ? client.email : client.phone;
  if (!recipient) {
    throw Object.assign(new Error(`El cliente no tiene ${channel === 'email' ? 'email' : 'teléfono'} cargado`), { status: 400 });
  }
  const wa = require('./whatsapp');
  let provider;
  if (channel === 'whatsapp' && wa.hasActiveNumbers()) provider = wa.clientWhatsAppConnected(clientId) ? 'whatsapp_business' : 'manual';
  else provider = st.message_provider === 'webhook' ? 'webhook' : 'manual';
  const viaWhatsApp = provider === 'whatsapp_business';
  let status = provider === 'manual' ? 'manual' : 'enviado';
  let error = null;
  let manualLink = null;
  if (provider === 'manual') {
    manualLink = channel === 'email' ? mailtoLink(client.email, subject, body) : channel === 'sms' ? `sms:${String(client.phone).replace(/[^\d+]/g, '')}` : waLink(client.phone, body);
  } else if (viaWhatsApp) {
    const user = userId ? db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId) : null;
    const r = await wa.sendToClient(clientId, body, user);
    if (r?.status === 'fallido') { status = 'error'; error = r.error; }
  } else if (provider === 'webhook') {
    if (!st.webhook_url) throw Object.assign(new Error('Configure la URL del webhook en Configuración'), { status: 400 });
    try {
      const res = await fetch(st.webhook_url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel, to: recipient, subject, body, client: { id: client.id, name: client.name, company: client.company } }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`Webhook respondió ${res.status}`);
    } catch (e) {
      status = 'error';
      error = e.message;
    }
  }
  const info = db.prepare(`INSERT INTO messages (client_id, followup_id, channel, recipient, subject, body, status, provider, error, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(clientId, followupId ?? null, channel, recipient, subject ?? null, body, status, provider, error, userId ?? null);
  if (status === 'enviado') {
    if (followupId) {
      db.prepare("UPDATE followups SET status = 'enviado', channel = ?, sent_at = datetime('now'), sent_by = ? WHERE id = ?")
        .run(channel, userId ?? null, followupId);
    }
    db.prepare("INSERT INTO activities (entity_type, entity_id, user_id, type, content) VALUES ('client', ?, ?, 'mensaje', ?)")
      .run(clientId, userId ?? null, `Mensaje por ${channel}${subject ? ` — ${subject}` : ''}`);
    audit(userId, 'enviar_mensaje', 'client', clientId, { channel, followupId });
  }
  return {
    id: Number(info.lastInsertRowid),
    status,
    error,
    provider,
    channel,
    manual_link: manualLink,
    client_name: client.company || client.name,
  };
}

/** La persona confirma que envió a mano un mensaje preparado: recién ahí cuenta como enviado. */
function confirmManualMessage(messageId, userId) {
  const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId);
  if (!m) throw Object.assign(new Error('Mensaje no encontrado'), { status: 404 });
  if (m.status !== 'manual') throw Object.assign(new Error('Este mensaje ya fue confirmado'), { status: 400 });
  db.prepare("UPDATE messages SET status = 'enviado_manual' WHERE id = ?").run(m.id);
  if (m.followup_id) {
    db.prepare("UPDATE followups SET status = 'enviado', channel = ?, sent_at = datetime('now'), sent_by = ? WHERE id = ? AND status = 'pendiente'")
      .run(`${m.channel} (a mano)`, userId ?? null, m.followup_id);
  }
  db.prepare("INSERT INTO activities (entity_type, entity_id, user_id, type, content) VALUES ('client', ?, ?, 'mensaje', ?)")
    .run(m.client_id, userId ?? null, `Mensaje por ${m.channel} (enviado a mano)${m.subject ? ` — ${m.subject}` : ''}`);
  audit(userId, 'enviar_mensaje_manual', 'client', m.client_id, { channel: m.channel, followupId: m.followup_id });
  return { ok: true };
}

// ---------- CSV ----------
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  const src = String(text).replace(/^﻿/, '');
  const delim = (src.split('\n')[0].match(/;/g) || []).length > (src.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, '_'));
  return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()])));
}

function toCSV(rows, columns) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [columns.map((c) => esc(c.label)).join(','), ...rows.map((r) => columns.map((c) => esc(r[c.key])).join(','))].join('\n');
}

module.exports = {
  today, addDays, scoreLead, leadGrade, clientStatsQuery, generateFollowups,
  templateContext, renderTemplate, sendMessage, confirmManualMessage, waLink, parseCSV, toCSV, fmtMoney,
};
