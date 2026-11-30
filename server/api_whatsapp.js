'use strict';
const { db, getSettings, setSetting, tx, audit } = require('./db');
const { HttpError } = require('./http');
const wa = require('./whatsapp');

const str = (v, max = 500) => { const s = v == null ? '' : String(v).trim(); return s ? s.slice(0, max) : null; };
const slaMinutes = () => Math.max(1, Number(getSettings().wa_sla_minutes) || 30);

function canAccess(user, conv) {
  if (wa.isSupervisor(user)) return true;
  if (conv.assigned_user_id === user.id) return true;
  if (conv.assigned_user_id == null) {
    return !!db.prepare('SELECT 1 FROM wa_number_users WHERE number_id = ? AND user_id = ?').get(conv.number_id, user.id);
  }
  return false;
}

function convSelect(where, params, limit = 500) {
  const sla = slaMinutes();
  return db.prepare(`
    SELECT c.*, n.label AS number_label, n.phone_display AS number_phone, u.name AS assigned_name,
      CASE WHEN n.connection_type = 'web' THEN n.web_status = 'connected'
        ELSE (n.access_token IS NOT NULL AND n.access_token != '' AND n.phone_number_id IS NOT NULL AND n.phone_number_id != '') END AS number_connected,
      n.connection_type AS number_type,
      cl.name AS client_name, cl.company AS client_company,
      CASE WHEN c.awaiting_reply = 1 AND c.waiting_since <= datetime('now', '-${sla} minutes') THEN 1 ELSE 0 END AS is_late,
      CAST((julianday('now') - julianday(c.waiting_since)) * 1440 AS INTEGER) AS waiting_minutes
    FROM wa_conversations c
    JOIN wa_numbers n ON n.id = c.number_id
    LEFT JOIN users u ON u.id = c.assigned_user_id
    LEFT JOIN clients cl ON cl.id = c.client_id
    WHERE ${where}
    ORDER BY is_late DESC, c.awaiting_reply DESC, c.last_message_at DESC
    LIMIT ${limit}`).all(...params);
}

function visibilityClause(user) {
  if (wa.isSupervisor(user)) return { sql: '1=1', params: [] };
  return {
    sql: '(c.assigned_user_id = ? OR (c.assigned_user_id IS NULL AND c.number_id IN (SELECT number_id FROM wa_number_users WHERE user_id = ?)))',
    params: [user.id, user.id],
  };
}

