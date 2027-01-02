import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { VatRate } from "../vat";
import { manualLineFromInvoiceLine, manualLineFromProduct } from "../invoicing/invoice";
import worker, {
  type D1Database,
  type D1ExecResult,
  type D1PreparedStatement,
  type D1Result,
  type Env,
} from "../../../workers/cloudflare/src/index";

type Row = Record<string, unknown>;

function toSqlValue(value: unknown): SQLInputValue {
  if (value === undefined) {
    throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
  }
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function normalizeRow(row: unknown): Row {
  if (!row || typeof row !== "object") return {};
  return { ...(row as Record<string, unknown>) };
}

class SqliteD1Database implements D1Database {
  readonly sqlite: DatabaseSync;

  constructor(applyMigrationsUpTo = 6) {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec("PRAGMA foreign_keys = ON;");
    const migrationsDir = path.join(process.cwd(), "workers/cloudflare/migrations");
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .slice(0, applyMigrationsUpTo);
    for (const file of files) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      this.sqlite.exec(sql);
    }
  }

  prepare(query: string): D1PreparedStatement {
    const db = this.sqlite;
    const makeStmt = (values: unknown[]): D1PreparedStatement => ({
      bind: (...nextValues: unknown[]) => makeStmt(nextValues),
      first: async <T = Row>(colName?: string) => {
        const stmt = db.prepare(query);
        const bound = values.map(toSqlValue);
        const row = stmt.get(...bound);
        if (!row) return null;
        const normalized = normalizeRow(row);
        if (colName) return (normalized[colName] as T | undefined) ?? null;
        return normalized as T;
      },
      all: async <T = Row>() => {
        const stmt = db.prepare(query);
        const bound = values.map(toSqlValue);
        const rows = stmt.all(...bound).map(normalizeRow) as T[];
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      run: async <T = Row>() => {
        const stmt = db.prepare(query);
        const bound = values.map(toSqlValue);
        const info = stmt.run(...bound);
        return {
          results: [] as T[],
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      raw: async <T = unknown[]>(options?: { columnNames?: boolean }) => {
        const stmt = db.prepare(query);
        const bound = values.map(toSqlValue);
        const rows = stmt.all(...bound).map(normalizeRow);
        if (options?.columnNames && rows.length > 0) {
          return [Object.keys(rows[0]!), ...rows.map((r) => Object.values(r))] as T[];
        }
        return rows.map((r) => Object.values(r)) as T[];
      },
    });
    return makeStmt([]);
  }

  async batch<T = Row>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    this.sqlite.exec("BEGIN IMMEDIATE;");
    try {
      for (const stmt of statements) {
        results.push(await stmt.run<T>());
      }
      this.sqlite.exec("COMMIT;");
      return results;
    } catch (err) {
      try {
        this.sqlite.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }
}

function makeEnv(db: SqliteD1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: {
      fetch: async () =>
        new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    },
    ...extra,
  };
}

async function rpcCall(
  env: Env,
  cmd: string,
  args: Record<string, unknown> = {},
  token?: string,
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return worker.fetch(
    new Request("https://crm.nix-0.com/api/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ cmd, args }),
    }),
    env,
  );
}

async function rpcJson<T = unknown>(
  env: Env,
  cmd: string,
  args: Record<string, unknown> = {},
  token?: string,
  expectedStatus = 200,
): Promise<T> {
  const res = await rpcCall(env, cmd, args, token);
  const text = await res.text();
  if (res.status !== expectedStatus) {
    throw new Error(`RPC ${cmd} expected ${expectedStatus}, got ${res.status}: ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

async function loginAs(env: Env, username: string, password: string): Promise<string> {
  const body = await rpcJson<{ token: string }>(env, "login", {
    username,
    password,
    pin: password,
  });
  return body.token;
}

describe("Cloudflare Worker Gate 2 Challenger — Shard 1 (Auth/Tenants, Sales/Cash, Finance)", () => {
  it("probes client.ts RPC argument shapes across auth_companies, inventory_sales, and finance", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    // Create a client project and customer for cash/expense/invoice probes
    const customer = await rpcJson<{ id: number }>(
      env,
      "upsert_customer",
      { input: { name: "Cliente RPC", nif: "B11223344", email: "rpc@test.es" } },
      adminToken,
    );
    const clientProject = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      {
        input: {
          name: "Proyecto RPC",
          project_type: "client",
          customer_id: customer.id,
          status: "active",
        },
      },
      adminToken,
    );

    // syncProjectGrantIncome with exact ProjectGrantIncomeInput fields from types.ts/client.ts
    const grantMove = await rpcJson<{ id: number; description: string; amount_cents: number } | null>(
      env,
      "sync_project_grant_income",
      {
        input: {
          project_id: clientProject.id,
          beneficiary_company_id: 1,
          grant_id: "grant-42",
          amount_cents: 25000,
          description: "[Proyecto RPC] Subvención: CDTI",
          occurred_at: "2026-12-10",
        },
      },
      adminToken,
    );
    expect(grantMove?.amount_cents).toBe(25000);
    expect(grantMove?.description).toContain("[SUBVENCION:grant-42]");
    expect(grantMove?.description).toContain("CDTI");

    // Update same grant (idempotent update, not duplicate row)
    const updatedGrant = await rpcJson<{ id: number; amount_cents: number } | null>(
      env,
      "sync_project_grant_income",
      {
        input: {
          project_id: clientProject.id,
          beneficiary_company_id: 1,
          grant_id: "grant-42",
          amount_cents: 30000,
          description: "[Proyecto RPC] Subvención: CDTI v2",
          occurred_at: "2026-12-11",
        },
      },
      adminToken,
    );
    expect(updatedGrant?.id).toBe(grantMove?.id);
    expect(updatedGrant?.amount_cents).toBe(30000);

    // Delete grant when amount_cents === 0
    const deletedGrant = await rpcJson<null>(
      env,
      "sync_project_grant_income",
      {
        input: {
          project_id: clientProject.id,
          beneficiary_company_id: 1,
          grant_id: "grant-42",
          amount_cents: 0,
          description: "",
          occurred_at: null,
        },
      },
      adminToken,
    );
    expect(deletedGrant).toBeNull();
    expect(await rpcJson<number>(env, "get_cash_balance", {}, adminToken)).toBe(0);

    // syncCompanyFinancingIncome with exact CompanyFinancingIncomeInput fields from types.ts/client.ts
    const loanMove = await rpcJson<{ id: number; description: string; amount_cents: number } | null>(
      env,
      "sync_company_financing_income",
      {
        input: {
          source_type: "loan",
          source_id: "loan-99",
          amount_cents: 50000,
          description: "Préstamo recibido · ICO",
          occurred_at: "2026-12-05",
        },
      },
      adminToken,
    );
    expect(loanMove?.description).toContain("[FINANCIACION:loan:loan-99]");
    expect(loanMove?.description).toContain("ICO");
    expect(await rpcJson<number>(env, "get_cash_balance", {}, adminToken)).toBe(50000);

    const invMove = await rpcJson<{ id: number; description: string; amount_cents: number } | null>(
      env,
      "sync_company_financing_income",
      {
        input: {
          source_type: "investment",
          source_id: "inv-77",
          amount_cents: 100000,
          description: "Inversión recibida · Seed",
          occurred_at: "2026-12-06",
        },
      },
      adminToken,
    );
    expect(invMove?.description).toContain("[FINANCIACION:investment:inv-77]");
    expect(await rpcJson<number>(env, "get_cash_balance", {}, adminToken)).toBe(150000);

    // Remove loan with amount_cents === 0
    await rpcJson<null>(
      env,
      "sync_company_financing_income",
      {
        input: {
          source_type: "loan",
          source_id: "loan-99",
          amount_cents: 0,
          description: "",
        },
      },
      adminToken,
    );
    expect(await rpcJson<number>(env, "get_cash_balance", {}, adminToken)).toBe(100000);
  });

  it("BUG PROBE: upsert_employee treats empty-string user_id '' as user_id=0 instead of null", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    // In postgres-db.ts: `if (input.user_id)` treats "" and 0 as unset (null).
    // In auth_companies.ts: `input.user_id == null ? null : Number(input.user_id)` coerces "" -> 0 and rejects with 400.
    const empRes = await rpcCall(
      env,
      "upsert_employee",
      { input: { first_name: "Lucía", last_name: "Gómez", user_id: "" } },
      adminToken,
    );
    expect(empRes.status).toBe(200);
  });

  it("BUG PROBE: upsert_user with role=cliente and invalid project_ids persists orphan user before failing 400", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    const comp2 = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Studio Dos SL", trade_name: "Studio Dos", kind: "software_studio" } },
      adminToken,
    );
    await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);

    const badProjClient = await rpcCall(
      env,
      "upsert_user",
      {
        input: {
          username: "atomic_client",
          display_name: "Atomic Client",
          role: "cliente",
          project_ids: [99999],
        },
      },
      adminToken,
    );
    expect(badProjClient.status).toBe(400);
    const orphanCreated = db.sqlite
      .prepare("SELECT id FROM users WHERE username = 'atomic_client'")
      .get();
    expect(orphanCreated).toBeUndefined();
  });

  it("BUG PROBE: finance RPCs honor stale session.active_company_id after user membership in company 1 is revoked", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    const comp2 = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Studio Dos SL", trade_name: "Studio Dos", kind: "software_studio" } },
      adminToken,
    );

    await rpcJson(
      env,
      "issue_invoice",
      {
        input: {
          kind: "simplified",
          lines: [{ description: "Secret Co1 Invoice", quantity: 1, unit_price_cents: 1000, vat_rate: 21 }],
        },
      },
      adminToken,
    );

    const staff = await rpcJson<{ user: { id: number }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "revoked_staff",
          display_name: "Revoked Staff",
          role: "cajero",
          company_ids: [1, comp2.id],
        },
      },
      adminToken,
    );
    await rpcJson(
      env,
      "complete_forced_password_change",
      { current_password: staff.temporary_password, new_password: "Password123!" },
      await loginAs(env, "revoked_staff", staff.temporary_password),
    );
    const staffToken = await loginAs(env, "revoked_staff", "Password123!");
    expect((await rpcJson<{ id: number }>(env, "get_active_company", {}, staffToken)).id).toBe(1);

    // Admin removes revoked_staff from company 1 -> only comp2 remains
    await rpcJson(
      env,
      "upsert_user",
      {
        input: {
          id: staff.user.id,
          username: "revoked_staff",
          display_name: "Revoked Staff",
          role: "cajero",
          company_ids: [comp2.id],
        },
      },
      adminToken,
    );

    // inventory_sales re-checks requireActiveCompany and switches to comp2, whereas finance.ts trusts stale ctx.companyId=1!
    const staffInvoices = await rpcJson<Array<{ company_id: number }>>(
      env,
      "list_invoices",
      {},
      staffToken,
    );
    expect(staffInvoices).toEqual([]);
  });

  it("probes auth/tenant boundaries: upsert_user company_ids, cliente role guard, zero-company login, and group summaries", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    // Create company 2 (software_studio) and company 3 (generic)
    const comp2 = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Studio Dos SL", trade_name: "Studio Dos", kind: "software_studio" } },
      adminToken,
    );
    const comp3 = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Tienda Tres SL", trade_name: "Tienda Tres", kind: "generic" } },
      adminToken,
    );

    // cliente role on non-software_studio company (comp 1 is generic) -> 400
    const badClientRole = await rpcCall(
      env,
      "upsert_user",
      {
        input: {
          username: "bad_client",
          display_name: "Bad Client",
          role: "cliente",
          project_ids: [1],
        },
      },
      adminToken,
    );
    expect(badClientRole.status).toBe(400);

    // Switch to software_studio (comp2) and create a client project
    await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);
    const studioProj = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      { input: { name: "App Portal", project_type: "client", status: "active" } },
      adminToken,
    );

    // Create multi-company cajero user in [1, comp2.id, comp3.id]
    const staff = await rpcJson<{ user: { id: number; company_ids?: number[] }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "staff_multi",
          display_name: "Staff Multi",
          role: "cajero",
          company_ids: [1, comp2.id, comp3.id],
        },
      },
      adminToken,
    );
    expect(staff.user.company_ids).toEqual([1, comp2.id, comp3.id]);

    // Update without company_ids preserves memberships across all 3 companies
    await rpcJson(
      env,
      "upsert_user",
      {
        input: {
          id: staff.user.id,
          username: "staff_multi",
          display_name: "Staff Multi Updated",
          role: "cajero",
        },
      },
      adminToken,
    );
    const membershipsAfterOmit = db.sqlite
      .prepare("SELECT company_id FROM company_members WHERE user_id = ? ORDER BY company_id")
      .all(staff.user.id)
      .map((r) => Number((r as Row).company_id));
    expect(membershipsAfterOmit).toEqual([1, comp2.id, comp3.id]);

    // Update WITH company_ids removes comp3.id when omitted from explicit list
    await rpcJson(
      env,
      "upsert_user",
      {
        input: {
          id: staff.user.id,
          username: "staff_multi",
          display_name: "Staff Multi Updated",
          role: "cajero",
          company_ids: [1, comp2.id],
        },
      },
      adminToken,
    );
    const membershipsAfterExplicit = db.sqlite
      .prepare("SELECT company_id FROM company_members WHERE user_id = ? ORDER BY company_id")
      .all(staff.user.id)
      .map((r) => Number((r as Row).company_id));
    expect(membershipsAfterExplicit).toEqual([1, comp2.id]);

    // Cannot demote or deactivate the sole active admin in company 1
    await rpcJson(env, "set_active_company", { company_id: 1 }, adminToken);
    const demoteLastAdmin = await rpcCall(
      env,
      "upsert_user",
      {
        input: {
          id: 1,
          username: "admin",
          display_name: "Administrador",
          role: "cajero",
          active: true,
        },
      },
      adminToken,
    );
    expect(demoteLastAdmin.status).toBe(400);

    // Zero-company login + session_me + set_active_company
    const cajeroPinHash = (
      db.sqlite.prepare("SELECT pin_hash FROM users WHERE username = 'cajero'").get() as Row
    ).pin_hash as string;
    db.sqlite
      .prepare(
        "INSERT INTO users (username, display_name, role, pin_hash, active, must_change_password) VALUES ('zero_co', 'Zero Co', 'cajero', ?, 1, 0)",
      )
      .run(cajeroPinHash);

    const zeroLogin = await rpcJson<{
      token: string;
      active_company_id: number | null;
      companies: unknown[];
      user: { company_ids?: number[] };
    }>(env, "login", { username: "zero_co", password: "0000" });
    expect(zeroLogin.active_company_id).toBeNull();
    expect(zeroLogin.companies).toEqual([]);
    expect(zeroLogin.user.company_ids).toEqual([]);

    const zeroMe = await rpcJson<{ username: string; company_ids?: number[] }>(
      env,
      "session_me",
      {},
      zeroLogin.token,
    );
    expect(zeroMe.username).toBe("zero_co");
    expect(zeroMe.company_ids).toEqual([]);

    const zeroSwitch = await rpcCall(env, "set_active_company", { company_id: 1 }, zeroLogin.token);
    expect(zeroSwitch.status).toBe(403);

    // Valid cliente user on studioProj (must switch back to comp2 first)
    await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);
    const validClient = await rpcJson<{ user: { id: number; project_ids?: number[] } }>(
      env,
      "upsert_user",
      {
        input: {
          username: "valid_client",
          display_name: "Valid Client",
          role: "cliente",
          project_ids: [studioProj.id],
        },
      },
      adminToken,
    );
    expect(validClient.user.project_ids).toEqual([studioProj.id]);

    // group_financial_summary aggregates issued invoices, received expenses, payments & cash across companies
    await rpcJson(
      env,
      "issue_invoice",
      {
        input: {
          kind: "simplified",
          lines: [{ description: "Studio Dev", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
        },
      },
      adminToken,
    );
    const groupSummary = await rpcJson<
      Array<{ company_id: number; issued_total_cents: number; issued_pending_cents: number }>
    >(env, "group_financial_summary", {}, adminToken);
    const comp2Summary = groupSummary.find((g) => g.company_id === comp2.id)!;
    expect(comp2Summary.issued_total_cents).toBe(12100);
    expect(comp2Summary.issued_pending_cents).toBe(12100);
  });

  it("probes sales partial returns, rounding remainders, cancel_sale double-cancel, vat_summary & dashboard_stats", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    // Two products with different VAT rates (10% and 21%)
    const prod10 = await rpcJson<{ id: number }>(
      env,
      "upsert_product",
      {
        input: {
          sku: "V10-1",
          name: "Café 10%",
          stock: 20,
          min_stock: 1,
          cost_cents: 300,
          price_cents: 1000,
          vat_rate: 10,
          publication_status: "published",
          sales_policy: "own_stock",
          active: true,
        },
      },
      token,
    );
    const prod21 = await rpcJson<{ id: number }>(
      env,
      "upsert_product",
      {
        input: {
          sku: "V21-1",
          name: "Gadget 21%",
          stock: 20,
          min_stock: 1,
          cost_cents: 500,
          price_cents: 1000,
          vat_rate: 21,
          publication_status: "published",
          sales_policy: "own_stock",
          active: true,
        },
      },
      token,
    );

    // Sale with 3 units of prod10 (discount 100 cents -> 2900 total, non-divisible by 3) + 2 units of prod21 (2000 total)
    const sale = await rpcJson<{
      id: number;
      total_cents: number;
      lines: Array<{ id: number; product_id: number; qty: number; line_total_cents: number }>;
    }>(
      env,
      "create_sale",
      {
        lines: [
          { product_id: prod10.id, qty: 3, discount_cents: 100 },
          { product_id: prod21.id, qty: 2 },
        ],
      },
      token,
    );
    expect(sale.total_cents).toBe(4900);

    const line10 = sale.lines.find((l) => l.product_id === prod10.id)!;
    const line21 = sale.lines.find((l) => l.product_id === prod21.id)!;

    // Duplicate line_id in return_sale_lines must fail
    const dupReturn = await rpcCall(
      env,
      "return_sale_lines",
      {
        id: sale.id,
        lines: [
          { line_id: line10.id, qty: 1 },
          { line_id: line10.id, qty: 1 },
        ],
      },
      token,
    );
    expect(dupReturn.status).toBe(400);

    // Over-return must fail
    const overReturn = await rpcCall(
      env,
      "return_sale_lines",
      { id: sale.id, lines: [{ line_id: line10.id, qty: 4 }] },
      token,
    );
    expect(overReturn.status).toBe(409);

    // Partial return 1 of 3 on line10 -> floor(2900/3)=966 refunded; 1934 remaining
    const ret1 = await rpcJson<{ status: string; refunded_cents: number }>(
      env,
      "return_sale_lines",
      { id: sale.id, lines: [{ line_id: line10.id, qty: 1 }] },
      token,
    );
    expect(ret1.status).toBe("partially_returned");
    expect(ret1.refunded_cents).toBe(966);

    // Second partial return 1 of remaining 2 on line10 -> another 966 refunded (total 1932)
    const ret2 = await rpcJson<{ status: string; refunded_cents: number }>(
      env,
      "return_sale_lines",
      { id: sale.id, lines: [{ line_id: line10.id, qty: 1 }] },
      token,
    );
    expect(ret2.status).toBe("partially_returned");
    expect(ret2.refunded_cents).toBe(1932);

    // vat_summary must match remainingLineAmounts for both VAT 10% (968) and VAT 21% (2000)
    const vat = await rpcJson<{
      total_cents: number;
      base_cents: number;
      vat_cents: number;
      buckets: Array<{ vat_rate: number; total_cents: number; base_cents: number; vat_cents: number }>;
    }>(env, "vat_summary", { from: "2020-01-01", to: "2099-12-31" }, token);
    expect(vat.total_cents).toBe(2968);
    expect(vat.buckets.find((b) => b.vat_rate === 10)?.total_cents).toBe(968);
    expect(vat.buckets.find((b) => b.vat_rate === 21)?.total_cents).toBe(2000);

    // Create a yesterday sale directly to verify sales_yesterday_cents in dashboard_stats
    await rpcJson(
      env,
      "create_sale",
      { lines: [{ product_id: prod21.id, qty: 1 }] },
      token,
    );
    db.sqlite
      .prepare("UPDATE sales SET sold_at = datetime('now', '-1 day') WHERE id = 2")
      .run();

    const stats = await rpcJson<{
      sales_today_cents: number;
      sales_yesterday_cents: number;
      sales_month_cents: number;
      cash_balance_cents: number;
    }>(env, "dashboard_stats", {}, token);
    expect(stats.sales_today_cents).toBe(2968);
    expect(stats.sales_yesterday_cents).toBe(1000);
    expect(stats.cash_balance_cents).toBe(3968);

    // cancel_sale refunds remaining 1 unit of line10 (968 remainder!) + 2 units of line21 (2000)
    const cancelled = await rpcJson<{ status: string; refunded_cents: number }>(
      env,
      "cancel_sale",
      { id: sale.id },
      token,
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.refunded_cents).toBe(4900);

    // Double-cancel must fail with 409 (no duplicate refund)
    const doubleCancel = await rpcCall(env, "cancel_sale", { id: sale.id }, token);
    expect(doubleCancel.status).toBe(409);

    // Stock restored for sale 1 (prod10 back to 20, prod21 was 20 - 2 - 1 + 2 = 19)
    const prods = await rpcJson<Array<{ id: number; stock: number }>>(
      env,
      "list_products",
      { active_only: false },
      token,
    );
    expect(prods.find((p) => p.id === prod10.id)?.stock).toBe(20);
    expect(prods.find((p) => p.id === prod21.id)?.stock).toBe(19);
    expect(await rpcJson<number>(env, "get_cash_balance", {}, token)).toBe(1000);
    expect(line21.qty).toBe(2);
  });

  it("probes budget -> invoice -> reopen_invoiced_budget guards (payment & rectifying) -> cancel_invoice -> Verifactu chain", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    await rpcJson(
      env,
      "upsert_fiscal_profile",
      {
        input: {
          regime: "general",
          period: "quarterly",
          entity_type: "sociedad",
          verifactu_mode: "test",
          verifactu_producer_nif: "B12345678",
          verifactu_producer_name: "Hexa SL",
          profile_completed: true,
          tax_setup: { vat_registered: true, vat_activity: "standard", corporate_tax: true },
        },
      },
      token,
    );
    const customer = await rpcJson<{ id: number }>(
      env,
      "upsert_customer",
      { input: { name: "Acme", nif: "B99887766", email: "a@acme.es" } },
      token,
    );

    // Budget with line discount + global discount + IRPF
    const b1 = await rpcJson<{
      id: number;
      base_cents: number;
      vat_cents: number;
      irpf_cents: number;
      total_cents: number;
    }>(
      env,
      "upsert_budget",
      {
        input: {
          customer_id: customer.id,
          project_explanation: "Proyecto A",
          lines: [
            {
              description: "Desarrollo",
              quantity: 1,
              unit_price_cents: 10000,
              discount_type: "percent",
              discount_value: 10,
              vat_rate: 21,
            },
          ],
          global_discount_type: "amount",
          global_discount_value: 10,
          irpf_rate: 15,
        },
      },
      token,
    );
    // 10000 - 10% = 9000; - 10 EUR = 8000; VAT 21% = 1680; IRPF 15% = 1200; total = 8480
    expect(b1.base_cents).toBe(8000);
    expect(b1.vat_cents).toBe(1680);
    expect(b1.irpf_cents).toBe(1200);
    expect(b1.total_cents).toBe(8480);

    // Cannot convert draft budget
    const convertDraft = await rpcCall(env, "convert_budget_to_invoice", { id: b1.id }, token);
    expect(convertDraft.status).toBe(409);

    // Invalid state transition rejected
    await rpcJson(env, "update_budget_status", { id: b1.id, status: "sent" }, token);
    const backToDraft = await rpcCall(
      env,
      "update_budget_status",
      { id: b1.id, status: "draft" },
      token,
    );
    expect(backToDraft.status).toBe(409);

    await rpcJson(env, "update_budget_status", { id: b1.id, status: "accepted" }, token);
    // Cannot delete non-draft budget
    expect((await rpcCall(env, "delete_budget", { id: b1.id }, token)).status).toBe(409);

    // Convert b1 -> invoice 1, add payment -> reopen_invoiced_budget MUST fail 409
    const conv1 = await rpcJson<{ budget: { id: number }; invoice: { id: number; total_cents: number } }>(
      env,
      "convert_budget_to_invoice",
      { id: b1.id },
      token,
    );
    expect(conv1.invoice.total_cents).toBe(8480);
    await rpcJson(
      env,
      "add_invoice_payment",
      { input: { invoice_id: conv1.invoice.id, amount_cents: 1000, method: "bank_transfer" } },
      token,
    );
    const reopenWithPayment = await rpcCall(env, "reopen_invoiced_budget", { id: b1.id }, token);
    expect(reopenWithPayment.status).toBe(409);

    // Budget 2 -> convert -> issue rectifying invoice -> reopen_invoiced_budget MUST fail 409
    const b2 = await rpcJson<{ id: number }>(
      env,
      "upsert_budget",
      {
        input: {
          customer_id: customer.id,
          project_explanation: "Proyecto B",
          lines: [{ description: "Diseño", quantity: 1, unit_price_cents: 5000, vat_rate: 21 }],
        },
      },
      token,
    );
    await rpcJson(env, "update_budget_status", { id: b2.id, status: "accepted" }, token);
    const conv2 = await rpcJson<{ invoice: { id: number } }>(
      env,
      "convert_budget_to_invoice",
      { id: b2.id },
      token,
    );
    await rpcJson(
      env,
      "issue_invoice",
      { input: { rectifies_invoice_id: conv2.invoice.id, notes: "Abono total" } },
      token,
    );
    const reopenWithRectifying = await rpcCall(env, "reopen_invoiced_budget", { id: b2.id }, token);
    expect(reopenWithRectifying.status).toBe(409);

    // Budget 3 -> convert -> reopen without payment/rectifying -> succeeds -> re-accept -> convert -> cancel_invoice twice
    const b3 = await rpcJson<{ id: number }>(
      env,
      "upsert_budget",
      {
        input: {
          customer_id: customer.id,
          project_explanation: "Proyecto C",
          lines: [{ description: "QA", quantity: 1, unit_price_cents: 2000, vat_rate: 21 }],
        },
      },
      token,
    );
    await rpcJson(env, "update_budget_status", { id: b3.id, status: "accepted" }, token);
    const conv3a = await rpcJson<{ invoice: { id: number } }>(
      env,
      "convert_budget_to_invoice",
      { id: b3.id },
      token,
    );
    const reopened3 = await rpcJson<{ status: string; invoice_id: number | null }>(
      env,
      "reopen_invoiced_budget",
      { id: b3.id },
      token,
    );
    expect(reopened3.status).toBe("sent");
    expect(reopened3.invoice_id).toBeNull();

    // Re-accept and re-convert, then cancel_invoice twice (second cancel must not emit duplicate Verifactu anulacion)
    await rpcJson(env, "update_budget_status", { id: b3.id, status: "accepted" }, token);
    const conv3b = await rpcJson<{ invoice: { id: number } }>(
      env,
      "convert_budget_to_invoice",
      { id: b3.id },
      token,
    );
    const cancelled1 = await rpcJson<{ status: string }>(
      env,
      "cancel_invoice",
      { id: conv3b.invoice.id },
      token,
    );
    expect(cancelled1.status).toBe("cancelled");
    const countBeforeSecondCancel = (
      await rpcJson<unknown[]>(env, "list_verifactu_records", {}, token)
    ).length;
    await rpcJson(env, "cancel_invoice", { id: conv3b.invoice.id }, token);
    const countAfterSecondCancel = (
      await rpcJson<unknown[]>(env, "list_verifactu_records", {}, token)
    ).length;
    expect(countAfterSecondCancel).toBe(countBeforeSecondCancel);

    // Budget 3 was also reopened to 'sent' by cancel_invoice
    const b3AfterCancel = await rpcJson<{ status: string; invoice_id: number | null }>(
      env,
      "get_budget",
      { id: b3.id },
      token,
    );
    expect(b3AfterCancel.status).toBe("sent");
    expect(b3AfterCancel.invoice_id).toBeNull();

    // Verifactu chain must remain completely valid across all alta, R1 rectifying, and anulacion records
    expect(
      await rpcJson<{ ok: boolean; error?: string }>(env, "verify_verifactu_chain", {}, token),
    ).toEqual({ ok: true });
  });

  it("probes expense double-approve idempotency, overpay rejection on expenses & invoices, and model303_draft", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    const exp = await rpcJson<{ id: number; status: string }>(
      env,
      "upsert_expense_document",
      {
        input: {
          title: "Servidor Dedicado",
          supplier_name: "Host SL",
          issued_at: "2026-12-05",
          base_cents: 10000,
          vat_rate: 21,
          vat_cents: 2100,
          withholding_cents: 500,
          total_cents: 11600,
        },
      },
      token,
    );

    // Approve twice -> only 1 cash_movement inserted
    await rpcJson(env, "approve_expense_document", { id: exp.id }, token);
    await rpcJson(env, "approve_expense_document", { id: exp.id }, token);
    const cashAfterDoubleApprove = await rpcJson<unknown[]>(env, "list_cash_movements", {}, token);
    expect(cashAfterDoubleApprove).toHaveLength(1);

    // Rejected expense cannot be approved or paid
    const rejectedExp = await rpcJson<{ id: number }>(
      env,
      "upsert_expense_document",
      {
        input: {
          title: "Ticket rechazado",
          status: "rejected",
          issued_at: "2026-12-05",
          base_cents: 1000,
          vat_rate: 21,
          vat_cents: 210,
          total_cents: 1210,
        },
      },
      token,
    );
    expect((await rpcCall(env, "approve_expense_document", { id: rejectedExp.id }, token)).status).toBe(409);
    expect(
      (
        await rpcCall(
          env,
          "add_expense_payment",
          { input: { expense_id: rejectedExp.id, amount_cents: 100 } },
          token,
        )
      ).status,
    ).toBe(409);

    // Partial expense payment + overpay rejection + final payment
    await rpcJson(
      env,
      "add_expense_payment",
      { input: { expense_id: exp.id, amount_cents: 5000, method: "bank_transfer" } },
      token,
    );
    const expOverpay = await rpcCall(
      env,
      "add_expense_payment",
      { input: { expense_id: exp.id, amount_cents: 6601, method: "bank_transfer" } },
      token,
    );
    expect(expOverpay.status).toBe(409);
    await rpcJson(
      env,
      "add_expense_payment",
      { input: { expense_id: exp.id, amount_cents: 6600, method: "bank_transfer" } },
      token,
    );
    const paidExp = (
      await rpcJson<Array<{ id: number; status: string; payment_status: string; paid_cents: number }>>(
        env,
        "list_expense_documents",
        {},
        token,
      )
    ).find((e) => e.id === exp.id)!;
    expect(paidExp.status).toBe("paid");
    expect(paidExp.payment_status).toBe("paid");
    expect(paidExp.paid_cents).toBe(11600);

    // Invoice payment: draft rejected, overpay rejected, exact payment succeeds
    const draftInv = await rpcJson<{ id: number }>(
      env,
      "issue_invoice",
      {
        input: {
          status: "draft",
          kind: "simplified",
          lines: [{ description: "Servicio", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
        },
      },
      token,
    );
    expect(
      (
        await rpcCall(
          env,
          "add_invoice_payment",
          { input: { invoice_id: draftInv.id, amount_cents: 100 } },
          token,
        )
      ).status,
    ).toBe(409);

    const issuedInv = await rpcJson<{ id: number; total_cents: number }>(
      env,
      "issue_invoice",
      {
        input: {
          draft_id: draftInv.id,
          status: "issued",
          kind: "simplified",
          lines: [{ description: "Servicio", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
        },
      },
      token,
    );
    await rpcJson(
      env,
      "add_invoice_payment",
      { input: { invoice_id: issuedInv.id, amount_cents: 2100 } },
      token,
    );
    expect(
      (
        await rpcCall(
          env,
          "add_invoice_payment",
          { input: { invoice_id: issuedInv.id, amount_cents: 10001 } },
          token,
        )
      ).status,
    ).toBe(409);
    await rpcJson(
      env,
      "add_invoice_payment",
      { input: { invoice_id: issuedInv.id, amount_cents: 10000 } },
      token,
    );

    // Model 303 draft excludes rejected & non-deductible expenses, includes deductible exp & net sales
    await rpcJson(
      env,
      "upsert_expense_document",
      {
        input: {
          title: "No deducible",
          deductible: false,
          issued_at: "2026-12-05",
          base_cents: 5000,
          vat_rate: 21,
          vat_cents: 1050,
          total_cents: 6050,
        },
      },
      token,
    );
    const prod = await rpcJson<{ id: number }>(
      env,
      "upsert_product",
      {
        input: {
          sku: "M303-1",
          name: "Item 21",
          stock: 10,
          min_stock: 1,
          cost_cents: 100,
          price_cents: 1210,
          vat_rate: 21,
          publication_status: "published",
          sales_policy: "own_stock",
          active: true,
        },
      },
      token,
    );
    const sale = await rpcJson<{ id: number; lines: Array<{ id: number }> }>(
      env,
      "create_sale",
      { lines: [{ product_id: prod.id, qty: 2 }] },
      token,
    );
    db.sqlite
      .prepare("UPDATE sales SET sold_at = '2026-12-10 12:00:00' WHERE id = ?")
      .run(sale.id);
    await rpcJson(
      env,
      "return_sale_lines",
      { id: sale.id, lines: [{ line_id: sale.lines[0]!.id, qty: 1 }] },
      token,
    );

    const m303 = await rpcJson<{
      output_base_cents: number;
      output_vat_cents: number;
      input_base_cents: number;
      input_vat_cents: number;
      net_vat_cents: number;
      withholding_cents: number;
    }>(env, "model303_draft", { from: "2026-12-01", to: "2026-12-31" }, token);
    expect(m303.output_base_cents).toBe(1000);
    expect(m303.output_vat_cents).toBe(210);
    expect(m303.input_base_cents).toBe(10000);
    expect(m303.input_vat_cents).toBe(2100);
    expect(m303.net_vat_cents).toBe(210 - 2100);
    expect(m303.withholding_cents).toBe(500);
  });

  it("probes create_cash_movement on own vs client projects and get_cash_balance mixed income/expense/adjustment", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    const customer = await rpcJson<{ id: number }>(
      env,
      "upsert_customer",
      { input: { name: "Cliente Caja", nif: "B55555555", email: "c@caja.es" } },
      token,
    );
    const ownProj = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      { input: { name: "Propio", project_type: "own", status: "active" } },
      token,
    );
    const clientProj = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      {
        input: {
          name: "Cliente",
          project_type: "client",
          customer_id: customer.id,
          status: "active",
        },
      },
      token,
    );

    // Own project rejected
    expect(
      (
        await rpcCall(
          env,
          "create_cash_movement",
          {
            input: {
              kind: "income",
              amount_cents: 1000,
              category: "proyecto",
              description: "Propio",
              project_id: ownProj.id,
            },
          },
          token,
        )
      ).status,
    ).toBe(400);

    // Client project accepted and persisted
    const clientCash = await rpcJson<{ id: number; project_id: number | null; amount_cents: number }>(
      env,
      "create_cash_movement",
      {
        input: {
          kind: "income",
          amount_cents: 5000,
          category: "hito",
          description: "Anticipo",
          project_id: clientProj.id,
        },
      },
      token,
    );
    expect(clientCash.project_id).toBe(clientProj.id);

    await rpcJson(
      env,
      "create_cash_movement",
      { input: { kind: "expense", amount_cents: 1200, category: "otros", description: "Material" } },
      token,
    );
    await rpcJson(
      env,
      "create_cash_movement",
      { input: { kind: "adjustment", amount_cents: 300, category: "ajuste", description: "Arqueo" } },
      token,
    );

    expect(await rpcJson<number>(env, "get_cash_balance", {}, token)).toBe(4100);
  });

  it("probes restore_backup object validation, local-store import, fiscal profile guards & billing_by_company", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    // SII requires monthly period; Verifactu requires producer NIF
    expect(
      (
        await rpcCall(
          env,
          "upsert_fiscal_profile",
          { input: { period: "quarterly", sii_enabled: true } },
          token,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await rpcCall(
          env,
          "upsert_fiscal_profile",
          { input: { verifactu_mode: "test", verifactu_producer_nif: "" } },
          token,
        )
      ).status,
    ).toBe(400);

    // export_backup returns object with backend: "d1"; passing that object to restore_backup must hit the safety guard (400)
    const exported = await rpcJson<{
      format: string;
      version: number;
      created_at: string;
      checksum: string;
      payload: { backend: string };
    }>(env, "export_backup", {}, token);
    expect(exported.payload.backend).toBe("d1");
    const rejectObjRes = await rpcCall(env, "restore_backup", { raw: exported }, token);
    expect(rejectObjRes.status).toBe(400);
    const rejectObjJson = (await rejectObjRes.json()) as { error: string };
    expect(rejectObjJson.error).toContain("Restauración completa");

    // Local-store backup envelope with valid SHA-256 checksum imports cleanly into active company
    const localPayload = {
      backend: "local",
      customers: [{ id: 10, name: "Cliente Local", email: "loc@test.es", nif: "B00000001" }],
      products: [
        {
          id: 20,
          sku: "LOC-1",
          name: "Prod Local",
          stock: 5,
          min_stock: 1,
          cost_cents: 100,
          price_cents: 500,
          vat_rate: 21,
        },
      ],
      sales: [
        {
          id: 30,
          customer_id: 10,
          number: "V2026-LOC-1",
          subtotal_cents: 413,
          vat_cents: 87,
          total_cents: 500,
          status: "completed",
        },
      ],
      saleLines: [
        {
          sale_id: 30,
          product_id: 20,
          qty: 1,
          unit_price_cents: 500,
          vat_rate: 21,
          line_base_cents: 413,
          line_vat_cents: 87,
          line_total_cents: 500,
        },
      ],
      cash: [{ kind: "income", amount_cents: 500, category: "ventas", description: "Importado" }],
    };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(localPayload)),
    );
    const checksum = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const restored = await rpcJson<{ imported: Record<string, number> }>(
      env,
      "restore_backup",
      {
        raw: {
          format: "hexa-crm-backup",
          version: 1,
          created_at: new Date().toISOString(),
          checksum,
          payload: localPayload,
        },
      },
      token,
    );
    expect(restored.imported.customers).toBe(1);
    expect(restored.imported.products).toBe(1);
    expect(restored.imported.sales).toBe(1);
    expect(restored.imported.sale_lines).toBe(1);
    expect(restored.imported.cash).toBe(1);

    const billing = await rpcJson<Array<{ company_id: number; total_cents: number; sales_count: number }>>(
      env,
      "billing_by_company",
      {},
      token,
    );
    expect(billing[0]?.sales_count).toBe(1);
    expect(billing[0]?.total_cents).toBe(500);
  });

  it("verifies post-fix edge behaviors: sync_project_grant_income null task_company_id, reset_demo -> create_inventory_movement, and upsert_user update atomicity", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db, { ALLOW_DEMO_RESET: "1" });
    const token = await loginAs(env, "admin", "1234");

    // 1. sync_project_grant_income on own project (task_company_id = null):
    //    beneficiary_company_id = 0 must return 400 (not match Number(null) === 0!)
    const ownProj = await rpcJson<{ id: number; task_company_id: number | null }>(
      env,
      "upsert_work_project",
      { input: { name: "Propio Sin TaskCo", project_type: "own", status: "active" } },
      token,
    );
    db.sqlite.prepare("UPDATE work_projects SET task_company_id = NULL WHERE id = ?").run(ownProj.id);
    const zeroBeneficiary = await rpcCall(
      env,
      "sync_project_grant_income",
      {
        input: {
          project_id: ownProj.id,
          beneficiary_company_id: 0,
          grant_id: "g-zero",
          amount_cents: 1000,
          description: "Invalid beneficiary",
        },
      },
      token,
    );
    expect(zeroBeneficiary.status).toBe(400);

    // 2. reset_demo seeds stock_balances so create_inventory_movement('out') works immediately
    await rpcJson(env, "reset_demo", {}, token);
    const prodsAfterReset = await rpcJson<Array<{ id: number; sku: string; stock: number }>>(
      env,
      "list_products",
      { active_only: false },
      token,
    );
    const caf = prodsAfterReset.find((p) => p.sku === "CAF-001")!;
    expect(caf.stock).toBe(40);
    const outMove = await rpcJson<{ id: number; quantity: number }>(
      env,
      "create_inventory_movement",
      {
        input: {
          product_id: caf.id,
          movement_type: "out",
          quantity: 5,
          reason: "test_post_reset",
        },
      },
      token,
    );
    expect(outMove.quantity).toBe(5);
    const prodsAfterMove = await rpcJson<Array<{ id: number; stock: number }>>(
      env,
      "list_products",
      { active_only: false },
      token,
    );
    expect(prodsAfterMove.find((p) => p.id === caf.id)?.stock).toBe(35);

    // 3. upsert_user update with role=cliente and [validProj, 99999] fails 400 AND preserves existing project_client_access
    const studio = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Studio Atom SL", trade_name: "Studio Atom", kind: "software_studio" } },
      token,
    );
    await rpcJson(env, "set_active_company", { company_id: studio.id }, token);
    const proj = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      { input: { name: "Portal Atom", project_type: "client", status: "active" } },
      token,
    );
    const client = await rpcJson<{ user: { id: number; project_ids?: number[] } }>(
      env,
      "upsert_user",
      {
        input: {
          username: "atom_edit_client",
          display_name: "Atom Edit",
          role: "cliente",
          project_ids: [proj.id],
        },
      },
      token,
    );
    const badUpdate = await rpcCall(
      env,
      "upsert_user",
      {
        input: {
          id: client.user.id,
          username: "atom_edit_client",
          display_name: "Should Rollback",
          role: "cliente",
          project_ids: [proj.id, 99999],
        },
      },
      token,
    );
    expect(badUpdate.status).toBe(400);
    const accessRows = db.sqlite
      .prepare("SELECT project_id FROM project_client_access WHERE user_id = ?")
      .all(client.user.id)
      .map((r) => Number((r as Row).project_id));
    expect(accessRows).toEqual([proj.id]);
    const userRow = db.sqlite
      .prepare("SELECT display_name FROM users WHERE id = ?")
      .get(client.user.id) as Row;
    expect(userRow.display_name).toBe("Atom Edit");
  });

  it("desglosa PVP de catálogo en D1 para factura manual y conserva base al reabrir borrador (#119)", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    const prod = await rpcJson<{ id: number; name: string; price_cents: number; vat_rate: VatRate }>(
      env,
      "upsert_product",
      {
        input: {
          sku: "CAT-D1-121",
          name: "Producto PVP 121 D1",
          stock: 5,
          min_stock: 1,
          cost_cents: 5000,
          price_cents: 12100,
          vat_rate: 21,
          publication_status: "published",
          sales_policy: "own_stock",
          active: true,
        },
      },
      token,
    );

    const catalogLine = manualLineFromProduct(prod);
    const draft = await rpcJson<{
      id: number;
      base_cents: number;
      vat_cents: number;
      total_cents: number;
      lines: Array<{ description: string; quantity: number; unit_price_cents: number; vat_rate: VatRate }>;
    }>(
      env,
      "issue_invoice",
      {
        input: {
          status: "draft",
          kind: "simplified",
          lines: [
            {
              description: catalogLine.description,
              quantity: Number(catalogLine.quantity),
              unit_price_cents: Math.round(Number(catalogLine.unit_price) * 100),
              vat_rate: 21,
            },
          ],
        },
      },
      token,
    );
    expect(draft.base_cents).toBe(10000);
    expect(draft.vat_cents).toBe(2100);
    expect(draft.total_cents).toBe(12100);

    const reopened = manualLineFromInvoiceLine(draft.lines[0]);
    const issued = await rpcJson<{ base_cents: number; vat_cents: number; total_cents: number }>(
      env,
      "issue_invoice",
      {
        input: {
          draft_id: draft.id,
          status: "issued",
          kind: "simplified",
          lines: [
            {
              description: reopened.description,
              quantity: Number(reopened.quantity),
              unit_price_cents: Math.round(Number(reopened.unit_price) * 100),
              vat_rate: 21,
            },
            { description: "Servicio personalizado", quantity: 1, unit_price_cents: 10000, vat_rate: 21 },
          ],
        },
      },
      token,
    );
    expect(issued.base_cents).toBe(20000);
    expect(issued.vat_cents).toBe(4200);
    expect(issued.total_cents).toBe(24200);
  });
});
