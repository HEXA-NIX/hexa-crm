import {
  decryptOAuthPayload,
  encryptOAuthPayload,
} from "../../../../src/lib/ai/oauth-crypto";
import {
  createOpenAiAuthorization,
  exchangeOpenAiCode,
  hasDirectPlanScope,
  OPENAI_OAUTH_DYNAMIC_CLIENT_ID,
  refreshOpenAiToken,
  resolveOpenAiOAuthClient,
  revokeOpenAiToken,
  type OpenAiOAuthCredential,
} from "../../../../src/lib/ai/openai-oauth";
import {
  buildCrmSystemPrompt,
  checkAiHealth,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  runAiChat,
  streamAiChat,
  type AiProviderConfig,
} from "../../../../src/lib/ai/provider";
import type { AiMessage, Product, Sale } from "../../../../src/lib/types";
import {
  authenticate,
  bearerToken,
  errorResponse,
  HttpError,
  json,
  oauthMasterKey,
  readSettings,
  requireActiveCompany,
} from "../db";
import type { Env, LoadedUserOAuth, RpcContext, WorkerSettings } from "../types";
import { queryDashboardStats } from "./inventory_sales";

export const AI_COMMANDS: ReadonlySet<string> = new Set(["ollama_health", "ai_chat"]);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function openaiOAuthPopupHtml(ok: boolean, message: string, status = 200): Response {
  const payload = JSON.stringify({ type: "hexa-openai-oauth", ok, message }).replace(/</g, "\\u003c");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>ChatGPT OAuth</title><p>${ok ? "ChatGPT conectado. Ya puedes cerrar esta ventana." : "No se pudo conectar ChatGPT."}</p>${!ok && message ? `<p>${escapeHtml(message)}</p>` : ""}<script>window.opener?.postMessage(${payload}, window.location.origin); window.close();</script>`,
    {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    },
  );
}

export async function loadUserOpenAiOAuth(env: Env, userId: number): Promise<LoadedUserOAuth> {
  const empty: LoadedUserOAuth = {
    connected: false,
    access_token: "",
    refresh_token: "",
    account_email: "",
    has_direct_plan_scope: false,
    expires_at: null,
    client_id: "",
    ext_agent_host_id: "",
    error: "",
  };

  let row: Record<string, unknown> | null = null;
  try {
    row = await env.DB.prepare(
      "SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ?",
    )
      .bind(userId)
      .first<Record<string, unknown>>();
  } catch {
    return empty;
  }

  if (!row) return empty;
  const masterKey = oauthMasterKey(env);
  const baseMeta = {
    connected: true,
    access_token: "",
    refresh_token: "",
    account_email: String(row.account_email ?? ""),
    has_direct_plan_scope: hasDirectPlanScope(String(row.granted_scopes ?? "")),
    expires_at: Number(row.expires_at ?? 0) || null,
    client_id: String(row.client_id ?? ""),
    ext_agent_host_id: String(row.ext_agent_host_id ?? ""),
    error: "",
  };
  if (!masterKey) {
    return {
      ...baseMeta,
      error: "Falta el secreto HEXA_MASTER_ENCRYPTION_KEY (o OPENAI_OAUTH_ENCRYPTION_KEY) en el servidor.",
    };
  }

  try {
    const rawJson = await decryptOAuthPayload(String(row.token_ciphertext ?? ""), masterKey);
    const parsed = JSON.parse(rawJson) as OpenAiOAuthCredential;
    const refreshed = await refreshOpenAiToken({
      credential: parsed,
      clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
    });
    if (refreshed.access_token !== parsed.access_token || refreshed.expires_at !== parsed.expires_at) {
      const nextCipher = await encryptOAuthPayload(JSON.stringify(refreshed), masterKey);
      await env.DB.prepare(
        "UPDATE openai_oauth_connections SET token_ciphertext = ?, granted_scopes = ?, expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
      )
        .bind(nextCipher, refreshed.scope, refreshed.expires_at, userId)
        .run();
    }
    return {
      connected: true,
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      account_email: refreshed.account_email || baseMeta.account_email,
      has_direct_plan_scope: hasDirectPlanScope(refreshed.scope || String(row.granted_scopes ?? "")),
      expires_at: refreshed.expires_at,
      client_id: refreshed.client_id || baseMeta.client_id,
      ext_agent_host_id: baseMeta.ext_agent_host_id,
      error: "",
    };
  } catch (cause) {
    return {
      ...baseMeta,
      error: cause instanceof Error ? cause.message : "La sesión OAuth de ChatGPT no es válida.",
    };
  }
}

export function workerAiConfig(env: Env, settings: WorkerSettings, oauth: LoadedUserOAuth): AiProviderConfig {
  return {
    aiProvider: settings.ai_provider,
    openaiOAuthAccessToken: oauth.access_token || null,
    openaiOAuthEmail: oauth.account_email || null,
    openaiOAuthConnected: oauth.connected && !oauth.error && Boolean(oauth.access_token),
    openaiOAuthHasDirectPlanScope: oauth.has_direct_plan_scope,
    openaiOAuthError: oauth.error || null,
    openaiApiKey: env.OPENAI_API_KEY,
    openaiBaseUrl: settings.openai_base_url || env.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL,
    openaiModel: settings.openai_model || env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
    ollamaUrl: settings.ollama_url,
    ollamaModel: settings.ollama_model,
  };
}

function mapProductForAi(row: Record<string, unknown>): Product {
  return {
    ...(row as unknown as Product),
    active: !!row.active,
  };
}

async function buildWorkerAiPrompt(env: Env, companyId: number, settings: WorkerSettings): Promise<string> {
  const [company, stats, productRows, saleRows] = await Promise.all([
    env.DB.prepare("SELECT trade_name FROM companies WHERE id = ?")
      .bind(companyId)
      .first<{ trade_name?: string }>(),
    queryDashboardStats(env, companyId),
    env.DB.prepare("SELECT * FROM products WHERE company_id = ? AND active = 1 ORDER BY name")
      .bind(companyId)
      .all<Record<string, unknown>>(),
    env.DB.prepare(
      "SELECT s.*, c.name AS customer_name FROM sales s LEFT JOIN customers c ON c.id=s.customer_id WHERE s.company_id=? ORDER BY s.sold_at DESC LIMIT 50",
    )
      .bind(companyId)
      .all<Record<string, unknown>>(),
  ]);

  const products = productRows.results.map(mapProductForAi);
  const sales: Sale[] = [];
  for (const row of saleRows.results) {
    const lineRows = await env.DB.prepare(
      "SELECT sl.*, p.name AS product_name FROM sale_lines sl JOIN products p ON p.id = sl.product_id WHERE sl.sale_id = ?",
    )
      .bind(row.id)
      .all<Record<string, unknown>>();
    sales.push({
      ...(row as unknown as Sale),
      lines: lineRows.results as unknown as Sale["lines"],
    });
  }

  return buildCrmSystemPrompt({
    shopName: String(company?.trade_name || settings.shop_name || "Hexa"),
    stats,
    products,
    sales,
  });
}

async function openaiOAuthStatus(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await authenticate(env, request, {});
  const companyId = await requireActiveCompany(env, user, bearerToken(request, {})).catch(() => 0);
  const [settings, oauth] = await Promise.all([
    readSettings(env.DB, companyId, env),
    loadUserOpenAiOAuth(env, user.id),
  ]);
  const configuredClientId = (settings.openai_oauth_client_id || env.OPENAI_OAUTH_CLIENT_ID || "").trim();
  const persistedIssued =
    oauth.client_id && oauth.client_id !== OPENAI_OAUTH_DYNAMIC_CLIENT_ID ? oauth.client_id : null;
  const resolution = resolveOpenAiOAuthClient(url, configuredClientId, persistedIssued);
  return json({
    connected: oauth.connected && !oauth.error && Boolean(oauth.access_token),
    account_email: oauth.account_email,
    has_direct_plan_scope: oauth.has_direct_plan_scope,
    expires_at: oauth.expires_at,
    redirect_uri: resolution.redirectUri,
    client_id_configured: Boolean(configuredClientId),
    mode: resolution.mode,
    encryption_key_configured: Boolean(oauthMasterKey(env)),
  });
}

async function openaiOAuthConnect(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await authenticate(env, request, {});
  if (!oauthMasterKey(env)) {
    return errorResponse(
      "Falta el secreto HEXA_MASTER_ENCRYPTION_KEY (o OPENAI_OAUTH_ENCRYPTION_KEY) en el servidor para cifrar los tokens OAuth.",
      503,
    );
  }
  const companyId = await requireActiveCompany(env, user, bearerToken(request, {}));
  const [settings, existing] = await Promise.all([
    readSettings(env.DB, companyId, env),
    loadUserOpenAiOAuth(env, user.id),
  ]);
  const configuredClientId = (settings.openai_oauth_client_id || env.OPENAI_OAUTH_CLIENT_ID || "").trim();
  const persistedIssued =
    existing.client_id && existing.client_id !== OPENAI_OAUTH_DYNAMIC_CLIENT_ID
      ? existing.client_id
      : null;

  let authData: Awaited<ReturnType<typeof createOpenAiAuthorization>>;
  try {
    authData = await createOpenAiAuthorization({
      requestUrl: url,
      configuredClientId,
      persistedIssuedClientId: persistedIssued,
      existingHostId: existing.ext_agent_host_id || null,
    });
  } catch (cause) {
    return errorResponse(cause instanceof Error ? cause.message : "OAuth de ChatGPT no disponible", 400);
  }

  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM openai_oauth_states WHERE datetime(expires_at) <= CURRENT_TIMESTAMP"),
    env.DB.prepare(
      `INSERT INTO openai_oauth_states (state, user_id, company_id, code_verifier, nonce, redirect_uri, client_id, ext_agent_host_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      authData.state,
      user.id,
      companyId,
      authData.code_verifier,
      authData.nonce,
      authData.redirect_uri,
      authData.client_id,
      authData.ext_agent_host_id,
      expiresAt,
    ),
  ]);

  return json({
    authorization_url: authData.authorization_url,
    redirect_uri: authData.redirect_uri,
    mode: authData.mode,
  });
}

