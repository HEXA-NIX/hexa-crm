import {
  resolveDefaultsForNewProduct,
  validateProductFields,
  validateProductPublicationInvariants,
} from "../../../src/lib/inventory/publication-rules";
import type { ProductInput } from "../../../src/lib/types";
import { isVatRate, lineBreakdown, type VatRate } from "../../../src/lib/vat";

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: {
    changes?: number;
    last_row_id?: number;
  };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

class HttpError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type User = {
  id: number;
  username: string;
  display_name: string;
  role: "admin" | "cajero";
  active: number;
  created_at: string;
  must_change_password: number;
  temp_password_issued_at: string | null;
};

type CentralOperator = Pick<
  User,
  "id" | "username" | "display_name" | "role" | "must_change_password" | "temp_password_issued_at"
> & { company_id: number; tenant_code: string };

const encoder = new TextEncoder();

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
function error(message: string, status = 400, extra?: Record<string, unknown>) {
  return json({ error: message, ...(extra ?? {}) }, status);
}
function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function digest(value: string) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
async function tokenHash(token: string) {
  return digest(`session:${token}`);
}
async function hashCredential(secret: string) {
  const value = secret.trim();
  if (!value) throw new HttpError("Credencial vacía", 400);
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const salt = hex(bytes.buffer);
  return `v1$${salt}$${await digest(`${salt}:${value}`)}`;
}
function generateTemporaryPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => chars[byte % chars.length]).join("");
}
function permanentPasswordError(password: string) {
  const value = password.trim();
  if (value.length < 8) return "La contraseña debe tener al menos 8 caracteres";
  if (value.length > 128) return "La contraseña es demasiado larga";
  return null;
}
function publicUser(user: User) {
  const { pin_hash: _credentialHash, active, must_change_password, ...safe } = user as User & { pin_hash?: string };
  return { ...safe, active: !!active, must_change_password: !!must_change_password, company_ids: [1] };
}
function publicUserWithCompanies(user: User, companyIds: number[]) {
  return { ...publicUser(user), company_ids: companyIds };
}

function mapProductRow(row: Record<string, unknown>) {
  return {
    ...row,
    active: !!row.active,
    supplier_name: String(row.supplier_name ?? ""),
    supplier_contact: String(row.supplier_contact ?? ""),
    supplier_email: String(row.supplier_email ?? ""),
    supplier_phone: String(row.supplier_phone ?? ""),
    fulfillment_mode: String(row.fulfillment_mode ?? "own_stock"),
    stock_location: String(row.stock_location ?? "Almacén principal"),
    condition_code: String(row.condition_code ?? "used"),
    publication_status: String(row.publication_status ?? "published"),
    sales_policy: String(row.sales_policy ?? "own_stock"),
    supplier_source_status: String(row.supplier_source_status ?? "not_applicable"),
    supply_status: String(row.supply_status ?? "not_applicable"),
    supplier_last_verified_at: row.supplier_last_verified_at ?? null,
    availability_eta: row.availability_eta ?? null,
  };
}

function mapMovementRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    product_id: Number(row.product_id),
    product_sku: String(row.product_sku ?? ""),
    product_name: String(row.product_name ?? ""),
    movement_type: String(row.movement_type),
    reason: String(row.reason_code ?? ""),
    quantity: Number(row.qty ?? 0),
    from_location_id: row.from_location_id == null ? null : Number(row.from_location_id),
    to_location_id: row.to_location_id == null ? null : Number(row.to_location_id),
    from_location_name: row.from_location_name ? String(row.from_location_name) : null,
    to_location_name: row.to_location_name ? String(row.to_location_name) : null,
    unit_cost_cents: Number(row.cost_cents ?? 0),
    reference_type: row.ref_type ? String(row.ref_type) : null,
    reference_id: row.ref_id == null ? null : Number(row.ref_id),
    reversed_movement_id: row.reversed_movement_id == null ? null : Number(row.reversed_movement_id),
    is_reversal: !!row.is_reversal,
    notes: row.notes ? String(row.notes) : null,
    created_by: row.actor_id == null ? null : Number(row.actor_id),
    created_by_name: row.created_by_name ? String(row.created_by_name) : null,
    created_at: String(row.created_at ?? ""),
  };
}

async function verifyCredential(secret: string, stored: string) {
  const [version, salt, expected] = stored.split("$");
  return version === "v1" && !!salt && expected === (await digest(`${salt}:${secret.trim()}`));
}

async function session(env: Env, token: string | null) {
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.*, s.active_company_id
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?
       AND datetime(s.expires_at) > CURRENT_TIMESTAMP`,
  )
    .bind(await tokenHash(token))
    .first<User & { active_company_id: number }>();
}

function operatorPayload(operator: CentralOperator) {
  return {
    id: String(operator.id),
    username: operator.username,
    display_name: operator.display_name,
    role: operator.role,
    must_change_password: !!operator.must_change_password,
    temp_password_issued_at: operator.temp_password_issued_at,
  };
}

async function centralOperatorSession(env: Env, token: string | null) {
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.must_change_password,
            u.temp_password_issued_at, s.active_company_id AS company_id, c.code AS tenant_code
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN companies c ON c.id = s.active_company_id
     WHERE s.token_hash = ?
       AND datetime(s.expires_at) > CURRENT_TIMESTAMP
       AND u.active = 1
       AND c.active = 1`,
  )
    .bind(await tokenHash(token))
    .first<CentralOperator>();
}

function bearer(request: Request, args: Record<string, unknown>) {
  const value = request.headers.get("Authorization");
  return value?.startsWith("Bearer ") ? value.slice(7) : typeof args.token === "string" ? args.token : null;
}

async function authenticate(env: Env, request: Request, args: Record<string, unknown>) {
  const current = await session(env, bearer(request, args));
  if (!current || !current.active) throw new HttpError("Sesión no válida o expirada", 401);
  return current;
}

async function ensureDefaultLocation(env: Env, companyId: number): Promise<number | null> {
  const existingLoc = await env.DB.prepare(
    "SELECT id FROM stock_locations WHERE company_id = ? AND is_default = 1 AND active = 1 ORDER BY id LIMIT 1",
  )
    .bind(companyId)
    .first<{ id: number }>();
  if (existingLoc?.id) return existingLoc.id;

  await env.DB.prepare(
    "INSERT OR IGNORE INTO warehouses (company_id, code, name, is_default, active) VALUES (?, 'WH-MAIN', 'Almacén Principal', 1, 1)",
  )
    .bind(companyId)
    .run();
  const wh = await env.DB.prepare("SELECT id FROM warehouses WHERE company_id = ? AND code = 'WH-MAIN'")
    .bind(companyId)
    .first<{ id: number }>();
  if (!wh?.id) return null;

  await env.DB.prepare(
    "INSERT OR IGNORE INTO stock_locations (warehouse_id, company_id, code, name, location_type, is_default, allow_negative_stock, active) VALUES (?, ?, 'LOC-MAIN', 'Ubicación Principal', 'warehouse', 1, 0, 1)",
  )
    .bind(wh.id, companyId)
    .run();
  const loc = await env.DB.prepare(
    "SELECT id FROM stock_locations WHERE company_id = ? AND warehouse_id = ? AND code = 'LOC-MAIN'",
  )
    .bind(companyId, wh.id)
    .first<{ id: number }>();
  return loc?.id ?? null;
}

