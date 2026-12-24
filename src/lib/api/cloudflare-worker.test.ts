import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { encryptOAuthPayload } from "../ai/oauth-crypto";
import { clearOpenAiJwksCache } from "../ai/openai-oauth";
import worker, { type D1Database, type D1PreparedStatement, type D1Result, type Env } from "../../../workers/cloudflare/src/index";
import { remoteOperatorApi } from "./remote-operator";

const _verifyGeneratedEnvCompatible: Cloudflare.Env extends Env ? true : never = true;
void _verifyGeneratedEnvCompatible;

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
  openaiOAuthStates: Row[] = [];
  openaiOAuthConnections: Row[] = [];
  settings: Row[] = [
    { key: "shop_name", value: "Hexa" },
    { key: "ollama_model", value: "" },
    { key: "ollama_url", value: "" },
    { key: "default_vat", value: "21" },
    { key: "idle_timeout_minutes", value: "15" },
  ];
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
      raw: async <T = unknown[]>(options?: { columnNames?: boolean }) => {
        const res = await db.execute(query, values);
        const rows = res.results;
        if (options?.columnNames && rows.length > 0) {
          return [Object.keys(rows[0]!), ...rows.map((r) => Object.values(r))] as T[];
        }
        return rows.map((r) => Object.values(r)) as T[];
      },
    });
    return stmt([]);
  }

  async batch<T = Row>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const out: D1Result<T>[] = [];
    for (const s of statements) out.push(await s.run<T>());
    return out;
  }

  async execute(rawQuery: string, params: unknown[]): Promise<D1Result<Row>> {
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
    if (
      sql.includes("FROM companies WHERE active = 1") &&
      !sql.includes("JOIN company_members")
    ) {
      let rows = this.companies.filter((c) => c.active === 1).sort((a, b) => Number(a.id) - Number(b.id));
      if (sql.includes("AND id > ?")) {
        const afterId = Number(params[0]);
        const limit = Number(params[1]);
        rows = rows.filter((c) => Number(c.id) > afterId).slice(0, limit);
      }
      return { results: rows, success: true, meta: {} };
    }
    if (sql.startsWith("SELECT company_id, user_id, role FROM company_members WHERE user_id = ?")) {
      const uid = Number(params[0]);
      let rows = this.companyMembers
        .filter((m) => Number(m.user_id) === uid)
        .sort((a, b) => Number(a.company_id) - Number(b.company_id));
      if (sql.includes("AND company_id > ?")) {
        const afterCid = Number(params[1]);
        const limit = Number(params[2]);
        rows = rows.filter((m) => Number(m.company_id) > afterCid).slice(0, limit);
      }
      return { results: rows, success: true, meta: {} };
    }
    if (sql.includes("FROM companies c JOIN company_members m ON m.company_id = c.id WHERE m.user_id = ?") || sql.startsWith("SELECT c.* FROM companies c JOIN company_members m ON m.company_id=c.id WHERE m.user_id=?")) {
      const uid = Number(params[0]);
      const ids = new Set(this.companyMembers.filter((m) => m.user_id === uid).map((m) => m.company_id));
      const includeLogo = sql.includes("c.logo_data_url") || sql.includes("SELECT c.*");
      let rows = this.companies
        .filter((c) => ids.has(c.id) && c.active === 1)
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map((c) => (includeLogo ? c : { ...c, logo_data_url: undefined }));
      if (sql.includes("AND c.id > ?")) {
        const afterCid = Number(params[1]);
        const limit = Number(params[2]);
        rows = rows.filter((c) => Number(c.id) > afterCid).slice(0, limit);
      }
      return { results: rows, success: true, meta: {} };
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
    if (sql.startsWith("SELECT trade_name FROM companies WHERE id = ?")) {
      const c = this.companies.find((row) => row.id === params[0]);
      return { results: c ? [{ trade_name: c.trade_name }] : [], success: true, meta: {} };
    }
    if (sql === "SELECT key,value FROM settings" || sql.startsWith("SELECT key, value FROM settings WHERE key > ?")) {
      const sorted = [...this.settings].sort((a, b) => String(a.key).localeCompare(String(b.key)));
      if (sql.includes("WHERE key > ?")) {
        const afterKey = String(params[0] ?? "");
        const limit = Number(params[1] ?? 100);
        return {
          results: sorted.filter((r) => String(r.key) > afterKey).slice(0, limit),
          success: true,
          meta: {},
        };
      }
      return { results: sorted, success: true, meta: {} };
    }
    if (sql.startsWith("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")) {
      const key = String(params[0]);
      const value = String(params[1]);
      const existing = this.settings.find((row) => row.key === key);
      if (existing) existing.value = value;
      else this.settings.push({ key, value });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.includes("AS sales_today_cents")) {
      const cid = Number(params[0]);
      const today = new Date().toISOString().slice(0, 10);
      const rows = this.sales.filter(
        (s) =>
          s.company_id === cid &&
          (s.status === "completed" || s.status === "partially_returned") &&
          String(s.sold_at ?? "").slice(0, 10) === today,
      );
      return {
        results: [
          {
            sales_today_cents: rows.reduce(
              (sum, s) => sum + Number(s.total_cents ?? 0) - Number(s.refunded_cents ?? 0),
              0,
            ),
            sales_today_count: rows.length,
          },
        ],
        success: true,
        meta: {},
      };
    }
    if (sql.includes("AS sales_yesterday_cents")) {
      const cid = Number(params[0]);
      const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
      const rows = this.sales.filter(
        (s) =>
          s.company_id === cid &&
          (s.status === "completed" || s.status === "partially_returned") &&
          String(s.sold_at ?? "").slice(0, 10) === yesterday,
      );
      return {
        results: [
          {
            sales_yesterday_cents: rows.reduce(
              (sum, s) => sum + Number(s.total_cents ?? 0) - Number(s.refunded_cents ?? 0),
              0,
            ),
          },
        ],
        success: true,
        meta: {},
      };
    }
    if (sql.includes("AS sales_month_cents")) {
      const cid = Number(params[0]);
      const month = new Date().toISOString().slice(0, 7);
      const rows = this.sales.filter(
        (s) =>
          s.company_id === cid &&
          (s.status === "completed" || s.status === "partially_returned") &&
          String(s.sold_at ?? "").slice(0, 7) === month,
      );
      return {
        results: [
          {
            sales_month_cents: rows.reduce(
              (sum, s) => sum + Number(s.total_cents ?? 0) - Number(s.refunded_cents ?? 0),
              0,
            ),
            sales_month_count: rows.length,
            vat_month_cents: rows.reduce((sum, s) => sum + Number(s.vat_cents ?? 0), 0),
            base_month_cents: rows.reduce((sum, s) => sum + Number(s.subtotal_cents ?? 0), 0),
          },
        ],
        success: true,
        meta: {},
      };
    }
    if (sql.includes("AS balance") && sql.includes("FROM cash_movements WHERE company_id = ?")) {
      const cid = Number(params[0]);
      const balance = this.cashMovements
        .filter((m) => m.company_id === cid)
        .reduce(
          (sum, m) =>
            sum + (m.kind === "expense" ? -Math.abs(Number(m.amount_cents ?? 0)) : Math.abs(Number(m.amount_cents ?? 0))),
          0,
        );
      return { results: [{ balance }], success: true, meta: {} };
    }
    if (
      (sql.includes("FROM products") && sql.includes("WHERE company_id = ?")) &&
      !sql.includes("WHERE id = ? AND company_id = ?")
    ) {
      const cid = Number(params[0]);
      let rows = this.products.filter((p) => p.company_id === cid);
      if (sql.includes("AND active = 1")) {
        rows = rows.filter((p) => Number(p.active) === 1);
      }
      if (sql.includes("AND stock <= min_stock")) {
        rows = rows.filter((p) => Number(p.stock) <= Number(p.min_stock));
      }
      if (sql.includes("ORDER BY name COLLATE NOCASE ASC, id ASC")) {
        rows = [...rows].sort((a, b) => {
          const cmp = String(a.name ?? "").localeCompare(String(b.name ?? ""), undefined, { sensitivity: "accent" });
          return cmp !== 0 ? cmp : Number(a.id) - Number(b.id);
        });
        let pIdx = 1;
        if (sql.includes("name COLLATE NOCASE > ?")) {
          const curName = String(params[pIdx++] ?? "");
          pIdx++;
          const curId = Number(params[pIdx++] ?? 0);
          rows = rows.filter((r) => {
            const cmp = String(r.name ?? "").localeCompare(curName, undefined, { sensitivity: "accent" });
            return cmp > 0 || (cmp === 0 && Number(r.id) > curId);
          });
        }
        const limit = Number(params[pIdx] ?? 100);
        rows = rows.slice(0, limit);
      } else if (sql.includes("ORDER BY updated_at DESC, id DESC")) {
        rows = [...rows].sort((a, b) => {
          const cmp = String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
          return cmp !== 0 ? cmp : Number(b.id) - Number(a.id);
        });
        let pIdx = 1;
        if (sql.includes("updated_at < ?")) {
          const curUpdated = String(params[pIdx++] ?? "");
          pIdx++;
          const curId = Number(params[pIdx++] ?? 0);
          rows = rows.filter((r) => {
            const u = String(r.updated_at ?? "");
            return u < curUpdated || (u === curUpdated && Number(r.id) < curId);
          });
        }
        const limit = Number(params[pIdx] ?? 100);
        rows = rows.slice(0, limit);
      } else if (sql.includes("AND id > ?")) {
        const afterId = Number(params[1] ?? 0);
        const limit = Number(params[2] ?? 100);
        rows = rows.filter((r) => Number(r.id) > afterId).sort((a, b) => Number(a.id) - Number(b.id)).slice(0, limit);
      }
      return { results: rows, success: true, meta: {} };
    }
    if (sql.includes("FROM suppliers WHERE company_id = ?")) {
      const cid = Number(params[0]);
      let rows = this.suppliers
        .filter((s) => s.company_id === cid)
        .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")) || Number(a.id) - Number(b.id));
      let pIdx = 1;
      if (sql.includes("name COLLATE NOCASE > ?")) {
        const curName = String(params[pIdx++] ?? "");
        pIdx++;
        const curId = Number(params[pIdx++] ?? 0);
        rows = rows.filter((r) => {
          const cmp = String(r.name ?? "").localeCompare(curName);
          return cmp > 0 || (cmp === 0 && Number(r.id) > curId);
        });
      }
      const limit = Number(params[pIdx] ?? 100);
      return { results: rows.slice(0, limit), success: true, meta: {} };
    }
    if (sql.includes("FROM warehouses WHERE company_id = ?") && !sql.includes("code = 'WH-MAIN'")) {
      const cid = Number(params[0]);
      let rows = this.warehouses.filter((w) => w.company_id === cid);
      const limit = Number(params[params.length - 1] ?? 100);
      if (sql.includes("is_default < ?")) {
        const curDef = Number(params[1]);
        const curName = String(params[3]);
        const curId = Number(params[5]);
        rows = rows.filter((r) => Number(r.is_default ?? 0) < curDef || (Number(r.is_default ?? 0) === curDef && (String(r.name ?? "") > curName || (String(r.name ?? "") === curName && Number(r.id) > curId))));
      }
      return { results: rows.slice(0, limit), success: true, meta: {} };
    }
    if (sql.includes("FROM stock_locations WHERE company_id = ?") && !sql.includes("is_default = 1") && !sql.includes("code = 'LOC-MAIN'")) {
      const cid = Number(params[0]);
      let rows = this.stockLocations.filter((l) => l.company_id === cid);
      const limit = Number(params[params.length - 1] ?? 100);
      return { results: rows.slice(0, limit), success: true, meta: {} };
    }
    if (sql.includes("FROM stock_balances sb")) {
      const cid = Number(params[0]);
      let rows = this.stockBalances
        .filter((b) => b.company_id === cid)
        .map((b) => {
          const loc = this.stockLocations.find((l) => l.id === b.location_id);
          return { ...b, location_name: loc?.name ?? "", warehouse_id: loc?.warehouse_id ?? null };
        });
      const limit = Number(params[params.length - 1] ?? 100);
      return { results: rows.slice(0, limit), success: true, meta: {} };
    }
    if (sql.includes("FROM inventory_movements im")) {
      const cid = Number(params[0]);
      let rows = this.inventoryMovements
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
        });
      const limit = Number(params[params.length - 1] ?? 100);
      return { results: rows.slice(0, limit), success: true, meta: {} };
    }
    if (sql.includes("FROM customers WHERE company_id = ?")) {
      const cid = Number(params[0]);
      let rows = this.customers.filter((c) => Number(c.company_id) === cid);
      if (sql.includes("ORDER BY name COLLATE NOCASE ASC, id ASC")) {
        rows = [...rows].sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")) || Number(a.id) - Number(b.id));
        let pIdx = 1;
        if (sql.includes("name COLLATE NOCASE > ?")) {
          const curName = String(params[pIdx++] ?? "");
          pIdx++;
          const curId = Number(params[pIdx++] ?? 0);
          rows = rows.filter((r) => String(r.name ?? "") > curName || (String(r.name ?? "") === curName && Number(r.id) > curId));
        }
        rows = rows.slice(0, Number(params[pIdx] ?? 100));
      } else if (sql.includes("ORDER BY created_at DESC, id DESC")) {
        rows = [...rows].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) || Number(b.id) - Number(a.id));
        let pIdx = 1;
        if (sql.includes("created_at < ?")) {
          const curCreated = String(params[pIdx++] ?? "");
          pIdx++;
          const curId = Number(params[pIdx++] ?? 0);
          rows = rows.filter((r) => String(r.created_at ?? "") < curCreated || (String(r.created_at ?? "") === curCreated && Number(r.id) < curId));
        }
        rows = rows.slice(0, Number(params[pIdx] ?? 100));
      }
      return { results: rows, success: true, meta: {} };
    }
    if (sql.includes("FROM cash_movements cm")) {
      const cid = Number(params[0]);
      let rows = this.cashMovements
        .filter((m) => Number(m.company_id) === cid)
        .map((m): Row => {
          const sale = this.sales.find((s) => s.id === m.sale_id);
          return { ...m, sale_number: sale?.number ?? null };
        })
        .sort((a, b) => String(b.occurred_at ?? "").localeCompare(String(a.occurred_at ?? "")) || Number(b.id) - Number(a.id));
      let pIdx = 1;
      if (sql.includes("cm.occurred_at < ?")) {
        const curOcc = String(params[pIdx++] ?? "");
        pIdx++;
        const curId = Number(params[pIdx++] ?? 0);
        rows = rows.filter((r) => String(r.occurred_at ?? "") < curOcc || (String(r.occurred_at ?? "") === curOcc && Number(r.id) < curId));
      }
      rows = rows.slice(0, Number(params[pIdx] ?? 100));
      return { results: rows, success: true, meta: {} };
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
      (sql.startsWith("SELECT id, name, stock, price_cents, vat_rate, active, publication_status, sales_policy") &&
        sql.includes("FROM products WHERE id = ? AND company_id = ?"))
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
    if (sql.startsWith("SELECT COUNT(*) AS count FROM sales WHERE company_id = ? AND sold_at >= ?")) {
      const cid = Number(params[0]);
      return { results: [{ count: this.sales.filter((s) => s.company_id === cid).length }], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT id FROM sales WHERE number = ?")) {
      const row = this.sales.find((s) => s.number === params[0]);
      return { results: row ? [{ id: row.id }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT id FROM sales WHERE company_id = ? AND number = ?")) {
      const row = this.sales.find((s) => s.company_id === Number(params[0]) && s.number === params[1]);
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
    if (
      sql.includes("FROM sales s LEFT JOIN customers c")
    ) {
      const hasSaleId = sql.includes("WHERE s.id = ? AND s.company_id = ?");
      let rows = this.sales
        .filter((s) => (hasSaleId ? s.id === Number(params[0]) && s.company_id === Number(params[1]) : s.company_id === Number(params[0])))
        .map((s): Row => {
          const cust = this.customers.find((c) => c.id === s.customer_id);
          return { ...s, customer_name: cust?.name ?? null };
        });
      if (!hasSaleId && sql.includes("ORDER BY s.sold_at DESC")) {
        rows = [...rows].sort((a, b) => String(b.sold_at ?? "").localeCompare(String(a.sold_at ?? "")) || Number(b.id) - Number(a.id));
        let pIdx = 1;
        if (sql.includes("s.sold_at < ?")) {
          const curSoldAt = String(params[pIdx++] ?? "");
          pIdx++;
          const curId = Number(params[pIdx++] ?? 0);
          rows = rows.filter((r) => String(r.sold_at ?? "") < curSoldAt || (String(r.sold_at ?? "") === curSoldAt && Number(r.id) < curId));
        }
        if (sql.includes("LIMIT ?")) {
          rows = rows.slice(0, Number(params[pIdx] ?? 100));
        }
      }
      return { results: rows, success: true, meta: {} };
    }
    if (sql.includes("FROM sale_lines sl JOIN products p ON p.id = sl.product_id")) {
      const sid = Number(params[0]);
      let rows = this.saleLines
        .filter((sl) => sl.sale_id === sid)
        .map((sl): Row => {
          const prod = this.products.find((p) => p.id === sl.product_id);
          return { ...sl, product_name: prod?.name ?? "" };
        })
        .sort((a, b) => Number(a.id) - Number(b.id));
      if (sql.includes("sl.id > ?")) {
        const afterId = Number(params[1] ?? 0);
        const limit = Number(params[2] ?? 100);
        rows = rows.filter((r) => Number(r.id) > afterId).slice(0, limit);
      }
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
    if (sql.startsWith("SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?")) {
      const uid = Number(params[0]);
      const cid = String(params[1]);
      const row = this.openaiOAuthConnections.find(
        (r) => Number(r.user_id) === uid && String(r.client_id) === cid,
      );
      return { results: row ? [row] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ? ORDER BY updated_at DESC")) {
      const uid = Number(params[0]);
      const matches = this.openaiOAuthConnections
        .filter((r) => Number(r.user_id) === uid)
        .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
      const row = matches[0];
      return { results: row ? [row] : [], success: true, meta: {} };
    }
    if (sql.startsWith("SELECT account_sub FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?")) {
      const uid = Number(params[0]);
      const cid = String(params[1]);
      const row = this.openaiOAuthConnections.find(
        (r) => Number(r.user_id) === uid && String(r.client_id) === cid,
      );
      return { results: row ? [{ account_sub: row.account_sub }] : [], success: true, meta: {} };
    }
    if (sql.startsWith("DELETE FROM openai_oauth_states WHERE datetime(expires_at) <= CURRENT_TIMESTAMP")) {
      const now = Date.now();
      this.openaiOAuthStates = this.openaiOAuthStates.filter((r) => Date.parse(String(r.expires_at)) > now);
      return { results: [], success: true, meta: { changes: 0 } };
    }
    if (sql.startsWith("INSERT INTO openai_oauth_states (")) {
      this.openaiOAuthStates.push({
        state: String(params[0]),
        user_id: Number(params[1]),
        company_id: Number(params[2]),
        code_verifier: String(params[3]),
        nonce: String(params[4]),
        redirect_uri: String(params[5]),
        client_id: String(params[6]),
        ext_agent_host_id: String(params[7] ?? ""),
        expires_at: String(params[8]),
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("SELECT state, user_id, code_verifier, nonce, redirect_uri, client_id, ext_agent_host_id, expires_at FROM openai_oauth_states WHERE state = ?")) {
      const row = this.openaiOAuthStates.find((r) => r.state === String(params[0]));
      return { results: row ? [row] : [], success: true, meta: {} };
    }
    if (sql.startsWith("DELETE FROM openai_oauth_states WHERE state = ?")) {
      const before = this.openaiOAuthStates.length;
      this.openaiOAuthStates = this.openaiOAuthStates.filter((r) => r.state !== String(params[0]));
      return { results: [], success: true, meta: { changes: before - this.openaiOAuthStates.length } };
    }
    if (sql.startsWith("INSERT INTO openai_oauth_connections")) {
      const uid = Number(params[0]);
      const cid = String(params[1]);
      const next = {
        user_id: uid,
        client_id: cid,
        ext_agent_host_id: String(params[2] ?? ""),
        account_email: String(params[3] ?? ""),
        account_sub: String(params[4] ?? ""),
        granted_scopes: String(params[5] ?? ""),
        token_ciphertext: String(params[6]),
        id_token_ciphertext: String(params[7] ?? ""),
        expires_at: Number(params[8]),
        updated_at: new Date().toISOString(),
      };
      const idx = this.openaiOAuthConnections.findIndex(
        (r) => Number(r.user_id) === uid && String(r.client_id) === cid,
      );
      if (idx >= 0) this.openaiOAuthConnections[idx] = next;
      else this.openaiOAuthConnections.push(next);
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE openai_oauth_connections SET token_ciphertext = ?")) {
      const uid = Number(params[3]);
      const cid = String(params[4]);
      const expectedCipher = String(params[5]);
      const existing = this.openaiOAuthConnections.find(
        (r) =>
          Number(r.user_id) === uid &&
          String(r.client_id) === cid &&
          String(r.token_ciphertext) === expectedCipher,
      );
      if (existing) {
        existing.token_ciphertext = String(params[0]);
        existing.granted_scopes = String(params[1]);
        existing.expires_at = Number(params[2]);
        existing.updated_at = new Date().toISOString();
      }
      return { results: [], success: true, meta: { changes: existing ? 1 : 0 } };
    }
    if (sql.startsWith("DELETE FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?")) {
      const uid = Number(params[0]);
      const cid = String(params[1]);
      const before = this.openaiOAuthConnections.length;
      this.openaiOAuthConnections = this.openaiOAuthConnections.filter(
        (r) => !(Number(r.user_id) === uid && String(r.client_id) === cid),
      );
      return { results: [], success: true, meta: { changes: before - this.openaiOAuthConnections.length } };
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

  it("supports AI health, settings persistence, RPC ai_chat, and streaming /api/ai/stream with OpenAI", async () => {
    const db = new FakeD1Database();
    const env = makeEnv(db);

    // Unauthenticated stream -> 401
    const unauthStream = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
      }),
      env,
    );
    expect(unauthStream.status).toBe(401);

    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };

    // Default unconfigured health + 503 stream
    const unconfHealth = await rpcCall(env, "ollama_health", {}, token);
    expect(unconfHealth.status).toBe(200);
    expect(await unconfHealth.json()).toMatchObject({
      ok: false,
      provider: "unconfigured",
      openai_key_configured: false,
    });

    const unconfStream = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
      }),
      env,
    );
    expect(unconfStream.status).toBe(503);

    // Settings validation & persistence
    const badProvider = await rpcCall(
      env,
      "update_settings",
      { partial: { ai_provider: "invalid" } },
      token,
    );
    expect(badProvider.status).toBe(400);

    const updatedSettingsRes = await rpcCall(
      env,
      "update_settings",
      {
        partial: {
          ai_provider: "openai",
          openai_model: "gpt-5.4-mini",
          openai_base_url: "https://api.openai.com/v1/",
        },
      },
      token,
    );
    expect(updatedSettingsRes.status).toBe(200);
    expect(await updatedSettingsRes.json()).toMatchObject({
      ai_provider: "openai",
      openai_model: "gpt-5.4-mini",
      openai_base_url: "https://api.openai.com/v1",
    });

    // Configure OpenAI secret on Worker env and mock upstream OpenAI fetch
    const envWithOpenAi: Env = { ...env, OPENAI_API_KEY: "sk-test-worker" };
    const originalFetch = globalThis.fetch;
    let capturedSystemPrompt = "";
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const targetUrl = String(input);
        if (targetUrl === "https://api.openai.com/v1/models") {
          return Response.json({ data: [{ id: "gpt-5.4-mini" }, { id: "gpt-4o-mini" }] });
        }
        if (targetUrl === "https://api.openai.com/v1/chat/completions") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as {
            stream?: boolean;
            messages?: Array<{ role: string; content: string }>;
          };
          capturedSystemPrompt = payload.messages?.[0]?.content ?? "";
          if (payload.stream) {
            const enc = new TextEncoder();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Router "}}]}\n\n'));
                  controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Industrial en stock."}}]}\n\n'));
                  controller.enqueue(enc.encode("data: [DONE]\n\n"));
                  controller.close();
                },
              }),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }
          return Response.json({
            model: "gpt-5.4-mini",
            choices: [{ message: { content: "Tienes 8 unidades de Router Industrial." } }],
          });
        }
        throw new Error(`Unexpected external fetch: ${targetUrl}`);
      }) as typeof fetch;

      const healthRes = await rpcCall(envWithOpenAi, "ollama_health", {}, token);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        provider: "openai",
        active_model: "gpt-5.4-mini",
        openai_key_configured: true,
        models: ["gpt-5.4-mini", "gpt-4o-mini"],
      });

      const chatRes = await rpcCall(
        envWithOpenAi,
        "ai_chat",
        { messages: [{ role: "user", content: "¿Qué stock hay?" }] },
        token,
      );
      expect(chatRes.status).toBe(200);
      expect(await chatRes.json()).toEqual({
        reply: "Tienes 8 unidades de Router Industrial.",
        model: "gpt-5.4-mini",
        offline: false,
      });
      expect(capturedSystemPrompt).toContain("Router Industrial");

      const streamRes = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ messages: [{ role: "user", content: "Resume stock" }] }),
        }),
        envWithOpenAi,
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("Content-Type")).toContain("text/event-stream");
      const sseBody = await streamRes.text();
      expect(sseBody).toContain('data: {"content":"Router ","thinking":""}');
      expect(sseBody).toContain('data: {"content":"Industrial en stock.","thinking":""}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("supports full ChatGPT OAuth (PKCE connect -> encrypted D1 storage -> /v1/responses stream -> disconnect)", async () => {
    const db = new FakeD1Database();
    const envWithoutKey = makeEnv(db);

    const loginRes = await rpcCall(envWithoutKey, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };

    // Fail closed when encryption master key is absent
    const noKeyConnect = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/openai/connect", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      envWithoutKey,
    );
    expect(noKeyConnect.status).toBe(503);

    clearOpenAiJwksCache();
    const envPausedPublic: Env = {
      ...envWithoutKey,
      HEXA_MASTER_ENCRYPTION_KEY: "test-encryption-secret-for-d1",
      OPENAI_OAUTH_CLIENT_ID: "oaiapp_test_crm",
    };

    // Public HTTPS domain is paused by default until OPENAI_OAUTH_PUBLIC_ENABLED=1
    const pausedStatus = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/openai/status", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      envPausedPublic,
    );
    expect(pausedStatus.status).toBe(200);
    expect(await pausedStatus.json()).toMatchObject({
      connected: false,
      public_enabled: false,
      mode: "registered",
    });

    const pausedConnect = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/openai/connect", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      envPausedPublic,
    );
    expect(pausedConnect.status).toBe(503);
    expect(((await pausedConnect.json()) as { error: string }).error).toMatch(/pausado/i);

    const pausedCallback = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/openai/callback?state=s1&code=c1"),
      envPausedPublic,
    );
    expect(pausedCallback.status).toBe(503);

    // Loopback remains active even when OPENAI_OAUTH_PUBLIC_ENABLED is unset
    const loopbackStatus = await worker.fetch(
      new Request("http://127.0.0.1:1420/api/ai/openai/status", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      envPausedPublic,
    );
    expect(loopbackStatus.status).toBe(200);
    expect(await loopbackStatus.json()).toMatchObject({
      public_enabled: true,
    });

    const envOAuth: Env = {
      ...envWithoutKey,
      HEXA_MASTER_ENCRYPTION_KEY: "test-encryption-secret-for-d1",
      OPENAI_OAUTH_CLIENT_ID: "oaiapp_test_crm",
      OPENAI_OAUTH_PUBLIC_ENABLED: "1",
    };

    const statusBefore = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/openai/status", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      envOAuth,
    );
    expect(statusBefore.status).toBe(200);
    expect(await statusBefore.json()).toMatchObject({
      connected: false,
      mode: "registered",
      client_id_configured: true,
      encryption_key_configured: true,
    });

    const connectRes = await worker.fetch(
      new Request("https://crm.nix-0.com/api/ai/openai/connect", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      envOAuth,
    );
    expect(connectRes.status).toBe(200);
    const { authorization_url } = (await connectRes.json()) as { authorization_url: string };
    const authUrl = new URL(authorization_url);
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    expect(authUrl.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");

    const rsaPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const rsaPubJwk = (await crypto.subtle.exportKey("jwk", rsaPair.publicKey)) as JsonWebKey & {
      kid?: string;
      use?: string;
      alg?: string;
    };
    rsaPubJwk.kid = "cf-test-key";
    rsaPubJwk.use = "sig";
    rsaPubJwk.alg = "RS256";
    const nowSec = Math.floor(Date.now() / 1000);
    const headerB64 = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: "cf-test-key" }),
    ).toString("base64url");
    const idTokenPayload = Buffer.from(
      JSON.stringify({
        iss: "https://auth.openai.com",
        aud: "oaiapp_test_crm",
        email: "socio@empresa.es",
        sub: "acct_1",
        nonce,
        iat: nowSec,
        exp: nowSec + 300,
      }),
    ).toString("base64url");
    const sigBytes = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        rsaPair.privateKey,
        new TextEncoder().encode(`${headerB64}.${idTokenPayload}`),
      ),
    );
    const mockIdToken = `${headerB64}.${idTokenPayload}.${Buffer.from(sigBytes).toString("base64url")}`;

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        if (target === "https://auth.openai.com/.well-known/openid-configuration") {
          return Response.json({
            issuer: "https://auth.openai.com",
            jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
          });
        }
        if (target === "https://auth.openai.com/.well-known/jwks.json") {
          return Response.json({ keys: [rsaPubJwk] });
        }
        if (target === "https://auth.openai.com/api/accounts/oauth/token") {
          return Response.json({
            access_token: "chatgpt-oauth-secret-access",
            refresh_token: "chatgpt-oauth-secret-refresh",
            expires_in: 3600,
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            id_token: mockIdToken,
          });
        }
        if (target === "https://api.openai.com/v1/models") {
          expect((init?.headers as Record<string, string>)?.Authorization).toBe(
            "Bearer chatgpt-oauth-secret-access",
          );
          return Response.json({
            models: [{ slug: "gpt-5.4-mini", visibility: "list" }],
          });
        }
        if (target === "https://api.openai.com/v1/responses") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as {
            instructions?: string;
            store?: boolean;
            stream?: boolean;
          };
          expect(payload.store).toBe(false);
          expect(payload.stream).toBe(true);
          expect(payload.instructions).toContain("Router Industrial");
          const enc = new TextEncoder();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  enc.encode(
                    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ChatGPT OAuth listo"}\n\n',
                  ),
                );
                controller.enqueue(enc.encode('event: response.completed\ndata: {"type":"response.completed"}\n\n'));
                controller.close();
              },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }
        if (target === "https://auth.openai.com/api/accounts/oauth/revoke") {
          return new Response("", { status: 200 });
        }
        throw new Error(`Unexpected external fetch: ${target}`);
      }) as typeof fetch;

      const callbackRes = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/ai/openai/callback?state=${encodeURIComponent(state)}&code=code-ok`),
        envOAuth,
      );
      expect(callbackRes.status).toBe(200);
      expect(await callbackRes.text()).toContain("hexa-openai-oauth");

      // Encrypted D1 row must never contain raw tokens or id_token in plaintext
      expect(db.openaiOAuthConnections).toHaveLength(1);
      const storedCipher = String(db.openaiOAuthConnections[0].token_ciphertext);
      const storedIdTokenCipher = String(db.openaiOAuthConnections[0].id_token_ciphertext);
      expect(storedCipher.startsWith("v1.")).toBe(true);
      expect(storedCipher).not.toContain("chatgpt-oauth-secret-access");
      expect(storedCipher).not.toContain("chatgpt-oauth-secret-refresh");
      expect(storedIdTokenCipher.startsWith("v1.")).toBe(true);
      expect(storedIdTokenCipher).not.toContain(mockIdToken);

      const statusAfter = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/openai/status", {
          headers: { Authorization: `Bearer ${token}` },
        }),
        envOAuth,
      );
      expect(await statusAfter.json()).toMatchObject({
        connected: true,
        account_email: "socio@empresa.es",
        has_direct_plan_scope: true,
      });

      const healthRes = await rpcCall(envOAuth, "ollama_health", {}, token);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        provider: "openai_oauth",
        openai_oauth_connected: true,
        openai_oauth_email: "socio@empresa.es",
      });

      const streamRes = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ messages: [{ role: "user", content: "¿Todo bien?" }] }),
        }),
        envOAuth,
      );
      expect(streamRes.status).toBe(200);
      expect(await streamRes.text()).toContain('data: {"content":"ChatGPT OAuth listo","thinking":""}');

      const discRes = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/openai/disconnect", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }),
        envOAuth,
      );
      expect(discRes.status).toBe(200);
      expect(db.openaiOAuthConnections).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("enforces OIDC hardening: dynamic issued client_id, sub mismatch, JWKS rotation, CAS refresh, multi-user isolation, and public pause fallback", async () => {
    clearOpenAiJwksCache();
    const db = new FakeD1Database();
    const masterKey = "test-encryption-secret-for-d1-hardening";
    const envPublicEnabled: Env = {
      ...makeEnv(db),
      HEXA_MASTER_ENCRYPTION_KEY: masterKey,
      OPENAI_OAUTH_CLIENT_ID: "oaiapp_shared_crm",
      OPENAI_OAUTH_PUBLIC_ENABLED: "1",
    };

    const adminToken = ((await (await rpcCall(envPublicEnabled, "login", { username: "admin", pin: "1234" })).json()) as { token: string }).token;
    const cajeroToken = ((await (await rpcCall(envPublicEnabled, "login", { username: "cajero", pin: "0000" })).json()) as { token: string }).token;

    const makeRsaSigner = async (kid: string) => {
      const pair = await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );
      const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
        kid?: string;
        use?: string;
        alg?: string;
      };
      pubJwk.kid = kid;
      pubJwk.use = "sig";
      pubJwk.alg = "RS256";
      return {
        pubJwk,
        sign: async (claims: Record<string, unknown>) => {
          const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
          const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
          const sig = new Uint8Array(
            await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${header}.${body}`)),
          );
          return `${header}.${body}.${Buffer.from(sig).toString("base64url")}`;
        },
      };
    };

    const key1 = await makeRsaSigner("rot-k1");
    const key2 = await makeRsaSigner("rot-k2");
    let activeKeys: JsonWebKey[] = [key1.pubJwk];
    let jwksFetchCount = 0;

    const originalFetch = globalThis.fetch;
    try {
      // 1. Dynamic loopback callback without issued client_id must reject with 400
      const envLoopbackDyn: Env = {
        ...makeEnv(db),
        HEXA_MASTER_ENCRYPTION_KEY: masterKey,
      };
      const dynConnect = await worker.fetch(
        new Request("http://127.0.0.1:1420/api/ai/openai/connect", {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envLoopbackDyn,
      );
      expect(dynConnect.status).toBe(200);
      const dynState = new URL(((await dynConnect.json()) as { authorization_url: string }).authorization_url).searchParams.get("state")!;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u === "https://auth.openai.com/api/accounts/oauth/token") {
          return Response.json({
            access_token: "at-dyn",
            expires_in: 3600,
            // Missing client_id
            id_token: "a.b.c",
          });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const badDynCb = await worker.fetch(
        new Request(`http://127.0.0.1:1420/api/ai/openai/callback?state=${encodeURIComponent(dynState)}&code=dyn-code`),
        envLoopbackDyn,
      );
      expect(badDynCb.status).toBe(400);
      expect(db.openaiOAuthConnections).toHaveLength(0);

      // 2. Admin connects with key1, then JWKS rotates to key2 before cajero connects
      const connectAdmin1 = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/openai/connect", {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envPublicEnabled,
      );
      const adminAuthUrl = new URL(((await connectAdmin1.json()) as { authorization_url: string }).authorization_url);
      const adminState1 = adminAuthUrl.searchParams.get("state")!;
      const adminNonce1 = adminAuthUrl.searchParams.get("nonce")!;
      const nowSec = Math.floor(Date.now() / 1000);
      const adminToken1 = await key1.sign({
        iss: "https://auth.openai.com",
        aud: "oaiapp_shared_crm",
        sub: "sub_admin",
        email: "admin@tienda.es",
        nonce: adminNonce1,
        iat: nowSec,
        exp: nowSec + 300,
      });

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u === "https://auth.openai.com/.well-known/openid-configuration") {
          return Response.json({ issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/.well-known/jwks.json" });
        }
        if (u === "https://auth.openai.com/.well-known/jwks.json") {
          jwksFetchCount += 1;
          return Response.json({ keys: activeKeys });
        }
        if (u === "https://auth.openai.com/api/accounts/oauth/token") {
          return Response.json({
            access_token: "at_admin_1",
            refresh_token: "rt_admin_1",
            expires_in: 3600,
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            id_token: adminToken1,
          });
        }
        if (u === "https://auth.openai.com/api/accounts/oauth/revoke") {
          return new Response("", { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const adminCb1 = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/ai/openai/callback?state=${encodeURIComponent(adminState1)}&code=c-admin-1`),
        envPublicEnabled,
      );
      expect(adminCb1.status).toBe(200);
      expect(jwksFetchCount).toBe(1);

      // 3. Reconnecting admin with a different sub (without disconnect) must reject with 400 and keep sub_admin
      const connectAdminSwap = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/openai/connect", {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envPublicEnabled,
      );
      const swapAuthUrl = new URL(((await connectAdminSwap.json()) as { authorization_url: string }).authorization_url);
      const swapState = swapAuthUrl.searchParams.get("state")!;
      const swapNonce = swapAuthUrl.searchParams.get("nonce")!;
      const swapIdToken = await key1.sign({
        iss: "https://auth.openai.com",
        aud: "oaiapp_shared_crm",
        sub: "sub_intruder",
        email: "evil@tienda.es",
        nonce: swapNonce,
        iat: nowSec,
        exp: nowSec + 300,
      });

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u === "https://auth.openai.com/api/accounts/oauth/token") {
          return Response.json({
            access_token: "at_intruder",
            refresh_token: "rt_intruder",
            expires_in: 3600,
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            id_token: swapIdToken,
          });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const swapCb = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/ai/openai/callback?state=${encodeURIComponent(swapState)}&code=c-swap`),
        envPublicEnabled,
      );
      expect(swapCb.status).toBe(400);
      expect(await swapCb.text()).toContain("no coincide con la vinculada previamente");
      expect(db.openaiOAuthConnections[0].account_sub).toBe("sub_admin");
      expect(db.openaiOAuthConnections[0].account_email).toBe("admin@tienda.es");

      // 4. Rotate JWKS to key2 and connect cajero (user_id = 2) -> exercises JWKS cache refresh + multi-user isolation
      activeKeys = [key2.pubJwk];
      const connectCajero = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/openai/connect", {
          method: "POST",
          headers: { Authorization: `Bearer ${cajeroToken}` },
        }),
        envPublicEnabled,
      );
      const cajeroAuthUrl = new URL(((await connectCajero.json()) as { authorization_url: string }).authorization_url);
      const cajeroState = cajeroAuthUrl.searchParams.get("state")!;
      const cajeroNonce = cajeroAuthUrl.searchParams.get("nonce")!;
      const cajeroIdToken = await key2.sign({
        iss: "https://auth.openai.com",
        aud: "oaiapp_shared_crm",
        sub: "sub_cajero",
        email: "cajero@tienda.es",
        nonce: cajeroNonce,
        iat: nowSec,
        exp: nowSec + 300,
      });

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u === "https://auth.openai.com/.well-known/openid-configuration") {
          return Response.json({ issuer: "https://auth.openai.com", jwks_uri: "https://auth.openai.com/.well-known/jwks.json" });
        }
        if (u === "https://auth.openai.com/.well-known/jwks.json") {
          jwksFetchCount += 1;
          return Response.json({ keys: activeKeys });
        }
        if (u === "https://auth.openai.com/api/accounts/oauth/token") {
          return Response.json({
            access_token: "at_cajero_1",
            refresh_token: "rt_cajero_1",
            expires_in: 3600,
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            id_token: cajeroIdToken,
          });
        }
        if (u === "https://auth.openai.com/api/accounts/oauth/revoke") {
          return new Response("", { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const cajeroCb = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/ai/openai/callback?state=${encodeURIComponent(cajeroState)}&code=c-cajero`),
        envPublicEnabled,
      );
      expect(cajeroCb.status).toBe(200);
      expect(jwksFetchCount).toBe(2);
      expect(db.openaiOAuthConnections).toHaveLength(2);

      const adminStatus = await (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/openai/status", { headers: { Authorization: `Bearer ${adminToken}` } }),
          envPublicEnabled,
        )
      ).json();
      const cajeroStatus = await (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/openai/status", { headers: { Authorization: `Bearer ${cajeroToken}` } }),
          envPublicEnabled,
        )
      ).json();
      expect(adminStatus).toMatchObject({ connected: true, account_email: "admin@tienda.es" });
      expect(cajeroStatus).toMatchObject({ connected: true, account_email: "cajero@tienda.es" });

      // 5. Public pause blocks OAuth inference when flag disabled while falling back to OPENAI_API_KEY in auto mode
      const envPublicPausedWithKey: Env = {
        ...makeEnv(db),
        HEXA_MASTER_ENCRYPTION_KEY: masterKey,
        OPENAI_OAUTH_CLIENT_ID: "oaiapp_shared_crm",
        OPENAI_API_KEY: "sk-fallback-key",
      };
      await rpcCall(envPublicPausedWithKey, "update_settings", { partial: { ai_provider: "openai_oauth" } }, adminToken);
      const blockedStream = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
        }),
        envPublicPausedWithKey,
      );
      expect(blockedStream.status).toBe(503);
      expect(((await blockedStream.json()) as { error: string }).error).toMatch(/pausado/i);

      await rpcCall(envPublicPausedWithKey, "update_settings", { partial: { ai_provider: "auto" } }, adminToken);
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        expect(u).toBe("https://api.openai.com/v1/chat/completions");
        expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer sk-fallback-key");
        return new Response('data: {"choices":[{"delta":{"content":"Fallback OK"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as typeof fetch;
      const fallbackStream = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
        }),
        envPublicPausedWithKey,
      );
      expect(fallbackStream.status).toBe(200);
      expect(await fallbackStream.text()).toContain("Fallback OK");

      // 6. Concurrent refresh serialization (same isolate) + cross-isolate CAS conflict recovery
      const expiredCipher = await encryptOAuthPayload(
        JSON.stringify({
          access_token: "at_expired",
          refresh_token: "rt_old",
          expires_at: Date.now() - 10_000,
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          client_id: "oaiapp_shared_crm",
          account_email: "admin@tienda.es",
          account_sub: "sub_admin",
        }),
        masterKey,
      );
      const adminConn = db.openaiOAuthConnections.find((r) => Number(r.user_id) === 1)!;
      adminConn.token_ciphertext = expiredCipher;
      adminConn.expires_at = Date.now() - 10_000;

      let refreshCalls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u === "https://auth.openai.com/api/accounts/oauth/token") {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return Response.json({
            access_token: "at_refreshed_single",
            refresh_token: "rt_rotated_1",
            expires_in: 3600,
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const [r1, r2] = await Promise.all([
        worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/openai/status", { headers: { Authorization: `Bearer ${adminToken}` } }),
          envPublicEnabled,
        ),
        worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/openai/status", { headers: { Authorization: `Bearer ${adminToken}` } }),
          envPublicEnabled,
        ),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(refreshCalls).toBe(1);

      // Cross-isolate CAS conflict: another isolate updates DB while our refresh is in flight -> CAS changes===0 -> recover winner token
      const expiredCipher2 = await encryptOAuthPayload(
        JSON.stringify({
          access_token: "at_expired_2",
          refresh_token: "rt_old_2",
          expires_at: Date.now() - 10_000,
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          client_id: "oaiapp_shared_crm",
          account_email: "admin@tienda.es",
          account_sub: "sub_admin",
        }),
        masterKey,
      );
      const winnerCipher = await encryptOAuthPayload(
        JSON.stringify({
          access_token: "at_winner_from_other_isolate",
          refresh_token: "rt_winner_2",
          expires_at: Date.now() + 3_600_000,
          scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
          client_id: "oaiapp_shared_crm",
          account_email: "admin@tienda.es",
          account_sub: "sub_admin",
        }),
        masterKey,
      );
      adminConn.token_ciphertext = expiredCipher2;
      adminConn.expires_at = Date.now() - 10_000;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u === "https://auth.openai.com/api/accounts/oauth/token") {
          // Simulate concurrent isolate committing winnerCipher first
          adminConn.token_ciphertext = winnerCipher;
          adminConn.expires_at = Date.now() + 3_600_000;
          return Response.json({
            access_token: "at_stale_loser",
            refresh_token: "rt_stale_loser",
            expires_in: 3600,
          });
        }
        if (u === "https://api.openai.com/v1/models") {
          expect(init?.headers).toMatchObject({
            Authorization: "Bearer at_winner_from_other_isolate",
          });
          return Response.json({ models: [{ slug: "gpt-5.4-mini", visibility: "list" }] });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const casHealth = await rpcCall(envPublicEnabled, "ollama_health", {}, adminToken);
      expect(casHealth.status).toBe(200);
      expect(await casHealth.json()).toMatchObject({ ok: true, provider: "openai_oauth" });
      // Must NOT have overwritten winnerCipher
      expect(adminConn.token_ciphertext).toBe(winnerCipher);

      // 7. Admin disconnect only deletes admin's row; cajero's row stays intact
      globalThis.fetch = (async () => new Response("", { status: 200 })) as typeof fetch;
      const discAdmin = await worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/openai/disconnect", {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        envPublicEnabled,
      );
      expect(discAdmin.status).toBe(200);
      expect(db.openaiOAuthConnections).toHaveLength(1);
      expect(Number(db.openaiOAuthConnections[0].user_id)).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("supports empty-company D1 HTTP 200 responses, multi-page cursor pagination without duplicates/omissions, and >50 MB logical dataset paging", async () => {
    const db = new FakeD1Database();
    const env = makeEnv(db);

    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    expect(loginRes.status).toBe(200);
    const { token } = (await loginRes.json()) as { token: string };

    // 1. Empty company (company 2) returns HTTP 200 with empty arrays & empty paginated envelopes (distinct from 500/501)
    const switchEmpty = await rpcCall(env, "set_active_company", { company_id: 2 }, token);
    expect(switchEmpty.status).toBe(200);
    for (const cmd of [
      "list_products",
      "list_customers",
      "list_sales",
      "list_cash_movements",
      "list_suppliers",
      "list_warehouses",
      "list_stock_locations",
      "list_stock_balances",
      "list_inventory_movements",
    ]) {
      const legacyRes = await rpcCall(env, cmd, {}, token);
      expect(legacyRes.status).toBe(200);
      expect(await legacyRes.json()).toEqual([]);

      const pagedRes = await rpcCall(env, cmd, { paginated: true, limit: 25 }, token);
      expect(pagedRes.status).toBe(200);
      expect(await pagedRes.json()).toEqual({ items: [], next_cursor: null, has_more: false });
    }
    const emptyOp = await worker.fetch(
      new Request("https://crm.nix-0.com/api/v1/operator/products?limit=10", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
    );
    expect(emptyOp.status).toBe(200);
    expect(await emptyOp.json()).toEqual({ data: [], next_cursor: null, has_more: false });

    // 2. Multi-page cursor pagination on company 1 with zero duplicates, zero omissions, and tenant isolation
    const switchMain = await rpcCall(env, "set_active_company", { company_id: 1 }, token);
    expect(switchMain.status).toBe(200);

    // Seed additional products, customers, sales, and cash movements for company 1 AND company 2
    for (let i = 1; i <= 5; i++) {
      db.products.push({
        id: 200 + i,
        company_id: 1,
        sku: `PAG-${i}`,
        name: `Artículo Paginado ${String(i).padStart(2, "0")}`,
        description: "",
        category: "Test",
        stock: i,
        min_stock: 1,
        cost_cents: 100,
        price_cents: 250,
        vat_rate: 21,
        active: 1,
        publication_status: "published",
        sales_policy: "own_stock",
        supplier_source_status: "not_applicable",
        supply_status: "not_applicable",
        created_at: `2026-02-0${i}T00:00:00Z`,
        updated_at: `2026-02-0${i}T00:00:00Z`,
      });
      db.customers.push({
        id: 300 + i,
        company_id: 1,
        name: `Cliente Paginado ${String(i).padStart(2, "0")}`,
        email: `c${i}@test`,
        phone: "",
        nif: "",
        notes: "",
        created_at: `2026-02-0${i}T00:00:00Z`,
      });
      db.sales.push({
        id: 400 + i,
        company_id: 1,
        customer_id: 60,
        number: `V2026-000${i}`,
        sold_at: `2026-02-0${i}T12:00:00Z`,
        subtotal_cents: 100,
        vat_cents: 21,
        total_cents: 121,
        refunded_cents: 0,
        notes: "",
        status: "completed",
      });
      db.cashMovements.push({
        id: 500 + i,
        company_id: 1,
        project_id: null,
        kind: "income",
        amount_cents: 121,
        category: "ventas",
        description: `Mov ${i}`,
        sale_id: 400 + i,
        occurred_at: `2026-02-0${i}T12:00:00Z`,
      });
    }
    // Add company 2 rows that MUST NOT leak into company 1 pages
    db.products.push({
      id: 999,
      company_id: 2,
      sku: "ISO-999",
      name: "Producto Ajeno",
      description: "",
      category: "Test",
      stock: 1,
      min_stock: 0,
      cost_cents: 100,
      price_cents: 200,
      vat_rate: 21,
      active: 1,
      publication_status: "published",
      sales_policy: "own_stock",
      supplier_source_status: "not_applicable",
      supply_status: "not_applicable",
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    });

    for (const [cmd, expectedCount] of [
      ["list_products", 6],
      ["list_customers", 6],
      ["list_sales", 5],
      ["list_cash_movements", 5],
    ] as const) {
      const seenIds: number[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await rpcCall(
          env,
          cmd,
          cursor ? { paginated: true, limit: 2, cursor } : { paginated: true, limit: 2 },
          token,
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          items: { id: number; company_id?: number }[];
          next_cursor: string | null;
          has_more: boolean;
        };
        expect(body.items.length).toBeLessThanOrEqual(2);
        for (const item of body.items) {
          expect(item.company_id).toBe(1);
          seenIds.push(item.id);
        }
        pages += 1;
        cursor = body.has_more ? body.next_cursor : null;
      } while (cursor);
      expect(pages).toBeGreaterThanOrEqual(3);
      expect(seenIds).toHaveLength(expectedCount);
      expect(new Set(seenIds).size).toBe(expectedCount);
      expect(seenIds).not.toContain(999);
    }

    // 3. Operator REST auto-pagination via remoteOperatorApi (2 items per page)
    const opFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const targetUrl = new URL(String(input));
      // Override limit=100 to 2 to verify multi-page cursor traversal end-to-end against Worker
      targetUrl.searchParams.set("limit", "2");
      return worker.fetch(new Request(targetUrl.toString(), init), env);
    }) as typeof fetch;

    const opProducts = await remoteOperatorApi.products(
      { endpoint: "https://crm.nix-0.com", tenantCode: "HEXA" },
      token,
      opFetch,
    );
    expect(opProducts).toHaveLength(6);
    expect(new Set(opProducts.map((p) => p.id)).size).toBe(6);
    expect(opProducts.some((p) => p.id === 999)).toBe(false);

    const opCustomers = await remoteOperatorApi.customers(
      { endpoint: "https://crm.nix-0.com", tenantCode: "HEXA" },
      token,
      opFetch,
    );
    expect(opCustomers).toHaveLength(6);
    expect(new Set(opCustomers.map((c) => c.id)).size).toBe(6);

    const opSales = await remoteOperatorApi.sales(
      { endpoint: "https://crm.nix-0.com", tenantCode: "HEXA" },
      token,
      opFetch,
    );
    expect(opSales).toHaveLength(5);
    expect(new Set(opSales.map((s) => s.id)).size).toBe(5);

    // 4. Logical >50 MB dataset pagination safety: 60 products x 1 MB description (>60 MB total),
    //    each page of 10 items stays ~10 MB (well below Worker 50 MB / 128 MB isolate limits)
    const db50 = new FakeD1Database();
    db50.products = [];
    const oneMbChunk = "X".repeat(1024 * 1024);
    for (let i = 1; i <= 60; i++) {
      db50.products.push({
        id: 1000 + i,
        company_id: 1,
        sku: `BIG-${String(i).padStart(3, "0")}`,
        name: `Producto Grande ${String(i).padStart(3, "0")}`,
        description: oneMbChunk,
        category: "Volumen",
        stock: 1,
        min_stock: 0,
        cost_cents: 100,
        price_cents: 200,
        vat_rate: 21,
        active: 1,
        publication_status: "published",
        sales_policy: "own_stock",
        supplier_source_status: "not_applicable",
        supply_status: "not_applicable",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
    }
    const env50 = makeEnv(db50);
    const login50 = (await (await rpcCall(env50, "login", { username: "admin", pin: "1234" })).json()) as {
      token: string;
    };
    let cursor50: string | null = null;
    let totalCollected = 0;
    const seen50 = new Set<number>();
    do {
      const pageRes = await rpcCall(
        env50,
        "list_products",
        cursor50 ? { paginated: true, limit: 10, cursor: cursor50 } : { paginated: true, limit: 10 },
        login50.token,
      );
      expect(pageRes.status).toBe(200);
      const rawText = await pageRes.text();
      expect(rawText.length).toBeLessThan(15 * 1024 * 1024);
      const page = JSON.parse(rawText) as {
        items: { id: number }[];
        next_cursor: string | null;
        has_more: boolean;
      };
      expect(page.items).toHaveLength(10);
      for (const item of page.items) seen50.add(item.id);
      totalCollected += page.items.length;
      cursor50 = page.has_more ? page.next_cursor : null;
    } while (cursor50);
    expect(totalCollected).toBe(60);
    expect(seen50.size).toBe(60);
  });

  it("propagates Request.signal to outbound AI fetches and handles AbortError cleanly", async () => {
    const db = new FakeD1Database();
    const env: Env = { ...makeEnv(db), OPENAI_API_KEY: "sk-test-abort" };
    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };

    const originalFetch = globalThis.fetch;
    try {
      let capturedSignal: AbortSignal | undefined;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const streamPromise = worker.fetch(
        new Request("https://crm.nix-0.com/api/ai/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
          signal: controller.signal,
        }),
        env,
      );
      await new Promise((r) => setTimeout(r, 20));
      controller.abort();
      const res = await streamPromise;
      expect(capturedSignal?.aborted).toBe(true);
      expect(res.status).toBe(499);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("enforces same-origin CSRF on Google Drive cookie mutations while keeping stateless routes cross-origin capable", async () => {
    const db = new FakeD1Database();
    const env: Env = {
      ...makeEnv(db),
      GOOGLE_DRIVE_CLIENT_ID: "google-client-id",
      GOOGLE_DRIVE_CLIENT_SECRET: "google-client-secret",
    };

    const gdriveEndpoints = [
      "/api/storage/google-drive/connect",
      "/api/storage/google-drive/disconnect",
      "/api/storage/google-drive/test",
      "/api/storage/google-drive/upload",
    ];

    for (const path of gdriveEndpoints) {
      // Cross-site request must be rejected with 403
      const crossSite = await worker.fetch(
        new Request(`https://crm.nix-0.com${path}`, {
          method: "POST",
          headers: {
            Origin: "https://evil.example",
            "Sec-Fetch-Site": "cross-site",
          },
        }),
        env,
      );
      expect(crossSite.status).toBe(403);

      // Same-site subdomain must be rejected with 403
      const sameSiteSubdomain = await worker.fetch(
        new Request(`https://crm.nix-0.com${path}`, {
          method: "POST",
          headers: {
            Origin: "https://sub.crm.nix-0.com",
            "Sec-Fetch-Site": "same-site",
          },
        }),
        env,
      );
      expect(sameSiteSubdomain.status).toBe(403);

      // Opaque Origin: null must be rejected with 403
      const nullOrigin = await worker.fetch(
        new Request(`https://crm.nix-0.com${path}`, {
          method: "POST",
          headers: {
            Origin: "null",
          },
        }),
        env,
      );
      expect(nullOrigin.status).toBe(403);

      // Missing both Origin and Sec-Fetch-Site: same-origin must be rejected with 403
      const missingHeaders = await worker.fetch(
        new Request(`https://crm.nix-0.com${path}`, {
          method: "POST",
        }),
        env,
      );
      expect(missingHeaders.status).toBe(403);

      // Valid same-origin request must pass CSRF gate (never 403)
      const validSameOrigin = await worker.fetch(
        new Request(`https://crm.nix-0.com${path}`, {
          method: "POST",
          headers: {
            Origin: "https://crm.nix-0.com",
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": "application/json",
          },
          body: path.endsWith("/upload") ? JSON.stringify({}) : undefined,
        }),
        env,
      );
      expect(validSameOrigin.status).not.toBe(403);
    }

    // Safe GET /status without Origin/Sec-Fetch-Site stays allowed
    const statusRes = await worker.fetch(
      new Request("https://crm.nix-0.com/api/storage/google-drive/status", { method: "GET" }),
      env,
    );
    expect(statusRes.status).toBe(200);

    // Bearer-authenticated /api/rpc stays cross-origin capable (e.g. Tauri)
    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };
    const tauriRpcRes = await worker.fetch(
      new Request("https://crm.nix-0.com/api/rpc", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          Origin: "tauri://localhost",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ cmd: "dashboard_stats", args: {} }),
      }),
      env,
    );
    expect(tauriRpcRes.status).toBe(200);
  });

  it("preserves logo_data_url on companies returned by login RPC", async () => {
    const db = new FakeD1Database();
    const expectedLogo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
    db.companies[0].logo_data_url = expectedLogo;
    const env = makeEnv(db);

    const res = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { companies: Array<{ id: number; logo_data_url: string }> };
    expect(data.companies.length).toBeGreaterThan(0);
    expect(data.companies[0].logo_data_url).toBe(expectedLogo);
  });

  it("rejects malformed cursor objects with 400 invalid_cursor and explicit limit: null with 400 invalid_limit", async () => {
    const db = new FakeD1Database();
    const env = makeEnv(db);
    const loginRes = await rpcCall(env, "login", { username: "admin", pin: "1234" });
    const { token } = (await loginRes.json()) as { token: string };

    const encodeRawCursor = (payload: unknown) =>
      Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");

    const invalidCursors = [
      { foo: "bar" },
      { name: "x", id: null },
      { name: "x", id: "" },
      { name: "x", id: 0 },
      { name: "x", id: -1 },
      { name: "x", id: 1, extra: "unexpected" },
    ];

    for (const bad of invalidCursors) {
      const rpcBad = await rpcCall(
        env,
        "list_products",
        { paginated: true, limit: 10, cursor: encodeRawCursor(bad) },
        token,
      );
      expect(rpcBad.status).toBe(400);
      expect(((await rpcBad.json()) as { code?: string }).code).toBe("invalid_cursor");
    }

    const nullLimitRes = await rpcCall(
      env,
      "list_products",
      { paginated: true, limit: null },
      token,
    );
    expect(nullLimitRes.status).toBe(400);
    expect(((await nullLimitRes.json()) as { code?: string }).code).toBe("invalid_limit");

    // Also verify /api/v1/operator/products rejects malformed cursor objects with 400
    const opBad = await worker.fetch(
      new Request(
        `https://crm.nix-0.com/api/v1/operator/products?limit=10&cursor=${encodeURIComponent(
          encodeRawCursor({ foo: "bar" }),
        )}`,
        { headers: { Authorization: `Bearer ${token}` } },
      ),
      env,
    );
    expect(opBad.status).toBe(400);
  });

  it("paginates WhatsApp sender lookup past 100 users in a tenant", async () => {
    const db = new FakeD1Database();
    for (let i = 10; i <= 125; i++) {
      const uid = i;
      db.users.push({
        id: uid,
        username: `user${uid}`,
        display_name: `User ${uid}`,
        phone: uid === 118 ? "+34 600 118 118" : `+34 600 000 ${String(uid).padStart(3, "0")}`,
        avatar_data_url: "",
        role: "cajero",
        pin_hash: "unused",
        active: 1,
        created_at: "2026-01-01T00:00:00Z",
        must_change_password: 0,
        temp_password_issued_at: null,
        is_master: 0,
      });
      db.companyMembers.push({ company_id: 1, user_id: uid, role: "cajero" });
    }

    const baseExecute = db.execute.bind(db);
    db.execute = async (rawQuery: string, params: unknown[]) => {
      const sql = rawQuery.replace(/\s+/g, " ").trim();
      if (sql.includes("FROM company_whatsapp_links")) {
        return { results: [], success: true, meta: {} };
      }
      if (sql.includes("INSERT INTO settings (key, value) VALUES ('whatsapp_webhook_trace'")) {
        return { results: [], success: true, meta: { changes: 1 } };
      }
      if (sql.includes("FROM users u") && sql.includes("TRIM(COALESCE(u.phone, '')) != ''")) {
        const afterId = Number(params[params.length - 2] ?? 0);
        const limit = Number(params[params.length - 1] ?? 100);
        const companyIds = new Set(params.slice(0, -2).map(Number));
        const memberUids = new Set(
          db.companyMembers
            .filter((m) => companyIds.has(Number(m.company_id)))
            .map((m) => Number(m.user_id)),
        );
        const rows = db.users
          .filter(
            (u) =>
              u.active === 1 &&
              String(u.phone ?? "").trim() !== "" &&
              memberUids.has(Number(u.id)) &&
              Number(u.id) > afterId,
          )
          .sort((a, b) => Number(a.id) - Number(b.id))
          .slice(0, limit);
        return { results: rows, success: true, meta: {} };
      }
      if (sql.includes("FROM companies c") && sql.includes("INNER JOIN company_members cm ON cm.company_id = c.id")) {
        const uid = Number(params[0]);
        const memberCids = new Set(
          db.companyMembers.filter((m) => Number(m.user_id) === uid).map((m) => Number(m.company_id)),
        );
        return {
          results: db.companies.filter((c) => memberCids.has(Number(c.id)) && Number(c.active) === 1),
          success: true,
          meta: {},
        };
      }
      return baseExecute(rawQuery, params);
    };

    const env: Env = {
      ...makeEnv(db),
      GOWA_BASE_URL: "https://gowa.test.local",
      GOWA_WEBHOOK_SECRET: "wa-webhook-secret",
    };
    const payload = JSON.stringify({
      event: "message",
      device_id: "hexa-1-1",
      payload: {
        from: "34600118118@s.whatsapp.net",
        id: "msg-118",
        type: "image",
        image: { url: "https://example.invalid/receipt.jpg" },
      },
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("wa-webhook-secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
    const sigHex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const originalFetch = globalThis.fetch;
    const sentMessages: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        if (target.startsWith("https://gowa.test.local/devices/")) {
          return Response.json({ results: { connected: true, logged_in: true } });
        }
        if (target === "https://gowa.test.local/send/message") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { message?: string };
          sentMessages.push(String(body.message ?? ""));
          return Response.json({ results: { message_id: "sent-1" } });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }) as typeof fetch;

      const res = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": `sha256=${sigHex}`,
          },
          body: payload,
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { state?: string };
      // User #118 is a cajero found past page 1 (>100 users), so media triggers "document_forbidden" instead of "ignored"
      expect(body.state).toBe("document_forbidden");
      expect(sentMessages.length).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