async function openaiOAuthCallback(env: Env, url: URL): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  if (!state) return openaiOAuthPopupHtml(false, "Estado OAuth inválido", 400);

  const stateRow = await env.DB.prepare(
    "SELECT state, user_id, code_verifier, nonce, redirect_uri, client_id, ext_agent_host_id, expires_at FROM openai_oauth_states WHERE state = ?",
  )
    .bind(state)
    .first<{
      state: string;
      user_id: number;
      code_verifier: string;
      nonce: string;
      redirect_uri: string;
      client_id: string;
      ext_agent_host_id: string;
      expires_at: string;
    }>();

  if (!stateRow) {
    return openaiOAuthPopupHtml(false, "Estado OAuth inválido o ya consumido", 400);
  }
  await env.DB.prepare("DELETE FROM openai_oauth_states WHERE state = ?").bind(state).run();

  const expiryMs = Date.parse(stateRow.expires_at);
  if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
    return openaiOAuthPopupHtml(false, "La autorización OAuth caducó. Inténtalo de nuevo.", 400);
  }

  const oauthErr = url.searchParams.get("error");
  if (oauthErr) {
    const desc = url.searchParams.get("error_description") || oauthErr;
    return openaiOAuthPopupHtml(false, desc, 400);
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return openaiOAuthPopupHtml(false, "Falta el código de autorización", 400);
  }

  const masterKey = oauthMasterKey(env);
  if (!masterKey) {
    return openaiOAuthPopupHtml(
      false,
      "Falta HEXA_MASTER_ENCRYPTION_KEY en el servidor para guardar la sesión OAuth.",
      503,
    );
  }

  try {
    const callbackClientId = url.searchParams.get("client_id")?.trim() || "";
    if (
      stateRow.client_id !== OPENAI_OAUTH_DYNAMIC_CLIENT_ID &&
      callbackClientId &&
      callbackClientId !== stateRow.client_id
    ) {
      return openaiOAuthPopupHtml(
        false,
        "El client_id del callback OAuth no coincide con la sesión iniciada.",
        400,
      );
    }
    const issuedClientId =
      stateRow.client_id === OPENAI_OAUTH_DYNAMIC_CLIENT_ID
        ? callbackClientId || stateRow.client_id
        : stateRow.client_id;
    const credential = await exchangeOpenAiCode({
      code,
      redirectUri: stateRow.redirect_uri,
      codeVerifier: stateRow.code_verifier,
      clientId: issuedClientId,
      clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
      expectedNonce: stateRow.nonce,
    });
    const cipher = await encryptOAuthPayload(JSON.stringify(credential), masterKey);
    await env.DB.prepare(
      `INSERT INTO openai_oauth_connections
         (user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET
         client_id = excluded.client_id,
         ext_agent_host_id = excluded.ext_agent_host_id,
         account_email = excluded.account_email,
         account_sub = excluded.account_sub,
         granted_scopes = excluded.granted_scopes,
         token_ciphertext = excluded.token_ciphertext,
         expires_at = excluded.expires_at,
         updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(
        stateRow.user_id,
        credential.client_id,
        stateRow.ext_agent_host_id,
        credential.account_email ?? "",
        credential.account_sub ?? "",
        credential.scope,
        cipher,
        credential.expires_at,
      )
      .run();

    return openaiOAuthPopupHtml(true, "ChatGPT conectado");
  } catch (cause) {
    return openaiOAuthPopupHtml(
      false,
      cause instanceof Error ? cause.message : "No se pudo completar OAuth con ChatGPT",
      500,
    );
  }
}

async function openaiOAuthDisconnect(request: Request, env: Env): Promise<Response> {
  const user = await authenticate(env, request, {});
  const oauth = await loadUserOpenAiOAuth(env, user.id);
  const revokeTarget = oauth.refresh_token || oauth.access_token;
  if (revokeTarget && oauth.client_id) {
    await revokeOpenAiToken({
      token: revokeTarget,
      clientId: oauth.client_id,
      clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
      tokenTypeHint: oauth.refresh_token ? "refresh_token" : "access_token",
    });
  }
  await env.DB.prepare("DELETE FROM openai_oauth_connections WHERE user_id = ?").bind(user.id).run();
  return json({ connected: false });
}

async function aiStream(request: Request, env: Env): Promise<Response> {
  const user = await authenticate(env, request, {});
  const companyId = await requireActiveCompany(env, user, bearerToken(request, {}));
  let body: { messages?: unknown };
  try {
    body = await request.json();
  } catch {
    return errorResponse("JSON no válido", 400);
  }
  if (!Array.isArray(body.messages)) {
    return errorResponse("Mensajes inválidos", 400);
  }
  const [settings, oauth] = await Promise.all([
    readSettings(env.DB, companyId, env),
    loadUserOpenAiOAuth(env, user.id),
  ]);
  const prompt = await buildWorkerAiPrompt(env, companyId, settings);
  return await streamAiChat(workerAiConfig(env, settings, oauth), prompt, body.messages as AiMessage[]);
}

export async function handleAiRpc(ctx: RpcContext): Promise<unknown> {
  if (!ctx.session) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  const companyId = await requireActiveCompany(ctx.env, ctx.session.rawUser, ctx.token);
  const userId = ctx.session.user.id;

  if (ctx.cmd === "ollama_health") {
    const [settings, oauth] = await Promise.all([
      readSettings(ctx.env.DB, companyId, ctx.env),
      loadUserOpenAiOAuth(ctx.env, userId),
    ]);
    return checkAiHealth(workerAiConfig(ctx.env, settings, oauth));
  }

  if (ctx.cmd === "ai_chat") {
    if (!Array.isArray(ctx.args.messages)) {
      throw new HttpError("Mensajes inválidos", 400);
    }
    const [settings, oauth] = await Promise.all([
      readSettings(ctx.env.DB, companyId, ctx.env),
      loadUserOpenAiOAuth(ctx.env, userId),
    ]);
    const prompt = await buildWorkerAiPrompt(ctx.env, companyId, settings);
    return runAiChat(workerAiConfig(ctx.env, settings, oauth), prompt, ctx.args.messages as AiMessage[]);
  }

  throw new HttpError(`Comando AI no soportado: ${ctx.cmd}`, 400);
}

export async function handleAiHttp(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/ai/openai/status" && request.method === "GET") {
    return openaiOAuthStatus(request, env, url);
  }
  if (url.pathname === "/api/ai/openai/connect" && request.method === "POST") {
    return openaiOAuthConnect(request, env, url);
  }
  if (url.pathname === "/api/ai/openai/callback" && request.method === "GET") {
    return openaiOAuthCallback(env, url);
  }
  if (url.pathname === "/api/ai/openai/disconnect" && request.method === "POST") {
    return openaiOAuthDisconnect(request, env);
  }
  if (url.pathname === "/api/ai/stream" && request.method === "POST") {
    return aiStream(request, env);
  }
  return null;
}
