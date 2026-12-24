import type { ProductInput } from "../../../../src/lib/types";
import {
  bearerToken,
  collectAllKeysetPages,
  decodeCursor,
  encodeCursor,
  errorResponse,
  HttpError,
  json,
  type PaginatedResult,
  parseOperatorPagination,
  sha256Hex,
  tokenHash,
  verifyCredential,
} from "../db";
import type { CentralOperator, Env } from "../types";
import {
  createSaleRecord,
  mapProductRow,
  queryDashboardStats,
  upsertProductRecord,
} from "./inventory_sales";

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

async function centralOperatorSession(env: Env, token: string | null): Promise<CentralOperator | null> {
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.must_change_password,
            u.temp_password_issued_at, s.active_company_id AS company_id, c.code AS tenant_code
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN companies c ON c.id = s.active_company_id
     WHERE s.token_hash = ?
       AND datetime(s.expires_at) > CURRENT_TIMESTAMP
       AND u.active = 1
       AND u.role <> 'cliente'
       AND c.active = 1`,
  )
    .bind(await tokenHash(token))
    .first<CentralOperator>();
  if (!row || (row.role as string) === "cliente") return null;
  return row;
}

async function requireOperator(request: Request, env: Env): Promise<CentralOperator> {
  const operator = await centralOperatorSession(env, bearerToken(request, {}));
  if (!operator) {
    throw new HttpError("Sesión de operador no válida", 401, "operator_unauthorized");
  }
  return operator;
}

async function centralLogin(request: Request, env: Env): Promise<Response> {
  let input: { tenant_code?: unknown; username?: unknown; password?: unknown };
  try {
    input = await request.json();
  } catch {
    return errorResponse("Solicitud inválida", 400);
  }

  const tenantCode = typeof input.tenant_code === "string" ? input.tenant_code.trim().toUpperCase() : "";
  const username = typeof input.username === "string" ? input.username.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!tenantCode || !username || !password) {
    return errorResponse("Faltan credenciales", 400);
  }

  const operator = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.role, u.pin_hash, u.must_change_password,
            u.temp_password_issued_at, c.id AS company_id, c.code AS tenant_code
     FROM users u
     JOIN company_members m ON m.user_id = u.id
     JOIN companies c ON c.id = m.company_id
     WHERE c.code = ? AND c.active = 1 AND u.username = ? AND u.active = 1 AND u.role <> 'cliente'`,
  )
    .bind(tenantCode, username)
    .first<CentralOperator & { pin_hash: string }>();

  if (!operator || !(await verifyCredential(password, operator.pin_hash))) {
    return errorResponse("Usuario o contraseña incorrectos", 401);
  }
  if ((operator.role as string) === "cliente") {
    return errorResponse("Este perfil solo puede acceder al portal de cliente.", 403);
  }

  const issuedAt = operator.temp_password_issued_at ? Date.parse(operator.temp_password_issued_at) : Number.NaN;
  if (operator.must_change_password && (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 24 * 60 * 60 * 1000)) {
    return errorResponse("La contraseña temporal ha caducado. Contacta al administrador.", 401);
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

  return json({
    token,
    expires_at: expiresAt,
    operator: operatorPayload(operator),
    tenant_code: operator.tenant_code,
  });
}

async function centralMe(request: Request, env: Env): Promise<Response> {
  const operator = await requireOperator(request, env);
  return json({ operator: operatorPayload(operator), company_id: operator.company_id });
}

