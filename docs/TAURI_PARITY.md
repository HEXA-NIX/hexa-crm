# Paridad de comandos Tauri y RPC

La aplicación web llama a `/api/rpc`; la aplicación desktop usa `invoke`. Ambos
backends deben conservar las mismas reglas de negocio, importes en céntimos y
mensajes de error en español.

| Operación | Web/RPC | Tauri/SQLite | Regla comprobada |
|---|---|---|---|
| Crear venta | `create_sale` | `create_sale` | stock, IVA y caja |
| Anular venta | `cancel_sale` | `cancel_sale` | solo unidades pendientes tras una devolución |
| Devolver líneas | `return_sale_lines` | `return_sale_lines` | stock, caja, `returned_qty`, `refunded_cents` |
| Historial | `list_sales` / `get_sale` | `list_sales` / `get_sale` | estado y importes devueltos visibles |

## Devoluciones parciales

SQLite migra automáticamente `sales.refunded_cents` y
`sale_lines.returned_qty`. El comando rechaza líneas ajenas, cantidades no
positivas, duplicadas y superiores a las unidades pendientes. Cada devolución
crea el movimiento de stock y el gasto de caja dentro de la misma transacción.

La asignación de céntimos mantiene el redondeo: el último artículo devuelto de
una línea recibe el resto, de modo que la devolución completa coincide siempre
con el total original de la línea.

## Entorno Rust/Tauri, fechas y auditoría de dependencias

- **Versiones soportadas:** Rust `>= 1.89` (`1.96.0` fijado en el job CI `rust-tauri`), `tauri 2.13.1`, `tauri-build 2.8.1`, `tauri-plugin-opener 2.7.3`, `rusqlite 0.44.0` (`libsqlite3-sys 0.41.0`) y `jiff 0.2.x` (sustituye a `chrono`).
- **Formato temporal:** `db.rs` persiste timestamps RFC3339 UTC con `jiff::Timestamp` y acepta tanto el formato legado `+00:00` como `Z` en `is_temp_expired`; `reports.rs` y `ai.rs` calculan `YYYY-MM-DD`, `YYYY-MM` y `ayer` con `jiff::Zoned::now()` / `.yesterday()` respetando transiciones DST locales.
- **Verificación local:**
  ```bash
  (cd src-tauri && cargo check --locked && cargo test --locked)
  ```
- **Política `cargo audit`:** el job `rust-tauri` en `.github/workflows/ci.yml` ejecuta `cargo check --locked`, `cargo test --locked` y `cargo audit --deny warnings` cuando cambia `src-tauri/**` o en `push`/`workflow_dispatch`. Falla ante cualquier vulnerabilidad, `unsound` o crate `yanked`; solo se aceptan `--ignore <RUSTSEC-ID>` acotados y fechados para avisos `unmaintained` transitivos de Tauri sin alternativa upstream (`RUSTSEC-2026-0370`/`0371`/`0372` en `zvariant`/`zbus_names`/`zvariant_derive` vía `tauri-plugin-opener 2.7.3` → `zbus 5.18.0`, revisados `2026-12-23`).
