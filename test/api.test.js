'use strict';
// Pruebas de punta a punta contra una base en memoria: `npm test`
process.env.CRM_DB = ':memory:';
process.env.CRM_BACKUP = '0';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { db, setSetting } = require('../server/db');
const { server } = require('../server/index');
const { seed } = require('../server/seed');
const svc = require('../server/services');

let base;
const jar = {};

async function call(who, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(jar[who] ? { cookie: jar[who] } : {}), ...headers },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
async function login(who, email, password) {
  const r = await call(who, 'POST', '/api/login', { email, password });
  assert.equal(r.status, 200, `login ${email}: ${JSON.stringify(r.data)}`);
  jar[who] = r.headers.get('set-cookie').split(';')[0];
}

before(async () => {
  const log = console.log; console.log = () => {};
  seed();
  console.log = log;
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  await login('admin', 'admin@demo.local', 'admin1234');
  await login('carla', 'carla@demo.local', 'vendedor1234');
});
after(() => server.close());

test('puntaje y clase de leads', () => {
  const hot = svc.scoreLead({ temperature: 'caliente', status: 'negociacion', estimated_value: 60000, source: 'Referido', email: 'a@b.c', phone: '1' });
  assert.equal(svc.leadGrade(hot), 'A');
  assert.equal(svc.scoreLead({ temperature: 'caliente', status: 'perdido' }), 0);
  assert.equal(svc.leadGrade(svc.scoreLead({ temperature: 'frio', status: 'nuevo' })), 'C');
});

