'use strict';
// WhatsApp Web (QR) con una librería simulada: no se conecta a WhatsApp real.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-waweb-'));
process.env.CRM_DB = ':memory:';
process.env.CRM_DATA_DIR = dir;
process.env.CRM_BACKUP = '0';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { db } = require('../server/db');
const { server } = require('../server/index');
const { seed } = require('../server/seed');
const waWeb = require('../server/wa_web');

// ---- Baileys simulado ----
const sockets = [];
const sent = [];
function fakeLib() {
  return {
    DisconnectReason: { loggedOut: 401, restartRequired: 515, timedOut: 408 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
    useMultiFileAuthState: async (d) => ({ state: { creds: {} }, saveCreds: () => fs.writeFileSync(path.join(d, 'creds.json'), '{}') }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      const sock = {
        ev, user: { id: '595981000111:7@s.whatsapp.net' },
        async sendMessage(jid, content) { sent.push({ jid, text: content.text, at: Date.now() }); return { key: { id: `OUT-${sent.length}` } }; },
        async logout() {}, end() {},
      };
      sockets.push(sock);
      setTimeout(() => ev.emit('connection.update', { qr: 'QR-DE-PRUEBA' }), 5);
      return sock;
    },
  };
}
waWeb._setLib(async () => fakeLib(), async () => ({ toDataURL: async (t) => `data:image/png;base64,${Buffer.from(t).toString('base64')}` }));

let base;
const jar = {};
async function call(who, method, p, body) {
  const res = await fetch(base + p, {
    method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(jar[who] ? { cookie: jar[who] } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
async function login(who, email, password) {
  const r = await call(who, 'POST', '/api/login', { email, password });
  jar[who] = r.headers.get('set-cookie').split(';')[0];
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  const log = console.log; console.log = () => {}; seed(); console.log = log;
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  await login('admin', 'admin@demo.local', 'admin1234');
  await login('carla', 'carla@demo.local', 'vendedor1234');
  await login('maria', 'maria@demo.local', 'vendedor1234');
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

let numberId;

test('crear número tipo WhatsApp Web y conectarlo con QR', async () => {
  const carlaId = db.prepare("SELECT id FROM users WHERE email='carla@demo.local'").get().id;
  const r = await call('admin', 'POST', '/api/wa/numbers', { label: 'Celular Carla', phone_display: '+595 981 000 111', connection_type: 'web', user_ids: [carlaId] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  numberId = r.data.id;
  // Otra vendedora no puede conectar el número de Carla
  assert.equal((await call('maria', 'POST', `/api/wa/numbers/${numberId}/web/connect`, {})).status, 403);
  // Carla sí (lo conecta desde su computadora)
  assert.equal((await call('carla', 'POST', `/api/wa/numbers/${numberId}/web/connect`, {})).status, 200);
  await wait(30);
  let st = (await call('carla', 'GET', `/api/wa/numbers/${numberId}/web/status`)).data;
  assert.equal(st.status, 'qr');
  assert.match(st.qr, /^data:image\/png;base64,/);
  // Escanea el QR: WhatsApp pide reiniciar y luego conecta
  const s1 = sockets.at(-1);
  s1.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } });
  await wait(400);
  sockets.at(-1).ev.emit('connection.update', { connection: 'open' });
  st = (await call('carla', 'GET', `/api/wa/numbers/${numberId}/web/status`)).data;
  assert.equal(st.status, 'connected');
  assert.equal(st.phone, '595981000111');
  const n = (await call('carla', 'GET', '/api/wa/numbers')).data.find((x) => x.id === numberId);
  assert.equal(n.connected, true);
});

test('mensaje entrante real aparece en el chat de la vendedora', async () => {
  const sock = sockets.at(-1);
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { id: 'IN-1', remoteJid: '595971222333@s.whatsapp.net', fromMe: false }, pushName: 'Doña Rosa', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Hola, tienen paracetamol?' } },
    { key: { id: 'G-1', remoteJid: '1203630@g.us', fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'mensaje de grupo' } },
    { key: { id: 'OLD-1', remoteJid: '595971999999@s.whatsapp.net', fromMe: false }, messageTimestamp: 1000, message: { conversation: 'historial viejo' } },
  ] });
  // Contacto identificado por LID con número alternativo
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { id: 'IN-2', remoteJid: '88990011@lid', remoteJidAlt: '595982444555@s.whatsapp.net', fromMe: false }, pushName: 'Juan', messageTimestamp: Math.floor(Date.now() / 1000), message: { imageMessage: { caption: 'esta receta' } } },
  ] });
  const list = (await call('carla', 'GET', '/api/wa/conversations?q=Rosa')).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].awaiting_reply, 1);
  assert.equal(list[0].number_connected, 1);
  const all = (await call('admin', 'GET', '/api/wa/conversations')).data;
  assert.ok(!all.some((c) => c.last_message_preview === 'mensaje de grupo'), 'los grupos no entran');
  assert.ok(!all.some((c) => c.last_message_preview === 'historial viejo'), 'el historial viejo no se importa');
  const juan = all.find((c) => c.contact_phone === '595982444555');
  assert.equal(juan.contact_jid, '88990011@lid');
  assert.equal(juan.last_message_preview, '📷 Imagen: esta receta');
});

