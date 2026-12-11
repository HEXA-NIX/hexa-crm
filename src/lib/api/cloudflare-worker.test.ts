import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import worker, { type D1Database, type D1PreparedStatement, type D1Result, type Env } from "../../../workers/cloudflare/src/index";

type Row = Record<string, unknown>;

function makeCredential(secret: string, salt = "0123456789abcdef"): string {
  const hash = createHash("sha256").update(`${salt}:${secret}`).digest("hex");
  return `v1$${salt}$${hash}`;
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(`session:${token}`).digest("hex");
}

/**
 * Lightweight in-memory D1 test engine that enforces company_id filtering,
 * session expiration, and failure injection without requiring Node >=22 APIs.
 */
class FakeD1Database implements D1Database {
  companies: Row[] = [
    { id: 1, code: "HEXA", legal_name: "Hexa CRM", trade_name: "Hexa", active: 1 },
    { id: 2, code: "VACIA", legal_name: "Empresa Vacía", trade_name: "Vacía", active: 1 },
  ];
  users: Row[] = [
    {
      id: 1,
      username: "admin",
      display_name: "Administrador",
      role: "admin",
      pin_hash: makeCredential("1234"),
      active: 1,
      must_change_password: 0,
      temp_password_issued_at: null,
      created_at: "2026-01-01T00:00:00Z",
    },
    {
      id: 2,
      username: "cajero",
      display_name: "Cajero",
      role: "cajero",
      pin_hash: makeCredential("0000"),
      active: 1,
      must_change_password: 0,
      temp_password_issued_at: null,
      created_at: "2026-01-01T00:00:00Z",
    },
  ];
  companyMembers: Row[] = [
    { company_id: 1, user_id: 1, role: "admin" },
    { company_id: 2, user_id: 1, role: "admin" },
    { company_id: 1, user_id: 2, role: "cajero" },
  ];
  sessions: Row[] = [];
  products: Row[] = [
    {
      id: 10,
      company_id: 1,
      sku: "HEX-01",
      name: "Router Industrial",
      description: "",
      category: "Redes",
      stock: 8,
      min_stock: 2,
      cost_cents: 4000,
      price_cents: 7900,
      vat_rate: 21,
      active: 1,
      publication_status: "published",
      sales_policy: "own_stock",
      supplier_source_status: "not_applicable",
      supply_status: "not_applicable",
      supplier_last_verified_at: null,
      availability_eta: null,
      currency: "EUR",
      condition_code: "new",
      image_url: "",
      evidence: "[]",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
  ];
  suppliers: Row[] = [
    {
      id: 20,
      company_id: 1,
      name: "Mayorista Iberia",
      contact: "Lucía",
      email: "pedidos@iberia.test",
      phone: "600111222",
      ordering_method: "email",
      notes: "",
      active: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
  ];
  warehouses: Row[] = [
    { id: 30, company_id: 1, code: "WH-MAIN", name: "Almacén Principal", is_default: 1, active: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
  ];
  stockLocations: Row[] = [
    { id: 40, company_id: 1, warehouse_id: 30, code: "LOC-MAIN", name: "Ubicación Principal", location_type: "warehouse", is_default: 1, allow_negative_stock: 0, active: 1, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" },
  ];
  stockBalances: Row[] = [
    { company_id: 1, product_id: 10, location_id: 40, on_hand: 8, reserved: 0, blocked: 0, incoming: 0, available: 8, updated_at: "2026-01-01T00:00:00Z" },
  ];
  inventoryMovements: Row[] = [
    {
      id: 50,
      company_id: 1,
      product_id: 10,
      from_location_id: null,
      to_location_id: 40,
      movement_type: "in",
      reason_code: "initial_stock",
      qty: 8,
      cost_cents: 4000,
      actor_id: 1,
      notes: "Carga inicial",
      ref_type: "",
      ref_id: null,
      idempotency_key: null,
      reversed_movement_id: null,
      is_reversal: 0,
      created_at: "2026-01-01T00:00:00Z",
    },
  ];
  customers: Row[] = [
    { id: 60, company_id: 1, name: "Cliente Test", email: "c@test", phone: "", nif: "12345678Z", notes: "", created_at: "2026-01-01T00:00:00Z" },
  ];
  sales: Row[] = [];
  saleLines: Row[] = [];
  cashMovements: Row[] = [];
  stockMovements: Row[] = [];
  idempotencyKeys: Row[] = [];
  nextId = 100;
  failOnQuery: RegExp | null = null;

  prepare(query: string): D1PreparedStatement {
    const db = this;
    const stmt = (values: unknown[]): D1PreparedStatement => ({
      bind: (...nextValues: unknown[]) => stmt(nextValues),
      first: async <T = Row>() => {
        const res = await db.execute(query, values);
        return (res.results[0] as T | undefined) ?? null;
      },
      all: async <T = Row>() => (await db.execute(query, values)) as D1Result<T>,
      run: async <T = Row>() => (await db.execute(query, values)) as D1Result<T>,
    });
    return stmt([]);
  }

  async batch<T = Row>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const out: D1Result<T>[] = [];
    for (const s of statements) out.push(await s.run<T>());
    return out;
  }

  private async execute(rawQuery: string, params: unknown[]): Promise<D1Result<Row>> {
    const sql = rawQuery.replace(/\s+/g, " ").trim();
    if (this.failOnQuery?.test(sql)) {
      throw new Error("D1 simulated query error");
    }

    if (sql === "SELECT 1 AS ok") {
      return { results: [{ ok: 1 }], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT * FROM users WHERE username=?")) {
      const user = this.users.find((u) => u.username === params[0] && u.active === 1);
      return { results: user ? [user] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT c.* FROM companies c JOIN company_members m ON m.company_id=c.id WHERE m.user_id=?")) {
      const uid = Number(params[0]);
      const ids = new Set(this.companyMembers.filter((m) => m.user_id === uid).map((m) => m.company_id));
      return { results: this.companies.filter((c) => ids.has(c.id) && c.active === 1), success: true, meta: {} };
    }
    if (sql.startsWith("DELETE FROM sessions WHERE datetime(expires_at) <= CURRENT_TIMESTAMP")) {
      const now = Date.now();
      this.sessions = this.sessions.filter((s) => Date.parse(String(s.expires_at)) > now);
      return { results: [], success: true, meta: { changes: 0 } };
    }
    if (sql.startsWith("INSERT INTO sessions(")) {
      this.sessions.push({
        token_hash: params[0],
        user_id: params[1],
        active_company_id: params[2],
        expires_at: params[3],
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.includes("FROM sessions s JOIN users u ON u.id = s.user_id") && !sql.includes("JOIN companies c")) {
      const sess = this.sessions.find(
        (s) => s.token_hash === params[0] && Date.parse(String(s.expires_at)) > Date.now(),
      );
      if (!sess) return { results: [], success: true, meta: {} };
      const user = this.users.find((u) => u.id === sess.user_id);
      return {
        results: user ? [{ ...user, active_company_id: sess.active_company_id }] : [],
        success: true,
        meta: {},
      };
    }
    if (sql.includes("FROM sessions s JOIN users u ON u.id = s.user_id JOIN companies c")) {
      const sess = this.sessions.find(
        (s) => s.token_hash === params[0] && Date.parse(String(s.expires_at)) > Date.now(),
      );
      if (!sess) return { results: [], success: true, meta: {} };
      const user = this.users.find((u) => u.id === sess.user_id && u.active === 1);
      const comp = this.companies.find((c) => c.id === sess.active_company_id && c.active === 1);
      if (!user || !comp) return { results: [], success: true, meta: {} };
      return {
        results: [
          {
            id: user.id,
            username: user.username,
            display_name: user.display_name,
            role: user.role,
            must_change_password: user.must_change_password,
            temp_password_issued_at: user.temp_password_issued_at,
            company_id: comp.id,
            tenant_code: comp.code,
          },
        ],
        success: true,
        meta: {},
      };
    }
    if (sql.includes("FROM users u JOIN company_members m ON m.user_id = u.id JOIN companies c ON c.id = m.company_id WHERE c.code = ?")) {
      const comp = this.companies.find((c) => c.code === params[0] && c.active === 1);
      const user = this.users.find((u) => u.username === params[1] && u.active === 1);
      const member = comp && user && this.companyMembers.find((m) => m.company_id === comp.id && m.user_id === user.id);
      if (!comp || !user || !member) return { results: [], success: true, meta: {} };
      return {
        results: [{ ...user, company_id: comp.id, tenant_code: comp.code }],
        success: true,
        meta: {},
      };
    }
    if (sql.startsWith("SELECT 1 FROM company_members WHERE user_id=? AND company_id=?")) {
      const ok = this.companyMembers.some((m) => m.user_id === params[0] && m.company_id === params[1]);
      return { results: ok ? [{ 1: 1 }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("UPDATE sessions SET active_company_id=? WHERE token_hash=?")) {
      const s = this.sessions.find((row) => row.token_hash === params[1]);
      if (s) s.active_company_id = params[0];
      return { results: [], success: true, meta: { changes: s ? 1 : 0 } };
    }
    if (sql.startsWith("SELECT * FROM companies WHERE id=?")) {
      const c = this.companies.find((row) => row.id === params[0]);
      return { results: c ? [c] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT * FROM products WHERE company_id = ?") || sql.startsWith("SELECT id, sku, name, description, category")) {
      const cid = Number(params[0]);
      return { results: this.products.filter((p) => p.company_id === cid), success: true, meta: {} };
    }
    if (sql.startsWith("SELECT * FROM suppliers WHERE company_id = ?")) {
      const cid = Number(params[0]);
      return { results: this.suppliers.filter((s) => s.company_id === cid), success: true, meta: {} };
    }
    if (sql.startsWith("SELECT * FROM warehouses WHERE company_id = ?")) {
      const cid = Number(params[0]);
      return { results: this.warehouses.filter((w) => w.company_id === cid), success: true, meta: {} };
    }
    if (sql.startsWith("SELECT * FROM stock_locations WHERE company_id = ?")) {
      const cid = Number(params[0]);
      return { results: this.stockLocations.filter((l) => l.company_id === cid), success: true, meta: {} };
    }
    if (sql.startsWith("SELECT sb.*, sl.name AS location_name")) {
      const cid = Number(params[0]);
      return {
        results: this.stockBalances
          .filter((b) => b.company_id === cid)
          .map((b) => {
            const loc = this.stockLocations.find((l) => l.id === b.location_id);
            return { ...b, location_name: loc?.name ?? "", warehouse_id: loc?.warehouse_id ?? null };
          }),
        success: true,
        meta: {},
      };
    }
    if (sql.startsWith("SELECT im.*, p.sku AS product_sku")) {
      const cid = Number(params[0]);
      return {
        results: this.inventoryMovements
          .filter((m) => m.company_id === cid)
          .map((m) => {
            const prod = this.products.find((p) => p.id === m.product_id);
            const fromLoc = this.stockLocations.find((l) => l.id === m.from_location_id);
            const toLoc = this.stockLocations.find((l) => l.id === m.to_location_id);
            const actor = this.users.find((u) => u.id === m.actor_id);
            return {
              ...m,
              product_sku: prod?.sku ?? "",
              product_name: prod?.name ?? "",
              from_location_name: fromLoc?.name ?? null,
              to_location_name: toLoc?.name ?? null,
              created_by_name: actor?.display_name ?? null,
            };
          }),
        success: true,
        meta: {},
      };
    }
    if (sql.startsWith("INSERT INTO products (")) {
      const id = ++this.nextId;
      this.products.push({
        id,
        company_id: params[0],
        sku: params[1],
        name: params[2],
        description: params[3],
        category: params[4],
        stock: params[5],
        min_stock: params[6],
        cost_cents: params[7],
        price_cents: params[8],
        vat_rate: params[9],
        active: params[17],
        publication_status: params[18],
        sales_policy: params[19],
        supplier_source_status: params[20],
        supply_status: params[21],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
      return { results: [], success: true, meta: { last_row_id: id, changes: 1 } };
    }
    if (
      sql.startsWith("SELECT * FROM products WHERE id = ? AND company_id = ?") ||
      sql.startsWith("SELECT id, name, stock, price_cents, vat_rate, active, publication_status, sales_policy FROM products WHERE id = ? AND company_id = ?")
    ) {
      const row = this.products.find((p) => p.id === Number(params[0]) && p.company_id === Number(params[1]));
      return { results: row ? [row] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT id FROM customers WHERE id = ? AND company_id = ?")) {
      const row = this.customers.find((c) => c.id === Number(params[0]) && c.company_id === Number(params[1]));
      return { results: row ? [{ id: row.id }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM sales WHERE sold_at >= ?")) {
      return { results: [{ count: this.sales.length }], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT id FROM sales WHERE number = ?")) {
      const row = this.sales.find((s) => s.number === params[0]);
      return { results: row ? [{ id: row.id }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("INSERT INTO sales (company_id, customer_id, number")) {
      const id = ++this.nextId;
      this.sales.push({
        id,
        company_id: Number(params[0]),
        customer_id: params[1] == null ? null : Number(params[1]),
        number: String(params[2]),
        sold_at: new Date().toISOString(),
        subtotal_cents: Number(params[3]),
        vat_cents: Number(params[4]),
        total_cents: Number(params[5]),
        refunded_cents: 0,
        notes: String(params[6] ?? ""),
        status: "completed",
      });
      return { results: [], success: true, meta: { last_row_id: id, changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO sale_lines (")) {
      const id = ++this.nextId;
      this.saleLines.push({
        id,
        sale_id: Number(params[0]),
        product_id: Number(params[1]),
        qty: Number(params[2]),
        returned_qty: 0,
        unit_price_cents: Number(params[3]),
        vat_rate: Number(params[4]),
        line_base_cents: Number(params[5]),
        line_vat_cents: Number(params[6]),
        line_total_cents: Number(params[7]),
      });
      return { results: [], success: true, meta: { last_row_id: id, changes: 1 } };
    }
    if (sql.startsWith("UPDATE products SET stock = stock - ?")) {
      const qty = Number(params[0]);
      const prod = this.products.find((p) => p.id === Number(params[1]) && p.company_id === Number(params[2]));
      if (prod) prod.stock = Number(prod.stock ?? 0) - qty;
      return { results: [], success: true, meta: { changes: prod ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE stock_balances SET on_hand = MAX(0, on_hand - ?)")) {
      const qty = Number(params[0]);
      const bal = this.stockBalances.find(
        (b) => b.company_id === Number(params[2]) && b.product_id === Number(params[3]) && b.location_id === Number(params[4]),
      );
      if (bal) {
        bal.on_hand = Math.max(0, Number(bal.on_hand ?? 0) - qty);
        bal.available = Math.max(0, Number(bal.available ?? 0) - qty);
      }
      return { results: [], success: true, meta: { changes: bal ? 1 : 0 } };
    }
    if (sql.startsWith("INSERT INTO cash_movements (")) {
      const id = ++this.nextId;
      this.cashMovements.push({
        id,
        company_id: Number(params[0]),
        kind: "income",
        amount_cents: Number(params[1]),
        category: "ventas",
        description: String(params[2] ?? ""),
        sale_id: Number(params[3]),
        occurred_at: new Date().toISOString(),
      });
      return { results: [], success: true, meta: { last_row_id: id, changes: 1 } };
    }
    if (sql.startsWith("SELECT s.*, c.name AS customer_name FROM sales s") || sql.startsWith("SELECT s.*, c.name customer_name FROM sales s")) {
      const hasSaleId = sql.includes("WHERE s.id = ? AND s.company_id = ?");
      const rows = this.sales
        .filter((s) => (hasSaleId ? s.id === Number(params[0]) && s.company_id === Number(params[1]) : s.company_id === Number(params[0])))
        .map((s) => {
          const cust = this.customers.find((c) => c.id === s.customer_id);
          return { ...s, customer_name: cust?.name ?? null };
        });
      return { results: rows, success: true, meta: {} };
    }
    if (sql.startsWith("SELECT sl.*, p.name AS product_name FROM sale_lines sl")) {
      const sid = Number(params[0]);
      const rows = this.saleLines
        .filter((sl) => sl.sale_id === sid)
        .map((sl) => {
          const prod = this.products.find((p) => p.id === sl.product_id);
          return { ...sl, product_name: prod?.name ?? "" };
        });
      return { results: rows, success: true, meta: {} };
    }
    if (sql.startsWith("SELECT payload_hash, response_json FROM idempotency_keys")) {
      const row = this.idempotencyKeys.find(
        (k) => k.company_id === Number(params[0]) && k.operation === "operator.sale" && k.key === String(params[1]),
      );
      return { results: row ? [row] : [], success: true, meta: {} };
    }
    if (sql.startsWith("INSERT INTO idempotency_keys (")) {
      this.idempotencyKeys.push({
        company_id: Number(params[0]),
        operation: "operator.sale",
        key: String(params[1]),
        payload_hash: String(params[2]),
        response_json: String(params[3]),
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("SELECT id FROM stock_locations WHERE company_id = ? AND is_default = 1")) {
      const row = this.stockLocations.find((l) => l.company_id === Number(params[0]) && l.is_default === 1);
      return { results: row ? [{ id: row.id }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("INSERT OR IGNORE INTO warehouses")) {
      const cid = Number(params[0]);
      if (!this.warehouses.some((w) => w.company_id === cid && w.code === "WH-MAIN")) {
        this.warehouses.push({ id: ++this.nextId, company_id: cid, code: "WH-MAIN", name: "Almacén Principal", is_default: 1, active: 1 });
      }
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("SELECT id FROM warehouses WHERE company_id = ? AND code = 'WH-MAIN'")) {
      const row = this.warehouses.find((w) => w.company_id === Number(params[0]) && w.code === "WH-MAIN");
      return { results: row ? [{ id: row.id }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("INSERT OR IGNORE INTO stock_locations")) {
      const wid = Number(params[0]);
      const cid = Number(params[1]);
      if (!this.stockLocations.some((l) => l.company_id === cid && l.warehouse_id === wid && l.code === "LOC-MAIN")) {
        this.stockLocations.push({ id: ++this.nextId, warehouse_id: wid, company_id: cid, code: "LOC-MAIN", name: "Ubicación Principal", location_type: "warehouse", is_default: 1, allow_negative_stock: 0, active: 1 });
      }
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("SELECT id FROM stock_locations WHERE company_id = ? AND warehouse_id = ? AND code = 'LOC-MAIN'")) {
      const row = this.stockLocations.find((l) => l.company_id === Number(params[0]) && l.warehouse_id === Number(params[1]) && l.code === "LOC-MAIN");
      return { results: row ? [{ id: row.id }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("INSERT INTO stock_movements")) {
      this.stockMovements.push({
        company_id: Number(params[0]),
        product_id: Number(params[1]),
        delta: Number(params[2]),
        reason: String(params[3] ?? ""),
        ref_type: String(params[4] ?? ""),
        ref_id: params[5] ?? null,
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("INSERT INTO stock_balances")) {
      return { results: [], success: true, meta: { changes: 1 } };
    }
    throw new Error(`Unexpected SQL in FakeD1Database: ${sql}`);
  }
}

function makeEnv(db: FakeD1Database): Env {
  return {
    DB: db,
    ASSETS: {
      fetch: async () => new Response("<html>SPA</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    },
  };
}

async function rpcCall(env: Env, cmd: string, args: Record<string, unknown> = {}, token?: string) {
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

describe("Cloudflare Worker D1 inventory & operator contract (Issue #89)", () => {
  it("returns inventory queries filtered by active company for populated vs empty companies", async () => {
    const db = new FakeD1Database();
    const env = makeEnv(db);

    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { token: string };
    const token = loginBody.token;

    // Company 1 (populated)
    for (const [cmd, minCount] of [
      ["list_products", 1],
      ["list_suppliers", 1],
      ["list_warehouses", 1],
      ["list_stock_locations", 1],
      ["list_stock_balances", 1],
      ["list_inventory_movements", 1],
    ] as const) {
      const res = await rpcCall(env, cmd, {}, token);
      expect(res.status).toBe(200);
      const rows = (await res.json()) as Row[];
      expect(rows.length).toBeGreaterThanOrEqual(minCount);
    }

    // Switch to Company 2 (empty) -> zero cross-tenant leakage
    const switchRes = await rpcCall(env, "set_active_company", { company_id: 2 }, token);
    expect(switchRes.status).toBe(200);

    for (const cmd of [
      "list_products",
      "list_suppliers",
      "list_warehouses",
      "list_stock_locations",
      "list_stock_balances",
      "list_inventory_movements",
    ]) {
      const res = await rpcCall(env, cmd, {}, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    }
  });

  it("supports /api/v1/operator/products with auth codes, tenant isolation, and write permissions", async () => {
    const db = new FakeD1Database();
    const env = makeEnv(db);

    // Unauthenticated -> 401 JSON (never SPA HTML 200)
    const unauth = await worker.fetch(new Request("https://crm.nix-0.com/api/v1/operator/products"), env);
    expect(unauth.status).toBe(401);
    const unauthBody = (await unauth.json()) as { code: string };
    expect(unauthBody.code).toBe("operator_unauthorized");

    // Login as admin operator for HEXA (company 1)
    const loginRes = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant_code: "HEXA", username: "admin", password: "1234" }),
      }),
      env,
    );
    expect(loginRes.status).toBe(200);
    const adminSession = (await loginRes.json()) as { token: string };

    const catalogRes = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/products", {
        headers: { Authorization: `Bearer ${adminSession.token}` },
      }),
      env,
    );
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as { data: Row[] };
    expect(catalog.data).toHaveLength(1);
    expect(catalog.data[0].sku).toBe("HEX-01");

    // Empty company operator sees empty catalog
    const emptyToken = "empty-operator-token";
    db.sessions.push({
      token_hash: tokenDigest(emptyToken),
      user_id: 1,
      active_company_id: 2,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const emptyCatalogRes = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/products", {
        headers: { Authorization: `Bearer ${emptyToken}` },
      }),
      env,
    );
    expect(emptyCatalogRes.status).toBe(200);
    expect(await emptyCatalogRes.json()).toEqual({ data: [] });

    // Non-admin operator cannot create products -> 403
    const cajeroLogin = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant_code: "HEXA", username: "cajero", password: "0000" }),
      }),
      env,
    );
    const cajeroSession = (await cajeroLogin.json()) as { token: string };
    const forbiddenWrite = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/products", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cajeroSession.token}`,
        },
        body: JSON.stringify({ sku: "NEW-1", name: "Bloqueado", stock: 2, price_cents: 1000 }),
      }),
      env,
    );
    expect(forbiddenWrite.status).toBe(403);
  });

  it("returns 500 (not 401) when D1 fails and 404 on unknown /api routes", async () => {
    const db = new FakeD1Database();
    const env = makeEnv(db);

    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };

    db.failOnQuery = /FROM suppliers/;
    const failedRes = await rpcCall(env, "list_suppliers", {}, token);
    expect(failedRes.status).toBe(500);
    const errBody = (await failedRes.json()) as { error: string };
    expect(errBody.error).toContain("D1 simulated query error");

    const unknownApi = await worker.fetch(new Request("https://crm.nix-0.com/api/v1/nonexistent"), env);
    expect(unknownApi.status).toBe(404);
  });

  it("supports create_sale RPC and idempotent POST /api/v1/operator/sales", async () => {
    const db = new FakeD1Database();
    db.products.push({
      id: 11,
      company_id: 1,
      sku: "DRAFT-01",
      name: "Borrador",
      description: "",
      category: "Redes",
      stock: 5,
      min_stock: 1,
      cost_cents: 1000,
      price_cents: 2000,
      vat_rate: 21,
      active: 1,
      publication_status: "draft",
      sales_policy: "own_stock",
      supplier_source_status: "not_applicable",
      supply_status: "not_applicable",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    const env = makeEnv(db);

    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };

    // Unpublished product must be rejected cleanly with 409
    const badPub = await rpcCall(
      env,
      "create_sale",
      { lines: [{ product_id: 11, qty: 1 }], notes: "Draft attempt" },
      token,
    );
    expect(badPub.status).toBe(409);

    // Valid RPC sale decrements stock and creates cash movement
    const saleRes = await rpcCall(
      env,
      "create_sale",
      { lines: [{ product_id: 10, qty: 2 }], customer_id: 60, notes: "Mostrador" },
      token,
    );
    expect(saleRes.status).toBe(200);
    const createdSale = (await saleRes.json()) as {
      id: number;
      number: string;
      total_cents: number;
      customer_name: string;
      lines: Row[];
    };
    expect(createdSale.total_cents).toBe(15800);
    expect(createdSale.customer_name).toBe("Cliente Test");
    expect(createdSale.lines).toHaveLength(1);
    expect(db.products.find((p) => p.id === 10)?.stock).toBe(6);
    expect(db.cashMovements).toHaveLength(1);

    // Operator endpoint: cajero login
    const opLogin = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant_code: "HEXA", username: "cajero", password: "0000" }),
      }),
      env,
    );
    expect(opLogin.status).toBe(200);
    const opToken = ((await opLogin.json()) as { token: string }).token;

    // Missing Idempotency-Key -> 400
    const missingKey = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/sales", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${opToken}` },
        body: JSON.stringify({ lines: [{ product_id: 10, qty: 1 }] }),
      }),
      env,
    );
    expect(missingKey.status).toBe(400);

    // Valid POST with Idempotency-Key -> 201 and decrements stock to 5
    const opBody = JSON.stringify({ lines: [{ product_id: 10, qty: 1 }], notes: "Operador móvil" });
    const firstPost = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/sales", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opToken}`,
          "Idempotency-Key": "op-sale-1",
        },
        body: opBody,
      }),
      env,
    );
    expect(firstPost.status).toBe(201);
    const firstJson = (await firstPost.json()) as { id: number; number: string; total_cents: number };
    expect(firstJson.total_cents).toBe(7900);
    expect(db.products.find((p) => p.id === 10)?.stock).toBe(5);

    // Duplicate retry with same key + same body -> 201 replay without double deduction
    const replay = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/sales", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opToken}`,
          "Idempotency-Key": "op-sale-1",
        },
        body: opBody,
      }),
      env,
    );
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(firstJson);
    expect(db.products.find((p) => p.id === 10)?.stock).toBe(5);

    // Reuse key with different payload -> 409 conflict
    const conflict = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/sales", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opToken}`,
          "Idempotency-Key": "op-sale-1",
        },
        body: JSON.stringify({ lines: [{ product_id: 10, qty: 2 }] }),
      }),
      env,
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { code: string }).code).toBe("idempotency_conflict");
  });
});
