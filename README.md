# East.dev CRM

Plataforma CRM de **East.dev** para equipos comerciales que venden por WhatsApp. Se vende como servicio (SaaS): cada empresa cliente se registra sola, prueba gratis y usa su propio CRM, totalmente aislado.

**Objetivo del producto: vender con calidad y que ningún cliente quede sin seguimiento.**

Requiere **Node.js 22.13+** (trae SQLite integrado). La única dependencia es la librería de WhatsApp Web: la primera vez ejecute `npm install`.

## Dos formas de correrlo

| Modo | Comando | Para qué |
|---|---|---|
| **Plataforma (SaaS)** | `npm run saas` | El producto de East.dev con **datos reales**: web pública, registro, empresas clientes y la consola `/platform`. Arranca vacío. |
| **Demostración** | `npm run demo` | La misma plataforma con una empresa ficticia ("Distribuidora Demo") para mostrar el producto. Usa su propia carpeta (`data/demo`) y nunca se mezcla con los datos reales. |
| **Una empresa** | `npm start` | Una instalación dedicada para un solo cliente (por ejemplo, en su propio servidor). |

```bash
npm run saas   # http://localhost:3000 → web pública · /registro · /app · /platform
npm run demo   # igual, con datos ficticios en data/demo
npm test       # 17 pruebas de punta a punta (modo empresa + modo plataforma)
```

**Roles:** East.dev es el proveedor de la plataforma. Cada empresa que contrata el servicio (por ejemplo, FarmaNext) es un *cliente* con su propio CRM, sus usuarios y sus datos aislados.

### Dar de alta un cliente real (ej. FarmaNext)

1. `npm run saas` y entre a `/platform` (en desarrollo: `owner@east.dev` / `east-dev-1234`).
2. **Nueva empresa** → nombre, email y contraseña inicial del administrador del cliente, plan y estado **Activa** (queda pagada por 30 días; se renueva con "Activar 30 días pagos").
3. El administrador entra en `/app` con ese email y, desde **Configuración → Usuarios**, crea a los demás administradores y a las vendedoras con sus emails reales.
4. Conecta los números de WhatsApp e importa sus ventas desde **Ventas → Importar CSV**.

Para quitar un cliente: en la consola, abra la empresa → **Eliminar empresa** (pide escribir su identificador). Su base no se borra: queda en `data/archivo/`.

Usuarios de la demostración (`npm run demo`): admins `admin@`, `laura@`, `roberto@`, `patricia@demo.local` / `admin1234` · vendedoras `carla@`, `maria@`, `belen@demo.local` / `vendedor1234`.

## Qué incluye

### Para East.dev (vender la plataforma)

| Pieza | Qué hace |
|---|---|
| **Web pública** (`/`) | Página de venta con demostración animada del producto, funciones, pasos, precios en vivo desde el servidor y preguntas frecuentes. |
| **Registro** (`/registro`) | La empresa crea su cuenta, elige plan y entra directo a su CRM en prueba gratis (14 días, configurable). |
| **Consola** (`/platform`) | Ingreso mensual (MRR), empresas activas, en prueba, por vencer y bloqueadas. Por empresa: activar 30 días pagos, extender la prueba, cambiar de plan, suspender y ver su uso. Alta manual de empresas. |
| **Planes** (`server/plans.js`) | Starter, Business y Enterprise con precio, límite de usuarios y de números de WhatsApp. Se aplican solos al cambiar de plan. |
| **Bloqueo por pago** | Si la prueba vence, el pago queda pendiente o la cuenta se suspende, el CRM de esa empresa muestra un aviso y no deja operar. Sus datos se conservan. |

### Para cada empresa cliente (el CRM)

