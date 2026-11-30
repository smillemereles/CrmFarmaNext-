'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { send, readBody, HttpError } = require('./http');
const { userFromRequest } = require('./auth');
const { api } = require('./api');
const { generateFollowups } = require('./services');
const { db, getSettings, DB_PATH } = require('./db');
const wa = require('./whatsapp');
require('./api_whatsapp').register(api);

/** Webhook de Meta: GET = verificación, POST = mensajes y estados (firma X-Hub-Signature-256). */
function handleWhatsAppWebhook(req, res, url) {
  if (req.method === 'GET') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === getSettings().wa_verify_token;
    return ok ? send(res, 200, url.searchParams.get('hub.challenge') || '', { 'content-type': 'text/plain' }) : send(res, 403, 'Token inválido');
  }
  if (req.method !== 'POST') return send(res, 405, 'Método no permitido');
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > 2e6) req.destroy(); else chunks.push(c); });
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    if (!wa.verifySignature(raw, req.headers['x-hub-signature-256'])) return send(res, 401, 'Firma inválida');
    try { wa.handleWebhook(JSON.parse(raw.toString('utf8'))); } catch (e) { console.error('Webhook WhatsApp:', e.message); }
    send(res, 200, 'EVENT_RECEIVED', { 'content-type': 'text/plain' }); // Meta exige 200 rápido
  });
}

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const PUBLIC_ROUTES = new Set(['POST /api/login', 'POST /api/logout', 'GET /api/branding', 'GET /api/health']);

function serveStatic(req, res, pathname) {
  const file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Prohibido');
  fs.readFile(file, (err, data) => {
    if (err) {
      // SPA: cualquier ruta desconocida sirve index.html
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => (e2 ? send(res, 404, 'No encontrado') : send(res, 200, html, { 'content-type': MIME['.html'] })));
    }
    send(res, 200, data, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'same-origin');

  if (pathname === '/webhooks/whatsapp') return handleWhatsAppWebhook(req, res, url);
  if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

  try {
    // Protección CSRF básica: las escrituras deben venir como JSON (no posible desde formularios de otros sitios)
    if (req.method !== 'GET' && !String(req.headers['content-type'] || '').includes('application/json')) {
      throw new HttpError(415, 'Use content-type application/json');
    }
    const route = api.match(req.method, pathname);
    if (!route) throw new HttpError(404, 'Ruta no encontrada');
    const user = userFromRequest(req);
    if (!user && !PUBLIC_ROUTES.has(`${req.method} ${pathname}`)) throw new HttpError(401, 'Sesión expirada, inicie sesión nuevamente');
    const ctx = {
      req, res, user, params: route.params,
      query: Object.fromEntries(url.searchParams),
      body: req.method === 'GET' ? {} : await readBody(req),
    };
    let result;
    for (const h of route.handlers) result = await h(ctx);
    if (!res.headersSent) send(res, 200, result ?? { ok: true });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Error interno del servidor' : e.message });
  }
});

/** Copia de seguridad consistente de la base (funciona con la app en uso). Conserva las últimas N. */
function backup(dir = process.env.CRM_BACKUP_DIR || path.join(path.dirname(DB_PATH === ':memory:' ? '.' : DB_PATH), 'backups'), keep = Number(process.env.CRM_BACKUP_KEEP) || 14) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `crm-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter((f) => /^crm-.*\.db$/.test(f)).sort().reverse().slice(keep);
  for (const f of old) fs.unlinkSync(path.join(dir, f));
  return file;
}

function start() {
  const users = db.prepare('SELECT COUNT(*) n FROM users').get().n;
  if (!users) {
    const demo = process.env.CRM_DEMO ? process.env.CRM_DEMO === '1' : process.env.NODE_ENV !== 'production';
    if (demo) {
      console.log('Base de datos vacía: cargando datos de ejemplo (CRM_DEMO=0 para empezar en limpio)...');
      require('./seed').seed();
    } else {
      require('./seed').bootstrap();
    }
  }
  generateFollowups();
  setInterval(() => { try { generateFollowups(); } catch (e) { console.error('Error generando seguimientos', e); } }, 60 * 60 * 1000).unref();
  if (process.env.CRM_BACKUP !== '0' && DB_PATH !== ':memory:') {
    const run = () => { try { console.log('Backup creado:', backup()); } catch (e) { console.error('Backup falló:', e.message); } };
    setTimeout(run, 60e3).unref();
    setInterval(run, 24 * 3600e3).unref();
  }
  server.listen(PORT, process.env.HOST || '0.0.0.0', () => console.log(`CRM "${getSettings().company_name}" listo en http://localhost:${PORT}`));
  const shutdown = () => { server.close(); try { db.close(); } catch { /* */ } process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) start();

module.exports = { server, backup };
