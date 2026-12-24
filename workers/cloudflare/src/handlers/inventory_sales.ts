import {
  resolveDefaultsForNewProduct,
  validateProductFields,
  validateProductPublicationInvariants,
} from "../../../../src/lib/inventory/publication-rules";
import { planPartialReturn, type ReturnLineRequest } from "../../../../src/lib/sales/partial-return";
import type {
  CashKind,
  CashMovement,
  Customer,
  DashboardStats,
  InventoryMovement,
  Product,
  ProductInput,
  ReturnLineInput,
  Sale,
  StockBalance,
  StockLocation,
  Supplier,
  Warehouse,
} from "../../../../src/lib/types";
import { isVatRate, lineBreakdown, type VatRate } from "../../../../src/lib/vat";
import {
  canUserAccessCompany,
  collectAllKeysetPages,
  decodeCursor,
  encodeCursor,
  HttpError,
  json,
  MAX_PAGE_LIMIT,
  type PaginatedResult,
  parseJsonArray,
  parsePaginationArgs,
  requireActiveCompany,
  toIso,
} from "../db";
import type { D1PreparedStatement, Env, RpcContext } from "../types";

const PRODUCT_COLUMNS = `id, company_id, sku, name, description, category, stock, min_stock,
  cost_cents, price_cents, vat_rate, active, supplier_name, supplier_contact, supplier_email,
  supplier_phone, fulfillment_mode, stock_location, condition_code, publication_status,
  sales_policy, supplier_source_status, supply_status, supplier_last_verified_at,
  availability_eta, currency, image_url, evidence, created_at, updated_at`;

const INVENTORY_MOVEMENT_COLUMNS = `im.id, im.company_id, im.product_id, im.from_location_id,
  im.to_location_id, im.movement_type, im.reason_code, im.qty, im.cost_cents, im.actor_id,
  im.notes, im.ref_type, im.ref_id, im.reversed_movement_id, im.is_reversal, im.created_at,
  p.sku AS product_sku, p.name AS product_name,
  fl.name AS from_location_name, tl.name AS to_location_name,
  u.display_name AS created_by_name`;

export const INVENTORY_SALES_COMMANDS = new Set([
  "list_products",
  "upsert_product",
  "adjust_stock",
  "list_suppliers",
  "upsert_supplier",
  "list_warehouses",
  "list_stock_locations",
  "list_stock_balances",
  "list_inventory_movements",
  "create_inventory_movement",
  "reverse_inventory_movement",
  "list_customers",
  "upsert_customer",
  "create_sale",
  "list_sales",
  "get_sale",
  "cancel_sale",
  "return_sale_lines",
  "list_cash_movements",
  "create_cash_movement",
  "sync_project_grant_income",
  "sync_company_financing_income",
  "get_cash_balance",
  "dashboard_stats",
]);

