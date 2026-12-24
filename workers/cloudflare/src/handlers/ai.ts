import {
  decryptOAuthPayload,
  encryptOAuthPayload,
} from "../../../../src/lib/ai/oauth-crypto";
import {
  createOpenAiAuthorization,
  exchangeOpenAiCode,
  hasDirectPlanScope,
  isOpenAiOAuthAllowedForOrigin,
  OPENAI_OAUTH_DYNAMIC_CLIENT_ID,
  OPENAI_OAUTH_PUBLIC_PAUSED_MSG,
  OpenAiOAuthValidationError,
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
  MAX_PAGE_LIMIT,
  oauthMasterKey,
  readSettings,
  requireActiveCompany,
} from "../db";
import type { Env, LoadedUserOAuth, RpcContext, WorkerSettings } from "../types";
import { queryDashboardStats } from "./inventory_sales";

export const AI_COMMANDS: ReadonlySet<string> = new Set(["ollama_health", "ai_chat"]);

const inFlightRefresh = new Map<string, Promise<LoadedUserOAuth>>();

function buildLoadedOAuthSuccess(
  cred: OpenAiOAuthCredential,
  fallbackEmail: string,
  fallbackScopes: string,
  fallbackClientId: string,
  extAgentHostId: string,
): LoadedUserOAuth {
  return {
    connected: true,
    access_token: cred.access_token,
    refresh_token: cred.refresh_token,
    account_email: cred.account_email || fallbackEmail,
    has_direct_plan_scope: hasDirectPlanScope(cred.scope || fallbackScopes),
    expires_at: cred.expires_at,
    client_id: cred.client_id || fallbackClientId,
    ext_agent_host_id: extAgentHostId,
    error: "",
  };
}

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