async function queryDashboardStats(env: Env, companyId: number) {
  const todayStats = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(total_cents), 0) AS sales_today_cents,
       COUNT(*) AS sales_today_count
     FROM sales
     WHERE company_id = ? AND status = 'completed' AND date(sold_at) = date('now')`,
  )
    .bind(companyId)
    .first<{ sales_today_cents: number; sales_today_count: number }>();

  const monthStats = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(total_cents), 0) AS sales_month_cents,
       COUNT(*) AS sales_month_count,
       COALESCE(SUM(vat_cents), 0) AS vat_month_cents,
       COALESCE(SUM(subtotal_cents), 0) AS base_month_cents
     FROM sales
     WHERE company_id = ? AND status = 'completed' AND strftime('%Y-%m', sold_at) = strftime('%Y-%m', 'now')`,
  )
    .bind(companyId)
    .first<{
      sales_month_cents: number;
      sales_month_count: number;
      vat_month_cents: number;
      base_month_cents: number;
    }>();

  const cash = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'expense' THEN -ABS(amount_cents) ELSE ABS(amount_cents) END), 0) AS balance
     FROM cash_movements
     WHERE company_id = ?`,
  )
    .bind(companyId)
    .first<{ balance: number }>();

  const low = await env.DB.prepare(
    "SELECT * FROM products WHERE company_id = ? AND active = 1 AND stock <= min_stock ORDER BY stock ASC, updated_at DESC LIMIT 10",
  )
    .bind(companyId)
    .all<Record<string, unknown>>();

  return {
    sales_today_cents: Number(todayStats?.sales_today_cents ?? 0),
    sales_today_count: Number(todayStats?.sales_today_count ?? 0),
    sales_month_cents: Number(monthStats?.sales_month_cents ?? 0),
    sales_month_count: Number(monthStats?.sales_month_count ?? 0),
    cash_balance_cents: Number(cash?.balance ?? 0),
    low_stock: low.results.map(mapProductRow),
    vat_month_cents: Number(monthStats?.vat_month_cents ?? 0),
    base_month_cents: Number(monthStats?.base_month_cents ?? 0),
  };
}

async function fetchMovementById(env: Env, companyId: number, movementId: number) {
  const row = await env.DB.prepare(
    `SELECT im.*,
            p.sku AS product_sku,
            p.name AS product_name,
            fl.name AS from_location_name,
            tl.name AS to_location_name,
            u.display_name AS created_by_name
     FROM inventory_movements im
     LEFT JOIN products p ON im.product_id = p.id AND p.company_id = im.company_id
     LEFT JOIN stock_locations fl ON im.from_location_id = fl.id AND fl.company_id = im.company_id
     LEFT JOIN stock_locations tl ON im.to_location_id = tl.id AND tl.company_id = im.company_id
     LEFT JOIN users u ON im.actor_id = u.id
     WHERE im.company_id = ? AND im.id = ?
     LIMIT 1`,
  )
    .bind(companyId, movementId)
    .first<Record<string, unknown>>();
  return row ? mapMovementRow(row) : null;
}

async function createInventoryMovement(
  env: Env,
  companyId: number,
  actorId: number | null,
  input: Record<string, unknown>,
) {
  const productId = Number(input.product_id);
  if (!Number.isInteger(productId) || productId <= 0) {
    throw new HttpError("product_id es requerido", 400);
  }
  const qty = Number(input.quantity ?? input.qty);
  if (!Number.isInteger(qty) || qty <= 0 || !Number.isFinite(qty)) {
    throw new HttpError("La cantidad debe ser un número entero mayor que 0", 400);
  }
  const movementType = String(input.movement_type ?? "");
  if (!["in", "out", "transfer", "adjustment", "reversal", "initial_stock"].includes(movementType)) {
    throw new HttpError("Tipo de movimiento de inventario no válido", 400);
  }
  const idempotencyKey = input.idempotency_key ? String(input.idempotency_key) : null;
  if (idempotencyKey) {
    const existing = await env.DB.prepare(
      "SELECT id FROM inventory_movements WHERE company_id = ? AND idempotency_key = ? LIMIT 1",
    )
      .bind(companyId, idempotencyKey)
      .first<{ id: number }>();
    if (existing?.id) {
      const hydrated = await fetchMovementById(env, companyId, existing.id);
      if (hydrated) return hydrated;
    }
  }

  const product = await env.DB.prepare("SELECT id, cost_cents, stock FROM products WHERE id = ? AND company_id = ?")
    .bind(productId, companyId)
    .first<{ id: number; cost_cents: number; stock: number }>();
  if (!product) throw new HttpError("Producto no encontrado en la empresa", 404);

  let fromLocationId = input.from_location_id ? Number(input.from_location_id) : null;
  let toLocationId = input.to_location_id ? Number(input.to_location_id) : null;

  if (movementType === "transfer" && (!fromLocationId || !toLocationId || fromLocationId === toLocationId)) {
    throw new HttpError("Selecciona ubicaciones de origen y destino distintas para el traspaso", 400);
  }

  if ((movementType === "in" || movementType === "initial_stock") && !toLocationId) {
    toLocationId = await ensureDefaultLocation(env, companyId);
  } else if (movementType === "out" && !fromLocationId) {
    fromLocationId = await ensureDefaultLocation(env, companyId);
  }

  if (fromLocationId != null) {
    const fromLoc = await env.DB.prepare(
      "SELECT id, allow_negative_stock FROM stock_locations WHERE id = ? AND company_id = ?",
    )
      .bind(fromLocationId, companyId)
      .first<{ id: number; allow_negative_stock: number }>();
    if (!fromLoc) throw new HttpError("La ubicación de origen no pertenece a la empresa activa", 400);
    const bal = await env.DB.prepare(
      "SELECT on_hand, available FROM stock_balances WHERE company_id = ? AND product_id = ? AND location_id = ?",
    )
      .bind(companyId, productId, fromLocationId)
      .first<{ on_hand: number; available: number }>();
    const currentOnHand = Number(bal?.on_hand ?? 0);
    const currentAvailable = Number(bal?.available ?? 0);
    const allowNeg = input.allow_negative_stock === true || !!fromLoc.allow_negative_stock;
    if (!allowNeg && (currentOnHand - qty < 0 || currentAvailable - qty < 0)) {
      throw new HttpError(`Stock insuficiente en ubicación origen (disponible: ${currentAvailable})`, 409);
    }
  }

  if (toLocationId != null) {
    const toLoc = await env.DB.prepare("SELECT id FROM stock_locations WHERE id = ? AND company_id = ?")
      .bind(toLocationId, companyId)
      .first<{ id: number }>();
    if (!toLoc) throw new HttpError("La ubicación de destino no pertenece a la empresa activa", 400);
  }

  const reasonCode = String(input.reason ?? input.reason_code ?? "other");
  const costCents =
    input.unit_cost_cents != null
      ? Number(input.unit_cost_cents)
      : input.cost_cents != null
        ? Number(input.cost_cents)
        : Number(product.cost_cents ?? 0);
  const notes = input.notes ? String(input.notes) : "";
  const refType = input.reference_type ?? input.ref_type ?? "";
  const refId = input.reference_id ?? input.ref_id ?? null;
  const isReversal = input.is_reversal ? 1 : 0;
  const reversedMovementId = input.reversed_movement_id ? Number(input.reversed_movement_id) : null;

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO inventory_movements (
         company_id, product_id, from_location_id, to_location_id, movement_type,
         reason_code, qty, cost_cents, actor_id, notes, ref_type, ref_id,
         idempotency_key, reversed_movement_id, is_reversal
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      companyId,
      productId,
      fromLocationId,
      toLocationId,
      movementType,
      reasonCode,
      qty,
      costCents,
      actorId,
      notes,
      String(refType),
      refId == null ? null : Number(refId),
      idempotencyKey,
      reversedMovementId,
      isReversal,
    ),
  ];

  if (fromLocationId != null) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
           on_hand = stock_balances.on_hand - ?,
           available = stock_balances.available - ?,
           updated_at = CURRENT_TIMESTAMP`,
      ).bind(companyId, productId, fromLocationId, -qty, -qty, qty, qty),
    );
  }

  if (toLocationId != null) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
           on_hand = stock_balances.on_hand + ?,
           available = stock_balances.available + ?,
           updated_at = CURRENT_TIMESTAMP`,
      ).bind(companyId, productId, toLocationId, qty, qty, qty, qty),
    );
  }

  statements.push(
    env.DB.prepare(
      `UPDATE products
       SET stock = COALESCE((SELECT SUM(on_hand) FROM stock_balances WHERE company_id = ? AND product_id = ?), 0),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ?`,
    ).bind(companyId, productId, productId, companyId),
  );

  const results = await env.DB.batch(statements);
  const movementId = Number(results[0]?.meta?.last_row_id ?? 0);
  const created = await fetchMovementById(env, companyId, movementId);
  if (!created) throw new HttpError("No se pudo recuperar el movimiento creado", 500);
  return created;
}

async function upsertProductRecord(
  env: Env,
  companyId: number,
  input: ProductInput & Record<string, unknown>,
  requireAdminFields = false,
) {
  const normalizedInput: ProductInput = {
    id: input.id ? Number(input.id) : null,
    sku: String(input.sku ?? "").trim(),
    name: String(input.name ?? "").trim(),
    description: String(input.description ?? ""),
    category: String(input.category ?? ""),
    stock: input.stock == null ? undefined : Number(input.stock),
    min_stock: input.min_stock == null ? undefined : Number(input.min_stock),
    cost_cents: Number(input.cost_cents ?? 0),
    price_cents: Number(input.price_cents ?? 0),
    vat_rate: Number(input.vat_rate ?? 21) as ProductInput["vat_rate"],
    supplier_name: String(input.supplier_name ?? ""),
    supplier_contact: String(input.supplier_contact ?? ""),
    supplier_email: String(input.supplier_email ?? ""),
    supplier_phone: String(input.supplier_phone ?? ""),
    fulfillment_mode: (input.fulfillment_mode as ProductInput["fulfillment_mode"]) ?? "own_stock",
    stock_location: String(input.stock_location ?? "Almacén principal"),
    condition_code: (input.condition_code as ProductInput["condition_code"]) ?? "used",
    publication_status: input.publication_status as ProductInput["publication_status"],
    sales_policy: input.sales_policy as ProductInput["sales_policy"],
    supplier_source_status: input.supplier_source_status as ProductInput["supplier_source_status"],
    supply_status: input.supply_status as ProductInput["supply_status"],
    supplier_last_verified_at: input.supplier_last_verified_at as string | null | undefined,
    availability_eta: input.availability_eta as string | null | undefined,
    active: input.active === false ? false : true,
  };

  const id = Number(normalizedInput.id ?? 0);
  if (id) {
    const existing = await env.DB.prepare("SELECT * FROM products WHERE id = ? AND company_id = ?")
      .bind(id, companyId)
      .first<Record<string, unknown>>();
    if (!existing) throw new HttpError("Producto no encontrado", 404, "product_not_found");

    const fieldCheck = validateProductFields(normalizedInput, {
      stock: Number(existing.stock ?? 0),
      min_stock: Number(existing.min_stock ?? 0),
    });
    if (!fieldCheck.valid) throw new HttpError(fieldCheck.error ?? "Producto inválido", 400, "invalid_product");

    const pubStatus = (normalizedInput.publication_status ??
      existing.publication_status ??
      "published") as NonNullable<ProductInput["publication_status"]>;
    const salesPolicy = (normalizedInput.sales_policy ??
      existing.sales_policy ??
      "own_stock") as NonNullable<ProductInput["sales_policy"]>;
    const sourceStatus = (normalizedInput.supplier_source_status ??
      existing.supplier_source_status ??
      (salesPolicy === "dropship" ? "negotiating" : "not_applicable")) as NonNullable<
      ProductInput["supplier_source_status"]
    >;
    const supplyStatus = (normalizedInput.supply_status ??
      existing.supply_status ??
      "not_applicable") as NonNullable<ProductInput["supply_status"]>;
    const lastVerified =
      normalizedInput.supplier_last_verified_at !== undefined
        ? normalizedInput.supplier_last_verified_at
        : (existing.supplier_last_verified_at as string | null);
    const eta =
      normalizedInput.availability_eta !== undefined
        ? normalizedInput.availability_eta
        : (existing.availability_eta as string | null);
    const nextStock = normalizedInput.stock ?? Number(existing.stock ?? 0);

    const invCheck = validateProductPublicationInvariants(
      pubStatus,
      salesPolicy,
      sourceStatus,
      lastVerified,
      eta,
      nextStock,
      supplyStatus,
    );
    if (!invCheck.valid) throw new HttpError(invCheck.error ?? "Producto inválido", 409, "invalid_publication");

    try {
      await env.DB.prepare(
        `UPDATE products
         SET sku = ?, name = ?, description = ?, category = ?, stock = ?, min_stock = ?,
             cost_cents = ?, price_cents = ?, vat_rate = ?,
             supplier_name = ?, supplier_contact = ?, supplier_email = ?, supplier_phone = ?,
             fulfillment_mode = ?, stock_location = ?, condition_code = ?,
             publication_status = ?, sales_policy = ?, supplier_source_status = ?, supply_status = ?,
             supplier_last_verified_at = ?, availability_eta = ?, active = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND company_id = ?`,
      )
        .bind(
          normalizedInput.sku,
          normalizedInput.name,
          normalizedInput.description ?? "",
          normalizedInput.category ?? "",
          nextStock,
          normalizedInput.min_stock ?? Number(existing.min_stock ?? 0),
          normalizedInput.cost_cents,
          normalizedInput.price_cents,
          normalizedInput.vat_rate,
          normalizedInput.supplier_name ?? "",
          normalizedInput.supplier_contact ?? "",
          normalizedInput.supplier_email ?? "",
          normalizedInput.supplier_phone ?? "",
          normalizedInput.fulfillment_mode ?? "own_stock",
          normalizedInput.stock_location ?? "Almacén principal",
          normalizedInput.condition_code ?? "used",
          pubStatus,
          salesPolicy,
          sourceStatus,
          supplyStatus,
          lastVerified ?? null,
          eta ?? null,
          normalizedInput.active === false ? 0 : 1,
          id,
          companyId,
        )
        .run();
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) {
        throw new HttpError("Ya existe un producto con ese SKU en la empresa", 409, "duplicate_sku");
      }
      throw err;
    }

    const previousStock = Number(existing.stock ?? 0);
    const stockDelta = nextStock - previousStock;
    const defaultLocId = await ensureDefaultLocation(env, companyId);
    if (defaultLocId != null) {
      await env.DB.prepare(
        `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(company_id, product_id, location_id) DO NOTHING`,
      )
        .bind(companyId, id, defaultLocId, previousStock, previousStock)
        .run();
      if (stockDelta !== 0) {
        await env.DB.prepare(
          `UPDATE stock_balances
           SET on_hand = on_hand + ?, available = available + ?, updated_at = CURRENT_TIMESTAMP
           WHERE company_id = ? AND product_id = ? AND location_id = ?`,
        )
          .bind(stockDelta, stockDelta, companyId, id, defaultLocId)
          .run();
      }
    }
    if (requireAdminFields && stockDelta !== 0) {
      await env.DB.prepare(
        "INSERT INTO stock_movements (company_id, product_id, delta, reason, ref_type) VALUES (?, ?, ?, 'Ajuste de operador', 'operator')",
      )
        .bind(companyId, id, stockDelta)
        .run();
    }

    const updated = await env.DB.prepare("SELECT * FROM products WHERE id = ? AND company_id = ?")
      .bind(id, companyId)
      .first<Record<string, unknown>>();
    return mapProductRow(updated!);
  }

  const fieldCheck = validateProductFields(normalizedInput);
  if (!fieldCheck.valid) throw new HttpError(fieldCheck.error ?? "Producto inválido", 400, "invalid_product");
  const defaults = resolveDefaultsForNewProduct(normalizedInput);
  const stock = normalizedInput.stock ?? 0;
  const invCheck = validateProductPublicationInvariants(
    defaults.publication_status,
    defaults.sales_policy,
    defaults.supplier_source_status,
    defaults.supplier_last_verified_at,
    defaults.availability_eta,
    stock,
    defaults.supply_status,
  );
  if (!invCheck.valid) throw new HttpError(invCheck.error ?? "Producto inválido", 409, "invalid_publication");

  let createdId = 0;
  try {
    const created = await env.DB.prepare(
      `INSERT INTO products (
         company_id, sku, name, description, category, stock, min_stock, cost_cents, price_cents, vat_rate,
         supplier_name, supplier_contact, supplier_email, supplier_phone, fulfillment_mode, stock_location,
         condition_code, active, publication_status, sales_policy, supplier_source_status, supply_status,
         supplier_last_verified_at, availability_eta
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        companyId,
        normalizedInput.sku,
        normalizedInput.name,
        normalizedInput.description ?? "",
        normalizedInput.category ?? "",
        stock,
        normalizedInput.min_stock ?? 0,
        normalizedInput.cost_cents,
        normalizedInput.price_cents,
        normalizedInput.vat_rate,
        normalizedInput.supplier_name ?? "",
        normalizedInput.supplier_contact ?? "",
        normalizedInput.supplier_email ?? "",
        normalizedInput.supplier_phone ?? "",
        normalizedInput.fulfillment_mode ?? "own_stock",
        normalizedInput.stock_location ?? "Almacén principal",
        normalizedInput.condition_code ?? "used",
        normalizedInput.active === false ? 0 : 1,
        defaults.publication_status,
        defaults.sales_policy,
        defaults.supplier_source_status,
        defaults.supply_status,
        defaults.supplier_last_verified_at,
        defaults.availability_eta,
      )
      .run();
    createdId = Number(created.meta.last_row_id ?? 0);
  } catch (err) {
    if (err instanceof Error && /UNIQUE/i.test(err.message)) {
      throw new HttpError("Ya existe un producto con ese SKU en la empresa", 409, "duplicate_sku");
    }
    throw err;
  }

  if (stock > 0) {
    await env.DB.prepare(
      "INSERT INTO stock_movements (company_id, product_id, delta, reason, ref_type) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(companyId, createdId, stock, requireAdminFields ? "Alta de operador" : "Stock inicial", requireAdminFields ? "operator" : null)
      .run();
  }
  const defaultLocId = await ensureDefaultLocation(env, companyId);
  if (defaultLocId != null && stock > 0) {
    await env.DB.prepare(
      `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET on_hand = ?, available = ?, updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(companyId, createdId, defaultLocId, stock, stock, stock, stock)
      .run();
  }

  const row = await env.DB.prepare("SELECT * FROM products WHERE id = ? AND company_id = ?")
    .bind(createdId, companyId)
    .first<Record<string, unknown>>();
  return mapProductRow(row!);
}

async function rpc(request: Request, env: Env) {
  let payload: { cmd?: string; args?: Record<string, unknown> };
  try {
    payload = await request.json();
  } catch {
    return error("JSON no válido");
  }
  const cmd = payload.cmd;
  const args = payload.args ?? {};
  if (!cmd) return error("Comando ausente");
  try {
    if (cmd === "public_meta") {
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key='shop_name'").first<{ value: string }>();
      return json({ shop_name: row?.value ?? "Hexa" });
    }
    if (cmd === "login") {
      const username = String(args.username ?? "").trim();
      const password = String(args.password ?? args.pin ?? "");
      const user = await env.DB.prepare("SELECT * FROM users WHERE username=? AND active=1")
        .bind(username)
        .first<User & { pin_hash: string }>();
      if (!user || !(await verifyCredential(password, user.pin_hash))) return error("Usuario o credencial incorrectos", 401);
      const issuedAt = user.temp_password_issued_at ? Date.parse(user.temp_password_issued_at) : Number.NaN;
      if (user.must_change_password && (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 24 * 60 * 60 * 1000)) {
        return error("La contraseña temporal ha caducado. Contacta al administrador.", 401);
      }
      const companies = await env.DB.prepare(
        "SELECT c.* FROM companies c JOIN company_members m ON m.company_id=c.id WHERE m.user_id=? AND c.active=1 ORDER BY c.id",
      )
        .bind(user.id)
        .all<{ id: number }>();
      const defaultCompanyId = companies.results[0]?.id ?? 1;
      const raw = crypto.randomUUID() + crypto.randomUUID();
      const expires = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
      await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,active_company_id,expires_at) VALUES(?,?,?,?)")
        .bind(await tokenHash(raw), user.id, defaultCompanyId, expires)
        .run();
      return json({
        user: publicUserWithCompanies(
          user,
          companies.results.map((c) => Number(c.id)),
        ),
        token: raw,
        companies: companies.results,
        active_company_id: defaultCompanyId,
      });
    }
    if (cmd === "logout") {
      const token = bearer(request, args);
      if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await tokenHash(token)).run();
      return json(null);
    }

    const user = await authenticate(env, request, args);
    const companyId = user.active_company_id;

    if (cmd === "session_me") return json(publicUser(user));
    if (cmd === "list_companies") {
      return json(
        (
          await env.DB.prepare(
            "SELECT c.* FROM companies c JOIN company_members m ON m.company_id=c.id WHERE m.user_id=? AND c.active=1 ORDER BY c.id",
          )
            .bind(user.id)
            .all()
        ).results,
      );
    }
    if (cmd === "get_active_company") {
      return json(await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(companyId).first());
    }
    if (cmd === "set_active_company") {
      const id = Number(args.company_id);
      const member = await env.DB.prepare("SELECT 1 FROM company_members WHERE user_id=? AND company_id=?")
        .bind(user.id, id)
        .first();
      if (!member) return error("No tienes acceso a esta empresa", 403);
      const token = bearer(request, args)!;
      await env.DB.prepare("UPDATE sessions SET active_company_id=? WHERE token_hash=?")
        .bind(id, await tokenHash(token))
        .run();
      return json(await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(id).first());
    }
    if (cmd === "list_users") {
      if (user.role !== "admin") return error("No autorizado", 403);
      const rows = await env.DB.prepare(
        `SELECT u.*, GROUP_CONCAT(m.company_id) AS company_ids
         FROM users u JOIN company_members m ON m.user_id=u.id
         WHERE m.company_id=? GROUP BY u.id ORDER BY u.username COLLATE NOCASE`,
      )
        .bind(companyId)
        .all<User & { company_ids: string }>();
      return json(
        rows.results.map((row: User & { company_ids: string }) =>
          publicUserWithCompanies(row, row.company_ids.split(",").map(Number)),
        ),
      );
    }
    if (cmd === "upsert_user") {
      if (user.role !== "admin") return error("No autorizado", 403);
      const input = (args.input ?? {}) as Record<string, unknown>;
      const username = String(input.username ?? "").trim().toLowerCase();
      if (!username) return error("Usuario obligatorio");
      const displayName = String(input.display_name ?? "").trim() || username;
      const role = input.role === "cajero" ? "cajero" : "admin";
      const requested = Array.from(
        new Set(
          (Array.isArray(input.company_ids) ? input.company_ids : [companyId])
            .map(Number)
            .filter(Number.isInteger),
        ),
      );
      if (!requested.length) return error("Selecciona al menos una empresa");
      const available = await env.DB.prepare("SELECT company_id FROM company_members WHERE user_id=?")
        .bind(user.id)
        .all<{ company_id: number }>();
      const availableIds = available.results.map((row: { company_id: number }) => row.company_id);
      if (requested.some((id) => !availableIds.includes(id))) {
        return error("No puedes asignar una empresa a la que no tienes acceso", 403);
      }
      const id = Number(input.id ?? 0);
      const duplicate = await env.DB.prepare("SELECT id FROM users WHERE username=? AND id<>?")
        .bind(username, id)
        .first<{ id: number }>();
      if (duplicate) return error("Ese nombre de usuario ya existe", 409);
      if (id) {
        const target = await env.DB.prepare(
          "SELECT u.* FROM users u JOIN company_members m ON m.user_id=u.id WHERE u.id=? AND m.company_id=?",
        )
          .bind(id, companyId)
          .first<User & { pin_hash: string }>();
        if (!target) return error("Usuario no encontrado", 404);
        const targetMemberships = await env.DB.prepare("SELECT company_id FROM company_members WHERE user_id=?")
          .bind(id)
          .all<{ company_id: number }>();
        const affectedCompanyIds = Array.from(
          new Set([
            ...targetMemberships.results
              .map((row: { company_id: number }) => row.company_id)
              .filter((company: number) => availableIds.includes(company)),
            ...requested,
          ]),
        );
        const proposedActive = input.active === false ? 0 : 1;
        for (const affectedCompanyId of affectedCompanyIds) {
          const otherAdmins = await env.DB.prepare(
            `SELECT COUNT(*) AS count FROM company_members m JOIN users u ON u.id=m.user_id
             WHERE m.company_id=? AND u.id<>? AND u.active=1 AND u.role='admin'`,
          )
            .bind(affectedCompanyId, id)
            .first<{ count: number }>();
          const targetRemainsAdmin = requested.includes(affectedCompanyId) && role === "admin" && proposedActive === 1;
          if (!targetRemainsAdmin && !Number(otherAdmins?.count)) {
            return error("Debe quedar al menos un administrador activo por empresa");
          }
        }
        let credential = target.pin_hash;
        let mustChange = target.must_change_password;
        let issuedAt = target.temp_password_issued_at;
        let temporary_password: string | undefined;
        if (input.pin === "__regen_temp__") {
          temporary_password = generateTemporaryPassword();
          credential = await hashCredential(temporary_password);
          mustChange = 1;
          issuedAt = new Date().toISOString();
        } else if (typeof input.pin === "string" && input.pin.trim()) {
          const invalid = permanentPasswordError(input.pin);
          if (invalid) return error(invalid);
          credential = await hashCredential(input.pin);
          mustChange = 0;
          issuedAt = null;
        }
        const statements: D1PreparedStatement[] = [
          env.DB.prepare(
            "UPDATE users SET username=?,display_name=?,role=?,active=?,pin_hash=?,must_change_password=?,temp_password_issued_at=? WHERE id=?",
          ).bind(username, displayName, role, proposedActive, credential, mustChange, issuedAt, id),
          env.DB.prepare(
            `DELETE FROM company_members WHERE user_id=? AND company_id IN (${availableIds.map(() => "?").join(",")})`,
          ).bind(id, ...availableIds),
          ...requested.map((company_id) =>
            env.DB.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES(?,?,?)").bind(
              company_id,
              id,
              role,
            ),
          ),
        ];
        await env.DB.batch(statements);
        const updated = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(id).first<User>();
        return json({
          user: publicUserWithCompanies(updated!, requested),
          ...(temporary_password ? { temporary_password } : {}),
        });
      }
      const temporary_password = generateTemporaryPassword();
      const issuedAt = new Date().toISOString();
      const created = await env.DB.prepare(
        "INSERT INTO users(username,display_name,role,pin_hash,active,must_change_password,temp_password_issued_at) VALUES(?,?,?,?,?,?,?)",
      )
        .bind(username, displayName, role, await hashCredential(temporary_password), input.active === false ? 0 : 1, 1, issuedAt)
        .run();
      const userId = Number(created.meta.last_row_id);
      await env.DB.batch(
        requested.map((company_id) =>
          env.DB.prepare("INSERT INTO company_members(company_id,user_id,role) VALUES(?,?,?)").bind(
            company_id,
            userId,
            role,
          ),
        ),
      );
      const createdUser = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first<User>();
      return json({ user: publicUserWithCompanies(createdUser!, requested), temporary_password });
    }
    if (cmd === "change_own_pin") {
      const current = String(args.current_pin ?? "");
      const next = String(args.new_pin ?? "");
      const stored = await env.DB.prepare("SELECT pin_hash FROM users WHERE id=?")
        .bind(user.id)
        .first<{ pin_hash: string }>();
      if (!stored || !(await verifyCredential(current, stored.pin_hash))) return error("Contraseña actual incorrecta", 401);
      if (!/^\d{4,8}$/.test(next.trim()) && permanentPasswordError(next)) return error(permanentPasswordError(next)!);
      await env.DB.prepare("UPDATE users SET pin_hash=?,must_change_password=0,temp_password_issued_at=NULL WHERE id=?")
        .bind(await hashCredential(next), user.id)
        .run();
      return json(null);
    }
    if (cmd === "complete_forced_password_change") {
      const current = String(args.current_password ?? "");
      const next = String(args.new_password ?? "");
      const stored = await env.DB.prepare("SELECT * FROM users WHERE id=?")
        .bind(user.id)
        .first<User & { pin_hash: string }>();
      if (!stored?.must_change_password) return error("No hay cambio de contraseña pendiente");
      const issuedAt = stored.temp_password_issued_at ? Date.parse(stored.temp_password_issued_at) : Number.NaN;
      if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 24 * 60 * 60 * 1000) {
        return error("La contraseña temporal ha caducado. Contacta al administrador.", 401);
      }
      if (!(await verifyCredential(current, stored.pin_hash))) return error("Contraseña temporal incorrecta", 401);
      const invalid = permanentPasswordError(next);
      if (invalid) return error(invalid);
      if (next.trim() === current.trim()) return error("La nueva contraseña debe ser distinta a la temporal");
      await env.DB.prepare("UPDATE users SET pin_hash=?,must_change_password=0,temp_password_issued_at=NULL WHERE id=?")
        .bind(await hashCredential(next), user.id)
        .run();
      const updated = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first<User>();
      return json(publicUser(updated!));
    }
    if (cmd === "list_products") {
      const activeOnly = !!args.active_only;
      const rows = activeOnly
        ? await env.DB.prepare(
            `SELECT * FROM products
             WHERE company_id = ?
               AND active = 1
               AND COALESCE(publication_status, 'published') = 'published'
               AND COALESCE(sales_policy, 'own_stock') != 'not_sellable'
               AND COALESCE(supply_status, 'not_applicable') NOT IN ('ordered', 'in_transit', 'negotiating', 'quality_hold')
             ORDER BY name COLLATE NOCASE`,
          )
            .bind(companyId)
            .all<Record<string, unknown>>()
        : await env.DB.prepare("SELECT * FROM products WHERE company_id = ? ORDER BY name COLLATE NOCASE")
            .bind(companyId)
            .all<Record<string, unknown>>();
      return json(rows.results.map(mapProductRow));
    }
    if (cmd === "upsert_product") {
      const input = (args.input ?? {}) as ProductInput & Record<string, unknown>;
      return json(await upsertProductRecord(env, companyId, input, false));
    }
    if (cmd === "adjust_stock") {
      const productId = Number(args.product_id);
      const delta = Number(args.delta);
      const reason = String(args.reason ?? "audit_adjustment").trim() || "audit_adjustment";
      if (!Number.isInteger(productId) || productId <= 0) return error("Producto no válido");
      if (!Number.isInteger(delta) || !Number.isFinite(delta) || delta === 0) {
        return error("El ajuste debe ser un entero distinto de cero");
      }
      const existing = await env.DB.prepare("SELECT * FROM products WHERE id = ? AND company_id = ?")
        .bind(productId, companyId)
        .first<Record<string, unknown>>();
      if (!existing) return error("Producto no encontrado", 404);
      const nextStock = Number(existing.stock ?? 0) + delta;
      if (nextStock < 0) return error("El stock resultante no puede ser negativo", 409);

      const defaultLocId = await ensureDefaultLocation(env, companyId);
      const statements: D1PreparedStatement[] = [
        env.DB.prepare("UPDATE products SET stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?").bind(
          nextStock,
          productId,
          companyId,
        ),
        env.DB.prepare("INSERT INTO stock_movements (company_id, product_id, delta, reason) VALUES (?, ?, ?, ?)").bind(
          companyId,
          productId,
          delta,
          reason,
        ),
        env.DB.prepare(
          `INSERT INTO inventory_movements (company_id, product_id, from_location_id, to_location_id, movement_type, reason_code, qty, cost_cents, actor_id, notes)
           VALUES (?, ?, ?, ?, 'adjustment', ?, ?, ?, ?, ?)`,
        ).bind(
          companyId,
          productId,
          delta < 0 ? defaultLocId : null,
          delta > 0 ? defaultLocId : null,
          reason,
          Math.abs(delta),
          Number(existing.cost_cents ?? 0),
          user.id,
          reason,
        ),
      ];
      if (defaultLocId != null) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
             VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
               on_hand = stock_balances.on_hand + ?,
               available = stock_balances.available + ?,
               updated_at = CURRENT_TIMESTAMP`,
          ).bind(companyId, productId, defaultLocId, nextStock, nextStock, delta, delta),
        );
      }
      await env.DB.batch(statements);
      const updated = await env.DB.prepare("SELECT * FROM products WHERE id = ? AND company_id = ?")
        .bind(productId, companyId)
        .first<Record<string, unknown>>();
      return json(mapProductRow(updated!));
    }
    if (cmd === "list_suppliers") {
      const rows = await env.DB.prepare("SELECT * FROM suppliers WHERE company_id = ? ORDER BY name COLLATE NOCASE")
        .bind(companyId)
        .all<Record<string, unknown>>();
      return json(rows.results.map((s) => ({ ...s, active: !!s.active })));
    }
    if (cmd === "upsert_supplier") {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const name = String(input.name ?? "").trim();
      if (!name) return error("El nombre del proveedor es obligatorio");
      const values = [
        name,
        String(input.contact ?? ""),
        String(input.email ?? ""),
        String(input.phone ?? ""),
        String(input.ordering_method ?? "email"),
        String(input.notes ?? ""),
        input.active === false ? 0 : 1,
      ];
      const id = Number(input.id ?? 0);
      if (id) {
        const res = await env.DB.prepare(
          "UPDATE suppliers SET name=?,contact=?,email=?,phone=?,ordering_method=?,notes=?,active=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?",
        )
          .bind(...values, id, companyId)
          .run();
        if (!res.meta.changes) return error("Proveedor no encontrado", 404);
        const updated = await env.DB.prepare("SELECT * FROM suppliers WHERE id=? AND company_id=?")
          .bind(id, companyId)
          .first<Record<string, unknown>>();
        return json({ ...updated, active: !!updated?.active });
      }
      const created = await env.DB.prepare(
        "INSERT INTO suppliers (company_id,name,contact,email,phone,ordering_method,notes,active) VALUES (?,?,?,?,?,?,?,?)",
      )
        .bind(companyId, ...values)
        .run();
      const row = await env.DB.prepare("SELECT * FROM suppliers WHERE id=? AND company_id=?")
        .bind(created.meta.last_row_id, companyId)
        .first<Record<string, unknown>>();
      return json({ ...row, active: !!row?.active });
    }
    if (cmd === "list_warehouses") {
      const rows = await env.DB.prepare(
        "SELECT * FROM warehouses WHERE company_id = ? ORDER BY is_default DESC, name COLLATE NOCASE",
      )
        .bind(companyId)
        .all<Record<string, unknown>>();
      return json(rows.results.map((w) => ({ ...w, is_default: !!w.is_default, active: !!w.active })));
    }
    if (cmd === "list_stock_locations") {
      const warehouseId = args.warehouse_id == null ? null : Number(args.warehouse_id);
      const rows = warehouseId
        ? await env.DB.prepare(
            "SELECT * FROM stock_locations WHERE company_id = ? AND warehouse_id = ? ORDER BY is_default DESC, name COLLATE NOCASE",
          )
            .bind(companyId, warehouseId)
            .all<Record<string, unknown>>()
        : await env.DB.prepare(
            "SELECT * FROM stock_locations WHERE company_id = ? ORDER BY is_default DESC, name COLLATE NOCASE",
          )
            .bind(companyId)
            .all<Record<string, unknown>>();
      return json(
        rows.results.map((l) => ({
          ...l,
          location_type: String(l.location_type || "warehouse"),
          is_default: !!l.is_default,
          allow_negative_stock: !!l.allow_negative_stock,
          active: !!l.active,
        })),
      );
    }
    if (cmd === "list_stock_balances") {
      const filters = (args.filters ?? {}) as Record<string, unknown>;
      const productId = filters.product_id == null ? null : Number(filters.product_id);
      const locationId = filters.location_id == null ? null : Number(filters.location_id);
      const clauses = ["sb.company_id = ?"];
      const params: unknown[] = [companyId];
      if (productId != null && Number.isInteger(productId)) {
        clauses.push("sb.product_id = ?");
        params.push(productId);
      }
      if (locationId != null && Number.isInteger(locationId)) {
        clauses.push("sb.location_id = ?");
        params.push(locationId);
      }
      const rows = await env.DB.prepare(
        `SELECT sb.*, sl.name AS location_name, sl.warehouse_id
         FROM stock_balances sb
         LEFT JOIN stock_locations sl ON sb.location_id = sl.id AND sl.company_id = sb.company_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY sb.product_id ASC, sb.location_id ASC`,
      )
        .bind(...params)
        .all<Record<string, unknown>>();
      return json(
        rows.results.map((r) => {
          const onHand = Number(r.on_hand ?? 0);
          const reserved = Number(r.reserved ?? 0);
          const blocked = Number(r.blocked ?? 0);
          return {
            company_id: Number(r.company_id),
            product_id: Number(r.product_id),
            location_id: Number(r.location_id),
            location_name: String(r.location_name ?? ""),
            warehouse_id: r.warehouse_id == null ? null : Number(r.warehouse_id),
            on_hand: onHand,
            reserved,
            blocked,
            incoming: Number(r.incoming ?? 0),
            available: r.available == null ? onHand - reserved - blocked : Number(r.available),
            updated_at: String(r.updated_at ?? ""),
          };
        }),
      );
    }
    if (cmd === "list_inventory_movements") {
      const filters = (args.filters ?? {}) as Record<string, unknown>;
      const productId = filters.product_id == null ? null : Number(filters.product_id);
      const locationId = filters.location_id == null ? null : Number(filters.location_id);
      const limit = filters.limit && Number(filters.limit) > 0 ? Math.min(500, Number(filters.limit)) : 200;
      const clauses = ["im.company_id = ?"];
      const params: unknown[] = [companyId];
      if (productId != null && Number.isInteger(productId)) {
        clauses.push("im.product_id = ?");
        params.push(productId);
      }
      if (locationId != null && Number.isInteger(locationId)) {
        clauses.push("(im.from_location_id = ? OR im.to_location_id = ?)");
        params.push(locationId, locationId);
      }
      params.push(limit);
      const rows = await env.DB.prepare(
        `SELECT im.*,
                p.sku AS product_sku,
                p.name AS product_name,
                fl.name AS from_location_name,
                tl.name AS to_location_name,
                u.display_name AS created_by_name
         FROM inventory_movements im
         LEFT JOIN products p ON im.product_id = p.id AND p.company_id = im.company_id
         LEFT JOIN stock_locations fl ON im.from_location_id = fl.id AND fl.company_id = im.company_id
         LEFT JOIN stock_locations tl ON im.to_location_id = tl.id AND tl.company_id = im.company_id
         LEFT JOIN users u ON im.actor_id = u.id
         WHERE ${clauses.join(" AND ")}
         ORDER BY im.created_at DESC, im.id DESC
         LIMIT ?`,
      )
        .bind(...params)
        .all<Record<string, unknown>>();
      return json(rows.results.map(mapMovementRow));
    }
    if (cmd === "create_inventory_movement") {
      return json(await createInventoryMovement(env, companyId, user.id, (args.input ?? {}) as Record<string, unknown>));
    }
    if (cmd === "reverse_inventory_movement") {
      const movementId = Number(args.movement_id);
      const reason = args.reason ? String(args.reason) : "movement_reversal";
      const orig = await env.DB.prepare("SELECT * FROM inventory_movements WHERE id = ? AND company_id = ?")
        .bind(movementId, companyId)
        .first<Record<string, unknown>>();
      if (!orig) return error("Movimiento de inventario no encontrado", 404);
      if (orig.is_reversal) return error("No se puede anular una reversión de movimiento", 409);

      const existingReversal = await env.DB.prepare(
        "SELECT id FROM inventory_movements WHERE company_id = ? AND reversed_movement_id = ? LIMIT 1",
      )
        .bind(companyId, movementId)
        .first<{ id: number }>();
      if (existingReversal?.id) {
        const hydrated = await fetchMovementById(env, companyId, existingReversal.id);
        if (hydrated) return json(hydrated);
      }

      let compType = "reversal";
      if (orig.movement_type === "in") compType = "out";
      else if (orig.movement_type === "out") compType = "in";
      else if (orig.movement_type === "transfer") compType = "transfer";

      return json(
        await createInventoryMovement(env, companyId, user.id, {
          product_id: orig.product_id,
          movement_type: compType,
          quantity: orig.qty,
          from_location_id: orig.to_location_id,
          to_location_id: orig.from_location_id,
          unit_cost_cents: orig.cost_cents,
          reason,
          notes: `Reversión de movimiento #${orig.id}${orig.notes ? ` (${orig.notes})` : ""}`,
          reference_type: orig.ref_type,
          reference_id: orig.ref_id,
          idempotency_key: `reversal_${orig.id}`,
          reversed_movement_id: orig.id,
          is_reversal: true,
        }),
      );
    }
    if (cmd === "list_customers") {
      return json((await env.DB.prepare("SELECT * FROM customers WHERE company_id=? ORDER BY name").bind(companyId).all()).results);
    }
    if (cmd === "upsert_customer") {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const name = String(input.name ?? "").trim();
      if (!name) return error("El nombre es obligatorio");
      const values = [
        name,
        String(input.email ?? ""),
        String(input.phone ?? ""),
        String(input.nif ?? ""),
        String(input.notes ?? ""),
      ];
      const id = Number(input.id ?? 0);
      if (id) {
        const changed = await env.DB.prepare(
          "UPDATE customers SET name=?,email=?,phone=?,nif=?,notes=? WHERE id=? AND company_id=?",
        )
          .bind(...values, id, companyId)
          .run();
        if (!changed.meta.changes) return error("Cliente no encontrado", 404);
        return json(await env.DB.prepare("SELECT * FROM customers WHERE id=? AND company_id=?").bind(id, companyId).first());
      }
      const created = await env.DB.prepare(
        "INSERT INTO customers(company_id,name,email,phone,nif,notes) VALUES(?,?,?,?,?,?)",
      )
        .bind(companyId, ...values)
        .run();
      return json(await env.DB.prepare("SELECT * FROM customers WHERE id=?").bind(created.meta.last_row_id).first());
    }
    if (cmd === "get_settings") {
      const rows = await env.DB.prepare("SELECT key,value FROM settings").all<{ key: string; value: string }>();
      return json(
        Object.fromEntries(
          rows.results.map((x: { key: string; value: string }) => [
            x.key,
            x.key === "default_vat" || x.key === "idle_timeout_minutes" ? Number(x.value) : x.value,
          ]),
        ),
      );
    }
    if (cmd === "update_settings") {
      if (user.role !== "admin") return error("No autorizado", 403);
      const partial = (args.partial ?? {}) as Record<string, unknown>;
      const permitted = ["shop_name", "ollama_model", "ollama_url", "default_vat", "idle_timeout_minutes"];
      await env.DB.batch(
        permitted
          .filter((key) => key in partial)
          .map((key) =>
            env.DB.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(
              key,
              String(partial[key]),
            ),
          ),
      );
      const rows = await env.DB.prepare("SELECT key,value FROM settings").all<{ key: string; value: string }>();
      return json(
        Object.fromEntries(
          rows.results.map((x: { key: string; value: string }) => [
            x.key,
            x.key === "default_vat" || x.key === "idle_timeout_minutes" ? Number(x.value) : x.value,
          ]),
        ),
      );
    }
    if (cmd === "dashboard_stats") {
      return json(await queryDashboardStats(env, companyId));
    }
    if (cmd === "create_sale") {
      return json(
        await createSaleRecord(
          env,
          companyId,
          { lines: args.lines, customer_id: args.customer_id, notes: args.notes },
          "Venta TPV",
        ),
      );
    }
    if (cmd === "list_sales") {
      return json(
        (
          await env.DB.prepare(
            "SELECT s.*, c.name customer_name FROM sales s LEFT JOIN customers c ON c.id=s.customer_id WHERE s.company_id=? ORDER BY s.sold_at DESC",
          )
            .bind(companyId)
            .all()
        ).results,
      );
    }
    if (cmd === "list_cash_movements") {
      return json(
        (await env.DB.prepare("SELECT * FROM cash_movements WHERE company_id=? ORDER BY occurred_at DESC").bind(companyId).all())
          .results,
      );
    }
    if (cmd === "get_cash_balance") {
      const r = await env.DB.prepare("SELECT COALESCE(SUM(amount_cents),0) value FROM cash_movements WHERE company_id=?")
        .bind(companyId)
        .first<{ value: number }>();
      return json(r?.value ?? 0);
    }
    if (cmd === "vat_summary") {
      const from = String(args.from ?? "1970-01-01");
      const to = String(args.to ?? "9999-12-31");
      const rows = await env.DB.prepare(
        "SELECT l.vat_rate,COALESCE(SUM(l.line_base_cents),0) base_cents,COALESCE(SUM(l.line_vat_cents),0) vat_cents,COALESCE(SUM(l.line_total_cents),0) total_cents FROM sale_lines l JOIN sales s ON s.id=l.sale_id WHERE s.company_id=? AND s.status='completed' AND s.sold_at>=? AND s.sold_at<=? GROUP BY l.vat_rate ORDER BY l.vat_rate",
      )
        .bind(companyId, from, to)
        .all<{ vat_rate: number; base_cents: number; vat_cents: number; total_cents: number }>();
      const buckets = rows.results;
      return json({
        from,
        to,
        buckets,
        base_cents: buckets.reduce((n, x) => n + x.base_cents, 0),
        vat_cents: buckets.reduce((n, x) => n + x.vat_cents, 0),
        total_cents: buckets.reduce((n, x) => n + x.total_cents, 0),
      });
    }
    return error(`Comando no disponible todavía en Cloudflare: ${cmd}`, 501);
  } catch (cause) {
    if (cause instanceof HttpError) {
      return error(cause.message, cause.status, cause.code ? { code: cause.code } : undefined);
    }
    return error(cause instanceof Error ? cause.message : "Error interno", 500);
  }
}

