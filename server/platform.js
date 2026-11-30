'use strict';
/**
 * Plataforma East.dev: registro central de empresas clientes (tenants), altas con prueba gratis,
 * planes y límites, y la consola interna para administrar a los clientes.
 *
 * - platform.db guarda empresas, índice email→empresa y sesiones de la consola.
 * - Cada empresa tiene su base en data/tenants/<slug>.db (ver db.js).
 */
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const { DATA_DIR, openDatabase, closeDatabase, runWithDb, tx, setSetting, getSettings, db } = require('./db');
const { hashPassword, verifyPassword } = require('./auth');
const { PLANS, TRIAL_DAYS } = require('./plans');
const { createRouter, HttpError } = require('./http');

const PLATFORM_NAME = process.env.PLATFORM_NAME || 'East.dev';
const PLATFORM_DB = process.env.PLATFORM_DB || path.join(DATA_DIR, 'platform.db');
require('node:fs').mkdirSync(path.dirname(PLATFORM_DB), { recursive: true });
const pdb = new DatabaseSync(PLATFORM_DB);
pdb.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  company TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'business',
  status TEXT NOT NULL DEFAULT 'trial' CHECK (status IN ('trial','active','suspended','cancelled')),
  trial_ends_at TEXT,
  paid_until TEXT,
  contact_name TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  country TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS user_index (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  tenant_slug TEXT NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS platform_sessions (
  token TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS platform_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  action TEXT NOT NULL,
  tenant_slug TEXT,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const RESERVED = new Set(['app', 'api', 'www', 'admin', 'platform', 'east', 'eastdev', 'registro', 'login', 'static', 'webhooks', 'demo', 'empresa-demo']);
const isoDay = (d) => d.toISOString().slice(0, 10);
const plusDays = (n) => isoDay(new Date(Date.now() + n * 864e5));

function tenantDbFile(slug) {
  if (!/^[a-z0-9-]{3,40}$/.test(slug)) throw new HttpError(400, 'Identificador de empresa inválido');
  return path.join(DATA_DIR, 'tenants', `${slug}.db`);
}
const tenantDb = (slug) => openDatabase(tenantDbFile(slug));
const getTenant = (slug) => (slug ? pdb.prepare('SELECT * FROM tenants WHERE slug = ?').get(String(slug)) || null : null);
const listTenants = () => pdb.prepare('SELECT * FROM tenants ORDER BY created_at DESC').all();
const slugForEmail = (email) => pdb.prepare('SELECT tenant_slug FROM user_index WHERE email = ?').get(String(email || '').trim())?.tenant_slug || null;
const paudit = (actor, action, slug, details) =>
  pdb.prepare('INSERT INTO platform_audit (actor, action, tenant_slug, details) VALUES (?, ?, ?, ?)').run(actor ?? null, action, slug ?? null, details ? JSON.stringify(details) : null);

/** ¿Puede la empresa usar el CRM hoy? */
function tenantAccess(t) {
  if (!t) return { ok: false, code: 'not_found', message: 'Empresa no encontrada' };
  const today = isoDay(new Date());
  if (t.status === 'suspended') return { ok: false, code: 'suspended', message: `La cuenta está suspendida. Contacte a ${PLATFORM_NAME}.` };
  if (t.status === 'cancelled') return { ok: false, code: 'cancelled', message: `La cuenta fue dada de baja. Contacte a ${PLATFORM_NAME} para reactivarla.` };
  if (t.status === 'trial' && t.trial_ends_at && t.trial_ends_at < today) {
    return { ok: false, code: 'trial_expired', message: `Terminó la prueba gratis. Contacte a ${PLATFORM_NAME} para activar su plan.` };
  }
  if (t.status === 'active' && t.paid_until && t.paid_until < today) {
    return { ok: false, code: 'payment_due', message: `Hay un pago pendiente. Contacte a ${PLATFORM_NAME} para regularizar.` };
  }
  return { ok: true };
}

function tenantInfo(t) {
  const plan = PLANS[t.plan] || PLANS.business;
  const ref = t.status === 'trial' ? t.trial_ends_at : t.paid_until;
  const daysLeft = ref ? Math.round((new Date(ref + 'T00:00:00Z') - new Date(isoDay(new Date()) + 'T00:00:00Z')) / 864e5) : null;
  return { slug: t.slug, company: t.company, plan: t.plan, plan_name: plan.name, status: t.status, trial_ends_at: t.trial_ends_at, paid_until: t.paid_until, days_left: daysLeft, platform: PLATFORM_NAME, contact: process.env.PLATFORM_CONTACT_EMAIL || 'hola@east.dev', access: tenantAccess(t) };
}

/** Aplica los límites del plan dentro de la base de la empresa. */
function applyPlanLimits(slug, planKey) {
  const plan = PLANS[planKey];
  if (!plan) throw new HttpError(400, 'Plan inválido');
  runWithDb(tenantDb(slug), () => {
    setSetting('max_users', String(plan.max_users));
    setSetting('wa_max_numbers', String(plan.max_wa_numbers));
  });
}

function makeSlug(company) {
  const base = String(company).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'empresa';
  let slug = base.length < 3 ? `${base}-crm` : base;
  if (RESERVED.has(slug)) slug += '-crm';
  let i = 2;
  while (getTenant(slug)) slug = `${base}-${i++}`;
  return slug;
}

/** Alta de una empresa nueva: crea su base, su administrador y la deja en prueba gratis. */
function createTenant({ company, name, email, password, phone, country, plan = 'business', status = 'trial' }, actor = 'registro') {
  company = String(company || '').trim().slice(0, 120);
  name = String(name || '').trim().slice(0, 120);
  email = String(email || '').trim().toLowerCase().slice(0, 200);
  if (company.length < 2) throw new HttpError(400, 'Ingrese el nombre de la empresa');
  if (name.length < 2) throw new HttpError(400, 'Ingrese su nombre');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Email inválido');
  if (String(password || '').length < 10) throw new HttpError(400, 'La contraseña debe tener al menos 10 caracteres');
  if (!PLANS[plan]) throw new HttpError(400, 'Plan inválido');
  if (!['trial', 'active'].includes(status)) throw new HttpError(400, 'Estado inicial inválido');
  if (slugForEmail(email)) throw new HttpError(409, 'Ese email ya tiene una cuenta. Inicie sesión.');

  const slug = makeSlug(company);
  // Una empresa activa siempre tiene fecha de pago: se renueva desde la consola al cobrar.
  pdb.prepare(`INSERT INTO tenants (slug, company, plan, status, trial_ends_at, paid_until, contact_name, contact_email, contact_phone, country)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(slug, company, plan, status, status === 'trial' ? plusDays(TRIAL_DAYS) : null, status === 'active' ? plusDays(30) : null, name, email, String(phone || '').slice(0, 40) || null, String(country || '').slice(0, 60) || null);
  let userId;
  try {
    runWithDb(tenantDb(slug), () => tx(() => {
      userId = Number(db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'admin')")
        .run(name, email, hashPassword(password)).lastInsertRowid);
      require('./seed').insertDefaultTemplates();
      setSetting('company_name', company);
    }));
    applyPlanLimits(slug, plan);
    pdb.prepare('INSERT INTO user_index (email, tenant_slug) VALUES (?, ?)').run(email, slug);
  } catch (e) {
    pdb.prepare('DELETE FROM tenants WHERE slug = ?').run(slug);
    throw e;
  }
  paudit(actor, 'alta_empresa', slug, { plan, status });
  return { slug, userId };
}

// ----- Sincronización del índice de usuarios (los emails son únicos en toda la plataforma) -----
function assertEmailAvailable(email, slug, exceptEmail) {
  const owner = slugForEmail(email);
  if (owner && !(owner === slug && String(exceptEmail || '').toLowerCase() === String(email).toLowerCase())) {
    throw new HttpError(409, 'Ese email ya está en uso en la plataforma');
  }
}
function indexUser(email, slug, previousEmail) {
  if (previousEmail && previousEmail.toLowerCase() !== String(email).toLowerCase()) {
    pdb.prepare('DELETE FROM user_index WHERE email = ? AND tenant_slug = ?').run(previousEmail, slug);
  }
  pdb.prepare('INSERT INTO user_index (email, tenant_slug) VALUES (?, ?) ON CONFLICT(email) DO UPDATE SET tenant_slug = excluded.tenant_slug').run(email, slug);
}

// ----- Consola de la plataforma (equipo East.dev) -----
function consoleCredentials() {
  const email = process.env.PLATFORM_ADMIN_EMAIL;
  const pass = process.env.PLATFORM_ADMIN_PASSWORD;
  if (email && pass) return { email, hash: hashPassword(pass) };
  if (process.env.NODE_ENV === 'production') {
    // En producción exige credenciales explícitas.
    console.warn('\n⚠️  La consola /platform está DESACTIVADA: defina las variables PLATFORM_ADMIN_EMAIL y PLATFORM_ADMIN_PASSWORD.\n');
    return null;
  }
  return { email: 'owner@east.dev', hash: hashPassword('east-dev-1234'), dev: true };
}
const CONSOLE = consoleCredentials();
if (CONSOLE?.dev && require.main !== module) {
  // Se muestra al arrancar el servidor en desarrollo.
  process.nextTick(() => console.log('Consola East.dev (desarrollo): /platform  owner@east.dev / east-dev-1234'));
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function consoleUser(req) {
  const token = parseCookies(req.headers.cookie).east_console;
  if (!token) return null;
  const s = pdb.prepare('SELECT * FROM platform_sessions WHERE token = ? AND expires_at > ?').get(token, new Date().toISOString());
  return s ? { email: s.email, token } : null;
}

function tenantStats(t) {
  try {
    return runWithDb(tenantDb(t.slug), () => {
      const since = isoDay(new Date(Date.now() - 30 * 864e5));
      return {
        users: db.prepare('SELECT COUNT(*) n FROM users WHERE active = 1').get().n,
        clients: db.prepare('SELECT COUNT(*) n FROM clients').get().n,
        sales_30d: db.prepare("SELECT COUNT(*) n, COALESCE(SUM(total),0) t FROM sales WHERE status != 'anulada' AND date >= ?").get(since),
        wa_numbers: db.prepare('SELECT COUNT(*) n FROM wa_numbers WHERE active = 1').get().n,
        messages_30d: db.prepare("SELECT COUNT(*) n FROM wa_messages WHERE created_at >= ?").get(since).n,
        last_activity: db.prepare('SELECT MAX(created_at) d FROM audit_log').get().d,
        currency: getSettings().currency,
      };
    });
  } catch (e) {
    return { error: e.message };
  }
}

const console_ = createRouter();
const requireConsole = (ctx) => { if (!ctx.admin) throw new HttpError(401, 'Inicie sesión en la consola'); };

console_.get('/api/platform/plans', () => ({ platform: PLATFORM_NAME, trial_days: TRIAL_DAYS, plans: PLANS, contact: process.env.PLATFORM_CONTACT_EMAIL || 'hola@east.dev', currency: 'USD' }));

console_.post('/api/platform/signup', ({ body, req, res }) => {
  rateLimit(`signup|${req.socket.remoteAddress}`, 5, 3600e3);
  // El registro público siempre empieza en prueba y en un plan con precio (nunca 'active' ni Enterprise).
  const plan = PLANS[body.plan]?.price_usd != null ? body.plan : 'business';
  const { slug, userId } = createTenant({ company: body.company, name: body.name, email: body.email, password: body.password, phone: body.phone, country: body.country, plan, status: 'trial' });
  const { token, maxAge } = runWithDb(tenantDb(slug), () => require('./auth').createSession(userId));
  setTenantCookies(res, req, slug, token, maxAge);
  return { slug, redirect: '/app' };
});

console_.post('/api/platform/login', ({ body, res, req }) => {
  rateLimit(`console|${req.socket.remoteAddress}`, 8, 15 * 60e3);
  if (!CONSOLE) throw new HttpError(503, 'Consola deshabilitada: defina PLATFORM_ADMIN_EMAIL y PLATFORM_ADMIN_PASSWORD');
  if (String(body.email || '').toLowerCase() !== CONSOLE.email.toLowerCase() || !verifyPassword(body.password || '', CONSOLE.hash)) {
    throw new HttpError(401, 'Credenciales incorrectas');
  }
  const token = crypto.randomBytes(32).toString('hex');
  pdb.prepare('INSERT INTO platform_sessions (token, email, expires_at) VALUES (?, ?, ?)').run(token, CONSOLE.email, new Date(Date.now() + 12 * 3600e3).toISOString());
  res.setHeader('set-cookie', `east_console=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${12 * 3600}${secureFlag(req)}`);
  paudit(CONSOLE.email, 'login_consola');
  return { email: CONSOLE.email };
});

console_.post('/api/platform/logout', ({ admin, res }) => {
  if (admin) pdb.prepare('DELETE FROM platform_sessions WHERE token = ?').run(admin.token);
  res.setHeader('set-cookie', 'east_console=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return { ok: true };
});

console_.get('/api/platform/me', requireConsole, ({ admin }) => ({ email: admin.email, platform: PLATFORM_NAME }));

console_.get('/api/platform/overview', requireConsole, () => {
  const tenants = listTenants();
  const today = isoDay(new Date());
  const in7 = plusDays(7);
  const mrr = tenants.filter((t) => t.status === 'active').reduce((a, t) => a + (PLANS[t.plan]?.price_usd || 0), 0);
  const byMonth = pdb.prepare("SELECT substr(created_at,1,7) m, COUNT(*) n FROM tenants GROUP BY m ORDER BY m DESC LIMIT 12").all().reverse();
  return {
    total: tenants.length,
    active: tenants.filter((t) => t.status === 'active').length,
    trial: tenants.filter((t) => t.status === 'trial' && tenantAccess(t).ok).length,
    expiring: tenants.filter((t) => t.status === 'trial' && t.trial_ends_at >= today && t.trial_ends_at <= in7).length,
    blocked: tenants.filter((t) => !tenantAccess(t).ok).length,
    mrr_usd: mrr,
    signups_by_month: byMonth,
  };
});

console_.get('/api/platform/tenants', requireConsole, () =>
  listTenants().map((t) => ({ ...t, ...tenantInfo(t), stats: tenantStats(t) })));

console_.post('/api/platform/tenants', requireConsole, ({ body, admin }) => {
  const r = createTenant(body, admin.email);
  return r;
});

console_.patch('/api/platform/tenants/:slug', requireConsole, ({ params, body, admin }) => {
  const t = getTenant(params.slug);
  if (!t) throw new HttpError(404, 'Empresa no encontrada');
  const upd = { ...t };
  if (body.plan !== undefined) { if (!PLANS[body.plan]) throw new HttpError(400, 'Plan inválido'); upd.plan = body.plan; }
  if (body.status !== undefined) {
    if (!['trial', 'active', 'suspended', 'cancelled'].includes(body.status)) throw new HttpError(400, 'Estado inválido');
    upd.status = body.status;
  }
  for (const k of ['trial_ends_at', 'paid_until']) {
    if (body[k] !== undefined) {
      if (body[k] && !/^\d{4}-\d{2}-\d{2}$/.test(body[k])) throw new HttpError(400, `Fecha inválida en ${k}`);
      upd[k] = body[k] || null;
    }
  }
  if (body.notes !== undefined) upd.notes = String(body.notes || '').slice(0, 2000) || null;
  pdb.prepare('UPDATE tenants SET plan = ?, status = ?, trial_ends_at = ?, paid_until = ?, notes = ? WHERE slug = ?')
    .run(upd.plan, upd.status, upd.trial_ends_at, upd.paid_until, upd.notes, t.slug);
  if (upd.plan !== t.plan) applyPlanLimits(t.slug, upd.plan);
  if (upd.status === 'suspended' || upd.status === 'cancelled') {
    runWithDb(tenantDb(t.slug), () => db.prepare('DELETE FROM sessions').run()); // cierra sesiones abiertas
  }
  paudit(admin.email, 'editar_empresa', t.slug, body);
  return { ok: true };
});

/**
 * Elimina una empresa de la plataforma. No borra datos: su base se cierra y se mueve a data/archivo/
 * (se puede recuperar). Exige confirmar escribiendo el identificador exacto.
 */
console_.delete('/api/platform/tenants/:slug', requireConsole, ({ params, body, admin }) => {
  const t = getTenant(params.slug);
  if (!t) throw new HttpError(404, 'Empresa no encontrada');
  if (String(body.confirm || '') !== t.slug) throw new HttpError(400, `Para confirmar escriba exactamente: ${t.slug}`);
  const file = tenantDbFile(t.slug);
  closeDatabase(file);
  const dir = path.join(DATA_DIR, 'archivo');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const archived = path.join(dir, `${t.slug}-${stamp}.db`);
  if (fs.existsSync(file)) fs.renameSync(file, archived);
  for (const ext of ['-wal', '-shm']) if (fs.existsSync(file + ext)) fs.renameSync(file + ext, archived + ext);
  pdb.prepare('DELETE FROM user_index WHERE tenant_slug = ?').run(t.slug);
  pdb.prepare('DELETE FROM tenants WHERE slug = ?').run(t.slug);
  paudit(admin.email, 'eliminar_empresa', t.slug, { archivo: path.basename(archived) });
  return { ok: true, archived: path.relative(DATA_DIR, archived) };
});

console_.get('/api/platform/audit', requireConsole, () =>
  pdb.prepare('SELECT * FROM platform_audit ORDER BY id DESC LIMIT 200').all());

// ----- utilidades compartidas -----
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.until < now) { buckets.set(key, { n: 1, until: now + windowMs }); if (buckets.size > 10000) buckets.clear(); return; }
  if (++b.n > max) throw new HttpError(429, 'Demasiados intentos. Intente más tarde.');
}
function secureFlag(req) {
  return process.env.CRM_SECURE_COOKIE === '1' || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
}
function setTenantCookies(res, req, slug, token, maxAge) {
  const sec = secureFlag(req);
  res.setHeader('set-cookie', [
    `crm_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${sec}`,
    `crm_tenant=${slug}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${sec}`,
  ]);
}

module.exports = {
  PLATFORM_NAME, pdb, consoleRouter: console_, consoleUser, getTenant, listTenants, tenantDb, slugForEmail,
  tenantAccess, tenantInfo, createTenant, applyPlanLimits, assertEmailAvailable, indexUser, setTenantCookies, parseCookies,
};
