import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const PORT = Number(process.env.HEXA_QA_D1_PORT ?? 8791);
const PERSIST_DIR = path.join(tmpdir(), `hexa-crm-d1-e2e-${process.pid}`);
const UPGRADE_DIR = path.join(tmpdir(), `hexa-crm-d1-upgrade-${process.pid}`);

if (!existsSync("build/index.html")) {
  console.error("Falta build/index.html. Ejecuta primero: npm run build:cloudflare");
  process.exit(2);
}

function runWrangler(args, input = "y\n") {
  const res = spawnSync("npx", ["wrangler", ...args], { input, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`Wrangler command failed (npx wrangler ${args.join(" ")}):\n${res.stdout}\n${res.stderr}`);
  }
  return res.stdout;
}

function verifyUpgradePreservation() {
  rmSync(UPGRADE_DIR, { recursive: true, force: true });
  const preMigDir = path.join(UPGRADE_DIR, "migrations_pre");
  const midMigDir = path.join(UPGRADE_DIR, "migrations_0006");
  const prePersistDir = path.join(UPGRADE_DIR, "persist");
  const preConfigPath = path.join(UPGRADE_DIR, "wrangler.pre.jsonc");
  const midConfigPath = path.join(UPGRADE_DIR, "wrangler.0006.jsonc");
  mkdirSync(preMigDir, { recursive: true });
  mkdirSync(midMigDir, { recursive: true });
  mkdirSync(prePersistDir, { recursive: true });

  try {
    const allMigFiles = readdirSync("workers/cloudflare/migrations")
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of allMigFiles) {
      if (!file.startsWith("0006_") && !file.startsWith("0007_")) {
        copyFileSync(path.join("workers/cloudflare/migrations", file), path.join(preMigDir, file));
      }
      if (!file.startsWith("0007_")) {
        copyFileSync(path.join("workers/cloudflare/migrations", file), path.join(midMigDir, file));
      }
    }
    writeFileSync(
      preConfigPath,
      JSON.stringify({
        name: "hexa-crm-pre-upgrade-check",
        compatibility_date: "2026-07-30",
        d1_databases: [
          {
            binding: "DB",
            database_name: "hexa-crm",
            database_id: "6b0b92b5-ffb5-4306-952b-d0812cec39f9",
            migrations_dir: preMigDir,
          },
        ],
      }),
    );
    writeFileSync(
      midConfigPath,
      JSON.stringify({
        name: "hexa-crm-0006-upgrade-check",
        compatibility_date: "2026-07-30",
        d1_databases: [
          {
            binding: "DB",
            database_name: "hexa-crm",
            database_id: "6b0b92b5-ffb5-4306-952b-d0812cec39f9",
            migrations_dir: midMigDir,
          },
        ],
      }),
    );

    runWrangler([
      "d1",
      "migrations",
      "apply",
      "hexa-crm",
      "--config",
      preConfigPath,
      "--local",
      "--persist-to",
      prePersistDir,
    ]);

    const seedSql = [
      "INSERT INTO customers (company_id, name, email, phone, nif, notes) VALUES (1, 'Cliente Upgrade', 'up@test', '600', '12345678Z', '');",
      "INSERT INTO products (company_id, sku, name, stock, price_cents, vat_rate) VALUES (1, 'UP-1', 'Prod Upgrade', 10, 1000, 21);",
      "INSERT INTO sessions (token_hash, user_id, active_company_id, expires_at) VALUES ('upgrade_sess_hash', 1, 1, '2099-01-01T00:00:00Z');",
      "INSERT INTO openai_oauth_states (state, user_id, company_id, code_verifier, nonce, redirect_uri, client_id, expires_at) VALUES ('up_state_1', 1, 1, 'verif', 'nonce', 'https://crm.nix-0.com/cb', 'cid', '2099-01-01T00:00:00Z');",
      "INSERT INTO openai_oauth_connections (user_id, client_id, token_ciphertext, expires_at) VALUES (1, 'cid', 'v1.cipher', 9999999999999);",
      "INSERT INTO inventory_movements (company_id, product_id, movement_type, reason_code, qty, cost_cents, actor_id) VALUES (1, 1, 'in', 'init', 10, 500, 1);",
      "INSERT INTO sales (company_id, customer_id, number, subtotal_cents, vat_cents, total_cents) VALUES (1, 1, 'V2026-90001', 826, 174, 1000);",
      "INSERT INTO sale_lines (sale_id, product_id, qty, unit_price_cents, vat_rate, line_base_cents, line_vat_cents, line_total_cents) VALUES (1, 1, 1, 1000, 21, 826, 174, 1000);",
      "INSERT INTO cash_movements (company_id, kind, amount_cents, category, description, sale_id) VALUES (1, 'income', 1000, 'ventas', 'Venta upgrade', 1);",
    ].join(" ");
    runWrangler(
      [
        "d1",
        "execute",
        "hexa-crm",
        "--config",
        preConfigPath,
        "--local",
        "--persist-to",
        prePersistDir,
        "--command",
        seedSql,
      ],
      "",
    );

    // Apply 0006 on top of 0001..0005
    runWrangler([
      "d1",
      "migrations",
      "apply",
      "hexa-crm",
      "--config",
      midConfigPath,
      "--local",
      "--persist-to",
      prePersistDir,
    ]);

    // Apply 0007 on top of 0001..0006
    runWrangler([
      "d1",
      "migrations",
      "apply",
      "hexa-crm",
      "--config",
      "workers/cloudflare/wrangler.jsonc",
      "--local",
      "--persist-to",
      prePersistDir,
    ]);

    const fkRaw = runWrangler(
      [
        "d1",
        "execute",
        "hexa-crm",
        "--config",
        "workers/cloudflare/wrangler.jsonc",
        "--local",
        "--persist-to",
        prePersistDir,
        "--json",
        "--command",
        "PRAGMA foreign_key_check;",
      ],
      "",
    );
    const fkJson = JSON.parse(fkRaw);
    const fkRows = fkJson?.[0]?.results ?? [];
    if (fkRows.length !== 0) {
      throw new Error(`PRAGMA foreign_key_check non-empty after 0006/0007 upgrade: ${JSON.stringify(fkRows)}`);
    }

    const countsRaw = runWrangler(
      [
        "d1",
        "execute",
        "hexa-crm",
        "--config",
        "workers/cloudflare/wrangler.jsonc",
        "--local",
        "--persist-to",
        prePersistDir,
        "--json",
        "--command",
        "SELECT (SELECT COUNT(*) FROM users) AS users_c, (SELECT COUNT(*) FROM company_members) AS members_c, (SELECT COUNT(*) FROM sessions) AS sessions_c, (SELECT COUNT(*) FROM openai_oauth_states) AS states_c, (SELECT COUNT(*) FROM openai_oauth_connections) AS conns_c, (SELECT id_token_ciphertext FROM openai_oauth_connections WHERE user_id = 1 AND client_id = 'cid') AS oauth_id_tok, (SELECT actor_id FROM inventory_movements WHERE id = 1) AS inv_actor, (SELECT COUNT(*) FROM sales) AS sales_c, (SELECT COUNT(*) FROM sale_lines) AS lines_c, (SELECT sale_id FROM cash_movements WHERE id = 1) AS cash_sale;",
      ],
      "",
    );
    const counts = JSON.parse(countsRaw)?.[0]?.results?.[0];
    if (
      !counts ||
      Number(counts.users_c) !== 2 ||
      Number(counts.members_c) !== 2 ||
      Number(counts.sessions_c) !== 1 ||
      Number(counts.states_c) !== 1 ||
      Number(counts.conns_c) !== 1 ||
      counts.oauth_id_tok !== "" ||
      Number(counts.inv_actor) !== 1 ||
      Number(counts.sales_c) !== 1 ||
      Number(counts.lines_c) !== 1 ||
      Number(counts.cash_sale) !== 1
    ) {
      throw new Error(`0001..0005 -> 0006 -> 0007 upgrade lost seeded data/FKs: ${JSON.stringify(counts)}`);
    }

    // Verify composite PK (user_id, client_id) after 0007 allows distinct client_ids per user
    const compositePkRaw = runWrangler(
      [
        "d1",
        "execute",
        "hexa-crm",
        "--config",
        "workers/cloudflare/wrangler.jsonc",
        "--local",
        "--persist-to",
        prePersistDir,
        "--json",
        "--command",
        "INSERT INTO openai_oauth_connections (user_id, client_id, token_ciphertext, id_token_ciphertext, expires_at) VALUES (1, 'cid_2', 'v1.cipher2', 'v1.id2', 9999999999999); SELECT COUNT(*) AS conns_c FROM openai_oauth_connections WHERE user_id = 1;",
      ],
      "",
    );
    const compositeCount = Number(JSON.parse(compositePkRaw)?.[1]?.results?.[0]?.conns_c ?? 0);
    if (compositeCount !== 2) {
      throw new Error(`0007 composite PK (user_id, client_id) check failed: count=${compositeCount}`);
    }
    console.log("0001..0005 -> 0006 -> 0007 upgrade preservation check PASSED:", JSON.stringify(counts));
  } finally {
    rmSync(UPGRADE_DIR, { recursive: true, force: true });
  }
}