async function centralLogin(request: Request, env: Env) {
  let input: { tenant_code?: unknown; username?: unknown; password?: unknown };
  try {
    input = await request.json();
  } catch {
    return error("Solicitud inválida", 400);
  }

  const tenantCode = typeof input.tenant_code === "string" ? input.tenant_code.trim().toUpperCase() : "";
  const username = typeof input.username === "string" ? input.username.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!tenantCode || !username || !password) return error("Faltan credenciales", 400);

  const operator = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.pin_hash, u.must_change_password,
            u.temp_password_issued_at, c.id AS company_id, c.code AS tenant_code
     FROM users u
     JOIN company_members m ON m.user_id = u.id
     JOIN companies c ON c.id = m.company_id
     WHERE c.code = ? AND c.active = 1 AND u.username = ? AND u.active = 1`,
  )
    .bind(tenantCode, username)
    .first<CentralOperator & { pin_hash: string }>();
  if (!operator || !(await verifyCredential(password, operator.pin_hash))) {
    return error("Usuario o contraseña incorrectos", 401);
  }

  // A password that was issued temporarily expires after 24 hours, matching the
  // central API policy. Old/malformed dates fail closed.
  const issuedAt = operator.temp_password_issued_at ? Date.parse(operator.temp_password_issued_at) : Number.NaN;
  if (operator.must_change_password && (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 24 * 60 * 60 * 1000)) {
    return error("La contraseña temporal ha caducado. Contacta al administrador.", 401);
  }

  const token = crypto.randomUUID() + crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE datetime(expires_at) <= CURRENT_TIMESTAMP"),
    env.DB.prepare("INSERT INTO sessions(token_hash,user_id,active_company_id,expires_at) VALUES(?,?,?,?)").bind(
      await tokenHash(token),
      operator.id,
      operator.company_id,
      expiresAt,
    ),
  ]);
  return json({ token, expires_at: expiresAt, operator: operatorPayload(operator), tenant_code: operator.tenant_code });
}

async function requireOperator(request: Request, env: Env) {
  const operator = await centralOperatorSession(env, bearer(request, {}));
  if (!operator) {
    throw new HttpError("Sesión de operador no válida", 401, "operator_unauthorized");
  }
  return operator;
}

async function centralMe(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  return json({ operator: operatorPayload(operator), company_id: operator.company_id });
}

async function operatorProductsGet(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const rows = await env.DB.prepare(
    `SELECT id, sku, name, description, category, stock, min_stock, cost_cents, price_cents, vat_rate, active,
            publication_status, sales_policy, supplier_source_status, supply_status, supplier_last_verified_at,
            availability_eta, currency, condition_code, image_url, evidence, updated_at
     FROM products
     WHERE company_id = ?
     ORDER BY updated_at DESC, id DESC`,
  )
    .bind(operator.company_id)
    .all<Record<string, unknown>>();
  return json({ data: rows.results.map(mapProductRow) });
}

async function operatorProductsPost(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const requestId = crypto.randomUUID();
  if (operator.role !== "admin") {
    return error("Se requieren permisos de administrador", 403, {
      code: "operator_forbidden",
      request_id: requestId,
    });
  }
  let input: ProductInput & Record<string, unknown>;
  try {
    input = (await request.json()) as ProductInput & Record<string, unknown>;
  } catch {
    return error("Solicitud inválida", 400, { code: "invalid_json", request_id: requestId });
  }
  try {
    const product = await upsertProductRecord(env, operator.company_id, input, true);
    return json(product, input.id ? 200 : 201);
  } catch (cause) {
    if (cause instanceof HttpError) {
      return error(cause.message, cause.status, {
        code: cause.code ?? "product_save_failed",
        request_id: requestId,
      });
    }
    return error("No se pudo guardar el producto", 500, {
      code: "product_save_failed",
      request_id: requestId,
    });
  }
}

async function operatorCustomersGet(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const rows = await env.DB.prepare(
    "SELECT id, name, email, phone, nif, notes, created_at FROM customers WHERE company_id = ? ORDER BY created_at DESC, id DESC",
  )
    .bind(operator.company_id)
    .all();
  return json({ data: rows.results });
}

async function operatorCustomersPost(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const requestId = crypto.randomUUID();
  let input: { id?: number; name?: string; email?: string; phone?: string; nif?: string; notes?: string };
  try {
    input = await request.json();
  } catch {
    return error("Solicitud inválida", 400, { code: "invalid_json", request_id: requestId });
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 200) {
    return error("Cliente inválido", 400, { code: "invalid_customer", request_id: requestId });
  }
  if (input.id) {
    const res = await env.DB.prepare(
      "UPDATE customers SET name = ?, email = ?, phone = ?, nif = ?, notes = ? WHERE id = ? AND company_id = ?",
    )
      .bind(name, input.email ?? "", input.phone ?? "", input.nif ?? "", input.notes ?? "", input.id, operator.company_id)
      .run();
    if (!res.meta.changes) {
      return error("No se pudo guardar el cliente", 404, { code: "customer_not_found", request_id: requestId });
    }
    const updated = await env.DB.prepare("SELECT * FROM customers WHERE id = ? AND company_id = ?")
      .bind(input.id, operator.company_id)
      .first();
    return json(updated, 200);
  }
  const created = await env.DB.prepare(
    "INSERT INTO customers (company_id, name, email, phone, nif, notes) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(operator.company_id, name, input.email ?? "", input.phone ?? "", input.nif ?? "", input.notes ?? "")
    .run();
  const row = await env.DB.prepare("SELECT * FROM customers WHERE id = ? AND company_id = ?")
    .bind(created.meta.last_row_id, operator.company_id)
    .first();
  return json(row, 201);
}

async function operatorSalesGet(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const rows = await env.DB.prepare(
    `SELECT s.id, s.number, s.sold_at, s.subtotal_cents, s.vat_cents, s.total_cents, s.status, c.name AS customer_name
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE s.company_id = ?
     ORDER BY s.sold_at DESC, s.id DESC`,
  )
    .bind(operator.company_id)
    .all();
  return json({ data: rows.results });
}

async function operatorDashboardGet(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const stats = await queryDashboardStats(env, operator.company_id);
  return json({ ...stats, synchronized_at: new Date().toISOString() });
}

type SaleLineRequest = {
  product_id: number;
  qty: number;
  unit_price_cents?: number | null;
  discount_cents?: number;
};

async function createSaleRecord(
  env: Env,
  companyId: number,
  input: { lines?: unknown; customer_id?: unknown; notes?: unknown },
  actorReason: string,
) {
  const rawLines = input.lines;
  if (
    !Array.isArray(rawLines) ||
    !rawLines.length ||
    rawLines.some(
      (line) =>
        !line ||
        typeof line !== "object" ||
        !Number.isInteger((line as SaleLineRequest).product_id) ||
        (line as SaleLineRequest).product_id <= 0 ||
        !Number.isInteger((line as SaleLineRequest).qty) ||
        (line as SaleLineRequest).qty <= 0,
    )
  ) {
    throw new HttpError("Líneas de venta inválidas", 400, "invalid_lines");
  }
  const lines = rawLines as SaleLineRequest[];

  let customerId: number | null = null;
  if (input.customer_id != null) {
    const cid = Number(input.customer_id);
    if (!Number.isInteger(cid) || cid <= 0) {
      throw new HttpError("Cliente inválido", 400, "invalid_customer");
    }
    const cust = await env.DB.prepare("SELECT id FROM customers WHERE id = ? AND company_id = ?")
      .bind(cid, companyId)
      .first<{ id: number }>();
    if (!cust) throw new HttpError("Cliente no encontrado", 404, "customer_not_found");
    customerId = cid;
  }

  const qtyByProduct = new Map<number, number>();
  for (const line of lines) {
    qtyByProduct.set(line.product_id, (qtyByProduct.get(line.product_id) ?? 0) + line.qty);
  }

  const productsById = new Map<number, Record<string, unknown>>();
  for (const [productId, totalQty] of qtyByProduct.entries()) {
    const prod = await env.DB.prepare(
      "SELECT id, name, stock, price_cents, vat_rate, active, publication_status, sales_policy FROM products WHERE id = ? AND company_id = ?",
    )
      .bind(productId, companyId)
      .first<Record<string, unknown>>();
    if (!prod) {
      throw new HttpError("Producto no encontrado", 404, "product_not_found");
    }
    const pubStatus = String(prod.publication_status ?? "published");
    const salesPolicy = String(prod.sales_policy ?? "own_stock");
    if (!Number(prod.active) || pubStatus !== "published" || salesPolicy === "not_sellable") {
      throw new HttpError(
        `El producto '${String(prod.name)}' no está publicado o no es vendible`,
        409,
        "product_not_sellable",
      );
    }
    if (salesPolicy === "dropship" || salesPolicy === "preorder" || salesPolicy === "make_to_order") {
      throw new HttpError(
        `La modalidad '${salesPolicy}' para '${String(prod.name)}' no admite cobro directo en TPV local en esta versión`,
        409,
        "unsupported_sales_policy",
      );
    }
    if (Number(prod.stock ?? 0) < totalQty) {
      throw new HttpError(
        `Stock insuficiente para ${String(prod.name)}. Disponible: ${Number(prod.stock ?? 0)}, Solicitado: ${totalQty}`,
        409,
        "insufficient_stock",
      );
    }
    productsById.set(productId, prod);
  }

  const calculated = lines.map((line) => {
    const prod = productsById.get(line.product_id)!;
    const unit = line.unit_price_cents == null ? Number(prod.price_cents ?? 0) : Number(line.unit_price_cents);
    if (!Number.isInteger(unit) || unit < 0) {
      throw new HttpError(`Importe inválido para ${String(prod.name)}`, 400, "invalid_lines");
    }
    const discount = Math.min(Math.max(0, Math.round(Number(line.discount_cents ?? 0) || 0)), unit * line.qty);
    const rawVat = Number(prod.vat_rate ?? 21);
    const vatRate: VatRate = isVatRate(rawVat) ? rawVat : 21;
    return {
      product: prod,
      line,
      breakdown: lineBreakdown({
        qty: line.qty,
        unitPriceCents: unit,
        vatRate,
        discountCents: discount,
      }),
    };
  });

  const subtotalCents = calculated.reduce((sum, item) => sum + item.breakdown.lineBaseCents, 0);
  const vatCents = calculated.reduce((sum, item) => sum + item.breakdown.lineVatCents, 0);
  const totalCents = calculated.reduce((sum, item) => sum + item.breakdown.lineTotalCents, 0);

  const year = new Date().getUTCFullYear();
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS count FROM sales WHERE sold_at >= ?")
    .bind(`${year}-01-01 00:00:00`)
    .first<{ count: number }>();
  let seq = Number(countRow?.count ?? 0) + 1;
  let number = `V${year}-${String(seq).padStart(5, "0")}`;
  while (await env.DB.prepare("SELECT id FROM sales WHERE number = ?").bind(number).first<{ id: number }>()) {
    seq += 1;
    number = `V${year}-${String(seq).padStart(5, "0")}`;
  }

  const notes = typeof input.notes === "string" ? input.notes : "";
  const created = await env.DB.prepare(
    `INSERT INTO sales (company_id, customer_id, number, subtotal_cents, vat_cents, total_cents, notes, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'completed')`,
  )
    .bind(companyId, customerId, number, subtotalCents, vatCents, totalCents, notes)
    .run();
  const saleId = Number(created.meta?.last_row_id ?? 0);

  const defaultLocationId = await ensureDefaultLocation(env, companyId);
  const lineStatements = [];
  for (const item of calculated) {
    lineStatements.push(
      env.DB.prepare(
        `INSERT INTO sale_lines (sale_id, product_id, qty, unit_price_cents, vat_rate, line_base_cents, line_vat_cents, line_total_cents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        saleId,
        item.line.product_id,
        item.line.qty,
        item.breakdown.unitPriceCents,
        item.breakdown.vatRate,
        item.breakdown.lineBaseCents,
        item.breakdown.lineVatCents,
        item.breakdown.lineTotalCents,
      ),
      env.DB.prepare(
        "UPDATE products SET stock = stock - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?",
      ).bind(item.line.qty, item.line.product_id, companyId),
      env.DB.prepare(
        `INSERT INTO stock_movements (company_id, product_id, delta, reason, ref_type, ref_id)
         VALUES (?, ?, ?, ?, 'sale', ?)`,
      ).bind(companyId, item.line.product_id, -item.line.qty, actorReason, saleId),
    );
    if (defaultLocationId != null) {
      lineStatements.push(
        env.DB.prepare(
          `UPDATE stock_balances
           SET on_hand = MAX(0, on_hand - ?),
               available = MAX(0, available - ?),
               updated_at = CURRENT_TIMESTAMP
           WHERE company_id = ? AND product_id = ? AND location_id = ?`,
        ).bind(item.line.qty, item.line.qty, companyId, item.line.product_id, defaultLocationId),
      );
    }
  }
  lineStatements.push(
    env.DB.prepare(
      `INSERT INTO cash_movements (company_id, kind, amount_cents, category, description, sale_id)
       VALUES (?, 'income', ?, 'ventas', ?, ?)`,
    ).bind(companyId, totalCents, `Venta ${number}`, saleId),
  );
  await env.DB.batch(lineStatements);

  const savedSale = await env.DB.prepare(
    `SELECT s.*, c.name AS customer_name
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE s.id = ? AND s.company_id = ?`,
  )
    .bind(saleId, companyId)
    .first<Record<string, unknown>>();
  const savedLines = await env.DB.prepare(
    `SELECT sl.*, p.name AS product_name
     FROM sale_lines sl
     JOIN products p ON p.id = sl.product_id
     WHERE sl.sale_id = ?
     ORDER BY sl.id ASC`,
  )
    .bind(saleId)
    .all<Record<string, unknown>>();

  const saleRow = savedSale ?? {};
  return {
    ...saleRow,
    id: Number(saleRow.id ?? saleId),
    company_id: Number(saleRow.company_id ?? companyId),
    customer_id: saleRow.customer_id == null ? customerId : Number(saleRow.customer_id),
    customer_name: saleRow.customer_name == null ? null : String(saleRow.customer_name),
    number: String(saleRow.number ?? number),
    subtotal_cents: Number(saleRow.subtotal_cents ?? subtotalCents),
    vat_cents: Number(saleRow.vat_cents ?? vatCents),
    total_cents: Number(saleRow.total_cents ?? totalCents),
    notes: String(saleRow.notes ?? notes),
    status: String(saleRow.status ?? "completed"),
    lines: savedLines.results,
  };
}

