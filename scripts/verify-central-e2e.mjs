import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";

const CONTAINER_NAME = "hexa-crm-qa-pg";
const PG_PORT = process.env.HEXA_QA_PG_PORT ?? "55432";
const PG_IMAGE = process.env.HEXA_QA_PG_IMAGE ?? "pgvector/pgvector:pg18";

function fail(message) {
  console.error(message);
  process.exit(2);
}

if (!existsSync("build/index.js")) {
  fail("Falta build/index.js. Ejecuta primero: npm run build");
}

function runDocker(args, allowFailure = false) {
  const res = spawnSync("docker", args, { encoding: "utf8" });
  if (!allowFailure && res.status !== 0) {
    throw new Error(`docker ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res;
}

async function waitHealth(port, expectedStatuses) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
      if (expectedStatuses.includes(res.status)) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Servidor en puerto ${port} no respondió a tiempo`);
}

async function req(port, path, opts = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

async function rpc(port, cmd, args, token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await req(port, "/api/rpc", {
    method: "POST",
    headers,
    body: JSON.stringify({ cmd, args }),
  });
  if (r.status !== 200) throw new Error(`RPC ${cmd} failed ${r.status}: ${r.text}`);
  return r.json;
}

async function testSelfHostedPg() {
  const dbUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/hexa_crm`;
  const migrationToken = "qa-mig-1";
  const port = 4187;
  const srv = spawn("node", ["build/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      ORIGIN: `http://127.0.0.1:${port}`,
      DATABASE_URL: dbUrl,
      HEXA_MIGRATION_TOKEN: migrationToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitHealth(port, [503, 200]);
    const mig = await req(port, "/api/v1/admin/migrate", {
      method: "POST",
      headers: { authorization: `Bearer ${migrationToken}` },
    });
    if (mig.status !== 200) throw new Error(`Migrate failed: ${mig.status} ${mig.text}`);
    const health = await req(port, "/api/v1/health");
    if (health.status !== 200) throw new Error(`Health failed: ${health.status} ${health.text}`);
    console.log("[PG Self-Hosted] Health:", health.text);

    await rpc(port, "public_meta", {});
    const { token } = await rpc(port, "login", { username: "admin", pin: "1234" });
    if (!token) throw new Error("Missing admin token");

    await rpc(
      port,
      "upsert_fiscal_profile",
      { input: { verifactu_mode: "test", verifactu_producer_nif: "B00000000" } },
      token,
    );
    const supplier = await rpc(port, "upsert_supplier", { input: { name: "Proveedor PG QA", email: "qa@prov.test" } }, token);
    const warehouses = await rpc(port, "list_warehouses", {}, token);
    const locs = await rpc(port, "list_stock_locations", { warehouse_id: warehouses[0].id }, token);
    const prod = await rpc(
      port,
      "upsert_product",
      {
        input: {
          sku: "QA-PG-01",
          name: "Producto PG QA",
          category: "General",
          cost_cents: 500,
          price_cents: 1200,
          stock: 20,
          min_stock: 3,
          vat_rate: 21,
          supplier_name: supplier.name,
          publication_status: "published",
          sales_policy: "own_stock",
          fulfillment_mode: "own_stock",
          active: true,
        },
      },
      token,
    );
    const mov = await rpc(
      port,
      "create_inventory_movement",
      { input: { product_id: prod.id, movement_type: "in", qty: 5, to_location_id: locs[0].id, notes: "Alta QA" } },
      token,
    );
    await rpc(port, "reverse_inventory_movement", { movement_id: mov.id, reason: "Test reverso" }, token);

    const cust = await rpc(port, "upsert_customer", { input: { name: "Cliente PG QA", nif: "12345678Z" } }, token);
    const sale = await rpc(port, "create_sale", { lines: [{ product_id: prod.id, qty: 3 }], customer_id: cust.id, notes: "Venta PG QA" }, token);
    await rpc(
      port,
      "return_sale_lines",
      { id: sale.id, lines: [{ line_id: sale.lines[0].id, qty: 1 }], notes: "Devolución parcial QA" },
      token,
    );
    const sale2 = await rpc(port, "create_sale", { lines: [{ product_id: prod.id, qty: 1 }], customer_id: cust.id, notes: "Venta anular QA" }, token);
    await rpc(port, "cancel_sale", { id: sale2.id }, token);

    const inv1 = await rpc(port, "issue_invoice", { input: { sale_id: sale.id, kind: "complete" } }, token);
    const rectInv = await rpc(
      port,
      "issue_invoice",
      { input: { rectifies_invoice_id: inv1.id, kind: "rectifying", notes: "Abono PG QA" } },
      token,
    );
    if (rectInv.rectifies_invoice_id !== inv1.id) {
      throw new Error(`Expected rectifies_invoice_id=${inv1.id}, got ${rectInv.rectifies_invoice_id}`);
    }

    const budget = await rpc(
      port,
      "upsert_budget",
      {
        input: {
          customer_id: cust.id,
          project_explanation: "Proyecto presupuesto QA",
          lines: [{ description: "Servicio QA", quantity: 2, unit_price_cents: 2500, vat_rate: 21 }],
        },
      },
      token,
    );
    await rpc(port, "update_budget_status", { id: budget.id, status: "accepted" }, token);
    const conv = await rpc(port, "convert_budget_to_invoice", { id: budget.id }, token);
    if (!conv?.invoice?.id) throw new Error("convert_budget_to_invoice failed");
    const reopened = await rpc(port, "reopen_invoiced_budget", { id: budget.id }, token);
    if (reopened.status !== "sent" || reopened.invoice_id !== null) {
      throw new Error(`Unexpected reopened budget: ${JSON.stringify(reopened)}`);
    }

    const vfVerify = await rpc(port, "verify_verifactu_chain", {}, token);
    if (!vfVerify?.ok) throw new Error(`VERI*FACTU chain invalid: ${JSON.stringify(vfVerify)}`);
    const vfRecords = await rpc(port, "list_verifactu_records", {}, token);
    if (!vfRecords.some((r) => r.invoice_id === conv.invoice.id && r.record_type === "anulacion")) {
      throw new Error("Missing VERI*FACTU anulacion record after reopen_invoiced_budget");
    }

    const companies = await rpc(port, "list_companies", {}, token);
    const tenantCode = companies[0]?.code;
    if (!tenantCode) throw new Error("Missing tenant company code");

    const prov = spawnSync("npm", ["run", "central:provision-operator"], {
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        HEXA_TENANT_CODE: tenantCode,
        HEXA_OPERATOR_USERNAME: "op_qa",
        HEXA_OPERATOR_DISPLAY_NAME: "Operador QA",
        HEXA_OPERATOR_PASSWORD: "QaPassword!2026",
        HEXA_OPERATOR_ROLE: "admin",
      },
      encoding: "utf8",
    });
    if (prov.status !== 0) throw new Error(`provision-operator failed: ${prov.stderr}\n${prov.stdout}`);

    const opLogin = await req(port, "/api/v1/operator/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant_code: tenantCode, username: "op_qa", password: "QaPassword!2026" }),
    });
    if (opLogin.status !== 200 || !opLogin.json?.token) throw new Error(`operator/login failed: ${opLogin.status} ${opLogin.text}`);
    const opHeaders = { authorization: `Bearer ${opLogin.json.token}`, "content-type": "application/json" };

    const opMe = await req(port, "/api/v1/operator/me", { headers: opHeaders });
    if (opMe.status !== 200 || opMe.json?.operator?.username !== "op_qa") throw new Error(`operator/me failed: ${opMe.status}`);
    const opDash = await req(port, "/api/v1/operator/dashboard", { headers: opHeaders });
    if (opDash.status !== 200 || typeof opDash.json?.sales_today_count !== "number") throw new Error(`operator/dashboard failed: ${opDash.status}`);
    const opProd = await req(port, "/api/v1/operator/products", { headers: opHeaders });
    if (opProd.status !== 200 || !Array.isArray(opProd.json?.data)) throw new Error(`operator/products GET failed: ${opProd.status}`);

    const postProd = await req(port, "/api/v1/operator/products", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({
        sku: "OP-PG-01",
        name: "Operator PG",
        cost_cents: 100,
        price_cents: 300,
        stock: 5,
        vat_rate: 21,
        publication_status: "published",
        sales_policy: "own_stock",
      }),
    });
    if (postProd.status !== 201 || !postProd.json?.id) throw new Error(`operator/products POST failed: ${postProd.status} ${postProd.text}`);

    const postCust = await req(port, "/api/v1/operator/customers", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ name: "Cliente Operator QA", nif: "B87654321" }),
    });
    if (postCust.status !== 201 || !postCust.json?.id) throw new Error(`operator/customers POST failed: ${postCust.status}`);
    const opCust = await req(port, "/api/v1/operator/customers", { headers: opHeaders });
    if (opCust.status !== 200 || !Array.isArray(opCust.json?.data)) throw new Error(`operator/customers GET failed: ${opCust.status}`);

    const saleBody = JSON.stringify({
      lines: [{ product_id: postProd.json.id, qty: 1 }],
      customer_id: postCust.json.id,
      notes: "Venta operator QA",
    });
    const postSale = await req(port, "/api/v1/operator/sales", {
      method: "POST",
      headers: { ...opHeaders, "Idempotency-Key": "qa-sale-key-1" },
      body: saleBody,
    });
    if (postSale.status !== 201 || !postSale.json?.id) throw new Error(`operator/sales POST failed: ${postSale.status} ${postSale.text}`);
    const replaySale = await req(port, "/api/v1/operator/sales", {
      method: "POST",
      headers: { ...opHeaders, "Idempotency-Key": "qa-sale-key-1" },
      body: saleBody,
    });
    if (replaySale.status !== 201 || replaySale.json?.id !== postSale.json.id) {
      throw new Error(`operator/sales replay failed: ${replaySale.status} ${replaySale.text}`);
    }
    const conflictSale = await req(port, "/api/v1/operator/sales", {
      method: "POST",
      headers: { ...opHeaders, "Idempotency-Key": "qa-sale-key-1" },
      body: JSON.stringify({ lines: [{ product_id: postProd.json.id, qty: 2 }] }),
    });
    if (conflictSale.status !== 409) throw new Error(`Expected 409 idempotency_conflict, got ${conflictSale.status}`);

    const opSales = await req(port, "/api/v1/operator/sales", { headers: opHeaders });
    if (opSales.status !== 200 || !Array.isArray(opSales.json?.data)) throw new Error(`operator/sales GET failed: ${opSales.status}`);
    console.log("[PG Self-Hosted] ALL PASSED (RPC + Rectify + Reopen + VERI*FACTU + Operator REST + Idempotency)");
  } finally {
    srv.kill("SIGTERM");
  }
}

