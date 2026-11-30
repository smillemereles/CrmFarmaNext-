'use strict';
// Pruebas del modo plataforma (East.dev): varias empresas, aislamiento, planes y consola.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-saas-'));
process.env.CRM_MODE = 'saas';
process.env.CRM_DATA_DIR = dir;
process.env.CRM_BACKUP = '0';
process.env.CRM_DEMO = '0';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('../server/index');
const { pdb } = require('../server/platform');

let base;
const jar = {};
async function call(who, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(jar[who] ? { cookie: jar[who] } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.getSetCookie?.() || [];
  if (who && set.length) {
    const cur = Object.fromEntries((jar[who] || '').split('; ').filter(Boolean).map((c) => c.split('=')));
    for (const c of set) { const [kv] = c.split(';'); const [k, v] = kv.split('='); cur[k] = v; }
    jar[who] = Object.entries(cur).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('la copia de seguridad funciona aunque todavía no haya empresas, y rota las copias', () => {
  process.env.CRM_BACKUP_DIR = path.join(dir, 'copias');
  process.env.CRM_BACKUP_KEEP = '2';
  const { backup } = require('../server/index');
  backup(); backup();
  const out = backup();
  assert.match(out, /_plataforma/);
  const files = fs.readdirSync(path.join(dir, 'copias', '_plataforma'));
  assert.ok(files.length <= 2, `quedan ${files.length} copias`);
});

test('registro crea empresa en prueba y deja la sesión iniciada', async () => {
  const r = await call('a', 'POST', '/api/platform/signup', { company: 'Acme Ventas', name: 'Ana', email: 'ana@acme.com', password: 'clave-segura-1', plan: 'starter' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.slug, 'acme-ventas');
  const me = await call('a', 'GET', '/api/me');
  assert.equal(me.data.user.email, 'ana@acme.com');
  assert.equal(me.data.tenant.status, 'trial');
  assert.equal(me.data.tenant.plan, 'starter');
  assert.equal(me.data.settings.company_name, 'Acme Ventas');
  assert.equal((await call('x', 'POST', '/api/platform/signup', { company: 'Otra', name: 'Ana', email: 'ana@acme.com', password: 'clave-segura-1' })).status, 409);
  // No se puede saltear la prueba ni pedir Enterprise desde el registro público
  const sneaky = await call('z', 'POST', '/api/platform/signup', { company: 'Pícaro', name: 'Pepe', email: 'p@x.com', password: 'clave-segura-9', plan: 'enterprise', status: 'active' });
  assert.equal(sneaky.status, 200);
  const t = pdb.prepare("SELECT status, plan FROM tenants WHERE slug = ?").get(sneaky.data.slug);
  assert.deepEqual({ ...t }, { status: 'trial', plan: 'business' });
  pdb.prepare('DELETE FROM user_index WHERE tenant_slug = ?').run(sneaky.data.slug);
  pdb.prepare('DELETE FROM tenants WHERE slug = ?').run(sneaky.data.slug);
});

test('las empresas están aisladas entre sí', async () => {
  await call('b', 'POST', '/api/platform/signup', { company: 'Beta SA', name: 'Beto', email: 'beto@beta.com', password: 'clave-segura-2' });
  await call('a', 'POST', '/api/clients', { name: 'Cliente de Acme' });
  const acme = (await call('a', 'GET', '/api/clients')).data;
  const beta = (await call('b', 'GET', '/api/clients')).data;
  assert.equal(acme.length, 1);
  assert.equal(beta.length, 0);
  // El login resuelve la empresa por email
  const login = await call('b2', 'POST', '/api/login', { email: 'beto@beta.com', password: 'clave-segura-2' });
  assert.equal(login.status, 200);
  assert.equal((await call('b2', 'GET', '/api/me')).data.tenant.slug, 'beta-sa');
});

test('el plan limita usuarios y los emails son únicos en la plataforma', async () => {
  for (let i = 1; i <= 4; i++) {
    const r = await call('a', 'POST', '/api/users', { name: `U${i}`, email: `u${i}@acme.com`, password: 'clave1234', role: 'vendedor' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  assert.equal((await call('a', 'POST', '/api/users', { name: 'U5', email: 'u5@acme.com', password: 'clave1234' })).status, 402);
  assert.equal((await call('b', 'POST', '/api/users', { name: 'X', email: 'u1@acme.com', password: 'clave1234' })).status, 409);
  assert.equal((await call('u1', 'POST', '/api/login', { email: 'u1@acme.com', password: 'clave1234' })).status, 200);
});

test('prueba vencida bloquea el CRM pero permite ver el aviso', async () => {
  pdb.prepare("UPDATE tenants SET trial_ends_at = '2000-01-01' WHERE slug = 'beta-sa'").run();
  const r = await call('b', 'GET', '/api/clients');
  assert.equal(r.status, 402);
  assert.equal(r.data.code, 'trial_expired');
  const me = await call('b', 'GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.tenant.access.ok, false);
});

test('consola East.dev: requiere login, lista empresas y activa planes', async () => {
  assert.equal((await call('c', 'GET', '/api/platform/tenants')).status, 401);
  assert.equal((await call('c', 'POST', '/api/platform/login', { email: 'owner@east.dev', password: 'mala' })).status, 401);
  assert.equal((await call('c', 'POST', '/api/platform/login', { email: 'owner@east.dev', password: 'east-dev-1234' })).status, 200);
  const list = (await call('c', 'GET', '/api/platform/tenants')).data;
  assert.equal(list.length, 2);
  assert.ok(list.find((t) => t.slug === 'acme-ventas').stats.clients === 1);
  // Activar Beta en plan Business la desbloquea y sube el límite de números de WhatsApp
  assert.equal((await call('c', 'PATCH', '/api/platform/tenants/beta-sa', { status: 'active', plan: 'business', paid_until: '2099-12-31' })).status, 200);
  assert.equal((await call('b', 'GET', '/api/clients')).status, 200);
  const ov = (await call('c', 'GET', '/api/platform/overview')).data;
  assert.equal(ov.active, 1);
  assert.ok(ov.mrr_usd > 0);
  // Suspender cierra las sesiones de esa empresa
  await call('c', 'PATCH', '/api/platform/tenants/acme-ventas', { status: 'suspended' });
  assert.equal((await call('a', 'GET', '/api/clients')).status, 401);
  assert.equal((await call('a2', 'POST', '/api/login', { email: 'ana@acme.com', password: 'clave-segura-1' })).status, 200);
  assert.equal((await call('a2', 'GET', '/api/clients')).status, 402);
});

test('eliminar empresa la archiva, cierra su acceso y libera sus emails', async () => {
  assert.equal((await call('c', 'DELETE', '/api/platform/tenants/beta-sa', { confirm: 'mal' })).status, 400);
  const r = await call('c', 'DELETE', '/api/platform/tenants/beta-sa', { confirm: 'beta-sa' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(fs.existsSync(path.join(dir, r.data.archived)));
  assert.ok(!fs.existsSync(path.join(dir, 'tenants', 'beta-sa.db')));
  assert.equal((await call('b', 'GET', '/api/clients')).status, 401);
  assert.equal((await call('b3', 'POST', '/api/login', { email: 'beto@beta.com', password: 'clave-segura-2' })).status, 401);
  // El email queda libre para volver a registrarse
  assert.equal((await call('b4', 'POST', '/api/platform/signup', { company: 'Beta Nueva', name: 'Beto', email: 'beto@beta.com', password: 'clave-segura-2' })).status, 200);
});

test('webhook de WhatsApp se enruta a la empresa correcta', async () => {
  const r = await fetch(`${base}/webhooks/whatsapp/beta-nueva?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=x`);
  assert.equal(r.status, 403);
  assert.equal((await fetch(`${base}/webhooks/whatsapp/no-existe?hub.mode=subscribe`)).status, 404);
});