function register(api) {
  // ----- Números conectados -----
  api.get('/api/wa/numbers', ({ user }) => {
    const rows = db.prepare(`SELECT n.id, n.label, n.phone_display, n.phone_number_id, n.template_name, n.template_lang, n.active,
        n.connection_type, n.web_status, n.web_phone, n.web_error,
        (n.access_token IS NOT NULL AND n.access_token != '') AS connected,
        (SELECT group_concat(user_id) FROM wa_number_users WHERE number_id = n.id) AS user_ids,
        (SELECT COUNT(*) FROM wa_conversations WHERE number_id = n.id AND status = 'abierta') AS open_chats
      FROM wa_numbers n ORDER BY n.id`).all();
    return rows.map((r) => ({
      ...r, connected: r.connection_type === 'web' ? r.web_status === 'connected' : !!r.connected,
      user_ids: r.user_ids ? String(r.user_ids).split(',').map(Number) : [],
      phone_number_id: wa.isSupervisor(user) ? r.phone_number_id : undefined,
    }));
  });

  function saveNumber(body, existing) {
    const n = {
      label: str(body.label, 80) ?? existing?.label,
      phone_display: str(body.phone_display, 40) ?? existing?.phone_display,
      phone_number_id: body.phone_number_id !== undefined ? str(body.phone_number_id, 40) : existing?.phone_number_id ?? null,
      // El token solo se reemplaza si se envía uno nuevo (nunca se devuelve al navegador)
      access_token: body.access_token ? str(body.access_token, 1000) : existing?.access_token ?? null,
      template_name: body.template_name !== undefined ? str(body.template_name, 120) : existing?.template_name ?? null,
      template_lang: str(body.template_lang, 10) ?? existing?.template_lang ?? 'es',
      active: body.active !== undefined ? (body.active ? 1 : 0) : existing?.active ?? 1,
      connection_type: ['api', 'web'].includes(body.connection_type) ? body.connection_type : existing?.connection_type ?? 'web',
    };
    if (!n.label || !n.phone_display) throw new HttpError(400, 'Nombre y número son obligatorios');
    if (body.clear_token) n.access_token = null;
    return n;
  }
  function checkLimit(excludeId) {
    const max = Number(getSettings().wa_max_numbers) || 10;
    const n = db.prepare('SELECT COUNT(*) n FROM wa_numbers WHERE active = 1 AND id != ?').get(excludeId ?? 0).n;
    if (n >= max) throw new HttpError(400, `Límite de ${max} números activos alcanzado`);
  }
  function setUsers(numberId, userIds) {
    if (!Array.isArray(userIds)) return;
    db.prepare('DELETE FROM wa_number_users WHERE number_id = ?').run(numberId);
    const ins = db.prepare('INSERT OR IGNORE INTO wa_number_users (number_id, user_id) VALUES (?, ?)');
    for (const u of userIds) ins.run(numberId, Number(u));
  }

  api.post('/api/wa/numbers', ({ user, body }) => {
    if (user.role !== 'admin') throw new HttpError(403, 'Solo administradores');
    const n = saveNumber(body);
    if (n.active) checkLimit();
    try {
      const id = tx(() => {
        const id = Number(db.prepare(`INSERT INTO wa_numbers (label, phone_display, phone_number_id, access_token, template_name, template_lang, active, connection_type)
          VALUES (@label, @phone_display, @phone_number_id, @access_token, @template_name, @template_lang, @active, @connection_type)`).run(n).lastInsertRowid);
        setUsers(id, body.user_ids);
        return id;
      });
      audit(user.id, 'crear', 'wa_number', id, { label: n.label });
      return { id };
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'Ese Phone Number ID ya está conectado');
      throw e;
    }
  });

  api.put('/api/wa/numbers/:id', ({ user, body, params }) => {
    if (user.role !== 'admin') throw new HttpError(403, 'Solo administradores');
    const existing = db.prepare('SELECT * FROM wa_numbers WHERE id = ?').get(Number(params.id));
    if (!existing) throw new HttpError(404, 'Número no encontrado');
    const n = saveNumber(body, existing);
    if (n.active && !existing.active) checkLimit(existing.id);
    tx(() => {
      db.prepare(`UPDATE wa_numbers SET label=@label, phone_display=@phone_display, phone_number_id=@phone_number_id, access_token=@access_token,
        template_name=@template_name, template_lang=@template_lang, active=@active, connection_type=@connection_type WHERE id=@id`).run({ ...n, id: existing.id });
      setUsers(existing.id, body.user_ids);
    });
    // Si deja de ser WhatsApp Web o se desactiva, se detiene su sesión.
    if (existing.connection_type === 'web' && (n.connection_type !== 'web' || !n.active)) require('./wa_web').stop(existing.id);
    audit(user.id, 'editar', 'wa_number', existing.id);
    return { ok: true };
  });

  // ----- WhatsApp Web: conectar escaneando el QR (admin o vendedora asignada al número) -----
  function webNumber(user, id) {
    const n = db.prepare('SELECT * FROM wa_numbers WHERE id = ?').get(Number(id));
    if (!n) throw new HttpError(404, 'Número no encontrado');
    if (n.connection_type !== 'web') throw new HttpError(400, 'Este número usa la API oficial de Meta, no WhatsApp Web');
    if (!n.active) throw new HttpError(400, 'El número está desactivado');
    if (user.role !== 'admin' && !db.prepare('SELECT 1 FROM wa_number_users WHERE number_id = ? AND user_id = ?').get(n.id, user.id)) {
      throw new HttpError(403, 'Solo un administrador o la persona asignada a este número puede conectarlo');
    }
    return n;
  }
  api.post('/api/wa/numbers/:id/web/connect', async ({ user, params }) => {
    const n = webNumber(user, params.id);
    const r = await require('./wa_web').start(n.id);
    audit(user.id, 'conectar_whatsapp_web', 'wa_number', n.id);
    return r;
  });
  api.get('/api/wa/numbers/:id/web/status', ({ user, params }) => require('./wa_web').status(webNumber(user, params.id).id));
  api.post('/api/wa/numbers/:id/web/logout', async ({ user, params }) => {
    const n = webNumber(user, params.id);
    audit(user.id, 'desconectar_whatsapp_web', 'wa_number', n.id);
    return require('./wa_web').logout(n.id);
  });

  api.get('/api/wa/config', ({ user, tenant }) => {
    if (user.role !== 'admin') throw new HttpError(403, 'Solo administradores');
    const st = getSettings();
    return { webhook_path: tenant ? `/webhooks/whatsapp/${tenant.slug}` : '/webhooks/whatsapp', verify_token: st.wa_verify_token, app_secret_set: !!st.wa_app_secret, graph_version: st.wa_graph_version, sla_minutes: st.wa_sla_minutes, max_numbers: st.wa_max_numbers };
  });
  api.put('/api/wa/config', ({ user, body }) => {
    if (user.role !== 'admin') throw new HttpError(403, 'Solo administradores');
    if (body.verify_token) setSetting('wa_verify_token', str(body.verify_token, 100));
    if (body.app_secret !== undefined && body.app_secret !== '') setSetting('wa_app_secret', str(body.app_secret, 200) || '');
    if (body.graph_version) setSetting('wa_graph_version', str(body.graph_version, 10));
    if (body.sla_minutes) {
      const m = Math.round(Number(body.sla_minutes));
      if (!(m >= 1 && m <= 1440)) throw new HttpError(400, 'Tiempo de respuesta inválido');
      setSetting('wa_sla_minutes', String(m));
    }
    audit(user.id, 'editar', 'wa_config', null);
    return { ok: true };
  });

  // ----- Conversaciones -----
  api.get('/api/wa/conversations', ({ user, query }) => {
    const v = visibilityClause(user);
    const where = [v.sql];
    const p = [...v.params];
    const f = query.filter || 'todas';
    if (f === 'mias') { where.push('c.assigned_user_id = ?'); p.push(user.id); }
    if (f === 'esperando') where.push('c.awaiting_reply = 1');
    if (f === 'demoradas') where.push(`c.awaiting_reply = 1 AND c.waiting_since <= datetime('now', '-${slaMinutes()} minutes')`);
    if (f === 'sin_asignar') where.push('c.assigned_user_id IS NULL');
    if (f === 'cerradas') where.push("c.status = 'cerrada'"); else where.push("c.status = 'abierta'");
    if (query.number) { where.push('c.number_id = ?'); p.push(Number(query.number)); }
    if (query.user && wa.isSupervisor(user)) { where.push('c.assigned_user_id = ?'); p.push(Number(query.user)); }
    if (query.q) {
      where.push('(c.contact_name LIKE ? OR c.contact_phone LIKE ? OR cl.name LIKE ? OR cl.company LIKE ? OR EXISTS (SELECT 1 FROM wa_messages m WHERE m.conversation_id = c.id AND m.body LIKE ?))');
      const q = `%${query.q}%`; p.push(q, q, q, q, q);
    }
    return convSelect(where.join(' AND '), p);
  });

  api.get('/api/wa/summary', ({ user }) => {
    const v = visibilityClause(user);
    const sla = slaMinutes();
    const r = db.prepare(`SELECT
        COALESCE(SUM(c.unread),0) AS unread,
        COALESCE(SUM(c.awaiting_reply),0) AS waiting,
        COALESCE(SUM(CASE WHEN c.awaiting_reply = 1 AND c.waiting_since <= datetime('now', '-${sla} minutes') THEN 1 ELSE 0 END),0) AS late,
        MAX(c.last_inbound_at) AS last_inbound
      FROM wa_conversations c WHERE c.status = 'abierta' AND ${v.sql}`).get(...v.params);
    return { ...r, sla_minutes: sla };
  });

  api.post('/api/wa/conversations', async ({ user, body }) => {
    const number = db.prepare('SELECT * FROM wa_numbers WHERE id = ? AND active = 1').get(Number(body.number_id));
    if (!number) throw new HttpError(400, 'Elija un número de WhatsApp activo');
    if (!wa.isSupervisor(user) && !db.prepare('SELECT 1 FROM wa_number_users WHERE number_id = ? AND user_id = ?').get(number.id, user.id)) {
      throw new HttpError(403, 'Ese número no está asignado a usted');
    }
    let phone = body.phone;
    let name = str(body.name, 120);
    let clientId = null;
    if (body.client_id) {
      const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(Number(body.client_id));
      if (!c) throw new HttpError(404, 'Cliente no encontrado');
      phone = phone || c.phone; name = name || c.name; clientId = c.id;
    }
    if (wa.digits(phone).length < 8) throw new HttpError(400, 'Número de teléfono inválido (incluya código de país, ej. 595981...)');
    const conv = wa.getOrCreateConversation(number.id, phone, name);
    db.prepare('UPDATE wa_conversations SET client_id = COALESCE(?, client_id), assigned_user_id = COALESCE(assigned_user_id, ?) WHERE id = ?')
      .run(clientId, user.id, conv.id);
    let sent = null;
    if (str(body.body)) sent = await wa.sendInConversation(conv.id, body.body, user);
    return { id: conv.id, sent };
  });

  api.get('/api/wa/conversations/:id', ({ user, params, query }) => {
    const [conv] = convSelect('c.id = ?', [Number(params.id)], 1);
    if (!conv) throw new HttpError(404, 'Conversación no encontrada');
    if (!canAccess(user, conv)) throw new HttpError(403, 'No tiene acceso a esta conversación');
    const after = Number(query.after) || 0;
    const messages = db.prepare(`SELECT m.*, u.name AS user_name FROM wa_messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.conversation_id = ? AND m.id > ? ORDER BY m.id ${after ? '' : 'DESC LIMIT 300'}`).all(conv.id, after);
    if (!after) messages.reverse();
    // Solo la persona asignada "lee" el chat: así el supervisor puede mirar sin ocultar el pendiente a la vendedora.
    if (conv.unread && (conv.assigned_user_id === user.id || (!conv.assigned_user_id && !wa.isSupervisor(user)))) {
      db.prepare('UPDATE wa_conversations SET unread = 0 WHERE id = ?').run(conv.id);
    }
    return { ...conv, messages };
  });

  api.post('/api/wa/conversations/:id/messages', async ({ user, params, body }) => {
    const conv = db.prepare('SELECT * FROM wa_conversations WHERE id = ?').get(Number(params.id));
    if (!conv) throw new HttpError(404, 'Conversación no encontrada');
    if (!canAccess(user, conv)) throw new HttpError(403, 'No tiene acceso a esta conversación');
    return wa.sendInConversation(conv.id, str(body.body, 4096), user);
  });

  api.patch('/api/wa/conversations/:id', ({ user, params, body }) => {
    const conv = db.prepare('SELECT * FROM wa_conversations WHERE id = ?').get(Number(params.id));
    if (!conv) throw new HttpError(404, 'Conversación no encontrada');
    if (!canAccess(user, conv)) throw new HttpError(403, 'No tiene acceso a esta conversación');
    if (body.assigned_user_id !== undefined) {
      const target = body.assigned_user_id ? Number(body.assigned_user_id) : null;
      // Una vendedora solo puede tomar un chat sin asignar; reasignar es de supervisores.
      if (!wa.isSupervisor(user) && !(conv.assigned_user_id == null && target === user.id)) throw new HttpError(403, 'Solo un supervisor puede reasignar chats');
      db.prepare('UPDATE wa_conversations SET assigned_user_id = ? WHERE id = ?').run(target, conv.id);
      audit(user.id, 'reasignar', 'wa_conversation', conv.id, { from: conv.assigned_user_id, to: target });
    }
    if (body.status && ['abierta', 'cerrada'].includes(body.status)) {
      db.prepare(`UPDATE wa_conversations SET status = ?, awaiting_reply = CASE WHEN ? = 'cerrada' THEN 0 ELSE awaiting_reply END,
        waiting_since = CASE WHEN ? = 'cerrada' THEN NULL ELSE waiting_since END WHERE id = ?`).run(body.status, body.status, body.status, conv.id);
    }
    if (body.client_id !== undefined) {
      db.prepare('UPDATE wa_conversations SET client_id = ? WHERE id = ?').run(body.client_id ? Number(body.client_id) : null, conv.id);
    }
    if (body.contact_name !== undefined) db.prepare('UPDATE wa_conversations SET contact_name = ? WHERE id = ?').run(str(body.contact_name, 120), conv.id);
    return { ok: true };
  });

  // ----- Supervisión: rendimiento por vendedora -----
  api.get('/api/wa/team', ({ user }) => {
    if (!wa.isSupervisor(user)) throw new HttpError(403, 'Solo supervisores');
    const sla = slaMinutes();
    return db.prepare(`
      SELECT u.id, u.name, u.role,
        (SELECT COUNT(*) FROM wa_conversations c WHERE c.assigned_user_id = u.id AND c.status = 'abierta') AS open_chats,
        (SELECT COUNT(*) FROM wa_conversations c WHERE c.assigned_user_id = u.id AND c.status = 'abierta' AND c.awaiting_reply = 1) AS waiting,
        (SELECT COUNT(*) FROM wa_conversations c WHERE c.assigned_user_id = u.id AND c.status = 'abierta' AND c.awaiting_reply = 1
            AND c.waiting_since <= datetime('now', '-${sla} minutes')) AS late,
        (SELECT MAX(CAST((julianday('now') - julianday(c.waiting_since)) * 1440 AS INTEGER)) FROM wa_conversations c
            WHERE c.assigned_user_id = u.id AND c.status = 'abierta' AND c.awaiting_reply = 1) AS max_wait_min,
        (SELECT ROUND(AVG(seconds) / 60.0, 1) FROM wa_response_times r WHERE r.user_id = u.id AND r.created_at >= datetime('now', '-7 days')) AS avg_response_min,
        (SELECT COUNT(*) FROM wa_messages m WHERE m.user_id = u.id AND m.direction = 'out' AND m.created_at >= datetime('now', 'start of day')) AS sent_today,
        (SELECT COUNT(*) FROM wa_messages m WHERE m.user_id = u.id AND m.is_supervisor = 1 AND m.created_at >= datetime('now', '-7 days')) AS interventions_7d
      FROM users u WHERE u.active = 1 AND (u.role = 'vendedor' OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.assigned_user_id = u.id))
      ORDER BY late DESC, waiting DESC, u.name`).all();
  });

  // ----- Prueba: simular un mensaje entrante (sin Meta) -----
  api.post('/api/wa/simulate-inbound', ({ user, body }) => {
    if (!wa.isSupervisor(user)) throw new HttpError(403, 'Solo supervisores');
    const number = db.prepare('SELECT * FROM wa_numbers WHERE id = ?').get(Number(body.number_id));
    if (!number) throw new HttpError(400, 'Número no encontrado');
    if (wa.digits(body.phone).length < 8) throw new HttpError(400, 'Teléfono inválido');
    const conv = wa.getOrCreateConversation(number.id, body.phone, str(body.name, 120));
    wa.recordInbound(conv, str(body.body, 4096) || 'Hola', null);
    return { id: conv.id };
  });
}

module.exports = { register };