async function testCentralProductionMode() {
  const dbUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/hexa_central_qa`;
  const migrationToken = "qa-mig-2";
  const port = 4188;
  const srv = spawn("node", ["build/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      ORIGIN: `http://127.0.0.1:${port}`,
      DATABASE_URL: dbUrl,
      HEXA_CENTRAL_MODE: "1",
      HEXA_MIGRATION_TOKEN: migrationToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitHealth(port, [503, 200]);
    const pre = await req(port, "/api/v1/health");
    if (pre.status !== 503) throw new Error(`Expected 503 pre-migrate, got ${pre.status}`);
    const unauth = await req(port, "/api/v1/admin/migrate", { method: "POST" });
    if (unauth.status !== 401) throw new Error(`Expected 401 unauth migrate, got ${unauth.status}`);
    const mig = await req(port, "/api/v1/admin/migrate", {
      method: "POST",
      headers: { authorization: `Bearer ${migrationToken}` },
    });
    if (mig.status !== 200) throw new Error(`Central migrate failed: ${mig.status} ${mig.text}`);
    const health = await req(port, "/api/v1/health");
    if (health.status !== 200) throw new Error(`Central health failed: ${health.status} ${health.text}`);

    const badLogin = await req(port, "/api/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cmd: "login", args: { username: "admin", pin: "1234" } }),
    });
    if (badLogin.status === 200) throw new Error("Demo user should NOT exist in HEXA_CENTRAL_MODE=1");

    const ten = spawnSync("npm", ["run", "central:provision-tenant"], {
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        HEXA_TENANT_CODE: "QATENANT",
        HEXA_TENANT_LEGAL_NAME: "QA Tenant SL",
        HEXA_TENANT_TRADE_NAME: "QA Tenant",
        HEXA_TENANT_NIF: "B12345678",
      },
      encoding: "utf8",
    });
    if (ten.status !== 0) throw new Error(`provision-tenant failed: ${ten.stderr}\n${ten.stdout}`);

    const op = spawnSync("npm", ["run", "central:provision-operator"], {
      env: {
        ...process.env,
        DATABASE_URL: dbUrl,
        HEXA_TENANT_CODE: "QATENANT",
        HEXA_OPERATOR_USERNAME: "central_op",
        HEXA_OPERATOR_DISPLAY_NAME: "Central Operator",
        HEXA_OPERATOR_PASSWORD: "CentralPassword!2026",
        HEXA_OPERATOR_ROLE: "admin",
      },
      encoding: "utf8",
    });
    if (op.status !== 0) throw new Error(`provision-operator failed: ${op.stderr}\n${op.stdout}`);

    const opLogin = await req(port, "/api/v1/operator/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant_code: "QATENANT", username: "central_op", password: "CentralPassword!2026" }),
    });
    if (opLogin.status !== 200 || !opLogin.json?.token) throw new Error(`central operator/login failed: ${opLogin.status}`);
    const opHeaders = { authorization: `Bearer ${opLogin.json.token}` };

    const opMe = await req(port, "/api/v1/operator/me", { headers: opHeaders });
    if (opMe.status !== 200) throw new Error(`central operator/me failed: ${opMe.status}`);
    const opDash = await req(port, "/api/v1/operator/dashboard", { headers: opHeaders });
    if (opDash.status !== 200) throw new Error(`central operator/dashboard failed: ${opDash.status}`);
    console.log("[PG Central Production] ALL PASSED (503 pre-migrate, 200 post-migrate, no demo user leak, tenant+operator provisioning)");
  } finally {
    srv.kill("SIGTERM");
  }
}

runDocker(["rm", "-f", CONTAINER_NAME], true);
try {
  runDocker([
    "run",
    "-d",
    "--name",
    CONTAINER_NAME,
    "-e",
    "POSTGRES_USER=postgres",
    "-e",
    "POSTGRES_PASSWORD=postgres",
    "-e",
    "POSTGRES_DB=hexa_crm",
    "-p",
    `127.0.0.1:${PG_PORT}:5432`,
    PG_IMAGE,
  ]);
  for (let i = 0; i < 30; i++) {
    const ready = runDocker(["exec", CONTAINER_NAME, "pg_isready", "-U", "postgres", "-d", "hexa_crm"], true);
    if (ready.status === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  runDocker(["exec", CONTAINER_NAME, "psql", "-U", "postgres", "-d", "hexa_crm", "-c", "CREATE DATABASE hexa_central_qa;"]);
  await testSelfHostedPg();
  await testCentralProductionMode();
} finally {
  runDocker(["rm", "-f", CONTAINER_NAME], true);
}