async function operatorProductsPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<ReturnType<typeof mapProductRow>>> {
  const decoded = decodeCursor<{ updated_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.updated_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
    params.push(decoded.updated_at, decoded.updated_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, sku, name, description, category, stock, min_stock, cost_cents, price_cents, vat_rate, active,
            publication_status, sales_policy, supplier_source_status, supply_status, supplier_last_verified_at,
            availability_eta, currency, condition_code, image_url, evidence, updated_at
     FROM products
     WHERE ${clauses.join(" AND ")}
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = slice.map(mapProductRow);
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ updated_at: String(last.updated_at ?? ""), id: Number(last.id) })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function operatorProductsGet(request: Request, env: Env, url: URL): Promise<Response> {
  const operator = await requireOperator(request, env);
  const pageArgs = parseOperatorPagination(url);
  if (pageArgs.paginated) {
    const page = await operatorProductsPage(env, operator.company_id, pageArgs.cursor, pageArgs.limit);
    return json({ data: page.items, next_cursor: page.next_cursor, has_more: page.has_more });
  }
  const data = await collectAllKeysetPages((cursor, limit) =>
    operatorProductsPage(env, operator.company_id, cursor, limit),
  );
  return json({ data });
}

async function operatorProductsPost(request: Request, env: Env): Promise<Response> {
  const operator = await requireOperator(request, env);
  const requestId = crypto.randomUUID();
  if (operator.role !== "admin") {
    return errorResponse("Se requieren permisos de administrador", 403, {
      code: "operator_forbidden",
      request_id: requestId,
    });
  }
  let input: ProductInput & Record<string, unknown>;
  try {
    input = (await request.json()) as ProductInput & Record<string, unknown>;
  } catch {
    return errorResponse("Solicitud inválida", 400, { code: "invalid_json", request_id: requestId });
  }
  try {
    const product = await upsertProductRecord(env, operator.company_id, input, true);
    return json(product, input.id ? 200 : 201);
  } catch (cause) {
    if (cause instanceof HttpError) {
      return errorResponse(cause.message, cause.status, {
        code: cause.code ?? "product_save_failed",
        request_id: requestId,
      });
    }
    return errorResponse("No se pudo guardar el producto", 500, {
      code: "product_save_failed",
      request_id: requestId,
    });
  }
}

async function operatorCustomersPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Record<string, unknown>>> {
  const decoded = decodeCursor<{ created_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.created_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(decoded.created_at, decoded.created_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, name, email, phone, nif, notes, created_at
     FROM customers
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ created_at: String(last.created_at ?? ""), id: Number(last.id) })
      : null;
  return { items: slice, next_cursor: nextCursor, has_more: hasMore };
}

async function operatorCustomersGet(request: Request, env: Env, url: URL): Promise<Response> {
  const operator = await requireOperator(request, env);
  const pageArgs = parseOperatorPagination(url);
  if (pageArgs.paginated) {
    const page = await operatorCustomersPage(env, operator.company_id, pageArgs.cursor, pageArgs.limit);
    return json({ data: page.items, next_cursor: page.next_cursor, has_more: page.has_more });
  }
  const data = await collectAllKeysetPages((cursor, limit) =>
    operatorCustomersPage(env, operator.company_id, cursor, limit),
  );
  return json({ data });
}

async function operatorCustomersPost(request: Request, env: Env): Promise<Response> {
  const operator = await requireOperator(request, env);
  const requestId = crypto.randomUUID();
  let input: { id?: number; name?: string; email?: string; phone?: string; nif?: string; notes?: string };
  try {
    input = await request.json();
  } catch {
    return errorResponse("Solicitud inválida", 400, { code: "invalid_json", request_id: requestId });
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 200) {
    return errorResponse("Cliente inválido", 400, { code: "invalid_customer", request_id: requestId });
  }
  if (input.id) {
    const res = await env.DB.prepare(
      "UPDATE customers SET name = ?, email = ?, phone = ?, nif = ?, notes = ? WHERE id = ? AND company_id = ?",
    )
      .bind(name, input.email ?? "", input.phone ?? "", input.nif ?? "", input.notes ?? "", input.id, operator.company_id)
      .run();
    if (!res.meta.changes) {
      return errorResponse("No se pudo guardar el cliente", 404, {
        code: "customer_not_found",
        request_id: requestId,
      });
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

async function operatorSalesPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Record<string, unknown>>> {
  const decoded = decodeCursor<{ sold_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["s.company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.sold_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(s.sold_at < ? OR (s.sold_at = ? AND s.id < ?))");
    params.push(decoded.sold_at, decoded.sold_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT s.id, s.number, s.sold_at, s.subtotal_cents, s.vat_cents, s.total_cents, s.status, c.name AS customer_name
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY s.sold_at DESC, s.id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ sold_at: String(last.sold_at ?? ""), id: Number(last.id) })
      : null;
  return { items: slice, next_cursor: nextCursor, has_more: hasMore };
}

async function operatorSalesGet(request: Request, env: Env, url: URL): Promise<Response> {
  const operator = await requireOperator(request, env);
  const pageArgs = parseOperatorPagination(url);
  if (pageArgs.paginated) {
    const page = await operatorSalesPage(env, operator.company_id, pageArgs.cursor, pageArgs.limit);
    return json({ data: page.items, next_cursor: page.next_cursor, has_more: page.has_more });
  }
  const data = await collectAllKeysetPages((cursor, limit) =>
    operatorSalesPage(env, operator.company_id, cursor, limit),
  );
  return json({ data });
}

async function operatorSalesPost(request: Request, env: Env): Promise<Response> {
  const operator = await requireOperator(request, env);
  const requestId = crypto.randomUUID();
  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return errorResponse("Falta Idempotency-Key", 400, { code: "idempotency_required", request_id: requestId });
  }

  const rawBody = await request.text();
  let input: { lines?: unknown; customer_id?: unknown; notes?: unknown };
  try {
    input = JSON.parse(rawBody) as { lines?: unknown; customer_id?: unknown; notes?: unknown };
  } catch {
    return errorResponse("Solicitud inválida", 400, { code: "invalid_json", request_id: requestId });
  }

  const payloadHash = await sha256Hex(rawBody);
  const prior = await env.DB.prepare(
    "SELECT payload_hash, response_json FROM idempotency_keys WHERE company_id = ? AND operation = 'operator.sale' AND key = ?",
  )
    .bind(operator.company_id, idempotencyKey)
    .first<{ payload_hash: string; response_json: string }>();
  if (prior) {
    if (prior.payload_hash !== payloadHash) {
      return errorResponse("No se pudo registrar la venta", 409, {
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
      return errorResponse(cause.message, cause.status, {
        code: cause.code ?? "sale_failed",
        request_id: requestId,
      });
    }
    return errorResponse("No se pudo registrar la venta", 500, { code: "sale_failed", request_id: requestId });
  }
}

async function operatorDashboardGet(request: Request, env: Env): Promise<Response> {
  const operator = await requireOperator(request, env);
  const stats = await queryDashboardStats(env, operator.company_id);
  return json({ ...stats, synchronized_at: new Date().toISOString() });
}

export async function handleOperatorRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  const { pathname } = url;
  const method = request.method;
  try {
    if (pathname === "/api/v1/operator/login" && method === "POST") return await centralLogin(request, env);
    if (pathname === "/api/v1/operator/me" && method === "GET") return await centralMe(request, env);
    if (pathname === "/api/v1/operator/products" && method === "GET") return await operatorProductsGet(request, env, url);
    if (pathname === "/api/v1/operator/products" && method === "POST") return await operatorProductsPost(request, env);
    if (pathname === "/api/v1/operator/customers" && method === "GET") return await operatorCustomersGet(request, env, url);
    if (pathname === "/api/v1/operator/customers" && method === "POST") return await operatorCustomersPost(request, env);
    if (pathname === "/api/v1/operator/sales" && method === "GET") return await operatorSalesGet(request, env, url);
    if (pathname === "/api/v1/operator/sales" && method === "POST") return await operatorSalesPost(request, env);
    if (pathname === "/api/v1/operator/dashboard" && method === "GET") return await operatorDashboardGet(request, env);
    return null;
  } catch (cause) {
    if (cause instanceof HttpError) {
      return errorResponse(cause.message, cause.status, cause.code ? { code: cause.code } : undefined);
    }
    return errorResponse(cause instanceof Error ? cause.message : "Error interno", 500);
  }
}
