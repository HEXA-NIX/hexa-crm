# Persistencia en Cloudflare

La base se elige por entorno con `DATA_BACKEND`:

- `d1`: Worker Cloudflare con el binding `DB`; es el modo desplegado por
  `workers/cloudflare/wrangler.jsonc`.
- `postgres`: runtime Node central existente con `DATABASE_URL` y
  `HEXA_CENTRAL_MODE=1`. Conserva PostgreSQL, pgvector y las políticas RLS.

Los dos modos no comparten datos ni migraciones. No se debe configurar una
`DATABASE_URL` en el Worker D1; los secretos PostgreSQL pertenecen únicamente
al despliegue Node/central.

## Contrato `Env`, `compatibility_date >= 2026-11-17` y `Request.signal`

- `workers/cloudflare/wrangler.jsonc` fija `"compatibility_date": "2026-12-17"` y `"compatibility_flags": []`.
- Los tipos del Worker se generan con `npm run cf:types` en `workers/cloudflare/worker-configuration.d.ts` y `workers/cloudflare/src/types.ts` extiende `Cloudflare.Env` conservando como opcionales los secretos de entorno (`HEXA_MASTER_ENCRYPTION_KEY`, `OPENAI_API_KEY`, `OPENAI_OAUTH_*`, `GOWA_*`, etc.).
- El job `cloudflare-d1` de CI ejecuta `npx wrangler types workers/cloudflare/worker-configuration.d.ts -c workers/cloudflare/wrangler.jsonc --check` para impedir drift.
- **Matriz pre vs. post `2026-11-17`:**
  - *ESM / top-level await:* los módulos del Worker no dependen de *top-level await*; comportamiento equivalente antes y después de `2026-11-17`.
  - *`Request.signal`:* `workers/cloudflare/src/index.ts`, `workers/cloudflare/src/handlers/ai.ts`, `workers/cloudflare/src/handlers/finance.ts` y `src/lib/ai/provider.ts` propagan `request.signal` a las llamadas `fetch` salientes (OpenAI, ChatGPT OAuth, Ollama) y lectores SSE, devolviendo `499` y cancelando streams ante `AbortError` sin rechazos no capturados.
- Para el procedimiento de rollback en `<= 15 min` de `compatibility_date` o `compatibility_flags`, ver `docs/RELEASES.md`.

## Paginación D1, proyecciones explícitas y límite de 50 MB

- Ninguna consulta `.all()` en `workers/cloudflare/src/` se ejecuta sin `LIMIT` acotado (`MAX_PAGE_LIMIT = 100`).
- Las tablas con columnas binarias o *data URL* grandes (`companies.logo_data_url`, `expense_documents.attachments`, `products.evidence`) usan proyecciones explícitas en rutas de contexto, agregación (`vat_summary`, `model303_draft`), prompts IA y operador.
- **Paginación opt-in por cursor/límite:**
  - Los comandos RPC de colección (`list_products`, `list_customers`, `list_sales`, `list_cash_movements`, `list_suppliers`, `list_warehouses`, `list_stock_locations`, `list_stock_balances`, `list_inventory_movements`, `list_expense_documents`, `list_invoices`, `list_budgets`, `list_verifactu_records`, `list_users`, `list_employees`, `list_payrolls`, `list_work_projects`, `list_work_items`, `list_work_categories`, `list_work_members`, `portal_list_projects`) devuelven `{ items, next_cursor, has_more }` cuando reciben `{ paginated: true }` o `cursor`/`limit`, y ensamblan todas las páginas por lotes internos cuando se invocan sin argumentos de paginación.
  - Los endpoints `GET /api/v1/operator/products`, `/customers` y `/sales` aceptan `?cursor=&limit=` (máximo `100`) y devuelven `{ data, next_cursor, has_more }`.
  - `src/lib/api/client.ts`, `src/lib/api/remote-operator.ts` y `tools/mcp/src/actions/*` recorren automáticamente todas las páginas mediante cursor hasta `next_cursor === null` para evitar cualquier truncamiento silencioso.
