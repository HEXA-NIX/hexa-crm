# Changelog

Todos los cambios relevantes del producto **hexa-crm** se documentan aquí.
El formato se basa en [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/)
y este proyecto usa [Versionado Semántico](https://semver.org/lang/es/).

> **Regla de equipo (desde 0.2.0):** ninguna release se publica sin entrada en este archivo.
> Ver proceso en [`docs/RELEASES.md`](./docs/RELEASES.md).

## [Unreleased]

### Added

- **Generación de contrato `Env` de Wrangler, `compatibility_date >= 2026-11-17` y `Request.signal` (#81):** añade script `npm run cf:types`, genera `workers/cloudflare/worker-configuration.d.ts` desde `workers/cloudflare/wrangler.jsonc` (`compatibility_date: "2026-12-17"`, `compatibility_flags: []`), extiende `Cloudflare.Env` en `workers/cloudflare/src/types.ts`, añade verificación anti-drift `--check` en el job `cloudflare-d1` de `.github/workflows/ci.yml`, propaga `request.signal` hasta `fetch`/SSE en `workers/cloudflare/src/index.ts`, `workers/cloudflare/src/handlers/ai.ts`, `workers/cloudflare/src/handlers/finance.ts` y `src/lib/ai/provider.ts` con manejo limpio de `AbortError`, y documenta la matriz pre/post `2026-11-17` y el rollback en `<= 15 min` en `docs/RELEASES.md` y `docs/CLOUDFLARE_STORAGE.md`.
- **Paginación keyset D1 opt-in y proyecciones explícitas (#81, #89):** acota todas las consultas `.all()` en `workers/cloudflare/src/` con `LIMIT <= 100` y columnas explícitas (evitando `SELECT *` sobre columnas `*_data_url`/`attachments`), implementa paginación por cursor `{ cursor, limit, paginated }` en comandos RPC de colección y `?cursor=&limit=` en `/api/v1/operator/*`, añade auto-paginación completa en `src/lib/api/client.ts`, `src/lib/api/remote-operator.ts` y `tools/mcp/src/actions/*`, y amplia `src/lib/api/cloudflare-worker.test.ts` y `scripts/verify-d1-e2e.mjs` con pruebas de empresa vacía en D1 (`200 []`), paginación multipágina aislada por `company_id`, dataset lógico >50 MB y aborto de `Request.signal`.
- **Migración D1 `0007_oauth_hardening.sql` y paridad PostgreSQL para OAuth multiusuario (#108):** migra `openai_oauth_connections` a clave primaria compuesta `(user_id, client_id)` con columna `id_token_ciphertext` tanto en D1 (`workers/cloudflare/migrations/0007_oauth_hardening.sql`, verificado `0006 -> 0007` en `scripts/verify-d1-e2e.mjs`) como en PostgreSQL (`initDb()` idempotente inspeccionando `pg_constraint`), y añade aviso de privacidad/consentimiento, indicador de pausa pública y enlaces a uso/límites en *Ajustes → Asistente IA* (`src/routes/ajustes/+page.svelte`).
- **Job CI `rust-tauri` (#65):** añade validación automática en `.github/workflows/ci.yml` con Rust `1.96.0`, dependencias WebKitGTK/Tauri en Linux, `cargo check --locked`, `cargo test --locked` y `cargo audit --deny warnings` cuando cambia `src-tauri/**` o en `push`/`workflow_dispatch`, junto con su documentación en `docs/RELEASES.md` y `docs/TAURI_PARITY.md`.
- **Tests de seguridad y regresión Rust/Dev-server (#83, #85, #93, #110):** añade pruebas unitarias en `src-tauri` para expiración de contraseñas temporales (`+00:00` y `Z`), rechazo de sidecar `-wal`/DB corrupto en `db::open_db`, cálculo de fechas locales/DST con `jiff::Zoned` y deserialización `serde_json` con anidamiento profundo, payloads malformados y claves no-ASCII; amplía `src/lib/security/dev-server-config.test.ts` a todos los scripts de `package.json` y `.github/workflows/*.yml`.

### Changed

- **Actualización mayor del stack frontend (#77, #84):** actualiza `@sveltejs/kit` a `3.7.0`, `@sveltejs/adapter-node` a `6.0.8`, `@sveltejs/adapter-static` a `4.0.2`, `@sveltejs/vite-plugin-svelte` a `7.4.0`, `vite` a `8.4.5`, `vitest` a `5.1.2`, `svelte` a `5.63.0`, `svelte-check` a `4.8.2`, `@types/node` a `26.6.12` y `typescript` a `6.0.3` (sin `--legacy-peer-deps` ni vulnerabilidades en `npm audit`). Migra el código de SvelteKit 2 a SvelteKit 3 (`$app/state`, `$app/env`, `$app/env/private` + `src/env.ts`, `GotoOptions` `replace`/`reset`, `vite.config.js`), limpia advertencias de runas/plantillas Svelte (`{@attach}`, `class={[...]}`, `{const ... = $derived(...)}`) y ajusta tipado `Uint8Array<ArrayBuffer>` para TypeScript 6.0.3.
- **Migración `chrono` → `jiff` en `src-tauri` (#85):** sustituye `chrono` por `jiff 0.2` (`jiff 0.2.46`) en `db.rs`, `commands/reports.rs` y `commands/ai.rs` preservando timestamps RFC3339 UTC (compatibles con `+00:00` legado y `Z`) y aritmética segura de día calendario en cambios DST.
- **Saneamiento `cargo audit` en `src-tauri/Cargo.lock` (#65, #83):** actualiza dependencias transitivas a versiones parcheadas/no-yanked (`webpki-roots 1.0.12` para `RUSTSEC-2026-0381`, `tokio 1.55.0` para `RUSTSEC-2026-0386`, `event-listener 5.4.2` para `RUSTSEC-2026-0221`, `async-executor 1.14.1`, `chacha20 0.10.2`, `pin-project-lite 0.2.19`, `serde* 1.0.230`) y acota `--ignore` únicamente a `RUSTSEC-2026-0370`/`0371`/`0372` (`unmaintained` transitivos sin parche en `zbus 5.18.0` / `tauri-plugin-opener 2.7.3`).

### Fixed

- **Desglose de IVA al seleccionar productos de catálogo en Facturas (#119):** extrae la base imponible sin IVA desde el PVP con `splitInclusive()` (`productBaseUnitCents`, `manualLineFromProduct`, `manualLineFromInvoiceLine`, `manualInvoiceLineTotals` y `manualInvoiceTotals` en `src/lib/invoicing/invoice.ts` y `src/routes/facturas/+page.svelte`) para evitar doble imposición al emitir facturas manuales con productos del catálogo, preservando la semántica sin IVA en líneas personalizadas y al reabrir borradores.
- **Endurecimiento post-revisión Gate 2 (Cloudflare Worker + Node SSR/RPC):** añade validación CSRF same-origin (`Origin` / `Sec-Fetch-Site`) en las mutaciones con cookie `/api/storage/google-drive/*` del Worker, unifica el chequeo de pausa pública `OPENAI_OAUTH_PUBLIC_ENABLED` en `postgresApi.ai_chat` y `postgresApi.ollama_health` usando el origen de la petición, preserva `logo_data_url` en `login` de Cloudflare D1, propaga `request.signal` y corrige el doble cierre de `ReadableStream` en el flujo Ollama de `src/routes/api/ai/stream/+server.ts`, exige validación estricta de esquema de cursor (`invalid_cursor`) y rechaza `limit: null` (`invalid_limit`) en `workers/cloudflare/src/db.ts`, y pagina la búsqueda de usuarios de WhatsApp más allá de 100 usuarios por tenant.

### Security

- **Endurecimiento completo OIDC/SIWC, CAS multi-isolate y pausa pública por defecto (#108):**
  - Refresca `jwksCache` una única vez ante rotación/desconocimiento de `kid` en `verifyOpenAiIdToken`.
  - Exige `client_id` emitido no dinámico (`callbackClientId || data.client_id !== "dynamic_agent_client"`) y rechaza con HTTP 400 discrepancias entre `callbackClientId` y `data.client_id`.
  - Almacena el `id_token` cifrado con AES-256-GCM en `id_token_ciphertext`, verifica coincidencia de `account_sub` en reconexiones para `(user_id, client_id)` y resuelve el `client_id` activo por `configuredClientId || latest updated_at`.
  - Serializa el refresh rotatorio con mutex local `inFlightRefresh` por `(user_id, client_id)` + actualización condicional CAS (`WHERE user_id = ? AND client_id = ? AND token_ciphertext = ?`) y recuperación por relectura ante conflictos entre isolates.
  - Pausa Sign in with ChatGPT en orígenes HTTPS públicos por defecto mediante `OPENAI_OAUTH_PUBLIC_ENABLED` (`"1"` / `"true"`), manteniendo operativos `localhost`/`127.0.0.1`, `OPENAI_API_KEY` y Ollama, con pruebas unitarias y de Worker (`src/lib/ai/openai-oauth.test.ts`, `src/lib/ai/provider.test.ts`, `src/lib/api/cloudflare-worker.test.ts`).
- **Protección CSRF/Origin sensible a rutas en SvelteKit 3 (#84):** delega la matriz CSRF en `src/hooks.server.ts` (`isSameOriginMutationAllowed`, `isStatelessApiPath`) con rechazo `403` estricto ante mutaciones cross-origin (JSON, `text/plain`, formularios, `Sec-Fetch-Site` distinto de `same-origin` y `Origin: null`) sobre rutas con cookies (`/api/storage/google-drive/*` y rutas no API), manteniendo abiertos los endpoints stateless Bearer/HMAC/token (`/api/rpc`, `/api/v1/*`, `/api/whatsapp/*`, `/api/ai/*`) para clientes Tauri (`tauri://localhost`), operadores remotos, MCP y webhooks GOWA, cubierto por `src/lib/security/csrf-origin.test.ts`.

---

## [0.5.1] — 2026-12-23

### Added

- **Paridad completa `v0.5.0` en Cloudflare Workers + D1 (`workers/cloudflare/`):**
  - Implementa los 111 comandos RPC de `hexa-crm` en el Worker (`auth_companies`, `inventory_sales`, `finance`, `work_portal`, `integrations` y `ai`), cubriendo Proyectos, Trabajo y subtareas, Portal de cliente aislado (`cliente`), Facturación emitida y recibida, Presupuestos, preparación local VERI\*FACTU, Gastos con reanálisis IA (`reanalyze_expense_document`), Perfil fiscal y borrador del Modelo 303, Personal y nóminas, Plugins (`stripe_mcp`, `google_drive`), WhatsApp (GOWA), Multiempresa/resumen de grupo y Copias de seguridad por tenant.
  - Añade la migración aditiva D1 `workers/cloudflare/migrations/0006_v050_parity.sql` (preservando filas y claves foráneas existentes en producción al ampliar `users` y `sales`).
  - Añade endpoints nativos en el Worker para Google Drive OAuth + subida hasta 20 MB (`/api/storage/google-drive/*`) y recepción/webhook de WhatsApp (`/api/whatsapp/upload/:token`, `/api/whatsapp/webhook`).
- **Gates CI y release para Cloudflare D1:** añade el job `cloudflare-d1` en `.github/workflows/ci.yml` y la verificación `npm run test:d1-e2e` previa a `wrangler d1 migrations apply` en `.github/workflows/cloudflare-stable-release.yml` (ambos con Node 24).

### Changed

- Actualiza Node en CI (`.github/workflows/ci.yml`) y en el workflow de release Cloudflare a v24 para ejecutar las suites de paridad D1 con `node:sqlite`.
- Actualiza dependencias npm compatibles (`vite` a `6.4.6`, `dompurify` a `3.5.2`, `@sveltejs/kit` a `2.70.4`, `@sveltejs/adapter-node` a `5.5.8`, `@sveltejs/adapter-static` a `3.0.11`) logrando **0 vulnerabilidades** en `npm audit --omit=dev`.
- Actualiza crates Rust/Tauri en `src-tauri/Cargo.lock`: `rustls 0.23.49`, `rustls-webpki 0.103.17`, `rustix 1.1.7`, `quinn-proto 0.11.19`, `quinn-udp 0.5.16`, `url 2.5.9`, `form_urlencoded 1.2.3`, `cookie 0.18.4`, `serde_json 1.0.157` y `libc 0.2.192`.

### Fixed

- **Endurecimiento post-revisión Gate 2 (Cloudflare Worker + Node SSR/RPC):** añade validación CSRF same-origin (`Origin` / `Sec-Fetch-Site`) en las mutaciones con cookie `/api/storage/google-drive/*` del Worker, unifica el chequeo de pausa pública `OPENAI_OAUTH_PUBLIC_ENABLED` en `postgresApi.ai_chat` y `postgresApi.ollama_health` usando el origen de la petición, preserva `logo_data_url` en `login` de Cloudflare D1, propaga `request.signal` y corrige el doble cierre de `ReadableStream` en el flujo Ollama de `src/routes/api/ai/stream/+server.ts`, exige validación estricta de esquema de cursor (`invalid_cursor`) y rechaza `limit: null` (`invalid_limit`) en `workers/cloudflare/src/db.ts`, y pagina la búsqueda de usuarios de WhatsApp más allá de 100 usuarios por tenant.

### Security

- **Vite RCE y exposición de red en desarrollo (#110):** actualiza `vite` a `>=6.4.6`, cambia el bind por defecto en `vite.config.js` de `0.0.0.0` a `127.0.0.1` (manteniendo `TAURI_DEV_HOST` opt-in) y añade prueba de regresión `src/lib/security/dev-server-config.test.ts`.
- **OIDC `id_token` y scope directo de ChatGPT OAuth (#108):** sustituye `decodeJwtPayloadUnsafe` por verificación criptográfica Web Crypto vía JWKS/discovery (`RS256/384/512`, `ES256/384/512`), valida `iss`, `aud`, `exp`, `nbf`, `iat`, `sub`, `nonce` y `client_id` estricto en Worker D1 y PostgreSQL, bloquea inferencia OAuth si falta `chatgpt.tokens.use.direct` (con fallback seguro en modo `auto`) y envía `token_type_hint` en `revokeOpenAiToken`.

### Fixed

- Conecta `reanalyze_expense_document` en `/api/rpc` (`src/routes/api/rpc/+server.ts`) además del Worker Cloudflare, y corrige el cálculo neto de caja (`get_cash_balance`) y devoluciones parciales (`vat_summary`, `dashboard_stats`) en D1.

---

## [0.5.0] — 2026-12-11

### Added

- **ChatGPT OAuth (Sign in with ChatGPT) y OpenAI API**:
  - Inicio de sesión oficial **OAuth 2.0 + PKCE (`S256`)** (`POST /api/ai/openai/connect`, `GET /api/ai/openai/callback`, `GET /api/ai/openai/status`, `POST /api/ai/openai/disconnect`) con scopes `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`, ejecución sobre OpenAI **Responses API** (`/v1/responses`, `store: false`, `stream: true`), renovación automática de tokens y cifrado **AES-256-GCM** en servidor (`HEXA_MASTER_ENCRYPTION_KEY` / `OPENAI_OAUTH_ENCRYPTION_KEY`).
  - Módulo compartido Web-Standard ([src/lib/ai/provider.ts](src/lib/ai/provider.ts), [src/lib/ai/openai-oauth.ts](src/lib/ai/openai-oauth.ts), [src/lib/ai/oauth-crypto.ts](src/lib/ai/oauth-crypto.ts)) compatible con ChatGPT OAuth, OpenAI API key (`OPENAI_API_KEY`) y Ollama.
  - Paridad en el **Cloudflare Worker** (`POST /api/ai/stream`, RPC `ollama_health` y `ai_chat` con contexto real por empresa en D1) y nueva migración D1 `workers/cloudflare/migrations/0005_openai_oauth.sql` (`openai_oauth_states`, `openai_oauth_connections`), además de tablas equivalentes en PostgreSQL.
  - Panel **ChatGPT OAuth · tu suscripción** en *Ajustes → Asistente IA* con botón «Continuar con ChatGPT», selector de proveedor (`auto` / `openai_oauth` / `openai` / `ollama`), `Client ID OAuth` (`oaiapp_...`) y selector de modelos OpenAI/Ollama.

### Fixed

- `AiDrawer.svelte` en modo local (`VITE_CRM_MODE=local`) y Tauri pasa a usar `api.aiChat()` en lugar de exigir `POST /api/ai/stream` (PostgreSQL).
- Amplía pruebas unitarias (`src/lib/ai/provider.test.ts`, `src/lib/ai/openai-oauth.test.ts`, `src/lib/api/cloudflare-worker.test.ts`) y la verificación E2E sobre Wrangler/D1 (`scripts/verify-d1-e2e.mjs`).

---

## [0.4.1] — 2026-12-11

### Fixed

- Corrige el despliegue estático en Cloudflare Workers (`svelte.config.js` pasa a generar `build/index.html` como fallback SPA para `not_found_handling: "single-page-application"` y `workers/cloudflare/wrangler.jsonc` enlaza `"binding": "ASSETS"` con guarda explícita cuando `env.ASSETS` no está definido), eliminando el error `HTTP 500` en `/` (`Cannot read properties of undefined (reading 'fetch')`).
- Amplía `scripts/verify-d1-e2e.mjs` (`npm run test:d1-e2e`) para comprobar explícitamente `GET /`, `/login` y `/inventario` con HTML `200`.

---

## [0.4.0] — 2026-12-11

Release mayor que consolida **Proyectos** (cartera multiempresa, subtareas, documentación, solicitudes, sprints híbridos, economía, hitos y portal de cliente), **Facturación emitida y recibida**, **Presupuestos PDF**, **Gastos/WhatsApp OCR**, **Google Drive**, **Personal/nóminas**, **Financiación**, preparación local VERI\*FACTU e integración con **Orca**.

### Added

- **Proyectos y Trabajo:**
  - Portafolio integral de Proyectos con indicadores de salud, resumen de riesgos, bloqueos, entregas próximas, búsqueda y orden por atención, fecha, progreso o valor, además de actualización periódica de cartera.
  - Ficha de proyecto estructurada (Resumen, Plan/Información, Trabajo, Gestión, Solicitudes, Economía, Documentos y Actividad) con URLs compartibles (`/proyectos/[id]`), portada de salud/progreso, logo propio (PNG/JPG/WebP) o heredado y PRD/definición ampliada.
  - Catálogo visual de stack tecnológico con categorías (incluyendo App móvil/escritorio y Plugins/streaming: Twitch, YouTube, OBS) y valores personalizados.
  - Registro de solicitudes y sugerencias por proyecto con tipo, solicitante, impacto, prioridad, responsable, estados de revisión, conversación y conversión trazable a tarea.
  - Subtareas agrupadas bajo su tarea padre con expansión/plegado, progreso agregado, arrastre en Kanban y herencia de alertas y valores efectivos (responsable/vencimiento) sin sobrescribir datos propios.
  - Columna **Validación** entre *En progreso* y *Hecho* (y separación entre «Validación» interna y «Validar cliente» con aviso por WhatsApp y aprobación/solicitud de cambios desde el portal).
  - Sprints híbridos en Trabajo: backlog y Kanban del sprint, refinamiento, Sprint Poker asistido por IA, capacidad humana/IA, revisor humano obligatorio, activación, revisión, retrospectiva, cierre e historial.
  - Documentación vinculada a cada proyecto (enlaces, rutas de archivos, notas internas) y capa extensible de almacenamiento documental con **Google Drive** (OAuth de un clic, renovación automática, credencial cifrada, carpeta configurable y subida drag & drop de hasta 20 MB).
  - Importación masiva de tareas y subtareas desde Markdown (ChatGPT) con fechas heredables/sobrescribibles y copia de tareas en formato encargo Markdown para IA.
  - Portal aislado para clientes (`/portal`) donde consultar resumen, hitos, facturas enviadas y tareas en lectura, validar entregables y crear o responder sus propias solicitudes.
  - Objetivo económico mensual por empresa/hito y gráfica mensual acumulada de facturación prevista vs registrada con hitos y márgenes (incluyendo saldo negativo).
  - Integración de tareas con **Orca** (`tools/orca-worker.mjs`): despacho desde ficha, cola RPC autenticada, worktree local y puente loopback para modo browser.
- **Facturación, Presupuestos y Finanzas:**
  - Facturación emitida separada de facturas recibidas: series por empresa, borradores editables, emisión inmutable con fecha de operación/vencimiento, cobros parciales en popup por método, anulación, rectificativas/abonos e impresión PDF con plantilla comercial.
  - Presupuestos (`/presupuestos`) con editor modal a pantalla completa, descuentos por línea y generales (% o fijo), ahorro mostrado en PDF comercial, conversión a factura y reapertura segura al anular facturas sin cobros ni abonos.
  - Bandeja de gastos y facturas recibidas (`/gastos`) con adjuntos PDF/imagen, revisión, pagos parciales y movimiento automático de Caja.
  - Módulo empresarial **Financiación** (`/financiacion`): subvenciones (a fondo perdido / reembolsables, comisión de gestión, sincronización de cobros con Caja), inversores, rondas pre-money/post-money con dilución del *cap table* y préstamos por empresa.
  - Cuestionario y perfil fiscal por empresa en Ajustes + cálculo real de modelos fiscales aplicables y borrador revisable del modelo 303 con exportación CSV (sin presentación ante la AEAT).
  - Preparación VERI\*FACTU local por empresa: registros de alta/anulación encadenados con SHA-256, URL de QR de pruebas, exportación JSON y comprobación local de integridad (no homologado ni conectado con AEAT).
  - Área administrativa **Personal** (`/personal`): fichas laborales aisladas por empresa y restringidas a administradores, registro de nóminas por periodo con documentación y pago conectado a Caja.
- **WhatsApp (GOWA), OCR y Recepción Documental:**
  - Integración por empresa/usuario mediante GOWA (QR por empresa, reutilización de sesión compartida, envío confirmado, resúmenes semanales y de tareas vencidas/próximas de 7 días).
  - Webhook firmado (`POST /api/whatsapp/webhook`) para clasificar documentos por encuesta/voto o texto y crear borradores de gastos o solicitudes de proyecto desde teléfonos autorizados, con transcripción de notas de voz (Whisper) y lectura OCR con modelo visual Ollama independiente.
  - Enlace público temporal `/recibir/[token]` (30 min, un solo uso, Open Graph) para confirmar tipo de documento y empresa destino desde WhatsApp.
- **Organización, Empresa y UI:**
  - Alta de empresas independientes desde Ajustes, ficha completa de Empresa (razón social, NIF/CIF, entidad, dirección, logo con marco Hexa), visión consolidada en Dashboard y foto de perfil de usuarios del equipo.
  - Selector de fechas HEXA unificado, selector de rango de dos meses en Facturas, ordenación en cabeceras de tablas principales (`SortableHeader`), inputs monetarios con separadores de miles en formato español, submenú lateral de Ventas (Facturas, Presupuestos, Servicios) y diálogos visuales que reemplazan `alert`/`confirm`/`prompt` nativos.
  - Zonas de carga con arrastrar y soltar en documentos, logos de proyecto y fotos de usuario.
- **Worker Cloudflare / D1 y Suite E2E:**
  - Paridad de inventario y TPV en `workers/cloudflare/src/index.ts`: almacenes, ubicaciones, proveedores, saldos, movimientos con reversión, `create_sale` RPC, estadísticas reales de `dashboard_stats` y endpoints `/api/v1/health` y `/api/v1/operator/*` (incluyendo `POST /api/v1/operator/sales` idempotente).
  - Scripts opcionales `npm run test:central-e2e` (PostgreSQL autohospedado y `HEXA_CENTRAL_MODE=1`) y `npm run test:d1-e2e` (Wrangler D1 local).

### Changed

- `/proyectos`, la ficha de proyecto y el menú mantienen siempre visible la cartera completa aunque solo exista un proyecto (eliminada la redirección automática); el acceso a Proyectos pasa a depender del rol (usuarios internos también en empresas `shop`; clientes limitados a `/portal`).
- El Dashboard financiero separa valor de cartera, facturación por fecha de operación, cobros y subvenciones, financiación, gastos de Caja y disponible; los gastos de Caja no vinculados a proyecto computan en «Gastado».
- La configuración que antes era global (IVA, Ollama, objetivos, nombre de tienda y copias) se almacena por empresa con compatibilidad de lectura heredada y copias limitadas al tenant activo; el arranque central bloquea cualquier restauración destructiva.
- La navegación y las vistas distinguen entre productos propios, trabajos para cliente (catálogo de contactos de HEXA) y proyectos internos de grupo (empresa propietaria y herencia de logo).
- Los estados y tarjetas de Kanban muestran `inbox` como **Backlog**, Validación en azul, subtareas plegadas por defecto, ordenación por fecha de vencimiento (ISO completo), avatares de responsable y alertas heredadas amarillo/rojo; las tareas archivadas dejan de computar en el progreso.
- Cobertura completa de modo claro en modales, paneles de IA, tarjetas editoriales y superficies de Ventas, Trabajo, Caja y Ajustes; la carga diferida de pestañas de proyecto distingue entre «cargando» y «vacío».
- El asistente de puesta en marcha deja de abrirse automáticamente en cada navegador en modo central.
- Ventas sincroniza el libro de stock legado con `stock_balances` y refuerza validaciones de cantidades, precios, IVA, inventario, Caja (permitiendo fecha pasada) y estados de gastos.

### Fixed

- Corrige la tipificación de `$props()` en `src/routes/recibir/[token]/+page.svelte` para `svelte-check` 4.7.5 y alinea el campo `avatar_data_url` en `AuthUser`/`UserInput` de Tauri (`src-tauri/src/models.rs`), restaurando la compilación limpia de `cargo test --locked`.
- La ruta dinámica `/proyectos/[id]` queda registrada en el servidor Node sin prerenderado para que la recarga directa devuelva HTTP 200 en vez de 404/500.
- La recepción de facturas por WhatsApp funciona sin sesión web activa, tolera reintentos del webhook sin duplicar, conserva archivos originales en lecturas fallidas y caduca enlaces a los 30 minutos.
- La cartera de proyectos consulta las tareas desde la empresa propietaria/de tareas de cada proyecto interno (VOURA y empresas del grupo) y corrige tareas históricas asociadas al tenant incorrecto.
- Trabajo preselecciona al usuario conectado al filtrar y crear tareas/subtareas; los hitos económicos impiden repetir mes y siempre ofrecen 36 meses.
- Las tareas en Validación dejan de contarse como vencidas del responsable; el Kanban mantiene seis columnas visibles/desplazables, altura uniforme y cabeceras adherentes.
- Editar el teléfono propio actualiza la disponibilidad de WhatsApp QR al instante; las subidas a Google Drive muestran el documento arriba y limpian el selector al terminar; el resumen WhatsApp excluye registros sin fecha válida.
- Corrige la inicialización en PostgreSQL (`users` antes que `employees`), añade `rectifies_invoice_id` a `invoices`, registra la `anulacion` VERI\*FACTU con perfil fiscal activo al reabrir presupuestos facturados y corrige el replay idempotente JSONB de `POST /api/v1/operator/sales`.
- Corrige fallos silenciosos en Inventario (`Promise.allSettled` con alertas y cabeceras alineadas), la insignia de sección padre en rutas anidadas, el submenú `TPV y tickets` bajo Ventas, el estado guiado local en Presupuestos, la alerta vacía de `ProductEditor`, el ajuste en barra de `RichDescriptionEditor`, la apertura adaptativa al viewport en `Select`, avisos de `cargo clippy` y fechas relativas en tests de Trabajo.

### Migration & Ops notes

- **PostgreSQL y browser store:** las migraciones del esquema PostgreSQL (incluyendo `rectifies_invoice_id` y `users` previo a `employees`) y del almacenamiento local se aplican automáticamente al iniciar; en PostgreSQL se crean perfiles fiscales y ajustes por defecto para todas las empresas activas.
- **Cloudflare D1 (`crm.nix-0.com`):** añade las migraciones `0003_inventory_foundation.sql` (almacenes, ubicaciones, saldos, movimientos, proveedores y columnas de catálogo) y `0004_operator_idempotency.sql` (`idempotency_keys`), ampliando `workers/cloudflare/src/index.ts` con inventario multi-almacén, ventas RPC/REST idempotentes, dashboard real y manejo HTTP explícito; los comandos RPC de `/proyectos`, `/trabajo`, facturación, gastos, personal y WhatsApp siguen pendientes en D1 (operativos en modo local y Node+PostgreSQL central).
- **VERI\*FACTU:** el módulo incluido es exclusivamente preparación local (encadenado SHA-256 y QR de pruebas) y **no** sustituye una certificación ni realiza remisión automática a la AEAT.

---

## [0.3.3] — 2026-11-22

### Changed

- Actualiza Marked, Svelte Check, los tipos de Node y Wrangler, junto con las versiones de Tauri, su plugin de apertura, Rand, Rusqlite y Thiserror fijadas para escritorio.

## [0.3.2] — 2026-08-04

### Fixed

- En Ajustes web, la comprobación opcional de Ollama ya no bloquea el listado de usuarios administradores cuando el Worker no expone `ollama_health`.

## [0.3.1] — 2026-08-04

### Fixed

- El Worker Cloudflare/D1 ya implementa el acceso de operador y la administración de usuarios: listado, alta, edición, membresías de empresa y contraseñas temporales de 14 caracteres con cambio obligatorio en menos de 24 horas.
- El flujo de release estable inicializa recursivamente los submódulos de plugins antes de construir el bundle Cloudflare.

## [0.3.0] — 2026-07-30

### Added

- Módulo multiempresa Trabajo (fase 1): bandeja persistente y categorizada (`/trabajo`), migración browser store v6, esquema e índices PostgreSQL con RLS por tenant, captura de avisos desde el Dashboard y flag centralizado `supportsWorkManagement()`.

- Gestión de plugins por tenant en Ajustes, con activación y configuración independientes por empresa.
- Plugin de conexión PostgreSQL externa mediante referencias seguras a variables de entorno.
- Plugin Stripe MCP para el asistente, con lista cerrada de herramientas, auditoría y confirmación humana obligatoria para escrituras.
- Perfil Maestro con vista normal de empresas asignadas y despliegue explícito y autorizado de todos los tenants.
- Selector de proveedores guardados al crear o editar artículos, con alta rápida sin perder el formulario y conservación de proveedores históricos.
- Landing pública editorial y hero original para presentar el CRM antes del acceso.
- Shell: accesos rápidos con deep-link `?nuevo=1` (producto, cliente, caja, TPV) (#12).
- **Onboarding guiado** 1ª sesión: tienda → producto → CTA primera venta; se puede saltar (#11).
- **Cobertura de stock** (~días a ritmo de 14 d) en inventario y alertas del dashboard (#22).
- Tauri/SQLite: `return_sale_lines` con migración de devoluciones parciales, stock y caja netos (#24).
- Documentado el contrato de paridad RPC/Tauri para ventas y devoluciones (#24).
- Carga diferida de `AiDrawer` y `marked`: el shell no descarga IA antes de abrirla (#20).
- Bloqueo de sesión por inactividad configurable (15 min por defecto; 0 lo desactiva) y ajustes restringidos por rol (#21).
- Recordatorio de copia en dashboard, fecha persistente y validación de checksum antes de restaurar en modo local (#19).
- Modo claro persistente, tokens de contraste, movimiento reducido y guía del design system (#18).
- Vista local de reposición con cálculo por ventas, cantidades editables y CSV para proveedor (#16).
- TPV express con hasta ocho favoritos persistentes, chips táctiles y atajos F2/Esc (#15).
- Ficha de cliente con valor neto, frecuencia, última compra, segmento e inicio de venta preseleccionado (#17).
- Dashboard con deltas diarios, tendencia de siete días y alertas enlazadas (#13).
- Copiloto local con herramientas de ventas, stock y reposición basadas en datos reales (#14).
- Base de API central v1 con OpenAPI, health/readiness y receta PostgreSQL 18 + pgvector (#26).
- Índice semántico privado por tenant, sin clientes ni ventas, preparado para embeddings locales (#32).
- Catálogo central con estado de publicación y metadatos de producto para el tenant Meiga (#28).
- El despliegue central ya no inserta datos demo al migrar (#26).

### Changed
- Extraído e integrado el plugin `stripe_mcp` desde `vendor/hexa-crm-plugins` -> `plugins/stripe`, ambos pinneados por SHA de commit inmutable; `database_bridge` permanece in-tree (`src/lib/plugins/`). Se requiere `git submodule update --init --recursive` al sincronizar.
- Documentada la arquitectura de separación Host-plugins y la especificación del agregador `hexa-crm-plugins` compuesto por submódulos de Git pinneados a versiones estables.
- Cabecera autenticada adaptada al lenguaje editorial de la landing: contexto de área, selector de empresa custom, identidad de sesión y acciones responsive.
- Rediseño editorial completo del área autenticada: Pulso, Inventario, TPV e historial, Caja, Clientes, Impuestos y Ajustes comparten la jerarquía y estética de la landing.
- Onboarding, cambio forzado de contraseña, modales, estados vacíos, toasts y asistente IA se alinean con el mismo sistema visual y responsive.
- Rediseño integral del shell, navegación, login, tarjetas y sistema visual inspirado en una experiencia retail editorial.
- **Cerrar sesión** explícito en header y sidebar (sustituye «Bloquear»); toast al salir (#9).
- Navegación en **español de comercio** (#12).
- Naming comercial **Hexa** + tagline «Asistente de tienda · IA local opcional» en login/shell (#23). Package npm sigue `hexa-crm`.
- CI queda orientado a `main`; la protección documentada exige squash, revisión y el check `quality` (#1).

### Fixed
- El selector de empresa de la cabecera permanece por encima del contenido y permite pulsar todas las opciones del desplegable.

### Pendiente / backlog
- Dashboard de mando completo (#13) y copiloto IA con tools (#14)
- CRM valor cliente (#17), TPV favoritos (#15), reposición sugerida (#16)
- Settings por empresa (M1b)
- Design system light (#18); idle timeout (#21)


---

## [0.2.1-rc.2] — 2026-07-24

### Fixed
- **Aislamiento multiempresa crítico de productos en PostgreSQL/RPC:** Se corrigió un fallo por el cual `upsert_product()` no resolvía la empresa activa (`active_company_id`) de la sesión. Los `INSERT` no incluían `company_id` cayendo en el valor por defecto `1`, y los `UPDATE` filtraban exclusivamente por `id`. Con este fix, la creación, edición y ajuste de stock de productos operan siempre sobre el tenant activo de la sesión del usuario, rechazando modificaciones sobre productos de otros tenants e ignorando cualquier `company_id` recibido en el payload.


---

## [0.2.1-rc.1] - 2026-07-23

### Added
- Integración del agregador Stripe.

### Fixed
- Arreglo de Plugins en modo local.


---

## [0.2.0] — 2026-07-19

Primera release semántica completa del producto bajo el nombre canónico **hexa-crm**
(antes “Nix-C”). Incluye multi-empresa P0, devoluciones parciales, arqueo de caja,
reorganización de Ajustes y actualizaciones vía GitHub Releases.

### Added
- **Multi-empresa (Company Tenant P0):** empresas SHOP/DEV, membresías, switcher de empresa activa, filtrado de ventas/productos y helper de billing por empresa.
- **Devolución parcial de líneas** en historial de ventas (`return_sale_lines`): stock, caja e IVA netos; anular resto unificado.
- **Arqueo de caja:** contado físico vs saldo del sistema, descuadre (sobrante/faltante) y registro de movimiento categoría `arqueo`.
- **Actualizaciones desde GitHub** en Ajustes (buscar / abrir descarga de Releases).
- **Ajustes por categorías** (nav Cuenta → Tienda → Equipo → IA → Actualizaciones → Sistema) con zona de peligro separada.
- Servidor **MCP** `@hexa-nix/hexa-crm-mcp` con env `HEXA_CRM_*` (y legado `NIX_C_*`).
- Catálogo de producto `PRODUCT_NAME` / branding **hexa-crm**.
- Docs: `docs/UPDATE_FROM_GITHUB.md`, análisis multi-empresa, memoria de mejora continua (ciclos 7–9).

### Changed
- Nombre de producto y package npm: **hexa-crm** (UI, Tauri `productName`, MCP, backups `hexa-crm-backup`).
- Cierre de caja del día: incluye `partially_returned`, ventas netas en display y neto de caja sin doble restar reembolsos.
- `cancel_sale` devuelve unidades restantes (compatible con devoluciones parciales previas).
- Storage keys `hexa-crm-*` con lectura de legado `nix-c-*`.

### Fixed
- Integridad de totales/IVA/dashboard tras devoluciones parciales (browser-store y Postgres).
- Carga cognitiva de Ajustes (ya no es un monobloque de todos los paneles).

### Fixed

- **Endurecimiento post-revisión Gate 2 (Cloudflare Worker + Node SSR/RPC):** añade validación CSRF same-origin (`Origin` / `Sec-Fetch-Site`) en las mutaciones con cookie `/api/storage/google-drive/*` del Worker, unifica el chequeo de pausa pública `OPENAI_OAUTH_PUBLIC_ENABLED` en `postgresApi.ai_chat` y `postgresApi.ollama_health` usando el origen de la petición, preserva `logo_data_url` en `login` de Cloudflare D1, propaga `request.signal` y corrige el doble cierre de `ReadableStream` en el flujo Ollama de `src/routes/api/ai/stream/+server.ts`, exige validación estricta de esquema de cursor (`invalid_cursor`) y rechaza `limit: null` (`invalid_limit`) en `workers/cloudflare/src/db.ts`, y pagina la búsqueda de usuarios de WhatsApp más allá de 100 usuarios por tenant.

### Security / ops
- Identifier Tauri se mantiene `com.hexa.nixc` (no romper installs desktop).
- DB Postgres `nix_crm` y contenedor Docker `nix-c-postgres` se mantienen como alias operativos.
- Contenedores Incus `nix-c-web` / `nix-c-srv` (remoto `voura`) actualizados a este build.

### Migration notes
- Claves localStorage antiguas `nix-c-store-*` se migran al vuelo.
- Formato backup `nix-c-backup` sigue siendo restorable.
- Variables MCP: preferir `HEXA_CRM_URL` / `HEXA_CRM_AGENT_TOKEN`.

---

## [0.1.0] — 2026-07-19

Primera release pública (tag `v0.1.0`).

### Added
- CRM/TPV local-first: inventario, ventas, caja, clientes, IVA ES, IA Ollama.
- Auth con sesión/token y contraseñas temporales.
- Artefacto servidor `Nix-C-0.1.0-server.tgz` + `SHA256SUMS.txt` en GitHub Releases.
- Licencia MIT, docs de comunidad y aviso fiscal (no Veri*Factu homologado).

---

[Unreleased]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.2.1-rc.2...v0.3.0
[0.2.1-rc.2]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.2.1-rc.1...v0.2.1-rc.2
[0.2.1-rc.1]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.2.0...v0.2.1-rc.1
[0.2.0]: https://github.com/HEXA-NIX/hexa-crm/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/HEXA-NIX/hexa-crm/releases/tag/v0.1.0
