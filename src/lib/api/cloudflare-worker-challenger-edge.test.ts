import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  decodeBase64Chunked,
  encodeBase64,
} from "../../../workers/cloudflare/src/db";
import worker, {
  type D1Database,
  type D1ExecResult,
  type D1PreparedStatement,
  type D1Result,
  type Env,
} from "../../../workers/cloudflare/src/index";

type Row = Record<string, unknown>;

const D1_MAX_BIND_PARAMS = 100;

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

class StrictD1Database implements D1Database {
  readonly sqlite: DatabaseSync;
  maxBindParams = 0;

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
    const trackBind = (values: unknown[]) => {
      if (values.length > this.maxBindParams) {
        this.maxBindParams = values.length;
      }
      if (values.length > D1_MAX_BIND_PARAMS) {
        throw new Error(`D1_ERROR: too many SQL variables (${values.length} > ${D1_MAX_BIND_PARAMS})`);
      }
    };

    const makeStmt = (values: unknown[]): D1PreparedStatement => ({
      bind: (...nextValues: unknown[]) => {
        trackBind(nextValues);
        return makeStmt(nextValues);
      },
      first: async <T = Row>(colName?: string) => {
        trackBind(values);
        const stmt = db.prepare(query);
        const bound = values.map(toSqlValue);
        const row = stmt.get(...bound);
        if (!row) return null;
        const normalized = normalizeRow(row);
        if (colName) return (normalized[colName] as T | undefined) ?? null;
        return normalized as T;
      },
      all: async <T = Row>() => {
        trackBind(values);
        const stmt = db.prepare(query);
        const bound = values.map(toSqlValue);
        const rows = stmt.all(...bound).map(normalizeRow) as T[];
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      run: async <T = Row>() => {
        trackBind(values);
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
        trackBind(values);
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
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }
}

function makeEnv(db: StrictD1Database, extra: Partial<Env> = {}): Env {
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

describe("Cloudflare Worker Gate 2 Challenger Probes (Work/Portal, Scaling, Google Drive, WhatsApp, AI)", () => {
  it("keeps D1 bind params <= 100 for delete_project_work_items (>60 IDs), list_users (>60 clients), billing_by_company (>60 companies), and master upsert_user", async () => {
    const db = new StrictD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    // Promote admin to is_master and set company 1 to software_studio for client users
    db.sqlite.prepare("UPDATE users SET is_master = 1 WHERE id = 1").run();
    await rpcJson(
      env,
      "update_company_profile",
      { input: { legal_name: "Hexa Dev", trade_name: "Hexa Dev", kind: "software_studio" } },
      adminToken,
    );

    // 1) delete_project_work_items with > 60 item IDs (85 parents + 10 children + unrelated item in project B)
    const projA = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      { input: { name: "Proyecto Masivo A", project_type: "own", status: "active" } },
      adminToken,
    );
    const projB = await rpcJson<{ id: number }>(
      env,
      "upsert_work_project",
      { input: { name: "Proyecto Masivo B", project_type: "own", status: "active" } },
      adminToken,
    );

    const itemIdsToDelete: number[] = [];
    for (let i = 1; i <= 85; i++) {
      const res = db.sqlite
        .prepare(
          "INSERT INTO work_items (company_id, project_id, created_by, title, type, status) VALUES (1, ?, 1, ?, 'task', 'inbox')",
        )
        .run(projA.id, `Task ${i}`);
      itemIdsToDelete.push(Number(res.lastInsertRowid));
    }
    // Add 10 children under first 10 parents (not directly listed in item_ids -> cascade collected)
    for (let i = 0; i < 10; i++) {
      db.sqlite
        .prepare(
          "INSERT INTO work_items (company_id, parent_id, project_id, created_by, title, type, status) VALUES (1, ?, ?, 1, ?, 'task', 'inbox')",
        )
        .run(itemIdsToDelete[i]!, projA.id, `Child ${i}`);
    }
    // Unrelated item in projA (kept) and item in projB (kept)
    const keptProjA = Number(
      db.sqlite
        .prepare(
          "INSERT INTO work_items (company_id, project_id, created_by, title, type, status) VALUES (1, ?, 1, 'Keep A', 'task', 'inbox')",
        )
        .run(projA.id).lastInsertRowid,
    );
    const keptProjB = Number(
      db.sqlite
        .prepare(
          "INSERT INTO work_items (company_id, project_id, created_by, title, type, status) VALUES (1, ?, 1, 'Keep B', 'task', 'inbox')",
        )
        .run(projB.id).lastInsertRowid,
    );

    const deletedCount = await rpcJson<number>(
      env,
      "delete_project_work_items",
      { project_id: projA.id, item_ids: [...itemIdsToDelete, keptProjB] },
      adminToken,
    );
    expect(deletedCount).toBe(95);
    expect(db.maxBindParams).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);

    const remainingA = await rpcJson<Array<{ id: number }>>(
      env,
      "list_work_items",
      { filters: { project_id: projA.id } },
      adminToken,
    );
    expect(remainingA.map((i) => i.id)).toEqual([keptProjA]);
    const remainingB = await rpcJson<Array<{ id: number }>>(
      env,
      "list_work_items",
      { filters: { project_id: projB.id } },
      adminToken,
    );
    expect(remainingB.map((i) => i.id)).toEqual([keptProjB]);

    // 2) list_users with > 60 client users (75 users with project_client_access)
    for (let i = 1; i <= 75; i++) {
      const ins = db.sqlite
        .prepare(
          "INSERT INTO users (username, display_name, role, pin_hash, active) VALUES (?, ?, 'cliente', 'v1$a$b', 1)",
        )
        .run(`client_${i}`, `Cliente ${i}`);
      const uid = Number(ins.lastInsertRowid);
      db.sqlite.prepare("INSERT INTO company_members (company_id, user_id, role) VALUES (1, ?, 'cliente')").run(uid);
      db.sqlite.prepare("INSERT INTO project_client_access (project_id, user_id) VALUES (?, ?)").run(projA.id, uid);
    }

    const listedUsers = await rpcJson<Array<{ username: string; role: string; project_ids?: number[] }>>(
      env,
      "list_users",
      {},
      adminToken,
    );
    const clientUsers = listedUsers.filter((u) => u.username.startsWith("client_"));
    expect(clientUsers).toHaveLength(75);
    expect(clientUsers.every((u) => Array.isArray(u.project_ids) && u.project_ids[0] === projA.id)).toBe(true);
    expect(db.maxBindParams).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);

    // 3) billing_by_company with > 60 companies (70 companies) + master upsert_user across > 60 companies
    const companyIds: number[] = [1];
    for (let i = 2; i <= 70; i++) {
      const cRes = db.sqlite
        .prepare("INSERT INTO companies (code, legal_name, trade_name, kind, active) VALUES (?, ?, ?, 'generic', 1)")
        .run(`C${i}`, `Empresa ${i} SL`, `Empresa ${i}`);
      const cid = Number(cRes.lastInsertRowid);
      companyIds.push(cid);
      db.sqlite.prepare("INSERT INTO company_members (company_id, user_id, role) VALUES (?, 1, 'admin')").run(cid);
      db.sqlite
        .prepare(
          "INSERT INTO sales (company_id, number, subtotal_cents, vat_cents, total_cents, status) VALUES (?, ?, 1000, 210, 1210, 'completed')",
        )
        .run(cid, `S-${i}-1`);
    }

    const billing = await rpcJson<Array<{ company_id: number; sales_count: number; total_cents: number }>>(
      env,
      "billing_by_company",
      {},
      adminToken,
    );
    expect(billing).toHaveLength(70);
    expect(billing.find((b) => b.company_id === 70)?.total_cents).toBe(1210);
    expect(db.maxBindParams).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);

    // Master upsert_user replacing memberships across 70 companies (tests actorAvailableIds chunking)
    const multiUser = await rpcJson<{ user: { id: number; company_ids?: number[] } }>(
      env,
      "upsert_user",
      {
        input: {
          username: "multi_admin",
          display_name: "Multi Admin",
          role: "admin",
          company_ids: companyIds,
        },
      },
      adminToken,
    );
    expect(multiUser.user.company_ids).toHaveLength(70);
    await rpcJson(
      env,
      "upsert_user",
      {
        input: {
          id: multiUser.user.id,
          username: "multi_admin",
          display_name: "Multi Admin",
          role: "admin",
          company_ids: [1, 2],
        },
      },
      adminToken,
    );
    expect(db.maxBindParams).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
  });

  it("enforces work_items nesting, validation->done gate, submit_task_for_client_validation guards, and portal cross-client/cross-project isolation", async () => {
    const db = new StrictD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");
    const cajeroToken = await loginAs(env, "cajero", "0000");

    await rpcJson(
      env,
      "update_company_profile",
      { input: { legal_name: "Hexa Studio", trade_name: "Hexa Studio", kind: "software_studio" } },
      adminToken,
    );

    const ownProject = await rpcJson<{ id: number; uid: string }>(
      env,
      "upsert_work_project",
      { input: { name: "Producto Propio", project_type: "own", status: "active" } },
      adminToken,
    );
    const clientProj1 = await rpcJson<{ id: number; uid: string }>(
      env,
      "upsert_work_project",
      { input: { name: "Cliente Uno", project_type: "client", status: "active" } },
      adminToken,
    );
    const clientProj2 = await rpcJson<{ id: number; uid: string }>(
      env,
      "upsert_work_project",
      { input: { name: "Cliente Dos", project_type: "client", status: "active" } },
      adminToken,
    );

    // validation -> done gate
    const directDone = await rpcCall(
      env,
      "upsert_work_item",
      { input: { project_id: ownProject.id, title: "Saltar validación", status: "done" } },
      adminToken,
    );
    expect(directDone.status).toBe(400);

    const parent = await rpcJson<{ id: number; status: string }>(
      env,
      "upsert_work_item",
      { input: { project_id: ownProject.id, title: "Padre", status: "in_progress" } },
      adminToken,
    );
    const skipValidation = await rpcCall(
      env,
      "upsert_work_item",
      { input: { id: parent.id, title: "Padre", status: "done" } },
      adminToken,
    );
    expect(skipValidation.status).toBe(400);

    // 2-level nesting rejection & self-parenting
    const child = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      { input: { project_id: ownProject.id, parent_id: parent.id, title: "Hija 1", status: "inbox" } },
      adminToken,
    );
    const grandChild = await rpcCall(
      env,
      "upsert_work_item",
      { input: { project_id: ownProject.id, parent_id: child.id, title: "Nieta", status: "inbox" } },
      adminToken,
    );
    expect(grandChild.status).toBe(400);

    const selfParent = await rpcCall(
      env,
      "upsert_work_item",
      { input: { id: child.id, title: "Hija 1", parent_id: child.id } },
      adminToken,
    );
    expect(selfParent.status).toBe(400);

    const anotherTopTask = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      { input: { project_id: ownProject.id, title: "Otra Padre", status: "inbox" } },
      adminToken,
    );
    const parentToChild = await rpcCall(
      env,
      "upsert_work_item",
      { input: { id: parent.id, title: "Padre", parent_id: anotherTopTask.id } },
      adminToken,
    );
    expect(parentToChild.status).toBe(400);

    // submit_task_for_client_validation guards
    const ownTaskInVal = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      { input: { project_id: ownProject.id, title: "Own Val", status: "validation" } },
      adminToken,
    );
    const submitOwn = await rpcCall(
      env,
      "submit_task_for_client_validation",
      { task_id: ownTaskInVal.id },
      adminToken,
    );
    expect(submitOwn.status).toBe(400);

