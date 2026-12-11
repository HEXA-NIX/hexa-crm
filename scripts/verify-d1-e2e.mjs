import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const PORT = Number(process.env.HEXA_QA_D1_PORT ?? 8791);
const PERSIST_DIR = path.join(tmpdir(), `hexa-crm-d1-e2e-${process.pid}`);

if (!existsSync("build/index.html")) {
  console.error("Falta build/index.html. Ejecuta primero: npm run build:cloudflare");
  process.exit(2);
}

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
