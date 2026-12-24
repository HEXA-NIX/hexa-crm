# Proceso de releases — hexa-crm

A partir de **0.2.0**, **todo cambio que vaya a producción debe quedar documentado**
en el changelog y, al publicar, en las notas de la GitHub Release.

## Fuentes de verdad

| Artefacto | Rol |
|-----------|-----|
| `CHANGELOG.md` | Historial humano de cambios (Keep a Changelog) |
| `package.json` → `version` | Versión de app (también Tauri / update check) |
| `src-tauri/tauri.conf.json` → `version` | Debe coincidir con package.json |
| `src-tauri/Cargo.toml` → `version` | Debe coincidir |
| Tag git `vMAJOR.MINOR.PATCH` | Inmutable; fuente del canal **stable** |
| GitHub Release | Distribución + notas + assets |

## Versionado

SemVer:

- **MAJOR** — roturas de API/datos incompatibles o rebranding mayor.
- **MINOR** — features compatibles (p. ej. 0.1 → 0.2 con multi-empresa, arqueo…).
- **PATCH** — fixes y docs sin feature nueva.

Prefijos de pre-release: `v0.2.0-beta.1`, `v0.2.0-rc.1`.

## Checklist obligatorio antes de publicar

1. **CHANGELOG**
   - Mover lo de `[Unreleased]` a una sección `## [X.Y.Z] — YYYY-MM-DD`.
   - Categorías: `Added` / `Changed` / `Fixed` / `Deprecated` / `Removed` / `Security`.
   - Mencionar migraciones (DB, localStorage, env vars).
2. **Versión alineada** en `package.json`, lockfile raíz, `tauri.conf.json`, `Cargo.toml` (y MCP si aplica).
3. **Tests verdes:** `npm test` (y `npm run check` si se tocó UI/types).
4. **Rust / Tauri (si se toca `src-tauri/` o antes de release desktop):**
   - Toolchain Rust soportada: **`rustc >= 1.89`** (CI fija `1.96.0`) y **Tauri `2.13.x`** (`tauri-build 2.8.x`, `tauri-plugin-opener 2.7.x`, `rusqlite 0.44.x`, `jiff 0.2.x`).
   - Reproducción local obligatoria:
     ```bash
     (cd src-tauri && cargo check --locked && cargo test --locked)
     ```
   - **Política `cargo audit` (job CI `rust-tauri`):** debe fallar ante **cualquier** advisory de **vulnerabilidad**, `unsound` o `yanked` (`cargo audit --deny warnings`). Solo se permiten exclusiones `--ignore <RUSTSEC-ID>` acotadas y con fecha de revisión documentada para avisos `unmaintained` estrictamente transitivos del árbol de Tauri cuando no exista reemplazo upstream (`RUSTSEC-2026-0370` `zvariant`, `RUSTSEC-2026-0371` `zbus_names`, `RUSTSEC-2026-0372` `zvariant_derive` vía `tauri-plugin-opener 2.7.3` → `zbus 5.18.0`, revisados el `2026-12-23`); nunca se silencian vulnerabilidades.
5. **Build:** `npm run build` (adapter-node → `build/`).
6. **Git**
   - Commits en `feat/*` o directamente integrados en `dev` según flujo del equipo.
   - Tag anotado: `git tag -a vX.Y.Z -m "hexa-crm X.Y.Z"`.
   - Push de rama + tag (`git push origin dev --tags` o tag suelto).
7. **GitHub Release**
   - Crear release desde el tag (no draft si el checker de updates debe verla).
   - Pegar el cuerpo desde CHANGELOG (sección de esa versión).
   - Adjuntar assets (tarball servidor y/o instaladores) + checksums si hay binarios.
8. **Despliegue Incus** (si aplica entorno `voura`)
   - Ver sección siguiente; anotar host/commit en las notas internas del ciclo o en el cuerpo de la release.

## Qué documentar (y qué no)

**Sí documentar**

- Features visibles (UI, API RPC nuevas, MCP tools).
- Cambios de comportamiento de negocio (IVA, stock, caja, auth).
- Migraciones de schema / storage / env.
- Breaking changes y pasos de upgrade.
- Fixes de seguridad o de integridad de datos.

**No hace falta en CHANGELOG**

- Refactors internos sin cambio de comportamiento.
- Ruido de formato/deps menores (salvo CVEs).
- Experimentos solo en `.grok/continuous-improvement/` sin llegar a código de producto.

Cada **ciclo de mejora continua** que entre en `dev` debe dejar al menos una línea en `[Unreleased]` el mismo día.

## Despliegue Cloudflare/D1 (web de producción actual)

La web actual de `crm.nix-0.com` se publica desde
`.github/workflows/cloudflare-stable-release.yml`, no mediante un push directo
desde un checkout local. Una GitHub Release estable hace checkout del tag y sus
submódulos, ejecuta `npm ci` y `npm run build:cloudflare`, aplica las
migraciones D1 y despliega el Worker con `--keep-vars`.

El token Cloudflare pertenece exclusivamente a los secretos de GitHub. Tras el
workflow, verifica al menos:

```bash
curl -fsS https://crm.nix-0.com/api/health
```

El dispatch manual está destinado a redesplegar un tag estable publicado. La
validación actual del workflow no fuerza el resultado de su filtro `jq`, por lo
que, antes de usarlo, exige autorización y verifica de forma explícita que la
Release no es draft ni prerelease:

```bash
gh release view TAG --repo HEXA-NIX/hexa-crm --json isDraft,isPrerelease
```

Devuelve código/assets a ese tag, pero **no revierte migraciones D1**; evalúa
el schema antes de llamarlo rollback.

### Matriz de compatibilidad Cloudflare Workers (pre vs. post `2026-11-17`) y rollback (<= 15 min)

