'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { send, readBody, HttpError } = require('./http');
const { userFromRequest } = require('./auth');
const { api } = require('./api');
const { generateFollowups } = require('./services');
const { db, getSettings, DB_PATH, DATA_DIR, SAAS, runWithDb, openDatabase } = require('./db');
const wa = require('./whatsapp');
require('./api_whatsapp').register(api);

const platform = SAAS ? require('./platform') : null;

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webp': 'image/webp', '.woff2': 'font/woff2',
};
const PUBLIC_ROUTES = new Set(['POST /api/login', 'POST /api/logout', 'GET /api/branding', 'GET /api/health']);
// Rutas permitidas aunque la cuenta esté vencida o suspendida (para mostrar el aviso y cerrar sesión).
const BILLING_ALLOWED = new Set(['POST /api/login', 'GET /api/me', 'POST /api/logout', 'GET /api/health', 'GET /api/branding']);

/** Webhook de Meta: GET = verificación, POST = mensajes y estados (firma X-Hub-Signature-256). */
function handleWhatsAppWebhook(req, res, url) {
  if (req.method === 'GET') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === getSettings().wa_verify_token;
    return ok ? send(res, 200, url.searchParams.get('hub.challenge') || '', { 'content-type': 'text/plain' }) : send(res, 403, 'Token inválido');
  }
  if (req.method !== 'POST') return send(res, 405, 'Método no permitido');
  const chunks = [];
  let size = 0;
  const store = require('node:async_hooks').AsyncResource.bind((fn) => fn());
  req.on('data', (c) => { size += c.length; if (size > 2e6) req.destroy(); else chunks.push(c); });
  req.on('end', () => store(() => {
    const raw = Buffer.concat(chunks);
    if (!wa.verifySignature(raw, req.headers['x-hub-signature-256'])) return send(res, 401, 'Firma inválida');
    try { wa.handleWebhook(JSON.parse(raw.toString('utf8'))); } catch (e) { console.error('Webhook WhatsApp:', e.message); }
    send(res, 200, 'EVENT_RECEIVED', { 'content-type': 'text/plain' }); // Meta exige 200 rápido
  }));
}

function pageFor(pathname) {
  if (pathname === '/') return SAAS ? 'landing.html' : 'index.html';
  if (pathname === '/app' || pathname.startsWith('/app/')) return 'index.html';
  if (SAAS && pathname === '/platform') return 'platform.html';
  if (SAAS && pathname === '/registro') return 'registro.html';
  return null;
}

