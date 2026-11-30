'use strict';
/**
 * Planes comerciales de East.dev. Editar acá precios y límites (o con CRM_PLANS_JSON).
 * price_usd: null = "a medida" (se cotiza).
 */
const DEFAULT_PLANS = {
  starter: {
    name: 'Starter', price_usd: 49, max_users: 5, max_wa_numbers: 2,
    tagline: 'Para equipos que empiezan a ordenar sus ventas.',
    features: ['Hasta 5 usuarios', '2 números de WhatsApp Business', 'Leads, ventas y clientes', 'Seguimientos post-compra automáticos', 'Soporte por email'],
  },
  business: {
    name: 'Business', price_usd: 149, max_users: 20, max_wa_numbers: 10, featured: true,
    tagline: 'Para equipos comerciales que venden por WhatsApp todos los días.',
    features: ['Hasta 20 usuarios', '10 números de WhatsApp Business', 'Supervisión de chats y alertas de demora', 'Compradores fijos y recompra', 'Importación masiva y auditoría', 'Soporte prioritario'],
  },
  enterprise: {
    name: 'Enterprise', price_usd: null, max_users: 500, max_wa_numbers: 50,
    tagline: 'Para empresas grandes con varias sucursales y procesos propios.',
    features: ['Usuarios y números a medida', 'Dominio y marca propios', 'Integraciones a medida (ERP, facturación)', 'Capacitación del equipo', 'Acuerdo de nivel de servicio'],
  },
};

let PLANS = DEFAULT_PLANS;
if (process.env.CRM_PLANS_JSON) {
  try { PLANS = { ...DEFAULT_PLANS, ...JSON.parse(process.env.CRM_PLANS_JSON) }; } catch { console.error('CRM_PLANS_JSON inválido: se usan los planes por defecto'); }
}

const TRIAL_DAYS = Number(process.env.CRM_TRIAL_DAYS) || 14;

module.exports = { PLANS, TRIAL_DAYS };