test('rutas protegidas exigen sesión y JSON', async () => {
  assert.equal((await call(null, 'GET', '/api/leads')).status, 401);
  assert.equal((await call('admin', 'POST', '/api/leads', 'name=x', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await call(null, 'GET', '/api/health')).status, 200);
});

test('login fallido y límite de intentos', async () => {
  for (let i = 0; i < 8; i++) assert.equal((await call(null, 'POST', '/api/login', { email: 'x@y.z', password: 'mala' })).status, 401);
  assert.equal((await call(null, 'POST', '/api/login', { email: 'x@y.z', password: 'mala' })).status, 429);
});

test('crear lead, convertirlo y registrar venta', async () => {
  const { data: lead } = await call('carla', 'POST', '/api/leads', { name: 'Test Lead', email: 'nuevo@test.com', temperature: 'caliente', estimated_value: 5000 });
  const conv = await call('carla', 'POST', `/api/leads/${lead.id}/convert`, {});
  assert.equal(conv.status, 200);
  const sale = await call('carla', 'POST', '/api/sales', { client_id: conv.data.client_id, items: [{ product: 'Producto A', quantity: 3, unit_price: 100 }] });
  assert.equal(sale.status, 200);
  const detail = await call('carla', 'GET', `/api/sales/${sale.data.id}`);
  assert.equal(detail.data.total, 300);
  assert.equal(detail.data.seller_id, db.prepare("SELECT id FROM users WHERE email='carla@demo.local'").get().id);
});

test('seguimiento a los 30 días y se omite si el cliente vuelve a comprar', async () => {
  const { data: c } = await call('admin', 'POST', '/api/clients', { name: 'Cliente Seguimiento', email: 'seg@test.com', phone: '+595 981 999 111' });
  await call('admin', 'POST', '/api/sales', { client_id: c.id, date: svc.addDays(svc.today(), -31), items: [{ product: 'X', quantity: 1, unit_price: 10 }] });
  const pend = (await call('admin', 'GET', '/api/followups')).data.filter((f) => f.client_id === c.id);
  assert.equal(pend.length, 1);
  await call('admin', 'POST', '/api/sales', { client_id: c.id, date: svc.today(), items: [{ product: 'X', quantity: 1, unit_price: 10 }] });
  const after = (await call('admin', 'GET', '/api/followups')).data.filter((f) => f.client_id === c.id);
  assert.equal(after.length, 0);
});

test('sin WhatsApp conectado ni email real, el seguimiento se prepara "a mano" y no cuenta como enviado hasta confirmarlo', async () => {
  const { data: c } = await call('admin', 'POST', '/api/clients', { name: 'Cliente Manual', email: 'manual@test.com', phone: '+595 981 777 888' });
  await call('admin', 'POST', '/api/sales', { client_id: c.id, date: svc.addDays(svc.today(), -32), items: [{ product: 'Z', quantity: 1, unit_price: 10 }] });
  const f = (await call('admin', 'GET', '/api/followups')).data.find((x) => x.client_id === c.id);
  // Los números de la demo no tienen token: el envío por WhatsApp no puede salir solo
  const r = await call('admin', 'POST', `/api/followups/${f.id}/send`, { channel: 'whatsapp' });
  assert.equal(r.data.status, 'manual');
  assert.match(r.data.manual_link, /^https:\/\/wa\.me\/595981777888\?text=/);
  assert.ok((await call('admin', 'GET', '/api/followups')).data.some((x) => x.id === f.id), 'sigue pendiente');
  // Otra vendedora no puede confirmarlo
  assert.equal((await call('carla', 'POST', `/api/messages/${r.data.id}/confirm`, {})).status, 403);
  assert.equal((await call('admin', 'POST', `/api/messages/${r.data.id}/confirm`, {})).status, 200);
  const sent = (await call('admin', 'GET', '/api/followups?status=enviado')).data.find((x) => x.id === f.id);
  assert.equal(sent.channel, 'whatsapp (a mano)');
  assert.equal((await call('admin', 'POST', `/api/messages/${r.data.id}/confirm`, {})).status, 400);
  // Email en modo simulado: mailto listo, no se marca como enviado
  const m = await call('admin', 'POST', `/api/clients/${c.id}/message`, { channel: 'email', subject: 'Hola {cliente}', body: 'Prueba' });
  assert.equal(m.data.status, 'manual');
  assert.match(m.data.manual_link, /^mailto:manual@test\.com\?subject=Hola%20Cliente&body=Prueba$/);
  // Con número conectado (Phone Number ID + token) ya no es manual: intenta el envío real
  db.prepare("UPDATE wa_numbers SET phone_number_id = 'PN-' || id, access_token = 'tok'").run();
  const { clientWhatsAppConnected } = require('../server/whatsapp');
  assert.equal(clientWhatsAppConnected(c.id), true);
  db.prepare("UPDATE wa_numbers SET phone_number_id = NULL, access_token = NULL").run();
});

test('comprador fijo automático con 3 compras recientes', async () => {
  const { data: c } = await call('admin', 'POST', '/api/clients', { name: 'Cliente Fiel' });
  for (const d of [-60, -30, -5]) await call('admin', 'POST', '/api/sales', { client_id: c.id, date: svc.addDays(svc.today(), d), items: [{ product: 'Y', quantity: 1, unit_price: 50 }] });
  const fixed = (await call('admin', 'GET', '/api/clients?fixed=1')).data.find((x) => x.id === c.id);
  assert.ok(fixed?.is_fixed_buyer);
  assert.equal(fixed.fixed_reason, 'automatico');
});

test('vendedora solo ve sus chats; supervisor ve todo y su respuesta queda marcada', async () => {
  const carlaId = db.prepare("SELECT id FROM users WHERE email='carla@demo.local'").get().id;
  const mine = (await call('carla', 'GET', '/api/wa/conversations')).data;
  assert.ok(mine.length > 0 && mine.every((c) => c.assigned_user_id === carlaId || c.assigned_user_id == null));
  const all = (await call('admin', 'GET', '/api/wa/conversations')).data;
  const other = all.find((c) => c.assigned_user_id && c.assigned_user_id !== carlaId);
  assert.equal((await call('carla', 'GET', `/api/wa/conversations/${other.id}`)).status, 403);
  assert.equal((await call('carla', 'POST', `/api/wa/conversations/${other.id}/messages`, { body: 'hola' })).status, 403);
  const r = await call('admin', 'POST', `/api/wa/conversations/${other.id}/messages`, { body: 'Respondo yo' });
  assert.equal(r.status, 200);
  assert.equal(db.prepare('SELECT is_supervisor FROM wa_messages WHERE id = ?').get(r.data.id).is_supervisor, 1);
  assert.equal(db.prepare('SELECT awaiting_reply FROM wa_conversations WHERE id = ?').get(other.id).awaiting_reply, 0);
  assert.equal((await call('carla', 'GET', '/api/wa/team')).status, 403);
});

test('webhook de Meta: verificación, firma y mensaje entrante', async () => {
  const token = db.prepare("SELECT value FROM settings WHERE key='wa_verify_token'").get().value;
  assert.equal((await call(null, 'GET', `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=abc`)).data, 'abc');
  assert.equal((await call(null, 'GET', '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=abc')).status, 403);

  db.prepare("UPDATE wa_numbers SET phone_number_id = 'PNID1' WHERE id = 1").run();
  setSetting('wa_app_secret', 'secreto');
  const payload = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: 'PNID1' }, contacts: [{ wa_id: '595970000001', profile: { name: 'Webhook Test' } }],
    messages: [{ from: '595970000001', id: 'wamid.T1', type: 'text', text: { body: 'Hola desde Meta' } }] } }] }] });
  assert.equal((await call(null, 'POST', '/webhooks/whatsapp', payload, { 'x-hub-signature-256': 'sha256=malo' })).status, 401);
  const sig = 'sha256=' + crypto.createHmac('sha256', 'secreto').update(payload).digest('hex');
  assert.equal((await call(null, 'POST', '/webhooks/whatsapp', payload, { 'x-hub-signature-256': sig })).status, 200);
  await call(null, 'POST', '/webhooks/whatsapp', payload, { 'x-hub-signature-256': sig }); // reintento duplicado
  const conv = db.prepare("SELECT * FROM wa_conversations WHERE contact_phone = '595970000001'").get();
  assert.equal(conv.contact_name, 'Webhook Test');
  assert.equal(conv.awaiting_reply, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM wa_messages WHERE conversation_id = ?').get(conv.id).n, 1);
  setSetting('wa_app_secret', '');
});