export function mapProductRow(row: Record<string, unknown>): Product & Record<string, unknown> {
  return {
    ...row,
    id: Number(row.id),
    company_id: row.company_id == null ? undefined : Number(row.company_id),
    sku: String(row.sku ?? ""),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    category: String(row.category ?? ""),
    stock: Number(row.stock ?? 0),
    min_stock: Number(row.min_stock ?? 0),
    cost_cents: Number(row.cost_cents ?? 0),
    price_cents: Number(row.price_cents ?? 0),
    vat_rate: (isVatRate(Number(row.vat_rate ?? 21)) ? Number(row.vat_rate ?? 21) : 21) as VatRate,
    active: !!row.active,
    supplier_name: String(row.supplier_name ?? ""),
    supplier_contact: String(row.supplier_contact ?? ""),
    supplier_email: String(row.supplier_email ?? ""),
    supplier_phone: String(row.supplier_phone ?? ""),
    fulfillment_mode: String(row.fulfillment_mode ?? "own_stock") as Product["fulfillment_mode"],
    stock_location: String(row.stock_location ?? "Almacén principal"),
    condition_code: String(row.condition_code ?? "used") as Product["condition_code"],
    publication_status: String(row.publication_status ?? "published") as Product["publication_status"],
    sales_policy: String(row.sales_policy ?? "own_stock") as Product["sales_policy"],
    supplier_source_status: String(row.supplier_source_status ?? "not_applicable") as Product["supplier_source_status"],
    supply_status: String(row.supply_status ?? "not_applicable") as Product["supply_status"],
    supplier_last_verified_at: row.supplier_last_verified_at ? toIso(row.supplier_last_verified_at) : null,
    availability_eta: row.availability_eta ? toIso(row.availability_eta) : null,
    currency: String(row.currency ?? "EUR"),
    image_url: String(row.image_url ?? ""),
    evidence: parseJsonArray(row.evidence, []),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function mapMovementRow(row: Record<string, unknown>): InventoryMovement {
  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    product_id: Number(row.product_id),
    product_sku: String(row.product_sku ?? ""),
    product_name: String(row.product_name ?? ""),
    movement_type: String(row.movement_type) as InventoryMovement["movement_type"],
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
    created_at: toIso(row.created_at),
  };
}

function mapCustomerRow(row: Record<string, unknown>): Customer {
  return {
    id: Number(row.id),
    company_id: row.company_id == null ? undefined : Number(row.company_id),
    name: String(row.name ?? ""),
    email: String(row.email ?? ""),
    phone: String(row.phone ?? ""),
    nif: String(row.nif ?? ""),
    notes: String(row.notes ?? ""),
    created_at: toIso(row.created_at),
  };
}

function mapCashMovementRow(row: Record<string, unknown>): CashMovement & { sale_number?: string } {
  return {
    id: Number(row.id),
    company_id: row.company_id == null ? undefined : Number(row.company_id),
    project_id: row.project_id == null ? null : Number(row.project_id),
    kind: String(row.kind ?? "income") as CashKind,
    amount_cents: Number(row.amount_cents ?? 0),
    category: String(row.category ?? "otros"),
    description: String(row.description ?? ""),
    sale_id: row.sale_id == null ? null : Number(row.sale_id),
    ...(row.sale_number ? { sale_number: String(row.sale_number) } : {}),
    occurred_at: toIso(row.occurred_at),
  };
}

export async function ensureDefaultLocation(env: Env, companyId: number): Promise<number | null> {
  const existingLoc = await env.DB.prepare(
    "SELECT id FROM stock_locations WHERE company_id = ? AND is_default = 1 AND active = 1 ORDER BY id LIMIT 1",
  )
    .bind(companyId)
    .first<{ id: number }>();
  if (existingLoc?.id) return Number(existingLoc.id);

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
  return loc?.id != null ? Number(loc.id) : null;
}

export async function getCashBalanceValue(env: Env, companyId: number): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'expense' THEN -ABS(amount_cents) ELSE ABS(amount_cents) END), 0) AS balance
     FROM cash_movements
     WHERE company_id = ?`,
  )
    .bind(companyId)
    .first<{ balance: number }>();
  return Number(row?.balance ?? 0);
}

export async function queryDashboardStats(
  env: Env,
  companyId: number,
): Promise<DashboardStats & { sales_yesterday_cents: number }> {
  const todayStats = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(total_cents - COALESCE(refunded_cents, 0)), 0) AS sales_today_cents,
       COUNT(*) AS sales_today_count
     FROM sales
     WHERE company_id = ?
       AND status IN ('completed', 'partially_returned')
       AND date(sold_at) = date('now')`,
  )
    .bind(companyId)
    .first<{ sales_today_cents: number; sales_today_count: number }>();

  const yesterdayStats = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(total_cents - COALESCE(refunded_cents, 0)), 0) AS sales_yesterday_cents
     FROM sales
     WHERE company_id = ?
       AND status IN ('completed', 'partially_returned')
       AND date(sold_at) = date('now', '-1 day')`,
  )
    .bind(companyId)
    .first<{ sales_yesterday_cents: number }>();

  const monthStats = await env.DB.prepare(
    `SELECT
       COALESCE(SUM(total_cents - COALESCE(refunded_cents, 0)), 0) AS sales_month_cents,
       COUNT(*) AS sales_month_count,
       COALESCE(SUM(vat_cents), 0) AS vat_month_cents,
       COALESCE(SUM(subtotal_cents), 0) AS base_month_cents
     FROM sales
     WHERE company_id = ?
       AND status IN ('completed', 'partially_returned')
       AND strftime('%Y-%m', sold_at) = strftime('%Y-%m', 'now')`,
  )
    .bind(companyId)
    .first<{
      sales_month_cents: number;
      sales_month_count: number;
      vat_month_cents: number;
      base_month_cents: number;
    }>();

  const cashBalance = await getCashBalanceValue(env, companyId);

  const low = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS} FROM products WHERE company_id = ? AND active = 1 AND stock <= min_stock ORDER BY stock ASC, updated_at DESC LIMIT 10`,
  )
    .bind(companyId)
    .all<Record<string, unknown>>();

  return {
    sales_today_cents: Number(todayStats?.sales_today_cents ?? 0),
    sales_yesterday_cents: Number(yesterdayStats?.sales_yesterday_cents ?? 0),
    sales_today_count: Number(todayStats?.sales_today_count ?? 0),
    sales_month_cents: Number(monthStats?.sales_month_cents ?? 0),
    sales_month_count: Number(monthStats?.sales_month_count ?? 0),
    cash_balance_cents: cashBalance,
    low_stock: low.results.map(mapProductRow),
    vat_month_cents: Number(monthStats?.vat_month_cents ?? 0),
    base_month_cents: Number(monthStats?.base_month_cents ?? 0),
  };
}