export async function loadUserOpenAiOAuth(
  env: Env,
  userId: number,
  configuredClientId?: string | null,
): Promise<LoadedUserOAuth> {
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

  const targetClientId = (configuredClientId ?? "").trim();
  let row: Record<string, unknown> | null = null;
  try {
    row = targetClientId
      ? await env.DB.prepare(
          "SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?",
        )
          .bind(userId, targetClientId)
          .first<Record<string, unknown>>()
      : await env.DB.prepare(
          "SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
        )
          .bind(userId)
          .first<Record<string, unknown>>();
  } catch {
    return empty;
  }

  if (!row) return empty;
  const masterKey = oauthMasterKey(env);
  const rowClientId = String(row.client_id ?? "");
  const originalCipher = String(row.token_ciphertext ?? "");
  const baseMeta = {
    connected: true,
    access_token: "",
    refresh_token: "",
    account_email: String(row.account_email ?? ""),
    has_direct_plan_scope: hasDirectPlanScope(String(row.granted_scopes ?? "")),
    expires_at: Number(row.expires_at ?? 0) || null,
    client_id: rowClientId,
    ext_agent_host_id: String(row.ext_agent_host_id ?? ""),
    error: "",
  };
  if (!masterKey) {
    return {
      ...baseMeta,
      error: "Falta el secreto HEXA_MASTER_ENCRYPTION_KEY (o OPENAI_OAUTH_ENCRYPTION_KEY) en el servidor.",
    };
  }

  let parsed: OpenAiOAuthCredential;
  try {
    const rawJson = await decryptOAuthPayload(originalCipher, masterKey);
    parsed = JSON.parse(rawJson) as OpenAiOAuthCredential;
  } catch (cause) {
    return {
      ...baseMeta,
      error: cause instanceof Error ? cause.message : "La sesión OAuth de ChatGPT no es válida.",
    };
  }

  if (parsed.access_token && parsed.expires_at > Date.now() + 60_000) {
    return buildLoadedOAuthSuccess(
      parsed,
      baseMeta.account_email,
      String(row.granted_scopes ?? ""),
      rowClientId,
      baseMeta.ext_agent_host_id,
    );
  }

  const mutexKey = `${userId}:${rowClientId}`;
  const existingInFlight = inFlightRefresh.get(mutexKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const recoverFromCasPeer = async (): Promise<LoadedUserOAuth | null> => {
    const latest = await env.DB.prepare(
      "SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?",
    )
      .bind(userId, rowClientId)
      .first<Record<string, unknown>>()
      .catch(() => null);
    const latestCipher = String(latest?.token_ciphertext ?? "");
    if (!latest || !latestCipher || latestCipher === originalCipher) {
      return null;
    }
    try {
      const latestRaw = await decryptOAuthPayload(latestCipher, masterKey);
      const latestCred = JSON.parse(latestRaw) as OpenAiOAuthCredential;
      if (latestCred.access_token && latestCred.expires_at > Date.now()) {
        return buildLoadedOAuthSuccess(
          latestCred,
          String(latest.account_email ?? baseMeta.account_email),
          String(latest.granted_scopes ?? ""),
          String(latest.client_id ?? rowClientId),
          String(latest.ext_agent_host_id ?? baseMeta.ext_agent_host_id),
        );
      }
    } catch {
      // Ignore corrupt peer read and let caller handle original failure.
    }
    return null;
  };

  const refreshPromise = (async (): Promise<LoadedUserOAuth> => {
    try {
      let refreshed: OpenAiOAuthCredential;
      try {
        refreshed = await refreshOpenAiToken({
          credential: parsed,
          clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
        });
      } catch (refreshCause) {
        const peerRecovered = await recoverFromCasPeer();
        if (peerRecovered) return peerRecovered;
        throw refreshCause;
      }

      if (refreshed.access_token !== parsed.access_token || refreshed.expires_at !== parsed.expires_at) {
        const { id_token: _ignoredIdToken, ...tokenSecretPayload } = refreshed;
        const nextCipher = await encryptOAuthPayload(JSON.stringify(tokenSecretPayload), masterKey);
        const casRes = await env.DB.prepare(
          "UPDATE openai_oauth_connections SET token_ciphertext = ?, granted_scopes = ?, expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND client_id = ? AND token_ciphertext = ?",
        )
          .bind(nextCipher, refreshed.scope, refreshed.expires_at, userId, rowClientId, originalCipher)
          .run();
        if (Number(casRes.meta?.changes ?? 0) === 0) {
          const peerRecovered = await recoverFromCasPeer();
          if (peerRecovered) return peerRecovered;
        }
      }

      return buildLoadedOAuthSuccess(
        refreshed,
        baseMeta.account_email,
        String(row.granted_scopes ?? ""),
        rowClientId,
        baseMeta.ext_agent_host_id,
      );
    } catch (cause) {
      return {
        ...baseMeta,
        error: cause instanceof Error ? cause.message : "La sesión OAuth de ChatGPT no es válida.",
      };
    }
  })().finally(() => {
    inFlightRefresh.delete(mutexKey);
  });

  inFlightRefresh.set(mutexKey, refreshPromise);
  return refreshPromise;
}

export function workerAiConfig(
  env: Env,
  settings: WorkerSettings,
  oauth: LoadedUserOAuth,
  requestUrl?: URL | string,
): AiProviderConfig {
  const publicPaused = requestUrl
    ? !isOpenAiOAuthAllowedForOrigin(requestUrl, env.OPENAI_OAUTH_PUBLIC_ENABLED)
    : false;
  return {
    aiProvider: settings.ai_provider,
    openaiOAuthAccessToken: oauth.access_token || null,
    openaiOAuthEmail: oauth.account_email || null,
    openaiOAuthConnected: oauth.connected && !oauth.error && Boolean(oauth.access_token),
    openaiOAuthHasDirectPlanScope: oauth.has_direct_plan_scope,
    openaiOAuthPublicPaused: publicPaused,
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
  const loadActiveProducts = async (): Promise<Record<string, unknown>[]> => {
    const all: Record<string, unknown>[] = [];
    let afterId = 0;
    while (true) {
      const page = await env.DB.prepare(
        `SELECT id, company_id, sku, name, stock, min_stock, cost_cents, price_cents, vat_rate, active
         FROM products
         WHERE company_id = ? AND active = 1 AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      )
        .bind(companyId, afterId, MAX_PAGE_LIMIT)
        .all<Record<string, unknown>>();
      all.push(...page.results);
      if (page.results.length < MAX_PAGE_LIMIT) break;
      const nextId = Number(page.results[page.results.length - 1]?.id ?? 0);
      if (!Number.isFinite(nextId) || nextId <= afterId) break;
      afterId = nextId;
    }
    return all;
  };

  const [company, stats, productRows, saleRows] = await Promise.all([
    env.DB.prepare("SELECT trade_name FROM companies WHERE id = ?")
      .bind(companyId)
      .first<{ trade_name?: string }>(),
    queryDashboardStats(env, companyId),
    loadActiveProducts(),
    env.DB.prepare(
      `SELECT s.id, s.company_id, s.customer_id, s.number, s.sold_at, s.subtotal_cents,
              s.vat_cents, s.total_cents, s.refunded_cents, s.notes, s.status, c.name AS customer_name
       FROM sales s
       LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.company_id = ?
       ORDER BY s.sold_at DESC
       LIMIT 50`,
    )
      .bind(companyId)
      .all<Record<string, unknown>>(),
  ]);

  const products = productRows.map(mapProductForAi);
  const sales: Sale[] = [];
  for (const row of saleRows.results) {
    const lineRows = await env.DB.prepare(
      `SELECT sl.id, sl.sale_id, sl.product_id, sl.qty, sl.returned_qty, sl.unit_price_cents,
              sl.vat_rate, sl.line_base_cents, sl.line_vat_cents, sl.line_total_cents,
              p.name AS product_name
       FROM sale_lines sl
       JOIN products p ON p.id = sl.product_id
       WHERE sl.sale_id = ?
       ORDER BY sl.id ASC
       LIMIT ?`,
    )
      .bind(row.id, MAX_PAGE_LIMIT)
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
  const settings = await readSettings(env.DB, companyId, env);
  const configuredClientId = (settings.openai_oauth_client_id || env.OPENAI_OAUTH_CLIENT_ID || "").trim();
  const oauth = await loadUserOpenAiOAuth(env, user.id, configuredClientId);
  const persistedIssued =
    oauth.client_id && oauth.client_id !== OPENAI_OAUTH_DYNAMIC_CLIENT_ID ? oauth.client_id : null;
  const resolution = resolveOpenAiOAuthClient(url, configuredClientId, persistedIssued);
  const publicEnabled = isOpenAiOAuthAllowedForOrigin(url, env.OPENAI_OAUTH_PUBLIC_ENABLED);
  return json({
    connected: oauth.connected && !oauth.error && Boolean(oauth.access_token),
    account_email: oauth.account_email,
    has_direct_plan_scope: oauth.has_direct_plan_scope,
    expires_at: oauth.expires_at,
    redirect_uri: resolution.redirectUri,
    client_id_configured: Boolean(configuredClientId),
    mode: resolution.mode,
    encryption_key_configured: Boolean(oauthMasterKey(env)),
    public_enabled: publicEnabled,
    public_pause_reason: publicEnabled ? "" : OPENAI_OAUTH_PUBLIC_PAUSED_MSG,
  });
}

async function openaiOAuthConnect(request: Request, env: Env, url: URL): Promise<Response> {
  const user = await authenticate(env, request, {});
  if (!isOpenAiOAuthAllowedForOrigin(url, env.OPENAI_OAUTH_PUBLIC_ENABLED)) {
    return errorResponse(OPENAI_OAUTH_PUBLIC_PAUSED_MSG, 503);
  }
  if (!oauthMasterKey(env)) {
    return errorResponse(
      "Falta el secreto HEXA_MASTER_ENCRYPTION_KEY (o OPENAI_OAUTH_ENCRYPTION_KEY) en el servidor para cifrar los tokens OAuth.",
      503,
    );
  }
  const companyId = await requireActiveCompany(env, user, bearerToken(request, {}));
  const settings = await readSettings(env.DB, companyId, env);
  const configuredClientId = (settings.openai_oauth_client_id || env.OPENAI_OAUTH_CLIENT_ID || "").trim();
  const existing = await loadUserOpenAiOAuth(env, user.id, configuredClientId);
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
  if (!isOpenAiOAuthAllowedForOrigin(url, env.OPENAI_OAUTH_PUBLIC_ENABLED)) {
    return openaiOAuthPopupHtml(false, OPENAI_OAUTH_PUBLIC_PAUSED_MSG, 503);
  }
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
    const credential = await exchangeOpenAiCode({
      code,
      redirectUri: stateRow.redirect_uri,
      codeVerifier: stateRow.code_verifier,
      clientId: stateRow.client_id,
      callbackClientId,
      clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
      expectedNonce: stateRow.nonce,
    });

    const existingConn = await env.DB.prepare(
      "SELECT account_sub FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?",
    )
      .bind(stateRow.user_id, credential.client_id)
      .first<{ account_sub?: string }>();
    const existingSub = String(existingConn?.account_sub ?? "").trim();
    const incomingSub = String(credential.account_sub ?? "").trim();
    if (existingSub && incomingSub && existingSub !== incomingSub) {
      return openaiOAuthPopupHtml(
        false,
        "La cuenta de ChatGPT autenticada no coincide con la vinculada previamente a este usuario. Desconecta la sesión actual antes de vincular otra cuenta.",
        400,
      );
    }

    const { id_token: rawIdToken, ...tokenSecretPayload } = credential;
    const [cipher, idTokenCipher] = await Promise.all([
      encryptOAuthPayload(JSON.stringify(tokenSecretPayload), masterKey),
      encryptOAuthPayload(rawIdToken || "", masterKey),
    ]);

    await env.DB.prepare(
      `INSERT INTO openai_oauth_connections
         (user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, id_token_ciphertext, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, client_id) DO UPDATE SET
         ext_agent_host_id = excluded.ext_agent_host_id,
         account_email = excluded.account_email,
         account_sub = excluded.account_sub,
         granted_scopes = excluded.granted_scopes,
         token_ciphertext = excluded.token_ciphertext,
         id_token_ciphertext = excluded.id_token_ciphertext,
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
        idTokenCipher,
        credential.expires_at,
      )
      .run();

    return openaiOAuthPopupHtml(true, "ChatGPT conectado");
  } catch (cause) {
    const status = cause instanceof OpenAiOAuthValidationError ? cause.status : 500;
    return openaiOAuthPopupHtml(
      false,
      cause instanceof Error ? cause.message : "No se pudo completar OAuth con ChatGPT",
      status,
    );
  }
}

async function openaiOAuthDisconnect(request: Request, env: Env): Promise<Response> {
  const user = await authenticate(env, request, {});
  const companyId = await requireActiveCompany(env, user, bearerToken(request, {})).catch(() => 0);
  const settings = await readSettings(env.DB, companyId, env);
  const configuredClientId = (settings.openai_oauth_client_id || env.OPENAI_OAUTH_CLIENT_ID || "").trim();
  const oauth = await loadUserOpenAiOAuth(env, user.id, configuredClientId);
  const revokeTarget = oauth.refresh_token || oauth.access_token;
  if (revokeTarget && oauth.client_id) {
    await revokeOpenAiToken({
      token: revokeTarget,
      clientId: oauth.client_id,
      clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
      tokenTypeHint: oauth.refresh_token ? "refresh_token" : "access_token",
    });
  }
  const activeClientId = oauth.client_id || configuredClientId;
  if (activeClientId) {
    await env.DB.prepare("DELETE FROM openai_oauth_connections WHERE user_id = ? AND client_id = ?")
      .bind(user.id, activeClientId)
      .run();
  }
  return json({ connected: false });
}

async function aiStream(request: Request, env: Env): Promise<Response> {
  if (request.signal?.aborted) {
    return errorResponse("Solicitud cancelada", 499);
  }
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
  const settings = await readSettings(env.DB, companyId, env);
  const configuredClientId = (settings.openai_oauth_client_id || env.OPENAI_OAUTH_CLIENT_ID || "").trim();
  const [oauth, prompt] = await Promise.all([
    loadUserOpenAiOAuth(env, user.id, configuredClientId),
    buildWorkerAiPrompt(env, companyId, settings),
  ]);
  return await streamAiChat(
    workerAiConfig(env, settings, oauth, new URL(request.url)),
    prompt,
    body.messages as AiMessage[],
    fetch,
    { signal: request.signal },
  );
}

export async function handleAiRpc(ctx: RpcContext): Promise<unknown> {
  if (!ctx.session) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  const companyId = await requireActiveCompany(ctx.env, ctx.session.rawUser, ctx.token);
  const userId = ctx.session.user.id;
  const requestUrl = new URL(ctx.request.url);

  if (ctx.cmd === "ollama_health") {
    const settings = await readSettings(ctx.env.DB, companyId, ctx.env);
    const configuredClientId = (settings.openai_oauth_client_id || ctx.env.OPENAI_OAUTH_CLIENT_ID || "").trim();
    const oauth = await loadUserOpenAiOAuth(ctx.env, userId, configuredClientId);
    return checkAiHealth(
      workerAiConfig(ctx.env, settings, oauth, requestUrl),
      fetch,
      { signal: ctx.request.signal },
    );
  }

  if (ctx.cmd === "ai_chat") {
    if (!Array.isArray(ctx.args.messages)) {
      throw new HttpError("Mensajes inválidos", 400);
    }
    const settings = await readSettings(ctx.env.DB, companyId, ctx.env);
    const configuredClientId = (settings.openai_oauth_client_id || ctx.env.OPENAI_OAUTH_CLIENT_ID || "").trim();
    const [oauth, prompt] = await Promise.all([
      loadUserOpenAiOAuth(ctx.env, userId, configuredClientId),
      buildWorkerAiPrompt(ctx.env, companyId, settings),
    ]);
    return runAiChat(
      workerAiConfig(ctx.env, settings, oauth, requestUrl),
      prompt,
      ctx.args.messages as AiMessage[],
      fetch,
      { signal: ctx.request.signal },
    );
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