| Módulo | Para qué sirve |
|---|---|
| **Chats WhatsApp** | Bandeja con hasta 10 números de WhatsApp Business (API oficial de Meta). Cada vendedora responde desde su computadora y recibe notificaciones. |
| **Supervisión** | Los administradores ven todos los chats, responden (queda marcado y auditado) y reasignan. Panel por vendedora con demorados y tiempo de respuesta. |
| **Leads** | Tabla y embudo arrastrable, clase A/B/C y puntaje 0–100, conversión a cliente, importación CSV. |
| **Ventas** | Registro con varios productos, importación masiva desde Excel (CSV), exportación. |
| **Clientes y compradores fijos** | Ficha con historial, frecuencia de recompra y alerta de "Atrasado". |
| **Seguimientos** | A los 30 días de la compra prepara el mensaje; se descarta solo si el cliente recompra. |
| **Primeros pasos** | Guía para empresas nuevas: sumar equipo, conectar WhatsApp, importar ventas, poner su marca. |
| **Buscador ⌘K** | Ir a cualquier sección o abrir clientes y leads desde el teclado. |
| **Marca propia** | Nombre, logo, color, moneda, segmentos, fuentes de leads y formas de pago por empresa. Tema oscuro y claro. |

## Publicarlo en Railway (sin Terminal)

El repositorio ya trae `railway.json` y `Dockerfile`: Railway construye y publica solo.

