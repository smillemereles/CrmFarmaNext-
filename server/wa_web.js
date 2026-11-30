'use strict';
/**
 * Conexión de números por WhatsApp Web (escaneando un código QR), con la librería Baileys.
 *
 * El CRM queda como un "dispositivo vinculado" del celular de la vendedora: ella sigue usando su teléfono,
 * y en el CRM se ven tanto los mensajes que recibe como los que envía desde el celular.
 *
 * IMPORTANTE: no es la API oficial de Meta. WhatsApp puede bloquear números que la usen para envíos masivos;
 * por eso los envíos salen de a uno, espaciados (ver `send`).
 */
const path = require('node:path');
const fs = require('node:fs');
const { DATA_DIR, runWithDb, currentDb } = require('./db');

let loadLib = () => import('@whiskeysockets/baileys');
let loadQr = () => import('qrcode');
/** Solo para pruebas automáticas: reemplaza la librería por una simulada. */
function _setLib(libLoader, qrLoader) { loadLib = libLoader; if (qrLoader) loadQr = qrLoader; }

const sessions = new Map();
const silentLogger = { level: 'silent', child() { return silentLogger; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
const digits = (v) => String(v || '').replace(/\D/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MISSING_LIB = 'Falta instalar la librería de WhatsApp Web en el servidor. Ejecute "npm install" en la carpeta del CRM y reinícielo.';

function dbFile(database) { return database.__file || ':memory:'; }
function sessionKey(database, numberId) { return `${dbFile(database)}#${numberId}`; }
function authDir(database, numberId) {
  const base = path.basename(dbFile(database)).replace(/\.db$/, '').replace(/[^a-z0-9_-]/gi, '_') || 'crm';
  return path.join(DATA_DIR, 'wa-web', base, String(numberId));
}

function persist(s, status, { phone, error } = {}) {
  s.status = status;
  if (error !== undefined) s.error = error;
  try {
    s.db.prepare('UPDATE wa_numbers SET web_status = ?, web_phone = COALESCE(?, web_phone), web_error = ? WHERE id = ?')
      .run(status, phone ?? null, s.error ?? null, s.numberId);
  } catch { /* base cerrada (empresa eliminada) */ }
}

/** Texto legible de un mensaje de WhatsApp (o null si no es algo para mostrar). */
function extractText(msg) {
  if (!msg) return null;
  const m = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message || msg.viewOnceMessageV2?.message
    || msg.documentWithCaptionMessage?.message || msg.editedMessage?.message || msg;
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return `📷 Imagen${m.imageMessage.caption ? ': ' + m.imageMessage.caption : ''}`;
  if (m.videoMessage) return `🎬 Video${m.videoMessage.caption ? ': ' + m.videoMessage.caption : ''}`;
  if (m.audioMessage) return m.audioMessage.ptt ? '🎤 Mensaje de voz' : '🎵 Audio';
  if (m.documentMessage) return `📎 Documento${m.documentMessage.fileName ? ': ' + m.documentMessage.fileName : ''}`;
  if (m.stickerMessage) return '[sticker]';
  if (m.locationMessage) return `📍 Ubicación (${m.locationMessage.degreesLatitude}, ${m.locationMessage.degreesLongitude})`;
  if (m.contactMessage) return `👤 Contacto: ${m.contactMessage.displayName || ''}`;
  if (m.buttonsResponseMessage) return m.buttonsResponseMessage.selectedDisplayText || '[respuesta]';
  if (m.listResponseMessage) return m.listResponseMessage.title || '[respuesta]';
  return null; // reacciones, avisos del sistema, etc.
}

function handleMessage(s, m) {
  const jid = m.key?.remoteJid || '';
  if (!jid || /@g\.us$|@broadcast$|@newsletter$/.test(jid)) return; // grupos, estados y canales no
  const ts = Number(m.messageTimestamp || 0) * 1000;
  if (ts && ts < s.connectedAt - 2 * 60e3) return; // no importar historial viejo al conectar
  const text = extractText(m.message);
  if (!text) return;
  // WhatsApp a veces identifica al contacto con un "LID" en vez del número: se usa el número alternativo si viene.
  const pnJid = jid.endsWith('@s.whatsapp.net') ? jid : (m.key.remoteJidAlt || m.key.senderPn || '');
  const phone = digits(String(pnJid).split('@')[0].split(':')[0]) || digits(jid.split('@')[0]);
  runWithDb(s.db, () => {
    const wa = require('./whatsapp');
    const conv = wa.getOrCreateConversation(s.numberId, phone, m.key.fromMe ? null : m.pushName, jid);
    if (m.key.fromMe) wa.recordOutboundEcho(conv, text, m.key.id);
    else wa.recordInbound(conv, text, m.key.id);
  });
}

async function connect(s) {
  let lib;
  try { lib = await loadLib(); } catch {
    persist(s, 'error', { error: MISSING_LIB });
    throw Object.assign(new Error(MISSING_LIB), { status: 503 });
  }
  const makeWASocket = lib.makeWASocket || lib.default?.default || lib.default;
  const { useMultiFileAuthState, DisconnectReason = {}, fetchLatestBaileysVersion } = lib;
  const dir = authDir(s.db, s.numberId);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  let version;
  try { ({ version } = await fetchLatestBaileysVersion()); } catch { /* usa la versión incluida */ }
  s.qr = null;
  persist(s, 'connecting', { error: null });
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: silentLogger,
    printQRInTerminal: false,
    browser: ['East.dev CRM', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false, // así el celular sigue recibiendo notificaciones
    syncFullHistory: false,
  });
  s.sock = sock;
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    if (s.sock !== sock) return;
    if (u.qr) {
      try {
        const QR = await loadQr();
        s.qr = await (QR.toDataURL || QR.default.toDataURL)(u.qr, { margin: 1, width: 320 });
      } catch { s.qr = null; }
      persist(s, 'qr', { error: null });
    }
    if (u.connection === 'open') {
      s.attempts = 0;
      s.qr = null;
      s.connectedAt = Date.now();
      const phone = digits(String(sock.user?.id || '').split(':')[0].split('@')[0]);
      persist(s, 'connected', { phone, error: null });
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        s.stopped = true; s.qr = null;
        fs.rmSync(dir, { recursive: true, force: true });
        persist(s, 'disconnected', { error: 'Se cerró la sesión desde el celular. Vuelva a escanear el código QR.' });
        return;
      }
      if (s.stopped) { persist(s, 'disconnected'); return; }
      if (s.status === 'qr' && code === DisconnectReason.timedOut) {
        s.stopped = true; s.qr = null;
        persist(s, 'disconnected', { error: 'El código QR venció. Presione "Conectar" para generar uno nuevo.' });
        return;
      }
      const restart = code === DisconnectReason.restartRequired;
      const delay = restart ? 300 : Math.min(60e3, 1000 * 2 ** Math.min(s.attempts++, 6));
      persist(s, 'connecting', { error: restart ? null : 'Se perdió la conexión, reconectando…' });
      setTimeout(() => { if (!s.stopped) connect(s).catch(() => {}); }, delay);
    }
  });
  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages || []) {
      try { handleMessage(s, m); } catch (e) { console.error('[whatsapp-web]', e.message); }
    }
  });
}