async function fetchMovementById(env: Env, companyId: number, movementId: number): Promise<InventoryMovement | null> {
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

async function createInventoryMovementRecord(
  env: Env,
  companyId: number,
  actorId: number | null,
  input: Record<string, unknown>,
): Promise<InventoryMovement> {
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

export async function upsertProductRecord(
  env: Env,
  companyId: number,
  input: ProductInput & Record<string, unknown>,
  requireAdminFields = false,
): Promise<Product & Record<string, unknown>> {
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

  const serializeEvidence = (val: unknown, fallback = "[]"): string => {
    if (val === undefined) return fallback;
    if (typeof val === "string") {
      return JSON.stringify(parseJsonArray(val, []));
    }
    return JSON.stringify(Array.isArray(val) ? val : []);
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
    const nextImageUrl =
      input.image_url !== undefined ? String(input.image_url ?? "") : String(existing.image_url ?? "");
    const nextEvidence = serializeEvidence(input.evidence, String(existing.evidence ?? "[]"));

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
             supplier_last_verified_at = ?, availability_eta = ?, image_url = ?, evidence = ?,
             active = ?, updated_at = CURRENT_TIMESTAMP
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
          nextImageUrl,
          nextEvidence,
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

  const imageUrl = input.image_url !== undefined ? String(input.image_url ?? "") : "";
  const evidenceJson = serializeEvidence(input.evidence, "[]");

  let createdId = 0;
  try {
    const created = await env.DB.prepare(
      `INSERT INTO products (
         company_id, sku, name, description, category, stock, min_stock, cost_cents, price_cents, vat_rate,
         supplier_name, supplier_contact, supplier_email, supplier_phone, fulfillment_mode, stock_location,
         condition_code, active, publication_status, sales_policy, supplier_source_status, supply_status,
         supplier_last_verified_at, availability_eta, image_url, evidence
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        imageUrl,
        evidenceJson,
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
      .bind(
        companyId,
        createdId,
        stock,
        requireAdminFields ? "Alta de operador" : "Stock inicial",
        requireAdminFields ? "operator" : null,
      )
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

type SaleLineRequest = {
  product_id: number;
  qty: number;
  unit_price_cents?: number | null;
  discount_cents?: number;
};

export async function getSaleRecord(env: Env, companyId: number, saleId: number): Promise<Sale> {
  const savedSale = await env.DB.prepare(
    `SELECT s.*, c.name AS customer_name
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id AND c.company_id = s.company_id
     WHERE s.id = ? AND s.company_id = ?`,
  )
    .bind(saleId, companyId)
    .first<Record<string, unknown>>();
  if (!savedSale) {
    throw new HttpError("Venta no encontrada", 404, "sale_not_found");
  }

  const savedLineRows: Record<string, unknown>[] = [];
  let afterLineId = 0;
  while (true) {
    const page = await env.DB.prepare(
      `SELECT sl.id, sl.sale_id, sl.product_id, sl.qty, sl.returned_qty, sl.unit_price_cents,
              sl.vat_rate, sl.line_base_cents, sl.line_vat_cents, sl.line_total_cents,
              p.name AS product_name
       FROM sale_lines sl
       JOIN products p ON p.id = sl.product_id
       WHERE sl.sale_id = ? AND sl.id > ?
       ORDER BY sl.id ASC
       LIMIT ?`,
    )
      .bind(saleId, afterLineId, MAX_PAGE_LIMIT)
      .all<Record<string, unknown>>();
    savedLineRows.push(...page.results);
    if (page.results.length < MAX_PAGE_LIMIT) break;
    const nextId = Number(page.results[page.results.length - 1]?.id ?? 0);
    if (nextId <= afterLineId) break;
    afterLineId = nextId;
  }

  return {
    id: Number(savedSale.id),
    company_id: Number(savedSale.company_id ?? companyId),
    customer_id: savedSale.customer_id == null ? null : Number(savedSale.customer_id),
    customer_name: savedSale.customer_name == null ? null : String(savedSale.customer_name),
    number: String(savedSale.number ?? ""),
    sold_at: toIso(savedSale.sold_at),
    subtotal_cents: Number(savedSale.subtotal_cents ?? 0),
    vat_cents: Number(savedSale.vat_cents ?? 0),
    total_cents: Number(savedSale.total_cents ?? 0),
    refunded_cents: Number(savedSale.refunded_cents ?? 0),
    notes: String(savedSale.notes ?? ""),
    status: String(savedSale.status ?? "completed"),
    lines: savedLineRows.map((l) => ({
      id: Number(l.id),
      sale_id: Number(l.sale_id),
      product_id: Number(l.product_id),
      product_name: String(l.product_name ?? ""),
      qty: Number(l.qty ?? 0),
      returned_qty: Number(l.returned_qty ?? 0),
      unit_price_cents: Number(l.unit_price_cents ?? 0),
      vat_rate: (isVatRate(Number(l.vat_rate ?? 21)) ? Number(l.vat_rate ?? 21) : 21) as VatRate,
      line_base_cents: Number(l.line_base_cents ?? 0),
      line_vat_cents: Number(l.line_vat_cents ?? 0),
      line_total_cents: Number(l.line_total_cents ?? 0),
    })),
  };
}

export async function createSaleRecord(
  env: Env,
  companyId: number,
  input: { lines?: unknown; customer_id?: unknown; notes?: unknown },
  actorReason: string,
): Promise<Sale> {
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
      "SELECT id, name, stock, price_cents, vat_rate, active, publication_status, sales_policy, supply_status FROM products WHERE id = ? AND company_id = ?",
    )
      .bind(productId, companyId)
      .first<Record<string, unknown>>();
    if (!prod) {
      throw new HttpError("Producto no encontrado", 404, "product_not_found");
    }
    const pubStatus = String(prod.publication_status ?? "published");
    const salesPolicy = String(prod.sales_policy ?? "own_stock");
    const supplyStatus = String(prod.supply_status ?? "not_applicable");
    if (["ordered", "in_transit", "negotiating", "quality_hold"].includes(supplyStatus)) {
      throw new HttpError(
        `El producto '${String(prod.name)}' está en estado de abastecimiento '${supplyStatus}' y no admite venta`,
        409,
        "supply_hold",
      );
    }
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
    if (line.discount_cents !== undefined && (!Number.isInteger(line.discount_cents) || line.discount_cents < 0)) {
      throw new HttpError(`Descuento inválido para ${String(prod.name)}`, 400, "invalid_lines");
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
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS count FROM sales WHERE company_id = ? AND sold_at >= ?")
    .bind(companyId, `${year}-01-01 00:00:00`)
    .first<{ count: number }>();
  let seq = Number(countRow?.count ?? 0) + 1;
  let number = `V${year}-${String(seq).padStart(5, "0")}`;
  while (
    await env.DB.prepare("SELECT id FROM sales WHERE company_id = ? AND number = ?")
      .bind(companyId, number)
      .first<{ id: number }>()
  ) {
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
  const lineStatements: D1PreparedStatement[] = [];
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
      const preSaleStock = Number(item.product.stock ?? 0);
      lineStatements.push(
        env.DB.prepare(
          `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(company_id, product_id, location_id) DO NOTHING`,
        ).bind(companyId, item.line.product_id, defaultLocationId, preSaleStock, preSaleStock),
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

  return getSaleRecord(env, companyId, saleId);
}

async function returnSaleLinesRecord(
  env: Env,
  companyId: number,
  saleId: number,
  requests: ReturnLineInput[],
): Promise<Sale> {
  if (!Number.isInteger(saleId) || saleId <= 0) {
    throw new HttpError("Venta no encontrada", 404, "sale_not_found");
  }
  const saleRow = await env.DB.prepare("SELECT * FROM sales WHERE id = ? AND company_id = ?")
    .bind(saleId, companyId)
    .first<Record<string, unknown>>();
  if (!saleRow) throw new HttpError("Venta no encontrada", 404, "sale_not_found");

  const lineRowResults: Record<string, unknown>[] = [];
  let afterSaleLineId = 0;
  while (true) {
    const page = await env.DB.prepare(
      `SELECT id, sale_id, product_id, qty, returned_qty, unit_price_cents, vat_rate,
              line_base_cents, line_vat_cents, line_total_cents
       FROM sale_lines
       WHERE sale_id = ? AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
    )
      .bind(saleId, afterSaleLineId, MAX_PAGE_LIMIT)
      .all<Record<string, unknown>>();
    lineRowResults.push(...page.results);
    if (page.results.length < MAX_PAGE_LIMIT) break;
    const nextId = Number(page.results[page.results.length - 1]?.id ?? 0);
    if (nextId <= afterSaleLineId) break;
    afterSaleLineId = nextId;
  }

  let plan: ReturnType<typeof planPartialReturn>;
  try {
    plan = planPartialReturn(
      {
        id: Number(saleRow.id),
        number: String(saleRow.number),
        status: String(saleRow.status),
        total_cents: Number(saleRow.total_cents ?? 0),
        refunded_cents: Number(saleRow.refunded_cents ?? 0),
      },
      lineRowResults.map((l) => ({
        id: Number(l.id),
        product_id: Number(l.product_id),
        qty: Number(l.qty),
        returned_qty: Number(l.returned_qty ?? 0),
        line_total_cents: Number(l.line_total_cents ?? 0),
        line_base_cents: Number(l.line_base_cents ?? 0),
        line_vat_cents: Number(l.line_vat_cents ?? 0),
      })),
      requests as ReturnLineRequest[],
    );
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : "No se pudo procesar la devolución";
    const status = msg.includes("anulada") || msg.includes("devolver") ? 409 : 400;
    throw new HttpError(msg, status);
  }

  const defaultLocationId = await ensureDefaultLocation(env, companyId);
  const statements: D1PreparedStatement[] = [];

  for (const pl of plan.lines) {
    statements.push(
      env.DB.prepare("UPDATE sale_lines SET returned_qty = ? WHERE id = ? AND sale_id = ?").bind(
        pl.new_returned_qty,
        pl.line_id,
        saleId,
      ),
    );
  }

  for (const r of plan.stock_restores) {
    statements.push(
      env.DB.prepare(
        "UPDATE products SET stock = stock + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?",
      ).bind(r.qty, r.product_id, companyId),
      env.DB.prepare(
        "INSERT INTO stock_movements (company_id, product_id, delta, reason, ref_type, ref_id) VALUES (?, ?, ?, ?, 'sale', ?)",
      ).bind(companyId, r.product_id, r.qty, plan.cash_description, saleId),
    );
    if (defaultLocationId != null) {
      const prodRow = await env.DB.prepare("SELECT stock FROM products WHERE id = ? AND company_id = ?")
        .bind(r.product_id, companyId)
        .first<{ stock: number }>();
      const baseStock = Number(prodRow?.stock ?? 0);
      statements.push(
        env.DB.prepare(
          `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
             on_hand = stock_balances.on_hand + ?,
             available = stock_balances.available + ?,
             updated_at = CURRENT_TIMESTAMP`,
        ).bind(companyId, r.product_id, defaultLocationId, baseStock + r.qty, baseStock + r.qty, r.qty, r.qty),
      );
    }
  }

  statements.push(
    env.DB.prepare("UPDATE sales SET status = ?, refunded_cents = ? WHERE id = ? AND company_id = ?").bind(
      plan.new_status,
      plan.new_refunded_cents,
      saleId,
      companyId,
    ),
    env.DB.prepare(
      "INSERT INTO cash_movements (company_id, kind, amount_cents, category, description, sale_id) VALUES (?, 'expense', ?, ?, ?, ?)",
    ).bind(companyId, plan.cash_expense_cents, plan.cash_category, plan.cash_description, saleId),
  );

  await env.DB.batch(statements);
  return getSaleRecord(env, companyId, saleId);
}

async function listProductsPage(
  env: Env,
  companyId: number,
  activeOnly: boolean,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Product & Record<string, unknown>>> {
  const decoded = decodeCursor<{ name?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (activeOnly) {
    clauses.push(
      "active = 1",
      "COALESCE(publication_status, 'published') = 'published'",
      "COALESCE(sales_policy, 'own_stock') != 'not_sellable'",
      "COALESCE(supply_status, 'not_applicable') NOT IN ('ordered', 'in_transit', 'negotiating', 'quality_hold')",
    );
  }
  if (decoded && typeof decoded.name === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND id > ?))");
    params.push(decoded.name, decoded.name, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS} FROM products
     WHERE ${clauses.join(" AND ")}
     ORDER BY name COLLATE NOCASE ASC, id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(mapProductRow);
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor({ name: String(last.name ?? ""), id: Number(last.id) }) : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listSuppliersPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Supplier>> {
  const decoded = decodeCursor<{ name?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.name === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND id > ?))");
    params.push(decoded.name, decoded.name, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, company_id, name, contact, email, phone, ordering_method, notes, active, created_at, updated_at
     FROM suppliers
     WHERE ${clauses.join(" AND ")}
     ORDER BY name COLLATE NOCASE ASC, id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(
    (s): Supplier => ({
      id: Number(s.id),
      company_id: Number(s.company_id),
      name: String(s.name ?? ""),
      contact: String(s.contact ?? ""),
      email: String(s.email ?? ""),
      phone: String(s.phone ?? ""),
      ordering_method: String(s.ordering_method ?? "email"),
      notes: String(s.notes ?? ""),
      active: !!s.active,
      created_at: toIso(s.created_at),
      updated_at: toIso(s.updated_at),
    }),
  );
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor({ name: String(last.name ?? ""), id: Number(last.id) }) : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listWarehousesPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Warehouse>> {
  const decoded = decodeCursor<{ is_default?: unknown; name?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (
    decoded &&
    Number.isInteger(Number(decoded.is_default)) &&
    typeof decoded.name === "string" &&
    Number.isInteger(Number(decoded.id))
  ) {
    clauses.push(
      "(is_default < ? OR (is_default = ? AND (name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND id > ?))))",
    );
    const isDef = Number(decoded.is_default);
    params.push(isDef, isDef, decoded.name, decoded.name, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, company_id, code, name, address, is_default, active, created_at, updated_at
     FROM warehouses
     WHERE ${clauses.join(" AND ")}
     ORDER BY is_default DESC, name COLLATE NOCASE ASC, id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(
    (w): Warehouse => ({
      id: Number(w.id),
      company_id: Number(w.company_id),
      code: String(w.code ?? ""),
      name: String(w.name ?? ""),
      address: w.address == null ? null : String(w.address),
      is_default: !!w.is_default,
      active: !!w.active,
      created_at: toIso(w.created_at),
      updated_at: w.updated_at ? toIso(w.updated_at) : null,
    }),
  );
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          is_default: last.is_default ? 1 : 0,
          name: String(last.name ?? ""),
          id: Number(last.id),
        })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listStockLocationsPage(
  env: Env,
  companyId: number,
  warehouseId: number | null,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<StockLocation & { is_default?: boolean }>> {
  const decoded = decodeCursor<{ is_default?: unknown; name?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (warehouseId != null && Number.isInteger(warehouseId)) {
    clauses.push("warehouse_id = ?");
    params.push(warehouseId);
  }
  if (
    decoded &&
    Number.isInteger(Number(decoded.is_default)) &&
    typeof decoded.name === "string" &&
    Number.isInteger(Number(decoded.id))
  ) {
    clauses.push(
      "(is_default < ? OR (is_default = ? AND (name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND id > ?))))",
    );
    const isDef = Number(decoded.is_default);
    params.push(isDef, isDef, decoded.name, decoded.name, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, company_id, warehouse_id, code, name, location_type, is_default, allow_negative_stock, active, created_at, updated_at
     FROM stock_locations
     WHERE ${clauses.join(" AND ")}
     ORDER BY is_default DESC, name COLLATE NOCASE ASC, id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(
    (l): StockLocation & { is_default?: boolean } => ({
      id: Number(l.id),
      company_id: Number(l.company_id),
      warehouse_id: l.warehouse_id == null ? null : Number(l.warehouse_id),
      code: String(l.code ?? ""),
      name: String(l.name ?? ""),
      location_type: String(l.location_type || "warehouse"),
      is_default: !!l.is_default,
      allow_negative_stock: !!l.allow_negative_stock,
      active: !!l.active,
      created_at: toIso(l.created_at),
      updated_at: l.updated_at ? toIso(l.updated_at) : null,
    }),
  );
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          is_default: last.is_default ? 1 : 0,
          name: String(last.name ?? ""),
          id: Number(last.id),
        })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listStockBalancesPage(
  env: Env,
  companyId: number,
  filters: Record<string, unknown>,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<StockBalance & { blocked: number }>> {
  const decoded = decodeCursor<{ product_id?: unknown; location_id?: unknown }>(cursor);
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
  if (
    decoded &&
    Number.isInteger(Number(decoded.product_id)) &&
    Number.isInteger(Number(decoded.location_id))
  ) {
    clauses.push("(sb.product_id > ? OR (sb.product_id = ? AND sb.location_id > ?))");
    params.push(Number(decoded.product_id), Number(decoded.product_id), Number(decoded.location_id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT sb.company_id, sb.product_id, sb.location_id, sb.on_hand, sb.reserved, sb.blocked,
            sb.incoming, sb.available, sb.updated_at, sl.name AS location_name, sl.warehouse_id
     FROM stock_balances sb
     LEFT JOIN stock_locations sl ON sb.location_id = sl.id AND sl.company_id = sb.company_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY sb.product_id ASC, sb.location_id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map((r): StockBalance & { blocked: number } => {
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
      updated_at: toIso(r.updated_at),
    };
  });
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          product_id: Number(last.product_id),
          location_id: Number(last.location_id),
        })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listInventoryMovementsPage(
  env: Env,
  companyId: number,
  filters: Record<string, unknown>,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<InventoryMovement>> {
  const decoded = decodeCursor<{ created_at?: unknown; id?: unknown }>(cursor);
  const productId = filters.product_id == null ? null : Number(filters.product_id);
  const locationId = filters.location_id == null ? null : Number(filters.location_id);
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
  if (decoded && typeof decoded.created_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(im.created_at < ? OR (im.created_at = ? AND im.id < ?))");
    params.push(decoded.created_at, decoded.created_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT ${INVENTORY_MOVEMENT_COLUMNS}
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
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(mapMovementRow);
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ created_at: String(last.created_at ?? ""), id: Number(last.id) })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listCustomersPage(
  env: Env,
  targetCompanyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Customer>> {
  const decoded = decodeCursor<{ name?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [targetCompanyId];
  if (decoded && typeof decoded.name === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(name COLLATE NOCASE > ? OR (name COLLATE NOCASE = ? AND id > ?))");
    params.push(decoded.name, decoded.name, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, company_id, name, email, phone, nif, notes, created_at
     FROM customers
     WHERE ${clauses.join(" AND ")}
     ORDER BY name COLLATE NOCASE ASC, id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(mapCustomerRow);
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor({ name: String(last.name ?? ""), id: Number(last.id) }) : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listSalesPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Sale>> {
  const decoded = decodeCursor<{ sold_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["s.company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.sold_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(s.sold_at < ? OR (s.sold_at = ? AND s.id < ?))");
    params.push(decoded.sold_at, decoded.sold_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT s.id, s.company_id, s.customer_id, s.number, s.sold_at, s.subtotal_cents,
            s.vat_cents, s.total_cents, s.refunded_cents, s.notes, s.status, c.name AS customer_name
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id AND c.company_id = s.company_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY s.sold_at DESC, s.id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(
    (s): Sale => ({
      id: Number(s.id),
      company_id: Number(s.company_id ?? companyId),
      customer_id: s.customer_id == null ? null : Number(s.customer_id),
      customer_name: s.customer_name ? String(s.customer_name) : undefined,
      number: String(s.number ?? ""),
      sold_at: toIso(s.sold_at),
      subtotal_cents: Number(s.subtotal_cents ?? 0),
      vat_cents: Number(s.vat_cents ?? 0),
      total_cents: Number(s.total_cents ?? 0),
      refunded_cents: Number(s.refunded_cents ?? 0),
      notes: String(s.notes ?? ""),
      status: String(s.status ?? "completed"),
    }),
  );
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ sold_at: String(last.sold_at ?? ""), id: Number(last.id) })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function listCashMovementsPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<CashMovement & { sale_number?: string }>> {
  const decoded = decodeCursor<{ occurred_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["cm.company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.occurred_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(cm.occurred_at < ? OR (cm.occurred_at = ? AND cm.id < ?))");
    params.push(decoded.occurred_at, decoded.occurred_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT cm.id, cm.company_id, cm.project_id, cm.kind, cm.amount_cents, cm.category,
            cm.description, cm.sale_id, cm.occurred_at, s.number AS sale_number
     FROM cash_movements cm
     LEFT JOIN sales s ON cm.sale_id = s.id AND s.company_id = cm.company_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY cm.occurred_at DESC, cm.id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(mapCashMovementRow);
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ occurred_at: String(last.occurred_at ?? ""), id: Number(last.id) })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

export async function handleInventorySalesRpc(ctx: RpcContext): Promise<Response | null> {
  const { env, cmd, args, session } = ctx;
  if (!INVENTORY_SALES_COMMANDS.has(cmd)) return null;
  if (!session) throw new HttpError("Sesión no válida o expirada", 401);

  const companyId = await requireActiveCompany(env, session.rawUser, session.token);

  switch (cmd) {
    case "list_products": {
      const activeOnly = !!args.active_only;
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(
          await listProductsPage(env, companyId, activeOnly, pageArgs.cursor, pageArgs.limit),
        );
      }
      return json(
        await collectAllKeysetPages((cursor, limit) =>
          listProductsPage(env, companyId, activeOnly, cursor, limit),
        ),
      );
    }

    case "upsert_product": {
      const input = (args.input ?? {}) as ProductInput & Record<string, unknown>;
      return json(await upsertProductRecord(env, companyId, input, false));
    }

    case "adjust_stock": {
      const productId = Number(args.product_id);
      const delta = Number(args.delta);
      const reason = String(args.reason ?? "audit_adjustment").trim() || "audit_adjustment";
      if (!Number.isInteger(productId) || productId <= 0) throw new HttpError("Producto no válido", 400);
      if (!Number.isInteger(delta) || !Number.isFinite(delta) || delta === 0) {
        throw new HttpError("El ajuste debe ser un entero distinto de cero", 400);
      }
      const existing = await env.DB.prepare("SELECT * FROM products WHERE id = ? AND company_id = ?")
        .bind(productId, companyId)
        .first<Record<string, unknown>>();
      if (!existing) throw new HttpError("Producto no encontrado", 404);
      const nextStock = Number(existing.stock ?? 0) + delta;
      if (nextStock < 0) throw new HttpError("El stock resultante no puede ser negativo", 409);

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
          session.rawUser.id,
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

    case "list_suppliers": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(await listSuppliersPage(env, companyId, pageArgs.cursor, pageArgs.limit));
      }
      return json(
        await collectAllKeysetPages((cursor, limit) => listSuppliersPage(env, companyId, cursor, limit)),
      );
    }

    case "upsert_supplier": {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const name = String(input.name ?? "").trim();
      if (!name) throw new HttpError("El nombre del proveedor es obligatorio", 400);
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
        if (!res.meta.changes) throw new HttpError("Proveedor no encontrado", 404);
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

    case "list_warehouses": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(await listWarehousesPage(env, companyId, pageArgs.cursor, pageArgs.limit));
      }
      return json(
        await collectAllKeysetPages((cursor, limit) => listWarehousesPage(env, companyId, cursor, limit)),
      );
    }

    case "list_stock_locations": {
      const warehouseId = args.warehouse_id == null ? null : Number(args.warehouse_id);
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(
          await listStockLocationsPage(env, companyId, warehouseId, pageArgs.cursor, pageArgs.limit),
        );
      }
      return json(
        await collectAllKeysetPages((cursor, limit) =>
          listStockLocationsPage(env, companyId, warehouseId, cursor, limit),
        ),
      );
    }

    case "list_stock_balances": {
      const filters = (args.filters ?? {}) as Record<string, unknown>;
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(
          await listStockBalancesPage(env, companyId, filters, pageArgs.cursor, pageArgs.limit),
        );
      }
      return json(
        await collectAllKeysetPages((cursor, limit) =>
          listStockBalancesPage(env, companyId, filters, cursor, limit),
        ),
      );
    }

    case "list_inventory_movements": {
      const filters = (args.filters ?? {}) as Record<string, unknown>;
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(
          await listInventoryMovementsPage(env, companyId, filters, pageArgs.cursor, pageArgs.limit),
        );
      }
      const maxTotal =
        filters.limit && Number(filters.limit) > 0 ? Math.min(500, Math.trunc(Number(filters.limit))) : 200;
      const out: InventoryMovement[] = [];
      let cursor: string | null = null;
      while (out.length < maxTotal) {
        const batchSize = Math.min(MAX_PAGE_LIMIT, maxTotal - out.length);
        const page = await listInventoryMovementsPage(env, companyId, filters, cursor, batchSize);
        out.push(...page.items);
        if (!page.has_more || !page.next_cursor) break;
        cursor = page.next_cursor;
      }
      return json(out);
    }

    case "create_inventory_movement": {
      return json(
        await createInventoryMovementRecord(
          env,
          companyId,
          session.rawUser.id,
          (args.input ?? {}) as Record<string, unknown>,
        ),
      );
    }

    case "reverse_inventory_movement": {
      const movementId = Number(args.movement_id);
      const reason = args.reason ? String(args.reason) : "movement_reversal";
      const orig = await env.DB.prepare("SELECT * FROM inventory_movements WHERE id = ? AND company_id = ?")
        .bind(movementId, companyId)
        .first<Record<string, unknown>>();
      if (!orig) throw new HttpError("Movimiento de inventario no encontrado", 404);
      if (orig.is_reversal) throw new HttpError("No se puede anular una reversión de movimiento", 409);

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
        await createInventoryMovementRecord(env, companyId, session.rawUser.id, {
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

    case "list_customers": {
      const requestedCompanyId = args.company_id == null ? companyId : Number(args.company_id);
      if (!(await canUserAccessCompany(env, session.rawUser, requestedCompanyId))) {
        throw new HttpError("No tienes acceso a esa empresa", 403);
      }
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(
          await listCustomersPage(env, requestedCompanyId, pageArgs.cursor, pageArgs.limit),
        );
      }
      return json(
        await collectAllKeysetPages((cursor, limit) =>
          listCustomersPage(env, requestedCompanyId, cursor, limit),
        ),
      );
    }

    case "upsert_customer": {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const name = String(input.name ?? "").trim();
      if (!name) throw new HttpError("El nombre es obligatorio", 400);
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
        if (!changed.meta.changes) throw new HttpError("Cliente no encontrado", 404);
        const row = await env.DB.prepare("SELECT * FROM customers WHERE id=? AND company_id=?")
          .bind(id, companyId)
          .first<Record<string, unknown>>();
        return json(mapCustomerRow(row!));
      }
      const created = await env.DB.prepare(
        "INSERT INTO customers(company_id,name,email,phone,nif,notes) VALUES(?,?,?,?,?,?)",
      )
        .bind(companyId, ...values)
        .run();
      const row = await env.DB.prepare("SELECT * FROM customers WHERE id=?")
        .bind(created.meta.last_row_id)
        .first<Record<string, unknown>>();
      return json(mapCustomerRow(row!));
    }

    case "create_sale": {
      return json(
        await createSaleRecord(
          env,
          companyId,
          { lines: args.lines, customer_id: args.customer_id, notes: args.notes },
          "Venta TPV",
        ),
      );
    }

    case "list_sales": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(await listSalesPage(env, companyId, pageArgs.cursor, pageArgs.limit));
      }
      return json(
        await collectAllKeysetPages((cursor, limit) => listSalesPage(env, companyId, cursor, limit)),
      );
    }

    case "get_sale": {
      return json(await getSaleRecord(env, companyId, Number(args.id)));
    }

    case "return_sale_lines": {
      const saleId = Number(args.id);
      const requests = Array.isArray(args.lines) ? (args.lines as ReturnLineInput[]) : [];
      return json(await returnSaleLinesRecord(env, companyId, saleId, requests));
    }

    case "cancel_sale": {
      const saleId = Number(args.id);
      const saleRow = await env.DB.prepare("SELECT * FROM sales WHERE id = ? AND company_id = ?")
        .bind(saleId, companyId)
        .first<Record<string, unknown>>();
      if (!saleRow) throw new HttpError("Venta no encontrada", 404);
      if (saleRow.status === "cancelled") throw new HttpError("La venta ya está cancelada", 409);
      const lineRows: { id: number; qty: number; returned_qty?: number }[] = [];
      let afterCancelLineId = 0;
      while (true) {
        const page = await env.DB.prepare(
          "SELECT id, qty, returned_qty FROM sale_lines WHERE sale_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
        )
          .bind(saleId, afterCancelLineId, MAX_PAGE_LIMIT)
          .all<{ id: number; qty: number; returned_qty?: number }>();
        lineRows.push(...page.results);
        if (page.results.length < MAX_PAGE_LIMIT) break;
        const nextId = Number(page.results[page.results.length - 1]?.id ?? 0);
        if (nextId <= afterCancelLineId) break;
        afterCancelLineId = nextId;
      }
      const requests: ReturnLineInput[] = lineRows
        .map((l) => ({
          line_id: Number(l.id),
          qty: Math.max(0, Number(l.qty) - Number(l.returned_qty ?? 0)),
        }))
        .filter((r) => r.qty > 0);
      if (!requests.length) throw new HttpError("La venta ya está anulada", 409);
      return json(await returnSaleLinesRecord(env, companyId, saleId, requests));
    }

    case "list_cash_movements": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return json(await listCashMovementsPage(env, companyId, pageArgs.cursor, pageArgs.limit));
      }
      return json(
        await collectAllKeysetPages((cursor, limit) =>
          listCashMovementsPage(env, companyId, cursor, limit),
        ),
      );
    }

    case "create_cash_movement": {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const amount = Number(input.amount_cents);
      if (!Number.isInteger(amount) || amount <= 0) {
        throw new HttpError("El importe debe ser un entero mayor que cero", 400);
      }
      const kind = String(input.kind ?? "");
      if (!["income", "expense", "adjustment"].includes(kind)) {
        throw new HttpError("Tipo de movimiento no válido", 400);
      }
      const projectId = input.project_id == null ? null : Number(input.project_id);
      if (projectId != null) {
        const proj = await env.DB.prepare(
          "SELECT id, customer_id FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
        )
          .bind(projectId, companyId, companyId)
          .first<{ id: number; customer_id: number | null }>();
        if (!proj) throw new HttpError("Proyecto no encontrado.", 404);
        if (proj.customer_id == null) {
          throw new HttpError("Los proyectos propios no admiten movimientos de pago.", 400);
        }
      }
      const occurredAt = typeof input.occurred_at === "string" && input.occurred_at.trim()
        ? input.occurred_at.trim()
        : null;
      const inserted = await env.DB.prepare(
        `INSERT INTO cash_movements (company_id, project_id, kind, amount_cents, category, description, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))`,
      )
        .bind(
          companyId,
          projectId,
          kind,
          amount,
          String(input.category || "otros"),
          String(input.description || ""),
          occurredAt,
        )
        .run();
      const row = await env.DB.prepare("SELECT * FROM cash_movements WHERE id = ?")
        .bind(inserted.meta.last_row_id)
        .first<Record<string, unknown>>();
      return json(mapCashMovementRow(row!));
    }

    case "sync_project_grant_income": {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const projectId = Number(input.project_id);
      const proj = await env.DB.prepare(
        "SELECT id, company_id, task_company_id FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
      )
        .bind(projectId, companyId, companyId)
        .first<{ id: number; company_id: number; task_company_id: number | null }>();
      if (!proj) throw new HttpError("Proyecto no encontrado.", 404);
      const grantCompanyId = Number(input.beneficiary_company_id);
      if (!Number.isInteger(grantCompanyId) || grantCompanyId <= 0) {
        throw new HttpError("La empresa beneficiaria no es válida.", 400);
      }
      if (
        grantCompanyId !== Number(proj.company_id) &&
        (proj.task_company_id == null || grantCompanyId !== Number(proj.task_company_id))
      ) {
        throw new HttpError("La empresa beneficiaria no pertenece al proyecto.", 400);
      }
      const marker = `[SUBVENCION:${String(input.grant_id)}]`;
      const amount = Math.max(0, Math.round(Number(input.amount_cents) || 0));
      if (!amount) {
        await env.DB.prepare(
          "DELETE FROM cash_movements WHERE company_id = ? AND category = 'subvencion_cobrada' AND description LIKE ?",
        )
          .bind(grantCompanyId, `${marker}%`)
          .run();
        return json(null);
      }
      const description = `${marker} ${String(input.description || "Subvención cobrada")}`.trim();
      const occurredAt = typeof input.occurred_at === "string" && input.occurred_at.trim()
        ? input.occurred_at.trim()
        : null;
      const existing = await env.DB.prepare(
        "SELECT id FROM cash_movements WHERE company_id = ? AND category = 'subvencion_cobrada' AND description LIKE ? ORDER BY id LIMIT 1",
      )
        .bind(grantCompanyId, `${marker}%`)
        .first<{ id: number }>();
      let movementId: number;
      if (existing?.id) {
        await env.DB.prepare(
          "UPDATE cash_movements SET project_id = ?, kind = 'income', amount_cents = ?, description = ?, occurred_at = COALESCE(?, occurred_at) WHERE id = ? AND company_id = ?",
        )
          .bind(projectId, amount, description, occurredAt, existing.id, grantCompanyId)
          .run();
        movementId = Number(existing.id);
      } else {
        const res = await env.DB.prepare(
          "INSERT INTO cash_movements (company_id, project_id, kind, amount_cents, category, description, occurred_at) VALUES (?, ?, 'income', ?, 'subvencion_cobrada', ?, COALESCE(?, CURRENT_TIMESTAMP))",
        )
          .bind(grantCompanyId, projectId, amount, description, occurredAt)
          .run();
        movementId = Number(res.meta.last_row_id);
      }
      const row = await env.DB.prepare("SELECT * FROM cash_movements WHERE id = ?")
        .bind(movementId)
        .first<Record<string, unknown>>();
      return json(row ? mapCashMovementRow(row) : null);
    }

    case "sync_company_financing_income": {
      const input = (args.input ?? {}) as Record<string, unknown>;
      const sourceType = input.source_type === "investment" ? "investment" : "loan";
      const category = sourceType === "investment" ? "inversion_recibida" : "prestamo_recibido";
      const marker = `[FINANCIACION:${sourceType}:${String(input.source_id)}]`;
      const amount = Math.max(0, Math.round(Number(input.amount_cents) || 0));
      if (!amount) {
        await env.DB.prepare(
          "DELETE FROM cash_movements WHERE company_id = ? AND category = ? AND description LIKE ?",
        )
          .bind(companyId, category, `${marker}%`)
          .run();
        return json(null);
      }
      const description = `${marker} ${String(
        input.description || (sourceType === "investment" ? "Inversión recibida" : "Préstamo recibido"),
      )}`.trim();
      const occurredAt = typeof input.occurred_at === "string" && input.occurred_at.trim()
        ? input.occurred_at.trim()
        : null;
      const existing = await env.DB.prepare(
        "SELECT id FROM cash_movements WHERE company_id = ? AND category = ? AND description LIKE ? ORDER BY id LIMIT 1",
      )
        .bind(companyId, category, `${marker}%`)
        .first<{ id: number }>();
      let movementId: number;
      if (existing?.id) {
        await env.DB.prepare(
          "UPDATE cash_movements SET kind = 'income', amount_cents = ?, description = ?, occurred_at = COALESCE(?, occurred_at) WHERE id = ? AND company_id = ?",
        )
          .bind(amount, description, occurredAt, existing.id, companyId)
          .run();
        movementId = Number(existing.id);
      } else {
        const res = await env.DB.prepare(
          "INSERT INTO cash_movements (company_id, project_id, kind, amount_cents, category, description, occurred_at) VALUES (?, NULL, 'income', ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))",
        )
          .bind(companyId, amount, category, description, occurredAt)
          .run();
        movementId = Number(res.meta.last_row_id);
      }
      const row = await env.DB.prepare("SELECT * FROM cash_movements WHERE id = ?")
        .bind(movementId)
        .first<Record<string, unknown>>();
      return json(row ? mapCashMovementRow(row) : null);
    }

    case "get_cash_balance": {
      return json(await getCashBalanceValue(env, companyId));
    }

    case "dashboard_stats": {
      return json(await queryDashboardStats(env, companyId));
    }

    default:
      return null;
  }
}
