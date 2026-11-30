# CRM FarmaNext

CRM para empresas que venden con equipo comercial y WhatsApp. **Objetivo: vender con calidad y que ningún cliente quede sin seguimiento.**

Sin dependencias externas: solo **Node.js 22.13+** (trae SQLite integrado). No hace falta `npm install`.

```bash
npm start          # http://localhost:3000 (si la base está vacía carga datos de demo)
npm test           # pruebas automáticas de punta a punta
npm run backup     # copia de seguridad manual (además se hace una automática por día)
```

Usuarios de la demo (contraseña de admins `admin1234`, de vendedoras `vendedor1234`):
`admin@`, `laura@`, `roberto@`, `patricia@crm.local` (4 administradores) · `carla@`, `maria@`, `belen@crm.local` (vendedoras).

## Qué hace

| Módulo | Para qué sirve |
|---|---|
| **Chats WhatsApp** | Bandeja tipo WhatsApp Web con hasta **10 números de WhatsApp Business**. Cada vendedora atiende sus números desde su computadora (se instala como app de escritorio desde el navegador y avisa con notificaciones). |
| **Supervisión** | Los administradores ven **todos** los chats, pueden responder (queda marcado 🛡️ como intervención y en la auditoría) y reasignar. Panel por vendedora: chats sin responder, demorados, mayor espera, tiempo promedio de respuesta. Alerta cuando un cliente espera más del tiempo configurado (30 min por defecto). |
| **Leads** | Tabla y embudo arrastrable. Clasificación automática **A/B/C** con puntaje 0–100 (temperatura, etapa, valor, fuente, datos de contacto). Actividades, próxima acción, conversión a cliente. Importar/exportar CSV. |
| **Ventas** | Registro con varios productos, factura, forma de pago y estado. Importación masiva por CSV (Excel), exportación. |
| **Clientes** | Ficha con historial de compras, productos favoritos, ticket promedio, frecuencia de recompra, mensajes y actividad. |
| **Compradores fijos** | Detecta solos a los que compran ≥3 veces en 180 días (configurable) o marcados a mano. Muestra cada cuántos días compran y avisa **"Atrasado"** si no recompraron cuando debían. |
| **Seguimientos** | Cada hora busca clientes que compraron hace **30 días** (configurable) y no volvieron. Envío individual o masivo por WhatsApp o email con plantillas (`{cliente}`, `{productos}`, `{fecha_compra}`, `{vendedor}`…). Si el cliente vuelve a comprar, el seguimiento se descarta solo. |
| **Seguridad** | Roles (admin / gerente / vendedor), contraseñas con scrypt, sesiones HttpOnly, límite de intentos de login, firma de webhooks de Meta, auditoría de acciones, copias de seguridad diarias. |

## Conectar WhatsApp Business (API oficial de Meta)

1. En [Meta for Developers](https://developers.facebook.com/) cree una app tipo *Business* y agregue el producto **WhatsApp**. Registre ahí cada número (hasta 10).
2. El CRM debe estar publicado en una URL **HTTPS** pública (ej. `https://crm.suempresa.com`).
3. En el CRM: **Configuración → WhatsApp Business** copie la *URL del webhook* y el *token de verificación* y péguelos en Meta → WhatsApp → Configuración. Suscriba el campo `messages`.
4. Pegue el **App Secret** de la app en el CRM (valida que los mensajes vienen de Meta).
5. Por cada número: **Conectar número** → *Phone Number ID* + *token de acceso permanente* (usuario de sistema) y elija qué vendedoras lo atienden.
6. Para escribir a clientes que no escribieron en las últimas 24 h (ej. seguimientos a 30 días) WhatsApp exige una **plantilla aprobada**: créela en Meta (con la variable `{{1}}` = nombre del cliente) y cargue su nombre en el número.

Sin token, un número funciona en **modo simulado**: sirve para capacitar al equipo (Configuración → *Simular mensaje entrante*).

## Adaptarlo a otra empresa

Todo lo que cambia entre empresas es **configuración, no código**: nombre, logo, color de marca, moneda, segmentos, fuentes de leads, formas de pago, días de seguimiento, reglas de comprador fijo, tiempo de respuesta y plantillas (Configuración → General).

Cada empresa corre en **su propia instancia con su propia base de datos** (aislamiento total de datos, backups y restauraciones independientes):

```bash
cp .env.example .env          # complete las contraseñas
docker compose up -d --build  # ver docker-compose.yml: un bloque por empresa
```

O sin Docker:

```bash
CRM_DB=./data/empresa2.db PORT=3002 CRM_DEMO=0 CRM_COMPANY_NAME="Empresa 2" \
CRM_ADMIN_EMAIL=admin@empresa2.com CRM_ADMIN_PASSWORD='una-clave-larga' npm start
```

### Variables de entorno

| Variable | Uso |
|---|---|
| `PORT` | Puerto (3000) |
| `CRM_DB` | Ruta de la base SQLite (`data/crm.db`) |
| `CRM_DEMO` | `1` carga datos de demo, `0` arranca en limpio (por defecto `0` si `NODE_ENV=production`) |
| `CRM_ADMIN_EMAIL`, `CRM_ADMIN_PASSWORD`, `CRM_ADMIN_NAME` | Primer administrador al arrancar en limpio |
| `CRM_COMPANY_NAME`, `CRM_CURRENCY` | Valores iniciales de marca y moneda |
| `CRM_SECURE_COOKIE` | `1` detrás de HTTPS |
| `CRM_BACKUP`, `CRM_BACKUP_DIR`, `CRM_BACKUP_KEEP` | Backups diarios (activados, `data/backups`, 14 copias) |

## Estructura

```
server/
  index.js          servidor HTTP, webhook de WhatsApp, backups
  api.js            API: auth, leads, clientes, ventas, seguimientos, plantillas, configuración
  api_whatsapp.js   API de chats, números, supervisión
  whatsapp.js       integración con WhatsApp Cloud API (envío, recepción, 24 h, asignación)
  services.js       reglas de negocio: puntaje de leads, compradores fijos, seguimientos, plantillas, CSV
  db.js             esquema SQLite y configuración por defecto
  seed.js           datos de demo / arranque en limpio
public/             interfaz (HTML + CSS + JS, sin frameworks)
test/               pruebas automáticas
```

## Límites conocidos y próximos pasos

- **Escala**: SQLite en modo WAL soporta cómodamente decenas de usuarios simultáneos y millones de registros por empresa. Si una empresa supera ~100 usuarios concurrentes, el paso natural es migrar esa instancia a PostgreSQL (el acceso a datos está concentrado en `server/`).
- Los chats se actualizan cada 4 s (consulta periódica); para equipos muy grandes conviene pasar a WebSockets.
- Los emails salen por un webhook (Zapier, Make, n8n, SendGrid…) o en modo simulado; no hay SMTP directo.
- Imágenes, audios y documentos de WhatsApp se registran como texto ("📷 Imagen"), todavía no se descargan ni se envían.
