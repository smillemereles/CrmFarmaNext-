'use strict';
const { db, tx } = require('./db');
const { hashPassword } = require('./auth');
require('./whatsapp'); // crea las tablas de WhatsApp
const { scoreLead, today, addDays, generateFollowups } = require('./services');

let s = 42;
const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

function insertDefaultTemplates() {
  const insTpl = db.prepare('INSERT INTO templates (name, channel, subject, body, is_default) VALUES (?, ?, ?, ?, ?)');
  insTpl.run('Seguimiento 30 días (email)', 'email', '{cliente}, ¿cómo le fue con su último pedido?',
    'Hola {cliente},\n\nHace {dias} días ({fecha_compra}) recibió su pedido de {productos}. Queríamos saber cómo le fue y si necesita reponer stock.\n\nSi lo desea, le preparamos el mismo pedido con prioridad de entrega. Solo responda este correo.\n\nSaludos,\n{vendedor}\n{mi_empresa}', 1);
  insTpl.run('Seguimiento 30 días (WhatsApp)', 'whatsapp', null,
    '¡Hola {cliente}! 👋 Soy {vendedor} de {mi_empresa}. Hace un mes nos compró {productos}. ¿Quiere que le preparemos la reposición? Le respondo enseguida.', 1);
  insTpl.run('Oferta comprador fijo', 'email', 'Beneficio exclusivo para {empresa}',
    'Hola {cliente},\n\nPor ser cliente frecuente de {mi_empresa} tiene un 5% de descuento en su próximo pedido este mes.\n\nQuedo atento,\n{vendedor}', 0);

}

/**
 * Arranque para una empresa real: sin datos de demo, solo el primer administrador y plantillas base.
 * Requiere CRM_ADMIN_EMAIL y CRM_ADMIN_PASSWORD (mín. 10 caracteres).
 */
function bootstrap() {
  if (db.prepare('SELECT COUNT(*) n FROM users').get().n) return;
  const email = process.env.CRM_ADMIN_EMAIL;
  const pass = process.env.CRM_ADMIN_PASSWORD;
  if (!email || !pass || pass.length < 10) {
    console.error('Primer arranque sin datos de demo: defina CRM_ADMIN_EMAIL y CRM_ADMIN_PASSWORD (mínimo 10 caracteres).');
    process.exit(1);
  }
  tx(() => {
    db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'admin')")
      .run(process.env.CRM_ADMIN_NAME || 'Administrador', email, hashPassword(pass));
    insertDefaultTemplates();
  });
  console.log(`Empresa inicializada. Administrador: ${email}`);
}

