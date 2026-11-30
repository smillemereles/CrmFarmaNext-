'use strict';
/**
 * Acceso a datos multi-empresa.
 *
 * Cada empresa (tenant) tiene su PROPIO archivo SQLite: aislamiento total, backups y bajas independientes.
 * `db` es un proxy que apunta a la base de la empresa de la petición en curso (AsyncLocalStorage),
 * así el resto del código usa `db.prepare(...)` sin saber de empresas.
 *
 * Modo simple (por defecto): una sola base en CRM_DB.  Modo SaaS (CRM_MODE=saas): una base por empresa.
 */
const path = require('node:path');
const fs = require('node:fs');
const { AsyncLocalStorage } = require('node:async_hooks');
const { DatabaseSync } = require('node:sqlite');

// En Railway: modo plataforma por defecto y los datos en el disco persistente (volumen) que Railway monta.
const ON_RAILWAY = !!process.env.RAILWAY_ENVIRONMENT;
const SAAS = process.env.CRM_MODE ? process.env.CRM_MODE === 'saas' : ON_RAILWAY;
const DATA_DIR = process.env.CRM_DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'data');
const DB_PATH = process.env.CRM_DB && !process.env.RAILWAY_VOLUME_MOUNT_PATH ? process.env.CRM_DB : path.join(DATA_DIR, 'crm.db');

/** Comprueba al arrancar que se puede guardar información; si no, explica qué falta en vez de un error técnico. */
function checkDataDir() {
  if (process.env.CRM_DB === ':memory:' && !SAAS) return;
  if (ON_RAILWAY && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.CRM_DATA_DIR) {
    console.warn('\n⚠️  ATENCIÓN: este servicio de Railway no tiene un disco (Volume). Los datos se BORRAN en cada actualización.');
    console.warn('   En Railway: clic derecho sobre el servicio → Attach Volume → Mount path: /data\n');
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const probe = path.join(DATA_DIR, '.escritura-ok');
    fs.writeFileSync(probe, String(Date.now()));
    fs.unlinkSync(probe);
  } catch (e) {
    console.error(`\n❌ No se puede guardar información en ${DATA_DIR} (${e.code || e.message}).`);
    if (ON_RAILWAY) console.error('   En Railway agregue la variable RAILWAY_RUN_UID con el valor 0 (permiso para escribir en el disco) y vuelva a desplegar.\n');
    process.exit(1);
  }
}
checkDataDir();

const als = new AsyncLocalStorage();
const openDbs = new Map();
const schemaHooks = [];

function openDatabase(file) {
  if (openDbs.has(file)) return openDbs.get(file);
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.__file = file;
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  initBaseSchema(d);
  for (const hook of schemaHooks) hook(d);
  openDbs.set(file, d);
  return d;
}

/** Cierra la base (vuelca el WAL al archivo principal) para poder moverla o archivarla. */
function closeDatabase(file) {
  const d = openDbs.get(file);
  if (!d) return;
  try { d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* base ya cerrada */ }
  d.close();
  openDbs.delete(file);
}

/** Registra tablas extra (ej. WhatsApp) que deben existir en todas las bases, abiertas o futuras. */
function onSchema(hook) {
  schemaHooks.push(hook);
  for (const d of openDbs.values()) hook(d);
}

function currentDb() {
  const store = als.getStore();
  if (store?.db) return store.db;
  if (SAAS) throw new Error('Sin empresa seleccionada para esta operación');
  return openDatabase(DB_PATH);
}

/** Ejecuta `fn` con la base de datos indicada como "actual". */
function runWithDb(database, fn) {
  return als.run({ db: database }, fn);
}

const db = new Proxy({}, {
  get(_, key) {
    const d = currentDb();
    const v = d[key];
    return typeof v === 'function' ? v.bind(d) : v;
  },
});

// Todo lo que cambia entre empresas vive acá (editable desde Configuración), no en el código.
const DEFAULT_SETTINGS = {
  company_name: process.env.CRM_COMPANY_NAME || 'Mi Empresa',
  currency: process.env.CRM_CURRENCY || 'USD',
  brand_color: process.env.CRM_BRAND_COLOR || '#8fb0cc',
  logo_url: '',
  segments: 'Farmacia, Clínica, Hospital, Distribuidor, Laboratorio, Consumidor final',
  lead_sources: 'Web, Referido, Evento, Redes sociales, Llamada en frío, Cliente existente, WhatsApp, Licitación',
  payment_methods: 'Efectivo, Transferencia, Tarjeta, Crédito 30 días, Crédito 60 días',
  followup_days: '30',
  followup_lookback_days: '30',
  fixed_min_purchases: '3',
  fixed_window_days: '180',
  message_provider: 'simulado',
  webhook_url: '',
};

function initBaseSchema(db) {
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'vendedor' CHECK (role IN ('admin','gerente','vendedor')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  company TEXT,
  email TEXT,
  phone TEXT,
  tax_id TEXT,
  city TEXT,
  segment TEXT,
  is_fixed INTEGER NOT NULL DEFAULT 0,
  followup_opt_out INTEGER NOT NULL DEFAULT 0,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_clients_email ON clients(email);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  company TEXT,
  email TEXT,
  phone TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'nuevo'
    CHECK (status IN ('nuevo','contactado','calificado','propuesta','negociacion','ganado','perdido')),
  temperature TEXT NOT NULL DEFAULT 'tibio' CHECK (temperature IN ('frio','tibio','caliente')),
  estimated_value REAL NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  tags TEXT,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  lost_reason TEXT,
  next_action_date TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
CREATE INDEX IF NOT EXISTS idx_leads_owner ON leads(owner_id);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  seller_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  date TEXT NOT NULL,
  invoice_number TEXT,
  payment_method TEXT,
  status TEXT NOT NULL DEFAULT 'pagada' CHECK (status IN ('pendiente','pagada','anulada')),
  total REAL NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sales_client ON sales(client_id, date);
CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(date);

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('lead','client')),
  entity_id INTEGER NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type TEXT NOT NULL DEFAULT 'nota',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activities_entity ON activities(entity_type, entity_id);

CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','whatsapp','sms')),
  subject TEXT,
  body TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  sale_id INTEGER REFERENCES sales(id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente','enviado','omitido')),
  channel TEXT,
  sent_at TEXT,
  sent_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (sale_id)
);
CREATE INDEX IF NOT EXISTS idx_followups_status ON followups(status, due_date);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  followup_id INTEGER REFERENCES followups(id) ON DELETE SET NULL,
  channel TEXT NOT NULL,
  recipient TEXT,
  subject TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'enviado',
  provider TEXT,
  error TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_client ON messages(client_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

  const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);
}

function getSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? '' : String(value));
}

function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function audit(userId, action, entity, entityId, details) {
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?)')
    .run(userId ?? null, action, entity ?? null, entityId ?? null, details ? JSON.stringify(details) : null);
}

module.exports = { db, getSettings, setSetting, tx, audit, DB_PATH, DATA_DIR, SAAS, openDatabase, closeDatabase, onSchema, runWithDb, currentDb };
