import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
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

async function loginAs(env: Env, username: string, pinOrPassword: string): Promise<string> {
  const body = await rpcJson<{ token: string }>(env, "login", {
    username,
    pin: pinOrPassword,
  });
  return body.token;
}

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("Cloudflare Worker v0.5.0 full RPC & HTTP parity", () => {
  it("dispatches all 111 RPC commands from src/routes/api/rpc/+server.ts without HTTP 501", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db, {
      HEXA_MASTER_ENCRYPTION_KEY: "test-master-key",
    });
    const adminToken = await loginAs(env, "admin", "1234");

    const serverSrc = readFileSync(
      path.join(process.cwd(), "src/routes/api/rpc/+server.ts"),
      "utf8",
    );
    const serverCommands = [...serverSrc.matchAll(/case\s+"([^"]+)":/g)].map((m) => m[1]);
    expect(serverCommands).toHaveLength(111);

    const notImplemented: string[] = [];
    for (const cmd of serverCommands) {
      // Skip logout until the end or pass empty token so admin session stays alive
      const useToken = cmd === "logout" ? undefined : adminToken;
      const res = await rpcCall(env, cmd, {}, useToken);
      const bodyText = await res.text();
      if (res.status === 501 || bodyText.includes("Comando no disponible todavía en Cloudflare")) {
        notImplemented.push(`${cmd} (${res.status}: ${bodyText})`);
      }
    }
    expect(notImplemented).toEqual([]);
  });

  it("enforces migration 0001..0005 -> 0006 upgrade preservation with zero FK violations", () => {
    const db = new SqliteD1Database(5);
    // Seed rows across tables rebuilt/modified in 0006
    db.sqlite
      .prepare(
        "INSERT INTO customers (company_id, name, email, phone, nif, notes) VALUES (1, 'Cliente Prev', 'prev@test', '600', '12345678Z', '')",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO products (company_id, sku, name, stock, price_cents, vat_rate) VALUES (1, 'PREV-1', 'Prev Prod', 10, 1000, 21)",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, active_company_id, expires_at) VALUES ('hash_prev', 1, 1, '2099-01-01T00:00:00Z')",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO openai_oauth_states (state, user_id, company_id, code_verifier, nonce, redirect_uri, client_id, expires_at) VALUES ('st_1', 1, 1, 'v', 'n', 'https://x/cb', 'cid', '2099-01-01T00:00:00Z')",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO openai_oauth_connections (user_id, client_id, token_ciphertext, expires_at) VALUES (1, 'cid', 'v1.cipher', 9999999999999)",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO inventory_movements (company_id, product_id, movement_type, reason_code, qty, cost_cents, actor_id) VALUES (1, 1, 'in', 'init', 10, 500, 1)",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO sales (company_id, customer_id, number, subtotal_cents, vat_cents, total_cents) VALUES (1, 1, 'V2026-00001', 826, 174, 1000)",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO sale_lines (sale_id, product_id, qty, unit_price_cents, vat_rate, line_base_cents, line_vat_cents, line_total_cents) VALUES (1, 1, 1, 1000, 21, 826, 174, 1000)",
      )
      .run();
    db.sqlite
      .prepare(
        "INSERT INTO cash_movements (company_id, kind, amount_cents, category, description, sale_id) VALUES (1, 'income', 1000, 'ventas', 'Venta', 1)",
      )
      .run();

    const m6 = readFileSync(
      path.join(process.cwd(), "workers/cloudflare/migrations/0006_v050_parity.sql"),
      "utf8",
    );
    db.sqlite.exec(m6);

    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS c FROM company_members").get()?.c).toBe(2);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS c FROM sessions").get()?.c).toBe(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS c FROM openai_oauth_states").get()?.c).toBe(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS c FROM openai_oauth_connections").get()?.c).toBe(1);
    expect(db.sqlite.prepare("SELECT actor_id FROM inventory_movements WHERE id = 1").get()?.actor_id).toBe(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS c FROM sale_lines").get()?.c).toBe(1);
    expect(db.sqlite.prepare("SELECT sale_id FROM cash_movements WHERE id = 1").get()?.sale_id).toBe(1);
  });

  it("enforces role guards, zero-company login, multi-company isolation, upsert_user membership preservation, backup & reset_demo", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");
    const cajeroToken = await loginAs(env, "cajero", "0000");

    // session_me public behavior: null when unauthenticated
    expect(await rpcJson(env, "session_me", {})).toBeNull();

    // Cajero blocked from admin RPCs with 403
    for (const [cmd, args] of [
      ["list_users", {}],
      ["upsert_user", { input: { username: "x", role: "cajero" } }],
      ["create_company", { input: { legal_name: "No", trade_name: "No" } }],
      ["update_company_profile", { input: { legal_name: "No", trade_name: "No" } }],
      ["upsert_fiscal_profile", { input: { regime: "general" } }],
      ["update_plugin", { plugin_key: "stripe_mcp", enabled: true }],
      ["list_plugin_logs", { plugin_key: "stripe_mcp" }],
      ["export_backup", {}],
      ["reset_demo", {}],
      ["list_employees", {}],
      ["upsert_employee", { input: { first_name: "A", last_name: "B" } }],
      ["list_payrolls", {}],
      ["upsert_payroll", { input: { employee_id: 1, period: "2026-12" } }],
      ["upsert_work_project", { input: { name: "No" } }],
      ["upsert_work_category", { input: { name: "No" } }],
    ] as const) {
      const res = await rpcCall(env, cmd, args as Record<string, unknown>, cajeroToken);
      expect(res.status, `cajero calling ${cmd}`).toBe(403);
    }

    // Create second company (software_studio) as admin
    const comp2 = await rpcJson<{ id: number; code: string; kind: string }>(
      env,
      "create_company",
      {
        input: {
          legal_name: "Hexa Dev Studio SL",
          trade_name: "Hexa Dev",
          nif: "B99999999",
          kind: "software_studio",
          entity_type: "sl",
        },
      },
      adminToken,
    );
    expect(comp2.id).toBeGreaterThan(1);
    expect(comp2.kind).toBe("software_studio");

    // Update company profile in company 1
    const updatedComp1 = await rpcJson<{ trade_name: string; city: string }>(
      env,
      "update_company_profile",
      { input: { legal_name: "Hexa Local SL", trade_name: "Hexa Tienda", city: "Madrid" } },
      adminToken,
    );
    expect(updatedComp1.trade_name).toBe("Hexa Tienda");
    expect(updatedComp1.city).toBe("Madrid");

    // Multi-company user membership preservation when company_ids is omitted
    const multiUser = await rpcJson<{ user: { id: number }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "multi_staff",
          display_name: "Multi Staff",
          role: "cajero",
          company_ids: [1, comp2.id],
        },
      },
      adminToken,
    );
    await rpcJson(
      env,
      "upsert_user",
      {
        input: {
          id: multiUser.user.id,
          username: "multi_staff",
          display_name: "Multi Staff Editado",
          role: "cajero",
          // company_ids omitted intentionally!
        },
      },
      adminToken,
    );
    const memberships = db.sqlite
      .prepare("SELECT company_id FROM company_members WHERE user_id = ? ORDER BY company_id")
      .all(multiUser.user.id)
      .map((r) => Number((r as Row).company_id));
    expect(memberships).toEqual([1, comp2.id]);

    // Zero-company non-master user login -> active_company_id is null, staff RPC -> 403
    db.sqlite
      .prepare(
        "INSERT INTO users (username, display_name, role, pin_hash, active, must_change_password) VALUES ('orphan', 'Sin Empresa', 'cajero', ?, 1, 0)",
      )
      .run(
        db.sqlite.prepare("SELECT pin_hash FROM users WHERE username = 'cajero'").get()!.pin_hash as string,
      );
    const orphanLogin = await rpcJson<{ token: string; active_company_id: number | null }>(
      env,
      "login",
      { username: "orphan", pin: "0000" },
    );
    expect(orphanLogin.active_company_id).toBeNull();
    const orphanProducts = await rpcCall(env, "list_products", {}, orphanLogin.token);
    expect(orphanProducts.status).toBe(403);
    expect((await orphanProducts.json() as { error: string }).error).toContain("Sin empresa asignada");

    // Seed data in company 1 and switch to company 2 -> verify tenant isolation
    await rpcJson(
      env,
      "upsert_work_project",
      { input: { name: "Proyecto Empresa 1", project_type: "own", status: "active" } },
      adminToken,
    );
    await rpcJson(
      env,
      "upsert_expense_document",
      { input: { title: "Gasto Empresa 1", total_cents: 1210, base_cents: 1000, vat_cents: 210, vat_rate: 21 } },
      adminToken,
    );
    await rpcJson(
      env,
      "upsert_employee",
      { input: { first_name: "Ana", last_name: "Pérez", annual_gross_cents: 3000000 } },
      adminToken,
    );

    await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);
    expect(await rpcJson(env, "list_work_projects", {}, adminToken)).toEqual([]);
    expect(await rpcJson(env, "list_work_items", {}, adminToken)).toEqual([]);
    expect(await rpcJson(env, "list_expense_documents", {}, adminToken)).toEqual([]);
    expect(await rpcJson(env, "list_invoices", {}, adminToken)).toEqual([]);
    expect(await rpcJson(env, "list_budgets", {}, adminToken)).toEqual([]);
    expect(await rpcJson(env, "list_employees", {}, adminToken)).toEqual([]);
    expect(await rpcJson(env, "list_payrolls", {}, adminToken)).toEqual([]);

    // Cliente role check: only allowed on software_studio (comp2), blocked from staff RPCs with 403
    const devProject = await rpcJson<{ id: number; uid: string }>(
      env,
      "upsert_work_project",
      { input: { name: "App Cliente", project_type: "client", status: "active" } },
      adminToken,
    );
    const clientRes = await rpcJson<{ user: { id: number; role: string }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "cliente_portal",
          display_name: "Cliente Portal",
          role: "cliente",
          project_ids: [devProject.id],
        },
      },
      adminToken,
    );
    expect(clientRes.user.role).toBe("cliente");
    const clientLogin = await rpcJson<{ token: string }>(env, "login", {
      username: "cliente_portal",
      password: clientRes.temporary_password,
    });
    const staffAttempt = await rpcCall(env, "list_products", {}, clientLogin.token);
    expect(staffAttempt.status).toBe(403);
    expect((await staffAttempt.json() as { error: string }).error).toBe(
      "Este perfil solo puede acceder al portal de cliente.",
    );

    // Cliente Bearer token calling public RPCs (public_meta, login) succeeds (200, not 403)
    const clientPublicMeta = await rpcCall(env, "public_meta", {}, clientLogin.token);
    expect(clientPublicMeta.status).toBe(200);
    const clientReLogin = await rpcCall(
      env,
      "login",
      { username: "admin", pin: "1234" },
      clientLogin.token,
    );
    expect(clientReLogin.status).toBe(200);

    // /api/v1/operator/login rejects role = 'cliente'
    const operatorClientLogin = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenant_code: comp2.code,
          username: "cliente_portal",
          password: clientRes.temporary_password,
        }),
      }),
      env,
    );
    expect([401, 403]).toContain(operatorClientLogin.status);

    // requireActiveCompany skips deactivated (active = 0) companies and falls back to active ones
    const compDeactivated = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Temporal SL", trade_name: "Temporal", kind: "generic", entity_type: "sl" } },
      adminToken,
    );
    await rpcJson(env, "set_active_company", { company_id: compDeactivated.id }, adminToken);
    db.sqlite.prepare("UPDATE companies SET active = 0 WHERE id = ?").run(compDeactivated.id);
    const fallbackProducts = await rpcCall(env, "list_products", {}, adminToken);
    expect(fallbackProducts.status).toBe(200);
    const sessionRow = db.sqlite
      .prepare("SELECT active_company_id FROM sessions WHERE user_id = 1 ORDER BY created_at DESC LIMIT 1")
      .get() as { active_company_id: number };
    expect(sessionRow.active_company_id).not.toBe(compDeactivated.id);

    // Backup export + pre_migration_backup + restore_backup (local-store import) + reset_demo guard
    await rpcJson(env, "set_active_company", { company_id: 1 }, adminToken);
    const backup = await rpcJson<{ format: string; version: number; payload: { backend: string } }>(
      env,
      "export_backup",
      {},
      adminToken,
    );
    expect(backup.format).toBe("hexa-crm-backup");
    expect(backup.payload.backend).toBe("d1");

    const preMig = await rpcJson<{
      format: string;
      payload: { _meta: { kind: string; reason: string }; store: { backend: string } };
    }>(
      env,
      "pre_migration_backup",
      { reason: "qa-check" },
      adminToken,
    );
    expect(preMig.format).toBe("hexa-crm-backup");
    expect(preMig.payload._meta.reason).toBe("qa-check");
    expect(preMig.payload.store.backend).toBe("d1");

    // Reject destructive full-DB backup restore
    const rejectFullRestore = await rpcCall(
      env,
      "restore_backup",
      { raw: JSON.stringify(backup) },
      adminToken,
    );
    expect(rejectFullRestore.status).toBe(400);

    // reset_demo fails closed when ALLOW_DEMO_RESET !== "1"
    const deniedReset = await rpcCall(env, "reset_demo", {}, adminToken);
    expect(deniedReset.status).toBe(403);

    const envWithDemoReset = makeEnv(db, { ALLOW_DEMO_RESET: "1" });
    const allowedReset = await rpcCall(envWithDemoReset, "reset_demo", {}, adminToken);
    expect(allowedReset.status).toBe(200);

    // Group & billing queries
    const billing = await rpcJson<Array<{ company_id: number }>>(env, "billing_by_company", {}, adminToken);
    expect(billing.length).toBeGreaterThanOrEqual(2);
    const groupSummary = await rpcJson<Array<{ company_id: number }>>(
      env,
      "group_financial_summary",
      {},
      adminToken,
    );
    expect(groupSummary.length).toBeGreaterThanOrEqual(2);
  });

  it("handles cash balance negation, project cash guard, partial returns, vat_summary & dashboard_stats", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    const prod = await rpcJson<{ id: number; stock: number }>(
      env,
      "upsert_product",
      {
        input: {
          sku: "RET-01",
          name: "Producto Devolución",
          stock: 10,
          min_stock: 1,
          cost_cents: 500,
          price_cents: 1210,
          vat_rate: 21,
          publication_status: "published",
          sales_policy: "own_stock",
          active: true,
        },
      },
      token,
    );

    const sale = await rpcJson<{
      id: number;
      total_cents: number;
      lines: Array<{ id: number; qty: number }>;
    }>(env, "create_sale", { lines: [{ product_id: prod.id, qty: 3 }], notes: "Test" }, token);
    expect(sale.total_cents).toBe(3630);
    expect(await rpcJson<number>(env, "get_cash_balance", {}, token)).toBe(3630);

    // Partial return of 1 unit -> net 2420
    const partial = await rpcJson<{ status: string; refunded_cents: number }>(
      env,
      "return_sale_lines",
      { id: sale.id, lines: [{ line_id: sale.lines[0]!.id, qty: 1 }] },
      token,
    );
    expect(partial.status).toBe("partially_returned");
    expect(partial.refunded_cents).toBe(1210);
    expect(await rpcJson<number>(env, "get_cash_balance", {}, token)).toBe(2420);

    // vat_summary reflects partial return (2 remaining units -> 2420 total, 2000 base, 420 vat)
    const vat = await rpcJson<{
      base_cents: number;
      vat_cents: number;
      total_cents: number;
      buckets: Array<{ vat_rate: number }>;
    }>(env, "vat_summary", { from: "2020-01-01", to: "2099-12-31" }, token);
    expect(vat.total_cents).toBe(2420);
    expect(vat.base_cents).toBe(2000);
    expect(vat.vat_cents).toBe(420);
    expect(vat.buckets.map((b) => b.vat_rate)).toEqual([0, 4, 10, 21]);

    // dashboard_stats includes partially_returned net of refunded_cents and sales_yesterday_cents
    const stats = await rpcJson<{
      sales_today_cents: number;
      sales_yesterday_cents: number;
      cash_balance_cents: number;
    }>(env, "dashboard_stats", {}, token);
    expect(stats.sales_today_cents).toBe(2420);
    expect(stats.sales_yesterday_cents).toBe(0);
    expect(stats.cash_balance_cents).toBe(2420);

    // Manual expense cash movement reduces balance (expense negation!)
    await rpcJson(
      env,
      "create_cash_movement",
      { input: { kind: "expense", amount_cents: 420, category: "suministros", description: "Café" } },
      token,
    );
    expect(await rpcJson<number>(env, "get_cash_balance", {}, token)).toBe(2000);

    // Own project (customer_id NULL) must be rejected in create_cash_movement
    const ownProj = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      { input: { name: "Proyecto Propio", project_type: "own", status: "active" } },
      token,
    );
    const badProjCash = await rpcCall(
      env,
      "create_cash_movement",
      {
        input: {
          kind: "income",
          amount_cents: 500,
          category: "otros",
          description: "No permitido",
          project_id: ownProj.id,
        },
      },
      token,
    );
    expect(badProjCash.status).toBe(400);

    // Grant income & financing income sync
    await rpcJson(
      env,
      "sync_project_grant_income",
      {
        input: {
          project_id: ownProj.id,
          grant_id: "g-1",
          beneficiary_company_id: 1,
          amount_cents: 10000,
          received_at: "2026-12-01",
          title: "Kit Digital",
        },
      },
      token,
    );
    await rpcJson(
      env,
      "sync_company_financing_income",
      {
        input: {
          entry_type: "loan",
          entry_id: "loan-1",
          amount_cents: 5000,
          received_at: "2026-12-02",
          title: "Préstamo ICO",
        },
      },
      token,
    );
    expect(await rpcJson<number>(env, "get_cash_balance", {}, token)).toBe(17000);

    // cancel_sale refunds remaining 2 units and marks sale cancelled
    const cancelled = await rpcJson<{ status: string; refunded_cents: number }>(
      env,
      "cancel_sale",
      { id: sale.id },
      token,
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.refunded_cents).toBe(3630);
    const got = await rpcJson<{ status: string }>(env, "get_sale", { id: sale.id }, token);
    expect(got.status).toBe("cancelled");
  });

  it("handles invoices, Verifactu chain, expenses, OCR reanalyze, & Model 303", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    // Enable Verifactu test mode
    const fiscal = await rpcJson<{ verifactu_mode: string; tax_models: string[] }>(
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
          tax_setup: {
            vat_registered: true,
            vat_activity: "standard",
            corporate_tax: true,
          },
        },
      },
      token,
    );
    expect(fiscal.verifactu_mode).toBe("test");
    expect(fiscal.tax_models).toContain("303");

    const profiles = await rpcJson<Array<{ company_id: number }>>(
      env,
      "list_fiscal_profiles",
      {},
      token,
    );
    expect(profiles).toHaveLength(1);

    const customer = await rpcJson<{ id: number }>(
      env,
      "upsert_customer",
      { input: { name: "Acme SL", nif: "B87654321", email: "acme@test.es" } },
      token,
    );

    // Manual invoice + payment + rectifying + cancel
    const manualInv = await rpcJson<{ id: number; status: string; total_cents: number }>(
      env,
      "issue_invoice",
      {
        input: {
          customer_id: customer.id,
          lines: [{ description: "Soporte", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
        },
      },
      token,
    );
    expect(manualInv.total_cents).toBe(12100);
    await rpcJson(
      env,
      "add_invoice_payment",
      { input: { invoice_id: manualInv.id, amount_cents: 12100, method: "bank_transfer" } },
      token,
    );
    const invPayments = await rpcJson<Array<{ amount_cents: number }>>(
      env,
      "list_invoice_payments",
      { invoice_id: manualInv.id },
      token,
    );
    expect(invPayments).toHaveLength(1);

    const manualInv2 = await rpcJson<{ id: number; status: string }>(
      env,
      "issue_invoice",
      {
        input: {
          customer_id: customer.id,
          lines: [{ description: "Soporte extra", quantity: 1, unit_price_cents: 5000, vat_rate: 21 }],
        },
      },
      token,
    );
    await rpcJson(env, "cancel_invoice", { id: manualInv2.id }, token);

    // Verifactu records + chain integrity (alta + alta + anulacion)
    const vfRecords = await rpcJson<Array<{ record_type: string }>>(
      env,
      "list_verifactu_records",
      {},
      token,
    );
    expect(vfRecords.map((r) => r.record_type)).toContain("alta");
    expect(vfRecords.map((r) => r.record_type)).toContain("anulacion");
    const vfCheck = await rpcJson<{ ok: boolean; error?: string }>(
      env,
      "verify_verifactu_chain",
      {},
      token,
    );
    expect(vfCheck).toEqual({ ok: true });

    // Expense document + approve + payment + reanalyze OCR
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const expense = await rpcJson<{ id: number; status: string }>(
      env,
      "upsert_expense_document",
      {
        input: {
          title: "Hosting Cloud",
          supplier_name: "CloudCo",
          issued_at: new Date().toISOString().slice(0, 10),
          base_cents: 10000,
          vat_rate: 21,
          vat_cents: 2100,
          total_cents: 12100,
          attachments: [{ id: "att-1", name: "ticket.png", mime_type: "image/png", size: 68, data_url: tinyPng }],
        },
      },
      token,
    );
    const approved = await rpcJson<{ status: string }>(
      env,
      "approve_expense_document",
      { id: expense.id },
      token,
    );
    expect(approved.status).toBe("approved");
    await rpcJson(
      env,
      "add_expense_payment",
      { input: { expense_id: expense.id, amount_cents: 12100, method: "card" } },
      token,
    );
    expect(
      (await rpcJson<Array<{ amount_cents: number }>>(env, "list_expense_payments", { expense_id: expense.id }, token)).length,
    ).toBe(1);

    // reanalyze_expense_document fails closed with 503 when unconfigured
    const reanalyzeUnconf = await rpcCall(env, "reanalyze_expense_document", { id: expense.id }, token);
    expect(reanalyzeUnconf.status).toBe(503);

    // reanalyze_expense_document succeeds with mocked OpenAI Vision
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "CloudCo Invoice",
                  supplier_name: "CloudCo SL",
                  invoice_number: "FAC-99",
                  base_cents: 10000,
                  vat_cents: 2100,
                  total_cents: 12100,
                  ocr_confidence: 0.95,
                }),
              },
            },
          ],
        })) as typeof fetch;
      const reanalyzed = await rpcJson<{ invoice_number: string; supplier_name: string }>(
        makeEnv(db, { OPENAI_API_KEY: "sk-vision-test" }),
        "reanalyze_expense_document",
        { id: expense.id },
        token,
      );
      expect(reanalyzed.invoice_number).toBe("FAC-99");
      expect(reanalyzed.supplier_name).toBe("CloudCo SL");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Model 303 draft includes deductible expense VAT
    const m303 = await rpcJson<{ input_vat_cents: number }>(
      env,
      "model303_draft",
      { from: "2020-01-01", to: "2099-12-31" },
      token,
    );
    expect(m303.input_vat_cents).toBe(2100);
  });

  it("handles full budget lifecycle including convert_budget_to_invoice and reopen_invoiced_budget", async () => {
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
      { input: { name: "Acme SL", nif: "B87654321", email: "acme@test.es" } },
      token,
    );

    // Draft budget delete
    const draftBudget = await rpcJson<{ id: number }>(
      env,
      "upsert_budget",
      {
        input: {
          customer_id: customer.id,
          project_explanation: "Borrador temporal",
          lines: [{ description: "Consultoría", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
        },
      },
      token,
    );
    await rpcJson(env, "delete_budget", { id: draftBudget.id }, token);

    // Budget -> accept -> convert -> reopen -> re-accept -> re-convert -> Verifactu chain check
    const budget = await rpcJson<{ id: number; status: string }>(
      env,
      "upsert_budget",
      {
        input: {
          customer_id: customer.id,
          project_explanation: "Implantación CRM",
          lines: [{ description: "Implantación", quantity: 2, unit_price_cents: 50000, vat_rate: 21 }],
        },
      },
      token,
    );
    expect((await rpcJson<{ id: number }>(env, "get_budget", { id: budget.id }, token)).id).toBe(
      budget.id,
    );
    expect((await rpcJson<unknown[]>(env, "list_budgets", {}, token)).length).toBe(1);
    await rpcJson(env, "update_budget_status", { id: budget.id, status: "sent" }, token);
    await rpcJson(env, "update_budget_status", { id: budget.id, status: "accepted" }, token);

    const inv1 = await rpcJson<{ budget: { id: number }; invoice: { id: number; total_cents: number } }>(
      env,
      "convert_budget_to_invoice",
      { id: budget.id },
      token,
    );
    expect(inv1.invoice.total_cents).toBe(121000);

    const reopened = await rpcJson<{ status: string; invoice_id: number | null }>(
      env,
      "reopen_invoiced_budget",
      { id: budget.id },
      token,
    );
    expect(reopened.status).toBe("sent");
    expect(reopened.invoice_id).toBeNull();

    await rpcJson(env, "update_budget_status", { id: budget.id, status: "accepted" }, token);
    const inv2 = await rpcJson<{ budget: { id: number }; invoice: { id: number; total_cents: number } }>(
      env,
      "convert_budget_to_invoice",
      { id: budget.id },
      token,
    );
    expect(inv2.invoice.total_cents).toBe(121000);

    const vfCheck = await rpcJson<{ ok: boolean; error?: string }>(
      env,
      "verify_verifactu_chain",
      {},
      token,
    );
    expect(vfCheck).toEqual({ ok: true });
  });

  it("handles work categories/projects/items rollup, client portal validation, employees & payrolls", async () => {
    const db = new SqliteD1Database();
    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    // Switch company 1 to software_studio for client portal tests
    await rpcJson(
      env,
      "update_company_profile",
      { input: { legal_name: "Hexa Studio", trade_name: "Hexa Studio", kind: "software_studio" } },
      token,
    );

    // Categories: upsert, rename, merge, archive
    const catA = await rpcJson<{ id: number }>(
      env,
      "upsert_work_category",
      { input: { name: "Backend", color: "#8b5cf6" } },
      token,
    );
    const catB = await rpcJson<{ id: number }>(
      env,
      "upsert_work_category",
      { input: { name: "API", color: "#22c55e" } },
      token,
    );
    await rpcJson(env, "rename_work_category", { id: catB.id, name: "APIs" }, token);
    const merged = await rpcJson<{ id: number; name: string }>(
      env,
      "merge_work_categories",
      { source_category_id: catB.id, target_category_id: catA.id },
      token,
    );
    expect(merged.id).toBe(catA.id);

    // Project + parent/subtask rollup + client validation
    const project = await rpcJson<{ id: number; uid: string }>(
      env,
      "upsert_work_project",
      { input: { name: "Portal v2", project_type: "client", status: "active" } },
      token,
    );
    const clientUser = await rpcJson<{ user: { id: number }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "cliente_v2",
          display_name: "Cliente V2",
          role: "cliente",
          phone: "+34600555666",
          project_ids: [project.id],
        },
      },
      token,
    );
    const clientToken = await loginAs(env, "cliente_v2", clientUser.temporary_password);

    const parent = await rpcJson<{ id: number; status: string }>(
      env,
      "upsert_work_item",
      {
        input: {
          project_id: project.id,
          category_id: catA.id,
          title: "Entrega Fase 1",
          type: "milestone",
          status: "in_progress",
        },
      },
      token,
    );
    const sub1 = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      {
        input: {
          project_id: project.id,
          parent_id: parent.id,
          title: "Subtarea 1",
          type: "task",
          status: "validation",
        },
      },
      token,
    );

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.startsWith("https://gowa.test.local/devices/")) {
          return Response.json({ results: { connected: true, logged_in: true, phone: "34600111222" } });
        }
        if (u === "https://gowa.test.local/send/message") {
          return Response.json({ results: { message_id: "gowa_val_1" } });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      await rpcJson(
        makeEnv(db, { GOWA_BASE_URL: "https://gowa.test.local" }),
        "submit_task_for_client_validation",
        { task_id: sub1.id },
        token,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    const portalProjects = await rpcJson<Array<{ id: number; uid: string }>>(
      env,
      "portal_list_projects",
      {},
      clientToken,
    );
    expect(portalProjects).toHaveLength(1);
    const portalProj = await rpcJson<{ tasks: Array<{ id: number }> }>(
      env,
      "portal_get_project",
      { reference: project.uid },
      clientToken,
    );
    expect(portalProj.tasks.length).toBeGreaterThanOrEqual(1);

    const reqCreated = await rpcJson<{ id: string }>(
      env,
      "portal_create_request",
      {
        reference: project.uid,
        input: { type: "feature", title: "Exportar PDF", description: "Añadir botón PDF" },
      },
      clientToken,
    );
    const reqMsg = await rpcJson<{ messages: Array<{ text: string }> }>(
      env,
      "portal_add_request_message",
      { reference: project.uid, request_id: reqCreated.id, text: "Urgente para viernes" },
      clientToken,
    );
    expect(reqMsg.messages).toHaveLength(1);

    // Approving the only subtask rolls parent up to done!
    await rpcJson(
      env,
      "portal_validate_task",
      { reference: project.uid, task_id: sub1.id, decision: "approved", message: "Perfecto" },
      clientToken,
    );
    const itemsAfter = await rpcJson<Array<{ id: number; status: string }>>(
      env,
      "list_work_items",
      { filters: { project_id: project.id } },
      token,
    );
    expect(itemsAfter.find((i) => i.id === sub1.id)?.status).toBe("done");
    expect(itemsAfter.find((i) => i.id === parent.id)?.status).toBe("done");

    // Dashboard alert idempotency & work members
    const alert1 = await rpcJson<{ id: number }>(
      env,
      "capture_dashboard_alert",
      { input: { id: "low-cash", title: "Revisar caja", severity: "high" } },
      token,
    );
    const alert2 = await rpcJson<{ id: number }>(
      env,
      "capture_dashboard_alert",
      { input: { id: "low-cash", title: "Revisar caja", severity: "high" } },
      token,
    );
    expect(alert2.id).toBe(alert1.id);
    expect((await rpcJson<unknown[]>(env, "list_work_members", {}, token)).length).toBeGreaterThanOrEqual(1);

    await rpcJson(env, "delete_project_work_items", { project_id: project.id }, token);
    expect(
      await rpcJson<unknown[]>(env, "list_work_items", { filters: { project_id: project.id } }, token),
    ).toEqual([]);

    // Employees & Payrolls
    const emp = await rpcJson<{ id: number }>(
      env,
      "upsert_employee",
      {
        input: {
          first_name: "Carlos",
          last_name: "Gómez",
          annual_gross_cents: 3600000,
          payments_per_year: 12,
        },
      },
      token,
    );
    const payroll = await rpcJson<{
      id: number;
      net_cents: number;
      total_cost_cents: number;
    }>(
      env,
      "upsert_payroll",
      {
        input: {
          employee_id: emp.id,
          period: "2026-12",
          gross_cents: 300000,
          employee_ss_cents: 19000,
          irpf_cents: 45000,
          employer_ss_cents: 90000,
        },
      },
      token,
    );
    expect(payroll.net_cents).toBe(236000);
    expect(payroll.total_cost_cents).toBe(390000);
    expect(await rpcJson<unknown[]>(env, "list_payrolls", { employee_id: emp.id }, token)).toHaveLength(1);
  });

  it("handles plugins encryption/audit, Google Drive OAuth & upload, WhatsApp RPCs, upload tokens, and HMAC webhook", async () => {
    const db = new SqliteD1Database();
    const webhookSecret = "whsec_test_123";
    const env = makeEnv(db, {
      HEXA_MASTER_ENCRYPTION_KEY: "plugin-master-key-test",
      GOOGLE_DRIVE_CLIENT_ID: "gdrive-client-id",
      GOOGLE_DRIVE_CLIENT_SECRET: "gdrive-client-secret",
      GOWA_BASE_URL: "https://gowa.test.local",
      GOWA_WEBHOOK_SECRET: webhookSecret,
      HEXA_PUBLIC_APP_URL: "https://crm.nix-0.com",
    });
    const token = await loginAs(env, "admin", "1234");
    const cajeroToken = await loginAs(env, "cajero", "0000");

    // Plugin secret encryption + audit + confirmed guard
    const updatedStripe = await rpcJson<{ enabled: boolean; secret_configured: boolean }>(
      env,
      "update_plugin",
      {
        plugin_key: "stripe_mcp",
        enabled: true,
        config: { mode: "read_only" },
        secret_action: "save",
        secret: "rk_test_supersecret_999",
      },
      token,
    );
    expect(updatedStripe.enabled).toBe(true);
    expect(updatedStripe.secret_configured).toBe(true);

    const rawSecretRow = db.sqlite
      .prepare("SELECT encrypted_secret FROM tenant_plugins WHERE company_id = 1 AND plugin_key = 'stripe_mcp'")
      .get() as { encrypted_secret: string };
    expect(rawSecretRow.encrypted_secret).toBeTruthy();
    expect(rawSecretRow.encrypted_secret).not.toContain("rk_test_supersecret_999");

    // database_bridge reports explicit unsupported error in Worker isolate
    await rpcJson(
      env,
      "update_plugin",
      {
        plugin_key: "database_bridge",
        enabled: true,
        config: { engine: "postgres", host: "db.local", port: 5432, database: "hexa" },
      },
      token,
    );
    const dbBridgeRes = await rpcCall(
      env,
      "test_plugin",
      { plugin_key: "database_bridge" },
      token,
    );
    expect(dbBridgeRes.status).toBe(400);
    const dbBridgeErr = (await dbBridgeRes.json()) as { error: string };
    expect(dbBridgeErr.error).toContain("no es compatible en Cloudflare Workers");

    const originalFetch = globalThis.fetch;
    const sentMessages: string[] = [];
    let uploadedLink = "";
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u === "https://mcp.stripe.com") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
          if (body.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } },
              { headers: { "mcp-session-id": "sess-stripe-1" } },
            );
          }
          if (body.method === "notifications/initialized") {
            return new Response("", { status: 200 });
          }
          if (body.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: 2,
              result: { tools: [{ name: "list_customers" }, { name: "create_refund" }] },
            });
          }
          if (body.method === "tools/call") {
            return Response.json({
              jsonrpc: "2.0",
              id: 3,
              result: { data: [] },
            });
          }
        }
        if (u === "https://oauth2.googleapis.com/token") {
          return Response.json({
            access_token: "gd-access",
            refresh_token: "gd-refresh",
            expires_in: 3600,
          });
        }
        if (u.startsWith("https://www.googleapis.com/drive/v3/about")) {
          return Response.json({ user: { emailAddress: "drive@empresa.es" } });
        }
        if (u.startsWith("https://www.googleapis.com/upload/drive/v3/files")) {
          return Response.json({
            id: "file_123",
            name: "contrato.txt",
            webViewLink: "https://drive.google.com/file/d/file_123/view",
          });
        }
        if (u.startsWith("https://gowa.test.local/devices/")) {
          return Response.json({ results: { connected: true, logged_in: true, phone: "34600111222" } });
        }
        if (u === "https://gowa.test.local/send/message") {
          const sentBody = JSON.parse(String(init?.body ?? "{}")) as { message?: string };
          if (sentBody.message) sentMessages.push(sentBody.message);
          return Response.json({ results: { message_id: "gowa_msg_1" } });
        }
        if (u.startsWith("https://gowa.test.local/message/")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        throw new Error(`Unexpected external fetch: ${u}`);
      }) as typeof fetch;

      const tools = await rpcJson<Array<{ name: string }>>(
        env,
        "list_plugin_tools",
        { plugin_key: "stripe_mcp" },
        token,
      );
      expect(tools.some((t) => t.name === "list_customers")).toBe(true);

      // Cajero can call read tools, but is blocked from write tools with 403
      const cajeroRead = await rpcCall(
        env,
        "call_plugin_tool",
        { plugin_key: "stripe_mcp", tool_name: "list_customers", arguments: {}, confirmed: false },
        cajeroToken,
      );
      expect(cajeroRead.status).toBe(200);

      await rpcJson(
        env,
        "update_plugin",
        {
          plugin_key: "stripe_mcp",
          enabled: true,
          config: { allow_write_tools: true },
          secret_action: "keep",
        },
        token,
      );

      const cajeroWrite = await rpcCall(
        env,
        "call_plugin_tool",
        { plugin_key: "stripe_mcp", tool_name: "create_refund", arguments: {}, confirmed: true },
        cajeroToken,
      );
      expect(cajeroWrite.status).toBe(403);

      // Admin write tool requires confirmed === true
      const unconfirmedWrite = await rpcCall(
        env,
        "call_plugin_tool",
        { plugin_key: "stripe_mcp", tool_name: "create_refund", arguments: {}, confirmed: false },
        token,
      );
      expect(unconfirmedWrite.status).toBe(400);

      const confirmedWrite = await rpcJson<{ ok: boolean }>(
        env,
        "call_plugin_tool",
        { plugin_key: "stripe_mcp", tool_name: "create_refund", arguments: {}, confirmed: true },
        token,
      );
      expect(confirmedWrite.ok).toBe(true);

      const logs = await rpcJson<Array<{ action: string }>>(
        env,
        "list_plugin_logs",
        { plugin_key: "stripe_mcp", limit: 10 },
        token,
      );
      expect(logs.length).toBeGreaterThanOrEqual(1);

      // Google Drive: 503 when unconfigured, full OAuth + upload when configured
      const unconfDrive = await worker.fetch(
        new Request("https://crm.nix-0.com/api/storage/google-drive/connect", {
          method: "POST",
          headers: { Origin: "https://crm.nix-0.com", "Sec-Fetch-Site": "same-origin" },
        }),
        makeEnv(db),
      );
      expect(unconfDrive.status).toBe(503);

      const gdConnect = await worker.fetch(
        new Request("https://crm.nix-0.com/api/storage/google-drive/connect", {
          method: "POST",
          headers: { Origin: "https://crm.nix-0.com", "Sec-Fetch-Site": "same-origin" },
        }),
        env,
      );
      expect(gdConnect.status).toBe(200);
      const { authorization_url } = (await gdConnect.json()) as { authorization_url: string };
      const gdState = new URL(authorization_url).searchParams.get("state")!;
      const stateCookie = gdConnect.headers.get("set-cookie")!.split(";")[0]!;

      const gdCallback = await worker.fetch(
        new Request(
          `https://crm.nix-0.com/api/storage/google-drive/callback?state=${encodeURIComponent(gdState)}&code=gd-code`,
          { headers: { Cookie: stateCookie } },
        ),
        env,
      );
      expect(gdCallback.status).toBe(200);
      const oauthSetCookie = gdCallback.headers
        .getSetCookie()
        .find((c) => c.startsWith("hexa_google_drive_oauth="));
      expect(oauthSetCookie).toBeTruthy();
      const oauthCookie = oauthSetCookie!.split(";")[0]!;

      const gdStatus = await worker.fetch(
        new Request("https://crm.nix-0.com/api/storage/google-drive/status", {
          headers: { Cookie: oauthCookie },
        }),
        env,
      );
      expect(gdStatus.status).toBe(200);
      expect(await gdStatus.json()).toEqual({ connected: true });

      const gdUpload = await worker.fetch(
        new Request("https://crm.nix-0.com/api/storage/google-drive/upload", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: oauthCookie,
            Origin: "https://crm.nix-0.com",
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({
            name: "contrato.txt",
            mime_type: "text/plain",
            content_base64: btoa("hola"),
          }),
        }),
        env,
      );
      expect(gdUpload.status).toBe(200);
      uploadedLink = ((await gdUpload.json()) as { web_url: string }).web_url;
      expect(uploadedLink).toContain("drive.google.com");

      // upload_project_file RPC: cajero -> 403, unconfigured google_drive -> 400, configured admin -> 200
      const projForUpload = await rpcJson<{ id: number }>(
        env,
        "upsert_work_project",
        { input: { name: "Proyecto Drive RPC", project_type: "own", status: "active" } },
        token,
      );
      const cajeroUploadRpc = await rpcCall(
        env,
        "upload_project_file",
        {
          input: {
            provider: "google_drive",
            project_id: projForUpload.id,
            name: "spec.txt",
            mime_type: "text/plain",
            content_base64: btoa("contenido"),
          },
        },
        cajeroToken,
      );
      expect(cajeroUploadRpc.status).toBe(403);

      const unconfiguredUploadRpc = await rpcCall(
        env,
        "upload_project_file",
        {
          input: {
            provider: "google_drive",
            project_id: projForUpload.id,
            name: "spec.txt",
            mime_type: "text/plain",
            content_base64: btoa("contenido"),
          },
        },
        token,
      );
      expect(unconfiguredUploadRpc.status).toBe(400);

      await rpcJson(
        env,
        "update_plugin",
        {
          plugin_key: "google_drive",
          enabled: true,
          config: { folder_id: "folder-drive-1" },
          secret_action: "save",
          secret: "gd-rpc-oauth-access-token",
        },
        token,
      );
      const okUploadRpc = await rpcJson<{ provider: string; remote_id: string; web_url: string }>(
        env,
        "upload_project_file",
        {
          input: {
            provider: "google_drive",
            project_id: projForUpload.id,
            name: "spec.txt",
            mime_type: "text/plain",
            content_base64: btoa("contenido"),
          },
        },
        token,
      );
      expect(okUploadRpc.provider).toBe("google_drive");
      expect(okUploadRpc.remote_id).toBe("file_123");
      expect(okUploadRpc.web_url).toContain("drive.google.com");

      // WhatsApp status + send
      const waStatus = await rpcJson<{ connected: boolean }>(env, "whatsapp_status", {}, token);
      expect(waStatus.connected).toBe(true);
      const waSend = await rpcJson<{ ok: boolean }>(
        env,
        "whatsapp_send",
        { phone: "+34600999888", message: "Hola", confirmed: true },
        token,
      );
      expect(waSend.ok).toBe(true);

      // Admin user needs matching phone for WhatsApp webhook sender resolution
      await rpcJson(
        env,
        "upsert_user",
        {
          input: {
            id: 1,
            username: "admin",
            display_name: "Administrador",
            role: "admin",
            phone: "34600111222",
          },
        },
        token,
      );

      // WhatsApp webhook: reject invalid signature with 401
      const badHook = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
          body: JSON.stringify({ event: "message" }),
        }),
        env,
      );
      expect(badHook.status).toBe(401);

      // Valid HMAC signature webhook with image creates pending expense link
      const hookPayload = JSON.stringify({
        event: "message",
        device_id: "hexa-1-1",
        payload: {
          id: "msg-wa-1",
          from: "34600111222@s.whatsapp.net",
          chat_jid: "34600111222@s.whatsapp.net",
          media_type: "image",
          image: { url: "https://gowa.test.local/media/1" },
          caption: "Factura luz 121.00",
        },
      });
      const sig = await hmacSha256Hex(webhookSecret, hookPayload);
      const okHook = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-hub-signature-256": `sha256=${sig}` },
          body: hookPayload,
        }),
        env,
      );
      expect(okHook.status).toBe(200);
      const hookBody = (await okHook.json()) as { ok: boolean; state: string };
      expect(hookBody.ok).toBe(true);

      // Happy path GET + POST /api/whatsapp/upload/:token with kind: "invoice" + single-use replay 410
      const linkMsg = sentMessages.find((m) => m.includes("/recibir/"));
      expect(linkMsg).toBeTruthy();
      const tokenMatch = /\/recibir\/([A-Za-z0-9_-]+)/.exec(linkMsg!);
      expect(tokenMatch).toBeTruthy();
      const uploadToken = tokenMatch![1]!;

      const getUpload = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${encodeURIComponent(uploadToken)}`),
        env,
      );
      expect(getUpload.status).toBe(200);
      expect(getUpload.headers.get("Cache-Control")).toBe("no-store, private");
      const previewBody = (await getUpload.json()) as {
        selected_company_id: number | null;
        preview: { data_url: string };
      };
      expect(previewBody.selected_company_id).toBe(1);
      expect(previewBody.preview.data_url).toContain("data:image/png;base64,");

      const postUpload = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${encodeURIComponent(uploadToken)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "invoice" }),
        }),
        env,
      );
      expect(postUpload.status).toBe(200);
      const confirmBody = (await postUpload.json()) as {
        state: string;
        selected_company_id: number;
        expense: { id: number; kind: string };
      };
      expect(confirmBody.state).toBe("processed");
      expect(confirmBody.selected_company_id).toBe(1);
      expect(confirmBody.expense.kind).toBe("invoice");

      const dbExpenseRow = db.sqlite
        .prepare("SELECT id, company_id, kind, source FROM expense_documents WHERE id = ?")
        .get(confirmBody.expense.id) as { id: number; company_id: number; kind: string; source: string } | undefined;
      expect(dbExpenseRow).toMatchObject({ id: confirmBody.expense.id, company_id: 1, kind: "invoice", source: "whatsapp" });

      // Replay of the same token returns 410
      const replayUpload = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${encodeURIComponent(uploadToken)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "invoice" }),
        }),
        env,
      );
      expect(replayUpload.status).toBe(410);

      // Auto-resolve single company when pending.company_id is NULL
      const autoToken = "auto_resolve_single_company_upload_token_1234567890";
      const autoDigestBytes = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(autoToken)),
      );
      const autoTokenHash = Array.from(autoDigestBytes, (b) => b.toString(16).padStart(2, "0")).join("");
      const autoPendingRes = db.sqlite
        .prepare(
          `INSERT INTO whatsapp_expense_pending
             (company_id, user_id, device_id, message_id, chat_jid, from_phone, caption, media_type, status)
           VALUES (NULL, 1, 'hexa-1-1', 'msg-wa-auto-1', '34600111222@s.whatsapp.net', '34600111222@s.whatsapp.net', 'Factura auto 50.00', 'image', 'awaiting_company')`,
        )
        .run();
      db.sqlite
        .prepare(
          "INSERT INTO whatsapp_expense_links (token_hash, pending_id, expires_at) VALUES (?, ?, '2099-01-01T00:00:00Z')",
        )
        .run(autoTokenHash, Number(autoPendingRes.lastInsertRowid));

      const autoPost = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${autoToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "invoice" }),
        }),
        env,
      );
      expect(autoPost.status).toBe(200);
      const autoConfirm = (await autoPost.json()) as {
        state: string;
        selected_company_id: number;
        expense: { id: number; kind: string };
      };
      expect(autoConfirm.state).toBe("processed");
      expect(autoConfirm.selected_company_id).toBe(1);
      expect(autoConfirm.expense.kind).toBe("invoice");

      const autoReplay = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${autoToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "invoice" }),
        }),
        env,
      );
      expect(autoReplay.status).toBe(410);

      // WhatsApp upload token checks: nonexistent -> 410 + no-store headers
      const missingUpload = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/upload/nonexistent-token"),
        env,
      );
      expect(missingUpload.status).toBe(410);
      expect(missingUpload.headers.get("Cache-Control")).toBe("no-store, private");
      expect(missingUpload.headers.get("X-Robots-Tag")).toContain("noindex");

      // Invalid kind on upload POST -> 422
      const badKind = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/upload/nonexistent-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "invalid_kind" }),
        }),
        env,
      );
      expect(badKind.status).toBe(422);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("executes invoice and expense payments atomically with rollback, concurrency guard, and idempotency (#131)", async () => {
    const db = new SqliteD1Database(7);
    let failPattern: RegExp | null = null;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (query: string) => {
      const prepared = origPrepare(query);
      const normalized = query.replace(/\s+/g, " ").trim();
      const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...vals: unknown[]) => wrap(stmt.bind(...vals)),
        first: async <T = Row>(colName?: string) => {
          if (failPattern?.test(normalized)) throw new Error("Injected D1 failure");
          return stmt.first<T>(colName);
        },
        all: async <T = Row>() => {
          if (failPattern?.test(normalized)) throw new Error("Injected D1 failure");
          return stmt.all<T>();
        },
        run: async <T = Row>() => {
          if (failPattern?.test(normalized)) throw new Error("Injected D1 failure");
          return stmt.run<T>();
        },
        raw: async <T = unknown[]>(opts?: { columnNames?: boolean }) => {
          if (failPattern?.test(normalized)) throw new Error("Injected D1 failure");
          return stmt.raw<T>(opts);
        },
      });
      return wrap(prepared);
    };

    const env = makeEnv(db);
    const token = await loginAs(env, "admin", "1234");

    const customer = await rpcJson<{ id: number }>(
      env,
      "upsert_customer",
      { input: { name: "Atómica SL", nif: "B11111111", email: "atomica@test.es" } },
      token,
    );
    const invoice = await rpcJson<{ id: number; total_cents: number }>(
      env,
      "issue_invoice",
      {
        input: {
          customer_id: customer.id,
          lines: [{ description: "Servicio", quantity: 1, unit_price_cents: 10000, vat_rate: 0 }],
        },
      },
      token,
    );
    expect(invoice.total_cents).toBe(10000);

    // 1. Induced failure on invoice_payments INSERT and cash_movements INSERT must roll back UPDATE invoices
    for (const pattern of [/INSERT INTO invoice_payments/, /INSERT INTO cash_movements/]) {
      failPattern = pattern;
      const failRes = await rpcCall(
        env,
        "add_invoice_payment",
        { input: { invoice_id: invoice.id, amount_cents: 3000, method: "bank_transfer", idempotency_key: "k-fail-1" } },
        token,
      );
      expect(failRes.status).toBe(500);
      failPattern = null;

      const invRow = db.sqlite
        .prepare("SELECT paid_cents, payment_status FROM invoices WHERE id = ?")
        .get(invoice.id) as { paid_cents: number; payment_status: string };
      expect(invRow.paid_cents).toBe(0);
      expect(invRow.payment_status).toBe("pending");
      expect(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM invoice_payments WHERE invoice_id = ?").get(invoice.id) as { c: number }).c,
      ).toBe(0);
      expect(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cash_movements WHERE category = 'cobro_factura'").get() as { c: number }).c,
      ).toBe(0);
    }

    // 2. Post-commit reread failure: commits once, same idempotency_key returns exact same ID without duplicating
    failPattern = /SELECT \* FROM invoice_payments WHERE id = \?/;
    const lostResp = await rpcCall(
      env,
      "add_invoice_payment",
      { input: { invoice_id: invoice.id, amount_cents: 3000, method: "bank_transfer", idempotency_key: "k-partial-1" } },
      token,
    );
    expect(lostResp.status).toBe(500);
    failPattern = null;

    const replayAfterLoss = await rpcJson<{ id: number; amount_cents: number }>(
      env,
      "add_invoice_payment",
      { input: { invoice_id: invoice.id, amount_cents: 3000, method: "bank_transfer", idempotency_key: "k-partial-1" } },
      token,
    );
    expect(replayAfterLoss.amount_cents).toBe(3000);
    expect(
      (db.sqlite.prepare("SELECT COUNT(*) AS c FROM invoice_payments WHERE invoice_id = ?").get(invoice.id) as { c: number }).c,
    ).toBe(1);
    expect(
      (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cash_movements WHERE category = 'cobro_factura'").get() as { c: number }).c,
    ).toBe(1);

    // 3. New key with same amount records a distinct second payment
    const secondPayment = await rpcJson<{ id: number; amount_cents: number }>(
      env,
      "add_invoice_payment",
      { input: { invoice_id: invoice.id, amount_cents: 3000, method: "bank_transfer", idempotency_key: "k-partial-2" } },
      token,
    );
    expect(secondPayment.id).not.toBe(replayAfterLoss.id);
    expect(
      (db.sqlite.prepare("SELECT paid_cents FROM invoices WHERE id = ?").get(invoice.id) as { paid_cents: number }).paid_cents,
    ).toBe(6000);

    // 4. Two concurrent full-balance attempts (4000 remaining): exactly 1 succeeds and 1 gets 409 with 0 extra rows
    const [concA, concB] = await Promise.all([
      rpcCall(env, "add_invoice_payment", { input: { invoice_id: invoice.id, amount_cents: 4000, method: "card" } }, token),
      rpcCall(env, "add_invoice_payment", { input: { invoice_id: invoice.id, amount_cents: 4000, method: "card" } }, token),
    ]);
    const concStatuses = [concA.status, concB.status].sort((a, b) => a - b);
    expect(concStatuses).toEqual([200, 409]);
    const finalInv = db.sqlite
      .prepare("SELECT paid_cents, payment_status FROM invoices WHERE id = ?")
      .get(invoice.id) as { paid_cents: number; payment_status: string };
    expect(finalInv).toEqual({ paid_cents: 10000, payment_status: "paid" });
    expect(
      (db.sqlite.prepare("SELECT COUNT(*) AS c FROM invoice_payments WHERE invoice_id = ?").get(invoice.id) as { c: number }).c,
    ).toBe(3);
    expect(
      (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cash_movements WHERE category = 'cobro_factura'").get() as { c: number }).c,
    ).toBe(3);

    // 5. Parity for supplier expense_documents (12,10 EUR = 1210 cents)
    const exp = await rpcJson<{ id: number }>(
      env,
      "upsert_expense_document",
      {
        input: {
          title: "Factura recibida atómica",
          supplier_name: "Proveedor SL",
          issued_at: "2027-01-01",
          base_cents: 1000,
          vat_rate: 21,
          vat_cents: 210,
          total_cents: 1210,
        },
      },
      token,
    );
    await rpcJson(env, "approve_expense_document", { id: exp.id }, token);

    for (const pattern of [/INSERT INTO expense_payments/, /INSERT INTO cash_movements/]) {
      failPattern = pattern;
      const failExp = await rpcCall(
        env,
        "add_expense_payment",
        { input: { expense_id: exp.id, amount_cents: 1210, method: "bank_transfer" } },
        token,
      );
      expect(failExp.status).toBe(500);
      failPattern = null;

      const expRow = db.sqlite
        .prepare("SELECT paid_cents, payment_status, status FROM expense_documents WHERE id = ?")
        .get(exp.id) as { paid_cents: number; payment_status: string; status: string };
      expect(expRow).toEqual({ paid_cents: 0, payment_status: "pending", status: "approved" });
      expect(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM expense_payments WHERE expense_id = ?").get(exp.id) as { c: number }).c,
      ).toBe(0);
      expect(
        (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cash_movements WHERE category = 'pago_factura_recibida'").get() as { c: number }).c,
      ).toBe(0);
    }

    const [expConcA, expConcB] = await Promise.all([
      rpcCall(env, "add_expense_payment", { input: { expense_id: exp.id, amount_cents: 1210, method: "bank_transfer" } }, token),
      rpcCall(env, "add_expense_payment", { input: { expense_id: exp.id, amount_cents: 1210, method: "bank_transfer" } }, token),
    ]);
    expect([expConcA.status, expConcB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    expect(
      (db.sqlite.prepare("SELECT COUNT(*) AS c FROM expense_payments WHERE expense_id = ?").get(exp.id) as { c: number }).c,
    ).toBe(1);
    expect(
      (db.sqlite.prepare("SELECT COUNT(*) AS c FROM cash_movements WHERE category = 'pago_factura_recibida'").get() as { c: number }).c,
    ).toBe(1);
  });
});