test('la configuración no expone secretos y la marca es editable', async () => {
  const st = (await call('admin', 'GET', '/api/settings')).data;
  assert.equal(st.wa_app_secret, undefined);
  assert.equal(st.wa_verify_token, undefined);
  assert.equal((await call('admin', 'PUT', '/api/settings', { brand_color: 'rojo' })).status, 400);
  const r = await call('admin', 'PUT', '/api/settings', { company_name: 'Otra Empresa', brand_color: '#1d4ed8' });
  assert.equal(r.data.company_name, 'Otra Empresa');
  assert.equal((await call(null, 'GET', '/api/branding')).data.brand_color, '#1d4ed8');
  assert.equal((await call('carla', 'PUT', '/api/settings', { company_name: 'X' })).status, 403);
  // Logo subido: PNG en data URL aceptado; SVG u otros formatos rechazados
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  assert.equal((await call('admin', 'PUT', '/api/settings', { logo_url: png })).status, 200);
  assert.equal((await call(null, 'GET', '/api/branding')).data.logo_url, png);
  assert.equal((await call('admin', 'PUT', '/api/settings', { logo_url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' })).status, 400);
  assert.equal((await call('admin', 'PUT', '/api/settings', { logo_url: 'javascript:alert(1)' })).status, 400);
});

test('importación de ventas por CSV agrupa por factura y crea clientes', async () => {
  const csv = 'fecha;cliente;email;producto;cantidad;precio_unitario;factura\n01/11/2026;Import SA;imp@test.com;A;2;10;F-1\n01/11/2026;Import SA;imp@test.com;B;1;5;F-1\n02/11/2026;Otro;;C;1;7;F-2';
  const r = await call('admin', 'POST', '/api/sales/import', { csv });
  assert.equal(r.data.created_sales, 2);
  assert.equal(r.data.created_clients, 2);
  const c = db.prepare("SELECT id FROM clients WHERE email = 'imp@test.com'").get();
  assert.equal(db.prepare('SELECT total FROM sales WHERE client_id = ?').get(c.id).total, 25);
});