function serveStatic(req, res, pathname) {
  if (!SAAS && pathname === '/') { res.writeHead(302, { location: '/app' }); return res.end(); }
  const page = pageFor(pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, page || pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Prohibido');
  fs.readFile(file, (err, data) => {
    if (err) {
      if (path.extname(pathname)) return send(res, 404, 'No encontrado');
      return fs.readFile(path.join(PUBLIC_DIR, SAAS ? 'landing.html' : 'index.html'), (e2, html) => (e2 ? send(res, 404, 'No encontrado') : send(res, 404, html, { 'content-type': MIME['.html'] })));
    }
    const ext = path.extname(file);
    send(res, 200, data, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
  });
}

async function runRoute(router, req, res, url, buildCtx) {
  if (req.method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json')) {
    throw new HttpError(415, 'Use content-type application/json');
  }
  const route = router.match(req.method, url.pathname);
  if (!route) throw new HttpError(404, 'Ruta no encontrada');
  const body = req.method === 'GET' ? {} : (req.preparsedBody ?? await readBody(req));
  const ctx = { req, res, params: route.params, query: Object.fromEntries(url.searchParams), body };
  await buildCtx(ctx);
  let result;
  for (const h of route.handlers) result = await h(ctx);
  return result;
}

async function handleApi(req, res, url) {
  const key = `${req.method} ${url.pathname}`;

  // Consola de East.dev (no pertenece a ninguna empresa)
  if (SAAS && url.pathname.startsWith('/api/platform/')) {
    return runRoute(platform.consoleRouter, req, res, url, (ctx) => { ctx.admin = platform.consoleUser(req); });
  }

  if (!SAAS) {
    return runRoute(api, req, res, url, (ctx) => {
      ctx.user = userFromRequest(req);
      if (!ctx.user && !PUBLIC_ROUTES.has(key)) throw new HttpError(401, 'Sesión expirada, inicie sesión nuevamente');
    });
  }

  // SaaS: la empresa sale del email (login) o de la cookie de sesión.
  if (key === 'GET /api/health') return { ok: true, time: new Date().toISOString() };
  const cookies = platform.parseCookies(req.headers.cookie);
  let slug = cookies.crm_tenant;
  let body = null;
  if (key === 'POST /api/login') {
    body = await readBody(req);
    slug = platform.slugForEmail(body.email);
    if (!slug) throw new HttpError(401, 'Email o contraseña incorrectos');
  }
  const tenant = platform.getTenant(slug);
  if (!tenant) {
    // Sin empresa elegida (antes de iniciar sesión) se muestra la marca de la plataforma.
    if (key === 'GET /api/branding') return { company_name: platform.PLATFORM_NAME, brand_color: process.env.PLATFORM_COLOR || '#8fb0cc', logo_url: '', platform: true };
    if (key === 'POST /api/logout') return { ok: true };
    throw new HttpError(401, 'Sesión expirada, inicie sesión nuevamente');
  }
  const access = platform.tenantAccess(tenant);
  return runWithDb(platform.tenantDb(tenant.slug), () => {
    if (body) req.preparsedBody = body;
    return runRoute(api, req, res, url, (ctx) => {
      ctx.tenant = tenant;
      ctx.user = userFromRequest(req);
      if (!ctx.user && !PUBLIC_ROUTES.has(key)) throw new HttpError(401, 'Sesión expirada, inicie sesión nuevamente');
      if (!access.ok && !BILLING_ALLOWED.has(key)) throw Object.assign(new HttpError(402, access.message), { code: access.code });
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'same-origin');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');

  // Webhook de WhatsApp: /webhooks/whatsapp (modo simple) o /webhooks/whatsapp/<empresa> (SaaS)
  const wh = pathname.match(/^\/webhooks\/whatsapp(?:\/([a-z0-9-]+))?\/?$/);
  if (wh) {
    if (!SAAS) return handleWhatsAppWebhook(req, res, url);
    const t = platform.getTenant(wh[1]);
    if (!t || !platform.tenantAccess(t).ok) return send(res, 404, 'No encontrado');
    return runWithDb(platform.tenantDb(t.slug), () => handleWhatsAppWebhook(req, res, url));
  }
  if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

  try {
    const result = await handleApi(req, res, url);
    if (!res.headersSent) send(res, 200, result ?? { ok: true });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Error interno del servidor' : e.message, ...(e.code ? { code: e.code } : {}) });
  }
});

// ---------- Tareas por empresa ----------
function forEachDb(fn) {
  if (!SAAS) return [fn(openDatabase(DB_PATH), null)];
  return platform.listTenants().filter((t) => platform.tenantAccess(t).ok).map((t) => {
    try { return runWithDb(platform.tenantDb(t.slug), () => fn(platform.tenantDb(t.slug), t)); } catch (e) { console.error(`[${t.slug}]`, e.message); return null; }
  });
}

/** Copia de seguridad consistente (funciona con la app en uso). Conserva las últimas N por empresa. */
function backupDb(database, dir, keep = Number(process.env.CRM_BACKUP_KEEP) || 14) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `crm-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)}.db`); // con milisegundos: dos copias seguidas no chocan
  database.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter((f) => /^crm-.*\.db$/.test(f)).sort().reverse().slice(keep);
  for (const f of old) fs.unlinkSync(path.join(dir, f));
  return file;
}
function backup() {
  const root = process.env.CRM_BACKUP_DIR || path.join(SAAS ? DATA_DIR : path.dirname(DB_PATH === ':memory:' ? '.' : DB_PATH), 'backups');
  const files = forEachDb((d, t) => backupDb(d, t ? path.join(root, t.slug) : root));
  if (SAAS) {
    // Registro de empresas de la plataforma: misma rotación que las empresas (aunque todavía no haya ninguna).
    files.push(backupDb(platform.pdb, path.join(root, '_plataforma')));
  }
  return files.filter(Boolean).join('\n');
}

function ensureDemoData() {
  // Los datos de demostración solo se crean si se piden explícitamente (CRM_DEMO=1, o `npm run demo`),
  // así nunca se mezclan con los datos reales de un cliente.
  const demo = process.env.CRM_DEMO === '1';
  if (!SAAS) {
    if (db.prepare('SELECT COUNT(*) n FROM users').get().n) return;
    if (demo) {
      console.log('Base de datos vacía: cargando datos de ejemplo (CRM_DEMO=0 para empezar en limpio)...');
      require('./seed').seed();
    } else {
      require('./seed').bootstrap();
    }
    return;
  }
  // SaaS: en desarrollo crea una empresa de demostración para mostrar el producto.
  if (!demo || platform.getTenant('empresa-demo')) return;
  console.log('Creando empresa de demostración "Distribuidora Demo" (datos ficticios)...');
  platform.pdb.prepare(`INSERT INTO tenants (slug, company, plan, status, trial_ends_at, contact_name, contact_email)
    VALUES ('empresa-demo', 'Distribuidora Demo', 'business', 'active', NULL, 'Demo', 'admin@demo.local')`).run();
  runWithDb(platform.tenantDb('empresa-demo'), () => {
    require('./seed').seed();
    for (const u of db.prepare('SELECT email FROM users').all()) platform.indexUser(u.email, 'empresa-demo');
  });
  platform.applyPlanLimits('empresa-demo', 'business');
}

function start() {
  ensureDemoData();
  // Retoma las sesiones de WhatsApp Web ya vinculadas (no hace falta volver a escanear el QR al reiniciar).
  forEachDb(() => require('./wa_web').autostart());
  const followups = () => forEachDb(() => generateFollowups());
  try { followups(); } catch (e) { console.error('Error generando seguimientos', e); }
  setInterval(() => { try { followups(); } catch (e) { console.error('Error generando seguimientos', e); } }, 60 * 60 * 1000).unref();
  if (process.env.CRM_BACKUP !== '0' && DB_PATH !== ':memory:') {
    const run = () => { try { console.log('Backup creado:\n' + backup()); } catch (e) { console.error('Backup falló:', e.message); } };
    setTimeout(run, 60e3).unref();
    setInterval(run, 24 * 3600e3).unref();
  }
  // En desarrollo, si el puerto está ocupado se usa el siguiente libre; en producción se falla para no ocultar el problema.
  const autoPort = process.env.NODE_ENV !== 'production' && !process.env.PORT_STRICT;
  let port = PORT;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && autoPort && port < PORT + 20) {
      console.log(`El puerto ${port} está ocupado (otro CRM sigue abierto); probando ${port + 1}...`);
      port += 1;
      return server.listen(port, process.env.HOST || '0.0.0.0');
    }
    if (e.code === 'EADDRINUSE') {
      console.error(`\nEl puerto ${port} ya está en uso. Cierre el otro proceso con Ctrl + C o use otro puerto, por ejemplo:  PORT=${port + 10} npm run ${SAAS ? 'saas' : 'start'}\n`);
      process.exit(1);
    }
    throw e;
  });
  server.on('listening', () => {
    const url = `http://localhost:${port}`;
    if (SAAS) console.log(`\n${platform.PLATFORM_NAME} CRM (modo plataforma, ${platform.listTenants().length} empresas) listo:\n  Web pública  ${url}\n  CRM          ${url}/app\n  Registro     ${url}/registro\n  Consola      ${url}/platform\n`);
    else console.log(`CRM "${getSettings().company_name}" listo en ${url}/app`);
  });
  server.listen(port, process.env.HOST || '0.0.0.0');
  const shutdown = () => { server.close(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) start();

module.exports = { server, backup };