/** Inicia (o retoma) la sesión de un número de la empresa actual. Devuelve el estado. */
async function start(numberId) {
  const database = currentDb();
  const k = sessionKey(database, numberId);
  let s = sessions.get(k);
  if (s && !s.stopped && ['connecting', 'qr', 'connected'].includes(s.status)) return status(numberId);
  if (!s) {
    s = { key: k, db: database, numberId, attempts: 0, queue: Promise.resolve(), lastSend: 0, connectedAt: Date.now() };
    sessions.set(k, s);
  }
  s.stopped = false;
  await connect(s);
  return status(numberId);
}

function status(numberId) {
  const database = currentDb();
  const s = sessions.get(sessionKey(database, numberId));
  const row = database.prepare('SELECT web_status, web_phone, web_error FROM wa_numbers WHERE id = ?').get(numberId) || {};
  return { status: s?.status || row.web_status || 'disconnected', qr: s?.status === 'qr' ? s.qr : null, phone: row.web_phone || null, error: s?.error ?? row.web_error ?? null };
}

/** Desconecta el número del CRM (cierra la sesión vinculada en el celular). */
async function logout(numberId) {
  const database = currentDb();
  const s = sessions.get(sessionKey(database, numberId));
  if (s) {
    s.stopped = true;
    try { await s.sock?.logout(); } catch { /* ya estaba cerrada */ }
    try { s.sock?.end?.(); } catch { /* */ }
    sessions.delete(s.key);
  }
  fs.rmSync(authDir(database, numberId), { recursive: true, force: true });
  database.prepare("UPDATE wa_numbers SET web_status = 'disconnected', web_error = NULL WHERE id = ?").run(numberId);
  return { ok: true };
}

/** Detiene la sesión sin cerrarla en el celular (por ejemplo, al desactivar el número). */
function stop(numberId) {
  const database = currentDb();
  const s = sessions.get(sessionKey(database, numberId));
  if (!s) return;
  s.stopped = true;
  try { s.sock?.end?.(); } catch { /* */ }
  sessions.delete(s.key);
  database.prepare("UPDATE wa_numbers SET web_status = 'disconnected' WHERE id = ?").run(numberId);
}

/**
 * Envía un texto. Los envíos de un mismo número salen de a uno y espaciados (1,5 a 3 s)
 * para parecerse al uso humano y cuidar el número.
 */
function send(numberId, to, text) {
  const database = currentDb();
  const s = sessions.get(sessionKey(database, numberId));
  if (!s || s.status !== 'connected' || !s.sock) {
    return Promise.reject(new Error('El número no está conectado a WhatsApp Web. Vaya a Configuración → WhatsApp y escanee el código QR.'));
  }
  const jid = String(to).includes('@') ? to : `${digits(to)}@s.whatsapp.net`;
  const job = s.queue.then(async () => {
    const gap = 1500 + Math.floor(Math.random() * 1500);
    const wait = s.lastSend + gap - Date.now();
    if (wait > 0) await sleep(wait);
    const r = await s.sock.sendMessage(jid, { text });
    s.lastSend = Date.now();
    return r?.key?.id || null;
  });
  s.queue = job.catch(() => {});
  return job;
}

/** Al arrancar el servidor: retoma las sesiones ya vinculadas de la empresa actual. */
function autostart() {
  const database = currentDb();
  const rows = database.prepare("SELECT id FROM wa_numbers WHERE connection_type = 'web' AND active = 1").all();
  database.prepare("UPDATE wa_numbers SET web_status = 'disconnected' WHERE connection_type = 'web'").run();
  for (const r of rows) {
    if (fs.existsSync(path.join(authDir(database, r.id), 'creds.json'))) {
      start(r.id).catch((e) => console.error(`[whatsapp-web] número ${r.id}:`, e.message));
    }
  }
}

module.exports = { start, status, logout, stop, send, autostart, extractText, _setLib, _sessions: sessions };