function seed() {
  if (db.prepare('SELECT COUNT(*) n FROM users').get().n) {
    console.log('La base ya tiene datos; no se cargó el ejemplo.');
    return;
  }
  const adminPass = process.env.CRM_ADMIN_PASSWORD || 'admin1234';
  db.prepare("UPDATE settings SET value = 'Distribuidora Demo' WHERE key = 'company_name'").run();
  tx(() => {
    const insUser = db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)');
    const admin = Number(insUser.run('Administrador', 'admin@demo.local', hashPassword(adminPass), 'admin').lastInsertRowid);
    const demoPass = hashPassword('vendedor1234');
    // 4 administradores en total (supervisan todos los chats y ventas)
    const gerente = Number(insUser.run('Laura Benítez', 'laura@demo.local', hashPassword(adminPass), 'admin').lastInsertRowid);
    insUser.run('Roberto Sosa', 'roberto@demo.local', hashPassword(adminPass), 'admin');
    insUser.run('Patricia Ríos', 'patricia@demo.local', hashPassword(adminPass), 'admin');
    const sellers = [
      Number(insUser.run('Carla Gómez', 'carla@demo.local', demoPass, 'vendedor').lastInsertRowid),
      Number(insUser.run('María Fernández', 'maria@demo.local', demoPass, 'vendedor').lastInsertRowid),
      Number(insUser.run('Belén Acosta', 'belen@demo.local', demoPass, 'vendedor').lastInsertRowid),
    ];

    // Números de WhatsApp Business en modo simulado (sin token). Se conectan a Meta desde Configuración > WhatsApp.
    const insNum = db.prepare('INSERT INTO wa_numbers (label, phone_display) VALUES (?, ?)');
    const insNU = db.prepare('INSERT INTO wa_number_users (number_id, user_id) VALUES (?, ?)');
    sellers.forEach((sid, i) => {
      const nid = Number(insNum.run(`Ventas ${i + 1}`, `+595 981 50${i} 00${i}`).lastInsertRowid);
      insNU.run(nid, sid);
    });

    insertDefaultTemplates();

    const products = [
      ['Paracetamol 500mg x100', 18], ['Ibuprofeno 400mg x50', 22], ['Amoxicilina 500mg x21', 35], ['Omeprazol 20mg x28', 27],
      ['Alcohol en gel 1L', 9], ['Guantes de nitrilo x100', 14], ['Jeringas 5ml x100', 21], ['Losartán 50mg x30', 31],
      ['Metformina 850mg x60', 24], ['Vitamina C 1g x30', 12], ['Suero fisiológico 500ml x12', 30], ['Termómetro digital', 8],
    ];
    const cities = ['Asunción', 'Luque', 'San Lorenzo', 'Encarnación', 'Ciudad del Este', 'Fernando de la Mora', 'Capiatá'];
    const segments = ['Farmacia', 'Clínica', 'Hospital', 'Distribuidor', 'Laboratorio'];
    const firstNames = ['Ana', 'Pedro', 'Lucía', 'Diego', 'Sofía', 'Martín', 'Valeria', 'Ricardo', 'Paula', 'Andrés', 'Gabriela', 'Hugo', 'Natalia', 'Óscar', 'Carmen', 'Fabián', 'Rocío', 'Iván', 'Elena', 'Tomás', 'Julia', 'Raúl'];
    const lastNames = ['Martínez', 'López', 'Giménez', 'Ruiz', 'Ortiz', 'Duarte', 'Romero', 'Vera', 'Cáceres', 'Ayala', 'Báez', 'Franco'];
    const companies = ['Farmacia Central', 'Clínica San Roque', 'Sanatorio del Sur', 'Farmacia Catedral', 'Hospital Privado Norte', 'Farmacia La Familia', 'Distribuidora Salud+', 'Policlínico Integral', 'Farmacia Punto Farma', 'Centro Médico Vida', 'Farmacia El Ahorro', 'Laboratorio BioLab', 'Clínica Santa Clara', 'Farmacia Nueva', 'Sanatorio Migone', 'Farmacia Del Pueblo', 'Clínica Familiar', 'Hospital Regional'];

    const insClient = db.prepare(`INSERT INTO clients (name, company, email, phone, tax_id, city, segment, owner_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insSale = db.prepare('INSERT INTO sales (client_id, seller_id, date, invoice_number, payment_method, status, total) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insItem = db.prepare('INSERT INTO sale_items (sale_id, product, quantity, unit_price) VALUES (?, ?, ?, ?)');
    const t = today();
    let invoice = 1000;

    companies.forEach((company, i) => {
      const name = `${firstNames[i % firstNames.length]} ${pick(lastNames)}`;
      const owner = sellers[i % sellers.length];
      const slug = company.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]+/g, '');
      const clientId = Number(insClient.run(name, company, `compras@${slug}.com`, `+595 981 ${int(100, 999)} ${int(100, 999)}`,
        `80${int(100000, 999999)}-${int(0, 9)}`, pick(cities), company.split(' ')[0] === 'Farmacia' ? 'Farmacia' : pick(segments), owner,
        addDays(t, -int(220, 400)) + ' 10:00:00').lastInsertRowid);

      // Patrones de compra: algunos clientes compran cada ~3-5 semanas (compradores fijos), otros esporádicamente.
      const regular = i % 3 !== 2;
      const dates = [];
      if (regular) {
        let d = addDays(t, -int(200, 230));
        const gap = int(25, 38);
        while (d < t) { dates.push(d); d = addDays(d, gap + int(-4, 4)); }
        if (i % 4 === 0) dates.pop(); // algunos dejaron de comprar hace un mes -> seguimiento
      } else {
        for (let k = 0; k < int(1, 2); k++) dates.push(addDays(t, -int(5, 200)));
      }
      // Garantizar clientes con compra hace ~30-40 días para mostrar seguimientos
      if (i % 5 === 1) { while (dates.length && dates[dates.length - 1] > addDays(t, -30)) dates.pop(); dates.push(addDays(t, -int(30, 40))); }
      for (const date of dates.sort()) {
        const items = [];
        const n = int(1, 4);
        const used = new Set();
        for (let k = 0; k < n; k++) {
          const [p, price] = pick(products);
          if (used.has(p)) continue;
          used.add(p);
          items.push([p, int(5, 60), price]);
        }
        const total = items.reduce((a, [, q, pr]) => a + q * pr, 0);
        const saleId = Number(insSale.run(clientId, owner, date, `F-${invoice++}`, pick(['Transferencia', 'Crédito 30 días', 'Efectivo', 'Tarjeta']), 'pagada', total).lastInsertRowid);
        for (const [p, q, pr] of items) insItem.run(saleId, p, q, pr);
      }
    });

    const insLead = db.prepare(`INSERT INTO leads (name, company, email, phone, source, status, temperature, estimated_value, score, tags, owner_id, next_action_date, created_at, updated_at)
      VALUES (@name, @company, @email, @phone, @source, @status, @temperature, @estimated_value, @score, @tags, @owner_id, @next_action_date, @created_at, @created_at)`);
    const leadCompanies = ['Farmacia San José', 'Clínica Los Andes', 'Hospital Bautista', 'Farmacia Mburucuyá', 'Sanatorio Italiano', 'Red de Farmacias Unidas', 'Centro Odontológico Smile', 'Clínica Veterinaria Pet', 'Farmacia Herrera', 'Hospital de Clínicas', 'Farmacia Express', 'Clínica Oftalmológica Visión', 'Laboratorio Andino', 'Farmacia Santa Rita', 'Clínica Pediátrica Sol', 'Mutual Médica Unión', 'Farmacia 24hs', 'Geriátrico Las Acacias', 'Farmacia Moderna', 'Policlínico Policial', 'Clínica Deportiva Pro', 'Farmacia Popular'];
    const statuses = ['nuevo', 'nuevo', 'contactado', 'contactado', 'calificado', 'propuesta', 'negociacion', 'ganado', 'perdido'];
    leadCompanies.forEach((company, i) => {
      const lead = {
        name: `${pick(firstNames)} ${pick(lastNames)}`, company,
        email: rnd() > 0.15 ? `contacto${i}@${company.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]+/g, '')}.com` : null,
        phone: rnd() > 0.2 ? `+595 9${int(71, 99)} ${int(100, 999)} ${int(100, 999)}` : null,
        source: pick(['Web', 'Referido', 'Evento', 'Redes sociales', 'Llamada en frío', 'Cliente existente']),
        status: pick(statuses), temperature: pick(['frio', 'tibio', 'tibio', 'caliente']),
        estimated_value: pick([800, 2500, 5000, 12000, 25000, 60000]),
        tags: pick([null, 'licitación', 'cadena', 'volumen alto', 'pago contado']),
        owner_id: i % 7 === 6 ? null : pick([...sellers, gerente]),
        next_action_date: rnd() > 0.4 ? addDays(t, int(-3, 14)) : null,
        created_at: addDays(t, -int(1, 90)) + ' 09:00:00',
      };
      lead.score = scoreLead(lead);
      insLead.run(lead);
    });
    void admin;
  });
  const created = generateFollowups();
  seedChats();
  console.log(`Datos de ejemplo cargados (${created} seguimientos pendientes).`);
  console.log(`  Admins:     admin@, laura@, roberto@, patricia@demo.local / ${adminPass}`);
  console.log('  Vendedoras: carla@, maria@, belen@demo.local / vendedor1234');
}

function seedChats() {
  const { getOrCreateConversation, recordInbound } = require('./whatsapp');
  const numbers = db.prepare('SELECT n.id, nu.user_id FROM wa_numbers n JOIN wa_number_users nu ON nu.number_id = n.id').all();
  const clients = db.prepare('SELECT * FROM clients WHERE phone IS NOT NULL ORDER BY id LIMIT 8').all();
  const ago = (min) => `datetime('now', '-${min} minutes')`;
  const inbound = ['Hola, ¿tienen stock de Amoxicilina 500mg?', 'Buenas, quería repetir el pedido del mes pasado', '¿Me pueden pasar la lista de precios actualizada?',
    'Necesito 20 cajas de guantes para mañana, ¿llegan?', 'Hola! ¿Cuándo me llega la factura?', 'Gracias por la entrega 🙌', '¿Hacen envíos a Encarnación?', 'Quiero sumar alcohol en gel al pedido'];
  clients.forEach((c, i) => {
    const n = numbers[i % numbers.length];
    const conv = getOrCreateConversation(n.id, c.phone, c.name);
    db.prepare('UPDATE wa_conversations SET client_id = ?, assigned_user_id = ? WHERE id = ?').run(c.id, n.user_id, conv.id);
    const insMsg = (dir, body, min, userId) => db.prepare(`INSERT INTO wa_messages (conversation_id, direction, body, status, user_id, created_at)
      VALUES (?, ?, ?, ?, ?, ${ago(min)})`).run(conv.id, dir, body, dir === 'in' ? 'recibido' : 'leido', userId ?? null);
    insMsg('out', `Hola ${c.name.split(' ')[0]}, gracias por su compra. Cualquier cosa me escribe por acá.`, 60 * 24 * 3, n.user_id);
    insMsg('in', 'Perfecto, gracias', 60 * 24 * 3 - 5);
    recordInbound(db.prepare('SELECT * FROM wa_conversations WHERE id = ?').get(conv.id), inbound[i], null);
    // Distintos tiempos de espera para mostrar alertas de demora
    const wait = [3, 12, 45, 95, 0, 0, 180, 20][i];
    if (wait) {
      db.prepare(`UPDATE wa_conversations SET waiting_since = ${ago(wait)}, last_inbound_at = ${ago(wait)}, last_message_at = ${ago(wait)} WHERE id = ?`).run(conv.id);
      db.prepare(`UPDATE wa_messages SET created_at = ${ago(wait)} WHERE id = (SELECT MAX(id) FROM wa_messages WHERE conversation_id = ?)`).run(conv.id);
    } else {
      insMsg('out', '¡Con gusto! Ya lo coordino y le confirmo en un rato.', 1, n.user_id);
      db.prepare("UPDATE wa_conversations SET awaiting_reply = 0, waiting_since = NULL, unread = 0, last_message_preview = '¡Con gusto! Ya lo coordino y le confirmo en un rato.' WHERE id = ?").run(conv.id);
      db.prepare('INSERT INTO wa_response_times (conversation_id, user_id, seconds) VALUES (?, ?, ?)').run(conv.id, n.user_id, 240 + i * 60);
    }
  });
}

if (require.main === module) seed();
module.exports = { seed, bootstrap, insertDefaultTemplates };
