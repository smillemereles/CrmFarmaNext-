'use strict';
const { db, getSettings, setSetting, tx, audit, SAAS } = require('./db');
const platform = () => require('./platform'); // solo en modo SaaS
const { createRouter, HttpError } = require('./http');
const auth = require('./auth');
const svc = require('./services');

const api = createRouter();

// ---------- Helpers ----------
const LEAD_STATUSES = ['nuevo', 'contactado', 'calificado', 'propuesta', 'negociacion', 'ganado', 'perdido'];
const TEMPS = ['frio', 'tibio', 'caliente'];

const isManager = (u) => u.role === 'admin' || u.role === 'gerente';
function requireRole(...roles) {
  return (ctx) => { if (!roles.includes(ctx.user.role)) throw new HttpError(403, 'No tiene permisos para esta acción'); };
}
const managerOnly = requireRole('admin', 'gerente');
const adminOnly = requireRole('admin');

function str(v, max = 500) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function num(v, def = 0) {
  if (v == null || v === '') return def;
  if (typeof v === 'number') return Number.isFinite(v) ? v : def;
  const n = Number(String(v).replace(/[^\d.,-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : def;
}
function isoDate(v, def) {
  const s = str(v, 30);
  if (!s) return def;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/); // dd/mm/aaaa
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  throw new HttpError(400, `Fecha inválida: ${s}`);
}
function need(v, label) {
  if (v == null || v === '') throw new HttpError(400, `El campo "${label}" es obligatorio`);
  return v;
}
function getOr404(sql, id, label) {
  const row = db.prepare(sql).get(id);
  if (!row) throw new HttpError(404, `${label} no encontrado`);
  return row;
}
function canSeeLead(user, lead) {
  return isManager(user) || lead.owner_id === user.id || lead.owner_id == null;
}

const PUBLIC_SETTING_KEYS = ['company_name', 'currency', 'brand_color', 'logo_url', 'segments', 'lead_sources', 'payment_methods',
  'followup_days', 'fixed_min_purchases', 'fixed_window_days'];
const publicSettings = (st) => Object.fromEntries(PUBLIC_SETTING_KEYS.map((k) => [k, st[k]]));

// ---------- Auth ----------
// Límite de intentos: 8 fallos por IP+email cada 15 minutos.
const loginFails = new Map();
function checkLoginRate(key) {
  const now = Date.now();
  const rec = loginFails.get(key);
  if (rec && rec.until > now && rec.count >= 8) throw new HttpError(429, 'Demasiados intentos. Espere 15 minutos e intente de nuevo.');
  if (rec && rec.until <= now) loginFails.delete(key);
}
function registerLoginFail(key) {
  const rec = loginFails.get(key) || { count: 0, until: Date.now() + 15 * 60e3 };
  rec.count++;
  loginFails.set(key, rec);
  if (loginFails.size > 10000) loginFails.clear();
}

api.post('/api/login', (ctx) => {
  const { body, res, req } = ctx;
  const rateKey = `${req.socket.remoteAddress}|${String(body.email || '').toLowerCase()}`;
  checkLoginRate(rateKey);
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(body.email || '').trim());
  if (!user || !user.active || !auth.verifyPassword(body.password || '', user.password_hash)) {
    registerLoginFail(rateKey);
    throw new HttpError(401, 'Email o contraseña incorrectos');
  }
  loginFails.delete(rateKey);
  const { token, maxAge } = auth.createSession(user.id);
  if (SAAS) {
    platform().setTenantCookies(res, req, ctx.tenant.slug, token, maxAge);
  } else {
    const secure = process.env.CRM_SECURE_COOKIE === '1' || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('set-cookie', `crm_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
  }
  audit(user.id, 'login', 'user', user.id);
  return { id: user.id, name: user.name, email: user.email, role: user.role };
});

api.post('/api/logout', ({ user, res }) => {
  if (user) auth.destroySession(user.token);
  res.setHeader('set-cookie', ['crm_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0', 'crm_tenant=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0']);
  return { ok: true };
});

api.get('/api/me', ({ user, tenant }) => {
  const { token, ...u } = user;
  const st = getSettings();
  return { user: u, settings: publicSettings(st), tenant: tenant ? platform().tenantInfo(tenant) : null };
});

/** Datos de marca visibles antes de iniciar sesión (pantalla de login). */
api.get('/api/branding', () => {
  const st = getSettings();
  return { company_name: st.company_name, brand_color: st.brand_color, logo_url: st.logo_url };
});

api.get('/api/health', () => ({ ok: true, time: new Date().toISOString() }));

// ---------- Dashboard ----------
api.get('/api/dashboard', ({ user }) => {
  svc.generateFollowups();
  const mine = !isManager(user);
  const sellerFilter = mine ? 'AND seller_id = ' + Number(user.id) : '';
  const ownerFilter = mine ? 'AND (owner_id = ' + Number(user.id) + ' OR owner_id IS NULL)' : '';
  const t = svc.today();
  const monthStart = t.slice(0, 8) + '01';
  const prev = new Date(t + 'T12:00:00'); prev.setMonth(prev.getMonth() - 1);
  const prevStart = prev.toISOString().slice(0, 8) + '01';
  const prevEnd = svc.addDays(monthStart, -1);

  const sum = (from, to) => db.prepare(`SELECT COALESCE(SUM(total),0) t, COUNT(*) n FROM sales WHERE status != 'anulada' AND date BETWEEN ? AND ? ${sellerFilter}`).get(from, to);
  const cur = sum(monthStart, t);
  const last = sum(prevStart, prevEnd);

  const monthly = db.prepare(`
    SELECT substr(date,1,7) AS month, SUM(total) AS total, COUNT(*) AS count FROM sales
    WHERE status != 'anulada' AND date >= ? ${sellerFilter} GROUP BY month ORDER BY month`).all(svc.addDays(monthStart, -330).slice(0, 8) + '01');

  const leadsByStatus = db.prepare(`SELECT status, COUNT(*) n, COALESCE(SUM(estimated_value),0) v FROM leads WHERE 1=1 ${ownerFilter} GROUP BY status`).all();
  const leadsByTemp = db.prepare(`SELECT temperature, COUNT(*) n FROM leads WHERE status NOT IN ('ganado','perdido') ${ownerFilter} GROUP BY temperature`).all();
  const closed = db.prepare(`SELECT SUM(status='ganado') w, SUM(status='perdido') l FROM leads WHERE 1=1 ${ownerFilter}`).get();
  const pipeline = db.prepare(`SELECT COALESCE(SUM(estimated_value),0) v FROM leads WHERE status NOT IN ('ganado','perdido') ${ownerFilter}`).get().v;

  const topSellers = mine ? [] : db.prepare(`
    SELECT u.name, COALESCE(SUM(s.total),0) total, COUNT(s.id) n FROM sales s JOIN users u ON u.id = s.seller_id
    WHERE s.status != 'anulada' AND s.date >= ? GROUP BY u.id ORDER BY total DESC LIMIT 5`).all(monthStart);

  const clients = svc.clientStatsQuery();
  const topClients = [...clients].sort((a, b) => b.total_spent - a.total_spent).slice(0, 5)
    .map(({ id, name, company, total_spent, purchases }) => ({ id, name, company, total_spent, purchases }));

  const pendingFollowups = db.prepare(`SELECT COUNT(*) n FROM followups f JOIN clients c ON c.id = f.client_id LEFT JOIN sales s ON s.id = f.sale_id
    WHERE f.status = 'pendiente' AND f.due_date <= ? ${mine ? 'AND (c.owner_id = ? OR s.seller_id = ?)' : ''}`).get(t, ...(mine ? [user.id, user.id] : [])).n;
  const hotLeads = db.prepare(`
    SELECT l.id, l.name, l.company, l.score, l.estimated_value, l.status, l.next_action_date FROM leads l
    WHERE l.status NOT IN ('ganado','perdido') ${ownerFilter.replace(/owner_id/g, 'l.owner_id')}
    ORDER BY l.score DESC, l.estimated_value DESC LIMIT 6`).all();

  return {
    month: { total: cur.t, count: cur.n, prev_total: last.t, prev_count: last.n },
    monthly,
    leads_by_status: leadsByStatus,
    leads_by_temp: leadsByTemp,
    win_rate: (closed.w || 0) + (closed.l || 0) ? (closed.w || 0) / ((closed.w || 0) + (closed.l || 0)) : null,
    pipeline_value: pipeline,
    clients_total: clients.length,
    fixed_buyers: clients.filter((c) => c.is_fixed_buyer).length,
    top_sellers: topSellers,
    top_clients: topClients,
    pending_followups: pendingFollowups,
    hot_leads: hotLeads.map((l) => ({ ...l, grade: svc.leadGrade(l.score) })),
  };
});

// ---------- Usuarios ----------
api.get('/api/users', () => db.prepare('SELECT id, name, email, role, active, created_at FROM users ORDER BY name').all());

api.post('/api/users', adminOnly, ({ body, user, tenant }) => {
  const role = ['admin', 'gerente', 'vendedor'].includes(body.role) ? body.role : 'vendedor';
  if (String(body.password || '').length < 8) throw new HttpError(400, 'La contraseña debe tener al menos 8 caracteres');
  const maxUsers = Number(getSettings().max_users) || 0;
  if (maxUsers && db.prepare('SELECT COUNT(*) n FROM users WHERE active = 1').get().n >= maxUsers) {
    throw new HttpError(402, `Su plan permite hasta ${maxUsers} usuarios activos. Desactive uno o mejore el plan.`);
  }
  if (SAAS) platform().assertEmailAvailable(str(body.email, 200) || '', tenant.slug);
  try {
    const r = db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(need(str(body.name, 120), 'Nombre'), need(str(body.email, 200), 'Email'), auth.hashPassword(body.password), role);
    audit(user.id, 'crear', 'user', Number(r.lastInsertRowid), { role });
    if (SAAS) platform().indexUser(str(body.email, 200), tenant.slug);
    return { id: Number(r.lastInsertRowid) };
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'Ya existe un usuario con ese email');
    throw e;
  }
});

api.put('/api/users/:id', adminOnly, ({ body, params, user, tenant }) => {
  const u = getOr404('SELECT * FROM users WHERE id = ?', params.id, 'Usuario');
  const newEmail = str(body.email, 200) || u.email;
  if (SAAS) platform().assertEmailAvailable(newEmail, tenant.slug, u.email);
  const maxUsers = Number(getSettings().max_users) || 0;
  if (maxUsers && !u.active && body.active && db.prepare('SELECT COUNT(*) n FROM users WHERE active = 1').get().n >= maxUsers) {
    throw new HttpError(402, `Su plan permite hasta ${maxUsers} usuarios activos.`);
  }
  const role = ['admin', 'gerente', 'vendedor'].includes(body.role) ? body.role : u.role;
  const active = body.active == null ? u.active : body.active ? 1 : 0;
  if (u.id === user.id && (role !== 'admin' || !active)) throw new HttpError(400, 'No puede quitarse permisos de administrador a sí mismo');
  db.prepare('UPDATE users SET name = ?, email = ?, role = ?, active = ? WHERE id = ?')
    .run(str(body.name, 120) || u.name, str(body.email, 200) || u.email, role, active, u.id);
  if (body.password) {
    if (String(body.password).length < 8) throw new HttpError(400, 'La contraseña debe tener al menos 8 caracteres');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(body.password), u.id);
  }
  if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  if (SAAS) platform().indexUser(newEmail, tenant.slug, u.email);
  audit(user.id, 'editar', 'user', u.id, { role, active });
  return { ok: true };
});

// ---------- Leads ----------
function leadFromBody(body, existing = {}) {
  const lead = {
    name: str(body.name, 160) ?? existing.name,
    company: body.company !== undefined ? str(body.company, 160) : existing.company,
    email: body.email !== undefined ? str(body.email, 200) : existing.email,
    phone: body.phone !== undefined ? str(body.phone, 60) : existing.phone,
    source: body.source !== undefined ? str(body.source, 60) : existing.source,
    status: LEAD_STATUSES.includes(body.status) ? body.status : existing.status || 'nuevo',
    temperature: TEMPS.includes(body.temperature) ? body.temperature : existing.temperature || 'tibio',
    estimated_value: body.estimated_value !== undefined ? num(body.estimated_value) : existing.estimated_value || 0,
    tags: body.tags !== undefined ? str(body.tags, 300) : existing.tags,
    owner_id: body.owner_id !== undefined ? (body.owner_id ? Number(body.owner_id) : null) : existing.owner_id ?? null,
    lost_reason: body.lost_reason !== undefined ? str(body.lost_reason, 300) : existing.lost_reason,
    next_action_date: body.next_action_date !== undefined ? isoDate(body.next_action_date, null) : existing.next_action_date,
    notes: body.notes !== undefined ? str(body.notes, 5000) : existing.notes,
  };
  need(lead.name, 'Nombre');
  for (const k of Object.keys(lead)) if (lead[k] === undefined) lead[k] = null;
  lead.score = svc.scoreLead(lead);
  return lead;
}

api.get('/api/leads', ({ user, query }) => {
  const where = ['1=1'];
  const p = [];
  if (!isManager(user)) { where.push('(l.owner_id = ? OR l.owner_id IS NULL)'); p.push(user.id); }
  if (query.status) { where.push('l.status = ?'); p.push(query.status); }
  if (query.temperature) { where.push('l.temperature = ?'); p.push(query.temperature); }
  if (query.owner) { where.push('l.owner_id = ?'); p.push(Number(query.owner)); }
  if (query.source) { where.push('l.source = ?'); p.push(query.source); }
  if (query.q) {
    where.push('(l.name LIKE ? OR l.company LIKE ? OR l.email LIKE ? OR l.phone LIKE ? OR l.tags LIKE ?)');
    const q = `%${query.q}%`; p.push(q, q, q, q, q);
  }
  const rows = db.prepare(`SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id = l.owner_id
    WHERE ${where.join(' AND ')} ORDER BY l.score DESC, l.updated_at DESC LIMIT 2000`).all(...p);
  const out = rows.map((l) => ({ ...l, grade: svc.leadGrade(l.score) }));
  return query.grade ? out.filter((l) => l.grade === query.grade) : out;
});

api.get('/api/leads/sources', () => db.prepare("SELECT DISTINCT source FROM leads WHERE source IS NOT NULL ORDER BY source").all().map((r) => r.source));

api.get('/api/leads/export', ({ user, res }) => {
  const rows = db.prepare(`SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id = l.owner_id
    ${isManager(user) ? '' : 'WHERE l.owner_id = ' + Number(user.id)} ORDER BY l.id`).all()
    .map((l) => ({ ...l, grade: svc.leadGrade(l.score) }));
  const csv = svc.toCSV(rows, [
    { key: 'id', label: 'id' }, { key: 'name', label: 'nombre' }, { key: 'company', label: 'empresa' },
    { key: 'email', label: 'email' }, { key: 'phone', label: 'telefono' }, { key: 'source', label: 'fuente' },
    { key: 'status', label: 'estado' }, { key: 'temperature', label: 'temperatura' }, { key: 'score', label: 'puntaje' },
    { key: 'grade', label: 'clase' }, { key: 'estimated_value', label: 'valor_estimado' }, { key: 'owner_name', label: 'responsable' },
    { key: 'tags', label: 'etiquetas' }, { key: 'created_at', label: 'creado' },
  ]);
  res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="leads.csv"' });
  res.end(csv);
});

api.post('/api/leads/import', ({ body, user }) => {
  const rows = svc.parseCSV(body.csv || '');
  if (!rows.length) throw new HttpError(400, 'El archivo CSV está vacío');
  const ins = db.prepare(`INSERT INTO leads (name, company, email, phone, source, status, temperature, estimated_value, score, tags, owner_id, notes)
    VALUES (@name, @company, @email, @phone, @source, @status, @temperature, @estimated_value, @score, @tags, @owner_id, @notes)`);
  const errors = [];
  let created = 0;
  tx(() => {
    rows.forEach((r, i) => {
      try {
        const lead = leadFromBody({
          name: r.nombre || r.name, company: r.empresa || r.company, email: r.email, phone: r.telefono || r.phone,
          source: r.fuente || r.source, status: r.estado || r.status, temperature: r.temperatura || r.temperature,
          estimated_value: r.valor_estimado || r.valor || r.estimated_value, tags: r.etiquetas || r.tags,
          notes: r.notas || r.notes, owner_id: user.id,
        });
        ins.run(lead);
        created++;
      } catch (e) { errors.push(`Fila ${i + 2}: ${e.message}`); }
    });
  });
  audit(user.id, 'importar', 'lead', null, { created, errors: errors.length });
  return { created, errors };
});

api.post('/api/leads', ({ body, user }) => {
  const lead = leadFromBody({ owner_id: user.id, ...body });
  const r = db.prepare(`INSERT INTO leads (name, company, email, phone, source, status, temperature, estimated_value, score, tags, owner_id, lost_reason, next_action_date, notes)
    VALUES (@name, @company, @email, @phone, @source, @status, @temperature, @estimated_value, @score, @tags, @owner_id, @lost_reason, @next_action_date, @notes)`).run(lead);
  const id = Number(r.lastInsertRowid);
  audit(user.id, 'crear', 'lead', id);
  return { id };
});

api.get('/api/leads/:id', ({ params, user }) => {
  const lead = getOr404('SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE l.id = ?', params.id, 'Lead');
  if (!canSeeLead(user, lead)) throw new HttpError(403, 'No tiene acceso a este lead');
  const activities = db.prepare(`SELECT a.*, u.name AS user_name FROM activities a LEFT JOIN users u ON u.id = a.user_id
    WHERE entity_type = 'lead' AND entity_id = ? ORDER BY a.created_at DESC, a.id DESC`).all(lead.id);
  return { ...lead, grade: svc.leadGrade(lead.score), activities };
});

api.put('/api/leads/:id', ({ params, body, user }) => {
  const existing = getOr404('SELECT * FROM leads WHERE id = ?', params.id, 'Lead');
  if (!canSeeLead(user, existing)) throw new HttpError(403, 'No tiene acceso a este lead');
  if (!isManager(user) && body.owner_id !== undefined && Number(body.owner_id) !== user.id) delete body.owner_id;
  const lead = leadFromBody(body, existing);
  db.prepare(`UPDATE leads SET name=@name, company=@company, email=@email, phone=@phone, source=@source, status=@status,
    temperature=@temperature, estimated_value=@estimated_value, score=@score, tags=@tags, owner_id=@owner_id,
    lost_reason=@lost_reason, next_action_date=@next_action_date, notes=@notes, updated_at=datetime('now') WHERE id=@id`)
    .run({ ...lead, id: existing.id });
  if (existing.status !== lead.status) {
    db.prepare("INSERT INTO activities (entity_type, entity_id, user_id, type, content) VALUES ('lead', ?, ?, 'estado', ?)")
      .run(existing.id, user.id, `Estado: ${existing.status} → ${lead.status}`);
  }
  audit(user.id, 'editar', 'lead', existing.id);
  return { ok: true, score: lead.score, grade: svc.leadGrade(lead.score) };
});

api.delete('/api/leads/:id', ({ params, user }) => {
  const lead = getOr404('SELECT * FROM leads WHERE id = ?', params.id, 'Lead');
  if (!isManager(user) && lead.owner_id !== user.id) throw new HttpError(403, 'Solo el responsable o un gerente puede eliminarlo');
  db.prepare('DELETE FROM leads WHERE id = ?').run(lead.id);
  db.prepare("DELETE FROM activities WHERE entity_type = 'lead' AND entity_id = ?").run(lead.id);
  audit(user.id, 'eliminar', 'lead', lead.id, { name: lead.name });
  return { ok: true };
});

/** Convierte un lead en cliente (o lo vincula a uno existente por email) y lo marca como ganado. */
api.post('/api/leads/:id/convert', ({ params, user }) => {
  const lead = getOr404('SELECT * FROM leads WHERE id = ?', params.id, 'Lead');
  if (!canSeeLead(user, lead)) throw new HttpError(403, 'No tiene acceso a este lead');
  const clientId = tx(() => {
    let client = lead.client_id ? db.prepare('SELECT id FROM clients WHERE id = ?').get(lead.client_id) : null;
    if (!client && lead.email) client = db.prepare('SELECT id FROM clients WHERE email = ? COLLATE NOCASE').get(lead.email);
    let id = client?.id;
    if (!id) {
      id = Number(db.prepare('INSERT INTO clients (name, company, email, phone, owner_id, notes) VALUES (?, ?, ?, ?, ?, ?)')
        .run(lead.name, lead.company, lead.email, lead.phone, lead.owner_id ?? user.id, lead.notes).lastInsertRowid);
    }
    const score = svc.scoreLead({ ...lead, status: 'ganado' });
    db.prepare("UPDATE leads SET status = 'ganado', client_id = ?, score = ?, updated_at = datetime('now') WHERE id = ?").run(id, score, lead.id);
    db.prepare("INSERT INTO activities (entity_type, entity_id, user_id, type, content) VALUES ('lead', ?, ?, 'estado', 'Convertido en cliente')")
      .run(lead.id, user.id);
    return id;
  });
  audit(user.id, 'convertir', 'lead', lead.id, { client_id: clientId });
  return { client_id: clientId };
});

// ---------- Actividades ----------
api.post('/api/activities', ({ body, user }) => {
  const type = ['nota', 'llamada', 'reunion', 'email', 'whatsapp', 'tarea'].includes(body.type) ? body.type : 'nota';
  if (!['lead', 'client'].includes(body.entity_type)) throw new HttpError(400, 'Entidad inválida');
  const r = db.prepare('INSERT INTO activities (entity_type, entity_id, user_id, type, content) VALUES (?, ?, ?, ?, ?)')
    .run(body.entity_type, Number(body.entity_id), user.id, type, need(str(body.content, 5000), 'Contenido'));
  if (body.entity_type === 'lead') db.prepare("UPDATE leads SET updated_at = datetime('now') WHERE id = ?").run(Number(body.entity_id));
  return { id: Number(r.lastInsertRowid) };
});

// ---------- Clientes ----------
function clientFromBody(body, existing = {}) {
  const pick = (k, max) => (body[k] !== undefined ? str(body[k], max) : existing[k] ?? null);
  return {
    name: need(pick('name', 160), 'Nombre'),
    company: pick('company', 160), email: pick('email', 200), phone: pick('phone', 60),
    tax_id: pick('tax_id', 40), city: pick('city', 100), segment: pick('segment', 60), notes: pick('notes', 5000),
    is_fixed: body.is_fixed !== undefined ? (body.is_fixed ? 1 : 0) : existing.is_fixed ?? 0,
    followup_opt_out: body.followup_opt_out !== undefined ? (body.followup_opt_out ? 1 : 0) : existing.followup_opt_out ?? 0,
    owner_id: body.owner_id !== undefined ? (body.owner_id ? Number(body.owner_id) : null) : existing.owner_id ?? null,
  };
}

api.get('/api/clients', ({ query }) => {
  let rows = svc.clientStatsQuery();
  if (query.q) {
    const q = String(query.q).toLowerCase();
    rows = rows.filter((c) => [c.name, c.company, c.email, c.phone, c.tax_id, c.city].some((v) => String(v || '').toLowerCase().includes(q)));
  }
  if (query.fixed === '1') rows = rows.filter((c) => c.is_fixed_buyer);
  if (query.segment) rows = rows.filter((c) => c.segment === query.segment);
  return rows;
});

api.get('/api/clients/export', ({ res }) => {
  const csv = svc.toCSV(svc.clientStatsQuery(), [
    { key: 'id', label: 'id' }, { key: 'name', label: 'nombre' }, { key: 'company', label: 'empresa' },
    { key: 'email', label: 'email' }, { key: 'phone', label: 'telefono' }, { key: 'tax_id', label: 'ruc' },
    { key: 'city', label: 'ciudad' }, { key: 'segment', label: 'segmento' }, { key: 'purchases', label: 'compras' },
    { key: 'total_spent', label: 'total_comprado' }, { key: 'last_purchase', label: 'ultima_compra' },
    { key: 'is_fixed_buyer', label: 'comprador_fijo' },
  ]);
  res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="clientes.csv"' });
  res.end(csv);
});

api.post('/api/clients', ({ body, user }) => {
  const c = clientFromBody({ owner_id: user.id, ...body });
  const r = db.prepare(`INSERT INTO clients (name, company, email, phone, tax_id, city, segment, is_fixed, followup_opt_out, owner_id, notes)
    VALUES (@name, @company, @email, @phone, @tax_id, @city, @segment, @is_fixed, @followup_opt_out, @owner_id, @notes)`).run(c);
  const id = Number(r.lastInsertRowid);
  audit(user.id, 'crear', 'client', id);
  return { id };
});

api.get('/api/clients/:id', ({ params }) => {
  const [client] = svc.clientStatsQuery('WHERE c.id = ?', [Number(params.id)]);
  if (!client) throw new HttpError(404, 'Cliente no encontrado');
  const sales = db.prepare(`SELECT s.*, u.name AS seller_name,
      (SELECT group_concat(product, ', ') FROM sale_items WHERE sale_id = s.id) AS products
    FROM sales s LEFT JOIN users u ON u.id = s.seller_id WHERE s.client_id = ? ORDER BY s.date DESC, s.id DESC`).all(client.id);
  const activities = db.prepare(`SELECT a.*, u.name AS user_name FROM activities a LEFT JOIN users u ON u.id = a.user_id
    WHERE entity_type = 'client' AND entity_id = ? ORDER BY a.created_at DESC, a.id DESC LIMIT 100`).all(client.id);
  const messages = db.prepare(`SELECT m.*, u.name AS user_name FROM messages m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.client_id = ? ORDER BY m.created_at DESC LIMIT 50`).all(client.id);
  const topProducts = db.prepare(`SELECT i.product, SUM(i.quantity) qty, SUM(i.quantity * i.unit_price) total FROM sale_items i
    JOIN sales s ON s.id = i.sale_id WHERE s.client_id = ? AND s.status != 'anulada' GROUP BY i.product ORDER BY total DESC LIMIT 5`).all(client.id);
  return { ...client, sales, activities, messages, top_products: topProducts };
});

api.put('/api/clients/:id', ({ params, body, user }) => {
  const existing = getOr404('SELECT * FROM clients WHERE id = ?', params.id, 'Cliente');
  const c = clientFromBody(body, existing);
  db.prepare(`UPDATE clients SET name=@name, company=@company, email=@email, phone=@phone, tax_id=@tax_id, city=@city, segment=@segment,
    is_fixed=@is_fixed, followup_opt_out=@followup_opt_out, owner_id=@owner_id, notes=@notes, updated_at=datetime('now') WHERE id=@id`)
    .run({ ...c, id: existing.id });
  audit(user.id, 'editar', 'client', existing.id);
  return { ok: true };
});

api.delete('/api/clients/:id', managerOnly, ({ params, user }) => {
  const c = getOr404('SELECT * FROM clients WHERE id = ?', params.id, 'Cliente');
  db.prepare('DELETE FROM clients WHERE id = ?').run(c.id);
  db.prepare("DELETE FROM activities WHERE entity_type = 'client' AND entity_id = ?").run(c.id);
  audit(user.id, 'eliminar', 'client', c.id, { name: c.name });
  return { ok: true };
});

api.post('/api/clients/:id/message', async ({ params, body, user }) => {
  getOr404('SELECT id FROM clients WHERE id = ?', params.id, 'Cliente');
  const channel = ['email', 'whatsapp', 'sms'].includes(body.channel) ? body.channel : 'email';
  const ctx = svc.templateContext(Number(params.id));
  return svc.sendMessage({
    clientId: Number(params.id), channel, userId: user.id,
    subject: svc.renderTemplate(str(body.subject, 300), ctx),
    body: svc.renderTemplate(need(str(body.body, 5000), 'Mensaje'), ctx),
  });
});

// ---------- Ventas ----------
function saleItemsFromBody(items) {
  const list = (Array.isArray(items) ? items : []).map((i) => ({
    product: str(i.product, 200), quantity: num(i.quantity, 1), unit_price: num(i.unit_price, 0),
  })).filter((i) => i.product);
  if (!list.length) throw new HttpError(400, 'Agregue al menos un producto');
  return list;
}

function insertSale(sale, items, userId) {
  const total = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
  const r = db.prepare(`INSERT INTO sales (client_id, seller_id, lead_id, date, invoice_number, payment_method, status, total, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sale.client_id, sale.seller_id, sale.lead_id ?? null, sale.date, sale.invoice_number ?? null, sale.payment_method ?? null,
      sale.status || 'pagada', total, sale.notes ?? null);
  const id = Number(r.lastInsertRowid);
  const insItem = db.prepare('INSERT INTO sale_items (sale_id, product, quantity, unit_price) VALUES (?, ?, ?, ?)');
  for (const i of items) insItem.run(id, i.product, i.quantity, i.unit_price);
  db.prepare("INSERT INTO activities (entity_type, entity_id, user_id, type, content) VALUES ('client', ?, ?, 'venta', ?)")
    .run(sale.client_id, userId, `Venta #${id} registrada`);
  return id;
}

api.get('/api/sales', ({ query, user }) => {
  const where = ['1=1'];
  const p = [];
  if (!isManager(user)) { where.push('s.seller_id = ?'); p.push(user.id); }
  if (query.from) { where.push('s.date >= ?'); p.push(query.from); }
  if (query.to) { where.push('s.date <= ?'); p.push(query.to); }
  if (query.client) { where.push('s.client_id = ?'); p.push(Number(query.client)); }
  if (query.seller) { where.push('s.seller_id = ?'); p.push(Number(query.seller)); }
  if (query.status) { where.push('s.status = ?'); p.push(query.status); }
  if (query.q) {
    where.push(`(c.name LIKE ? OR c.company LIKE ? OR s.invoice_number LIKE ? OR EXISTS (SELECT 1 FROM sale_items i WHERE i.sale_id = s.id AND i.product LIKE ?))`);
    const q = `%${query.q}%`; p.push(q, q, q, q);
  }
  return db.prepare(`SELECT s.*, c.name AS client_name, c.company AS client_company, u.name AS seller_name,
      (SELECT group_concat(product, ', ') FROM sale_items WHERE sale_id = s.id) AS products
    FROM sales s JOIN clients c ON c.id = s.client_id LEFT JOIN users u ON u.id = s.seller_id
    WHERE ${where.join(' AND ')} ORDER BY s.date DESC, s.id DESC LIMIT 2000`).all(...p);
});

api.get('/api/sales/products', () =>
  db.prepare(`SELECT product, ROUND(AVG(unit_price), 2) AS price FROM sale_items GROUP BY product ORDER BY COUNT(*) DESC LIMIT 300`).all());

api.get('/api/sales/export', ({ user, res }) => {
  const rows = db.prepare(`SELECT s.date, s.id, s.invoice_number, c.name AS client, c.email, c.phone, u.name AS seller, s.status,
      i.product, i.quantity, i.unit_price, (i.quantity * i.unit_price) AS subtotal
    FROM sales s JOIN clients c ON c.id = s.client_id LEFT JOIN users u ON u.id = s.seller_id JOIN sale_items i ON i.sale_id = s.id
    ${isManager(user) ? '' : 'WHERE s.seller_id = ' + Number(user.id)} ORDER BY s.date DESC, s.id`).all();
  const csv = svc.toCSV(rows, [
    { key: 'date', label: 'fecha' }, { key: 'id', label: 'venta' }, { key: 'invoice_number', label: 'factura' },
    { key: 'client', label: 'cliente' }, { key: 'email', label: 'email' }, { key: 'phone', label: 'telefono' },
    { key: 'seller', label: 'vendedor' }, { key: 'status', label: 'estado' }, { key: 'product', label: 'producto' },
    { key: 'quantity', label: 'cantidad' }, { key: 'unit_price', label: 'precio_unitario' }, { key: 'subtotal', label: 'subtotal' },
  ]);
  res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="ventas.csv"' });
  res.end(csv);
});

/**
 * Importación masiva de ventas. Columnas: fecha, cliente, email, telefono, producto, cantidad, precio_unitario,
 * y opcionales factura, empresa, vendedor (email). Filas con la misma factura (o mismo cliente+fecha sin factura) se agrupan en una venta.
 */
api.post('/api/sales/import', ({ body, user }) => {
  const rows = svc.parseCSV(body.csv || '');
  if (!rows.length) throw new HttpError(400, 'El archivo CSV está vacío');
  const errors = [];
  const groups = new Map();
  rows.forEach((r, i) => {
    try {
      const clientName = need(str(r.cliente || r.client || r.nombre), 'cliente');
      const date = isoDate(r.fecha || r.date, null);
      need(date, 'fecha');
      const product = need(str(r.producto || r.product), 'producto');
      const key = r.factura || r.invoice ? `f:${r.factura || r.invoice}` : `c:${(r.email || clientName).toLowerCase()}|${date}`;
      if (!groups.has(key)) groups.set(key, { row: r, clientName, date, items: [] });
      groups.get(key).items.push({ product, quantity: num(r.cantidad || r.quantity, 1), unit_price: num(r.precio_unitario || r.precio || r.unit_price, 0) });
    } catch (e) { errors.push(`Fila ${i + 2}: ${e.message}`); }
  });
  let createdSales = 0;
  let createdClients = 0;
  tx(() => {
    for (const g of groups.values()) {
      const r = g.row;
      const email = str(r.email, 200);
      let client = email ? db.prepare('SELECT id FROM clients WHERE email = ? COLLATE NOCASE').get(email) : null;
      if (!client) client = db.prepare('SELECT id FROM clients WHERE name = ? COLLATE NOCASE').get(g.clientName);
      if (!client) {
        client = { id: Number(db.prepare('INSERT INTO clients (name, company, email, phone, owner_id) VALUES (?, ?, ?, ?, ?)')
          .run(g.clientName, str(r.empresa || r.company), email, str(r.telefono || r.phone, 60), user.id).lastInsertRowid) };
        createdClients++;
      }
      let sellerId = user.id;
      if (isManager(user) && r.vendedor) {
        const s = db.prepare('SELECT id FROM users WHERE email = ? OR name = ?').get(r.vendedor, r.vendedor);
        if (s) sellerId = s.id;
      }
      insertSale({ client_id: client.id, seller_id: sellerId, date: g.date, invoice_number: str(r.factura || r.invoice, 60) }, g.items, user.id);
      createdSales++;
    }
  });
  svc.generateFollowups();
  audit(user.id, 'importar', 'sale', null, { createdSales, createdClients, errors: errors.length });
  return { created_sales: createdSales, created_clients: createdClients, errors };
});

api.post('/api/sales', ({ body, user }) => {
  const client = getOr404('SELECT id FROM clients WHERE id = ?', need(body.client_id, 'Cliente'), 'Cliente');
  const items = saleItemsFromBody(body.items);
  const sellerId = isManager(user) && body.seller_id ? Number(body.seller_id) : user.id;
  const id = tx(() => insertSale({
    client_id: client.id, seller_id: sellerId, lead_id: body.lead_id ? Number(body.lead_id) : null,
    date: isoDate(body.date, svc.today()), invoice_number: str(body.invoice_number, 60), payment_method: str(body.payment_method, 60),
    status: ['pendiente', 'pagada', 'anulada'].includes(body.status) ? body.status : 'pagada', notes: str(body.notes, 2000),
  }, items, user.id));
  svc.generateFollowups();
  audit(user.id, 'crear', 'sale', id);
  return { id };
});

api.get('/api/sales/:id', ({ params, user }) => {
  const sale = getOr404(`SELECT s.*, c.name AS client_name, u.name AS seller_name FROM sales s JOIN clients c ON c.id = s.client_id
    LEFT JOIN users u ON u.id = s.seller_id WHERE s.id = ?`, params.id, 'Venta');
  if (!isManager(user) && sale.seller_id !== user.id) throw new HttpError(403, 'No tiene acceso a esta venta');
  sale.items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(sale.id);
  return sale;
});

api.patch('/api/sales/:id', ({ params, body, user }) => {
  const sale = getOr404('SELECT * FROM sales WHERE id = ?', params.id, 'Venta');
  if (!isManager(user) && sale.seller_id !== user.id) throw new HttpError(403, 'No tiene acceso a esta venta');
  const status = ['pendiente', 'pagada', 'anulada'].includes(body.status) ? body.status : sale.status;
  db.prepare('UPDATE sales SET status = ?, notes = ? WHERE id = ?').run(status, body.notes !== undefined ? str(body.notes, 2000) : sale.notes, sale.id);
  audit(user.id, 'editar', 'sale', sale.id, { status });
  return { ok: true };
});

api.delete('/api/sales/:id', managerOnly, ({ params, user }) => {
  const sale = getOr404('SELECT * FROM sales WHERE id = ?', params.id, 'Venta');
  db.prepare('DELETE FROM sales WHERE id = ?').run(sale.id);
  audit(user.id, 'eliminar', 'sale', sale.id, { total: sale.total, client_id: sale.client_id });
  return { ok: true };
});

// ---------- Seguimientos ----------
api.get('/api/followups', ({ query, user }) => {
  svc.generateFollowups();
  const status = ['pendiente', 'enviado', 'omitido'].includes(query.status) ? query.status : 'pendiente';
  const where = ['f.status = ?'];
  const p = [status];
  if (!isManager(user)) { where.push('(c.owner_id = ? OR s.seller_id = ?)'); p.push(user.id, user.id); }
  return db.prepare(`SELECT f.*, c.name AS client_name, c.company, c.email, c.phone, s.date AS sale_date, s.total AS sale_total,
      u.name AS seller_name, su.name AS sent_by_name,
      (SELECT group_concat(product, ', ') FROM sale_items WHERE sale_id = s.id) AS products,
      CAST(julianday('now') - julianday(s.date) AS INTEGER) AS days_since
    FROM followups f JOIN clients c ON c.id = f.client_id LEFT JOIN sales s ON s.id = f.sale_id
    LEFT JOIN users u ON u.id = s.seller_id LEFT JOIN users su ON su.id = f.sent_by
    WHERE ${where.join(' AND ')} ORDER BY ${status === 'pendiente' ? 'f.due_date ASC' : 'COALESCE(f.sent_at, f.created_at) DESC'} LIMIT 1000`).all(...p);
});

api.post('/api/followups/generate', ({ user }) => {
  const created = svc.generateFollowups();
  audit(user.id, 'generar_seguimientos', 'followup', null, { created });
  return { created };
});

api.get('/api/followups/:id/preview', ({ params, query }) => {
  const f = getOr404('SELECT * FROM followups WHERE id = ?', params.id, 'Seguimiento');
  const tpl = query.template_id
    ? getOr404('SELECT * FROM templates WHERE id = ?', query.template_id, 'Plantilla')
    : db.prepare('SELECT * FROM templates ORDER BY is_default DESC, id LIMIT 1').get();
  const ctx = svc.templateContext(f.client_id, f.sale_id);
  return { channel: tpl?.channel || 'email', subject: svc.renderTemplate(tpl?.subject, ctx), body: svc.renderTemplate(tpl?.body, ctx), template_id: tpl?.id };
});

async function sendFollowup(f, { channel, subject, body, template_id }, userId) {
  const ctx = svc.templateContext(f.client_id, f.sale_id);
  let tpl = null;
  if (!body) {
    tpl = template_id
      ? getOr404('SELECT * FROM templates WHERE id = ?', template_id, 'Plantilla')
      : db.prepare('SELECT * FROM templates WHERE channel = ? ORDER BY is_default DESC, id LIMIT 1').get(channel || 'email')
        || db.prepare('SELECT * FROM templates ORDER BY is_default DESC, id LIMIT 1').get();
    if (!tpl) throw new HttpError(400, 'Cree al menos una plantilla de mensaje');
  }
  const ch = ['email', 'whatsapp', 'sms'].includes(channel) ? channel : tpl?.channel || 'email';
  return svc.sendMessage({
    clientId: f.client_id, followupId: f.id, channel: ch, userId,
    subject: svc.renderTemplate(subject ?? tpl?.subject, ctx),
    body: svc.renderTemplate(body ?? tpl.body, ctx),
  });
}

api.post('/api/followups/:id/send', async ({ params, body, user }) => {
  const f = getOr404('SELECT * FROM followups WHERE id = ?', params.id, 'Seguimiento');
  if (f.status !== 'pendiente') throw new HttpError(400, 'Este seguimiento ya fue procesado');
  return sendFollowup(f, { channel: body.channel, subject: str(body.subject, 300), body: str(body.body, 5000), template_id: body.template_id }, user.id);
});

api.post('/api/followups/bulk-send', async ({ body, user }) => {
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Boolean);
  if (!ids.length) throw new HttpError(400, 'Seleccione al menos un seguimiento');
  const results = [];
  for (const id of ids) {
    const f = db.prepare("SELECT * FROM followups WHERE id = ? AND status = 'pendiente'").get(id);
    if (!f) { results.push({ id, ok: false, error: 'No está pendiente' }); continue; }
    try {
      const r = await sendFollowup(f, { channel: body.channel, template_id: body.template_id }, user.id);
      results.push({ id, ok: r.status === 'enviado', manual: r.status === 'manual', error: r.error, message_id: r.id, manual_link: r.manual_link, channel: r.channel, client_name: r.client_name });
    } catch (e) { results.push({ id, ok: false, error: e.message }); }
  }
  return { sent: results.filter((r) => r.ok).length, manual: results.filter((r) => r.manual).length, failed: results.filter((r) => !r.ok && !r.manual).length, results };
});

/** Confirmar que un mensaje preparado "a mano" (WhatsApp Web / correo) se envió. */
api.post('/api/messages/:id/confirm', ({ params, user }) => {
  const m = getOr404('SELECT id, user_id FROM messages WHERE id = ?', params.id, 'Mensaje');
  if (!isManager(user) && m.user_id !== user.id) throw new HttpError(403, 'Solo quien preparó el mensaje o un supervisor puede confirmarlo');
  return svc.confirmManualMessage(m.id, user.id);
});

api.post('/api/followups/:id/skip', ({ params, user }) => {
  const f = getOr404('SELECT * FROM followups WHERE id = ?', params.id, 'Seguimiento');
  db.prepare("UPDATE followups SET status = 'omitido', sent_by = ?, sent_at = datetime('now') WHERE id = ?").run(user.id, f.id);
  audit(user.id, 'omitir', 'followup', f.id);
  return { ok: true };
});

// ---------- Plantillas ----------
api.get('/api/templates', () => db.prepare('SELECT * FROM templates ORDER BY is_default DESC, name').all());

function templateFromBody(body) {
  return {
    name: need(str(body.name, 120), 'Nombre'),
    channel: ['email', 'whatsapp', 'sms'].includes(body.channel) ? body.channel : 'email',
    subject: str(body.subject, 300),
    body: need(str(body.body, 5000), 'Mensaje'),
    is_default: body.is_default ? 1 : 0,
  };
}
api.post('/api/templates', managerOnly, ({ body, user }) => {
  const t = templateFromBody(body);
  const id = tx(() => {
    if (t.is_default) db.prepare('UPDATE templates SET is_default = 0 WHERE channel = ?').run(t.channel);
    return Number(db.prepare('INSERT INTO templates (name, channel, subject, body, is_default) VALUES (@name, @channel, @subject, @body, @is_default)').run(t).lastInsertRowid);
  });
  audit(user.id, 'crear', 'template', id);
  return { id };
});
api.put('/api/templates/:id', managerOnly, ({ params, body, user }) => {
  getOr404('SELECT id FROM templates WHERE id = ?', params.id, 'Plantilla');
  const t = templateFromBody(body);
  tx(() => {
    if (t.is_default) db.prepare('UPDATE templates SET is_default = 0 WHERE channel = ?').run(t.channel);
    db.prepare('UPDATE templates SET name=@name, channel=@channel, subject=@subject, body=@body, is_default=@is_default WHERE id=@id').run({ ...t, id: Number(params.id) });
  });
  audit(user.id, 'editar', 'template', Number(params.id));
  return { ok: true };
});
api.delete('/api/templates/:id', managerOnly, ({ params, user }) => {
  db.prepare('DELETE FROM templates WHERE id = ?').run(Number(params.id));
  audit(user.id, 'eliminar', 'template', Number(params.id));
  return { ok: true };
});

// ---------- Configuración y auditoría ----------
const EDITABLE_SETTINGS = ['company_name', 'currency', 'brand_color', 'logo_url', 'segments', 'lead_sources', 'payment_methods',
  'followup_days', 'followup_lookback_days', 'fixed_min_purchases', 'fixed_window_days', 'message_provider', 'webhook_url'];
// Nunca exponer secretos (wa_app_secret, wa_verify_token) por esta ruta.
api.get('/api/settings', managerOnly, () => Object.fromEntries(Object.entries(getSettings()).filter(([k]) => EDITABLE_SETTINGS.includes(k))));
api.put('/api/settings', adminOnly, ({ body, user }) => {
  for (const k of EDITABLE_SETTINGS) {
    if (body[k] === undefined) continue;
    let v = String(body[k]).trim();
    if (['followup_days', 'followup_lookback_days', 'fixed_min_purchases', 'fixed_window_days'].includes(k)) {
      const n = Math.round(Number(v));
      if (!Number.isFinite(n) || n < 1 || n > 3650) throw new HttpError(400, `Valor inválido para ${k}`);
      v = String(n);
    }
    if (k === 'message_provider' && !['simulado', 'webhook'].includes(v)) throw new HttpError(400, 'Proveedor inválido');
    if (k === 'webhook_url' && v && !/^https?:\/\//.test(v)) throw new HttpError(400, 'La URL del webhook debe empezar con http(s)://');
    if (k === 'currency' && !/^[A-Z]{3}$/.test(v)) throw new HttpError(400, 'Moneda inválida (use código ISO, ej. USD, PYG, ARS)');
    if (k === 'brand_color' && !/^#[0-9a-fA-F]{6}$/.test(v)) throw new HttpError(400, 'Color inválido (formato #RRGGBB)');
    if (k === 'logo_url' && v) {
      const isData = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v);
      if (!isData && !/^(https?:\/\/|\/)/.test(v)) throw new HttpError(400, 'El logo debe ser una imagen PNG, JPG o WebP');
      if (v.length > 400000) throw new HttpError(400, 'El logo es muy pesado (máximo 300 KB)');
    }
    if (k === 'company_name' && !v) throw new HttpError(400, 'El nombre de la empresa es obligatorio');
    setSetting(k, v);
  }
  audit(user.id, 'editar', 'settings', null, Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'webhook_url')));
  return publicSettings(getSettings());
});

api.get('/api/audit', managerOnly, () =>
  db.prepare(`SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 300`).all());

module.exports = { api };