| Aspecto de runtime | Pre `2026-11-17` (`2026-07-30`) | Post `2026-11-17` (`2026-12-17`, actual) | Impacto en `hexa-crm` |
|--------------------|----------------------------------|-------------------------------------------|------------------------|
| **Tipos `Env`** | Interfaz manual en `workers/cloudflare/src/types.ts` | Generados con `npm run cf:types` → `workers/cloudflare/worker-configuration.d.ts` (`Cloudflare.Env`), verificados en CI con `--check` | 0 drift entre `wrangler.jsonc` y TypeScript; secretos opcionales conservados |
| **`compatibility_flags`** | Implícitos por fecha | Declarados explícitamente (`"compatibility_flags": []` en `workers/cloudflare/wrangler.jsonc`) | Comportamiento determinista entre `wrangler dev`, CI y despliegue |
| **ESM y *top-level await*** | Evaluación estándar de módulos ESM | Sin cambios incompatibles en `workers/cloudflare/src/*` (sin *top-level await* ni estado mutable global no seguro) | Arranque de isolate idéntico y reproducible |
| **`Request.signal`** | Señal de aborto opcional/heredada | Propagación activa de `request.signal` en `index.ts`, `handlers/ai.ts`, `handlers/finance.ts` y `src/lib/ai/provider.ts` hacia `fetch` salientes (OpenAI/Ollama) y streams SSE | Cancelación limpia de cliente (`499`) sin promesas rechazadas ni fugas |
| **Consultas D1 y límite 50 MB** | Consultas de colección sin `LIMIT` | Paginación keyset opt-in (`cursor`/`limit`, máx. `100`), proyecciones explícitas (sin `SELECT *` sobre `*_data_url`) y lotes acotados en `export_backup`/`vat_summary`/`model303_draft` | Sin truncamiento silencioso en clientes (auto-paginación en `client.ts`, `remote-operator.ts` y MCP) y respuestas seguras bajo 50 MB |

**Procedimiento de rollback de `compatibility_date` / flags (<= 15 min):**

1. **Revertir configuración de runtime (<= 3 min):**
   - Restaurar `compatibility_date` (p. ej. `"2026-07-30"`) y `compatibility_flags` en `workers/cloudflare/wrangler.jsonc`.
   - Regenerar tipos con `npm run cf:types` para mantener sincronizado `workers/cloudflare/worker-configuration.d.ts`.
2. **Validar localmente antes de promover (<= 5 min):**
   ```bash
   npm run cf:types -- --check
   npm run check && npm test && npm run build:cloudflare
   WRANGLER_SEND_METRICS=false npm run test:d1-e2e
   ```
3. **Redesplegar Worker sin tocar D1 (<= 5 min):**
   - Con autorización del release owner, lanzar el workflow `cloudflare-stable-release.yml` sobre el tag estable previo (o `npx wrangler rollback --config workers/cloudflare/wrangler.jsonc` / `npx wrangler deploy --config workers/cloudflare/wrangler.jsonc --keep-vars` desde el commit revertido).
   - Confirmar salud y rutas críticas:
     ```bash
     curl -fsS https://crm.nix-0.com/api/v1/health
     ```
   - Este rollback de código/runtime **no** requiere revertir migraciones D1.

## Despliegue Incus/PostgreSQL (modo central alternativo)

Este camino corresponde al runtime Node central con PostgreSQL. No es el
despliegue Worker/D1 actual y no comparten datos ni migraciones. Úsalo solo si
el objetivo explícito es ese modo; consulta también `CENTRAL_DEPLOYMENT.md`.

Remoto habitual: **`voura`** (túnel SSH → `127.0.0.1:8443`).

| Contenedor | Rol |
|------------|-----|
| `nix-c-web` | App Node (SvelteKit adapter-node) en `/root/nix-c`, OpenRC `nix-c`, puerto 3000 + cloudflared |
| `nix-c-srv` | PostgreSQL (`nix_crm`) |

Script de ayuda (desde la raíz del repo, con túnel activo):

```bash
# 1) build local
npm ci && npm test && npm run build

# 2) empaquetar artefacto de deploy
tar -czf /tmp/hexa-crm-server.tgz \
  --exclude=node_modules --exclude=.git \
  -C . build package.json package-lock.json

# 3) copiar y reiniciar servicio en el contenedor web
incus file push /tmp/hexa-crm-server.tgz voura:nix-c-web/tmp/hexa-crm-server.tgz
incus exec voura:nix-c-web -- sh -lc '
  set -e
  cd /root/nix-c
  tar -xzf /tmp/hexa-crm-server.tgz
  npm ci --omit=dev
  rc-service nix-c restart
  rc-service nix-c status
'
```

Variables de producción en el OpenRC del contenedor (`/etc/init.d/nix-c`):

- `PORT=3000`, `HOST=0.0.0.0`
- `DATABASE_URL=postgresql://…@nix-c-srv:5432/nix_crm`

Tras desplegar, verificar:

- `incus exec voura:nix-c-web -- wget -qO- http://127.0.0.1:3000/ | head`
- En la app: Ajustes → Actualizaciones → versión **X.Y.Z**

## Canales

| Canal | Cómo |
|-------|------|
| **stable** | Tag `vX.Y.Z` + Release no-prerelease |
| **beta / rc** | Tag con sufijo + Release prerelease |
| **nightly** | CI sobre `main` (cuando exista workflow); no sustituye CHANGELOG de features |

## Responsabilidades

- **Director de dev:** puede integrar en `dev`, documentar Unreleased y proponer release.
- **Humano / release owner:** decide merge `dev` → `main`, publica tag/Release y autoriza despliegue prod.

No force-push a `main`. No release sin CHANGELOG.