async function operatorSalesPost(request: Request, env: Env) {
  const operator = await requireOperator(request, env);
  const requestId = crypto.randomUUID();
  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return error("Falta Idempotency-Key", 400, { code: "idempotency_required", request_id: requestId });
  }

  const rawBody = await request.text();
  let input: { lines?: unknown; customer_id?: unknown; notes?: unknown };
  try {
    input = JSON.parse(rawBody) as { lines?: unknown; customer_id?: unknown; notes?: unknown };
  } catch {
    return error("Solicitud inválida", 400, { code: "invalid_json", request_id: requestId });
  }

  const payloadHash = await digest(rawBody);
  const prior = await env.DB.prepare(
    "SELECT payload_hash, response_json FROM idempotency_keys WHERE company_id = ? AND operation = 'operator.sale' AND key = ?",
  )
    .bind(operator.company_id, idempotencyKey)
    .first<{ payload_hash: string; response_json: string }>();
  if (prior) {
    if (prior.payload_hash !== payloadHash) {
      return error("No se pudo registrar la venta", 409, {
        code: "idempotency_conflict",
        request_id: requestId,
      });
    }
    return json(JSON.parse(prior.response_json), 201);
  }

  try {
    const sale = await createSaleRecord(env, operator.company_id, input, "Venta de operador");
    const response = {
      id: sale.id,
      number: sale.number,
      total_cents: sale.total_cents,
      status: sale.status,
    };
    await env.DB.prepare(
      `INSERT INTO idempotency_keys (company_id, operation, key, payload_hash, response_json)
       VALUES (?, 'operator.sale', ?, ?, ?)`,
    )
      .bind(operator.company_id, idempotencyKey, payloadHash, JSON.stringify(response))
      .run();
    return json(response, 201);
  } catch (cause) {
    if (cause instanceof HttpError) {
      return error(cause.message, cause.status, {
        code: cause.code ?? "sale_failed",
        request_id: requestId,
      });
    }
    return error("No se pudo registrar la venta", 500, { code: "sale_failed", request_id: requestId });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/health") {
        try {
          await env.DB.prepare("SELECT 1 AS ok").first();
          return json({ ok: true, backend: "cloudflare-d1" });
        } catch {
          return error("D1 no disponible", 503);
        }
      }
      if (url.pathname === "/api/v1/health" && request.method === "GET") {
        try {
          await env.DB.prepare("SELECT 1 AS ok").first();
          return json({ status: "ok", database: "ok", backend: "cloudflare-d1" });
        } catch {
          return json({ status: "degraded", database: "unavailable", backend: "cloudflare-d1" }, 503);
        }
      }
      if (url.pathname === "/api/v1/operator/login" && request.method === "POST") return await centralLogin(request, env);
      if (url.pathname === "/api/v1/operator/me" && request.method === "GET") return await centralMe(request, env);
      if (url.pathname === "/api/v1/operator/products" && request.method === "GET") {
        return await operatorProductsGet(request, env);
      }
      if (url.pathname === "/api/v1/operator/products" && request.method === "POST") {
        return await operatorProductsPost(request, env);
      }
      if (url.pathname === "/api/v1/operator/customers" && request.method === "GET") {
        return await operatorCustomersGet(request, env);
      }
      if (url.pathname === "/api/v1/operator/customers" && request.method === "POST") {
        return await operatorCustomersPost(request, env);
      }
      if (url.pathname === "/api/v1/operator/sales" && request.method === "GET") {
        return await operatorSalesGet(request, env);
      }
      if (url.pathname === "/api/v1/operator/sales" && request.method === "POST") {
        return await operatorSalesPost(request, env);
      }
      if (url.pathname === "/api/v1/operator/dashboard" && request.method === "GET") {
        return await operatorDashboardGet(request, env);
      }
      if (url.pathname === "/api/rpc" && request.method === "POST") return await rpc(request, env);
      if (url.pathname.startsWith("/api/")) return error("Ruta API no encontrada", 404);
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return error("Activos estáticos no configurados", 503);
    } catch (cause) {
      if (cause instanceof HttpError) {
        return error(cause.message, cause.status, cause.code ? { code: cause.code } : undefined);
      }
      return error(cause instanceof Error ? cause.message : "Error interno", 500);
    }
  },
};
