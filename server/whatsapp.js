'use strict';
/**
 * Integración con WhatsApp Business Cloud API (Meta) para varios números.
 *
 * - Cada número conectado = un "phone_number_id" de Meta + su token de acceso.
 * - Mensajes entrantes llegan por webhook (/webhooks/whatsapp) y se agrupan en conversaciones.
 * - Las vendedoras ven las conversaciones de sus números; supervisores (admin/gerente) ven y responden todas.
 * - Un número sin token funciona en "modo simulado" (para probar el CRM sin Meta).
 */
const crypto = require('node:crypto');
const { db, getSettings, audit, onSchema } = require('./db');

onSchema((db) => {
db.exec(`
CREATE TABLE IF NOT EXISTS wa_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  phone_display TEXT NOT NULL,
  phone_number_id TEXT UNIQUE,
  access_token TEXT,
  template_name TEXT,
  template_lang TEXT DEFAULT 'es',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS wa_number_users (
  number_id INTEGER NOT NULL REFERENCES wa_numbers(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (number_id, user_id)
);
CREATE TABLE IF NOT EXISTS wa_conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number_id INTEGER NOT NULL REFERENCES wa_numbers(id) ON DELETE CASCADE,
  contact_phone TEXT NOT NULL,
  contact_name TEXT,
  client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'abierta' CHECK (status IN ('abierta','cerrada')),
  awaiting_reply INTEGER NOT NULL DEFAULT 0,
  waiting_since TEXT,
  unread INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT,
  last_message_preview TEXT,
  last_inbound_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (number_id, contact_phone)
);
CREATE INDEX IF NOT EXISTS idx_wa_conv_assigned ON wa_conversations(assigned_user_id, last_message_at);
CREATE TABLE IF NOT EXISTS wa_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  body TEXT NOT NULL,
  wa_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'enviado',
  error TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_supervisor INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wa_msg_conv ON wa_messages(conversation_id, id);
CREATE INDEX IF NOT EXISTS idx_wa_msg_waid ON wa_messages(wa_message_id);
CREATE TABLE IF NOT EXISTS wa_response_times (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  seconds INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// Columnas agregadas después (WhatsApp Web por QR). Se agregan solas a bases existentes.
const addColumn = (table, col, def) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
};
addColumn('wa_numbers', 'connection_type', "TEXT NOT NULL DEFAULT 'api'");
addColumn('wa_numbers', 'web_status', "TEXT NOT NULL DEFAULT 'disconnected'");
addColumn('wa_numbers', 'web_phone', 'TEXT');
addColumn('wa_numbers', 'web_error', 'TEXT');
addColumn('wa_conversations', 'contact_jid', 'TEXT');
addColumn('wa_messages', 'from_phone', 'INTEGER NOT NULL DEFAULT 0');
for (const [k, v] of Object.entries({ wa_verify_token: crypto.randomBytes(12).toString('hex'), wa_app_secret: '', wa_graph_version: 'v21.0', wa_sla_minutes: '30', wa_max_numbers: '10' })) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(k, v);
}
});

const err = (status, message) => Object.assign(new Error(message), { status });
const digits = (p) => String(p || '').replace(/\D/g, '');
const isSupervisor = (u) => u && (u.role === 'admin' || u.role === 'gerente');

function findClientByPhone(phone) {
  const tail = digits(phone).slice(-9);
  if (tail.length < 6) return null;
  return db.prepare("SELECT id, name, owner_id FROM clients WHERE replace(replace(replace(replace(phone,' ',''),'+',''),'-',''),'(','') LIKE ? LIMIT 1")
    .get(`%${tail}`) || null;
}

/** Elige vendedora: dueña del cliente si atiende ese número; si no, la de menos chats abiertos en ese número. */
function pickAssignee(numberId, client) {
  const users = db.prepare(`SELECT u.id FROM wa_number_users nu JOIN users u ON u.id = nu.user_id WHERE nu.number_id = ? AND u.active = 1`).all(numberId).map((r) => r.id);
  if (!users.length) return client?.owner_id ?? null;
  if (client?.owner_id && users.includes(client.owner_id)) return client.owner_id;
  const load = db.prepare("SELECT COUNT(*) n FROM wa_conversations WHERE assigned_user_id = ? AND status = 'abierta'");
  return users.map((id) => ({ id, n: load.get(id).n })).sort((a, b) => a.n - b.n)[0].id;
}

function getOrCreateConversation(numberId, phone, name, jid) {
  const p = digits(phone);
  let conv = db.prepare('SELECT * FROM wa_conversations WHERE number_id = ? AND contact_phone = ?').get(numberId, p);
  if (conv) {
    if (name && !conv.contact_name) db.prepare('UPDATE wa_conversations SET contact_name = ? WHERE id = ?').run(name, conv.id);
    if (jid && conv.contact_jid !== jid) db.prepare('UPDATE wa_conversations SET contact_jid = ? WHERE id = ?').run(jid, conv.id);
    return conv;
  }
  const client = findClientByPhone(p);
  const id = Number(db.prepare('INSERT INTO wa_conversations (number_id, contact_phone, contact_name, client_id, assigned_user_id, contact_jid) VALUES (?, ?, ?, ?, ?, ?)')
    .run(numberId, p, name || client?.name || null, client?.id ?? null, pickAssignee(numberId, client), jid || null).lastInsertRowid);
  return db.prepare('SELECT * FROM wa_conversations WHERE id = ?').get(id);
}

/** Mensaje que la vendedora envió desde su celular (WhatsApp Web vinculado): se muestra en el CRM y cuenta como respuesta. */
function recordOutboundEcho(conv, body, waMessageId) {
  if (waMessageId && db.prepare('SELECT 1 FROM wa_messages WHERE wa_message_id = ?').get(waMessageId)) return; // enviado desde el CRM
  db.prepare("INSERT INTO wa_messages (conversation_id, direction, body, wa_message_id, status, user_id, from_phone) VALUES (?, 'out', ?, ?, 'enviado', NULL, 1)")
    .run(conv.id, body, waMessageId ?? null);
  const fresh = db.prepare('SELECT * FROM wa_conversations WHERE id = ?').get(conv.id);
  if (fresh.awaiting_reply && fresh.waiting_since) {
    const secs = Math.max(0, Math.round((Date.now() - new Date(fresh.waiting_since + 'Z').getTime()) / 1000));
    db.prepare('INSERT INTO wa_response_times (conversation_id, user_id, seconds) VALUES (?, ?, ?)').run(conv.id, fresh.assigned_user_id ?? null, secs);
  }
  db.prepare(`UPDATE wa_conversations SET awaiting_reply = 0, waiting_since = NULL, unread = 0, last_message_at = datetime('now'), last_message_preview = ? WHERE id = ?`)
    .run(body.slice(0, 140), conv.id);
}

function recordInbound(conv, body, waMessageId) {
  if (waMessageId && db.prepare('SELECT 1 FROM wa_messages WHERE wa_message_id = ?').get(waMessageId)) return; // reintento de Meta
  db.prepare("INSERT INTO wa_messages (conversation_id, direction, body, wa_message_id, status) VALUES (?, 'in', ?, ?, 'recibido')")
    .run(conv.id, body, waMessageId ?? null);
  db.prepare(`UPDATE wa_conversations SET unread = unread + 1, status = 'abierta', last_message_at = datetime('now'),
      last_inbound_at = datetime('now'), last_message_preview = ?, awaiting_reply = 1,
      waiting_since = CASE WHEN awaiting_reply = 1 THEN waiting_since ELSE datetime('now') END WHERE id = ?`)
    .run(body.slice(0, 140), conv.id);
}

function messageText(m) {
  switch (m.type) {
    case 'text': return m.text?.body || '';
    case 'button': return m.button?.text || '[botón]';
    case 'interactive': return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '[respuesta interactiva]';
    case 'image': return `📷 Imagen${m.image?.caption ? ': ' + m.image.caption : ''}`;
    case 'document': return `📎 Documento${m.document?.filename ? ': ' + m.document.filename : ''}`;
    case 'audio': return '🎤 Audio';
    case 'video': return '🎬 Video';
    case 'location': return `📍 Ubicación (${m.location?.latitude}, ${m.location?.longitude})`;
    case 'sticker': return '[sticker]';
    default: return `[${m.type || 'mensaje'}]`;
  }
}

const STATUS_MAP = { sent: 'enviado', delivered: 'entregado', read: 'leido', failed: 'fallido' };

/** Procesa el payload del webhook de Meta (mensajes entrantes y estados de entrega). */
function handleWebhook(payload) {
  let received = 0;
  for (const entry of payload?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      const number = db.prepare('SELECT * FROM wa_numbers WHERE phone_number_id = ? AND active = 1').get(String(v.metadata?.phone_number_id || ''));
      if (!number) continue;
      const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
      for (const m of v.messages || []) {
        const conv = getOrCreateConversation(number.id, m.from, names[m.from]);
        recordInbound(conv, messageText(m), m.id);
        received++;
      }
      for (const s of v.statuses || []) {
        const st = STATUS_MAP[s.status];
        if (!st) continue;
        db.prepare('UPDATE wa_messages SET status = ?, error = ? WHERE wa_message_id = ?')
          .run(st, s.errors?.[0]?.title || s.errors?.[0]?.message || null, s.id);
      }
    }
  }
  return received;
}

function verifySignature(rawBody, header) {
  const secret = getSettings().wa_app_secret;
  if (!secret) return true; // sin app secret configurado no se valida (solo para pruebas)
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(String(header || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function graphSend(number, payload) {
  const st = getSettings();
  const res = await fetch(`https://graph.facebook.com/${st.wa_graph_version || 'v21.0'}/${number.phone_number_id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${number.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `WhatsApp respondió ${res.status}`);
  return data?.messages?.[0]?.id || null;
}

/**
 * Envía un mensaje de texto en una conversación.
 * Regla de Meta: fuera de las 24 h desde el último mensaje del cliente solo se pueden enviar plantillas aprobadas;
 * en ese caso se usa la plantilla configurada en el número (variable {{1}} = nombre del cliente).
 */
async function sendInConversation(convId, body, user) {
  const conv = db.prepare('SELECT * FROM wa_conversations WHERE id = ?').get(convId);
  if (!conv) throw err(404, 'Conversación no encontrada');
  const number = db.prepare('SELECT * FROM wa_numbers WHERE id = ?').get(conv.number_id);
  if (!number?.active) throw err(400, 'El número de WhatsApp de esta conversación está desactivado');
  const text = String(body || '').trim();
  if (!text) throw err(400, 'Escriba un mensaje');

  const windowOpen = conv.last_inbound_at && Date.now() - new Date(conv.last_inbound_at + 'Z').getTime() < 24 * 3600e3;
  let status = 'simulado';
  let waId = null;
  let error = null;
  let stored = text;
  if (number.connection_type === 'web') {
    // WhatsApp Web: sale por el celular vinculado (sin regla de 24 h ni plantillas).
    try {
      waId = await require('./wa_web').send(number.id, conv.contact_jid || conv.contact_phone, text);
      status = 'enviado';
    } catch (e) {
      status = 'fallido';
      error = e.message;
    }
  } else if (number.access_token && number.phone_number_id) {
    try {
      if (windowOpen) {
        waId = await graphSend(number, { to: conv.contact_phone, type: 'text', text: { body: text, preview_url: true } });
      } else {
        if (!number.template_name) {
          throw new Error('Pasaron más de 24 h desde el último mensaje del cliente: WhatsApp exige una plantilla aprobada. Configure la plantilla del número en Configuración > WhatsApp.');
        }
        const first = (conv.contact_name || '').split(' ')[0] || 'cliente';
        waId = await graphSend(number, {
          to: conv.contact_phone, type: 'template',
          template: { name: number.template_name, language: { code: number.template_lang || 'es' }, components: [{ type: 'body', parameters: [{ type: 'text', text: first }] }] },
        });
        stored = `[Plantilla ${number.template_name}] ${text}`;
      }
      status = 'enviado';
    } catch (e) {
      status = 'fallido';
      error = e.message;
    }
  }
  const supervisorIntervention = isSupervisor(user) && conv.assigned_user_id && conv.assigned_user_id !== user.id ? 1 : 0;
  const msgId = Number(db.prepare(`INSERT INTO wa_messages (conversation_id, direction, body, wa_message_id, status, error, user_id, is_supervisor)
    VALUES (?, 'out', ?, ?, ?, ?, ?, ?)`).run(conv.id, stored, waId, status, error, user?.id ?? null, supervisorIntervention).lastInsertRowid);
  if (status !== 'fallido') {
    if (conv.awaiting_reply && conv.waiting_since) {
      const secs = Math.max(0, Math.round((Date.now() - new Date(conv.waiting_since + 'Z').getTime()) / 1000));
      db.prepare('INSERT INTO wa_response_times (conversation_id, user_id, seconds) VALUES (?, ?, ?)').run(conv.id, user?.id ?? null, secs);
    }
    db.prepare(`UPDATE wa_conversations SET awaiting_reply = 0, waiting_since = NULL, last_message_at = datetime('now'), last_message_preview = ?,
      assigned_user_id = COALESCE(assigned_user_id, ?) WHERE id = ?`).run(stored.slice(0, 140), user?.id ?? null, conv.id);
  }
  if (supervisorIntervention) audit(user.id, 'intervencion_supervisor', 'wa_conversation', conv.id);
  return { id: msgId, status, error };
}

/** Un número está conectado a Meta cuando tiene Phone Number ID y token: solo así los mensajes salen de verdad. */
const isConnected = (n) => !!(n && n.active && (n.connection_type === 'web' ? n.web_status === 'connected' : n.access_token && n.phone_number_id));

/** Qué número usaría un cliente: el de su conversación más reciente, el de su vendedora o el primero activo. */
function resolveClientTarget(client) {
  const p = digits(client.phone);
  const conv = db.prepare(`SELECT c.* FROM wa_conversations c JOIN wa_numbers n ON n.id = c.number_id AND n.active = 1
    WHERE c.contact_phone = ? ORDER BY c.last_message_at DESC LIMIT 1`).get(p);
  const number = conv
    ? db.prepare('SELECT * FROM wa_numbers WHERE id = ?').get(conv.number_id)
    : (client.owner_id && db.prepare(`SELECT n.* FROM wa_numbers n JOIN wa_number_users nu ON nu.number_id = n.id
        WHERE nu.user_id = ? AND n.active = 1 LIMIT 1`).get(client.owner_id))
      || db.prepare('SELECT * FROM wa_numbers WHERE active = 1 ORDER BY id LIMIT 1').get();
  return { conv, number, phone: p };
}

/** ¿Un mensaje a este cliente saldría de verdad por WhatsApp Business? */
function clientWhatsAppConnected(clientId) {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  if (!client?.phone) return false;
  return isConnected(resolveClientTarget(client).number);
}

/** Usado por los seguimientos post-compra: envía por el número de la vendedora del cliente. */
async function sendToClient(clientId, body, user) {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  if (!client?.phone) throw err(400, 'El cliente no tiene teléfono cargado');
  let { conv, number, phone } = resolveClientTarget(client);
  if (!conv) {
    if (!number) return null; // sin números
    conv = getOrCreateConversation(number.id, phone, client.name);
    db.prepare('UPDATE wa_conversations SET client_id = ?, assigned_user_id = COALESCE(assigned_user_id, ?) WHERE id = ?').run(client.id, client.owner_id, conv.id);
  }
  return sendInConversation(conv.id, body, user);
}

function hasActiveNumbers() {
  return db.prepare('SELECT COUNT(*) n FROM wa_numbers WHERE active = 1').get().n > 0;
}

module.exports = { handleWebhook, verifySignature, sendInConversation, sendToClient, getOrCreateConversation, recordInbound, recordOutboundEcho, hasActiveNumbers, isSupervisor, digits, isConnected, clientWhatsAppConnected };