1. En [railway.com](https://railway.com) → **New Project** → **Deploy from GitHub repo** → elegir este repositorio.
2. En el servicio → **Settings → Source**: rama `saas-east-dev` (o la rama que se publique).
3. Clic derecho sobre el servicio → **Attach Volume** → *Mount path*: `/data` (ahí se guardan empresas, ventas y sesiones de WhatsApp).
4. **Variables** → *Raw Editor* → pegar y completar:
   ```
   PLATFORM_ADMIN_EMAIL=owner@east.dev
   PLATFORM_ADMIN_PASSWORD=una-clave-larga-y-unica
   PLATFORM_CONTACT_EMAIL=hola@east.dev
   RAILWAY_RUN_UID=0
   ```
5. **Settings → Networking → Generate Domain** (o *Custom Domain* para usar su dominio).

En Railway el CRM arranca solo en modo plataforma y guarda todo en el volumen. Si falta el volumen, la clave de la consola o el permiso de escritura, los **Deploy Logs** lo explican en español. Use **una sola réplica**: los datos y las sesiones de WhatsApp viven en un único disco.

## Publicarlo en un servidor propio (VPS)

Necesita un servidor Linux con Docker (un VPS de 2 GB alcanza para empezar) y un dominio, por ejemplo `crm.east.dev`, apuntando a la IP del servidor.

```bash
cp deploy/.env.example deploy/.env      # complete dominio, email de contacto y clave de la consola
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

Caddy obtiene el certificado HTTPS automáticamente. Los datos quedan en el volumen `crm-data`, con copias de seguridad diarias por empresa en `/data/backups/<empresa>/`.

### Variables de entorno

| Variable | Uso |
|---|---|
| `CRM_MODE` | `saas` para el modo plataforma |
| `CRM_DATA_DIR` | Carpeta de datos (`data/`): `platform.db` + `tenants/<empresa>.db` |
| `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD` | Acceso a la consola. En producción son obligatorias (sin ellas la consola queda deshabilitada). |
| `PLATFORM_NAME`, `PLATFORM_CONTACT_EMAIL` | Nombre de la plataforma y email de contacto de ventas y soporte |
| `CRM_TRIAL_DAYS` | Días de prueba gratis (14) |
| `CRM_PLANS_JSON` | Sobrescribe precios y límites sin tocar código |
| `CRM_DEMO` | `1` crea la empresa de demostración ficticia (solo si se pide; `npm run demo` lo hace en `data/demo`) |
| `CRM_SECURE_COOKIE` | `1` detrás de HTTPS |
| `CRM_BACKUP`, `CRM_BACKUP_DIR`, `CRM_BACKUP_KEEP` | Backups diarios (activados, 14 copias por empresa) |
| `PORT` | Puerto (3000) |

Modo una empresa: `CRM_DB`, `CRM_COMPANY_NAME`, `CRM_CURRENCY`, `CRM_ADMIN_EMAIL`, `CRM_ADMIN_PASSWORD` (ver `docker-compose.yml` en la raíz).

## Conectar números de WhatsApp

Cada número se conecta de una de dos formas (Configuración → WhatsApp Business → **+ Conectar número**):

| | **WhatsApp Web (escanear QR)** | **API oficial de Meta** |
|---|---|---|
| Cómo se conecta | La vendedora escanea un código QR con su celular (como WhatsApp Web) | Datos de Meta: Phone Number ID, token y plantillas |
| El celular | Sigue funcionando normal; lo que envía desde el teléfono también aparece en el CRM | El número deja de usarse en la app (salvo coexistencia) |
| Regla de 24 h / plantillas | No aplica | Sí: pasadas 24 h solo con plantilla aprobada |
| Riesgo | **No es oficial**: WhatsApp puede bloquear números que hagan envíos masivos. El CRM espacia los envíos (1,5–3 s) | Ninguno |

**WhatsApp Web, paso a paso:** crear el número eligiendo *WhatsApp Web* → se abre el código QR → en el celular: WhatsApp → *Dispositivos vinculados* → *Vincular un dispositivo* → escanear. Al reiniciar el servidor la sesión se retoma sola. Las vendedoras también pueden conectar su propio número desde **Chats** si aparece el aviso "no está conectado". Las sesiones se guardan en `data/wa-web/` (no compartir esa carpeta).

### API oficial de Meta (por empresa)

1. En [Meta for Developers](https://developers.facebook.com/) cree una app tipo *Business* y agregue **WhatsApp**. Registre cada número.
2. En el CRM de la empresa: **Configuración → WhatsApp Business** copie la URL del webhook (`https://su-dominio/webhooks/whatsapp/<empresa>`) y el token de verificación, y péguelos en Meta. Suscriba el campo `messages`.
3. Pegue el **App Secret** de la app en el CRM.
4. Por cada número: *Phone Number ID* + token de acceso permanente, y qué vendedoras lo atienden.
5. Para escribir a clientes que no escribieron en 24 h (seguimientos a 30 días), WhatsApp exige una **plantilla aprobada**: créela en Meta con `{{1}}` = nombre del cliente y cargue su nombre en el número.

Sin token, el número funciona en modo simulado para capacitar al equipo.

## Arquitectura

```
server/
  index.js          servidor HTTP: sitio, CRM (/app), consola, webhooks, tareas por empresa, backups
  db.js             una base SQLite por empresa; `db` apunta a la empresa de la petición en curso
  platform.js       registro de empresas, altas, planes, bloqueo por pago, consola East.dev
  plans.js          precios y límites de cada plan
  api.js            API del CRM: auth, leads, clientes, ventas, seguimientos, plantillas, configuración
  api_whatsapp.js   chats, números, supervisión
  whatsapp.js       WhatsApp Cloud API: envío, recepción, regla de 24 h, asignación
  services.js       puntaje de leads, compradores fijos, seguimientos, plantillas, CSV
  seed.js           datos de demo y arranque en limpio
public/
  landing.html      web pública de East.dev
  registro.html     alta de empresas
  platform.html     consola interna
  index.html, app.js, styles.css   el CRM
test/               pruebas automáticas (npm test)
deploy/             despliegue con Docker + Caddy (HTTPS)
```

## Pendiente antes de cobrar en línea

- **Cobro automático**: hoy la activación es manual desde la consola (el cliente paga por transferencia o el medio que usted acuerde, y usted lo activa). Falta integrar un procesador de pagos con suscripciones.
- **Emails transaccionales**: bienvenida, aviso de fin de prueba y recuperación de contraseña. Hoy no se envían.
- **Términos y privacidad**: la página de registro menciona los términos del servicio, pero falta redactarlos y publicarlos.
- **Escala**: SQLite por empresa rinde bien para cientos de empresas pequeñas y medianas en un servidor. Para mucho más, conviene repartir empresas entre servidores o migrar a PostgreSQL.
- Fotos y audios de WhatsApp todavía no se descargan; los chats se actualizan cada 4 s (no WebSockets).