verifyUpgradePreservation();

async function req(route, opts = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}${route}`, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

rmSync(PERSIST_DIR, { recursive: true, force: true });
rmSync(".wrangler", { recursive: true, force: true });
rmSync("workers/cloudflare/.wrangler", { recursive: true, force: true });

const mig = spawnSync(
  "npx",
  [
    "wrangler",
    "d1",
    "migrations",
    "apply",
    "hexa-crm",
    "--config",
    "workers/cloudflare/wrangler.jsonc",
    "--local",
    "--persist-to",
    PERSIST_DIR,
  ],
  { input: "y\n", encoding: "utf8" },
);
if (mig.status !== 0) {
  console.error("Wrangler D1 migration failed:\n", mig.stdout, mig.stderr);
  process.exit(1);
}

const worker = spawn(
  "npx",
  [
    "wrangler",
    "dev",
    "--config",
    "workers/cloudflare/wrangler.jsonc",
    "--local",
    "--persist-to",
    PERSIST_DIR,
    "--port",
    String(PORT),
    "--ip",
    "127.0.0.1",
  ],
  { detached: true, stdio: ["ignore", "pipe", "pipe"] },
);

let logs = "";
worker.stdout.on("data", (d) => (logs += d.toString()));
worker.stderr.on("data", (d) => (logs += d.toString()));

let failed = false;
try {
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      const h = await req("/api/v1/health");
      if (h.status === 200) {
        healthy = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!healthy) throw new Error("Wrangler local worker no alcanzó /api/v1/health 200");

  for (const spaRoute of ["/", "/login", "/inventario"]) {
    const page = await req(spaRoute);
    if (page.status !== 200 || !page.text.includes("<!doctype html>")) {
      throw new Error(`SPA route ${spaRoute} failed: ${page.status} ${page.text.slice(0, 120)}`);
    }
  }

  const health = await req("/api/v1/health");
  if (health.status !== 200 || health.json?.backend !== "cloudflare-d1") {
    throw new Error(`Unexpected health response: ${health.status} ${health.text}`);
  }
  console.log("CF Health:", health.text);

  const login = await req("/api/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cmd: "login", args: { username: "admin", pin: "1234" } }),
  });
  if (login.status !== 200 || !login.json?.token) throw new Error(`CF login failed: ${login.status} ${login.text}`);
  const auth = { "content-type": "application/json", authorization: `Bearer ${login.json.token}` };

  const wh = await req("/api/rpc", { method: "POST", headers: auth, body: JSON.stringify({ cmd: "list_warehouses", args: {} }) });
  if (wh.status !== 200 || !Array.isArray(wh.json) || wh.json.length < 1) throw new Error(`list_warehouses failed: ${wh.status}`);

  const locs = await req("/api/rpc", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ cmd: "list_stock_locations", args: { warehouse_id: wh.json[0].id } }),
  });
  if (locs.status !== 200 || !Array.isArray(locs.json) || locs.json.length < 1) throw new Error(`list_stock_locations failed: ${locs.status}`);

  const sup = await req("/api/rpc", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ cmd: "upsert_supplier", args: { input: { name: "Proveedor D1 QA", email: "d1@test" } } }),
  });
  if (sup.status !== 200 || !sup.json?.id) throw new Error(`upsert_supplier failed: ${sup.status} ${sup.text}`);

  const prod = await req("/api/rpc", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      cmd: "upsert_product",
      args: {
        input: {
          sku: "D1-QA-01",
          name: "Producto D1 QA",
          stock: 10,
          min_stock: 2,
          cost_cents: 400,
          price_cents: 1000,
          vat_rate: 21,
          publication_status: "published",
          sales_policy: "own_stock",
          active: true,
        },
      },
    }),
  });
  if (prod.status !== 200 || !prod.json?.id) throw new Error(`upsert_product failed: ${prod.status} ${prod.text}`);

  const rpcSale = await req("/api/rpc", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ cmd: "create_sale", args: { lines: [{ product_id: prod.json.id, qty: 2 }], notes: "Venta D1 RPC" } }),
  });
  if (rpcSale.status !== 200 || rpcSale.json?.total_cents !== 2000 || !Array.isArray(rpcSale.json?.lines)) {
    throw new Error(`RPC create_sale failed: ${rpcSale.status} ${rpcSale.text}`);
  }

  const dash = await req("/api/rpc", { method: "POST", headers: auth, body: JSON.stringify({ cmd: "dashboard_stats", args: {} }) });
  if (dash.status !== 200 || Number(dash.json?.sales_today_count ?? 0) < 1) {
    throw new Error(`dashboard_stats failed: ${dash.status} ${dash.text}`);
  }

  const opLogin = await req("/api/v1/operator/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenant_code: "HEXA", username: "cajero", password: "0000" }),
  });
  if (opLogin.status !== 200 || !opLogin.json?.token) throw new Error(`CF operator/login failed: ${opLogin.status} ${opLogin.text}`);
  const opAuth = { authorization: `Bearer ${opLogin.json.token}`, "content-type": "application/json" };

  const missingKey = await req("/api/v1/operator/sales", {
    method: "POST",
    headers: opAuth,
    body: JSON.stringify({ lines: [{ product_id: prod.json.id, qty: 1 }] }),
  });
  if (missingKey.status !== 400) throw new Error(`Expected 400 without Idempotency-Key, got ${missingKey.status}`);

  const salePayload = JSON.stringify({ lines: [{ product_id: prod.json.id, qty: 1 }], notes: "Venta D1 Operador" });
  const opSale = await req("/api/v1/operator/sales", {
    method: "POST",
    headers: { ...opAuth, "Idempotency-Key": "d1-qa-sale-1" },
    body: salePayload,
  });
  if (opSale.status !== 201 || opSale.json?.total_cents !== 1000) throw new Error(`CF operator/sales POST failed: ${opSale.status} ${opSale.text}`);

  const replay = await req("/api/v1/operator/sales", {
    method: "POST",
    headers: { ...opAuth, "Idempotency-Key": "d1-qa-sale-1" },
    body: salePayload,
  });
  if (replay.status !== 201 || replay.json?.id !== opSale.json.id) {
    throw new Error(`CF operator/sales replay failed: ${replay.status} ${replay.text}`);
  }

  const conflict = await req("/api/v1/operator/sales", {
    method: "POST",
    headers: { ...opAuth, "Idempotency-Key": "d1-qa-sale-1" },
    body: JSON.stringify({ lines: [{ product_id: prod.json.id, qty: 2 }] }),
  });
  if (conflict.status !== 409) throw new Error(`Expected 409 conflict, got ${conflict.status}`);

  const opProd = await req("/api/v1/operator/products", { headers: opAuth });
  const updatedProd = opProd.json?.data?.find((p) => p.id === prod.json.id);
  if (!updatedProd || updatedProd.stock !== 7) {
    throw new Error(`Expected final stock=7 after RPC(2) + operator(1), got ${JSON.stringify(updatedProd)}`);
  }

  const opSales = await req("/api/v1/operator/sales", { headers: opAuth });
  if (opSales.status !== 200 || !Array.isArray(opSales.json?.data) || opSales.json.data.length < 2) {
    throw new Error(`CF operator/sales GET failed: ${opSales.status} ${opSales.text}`);
  }

  // M5 (#81): Multi-page cursor pagination in real D1 (RPC + /api/v1/operator/products)
  for (const sku of ["D1-PAG-01", "D1-PAG-02", "D1-PAG-03"]) {
    const p = await req("/api/rpc", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        cmd: "upsert_product",
        args: {
          input: {
            sku,
            name: `Producto Paginación ${sku}`,
            stock: 5,
            min_stock: 1,
            cost_cents: 100,
            price_cents: 500,
            vat_rate: 21,
            publication_status: "published",
            sales_policy: "own_stock",
            active: true,
          },
        },
      }),
    });
    if (p.status !== 200 || !p.json?.id) {
      throw new Error(`upsert_product(${sku}) failed: ${p.status} ${p.text}`);
    }
  }

  const fullProdList = await req("/api/rpc", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ cmd: "list_products", args: { active_only: false } }),
  });
  if (fullProdList.status !== 200 || !Array.isArray(fullProdList.json) || fullProdList.json.length < 4) {
    throw new Error(`Full list_products failed: ${fullProdList.status} ${fullProdList.text}`);
  }

  const pagedIds = [];
  let rpcCursor = null;
  let rpcPageCount = 0;
  do {
    const pageRes = await req("/api/rpc", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        cmd: "list_products",
        args: rpcCursor
          ? { active_only: false, paginated: true, limit: 2, cursor: rpcCursor }
          : { active_only: false, paginated: true, limit: 2 },
      }),
    });
    if (pageRes.status !== 200 || !Array.isArray(pageRes.json?.items)) {
      throw new Error(`Paginated list_products failed: ${pageRes.status} ${pageRes.text}`);
    }
    if (pageRes.json.items.length > 2) {
      throw new Error(`Paginated list_products exceeded limit=2: ${pageRes.json.items.length}`);
    }
    for (const item of pageRes.json.items) {
      if (item.company_id !== 1) {
        throw new Error(`Cross-tenant product leaked into company 1 page: ${JSON.stringify(item)}`);
      }
      pagedIds.push(item.id);
    }
    rpcPageCount += 1;
    rpcCursor = pageRes.json.has_more ? pageRes.json.next_cursor : null;
  } while (rpcCursor);

  if (
    rpcPageCount < 2 ||
    pagedIds.length !== fullProdList.json.length ||
    new Set(pagedIds).size !== fullProdList.json.length
  ) {
    throw new Error(
      `RPC cursor pagination mismatch: pages=${rpcPageCount}, collected=${pagedIds.length}, expected=${fullProdList.json.length}`,
    );
  }

  const opPagedIds = [];
  let opCursor = null;
  let opPageCount = 0;
  do {
    const opUrl = opCursor
      ? `/api/v1/operator/products?limit=2&cursor=${encodeURIComponent(opCursor)}`
      : "/api/v1/operator/products?limit=2";
    const opPage = await req(opUrl, { headers: opAuth });
    if (opPage.status !== 200 || !Array.isArray(opPage.json?.data)) {
      throw new Error(`Operator paginated products failed: ${opPage.status} ${opPage.text}`);
    }
    if (opPage.json.data.length > 2) {
      throw new Error(`Operator paginated products exceeded limit=2: ${opPage.json.data.length}`);
    }
    for (const item of opPage.json.data) {
      opPagedIds.push(item.id);
    }
    opPageCount += 1;
    opCursor = opPage.json.has_more ? opPage.json.next_cursor : null;
  } while (opCursor);

  if (
    opPageCount < 2 ||
    opPagedIds.length !== fullProdList.json.length ||
    new Set(opPagedIds).size !== fullProdList.json.length
  ) {
    throw new Error(
      `Operator cursor pagination mismatch: pages=${opPageCount}, collected=${opPagedIds.length}, expected=${fullProdList.json.length}`,
    );
  }

  const aiHealth = await req("/api/rpc", { method: "POST", headers: auth, body: JSON.stringify({ cmd: "ollama_health", args: {} }) });
  if (aiHealth.status !== 200 || aiHealth.json?.provider !== "unconfigured") {
    throw new Error(`Expected ollama_health provider=unconfigured, got ${aiHealth.status} ${aiHealth.text}`);
  }

  const aiStreamUnauth = await req("/api/ai/stream", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
  });
  if (aiStreamUnauth.status !== 401) {
    throw new Error(`Expected 401 for unauthenticated /api/ai/stream, got ${aiStreamUnauth.status}`);
  }

  const aiStreamUnconf = await req("/api/ai/stream", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
  });
  if (aiStreamUnconf.status !== 503 || !aiStreamUnconf.json?.error) {
    throw new Error(`Expected 503 JSON for unconfigured /api/ai/stream, got ${aiStreamUnconf.status} ${aiStreamUnconf.text}`);
  }

  const oauthStatusUnauth = await req("/api/ai/openai/status");
  if (oauthStatusUnauth.status !== 401) {
    throw new Error(`Expected 401 for unauthenticated /api/ai/openai/status, got ${oauthStatusUnauth.status}`);
  }

  const oauthStatusAuth = await req("/api/ai/openai/status", { headers: auth });
  if (
    oauthStatusAuth.status !== 200 ||
    oauthStatusAuth.json?.connected !== false ||
    !["dynamic", "needs_client_id"].includes(oauthStatusAuth.json?.mode) ||
    oauthStatusAuth.json?.encryption_key_configured !== false
  ) {
    throw new Error(`Unexpected /api/ai/openai/status response: ${oauthStatusAuth.status} ${oauthStatusAuth.text}`);
  }

  const setOAuthClient = await req("/api/rpc", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ cmd: "update_settings", args: { partial: { openai_oauth_client_id: "oaiapp_e2e_test" } } }),
  });
  if (setOAuthClient.status !== 200 || setOAuthClient.json?.openai_oauth_client_id !== "oaiapp_e2e_test") {
    throw new Error(`Failed to persist openai_oauth_client_id: ${setOAuthClient.status} ${setOAuthClient.text}`);
  }

  const oauthStatusReg = await req("/api/ai/openai/status", { headers: auth });
  if (oauthStatusReg.status !== 200 || oauthStatusReg.json?.mode !== "registered" || !oauthStatusReg.json?.client_id_configured) {
    throw new Error(`Expected registered OAuth mode, got ${oauthStatusReg.status} ${oauthStatusReg.text}`);
  }

  const oauthConnectNoKey = await req("/api/ai/openai/connect", { method: "POST", headers: auth });
  if (oauthConnectNoKey.status !== 503 || !oauthConnectNoKey.json?.error) {
    throw new Error(`Expected 503 for /api/ai/openai/connect without encryption key, got ${oauthConnectNoKey.status} ${oauthConnectNoKey.text}`);
  }

  const api404 = await req("/api/v1/does-not-exist");
  if (api404.status !== 404 || !api404.json?.error) throw new Error(`Expected JSON 404, got ${api404.status} ${api404.text}`);

  async function rpc(cmd, args = {}, headers = auth) {
    const r = await req("/api/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ cmd, args }),
    });
    if (r.status === 501 || r.text.includes("Comando no disponible todavía en Cloudflare")) {
      throw new Error(`RPC ${cmd} returned 501 not implemented: ${r.text}`);
    }
    return r;
  }

  // v0.5.0 parity: Cash expense negation
  const balBefore = await rpc("get_cash_balance");
  if (balBefore.status !== 200 || typeof balBefore.json !== "number") {
    throw new Error(`get_cash_balance failed: ${balBefore.status} ${balBefore.text}`);
  }
  const cashExp = await rpc("create_cash_movement", {
    input: { kind: "expense", amount_cents: 500, category: "suministros", description: "Gasto QA D1" },
  });
  if (cashExp.status !== 200) throw new Error(`create_cash_movement failed: ${cashExp.status} ${cashExp.text}`);
  const balAfter = await rpc("get_cash_balance");
  if (balAfter.status !== 200 || balAfter.json !== balBefore.json - 500) {
    throw new Error(`Expected cash balance ${balBefore.json - 500}, got ${balAfter.json}`);
  }

  // v0.5.0 parity: Work categories, projects, & items
  const cat = await rpc("upsert_work_category", { input: { name: "D1 QA Cat", color: "#8b5cf6" } });
  if (cat.status !== 200 || !cat.json?.id) throw new Error(`upsert_work_category failed: ${cat.status} ${cat.text}`);
  const proj = await rpc("upsert_work_project", {
    input: { name: "Proyecto D1 QA", project_type: "own", status: "active" },
  });
  if (proj.status !== 200 || !proj.json?.id) throw new Error(`upsert_work_project failed: ${proj.status} ${proj.text}`);
  const item = await rpc("upsert_work_item", {
    input: { project_id: proj.json.id, category_id: cat.json.id, title: "Tarea D1 QA", type: "task", status: "in_progress" },
  });
  if (item.status !== 200 || !item.json?.id) throw new Error(`upsert_work_item failed: ${item.status} ${item.text}`);
  const itemsList = await rpc("list_work_items", { filters: { project_id: proj.json.id } });
  if (itemsList.status !== 200 || !Array.isArray(itemsList.json) || itemsList.json.length < 1) {
    throw new Error(`list_work_items failed: ${itemsList.status} ${itemsList.text}`);
  }

  // v0.5.0 parity: Fiscal profile, Customer, Budget -> Convert to Invoice -> Verifactu chain, Model 303
  const fiscal = await rpc("upsert_fiscal_profile", {
    input: {
      regime: "general",
      period: "quarterly",
      entity_type: "sociedad",
      verifactu_mode: "test",
      verifactu_producer_nif: "B12345678",
      verifactu_producer_name: "Hexa D1 SL",
      profile_completed: true,
      tax_setup: { vat_registered: true, vat_activity: "standard", corporate_tax: true },
    },
  });
  if (fiscal.status !== 200 || fiscal.json?.verifactu_mode !== "test") {
    throw new Error(`upsert_fiscal_profile failed: ${fiscal.status} ${fiscal.text}`);
  }
  const cust = await rpc("upsert_customer", {
    input: { name: "Cliente D1 SL", nif: "B87654321", email: "cli@d1.test" },
  });
  if (cust.status !== 200 || !cust.json?.id) throw new Error(`upsert_customer failed: ${cust.status} ${cust.text}`);

  const budget = await rpc("upsert_budget", {
    input: {
      customer_id: cust.json.id,
      project_explanation: "Servicio D1 E2E",
      lines: [{ description: "Implantación", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
    },
  });
  if (budget.status !== 200 || !budget.json?.id) throw new Error(`upsert_budget failed: ${budget.status} ${budget.text}`);
  const bSent = await rpc("update_budget_status", { id: budget.json.id, status: "sent" });
  if (bSent.status !== 200) throw new Error(`update_budget_status(sent) failed: ${bSent.status} ${bSent.text}`);
  const bAcc = await rpc("update_budget_status", { id: budget.json.id, status: "accepted" });
  if (bAcc.status !== 200) throw new Error(`update_budget_status(accepted) failed: ${bAcc.status} ${bAcc.text}`);
  const converted = await rpc("convert_budget_to_invoice", { id: budget.json.id });
  if (converted.status !== 200 || !converted.json?.invoice?.id) {
    throw new Error(`convert_budget_to_invoice failed: ${converted.status} ${converted.text}`);
  }
  const invId = converted.json.invoice.id;
  const invTotal = Number(converted.json.invoice.total_cents ?? 0);
  const invHalf = Math.floor(invTotal / 2);
  const invRest = invTotal - invHalf;
  const invPay1 = await rpc("add_invoice_payment", {
    input: { invoice_id: invId, amount_cents: invHalf, method: "bank_transfer", idempotency_key: "d1-e2e-inv-pay-1" },
  });
  if (invPay1.status !== 200 || !invPay1.json?.id) {
    throw new Error(`add_invoice_payment(1) failed: ${invPay1.status} ${invPay1.text}`);
  }
  const invPay1Replay = await rpc("add_invoice_payment", {
    input: { invoice_id: invId, amount_cents: invHalf, method: "bank_transfer", idempotency_key: "d1-e2e-inv-pay-1" },
  });
  if (invPay1Replay.status !== 200 || invPay1Replay.json?.id !== invPay1.json.id) {
    throw new Error(`add_invoice_payment idempotent replay failed: ${invPay1Replay.status} ${invPay1Replay.text}`);
  }
  const [invConc1, invConc2] = await Promise.all([
    rpc("add_invoice_payment", { input: { invoice_id: invId, amount_cents: invRest, method: "card" } }),
    rpc("add_invoice_payment", { input: { invoice_id: invId, amount_cents: invRest, method: "card" } }),
  ]);
  const invConcStatuses = [invConc1.status, invConc2.status].sort((a, b) => a - b);
  if (invConcStatuses[0] !== 200 || invConcStatuses[1] !== 409) {
    throw new Error(`Concurrent invoice payment expected [200,409], got ${invConcStatuses.join(",")}`);
  }
  const invPays = await rpc("list_invoice_payments", { invoice_id: invId });
  if (invPays.status !== 200 || !Array.isArray(invPays.json) || invPays.json.length !== 2) {
    throw new Error(`Expected 2 invoice_payments after replay + concurrency, got ${invPays.status} ${invPays.text}`);
  }
  const vfVerify = await rpc("verify_verifactu_chain");
  if (vfVerify.status !== 200 || vfVerify.json?.ok !== true) {
    throw new Error(`verify_verifactu_chain failed: ${vfVerify.status} ${vfVerify.text}`);
  }

  // v0.5.0 parity: Expense document + approve + payment + Model 303
  const exp = await rpc("upsert_expense_document", {
    input: {
      title: "Gasto D1 E2E",
      supplier_name: "Prov SL",
      issued_at: new Date().toISOString().slice(0, 10),
      base_cents: 1000,
      vat_rate: 21,
      vat_cents: 210,
      total_cents: 1210,
    },
  });
  if (exp.status !== 200 || !exp.json?.id) throw new Error(`upsert_expense_document failed: ${exp.status} ${exp.text}`);
  const expApp = await rpc("approve_expense_document", { id: exp.json.id });
  if (expApp.status !== 200 || expApp.json?.status !== "approved") {
    throw new Error(`approve_expense_document failed: ${expApp.status} ${expApp.text}`);
  }
  const expPay = await rpc("add_expense_payment", {
    input: { expense_id: exp.json.id, amount_cents: 1210, method: "bank_transfer" },
  });
  if (expPay.status !== 200 || !expPay.json?.id) {
    throw new Error(`add_expense_payment failed: ${expPay.status} ${expPay.text}`);
  }
  const m303 = await rpc("model303_draft", { from: "2020-01-01", to: "2099-12-31" });
  if (m303.status !== 200 || Number(m303.json?.input_vat_cents ?? 0) < 210) {
    throw new Error(`model303_draft failed: ${m303.status} ${m303.text}`);
  }

  // v0.5.0 parity: Employees & Payrolls
  const emp = await rpc("upsert_employee", {
    input: { first_name: "Elena", last_name: "D1", annual_gross_cents: 3000000, payments_per_year: 12 },
  });
  if (emp.status !== 200 || !emp.json?.id) throw new Error(`upsert_employee failed: ${emp.status} ${emp.text}`);
  const pay = await rpc("upsert_payroll", {
    input: { employee_id: emp.json.id, period: "2026-12", gross_cents: 250000, employee_ss_cents: 15000, irpf_cents: 35000, employer_ss_cents: 75000 },
  });
  if (pay.status !== 200 || pay.json?.net_cents !== 200000) {
    throw new Error(`upsert_payroll failed: ${pay.status} ${pay.text}`);
  }

  // v0.5.0 parity: Backup & Plugins & Google Drive / WhatsApp HTTP
  const backup = await rpc("export_backup");
  if (backup.status !== 200 || backup.json?.payload?.backend !== "d1") {
    throw new Error(`export_backup failed: ${backup.status} ${backup.text}`);
  }
  const plugins = await rpc("list_plugins");
  if (plugins.status !== 200 || !Array.isArray(plugins.json) || plugins.json.length < 1) {
    throw new Error(`list_plugins failed: ${plugins.status} ${plugins.text}`);
  }

  const gdStatus = await req("/api/storage/google-drive/status");
  if (gdStatus.status !== 200 || gdStatus.json?.connected !== false) {
    throw new Error(`/api/storage/google-drive/status failed: ${gdStatus.status} ${gdStatus.text}`);
  }
  const waMissing = await req("/api/whatsapp/upload/nonexistent");
  if (waMissing.status !== 410) {
    throw new Error(`/api/whatsapp/upload/nonexistent expected 410, got ${waMissing.status} ${waMissing.text}`);
  }

  // v0.5.0 parity: create_company (software_studio) + cliente portal + 403 isolation
  const comp2 = await rpc("create_company", {
    input: { legal_name: "Hexa Dev D1 SL", trade_name: "Hexa Dev D1", kind: "software_studio", entity_type: "sl" },
  });
  if (comp2.status !== 200 || !comp2.json?.id) throw new Error(`create_company failed: ${comp2.status} ${comp2.text}`);
  const sw = await rpc("set_active_company", { company_id: comp2.json.id });
  if (sw.status !== 200) throw new Error(`set_active_company failed: ${sw.status} ${sw.text}`);

  // M5 (#89 + #81): Empty company in real D1 returns HTTP 200 [] / { items: [], next_cursor: null, has_more: false } (distinct from 500/501)
  for (const emptyCmd of [
    "list_products",
    "list_suppliers",
    "list_customers",
    "list_sales",
    "list_cash_movements",
    "list_stock_balances",
    "list_inventory_movements",
    "list_expense_documents",
    "list_invoices",
    "list_budgets",
  ]) {
    const emptyArrRes = await rpc(emptyCmd, {});
    if (emptyArrRes.status !== 200 || !Array.isArray(emptyArrRes.json) || emptyArrRes.json.length !== 0) {
      throw new Error(`Empty company ${emptyCmd} expected 200 [], got ${emptyArrRes.status} ${emptyArrRes.text}`);
    }
    const emptyPagedRes = await rpc(emptyCmd, { paginated: true, limit: 10 });
    if (
      emptyPagedRes.status !== 200 ||
      !Array.isArray(emptyPagedRes.json?.items) ||
      emptyPagedRes.json.items.length !== 0 ||
      emptyPagedRes.json.next_cursor !== null ||
      emptyPagedRes.json.has_more !== false
    ) {
      throw new Error(
        `Empty company paginated ${emptyCmd} expected 200 empty envelope, got ${emptyPagedRes.status} ${emptyPagedRes.text}`,
      );
    }
  }
  const cProj = await rpc("upsert_work_project", {
    input: { name: "Portal D1 E2E", project_type: "client", status: "active" },
  });
  if (cProj.status !== 200 || !cProj.json?.id) throw new Error(`client project failed: ${cProj.status} ${cProj.text}`);
  const cUser = await rpc("upsert_user", {
    input: { username: "cli_d1_e2e", display_name: "Cliente D1", role: "cliente", project_ids: [cProj.json.id] },
  });
  if (cUser.status !== 200 || !cUser.json?.temporary_password) {
    throw new Error(`upsert_user(cliente) failed: ${cUser.status} ${cUser.text}`);
  }
  const cLogin = await rpc("login", { username: "cli_d1_e2e", password: cUser.json.temporary_password }, { "content-type": "application/json" });
  if (cLogin.status !== 200 || !cLogin.json?.token) {
    throw new Error(`cliente login failed: ${cLogin.status} ${cLogin.text}`);
  }
  const cAuth = { "content-type": "application/json", authorization: `Bearer ${cLogin.json.token}` };
  const pList = await rpc("portal_list_projects", {}, cAuth);
  if (pList.status !== 200 || !Array.isArray(pList.json) || pList.json.length !== 1) {
    throw new Error(`portal_list_projects failed: ${pList.status} ${pList.text}`);
  }
  const pGet = await rpc("portal_get_project", { reference: cProj.json.uid }, cAuth);
  if (pGet.status !== 200 || pGet.json?.id !== cProj.json.id) {
    throw new Error(`portal_get_project failed: ${pGet.status} ${pGet.text}`);
  }
  const pReq = await rpc("portal_create_request", {
    reference: cProj.json.uid,
    input: { type: "suggestion", title: "D1 E2E Req", description: "Prueba portal" },
  }, cAuth);
  if (pReq.status !== 200 || !pReq.json?.id) throw new Error(`portal_create_request failed: ${pReq.status} ${pReq.text}`);
  const pBlocked = await rpc("list_products", {}, cAuth);
  if (pBlocked.status !== 403) {
    throw new Error(`Expected 403 when cliente calls staff RPC list_products, got ${pBlocked.status} ${pBlocked.text}`);
  }

  console.log("ALL REAL D1 WORKER E2E ASSERTIONS PASSED");
} catch (err) {
  failed = true;
  console.error("CF D1 E2E ERROR:", err);
  if (logs) console.error("--- Wrangler logs tail ---\n" + logs.slice(-1500));
  process.exitCode = 1;
} finally {
  if (worker.pid) {
    try {
      process.kill(-worker.pid, "SIGTERM");
      await new Promise((r) => setTimeout(r, 150));
      process.kill(-worker.pid, "SIGKILL");
    } catch {}
  }
  rmSync(PERSIST_DIR, { recursive: true, force: true });
  rmSync(".wrangler", { recursive: true, force: true });
  rmSync("workers/cloudflare/.wrangler", { recursive: true, force: true });
  if (!failed) process.exit(0);
}