test('lo que la vendedora envía desde el celular se ve en el CRM y cuenta como respuesta', async () => {
  const sock = sockets.at(-1);
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { id: 'PHONE-1', remoteJid: '595971222333@s.whatsapp.net', fromMe: true }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Sí, tenemos!' } },
  ] });
  const conv = (await call('carla', 'GET', '/api/wa/conversations?q=Rosa')).data[0];
  assert.equal(conv.awaiting_reply, 0);
  const detail = (await call('carla', 'GET', `/api/wa/conversations/${conv.id}`)).data;
  const last = detail.messages.at(-1);
  assert.equal(last.direction, 'out');
  assert.equal(last.from_phone, 1);
  assert.equal(last.body, 'Sí, tenemos!');
});

test('responder desde el CRM sale por el celular vinculado (también al contacto LID) y los envíos se espacian', async () => {
  const rosa = (await call('carla', 'GET', '/api/wa/conversations?q=Rosa')).data[0];
  const juan = (await call('admin', 'GET', '/api/wa/conversations')).data.find((c) => c.contact_phone === '595982444555');
  const before = sent.length;
  const [a, b] = await Promise.all([
    call('carla', 'POST', `/api/wa/conversations/${rosa.id}/messages`, { body: 'Le preparo 2 cajas' }),
    call('carla', 'POST', `/api/wa/conversations/${juan.id}/messages`, { body: 'Recibido, gracias' }),
  ]);
  assert.equal(a.data.status, 'enviado');
  assert.equal(b.data.status, 'enviado');
  const out = sent.slice(before);
  assert.deepEqual(out.map((x) => x.jid).sort(), ['595971222333@s.whatsapp.net', '88990011@lid'].sort());
  assert.ok(out[1].at - out[0].at >= 1400, `envíos espaciados (${out[1].at - out[0].at} ms)`);
  // El eco de un mensaje enviado desde el CRM no se duplica
  sockets.at(-1).ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { id: 'OUT-' + (before + 1), remoteJid: '595971222333@s.whatsapp.net', fromMe: true }, messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Le preparo 2 cajas' } },
  ] });
  const msgs = (await call('carla', 'GET', `/api/wa/conversations/${rosa.id}`)).data.messages;
  assert.equal(msgs.filter((m) => m.body === 'Le preparo 2 cajas').length, 1);
});

test('el seguimiento a un cliente con número conectado sale solo (sin "a mano")', async () => {
  const { data: c } = await call('admin', 'POST', '/api/clients', { name: 'Rosa Cliente', phone: '+595 971 222 333', owner_id: db.prepare("SELECT id FROM users WHERE email='carla@demo.local'").get().id });
  const r = await call('admin', 'POST', `/api/clients/${c.id}/message`, { channel: 'whatsapp', body: 'Hola {cliente}' });
  assert.equal(r.data.status, 'enviado', JSON.stringify(r.data));
  assert.equal(r.data.provider, 'whatsapp_business');
});

test('si se cierra la sesión desde el celular, el número queda desconectado y los envíos fallan con aviso claro', async () => {
  sockets.at(-1).ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await wait(20);
  const st = (await call('carla', 'GET', `/api/wa/numbers/${numberId}/web/status`)).data;
  assert.equal(st.status, 'disconnected');
  assert.match(st.error, /escanear el código QR/);
  const rosa = (await call('carla', 'GET', '/api/wa/conversations?q=Rosa')).data[0];
  const r = await call('carla', 'POST', `/api/wa/conversations/${rosa.id}/messages`, { body: 'hola?' });
  assert.equal(r.data.status, 'fallido');
  assert.match(r.data.error, /no está conectado/);
});