    const clientTaskInProgress = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      { input: { project_id: clientProj1.id, title: "Client WIP", status: "in_progress" } },
      adminToken,
    );
    const submitWrongStatus = await rpcCall(
      env,
      "submit_task_for_client_validation",
      { task_id: clientTaskInProgress.id },
      adminToken,
    );
    expect(submitWrongStatus.status).toBe(400);

    const clientTaskVal = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      { input: { project_id: clientProj1.id, title: "Client Val", status: "validation" } },
      adminToken,
    );
    // Cajero cannot submit client validation
    const cajeroSubmit = await rpcCall(
      env,
      "submit_task_for_client_validation",
      { task_id: clientTaskVal.id },
      cajeroToken,
    );
    expect(cajeroSubmit.status).toBe(403);

    // Create two client users: Client A has Proj1, Client B has Proj1 & Proj2
    const clientA = await rpcJson<{ user: { id: number }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "client_a",
          display_name: "Client A",
          role: "cliente",
          phone: "+34600111001",
          project_ids: [clientProj1.id],
        },
      },
      adminToken,
    );
    const clientB = await rpcJson<{ user: { id: number }; temporary_password: string }>(
      env,
      "upsert_user",
      {
        input: {
          username: "client_b",
          display_name: "Client B",
          role: "cliente",
          phone: "+34600111002",
          project_ids: [clientProj1.id, clientProj2.id],
        },
      },
      adminToken,
    );
    const tokenA = await loginAs(env, "client_a", clientA.temporary_password);
    const tokenB = await loginAs(env, "client_b", clientB.temporary_password);

    // Staff blocked from portal_* with 403; cliente blocked from staff RPCs with 403
    expect((await rpcCall(env, "portal_list_projects", {}, adminToken)).status).toBe(403);
    expect((await rpcCall(env, "list_work_items", {}, tokenA)).status).toBe(403);
    expect((await rpcCall(env, "get_settings", {}, tokenA)).status).toBe(403);

    // Cross-project isolation: Client A cannot view Project 2 by uid or numeric id
    expect((await rpcCall(env, "portal_get_project", { reference: clientProj2.uid }, tokenA)).status).toBe(404);
    expect((await rpcCall(env, "portal_get_project", { reference: String(clientProj2.id) }, tokenA)).status).toBe(404);

    // Cross-client request isolation within shared Project 1
    const reqB = await rpcJson<{ id: string }>(
      env,
      "portal_create_request",
      {
        reference: clientProj1.uid,
        input: { type: "issue", title: "Privado B", description: "Solo de B" },
      },
      tokenB,
    );
    const projAView = await rpcJson<{ requests: Array<{ id: string }> }>(
      env,
      "portal_get_project",
      { reference: clientProj1.uid },
      tokenA,
    );
    expect(projAView.requests).toEqual([]);

    const crossMsg = await rpcCall(
      env,
      "portal_add_request_message",
      { reference: clientProj1.uid, request_id: reqB.id, text: "Intento de A" },
      tokenA,
    );
    expect(crossMsg.status).toBe(404);

    // Cross-project task validation isolation + pre-internal-approval guard
    const taskProj2 = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      { input: { project_id: clientProj2.id, title: "Task P2", status: "validation" } },
      adminToken,
    );
    // Client B cannot validate taskProj2 using clientProj1 reference
    expect(
      (
        await rpcCall(
          env,
          "portal_validate_task",
          { reference: clientProj1.uid, task_id: taskProj2.id, decision: "approved", message: "ok" },
          tokenB,
        )
      ).status,
    ).toBe(404);
    // Client A cannot validate clientTaskVal before internal_approved
    expect(
      (
        await rpcCall(
          env,
          "portal_validate_task",
          { reference: clientProj1.uid, task_id: clientTaskVal.id, decision: "approved", message: "ok" },
          tokenA,
        )
      ).status,
    ).toBe(409);

    // Now submit internal approval, then client requests changes (must require message)
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.startsWith("https://gowa.test.local/devices/")) {
          return Response.json({ results: { connected: true, logged_in: true, phone: "34600111222" } });
        }
        if (u === "https://gowa.test.local/send/message") {
          return Response.json({ results: { message_id: "wa-1" } });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      const waEnv = makeEnv(db, { GOWA_BASE_URL: "https://gowa.test.local" });
      await rpcJson(waEnv, "submit_task_for_client_validation", { task_id: clientTaskVal.id }, adminToken);

      // Idempotent re-submit returns warning without throwing
      const dupSubmit = await rpcJson<{ client_notification: { warning?: string } }>(
        waEnv,
        "submit_task_for_client_validation",
        { task_id: clientTaskVal.id },
        adminToken,
      );
      expect(dupSubmit.client_notification.warning).toContain("pendiente");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // changes_requested without message -> 400
    expect(
      (
        await rpcCall(
          env,
          "portal_validate_task",
          { reference: clientProj1.uid, task_id: clientTaskVal.id, decision: "changes_requested", message: "   " },
          tokenA,
        )
      ).status,
    ).toBe(400);

    // changes_requested with message -> moves task back to in_progress
    const afterChanges = await rpcJson<{ tasks: Array<{ id: number; status: string }> }>(
      env,
      "portal_validate_task",
      {
        reference: clientProj1.uid,
        task_id: clientTaskVal.id,
        decision: "changes_requested",
        message: "Ajustar margen",
      },
      tokenA,
    );
    expect(afterChanges.tasks.find((t) => t.id === clientTaskVal.id)?.status).toBe("in_progress");
  });

  it("validates decodeBase64Chunked and Google Drive cookie security (http vs https), invalid base64, oversized payload, and 503 unconfigured", async () => {
    // 1) decodeBase64Chunked multi-chunk roundtrip (> 65536 base64 chars) & URL-safe & invalid inputs
    const big = new Uint8Array(120_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
    const encoded = encodeBase64(big);
    expect(encoded.length).toBeGreaterThan(65_536);
    expect(decodeBase64Chunked(encoded)).toEqual(big);
    expect(decodeBase64Chunked("")).toEqual(new Uint8Array(0));
    expect(decodeBase64Chunked("SGVsbG8-d29ybGQ_")).toEqual(decodeBase64Chunked("SGVsbG8+d29ybGQ/"));

    for (const bad of ["a", "not!valid!", "====", "YQ=a", "a==="]) {
      expect(() => decodeBase64Chunked(bad)).toThrow();
    }

    const db = new StrictD1Database();
    const unconfEnv = makeEnv(db);
    expect(
      (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/storage/google-drive/connect", {
            method: "POST",
            headers: { Origin: "https://crm.nix-0.com", "Sec-Fetch-Site": "same-origin" },
          }),
          unconfEnv,
        )
      ).status,
    ).toBe(503);

    const env = makeEnv(db, {
      HEXA_MASTER_ENCRYPTION_KEY: "gdrive-test-key",
      GOOGLE_DRIVE_CLIENT_ID: "gd-cid",
      GOOGLE_DRIVE_CLIENT_SECRET: "gd-secret",
    });

    // Cookie Secure attribute differs between http:// and https://
    const httpConnect = await worker.fetch(
      new Request("http://localhost:1420/api/storage/google-drive/connect", {
        method: "POST",
        headers: { Origin: "http://localhost:1420", "Sec-Fetch-Site": "same-origin" },
      }),
      env,
    );
    expect(httpConnect.status).toBe(200);
    const httpCookie = httpConnect.headers.get("set-cookie")!;
    expect(httpCookie).toContain("HttpOnly");
    expect(httpCookie).toContain("SameSite=Lax");
    expect(httpCookie).not.toContain("Secure");

    const httpsConnect = await worker.fetch(
      new Request("https://crm.nix-0.com/api/storage/google-drive/connect", {
        method: "POST",
        headers: { Origin: "https://crm.nix-0.com", "Sec-Fetch-Site": "same-origin" },
      }),
      env,
    );
    const httpsCookie = httpsConnect.headers.get("set-cookie")!;
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("SameSite=Lax");
    expect(httpsCookie).toContain("Secure");

    // OAuth callback state mismatch -> 400
    const badCb = await worker.fetch(
      new Request("https://crm.nix-0.com/api/storage/google-drive/callback?state=wrong&code=abc", {
        headers: { Cookie: httpsCookie.split(";")[0]! },
      }),
      env,
    );
    expect(badCb.status).toBe(400);

    // Complete OAuth callback to get encrypted cookie, then test invalid base64 & >20MB rejection
    const { authorization_url } = (await httpsConnect.json()) as { authorization_url: string };
    const state = new URL(authorization_url).searchParams.get("state")!;
    const originalFetch = globalThis.fetch;
    let oauthCookie = "";
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input) === "https://oauth2.googleapis.com/token") {
          return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }) as typeof fetch;

      const cbRes = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/storage/google-drive/callback?state=${state}&code=code1`, {
          headers: { Cookie: httpsCookie.split(";")[0]! },
        }),
        env,
      );
      expect(cbRes.status).toBe(200);
      const setOAuth = cbRes.headers.getSetCookie().find((c) => c.startsWith("hexa_google_drive_oauth="))!;
      expect(setOAuth).toContain("Secure");
      expect(setOAuth).toContain("HttpOnly");
      oauthCookie = setOAuth.split(";")[0]!;
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Upload without cookie -> 401
    expect(
      (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/storage/google-drive/upload", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://crm.nix-0.com",
              "Sec-Fetch-Site": "same-origin",
            },
            body: JSON.stringify({ name: "a.txt", content_base64: btoa("a") }),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // Upload invalid base64 -> 400
    const invalidB64Upload = await worker.fetch(
      new Request("https://crm.nix-0.com/api/storage/google-drive/upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: oauthCookie,
          Origin: "https://crm.nix-0.com",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ name: "a.txt", content_base64: "invalid*base64*!!" }),
      }),
      env,
    );
    expect(invalidB64Upload.status).toBe(400);

    // Upload oversized (> 20 MB) -> 400 without OOM or external fetch
    const oversizedB64 = "A".repeat(28_000_000);
    const oversizedUpload = await worker.fetch(
      new Request("https://crm.nix-0.com/api/storage/google-drive/upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: oauthCookie,
          Origin: "https://crm.nix-0.com",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ name: "huge.bin", content_base64: oversizedB64 }),
      }),
      env,
    );
    expect(oversizedUpload.status).toBe(400);
    expect(((await oversizedUpload.json()) as { error: string }).error).toContain("20 MB");
  });

  it("verifies WhatsApp upload token expiry/single-use 410, invalid kind 422, webhook HMAC 401, and unconfigured audio transcription fallback", async () => {
    const db = new StrictD1Database();
    const webhookSecret = "whsec_edge_test";
    const env = makeEnv(db, {
      GOWA_BASE_URL: "https://gowa.test.local",
      GOWA_WEBHOOK_SECRET: webhookSecret,
      HEXA_PUBLIC_APP_URL: "https://crm.nix-0.com",
    });
    const adminToken = await loginAs(env, "admin", "1234");
    await rpcJson(
      env,
      "upsert_user",
      { input: { id: 1, username: "admin", display_name: "Admin", role: "admin", phone: "+34600111222" } },
      adminToken,
    );

    const sentTexts: string[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.startsWith("https://gowa.test.local/devices/")) {
          return Response.json({ results: { connected: true, logged_in: true, phone: "34600111222" } });
        }
        if (u === "https://gowa.test.local/send/message") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { message?: string };
          sentTexts.push(String(body.message ?? ""));
          return Response.json({ results: { message_id: "wa-out-1" } });
        }
        if (u.startsWith("https://gowa.test.local/message/")) {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      // 1) Webhook rejects missing/bad HMAC with 401
      expect(
        (
          await worker.fetch(
            new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ event: "message" }),
            }),
            env,
          )
        ).status,
      ).toBe(401);

      // 2) Audio message when HEXA_TRANSCRIPTION_URL is unset -> graceful audio_transcription_failed fallback
      const audioPayload = JSON.stringify({
        event: "message",
        device_id: "hexa-1-1",
        payload: {
          id: "msg-audio-1",
          from: "34600111222@s.whatsapp.net",
          chat_jid: "34600111222@s.whatsapp.net",
          media_type: "audio",
          audio: { url: "https://gowa.test.local/audio/1" },
        },
      });
      const audioRes = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": `sha256=${await hmacSha256Hex(webhookSecret, audioPayload)}`,
          },
          body: audioPayload,
        }),
        env,
      );
      expect(audioRes.status).toBe(200);
      expect(await audioRes.json()).toEqual({ ok: true, state: "audio_transcription_failed" });
      expect(sentTexts.at(-1)).toContain("no he podido transcribirlo");

      // 3) Image webhook generates /recibir/:token link -> preview -> invalid kind 422 -> confirm -> second use 410
      const imgPayload = JSON.stringify({
        event: "message",
        device_id: "hexa-1-1",
        payload: {
          id: "msg-img-1",
          from: "34600111222@s.whatsapp.net",
          chat_jid: "34600111222@s.whatsapp.net",
          media_type: "image",
          image: { url: "https://gowa.test.local/img/1" },
          caption: "Ticket café 4,50",
        },
      });
      const imgRes = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": `sha256=${await hmacSha256Hex(webhookSecret, imgPayload)}`,
          },
          body: imgPayload,
        }),
        env,
      );
      expect(imgRes.status).toBe(200);
      const linkMatch = sentTexts.at(-1)?.match(/https:\/\/crm\.nix-0\.com\/recibir\/([A-Za-z0-9_-]+)/);
      expect(linkMatch).toBeTruthy();
      const uploadToken = linkMatch![1]!;

      const previewRes = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${uploadToken}`),
        env,
      );
      expect(previewRes.status).toBe(200);

      // Invalid kind -> 422 and link stays usable
      const badKindRes = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${uploadToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "not_a_kind" }),
        }),
        env,
      );
      expect(badKindRes.status).toBe(422);

      // Valid confirm -> 200 and saves expense
      const okConfirm = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${uploadToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "ticket" }),
        }),
        env,
      );
      expect(okConfirm.status).toBe(200);
      const confirmBody = (await okConfirm.json()) as { ok?: boolean; state: string; expense?: { kind: string } };
      expect(confirmBody.state).toBe("processed");
      expect(confirmBody.expense?.kind).toBe("ticket");

      // Re-using the same token -> 410
      expect(
        (await worker.fetch(new Request(`https://crm.nix-0.com/api/whatsapp/upload/${uploadToken}`), env)).status,
      ).toBe(410);
      expect(
        (
          await worker.fetch(
            new Request(`https://crm.nix-0.com/api/whatsapp/upload/${uploadToken}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ kind: "ticket" }),
            }),
            env,
          )
        ).status,
      ).toBe(410);

      // 4) Expired token -> 410
      const img2Payload = JSON.stringify({
        event: "message",
        device_id: "hexa-1-1",
        payload: {
          id: "msg-img-2",
          from: "34600111222@s.whatsapp.net",
          chat_jid: "34600111222@s.whatsapp.net",
          media_type: "image",
          image: { url: "https://gowa.test.local/img/2" },
        },
      });
      await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": `sha256=${await hmacSha256Hex(webhookSecret, img2Payload)}`,
          },
          body: img2Payload,
        }),
        env,
      );
      const expiredToken = sentTexts.at(-1)!.match(/\/recibir\/([A-Za-z0-9_-]+)/)![1]!;
      db.sqlite
        .prepare("UPDATE whatsapp_expense_links SET expires_at = '2020-01-01T00:00:00.000Z'")
        .run();
      expect(
        (await worker.fetch(new Request(`https://crm.nix-0.com/api/whatsapp/upload/${expiredToken}`), env)).status,
      ).toBe(410);
      expect(
        (
          await worker.fetch(
            new Request(`https://crm.nix-0.com/api/whatsapp/upload/${expiredToken}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ kind: "invoice" }),
            }),
            env,
          )
        ).status,
      ).toBe(410);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("checks AI endpoints (unconfigured ollama_health, /api/ai/stream validation, /api/ai/openai/connect 503)", async () => {
    const db = new StrictD1Database();
    const env = makeEnv(db);
    const adminToken = await loginAs(env, "admin", "1234");

    const health = await rpcJson<{ provider: string; configured: boolean }>(
      env,
      "ollama_health",
      {},
      adminToken,
    );
    expect(health.provider).toBe("unconfigured");
    expect(health.configured).toBe(false);

    expect(
      (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ messages: [] }),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({ messages: "bad" }),
          }),
          env,
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await worker.fetch(
          new Request("https://crm.nix-0.com/api/ai/openai/connect", {
            method: "POST",
            headers: { Authorization: `Bearer ${adminToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(503);
  });

  it("handles internal projects across companies, effective_assignee_id/text filters, upload_project_file guards, and shared WhatsApp upload company selection", async () => {
    const db = new StrictD1Database();
    const webhookSecret = "whsec_shared_test";
    const env = makeEnv(db, {
      HEXA_MASTER_ENCRYPTION_KEY: "shared-master-key",
      GOWA_BASE_URL: "https://gowa.test.local",
      GOWA_WEBHOOK_SECRET: webhookSecret,
      HEXA_PUBLIC_APP_URL: "https://crm.nix-0.com",
    });
    const adminToken = await loginAs(env, "admin", "1234");
    const cajeroToken = await loginAs(env, "cajero", "0000");

    await rpcJson(
      env,
      "upsert_user",
      { input: { id: 1, username: "admin", display_name: "Admin", role: "admin", phone: "+34600111222" } },
      adminToken,
    );

    const comp2 = await rpcJson<{ id: number }>(
      env,
      "create_company",
      { input: { legal_name: "Filial Dos SL", trade_name: "Filial Dos", kind: "software_studio" } },
      adminToken,
    );

    // Internal project owned by company 1 with tasks stored in company 2
    const internalProj = await rpcJson<{ id: number; task_company_id: number }>(
      env,
      "upsert_work_project",
      {
        input: {
          name: "Proyecto Interno Filial",
          project_type: "internal",
          client_company_id: comp2.id,
          status: "active",
        },
      },
      adminToken,
    );
    expect(internalProj.task_company_id).toBe(comp2.id);

    // Switch to company 2 to create parent + child (child inherits assignee_id)
    await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);
    const parent = await rpcJson<{ id: number }>(
      env,
      "upsert_work_item",
      {
        input: {
          project_id: internalProj.id,
          title: "Tarea Alpha",
          description: "Implementar Pasarela",
          assignee_id: 1,
          status: "in_progress",
        },
      },
      adminToken,
    );
    const child = await rpcJson<{ id: number; effective_assignee_id: number | null }>(
      env,
      "upsert_work_item",
      {
        input: {
          project_id: internalProj.id,
          parent_id: parent.id,
          title: "Subtarea Beta",
          status: "inbox",
        },
      },
      adminToken,
    );
    expect(child.effective_assignee_id).toBe(1);

    // Switch back to company 1: list_work_items({ project_id }) resolves task_company_id=2!
    await rpcJson(env, "set_active_company", { company_id: 1 }, adminToken);
    const fromOwner = await rpcJson<Array<{ id: number }>>(
      env,
      "list_work_items",
      { filters: { project_id: internalProj.id, assignee_id: 1, text: "subtarea" } },
      adminToken,
    );
    expect(fromOwner.map((i) => i.id)).toEqual([child.id]);

    // delete_project_work_items from owner company deletes task stored in task_company_id=2
    const deletedInternal = await rpcJson<number>(
      env,
      "delete_project_work_items",
      { project_id: internalProj.id, item_ids: [child.id] },
      adminToken,
    );
    expect(deletedInternal).toBe(1);

    // upload_project_file RPC guards
    expect(
      (
        await rpcCall(
          env,
          "upload_project_file",
          { input: { provider: "google_drive", project_id: internalProj.id, name: "a.txt", content_base64: btoa("x") } },
          cajeroToken,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await rpcCall(
          env,
          "upload_project_file",
          { input: { provider: "s3", project_id: internalProj.id, name: "a.txt", content_base64: btoa("x") } },
          adminToken,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await rpcCall(
          env,
          "upload_project_file",
          { input: { provider: "google_drive", project_id: 99999, name: "a.txt", content_base64: btoa("x") } },
          adminToken,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await rpcCall(
          env,
          "upload_project_file",
          { input: { provider: "google_drive", project_id: internalProj.id, name: "a.txt", content_base64: btoa("x") } },
          adminToken,
        )
      ).status,
    ).toBe(400);

    await rpcJson(
      env,
      "update_plugin",
      {
        plugin_key: "google_drive",
        enabled: true,
        config: {},
        secret_action: "save",
        secret: "gd-oauth-token",
      },
      adminToken,
    );
    expect(
      (
        await rpcCall(
          env,
          "upload_project_file",
          {
            input: {
              provider: "google_drive",
              project_id: internalProj.id,
              name: "bad.txt",
              content_base64: "bad*b64",
            },
          },
          adminToken,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await rpcCall(
          env,
          "upload_project_file",
          {
            input: {
              provider: "google_drive",
              project_id: internalProj.id,
              name: "huge.bin",
              content_base64: "A".repeat(28_000_000),
            },
          },
          adminToken,
        )
      ).status,
    ).toBe(400);

    // Shared WhatsApp link across company 1 & company 2 + multi-company upload token selection
    const sentTexts: string[] = [];
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.startsWith("https://gowa.test.local/devices/")) {
          return Response.json({ results: { connected: true, logged_in: true, phone: "34600111222" } });
        }
        if (u === "https://gowa.test.local/send/message") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { message?: string };
          sentTexts.push(String(body.message ?? ""));
          return Response.json({ results: { message_id: "wa-shared-1" } });
        }
        if (u.startsWith("https://gowa.test.local/message/")) {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        throw new Error(`Unexpected fetch: ${u}`);
      }) as typeof fetch;

      await rpcJson(env, "whatsapp_status", {}, adminToken);
      await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);
      const shared = await rpcJson<{ source_company_id: number }>(
        env,
        "whatsapp_use_shared_link",
        { source_company_id: 1 },
        adminToken,
      );
      expect(shared.source_company_id).toBe(1);

      // Shared device already online -> whatsapp_login_qr returns 409
      expect((await rpcCall(env, "whatsapp_login_qr", {}, adminToken)).status).toBe(409);

      const hookPayload = JSON.stringify({
        event: "message",
        device_id: "hexa-1-1",
        payload: {
          id: "msg-shared-1",
          from: "34600111222@s.whatsapp.net",
          chat_jid: "34600111222@s.whatsapp.net",
          media_type: "image",
          image: { url: "https://gowa.test.local/img/shared" },
        },
      });
      const hookRes = await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": `sha256=${await hmacSha256Hex(webhookSecret, hookPayload)}`,
          },
          body: hookPayload,
        }),
        env,
      );
      expect(hookRes.status).toBe(200);
      expect((await hookRes.json()) as { state: string }).toMatchObject({ state: "awaiting_company" });

      const sharedToken = sentTexts.at(-1)!.match(/\/recibir\/([A-Za-z0-9_-]+)/)![1]!;
      // Missing company_id when 2 companies share device -> 422
      expect(
        (
          await worker.fetch(
            new Request(`https://crm.nix-0.com/api/whatsapp/upload/${sharedToken}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ kind: "invoice" }),
            }),
            env,
          )
        ).status,
      ).toBe(422);

      // Selecting comp2 -> 200 and saves expense in comp2
      const okShared = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${sharedToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "invoice", company_id: comp2.id }),
        }),
        env,
      );
      expect(okShared.status).toBe(200);
      const sharedBody = (await okShared.json()) as {
        state: string;
        selected_company_id: number;
        expense?: { company_id: number; kind?: string };
      };
      expect(sharedBody.selected_company_id).toBe(comp2.id);
      expect(sharedBody.state).toBe("processed");
      expect(sharedBody.expense?.company_id).toBe(comp2.id);
      expect(sharedBody.expense?.kind).toBe("invoice");

      // Single-company auto-resolution when pending.company_id is null and body.company_id is omitted
      await rpcJson(env, "set_active_company", { company_id: comp2.id }, adminToken);
      await rpcJson(env, "whatsapp_logout", {}, adminToken);
      const autoHookPayload = JSON.stringify({
        event: "message",
        device_id: "hexa-1-1",
        payload: {
          id: "msg-auto-company-1",
          from: "34600111222@s.whatsapp.net",
          chat_jid: "34600111222@s.whatsapp.net",
          media_type: "image",
          image: { url: "https://gowa.test.local/img/auto" },
        },
      });
      await worker.fetch(
        new Request("https://crm.nix-0.com/api/whatsapp/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": `sha256=${await hmacSha256Hex(webhookSecret, autoHookPayload)}`,
          },
          body: autoHookPayload,
        }),
        env,
      );
      const autoToken = sentTexts.at(-1)!.match(/\/recibir\/([A-Za-z0-9_-]+)/)![1]!;
      const okAuto = await worker.fetch(
        new Request(`https://crm.nix-0.com/api/whatsapp/upload/${autoToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "simplified_invoice" }),
        }),
        env,
      );
      expect(okAuto.status).toBe(200);
      const autoBody = (await okAuto.json()) as {
        state: string;
        selected_company_id: number;
        expense?: { company_id: number; kind?: string };
      };
      expect(autoBody.state).toBe("processed");
      expect(autoBody.selected_company_id).toBe(1);
      expect(autoBody.expense?.company_id).toBe(1);
      expect(autoBody.expense?.kind).toBe("simplified_invoice");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
