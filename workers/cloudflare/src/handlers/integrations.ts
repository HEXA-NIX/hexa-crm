import { extractExpenseHints } from "../../../../src/lib/expenses/ocr";
import {
  PLUGIN_CATALOG,
  pluginDefinition,
  redactSensitive,
  sanitizePluginConfig,
  stripeToolAccess,
} from "../../../../src/lib/plugins/catalog";
import {
  MAX_PROJECT_UPLOAD_BYTES,
  testGoogleDrive,
  uploadToGoogleDrive,
} from "../../../../src/lib/storage/google-drive";
import type {
  ExpenseDocument,
  ExpenseDocumentInput,
  PluginAuditLogEntry,
  PluginConfig,
  PluginKey,
  PluginLogResult,
  PluginTestResult,
  PluginToolResult,
  StorageUploadInput,
  StorageUploadResult,
  TenantPlugin,
  WorkProjectRequest,
} from "../../../../src/lib/types";
import {
  callStripeTool as vendorCallStripeTool,
  listStripeTools as vendorListStripeTools,
  testStripePlugin as vendorTestStripePlugin,
} from "../../../../vendor/hexa-crm-plugins/plugins/stripe/src/index";
import {
  chunkArray,
  decodeBase64Chunked,
  decryptSecret,
  encryptSecret,
  errorResponse,
  extractExpenseFromImage,
  hex,
  HttpError,
  json,
  MAX_PAGE_LIMIT,
  parseJsonArray,
  parseJsonObject,
  pluginMasterKey,
  readSettings,
  requireActiveCompany,
  requireAdmin,
  sha256Hex,
  toIso,
  transcribeAudio,
} from "../db";
import {
  gowaDeviceId,
  gowaDownloadMessageMedia,
  gowaLatestMedia,
  gowaLoginQr,
  gowaLogout,
  gowaSendExpenseTypePoll,
  gowaSendText,
  gowaStatus,
  normalizeWhatsAppPhone,
  resolveGowaDefaultDeviceId,
  verifyGowaWebhookSignature,
} from "../lib/gowa";
import type { D1Database, Env, RpcContext } from "../types";
import { loadUserOpenAiOAuth } from "./ai";
import { upsertExpenseDocumentRecord } from "./finance";

export const INTEGRATIONS_COMMANDS: ReadonlySet<string> = new Set([
  "list_plugins",
  "update_plugin",
  "test_plugin",
  "list_plugin_tools",
  "call_plugin_tool",
  "list_plugin_logs",
  "upload_project_file",
  "whatsapp_status",
  "whatsapp_available_links",
  "whatsapp_use_shared_link",
  "whatsapp_login_qr",
  "whatsapp_logout",
  "whatsapp_send",
  "sync_whatsapp_expense",
]);

const GOOGLE_DRIVE_COOKIE = "hexa_google_drive_oauth";
const GOOGLE_DRIVE_STATE_COOKIE = "hexa_google_drive_state";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_COOKIE_MAX_AGE = 60 * 60 * 24 * 180;
const WHATSAPP_UPLOAD_LINK_TTL_MINUTES = 30;

const EXPENSE_TYPE_TEXT_FALLBACK =
  "He recibido el documento 📎. Responde con una opción:\n1. TICKET\n2. FACTURA\n3. FACTURA SIMPLIFICADA\n4. ABONO\n5. JUSTIFICANTE";

type GoogleOAuthCredential = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  email?: string;
};

type WhatsAppDeviceBinding = {
  deviceId: string;
  phone: string;
  sharedFromCompanyId: number | null;
  sharedFromCompanyName: string | null;
};

function randomHex(byteLength = 12): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("Cookie");
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

function buildCookieHeader(
  name: string,
  value: string,
  url: URL,
  maxAge: number,
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (url.protocol === "https:") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function stripDataUrlBase64(value: string): string {
  const trimmed = value.trim();
  const commaIdx = trimmed.startsWith("data:") ? trimmed.indexOf(",") : -1;
  return commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : trimmed;
}

function decodeProjectUploadBase64(contentBase64: string): Uint8Array {
  const raw = stripDataUrlBase64(contentBase64).replace(/\s+/g, "");
  const approxBytes = Math.floor((raw.length * 3) / 4);
  if (approxBytes > MAX_PROJECT_UPLOAD_BYTES + 4) {
    throw new HttpError("El fichero supera el límite de 20 MB", 400);
  }
  return decodeBase64Chunked(raw);
}

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

async function tenantPluginRow(db: D1Database, companyId: number, key: PluginKey) {
  return db
    .prepare(
      "SELECT enabled, config, encrypted_secret, last_error, updated_at FROM tenant_plugins WHERE company_id = ? AND plugin_key = ?",
    )
    .bind(companyId, key)
    .first<{
      enabled: number;
      config: string;
      encrypted_secret: string | null;
      last_error: string | null;
      updated_at: string | null;
    }>();
}

async function tenantPlugin(
  db: D1Database,
  companyId: number,
  key: PluginKey,
): Promise<TenantPlugin> {
  const definition = pluginDefinition(key);
  const row = await tenantPluginRow(db, companyId, key);
  const rawConfig = row ? parseJsonObject(row.config, definition.defaultConfig) : definition.defaultConfig;
  const config = sanitizePluginConfig(key, rawConfig);
  const enabled = Boolean(row?.enabled);
  const secretConfigured =
    key === "stripe_mcp" || key === "google_drive" ? Boolean(row?.encrypted_secret) : false;

  const lastLog = await db
    .prepare(
      "SELECT created_at FROM plugin_audit_log WHERE company_id = ? AND plugin_key = ? ORDER BY id DESC LIMIT 1",
    )
    .bind(companyId, key)
    .first<{ created_at?: string }>();

  const lastCheck = lastLog?.created_at
    ? toIso(lastLog.created_at)
    : row?.updated_at
      ? toIso(row.updated_at)
      : null;

  return {
    plugin_key: key,
    name: definition.name,
    description: definition.description,
    category: definition.category,
    capabilities: [...definition.capabilities],
    enabled,
    config,
    secret_configured: secretConfigured,
    status: !enabled
      ? "inactive"
      : row?.last_error
        ? "error"
        : secretConfigured
          ? "ready"
          : "needs_secret",
    last_error: row?.last_error ?? null,
    last_check: lastCheck,
    updated_at: row?.updated_at ? toIso(row.updated_at) : null,
  };
}

async function pluginAudit(
  db: D1Database,
  companyId: number,
  userId: number | null,
  key: PluginKey | "whatsapp_gowa",
  action: string,
  toolName?: string | null,
  result: PluginLogResult = "ok",
  summary?: string | null,
): Promise<void> {
  const cleanSummary = redactSensitive(summary ?? "").slice(0, 255) || null;
  await db
    .prepare(
      `INSERT INTO plugin_audit_log (company_id, user_id, plugin_key, action, tool_name, result, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(companyId, userId, key, action, toolName ?? null, result, cleanSummary)
    .run();
}

async function listPlugins(env: Env, companyId: number): Promise<TenantPlugin[]> {
  return Promise.all(PLUGIN_CATALOG.map((p) => tenantPlugin(env.DB, companyId, p.key)));
}

async function updatePlugin(
  env: Env,
  user: { id: number; role: string },
  companyId: number,
  args: Record<string, unknown>,
): Promise<TenantPlugin> {
  requireAdmin(user);
  const pluginKey = args.plugin_key as PluginKey;
  pluginDefinition(pluginKey);
  const enabled = Boolean(args.enabled);
  const inputConfig = args.config;
  let config: PluginConfig;
  try {
    config = sanitizePluginConfig(pluginKey, inputConfig);
  } catch (err) {
    throw new HttpError(err instanceof Error ? err.message : "Configuración de plugin no válida", 400);
  }

  const rawInput =
    inputConfig && typeof inputConfig === "object" ? (inputConfig as Record<string, unknown>) : {};
  const action = (args.secret_action ?? rawInput.secret_action) as
    | "save"
    | "replace"
    | "remove"
    | "keep"
    | undefined;
  const rawSecret =
    typeof args.secret === "string"
      ? args.secret
      : typeof rawInput.secret === "string"
        ? rawInput.secret
        : null;

  let encryptedSecret: string | null | undefined = undefined;
  if ((pluginKey === "stripe_mcp" || pluginKey === "google_drive") && action) {
    if (action === "save" || action === "replace") {
      if (!rawSecret || !rawSecret.trim()) {
        throw new HttpError(
          `Debes proporcionar una credencial válida de ${pluginKey === "google_drive" ? "Google Drive" : "Stripe"}`,
          400,
        );
      }
      encryptedSecret = await encryptSecret(rawSecret.trim(), pluginMasterKey(env));
    } else if (action === "remove") {
      encryptedSecret = null;
    }
  }

  if (encryptedSecret !== undefined) {
    await env.DB.prepare(
      `INSERT INTO tenant_plugins (company_id, plugin_key, enabled, config, encrypted_secret, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, CURRENT_TIMESTAMP)
       ON CONFLICT(company_id, plugin_key) DO UPDATE SET
         enabled = excluded.enabled,
         config = excluded.config,
         encrypted_secret = excluded.encrypted_secret,
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(companyId, pluginKey, enabled ? 1 : 0, JSON.stringify(config), encryptedSecret)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO tenant_plugins (company_id, plugin_key, enabled, config, last_error, updated_at)
       VALUES (?, ?, ?, ?, NULL, CURRENT_TIMESTAMP)
       ON CONFLICT(company_id, plugin_key) DO UPDATE SET
         enabled = excluded.enabled,
         config = excluded.config,
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(companyId, pluginKey, enabled ? 1 : 0, JSON.stringify(config))
      .run();
  }

  const secretLabel = pluginKey === "google_drive" ? "Google Drive" : "Stripe";
  const auditSummary =
    action === "remove"
      ? `Credencial de ${secretLabel} eliminada`
      : action === "replace"
        ? `Credencial de ${secretLabel} reemplazada`
        : action === "save"
          ? `Credencial de ${secretLabel} guardada`
          : enabled
            ? "Configuración guardada y plugin activado"
            : "Plugin desactivado";

  await pluginAudit(
    env.DB,
    companyId,
    user.id,
    pluginKey,
    action === "remove" ? "secret_removed" : enabled ? "enabled_or_updated" : "disabled",
    null,
    "ok",
    auditSummary,
  );
  return tenantPlugin(env.DB, companyId, pluginKey);
}

async function testPlugin(
  env: Env,
  user: { id: number; role: string },
  companyId: number,
  pluginKey: PluginKey,
): Promise<PluginTestResult> {
  requireAdmin(user);
  pluginDefinition(pluginKey);
  const plugin = await tenantPlugin(env.DB, companyId, pluginKey);
  if (!plugin.enabled) {
    await pluginAudit(
      env.DB,
      companyId,
      user.id,
      pluginKey,
      "connection_test_failed",
      null,
      "error",
      "Activa y guarda el plugin antes de probarlo",
    );
    throw new HttpError("Activa y guarda el plugin antes de probarlo", 400);
  }

  if (pluginKey === "database_bridge") {
    const msg =
      "La conexión directa PostgreSQL (Base de datos externa) no es compatible en Cloudflare Workers; ejecuta este puente desde un entorno Node o un endpoint HTTP.";
    await env.DB.prepare(
      "UPDATE tenant_plugins SET last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE company_id = ? AND plugin_key = ?",
    )
      .bind(msg.slice(0, 500), companyId, pluginKey)
      .run();
    await pluginAudit(env.DB, companyId, user.id, pluginKey, "connection_test_failed", null, "error", msg);
    throw new HttpError(msg, 400);
  }

  const row = await tenantPluginRow(env.DB, companyId, pluginKey);
  if (!row?.encrypted_secret) {
    const msg = `Ingresa y guarda la credencial de ${pluginKey === "google_drive" ? "Google Drive" : "Stripe"} antes de probar la conexión`;
    await pluginAudit(env.DB, companyId, user.id, pluginKey, "connection_test_failed", null, "error", msg);
    throw new HttpError(msg, 400);
  }

  const decryptedToken = await decryptSecret(row.encrypted_secret, pluginMasterKey(env));

  try {
    const result: PluginTestResult =
      pluginKey === "google_drive"
        ? await testGoogleDrive(decryptedToken)
        : await vendorTestStripePlugin(plugin.config as any, { secretToken: decryptedToken });

    await env.DB.prepare(
      "UPDATE tenant_plugins SET last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE company_id = ? AND plugin_key = ?",
    )
      .bind(companyId, pluginKey)
      .run();
    await pluginAudit(env.DB, companyId, user.id, pluginKey, "connection_test_ok", null, "ok", result.message);
    return result;
  } catch (err) {
    const message = redactSensitive(err instanceof Error ? err.message : "No se pudo conectar");
    await env.DB.prepare(
      "UPDATE tenant_plugins SET last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE company_id = ? AND plugin_key = ?",
    )
      .bind(message.slice(0, 500), companyId, pluginKey)
      .run();
    await pluginAudit(env.DB, companyId, user.id, pluginKey, "connection_test_failed", null, "error", message);
    throw new HttpError(message, err instanceof HttpError ? err.status : 400);
  }
}

async function listPluginTools(
  env: Env,
  companyId: number,
  pluginKey: PluginKey,
): Promise<unknown[]> {
  if (pluginKey !== "stripe_mcp") return [];
  const plugin = await tenantPlugin(env.DB, companyId, pluginKey);
  if (!plugin.enabled || !plugin.secret_configured) return [];
  const row = await tenantPluginRow(env.DB, companyId, pluginKey);
  if (!row?.encrypted_secret) return [];
  const secretToken = await decryptSecret(row.encrypted_secret, pluginMasterKey(env));
  const tools = await vendorListStripeTools(plugin.config as any, { secretToken });
  return tools.filter((tool) => stripeToolAccess(String(tool?.name ?? ""), plugin.config).allowed);
}

async function callPluginTool(
  env: Env,
  user: { id: number; role: string },
  companyId: number,
  pluginKey: PluginKey,
  toolName: string,
  args: Record<string, unknown>,
  confirmed: boolean,
): Promise<PluginToolResult> {
  if (pluginKey !== "stripe_mcp") {
    throw new HttpError("Este plugin no expone herramientas al asistente", 400);
  }
  const plugin = await tenantPlugin(env.DB, companyId, pluginKey);
  if (!plugin.enabled) {
    await pluginAudit(
      env.DB,
      companyId,
      user.id,
      pluginKey,
      "tool_requested",
      toolName,
      "blocked",
      "El plugin Stripe MCP no está activo para esta tienda",
    );
    throw new HttpError("El plugin Stripe MCP no está activo para esta tienda", 400);
  }

  const access = stripeToolAccess(toolName, plugin.config);
  if (!access.allowed) {
    await pluginAudit(
      env.DB,
      companyId,
      user.id,
      pluginKey,
      "tool_blocked_permission",
      toolName,
      "blocked",
      "Herramienta de Stripe no permitida en este tenant",
    );
    throw new HttpError("Herramienta de Stripe no permitida en este tenant", 403);
  }

  if (access.write) {
    if (user.role !== "admin") {
      await pluginAudit(
        env.DB,
        companyId,
        user.id,
        pluginKey,
        "tool_blocked_permission",
        toolName,
        "blocked",
        "Las operaciones de Stripe requieren un administrador",
      );
      throw new HttpError("Las operaciones de Stripe requieren un administrador", 403);
    }
    if (!confirmed) {
      await pluginAudit(
        env.DB,
        companyId,
        user.id,
        pluginKey,
        "tool_blocked_approval",
        toolName,
        "blocked",
        "Esta operación necesita confirmación explícita",
      );
      throw new HttpError("Esta operación necesita confirmación explícita", 400);
    }
  }

  const row = await tenantPluginRow(env.DB, companyId, pluginKey);
  if (!row?.encrypted_secret) {
    throw new HttpError("No hay credencial de Stripe configurada para esta tienda", 400);
  }
  const secretToken = await decryptSecret(row.encrypted_secret, pluginMasterKey(env));

  try {
    const result = await vendorCallStripeTool(plugin.config as any, toolName, args ?? {}, {
      secretToken,
    });
    await pluginAudit(
      env.DB,
      companyId,
      user.id,
      pluginKey,
      access.write ? "tool_write" : "tool_read",
      toolName,
      "ok",
      `Ejecución exitosa de ${toolName}`,
    );
    return result as PluginToolResult;
  } catch (err) {
    const msg = redactSensitive(err instanceof Error ? err.message : String(err));
    await pluginAudit(env.DB, companyId, user.id, pluginKey, "tool_error", toolName, "error", msg);
    throw err;
  }
}

async function listPluginLogs(
  env: Env,
  user: { role: string },
  companyId: number,
  pluginKey: PluginKey,
  limit = 20,
): Promise<PluginAuditLogEntry[]> {
  requireAdmin(user);
  pluginDefinition(pluginKey);
  const maxLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 20)), 100);
  const rows = await env.DB.prepare(
    `SELECT l.id, l.company_id, l.user_id, u.display_name AS actor_name,
            l.plugin_key, l.action, l.tool_name, l.result, l.summary, l.created_at
     FROM plugin_audit_log l
     LEFT JOIN users u ON u.id = l.user_id
     WHERE l.company_id = ? AND l.plugin_key = ?
     ORDER BY l.id DESC
     LIMIT ?`,
  )
    .bind(companyId, pluginKey, maxLimit)
    .all<Record<string, unknown>>();

  return rows.results.map((r) => ({
    id: Number(r.id),
    company_id: Number(r.company_id),
    user_id: r.user_id == null ? null : Number(r.user_id),
    actor_name: r.actor_name ? String(r.actor_name) : "Sistema",
    plugin_key: String(r.plugin_key) as PluginKey,
    action: String(r.action),
    tool_name: r.tool_name == null ? null : String(r.tool_name),
    result: (String(r.result || "ok") as PluginLogResult),
    summary: r.summary == null ? null : String(r.summary),
    created_at: toIso(r.created_at),
  }));
}

async function uploadProjectFile(
  env: Env,
  user: { id: number; role: string },
  companyId: number,
  input: StorageUploadInput,
): Promise<StorageUploadResult> {
  requireAdmin(user);
  if (input.provider !== "google_drive") {
    throw new HttpError("Proveedor de almacenamiento no soportado", 400);
  }
  const project = await env.DB.prepare(
    "SELECT id FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
  )
    .bind(Number(input.project_id), companyId, companyId)
    .first<{ id: number }>();
  if (!project) throw new HttpError("Proyecto no encontrado", 404);

  const plugin = await tenantPlugin(env.DB, companyId, "google_drive");
  const row = await tenantPluginRow(env.DB, companyId, "google_drive");
  if (!plugin.enabled || !row?.encrypted_secret) {
    throw new HttpError("Configura y activa Google Drive en Ajustes → Plugins", 400);
  }
  const token = await decryptSecret(row.encrypted_secret, pluginMasterKey(env));
  const bytes = decodeProjectUploadBase64(String(input.content_base64 ?? ""));
  const result = await uploadToGoogleDrive(plugin.config, token, {
    name: String(input.name ?? ""),
    mime_type: String(input.mime_type ?? "application/octet-stream"),
    bytes,
  });
  await pluginAudit(
    env.DB,
    companyId,
    user.id,
    "google_drive",
    "file_uploaded",
    null,
    "ok",
    `${result.name} (${result.size} bytes)`,
  );
  return result;
}

// ---------------------------------------------------------------------------
// Google Drive OAuth HTTP endpoints
// ---------------------------------------------------------------------------

function googleOAuthConfig(env: Env): { clientId: string; clientSecret: string } {
  const clientId = (env.GOOGLE_DRIVE_CLIENT_ID || "").trim();
  const clientSecret = (env.GOOGLE_DRIVE_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    throw new HttpError("Google Drive no está habilitado por el administrador de Hexa", 503);
  }
  return { clientId, clientSecret };
}

function googleRedirectUri(env: Env, requestUrl: URL): string {
  return (env.GOOGLE_DRIVE_REDIRECT_URI || "").trim() || `${requestUrl.origin}/api/storage/google-drive/callback`;
}

function googleDrivePopupHtml(ok: boolean, message: string, status = 200, headers?: HeadersInit): Response {
  const payload = JSON.stringify({ type: "hexa-google-drive-oauth", ok, message }).replace(/</g, "\\u003c");
  const resHeaders = new Headers(headers);
  resHeaders.set("Content-Type", "text/html; charset=utf-8");
  resHeaders.set("Cache-Control", "no-store");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Google Drive</title><p>${ok ? "Google Drive conectado. Ya puedes cerrar esta ventana." : "No se pudo conectar Google Drive."}</p><script>window.opener?.postMessage(${payload}, window.location.origin); window.close();</script>`,
    { status, headers: resHeaders },
  );
}

async function currentGoogleAccessToken(
  env: Env,
  credential: GoogleOAuthCredential,
): Promise<GoogleOAuthCredential> {
  if (credential.access_token && credential.expires_at > Date.now()) {
    return credential;
  }
  const { clientId, clientSecret } = googleOAuthConfig(env);
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: credential.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || !data.access_token) {
    throw new HttpError("Google Drive requiere volver a autorizar la cuenta", 401);
  }
  return {
    ...credential,
    access_token: String(data.access_token),
    expires_at: Date.now() + Math.max(60, Number(data.expires_in ?? 3600) - 60) * 1000,
  };
}

const SAFE_COOKIE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isSameOriginMutationAllowed(request: Request, expectedOrigin: string): boolean {
  if (SAFE_COOKIE_METHODS.has(request.method.toUpperCase())) {
    return true;
  }

  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return false;
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    return origin !== "null" && origin === expectedOrigin;
  }

  return secFetchSite === "same-origin";
}

async function handleGoogleDriveHttp(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (
    url.pathname.startsWith("/api/storage/google-drive/") &&
    !isSameOriginMutationAllowed(request, url.origin)
  ) {
    return errorResponse("Solicitud cross-origin rechazada por política CSRF", 403);
  }

  if (url.pathname === "/api/storage/google-drive/status" && request.method === "GET") {
    const raw = parseCookies(request)[GOOGLE_DRIVE_COOKIE];
    if (!raw) return json({ connected: false });
    try {
      const decrypted = await decryptSecret(raw, pluginMasterKey(env));
      const credential = JSON.parse(decrypted) as GoogleOAuthCredential;
      return json({ connected: Boolean(credential.refresh_token) });
    } catch {
      return json({ connected: false });
    }
  }

  if (url.pathname === "/api/storage/google-drive/connect" && request.method === "POST") {
    try {
      const { clientId } = googleOAuthConfig(env);
      const state = randomHex(24);
      const authUrl = new URL(GOOGLE_AUTH_URL);
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", googleRedirectUri(env, url));
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", GOOGLE_DRIVE_SCOPE);
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
      authUrl.searchParams.set("state", state);

      const headers = new Headers();
      headers.append("Set-Cookie", buildCookieHeader(GOOGLE_DRIVE_STATE_COOKIE, state, url, 600));
      return json({ authorization_url: authUrl.toString() }, 200, headers);
    } catch (err) {
      return errorResponse(
        err instanceof Error ? err.message : "Google Drive no está disponible",
        err instanceof HttpError ? err.status : 503,
      );
    }
  }

  if (url.pathname === "/api/storage/google-drive/callback" && request.method === "GET") {
    const state = url.searchParams.get("state") ?? "";
    const expected = parseCookies(request)[GOOGLE_DRIVE_STATE_COOKIE] ?? "";
    const headers = new Headers();
    headers.append("Set-Cookie", buildCookieHeader(GOOGLE_DRIVE_STATE_COOKIE, "", url, 0));

    if (!state || state !== expected) {
      return googleDrivePopupHtml(false, "Estado OAuth inválido", 400, headers);
    }
    const code = url.searchParams.get("code");
    if (!code) {
      return googleDrivePopupHtml(
        false,
        url.searchParams.get("error") ?? "Autorización cancelada",
        400,
        headers,
      );
    }
    try {
      const { clientId, clientSecret } = googleOAuthConfig(env);
      const masterKey = pluginMasterKey(env);
      const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: googleRedirectUri(env, url),
          grant_type: "authorization_code",
        }),
      });
      const data = (await tokenResp.json().catch(() => ({}))) as Record<string, unknown>;
      if (!tokenResp.ok || !data.access_token || !data.refresh_token) {
        const msg =
          typeof data.error_description === "string"
            ? data.error_description
            : "Google no devolvió una autorización persistente";
        return googleDrivePopupHtml(false, msg, 400, headers);
      }
      const credential: GoogleOAuthCredential = {
        access_token: String(data.access_token),
        refresh_token: String(data.refresh_token),
        expires_at: Date.now() + Math.max(60, Number(data.expires_in ?? 3600) - 60) * 1000,
      };
      const sealed = await encryptSecret(JSON.stringify(credential), masterKey);
      headers.append(
        "Set-Cookie",
        buildCookieHeader(GOOGLE_DRIVE_COOKIE, sealed, url, GOOGLE_COOKIE_MAX_AGE),
      );
      return googleDrivePopupHtml(true, "Google Drive conectado", 200, headers);
    } catch (err) {
      return googleDrivePopupHtml(
        false,
        err instanceof Error ? err.message : "No se pudo completar OAuth",
        err instanceof HttpError ? err.status : 500,
        headers,
      );
    }
  }

  if (url.pathname === "/api/storage/google-drive/disconnect" && request.method === "POST") {
    const headers = new Headers();
    headers.append("Set-Cookie", buildCookieHeader(GOOGLE_DRIVE_COOKIE, "", url, 0));
    return json({ connected: false }, 200, headers);
  }

  if (url.pathname === "/api/storage/google-drive/test" && request.method === "POST") {
    const raw = parseCookies(request)[GOOGLE_DRIVE_COOKIE];
    if (!raw) return errorResponse("Conecta Google Drive antes de probarlo", 401);
    try {
      const masterKey = pluginMasterKey(env);
      const parsed = JSON.parse(await decryptSecret(raw, masterKey)) as GoogleOAuthCredential;
      const credential = await currentGoogleAccessToken(env, parsed);
      const sealed = await encryptSecret(JSON.stringify(credential), masterKey);
      const result = await testGoogleDrive(credential.access_token);
      const headers = new Headers();
      headers.append(
        "Set-Cookie",
        buildCookieHeader(GOOGLE_DRIVE_COOKIE, sealed, url, GOOGLE_COOKIE_MAX_AGE),
      );
      return json(result, 200, headers);
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : "Google Drive no responde", 400);
    }
  }

  if (url.pathname === "/api/storage/google-drive/upload" && request.method === "POST") {
    const raw = parseCookies(request)[GOOGLE_DRIVE_COOKIE];
    if (!raw) return errorResponse("Conecta Google Drive antes de subir archivos", 401);
    try {
      const input = (await request.json()) as Record<string, unknown>;
      const masterKey = pluginMasterKey(env);
      const parsed = JSON.parse(await decryptSecret(raw, masterKey)) as GoogleOAuthCredential;
      const credential = await currentGoogleAccessToken(env, parsed);
      const sealed = await encryptSecret(JSON.stringify(credential), masterKey);
      const bytes = decodeProjectUploadBase64(String(input.content_base64 ?? ""));
      const result = await uploadToGoogleDrive(
        { folder_id: String(input.folder_id ?? "") },
        credential.access_token,
        {
          name: String(input.name ?? ""),
          mime_type: String(input.mime_type ?? "application/octet-stream"),
          bytes,
        },
      );
      const headers = new Headers();
      headers.append(
        "Set-Cookie",
        buildCookieHeader(GOOGLE_DRIVE_COOKIE, sealed, url, GOOGLE_COOKIE_MAX_AGE),
      );
      return json(result, 200, headers);
    } catch (err) {
      return errorResponse(
        err instanceof Error ? err.message : "No se pudo subir el fichero",
        400,
      );
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// WhatsApp Helpers, RPCs & HTTP Routes
// ---------------------------------------------------------------------------

async function resolveWhatsAppDevice(
  db: D1Database,
  companyId: number,
  userId: number,
): Promise<WhatsAppDeviceBinding> {
  const row = await db
    .prepare(
      `SELECT wl.device_id, wl.phone
       FROM company_whatsapp_links wl
       INNER JOIN companies source ON source.id = wl.company_id AND source.active = 1
       WHERE wl.company_id = ?
       LIMIT 1`,
    )
    .bind(companyId)
    .first<{ device_id: string; phone: string }>();

  if (row) {
    const shared = await db
      .prepare(
        `SELECT c.id
         FROM company_whatsapp_links wl
         INNER JOIN companies c ON c.id = wl.company_id AND c.active = 1
         WHERE wl.device_id = ? AND wl.company_id <> ?
         ORDER BY c.trade_name, c.id
         LIMIT 1`,
      )
      .bind(String(row.device_id), companyId)
      .first<{ id: number }>();
    return {
      deviceId: String(row.device_id),
      phone: String(row.phone ?? ""),
      sharedFromCompanyId: shared ? Number(shared.id) : null,
      sharedFromCompanyName: null,
    };
  }
  return {
    deviceId: gowaDeviceId(companyId, userId),
    phone: "",
    sharedFromCompanyId: null,
    sharedFromCompanyName: null,
  };
}

async function whatsappStatusRpc(env: Env, userId: number, companyId: number) {
  const binding = await resolveWhatsAppDevice(env.DB, companyId, userId);
  const deviceId = binding.deviceId;
  const status = await gowaStatus(env, deviceId);
  const connected = status.connected || status.logged_in;
  const linkedPhone = connected ? String(status.phone || "").replace(/\D/g, "") : "";
  if (connected && linkedPhone) {
    await env.DB.prepare(
      `INSERT INTO company_whatsapp_links (company_id, phone, device_id, linked_by, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(company_id) DO UPDATE SET
         phone = excluded.phone,
         device_id = excluded.device_id,
         linked_by = excluded.linked_by,
         updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(companyId, linkedPhone, deviceId, userId)
      .run();
  }
  const traceRow = await env.DB.prepare(
    "SELECT value FROM settings WHERE key = 'whatsapp_webhook_trace' LIMIT 1",
  ).first<{ value?: string }>();
  let webhookTrace: unknown = null;
  try {
    webhookTrace = traceRow?.value ? JSON.parse(traceRow.value) : null;
  } catch {
    webhookTrace = null;
  }
  const configuredPhone = String(binding.phone || "").replace(/\D/g, "");
  return {
    ...status,
    user_phone: linkedPhone,
    configured_phone: configuredPhone,
    shared_from_company_id: binding.sharedFromCompanyId,
    shared_from_company_name: binding.sharedFromCompanyName,
    webhook_trace: webhookTrace,
  };
}

async function whatsappAvailableLinksRpc(env: Env, userId: number, companyId: number) {
  const rows = await env.DB.prepare(
    `SELECT wl.company_id, c.trade_name, wl.phone, wl.device_id
     FROM company_whatsapp_links wl
     INNER JOIN companies c ON c.id = wl.company_id AND c.active = 1
     INNER JOIN company_members cm ON cm.company_id = wl.company_id AND cm.user_id = ?
     WHERE wl.company_id <> ?
     ORDER BY c.trade_name, c.id
     LIMIT ?`,
  )
    .bind(userId, companyId, MAX_PAGE_LIMIT)
    .all<{ company_id: number; trade_name: string; phone: string; device_id: string }>();

  const available: { company_id: number; trade_name: string; phone: string }[] = [];
  for (const row of rows.results) {
    const status = await gowaStatus(env, String(row.device_id)).catch(() => ({
      connected: false,
      logged_in: false,
      phone: undefined,
    }));
    if (!status.connected && !status.logged_in) continue;
    available.push({
      company_id: Number(row.company_id),
      trade_name: String(row.trade_name),
      phone: String(status.phone || "").replace(/\D/g, ""),
    });
  }
  return available;
}

async function whatsappUseSharedLinkRpc(
  env: Env,
  userId: number,
  companyId: number,
  sourceCompanyId: number,
) {
  const sourceId = Number(sourceCompanyId);
  if (!Number.isInteger(sourceId) || sourceId === companyId) {
    throw new HttpError("Selecciona otra empresa con WhatsApp vinculado", 400);
  }
  const row = await env.DB.prepare(
    `SELECT wl.phone, wl.device_id, source.trade_name
     FROM company_whatsapp_links wl
     INNER JOIN companies source ON source.id = wl.company_id AND source.active = 1
     INNER JOIN company_members cm ON cm.company_id = wl.company_id AND cm.user_id = ?
     WHERE wl.company_id = ?
     LIMIT 1`,
  )
    .bind(userId, sourceId)
    .first<{ phone: string; device_id: string; trade_name: string }>();
  if (!row) {
    throw new HttpError("La empresa seleccionada no tiene un WhatsApp vinculado", 404);
  }

  await env.DB.prepare(
    `INSERT INTO company_whatsapp_links (company_id, phone, device_id, linked_by, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(company_id) DO UPDATE SET
       phone = excluded.phone,
       device_id = excluded.device_id,
       linked_by = excluded.linked_by,
       updated_at = CURRENT_TIMESTAMP`,
  )
    .bind(companyId, String(row.phone), String(row.device_id), userId)
    .run();
  return {
    company_id: companyId,
    source_company_id: sourceId,
    source_company_name: String(row.trade_name),
    phone: String(row.phone),
  };
}

async function whatsappLoginQrRpc(env: Env, userId: number, companyId: number) {
  const binding = await resolveWhatsAppDevice(env.DB, companyId, userId);
  const status = await gowaStatus(env, binding.deviceId);
  if (binding.sharedFromCompanyId != null && (status.connected || status.logged_in)) {
    throw new HttpError("Este número de WhatsApp compartido ya está conectado en otra empresa.", 409);
  }
  return gowaLoginQr(env, binding.deviceId);
}

async function whatsappLogoutRpc(env: Env, userId: number, companyId: number) {
  const binding = await resolveWhatsAppDevice(env.DB, companyId, userId);
  const ownDeviceId = gowaDeviceId(companyId, userId);
  const sharedCount = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM company_whatsapp_links WHERE device_id = ?",
  )
    .bind(binding.deviceId)
    .first<{ count: number }>();
  const wasLastLink = Number(sharedCount?.count ?? 0) <= 1;
  if (binding.deviceId === ownDeviceId && wasLastLink) {
    await gowaLogout(env, binding.deviceId);
  }
  await env.DB.prepare("DELETE FROM company_whatsapp_links WHERE company_id = ?")
    .bind(companyId)
    .run();
  const remaining = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM company_whatsapp_links WHERE device_id = ?",
  )
    .bind(binding.deviceId)
    .first<{ count: number }>();
  if (Number(remaining?.count ?? 0) === 0 && !(binding.deviceId === ownDeviceId && wasLastLink)) {
    await gowaLogout(env, binding.deviceId);
  }
  return { ok: true };
}

async function whatsappSendRpc(
  env: Env,
  userId: number,
  companyId: number,
  phone: string,
  message: string,
  confirmed: boolean,
) {
  if (!confirmed) {
    throw new HttpError("Confirma el envío de WhatsApp antes de continuar", 400);
  }
  const deviceId = (await resolveWhatsAppDevice(env.DB, companyId, userId)).deviceId;
  const status = await gowaStatus(env, deviceId);
  if (!status.connected && !status.logged_in) {
    throw new HttpError("Conecta tu WhatsApp antes de enviar mensajes", 400);
  }
  try {
    const result = await gowaSendText(env, deviceId, phone, message);
    await pluginAudit(
      env.DB,
      companyId,
      userId,
      "whatsapp_gowa",
      "whatsapp_sent",
      "send_text",
      "ok",
      `WhatsApp enviado a ${normalizeWhatsAppPhone(phone)}`,
    );
    return { ok: true, ...result };
  } catch (err) {
    await pluginAudit(
      env.DB,
      companyId,
      userId,
      "whatsapp_gowa",
      "whatsapp_failed",
      "send_text",
      "error",
      err instanceof Error ? err.message : "Error de WhatsApp",
    );
    throw err;
  }
}

async function syncWhatsAppExpenseRpc(
  env: Env,
  userId: number,
  companyId: number,
  kind: ExpenseDocument["kind"] = "invoice",
) {
  const deviceId = (await resolveWhatsAppDevice(env.DB, companyId, userId)).deviceId;
  const latest = await gowaLatestMedia(env, deviceId);
  const [settings, oauth] = await Promise.all([
    readSettings(env.DB, companyId, env),
    loadUserOpenAiOAuth(env, userId),
  ]);
  const vision = await extractExpenseFromImage(latest.media.data_url, latest.caption, {
    baseUrl: settings.ollama_url || undefined,
    env,
    settings,
    openaiOAuthToken: oauth.access_token || undefined,
  });
  const hints = { ...extractExpenseHints(latest.caption), ...vision };
  const size = Math.floor((stripDataUrlBase64(latest.media.data_url).length * 3) / 4);
  const input: Record<string, unknown> = {
    kind,
    title: hints.title || latest.media.name,
    supplier_name: hints.supplier_name || "",
    supplier_tax_id: hints.supplier_tax_id || "",
    invoice_number: hints.invoice_number || "",
    issued_at: hints.issued_at || null,
    base_cents: hints.base_cents || 0,
    vat_cents: hints.vat_cents || 0,
    total_cents: hints.total_cents || 0,
    notes: hints.notes || latest.caption,
    ocr_confidence: hints.ocr_confidence ?? 0.8,
    attachments: [
      {
        id: `wa-${latest.message_id}`,
        name: latest.media.name,
        mime_type: latest.media.mime_type,
        size,
        data_url: latest.media.data_url,
      },
    ],
    source: "whatsapp",
    source_phone: latest.from,
  };
  return upsertExpenseDocumentRecord(env.DB, companyId, userId, input);
}

// ---------------------------------------------------------------------------
// WhatsApp Webhook & Upload Link Flows
// ---------------------------------------------------------------------------

function resolvePublicAppUrl(env: Env, requestUrl: URL): string {
  const configured = (env.HEXA_PUBLIC_APP_URL || requestUrl.origin).trim();
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new HttpError("HEXA_PUBLIC_APP_URL no es una URL válida.", 500);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError("HEXA_PUBLIC_APP_URL debe usar HTTP o HTTPS.", 500);
  }
  return parsed.toString().replace(/\/+$/, "");
}

async function createWhatsAppUploadLink(
  env: Env,
  requestUrl: URL,
  pendingId: number,
): Promise<string> {
  const token = randomBase64Url(32);
  const tokenDigest = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + WHATSAPP_UPLOAD_LINK_TTL_MINUTES * 60_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO whatsapp_expense_links (token_hash, pending_id, expires_at)
     VALUES (?, ?, ?)
     ON CONFLICT(pending_id) DO UPDATE SET
       token_hash = excluded.token_hash,
       expires_at = excluded.expires_at,
       used_at = NULL`,
  )
    .bind(tokenDigest, pendingId, expiresAt)
    .run();
  return `${resolvePublicAppUrl(env, requestUrl)}/recibir/${token}`;
}

async function resolveWhatsAppUploadLink(db: D1Database, token: string) {
  const normalized = String(token || "").trim();
  if (!/^[A-Za-z0-9_-]{40,}$/.test(normalized)) {
    throw new HttpError("Enlace de documento no válido.", 410);
  }
  const tokenDigest = await sha256Hex(normalized);
  const row = await db
    .prepare(
      `SELECT l.token_hash, l.pending_id, l.expires_at, l.used_at, p.*
       FROM whatsapp_expense_links l
       INNER JOIN whatsapp_expense_pending p ON p.id = l.pending_id
       WHERE l.token_hash = ?
       LIMIT 1`,
    )
    .bind(tokenDigest)
    .first<Record<string, unknown>>();
  if (!row) {
    throw new HttpError("Enlace de documento no válido o caducado.", 410);
  }
  const expiryMs = Date.parse(toIso(row.expires_at));
  if (row.used_at || !Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
    throw new HttpError("Este enlace ya no está disponible.", 410);
  }
  return row;
}

async function sendExpenseTypePrompt(env: Env, deviceId: string, phone: string): Promise<void> {
  try {
    await gowaSendExpenseTypePoll(env, deviceId, phone);
  } catch {
    await gowaSendText(env, deviceId, phone, EXPENSE_TYPE_TEXT_FALLBACK);
  }
}

async function traceWebhook(
  db: D1Database,
  state: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const value = JSON.stringify({ at: new Date().toISOString(), state, ...detail });
  await db
    .prepare(
      "INSERT INTO settings (key, value) VALUES ('whatsapp_webhook_trace', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .bind(value)
    .run();
}

async function processWhatsAppExpenseMessage(
  env: Env,
  requestUrl: URL,
  deviceId: string,
  payload: Record<string, any>,
): Promise<{ state: string; expense?: Record<string, unknown> }> {
  const match = /^hexa-(\d+)-(\d+)$/.exec(deviceId);
  if (!match) throw new HttpError("Dispositivo de WhatsApp no asociado a un usuario.", 400);
  const legacyUserId = Number(match[2]);

  const linkRow = await env.DB.prepare(
    "SELECT phone, linked_by FROM company_whatsapp_links WHERE device_id = ? ORDER BY updated_at DESC LIMIT 1",
  )
    .bind(deviceId)
    .first<{ phone: string; linked_by: number }>();

  const userId = linkRow ? Number(linkRow.linked_by) : legacyUserId;

  let companyRows = linkRow
    ? (
        await env.DB.prepare(
          `SELECT c.id, c.trade_name, c.legal_name
           FROM companies c
           INNER JOIN company_whatsapp_links wl ON wl.company_id = c.id
           WHERE wl.phone = ? AND c.active = 1
           ORDER BY c.trade_name, c.id
           LIMIT ?`,
        )
          .bind(linkRow.phone, MAX_PAGE_LIMIT)
          .all<{ id: number; trade_name: string; legal_name: string }>()
      ).results
    : (
        await env.DB.prepare(
          `SELECT c.id, c.trade_name, c.legal_name
           FROM companies c
           INNER JOIN company_members cm ON cm.company_id = c.id
           INNER JOIN users u ON u.id = cm.user_id
           WHERE u.id = ? AND u.active = 1 AND c.active = 1
           ORDER BY c.trade_name, c.id
           LIMIT ?`,
        )
          .bind(userId, MAX_PAGE_LIMIT)
          .all<{ id: number; trade_name: string; legal_name: string }>()
      ).results;

  if (!companyRows.length) {
    throw new HttpError("El teléfono de WhatsApp no está asociado a ninguna empresa activa.", 400);
  }

  const from = String(payload.from ?? payload.chat_jid ?? payload.sender_jid ?? "");
  const chatJid = String(payload.chat_jid ?? from);
  const messageId = String(payload.message_id ?? payload.id ?? payload.key?.id ?? "");
  const senderDigits = from.replace(/\D/g, "");
  if (!senderDigits) return { state: "ignored" };

  let linkedCompanyIds = companyRows.map((c) => Number(c.id));
  let senderUser: { id: number; display_name: string; role: string; is_master: number } | null = null;
  for (const chunk of chunkArray(linkedCompanyIds, 50)) {
    const placeholders = chunk.map(() => "?").join(", ");
    let afterUserId = 0;
    while (!senderUser) {
      const candidateUsers = await env.DB.prepare(
        `SELECT DISTINCT u.id, u.display_name, u.role, u.is_master, u.phone
         FROM users u
         INNER JOIN company_members cm ON cm.user_id = u.id
         WHERE u.active = 1
           AND TRIM(COALESCE(u.phone, '')) != ''
           AND cm.company_id IN (${placeholders})
           AND u.id > ?
         ORDER BY u.id ASC
         LIMIT ?`,
      )
        .bind(...chunk, afterUserId, MAX_PAGE_LIMIT)
        .all<{ id: number; display_name: string; role: string; is_master: number; phone: string }>();
      const found = candidateUsers.results.find(
        (u) => String(u.phone ?? "").replace(/\D/g, "") === senderDigits,
      );
      if (found) {
        senderUser = {
          id: Number(found.id),
          display_name: String(found.display_name),
          role: String(found.role),
          is_master: Number(found.is_master ?? 0),
        };
        break;
      }
      if (candidateUsers.results.length < MAX_PAGE_LIMIT) break;
      const lastId = Number(candidateUsers.results[candidateUsers.results.length - 1]?.id ?? 0);
      if (!Number.isFinite(lastId) || lastId <= afterUserId) break;
      afterUserId = lastId;
    }
    if (senderUser) break;
  }

  if (!senderUser) return { state: "ignored" };

  const senderCanManageDocuments = senderUser.role === "admin" || Boolean(senderUser.is_master);
  if (senderCanManageDocuments) {
    companyRows = senderUser.is_master
      ? (
          await env.DB.prepare(
            "SELECT id, trade_name, legal_name FROM companies WHERE active = 1 ORDER BY trade_name, id LIMIT ?",
          )
            .bind(MAX_PAGE_LIMIT)
            .all<{ id: number; trade_name: string; legal_name: string }>()
        ).results
      : (
          await env.DB.prepare(
            `SELECT DISTINCT c.id, c.trade_name, c.legal_name
             FROM companies c
             INNER JOIN company_members cm ON cm.company_id = c.id
             WHERE cm.user_id = ? AND c.active = 1
             ORDER BY c.trade_name, c.id
             LIMIT ?`,
          )
            .bind(senderUser.id, MAX_PAGE_LIMIT)
            .all<{ id: number; trade_name: string; legal_name: string }>()
        ).results;
    linkedCompanyIds = companyRows.map((c) => Number(c.id));
  }

  const mediaType = String(payload.media_type ?? payload.type ?? payload.message_type ?? "").toLowerCase();
  const isAudio =
    Boolean(payload.audio || payload.voice || payload.ptt) ||
    ["audio", "voice", "ptt"].some((k) => mediaType.includes(k));
  let transcribedText = "";
  if (isAudio) {
    if (!messageId) throw new HttpError("El audio no incluye un identificador para descargarlo.", 400);
    try {
      const audio = await gowaDownloadMessageMedia(env, deviceId, messageId, chatJid);
      transcribedText = await transcribeAudio(env, audio.data_url, audio.name);
    } catch (err) {
      await gowaSendText(
        env,
        deviceId,
        from,
        `He recibido el audio, pero no he podido transcribirlo: ${err instanceof Error ? err.message : "transcriptor no disponible"}. Puedes enviarme el texto mientras se revisa la configuración.`,
      );
      return { state: "audio_transcription_failed" };
    }
  }

  const hasMedia =
    !isAudio &&
    (Boolean(payload.image || payload.document || payload.media || payload.filename || payload.url) ||
      ["image", "document", "file", "pdf"].some((k) => mediaType.includes(k)));
  if (hasMedia) {
    if (!senderCanManageDocuments) {
      await gowaSendText(
        env,
        deviceId,
        from,
        "Tu usuario puede enviar sugerencias, mejoras, preguntas y avisos de errores por texto. La recepción de tickets, facturas, abonos y justificantes está reservada a administradores.",
      );
      return { state: "document_forbidden" };
    }
    if (!messageId) {
      throw new HttpError("El mensaje multimedia no incluye identificador para descargarlo.", 400);
    }
    const caption = String(payload.caption ?? payload.body ?? payload.content ?? "");
    const companyId = companyRows.length === 1 ? Number(companyRows[0]!.id) : null;
    const initialStatus = companyId == null ? "awaiting_company" : "awaiting_type";
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO whatsapp_expense_pending
         (company_id, user_id, device_id, message_id, chat_jid, from_phone, caption, media_type, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
    )
      .bind(
        companyId,
        userId,
        deviceId,
        messageId,
        chatJid,
        from,
        caption,
        mediaType || "image",
        initialStatus,
      )
      .run();
    if (!inserted.meta.changes) return { state: "duplicate" };

    const pendingId = Number(inserted.meta.last_row_id);
    if (from) {
      try {
        const link = await createWhatsAppUploadLink(env, requestUrl, pendingId);
        await gowaSendText(
          env,
          deviceId,
          from,
          `He recibido tu documento 📎\n\nClica aquí para revisarlo y elegir el tipo:\n${link}\n\nEl enlace caduca en ${WHATSAPP_UPLOAD_LINK_TTL_MINUTES} minutos.`,
        );
      } catch {
        if (companyId == null) {
          const choices = companyRows
            .map((c, idx) => `${idx + 1}. ${c.trade_name || c.legal_name}`)
            .join("\n");
          await gowaSendText(
            env,
            deviceId,
            from,
            `He recibido el documento 📎. ¿Para qué empresa es?\n${choices}\n\nResponde con el número o el nombre.`,
          );
        } else {
          await sendExpenseTypePrompt(env, deviceId, from);
        }
      }
    }
    return { state: initialStatus };
  }

  const pollSelection = Array.isArray(payload.selected_options)
    ? payload.selected_options[0]
    : payload.selected_options?.option ??
      payload.selected_option ??
      payload.vote ??
      payload.poll_answer ??
      "";
  const selectedPollHashes = Array.isArray(payload.selected_option_hashes)
    ? payload.selected_option_hashes.map((v: unknown) => String(v).toLowerCase())
    : [];
  let selectedPollLabel = "";
  if (selectedPollHashes.length > 0) {
    const pollLabels: Array<[string, string]> = [
      ["Ticket", "ticket"],
      ["Factura", "factura"],
      ["Factura simplificada", "factura simplificada"],
      ["Abono", "abono"],
      ["Justificante", "justificante"],
    ];
    for (const [label, normalizedLabel] of pollLabels) {
      const digest = (await sha256Hex(label)).toLowerCase();
      if (selectedPollHashes.includes(digest)) {
        selectedPollLabel = normalizedLabel;
        break;
      }
    }
  }

  const listSelection =
    payload.list_response?.row_id ??
    payload.list_response?.id ??
    payload.list_response?.title ??
    payload.selected_row_id ??
    payload.row_id ??
    payload.list?.row_id ??
    payload.list?.title ??
    "";
  const nestedText =
    typeof payload.text === "object" && payload.text !== null
      ? payload.text.body ?? payload.text.text ?? payload.text.content ?? ""
      : payload.text;
  const rawTypeText =
    transcribedText ||
    listSelection ||
    pollSelection ||
    selectedPollLabel ||
    payload.body ||
    payload.content ||
    nestedText ||
    payload.message?.text ||
    payload.message?.body ||
    payload.message?.content ||
    "";
  const text = String(rawTypeText)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();

  const kind: ExpenseDocument["kind"] | null =
    text === "ticket" || text === "1" || text.includes("ticket")
      ? "ticket"
      : text === "invoice" || text === "2" || text === "factura"
        ? "invoice"
        : text === "simplified_invoice" || text === "3" || text.includes("simplificada")
          ? "simplified_invoice"
          : text === "credit_note" || text === "4" || text.includes("abono") || text.includes("rectific")
            ? "credit_note"
            : text === "receipt" || text === "5" || text.includes("justificante") || text.includes("recibo")
              ? "receipt"
              : text.includes("factura")
                ? "invoice"
                : null;

  if (from && senderCanManageDocuments) {
    await env.DB.prepare(
      `UPDATE whatsapp_expense_pending
       SET status = 'expired', updated_at = CURRENT_TIMESTAMP
       WHERE device_id = ? AND from_phone = ?
         AND status IN ('awaiting_company', 'awaiting_type')
         AND datetime(created_at) < datetime('now', '-30 minutes')`,
    )
      .bind(deviceId, from)
      .run();
  }

  const pending =
    from && senderCanManageDocuments
      ? await env.DB.prepare(
          `SELECT * FROM whatsapp_expense_pending
           WHERE device_id = ? AND from_phone = ?
             AND status IN ('awaiting_company', 'awaiting_type')
             AND datetime(created_at) >= datetime('now', '-30 minutes')
           ORDER BY created_at DESC LIMIT 1`,
        )
          .bind(deviceId, from)
          .first<Record<string, unknown>>()
      : null;

  if (!pending) {
    if (messageId) {
      const accepted = await env.DB.prepare(
        `INSERT OR IGNORE INTO whatsapp_inbound_text_messages (device_id, message_id, from_phone)
         VALUES (?, ?, ?)`,
      )
        .bind(deviceId, messageId, from)
        .run();
      if (!accepted.meta.changes) return { state: "duplicate" };
    }

    const pendingSuggestion = await env.DB.prepare(
      `SELECT * FROM whatsapp_project_request_pending
       WHERE device_id = ? AND from_phone = ? AND user_id = ?
         AND status IN ('awaiting_request_type', 'awaiting_project')
       ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(deviceId, from, senderUser.id)
      .first<Record<string, unknown>>();

    const normalizeChoice = (value: unknown) =>
      String(value ?? "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim()
        .toLowerCase();
    const requestTypeOptions: Array<{
      type: WorkProjectRequest["type"];
      label: string;
      aliases: string[];
    }> = [
      { type: "suggestion", label: "Sugerencia", aliases: ["sugerencia"] },
      { type: "improvement", label: "Mejora", aliases: ["mejora"] },
      { type: "issue", label: "Incidencia", aliases: ["incidencia", "bug", "error"] },
      {
        type: "feature",
        label: "Nueva funcionalidad",
        aliases: ["nueva funcionalidad", "funcionalidad", "feature"],
      },
      { type: "question", label: "Consulta", aliases: ["consulta", "pregunta", "duda"] },
    ];
    const requestTypePrompt = `¿Qué tipo de solicitud es?\n${requestTypeOptions.map((o, idx) => `${idx + 1}. ${o.label}`).join("\n")}\n\nResponde con el número o el nombre.`;
    const parseRequestType = (value: unknown): WorkProjectRequest["type"] | null => {
      const normalized = normalizeChoice(value);
      const numericIndex = /^\d+$/.test(normalized) ? Number(normalized) - 1 : -1;
      if (numericIndex >= 0 && numericIndex < requestTypeOptions.length) {
        return requestTypeOptions[numericIndex]!.type;
      }
      return (
        requestTypeOptions.find(
          (opt) => opt.type === normalized || opt.aliases.includes(normalized),
        )?.type ?? null
      );
    };
    const requestLabel = (t: WorkProjectRequest["type"]) =>
      t === "issue"
        ? "Incidencia"
        : t === "improvement"
          ? "Mejora"
          : t === "question"
            ? "Pregunta"
            : t === "feature"
              ? "Funcionalidad"
              : "Sugerencia";

    const createSuggestion = async (
      projectId: number,
      messageText: string,
      selectedType: WorkProjectRequest["type"],
    ): Promise<WorkProjectRequest> => {
      const now = new Date().toISOString();
      const cleanText = String(messageText ?? "").trim().slice(0, 5000);
      const firstLine =
        cleanText.split(/\r?\n/).find(Boolean)?.trim() ||
        `${requestLabel(selectedType)} recibida por WhatsApp`;
      const reqItem: WorkProjectRequest = {
        id: randomHex(12),
        type: selectedType,
        title: firstLine.slice(0, 180),
        description: cleanText,
        requester: String(senderUser!.display_name || from),
        requester_user_id: Number(senderUser!.id),
        priority: "normal",
        impact: "",
        status: "new",
        reviewer_id: null,
        task_id: null,
        messages: [],
        created_at: now,
        updated_at: now,
      };

      let projRow: { id: number; requests: string } | null = null;
      if (senderCanManageDocuments) {
        for (const chunk of chunkArray(linkedCompanyIds, 16)) {
          const placeholders = chunk.map(() => "?").join(", ");
          projRow = await env.DB.prepare(
            `SELECT p.id, p.requests FROM work_projects p
             WHERE p.id = ? AND p.status <> 'archived' AND p.project_type IN ('own', 'internal')
               AND (p.company_id IN (${placeholders}) OR p.task_company_id IN (${placeholders}) OR p.client_company_id IN (${placeholders}))
             LIMIT 1`,
          )
            .bind(projectId, ...chunk, ...chunk, ...chunk)
            .first<{ id: number; requests: string }>();
          if (projRow) break;
        }
      } else {
        projRow = await env.DB.prepare(
          `SELECT p.id, p.requests FROM work_projects p
           INNER JOIN project_client_access access ON access.project_id = p.id
           WHERE p.id = ? AND access.user_id = ? AND p.status <> 'archived'
           LIMIT 1`,
        )
          .bind(projectId, senderUser!.id)
          .first<{ id: number; requests: string }>();
      }

      if (!projRow) {
        throw new HttpError("El proyecto seleccionado ya no está disponible para este teléfono.", 404);
      }
      const existingReqs = parseJsonArray<WorkProjectRequest>(projRow.requests, []);
      await env.DB.prepare(
        "UPDATE work_projects SET requests = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      )
        .bind(JSON.stringify([...existingReqs, reqItem]), projectId)
        .run();
      return reqItem;
    };

    if (pendingSuggestion) {
      const options = parseJsonArray<{ id: number; name: string }>(
        pendingSuggestion.project_options,
        [],
      );
      if (pendingSuggestion.status === "awaiting_request_type") {
        const selectedType = parseRequestType(rawTypeText);
        if (!selectedType) {
          await gowaSendText(
            env,
            deviceId,
            from,
            `No he identificado el tipo.\n\n${requestTypePrompt}`,
          );
          return { state: "awaiting_request_type" };
        }
        if (options.length === 1) {
          const created = await createSuggestion(
            Number(options[0]!.id),
            String(pendingSuggestion.message_text),
            selectedType,
          );
          await env.DB.prepare(
            `UPDATE whatsapp_project_request_pending
             SET status = 'processed', request_type = ?, selected_project_id = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND status = 'awaiting_request_type'`,
          )
            .bind(selectedType, Number(options[0]!.id), Number(pendingSuggestion.id))
            .run();
          await gowaSendText(
            env,
            deviceId,
            from,
            `${requestLabel(created.type)} añadida a «${options[0]!.name}» ✅`,
          );
          return { state: "project_request_created" };
        }
        await env.DB.prepare(
          `UPDATE whatsapp_project_request_pending
           SET status = 'awaiting_project', request_type = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'awaiting_request_type'`,
        )
          .bind(selectedType, Number(pendingSuggestion.id))
          .run();
        const choices = options.map((p, idx) => `${idx + 1}. ${p.name}`).join("\n");
        await gowaSendText(
          env,
          deviceId,
          from,
          `¿A qué proyecto quieres añadir la ${requestLabel(selectedType).toLowerCase()}?\n${choices}\n\nResponde con el número o el nombre.`,
        );
        return { state: "awaiting_project" };
      }

      const normalizedReply = normalizeChoice(rawTypeText);
      const selectedIndex = /^\d+$/.test(normalizedReply) ? Number(normalizedReply) - 1 : -1;
      const selected =
        selectedIndex >= 0
          ? options[selectedIndex]
          : options.find((p) => normalizeChoice(p.name) === normalizedReply);
      if (!selected) {
        const choices = options.map((p, idx) => `${idx + 1}. ${p.name}`).join("\n");
        await gowaSendText(
          env,
          deviceId,
          from,
          `No he identificado el proyecto. Responde con el número o el nombre:\n${choices}`,
        );
        return { state: "awaiting_project" };
      }
      const selectedType = parseRequestType(pendingSuggestion.request_type) ?? "suggestion";
      const created = await createSuggestion(
        Number(selected.id),
        String(pendingSuggestion.message_text),
        selectedType,
      );
      await env.DB.prepare(
        `UPDATE whatsapp_project_request_pending
         SET status = 'processed', selected_project_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'awaiting_project'`,
      )
        .bind(Number(selected.id), Number(pendingSuggestion.id))
        .run();
      await gowaSendText(
        env,
        deviceId,
        from,
        `${requestLabel(created.type)} añadida a «${selected.name}» ✅`,
      );
      return { state: "project_suggestion_created" };
    }

    const suggestionText = String(rawTypeText ?? "").trim();
    if (!suggestionText) return { state: "ignored" };

    let projects: Array<{ id: number; name: string }> = [];
    if (senderCanManageDocuments) {
      const seen = new Map<number, { id: number; name: string }>();
      for (const chunk of chunkArray(linkedCompanyIds, 16)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const res = await env.DB.prepare(
          `SELECT DISTINCT p.id, p.name
           FROM work_projects p
           WHERE p.status <> 'archived' AND p.project_type IN ('own', 'internal')
             AND (p.company_id IN (${placeholders}) OR p.task_company_id IN (${placeholders}) OR p.client_company_id IN (${placeholders}))
           LIMIT ?`,
        )
          .bind(...chunk, ...chunk, ...chunk, MAX_PAGE_LIMIT)
          .all<{ id: number; name: string }>();
        for (const r of res.results) {
          seen.set(Number(r.id), { id: Number(r.id), name: String(r.name) });
        }
      }
      projects = Array.from(seen.values()).sort(
        (a, b) => a.name.localeCompare(b.name) || a.id - b.id,
      );
    } else {
      const res = await env.DB.prepare(
        `SELECT DISTINCT p.id, p.name
         FROM work_projects p
         INNER JOIN project_client_access access ON access.project_id = p.id
         WHERE access.user_id = ? AND p.status <> 'archived'
         ORDER BY p.name, p.id
         LIMIT ?`,
      )
        .bind(senderUser.id, MAX_PAGE_LIMIT)
        .all<{ id: number; name: string }>();
      projects = res.results.map((r) => ({ id: Number(r.id), name: String(r.name) }));
    }

    if (!projects.length) {
      await gowaSendText(
        env,
        deviceId,
        from,
        "Tu teléfono está reconocido, pero no tiene ningún proyecto asignado. Contacta con el equipo para que te dé acceso.",
      );
      return { state: "no_project_access" };
    }

    const insertedReq = await env.DB.prepare(
      `INSERT OR IGNORE INTO whatsapp_project_request_pending
         (user_id, device_id, from_phone, source_message_id, message_text, project_options, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'awaiting_request_type', CURRENT_TIMESTAMP)`,
    )
      .bind(
        senderUser.id,
        deviceId,
        from,
        messageId,
        suggestionText,
        JSON.stringify(projects),
      )
      .run();
    if (!insertedReq.meta.changes && messageId) return { state: "duplicate" };

    await gowaSendText(env, deviceId, from, requestTypePrompt);
    return { state: "awaiting_request_type" };
  }

  if (pending.status === "awaiting_company") {
    const selectedIndex = /^\d+$/.test(text) ? Number(text) - 1 : -1;
    const selected =
      selectedIndex >= 0
        ? companyRows[selectedIndex]
        : companyRows.find((c) =>
            [c.trade_name, c.legal_name].some(
              (n) => String(n || "").trim().toLowerCase() === text,
            ),
          );
    if (!selected) {
      const choices = companyRows
        .map((c, idx) => `${idx + 1}. ${c.trade_name || c.legal_name}`)
        .join("\n");
      await gowaSendText(
        env,
        deviceId,
        from,
        `No he identificado la empresa. Responde con el número o el nombre:\n${choices}`,
      );
      return { state: "awaiting_company" };
    }
    await env.DB.prepare(
      `UPDATE whatsapp_expense_pending
       SET company_id = ?, status = 'awaiting_type', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'awaiting_company'`,
    )
      .bind(Number(selected.id), Number(pending.id))
      .run();
    await sendExpenseTypePrompt(env, deviceId, from);
    return { state: "awaiting_type" };
  }

  if (!kind) {
    await gowaSendText(
      env,
      deviceId,
      from,
      "No he identificado el tipo. Responde TICKET, FACTURA, FACTURA SIMPLIFICADA, ABONO o JUSTIFICANTE.",
    );
    return { state: "awaiting_type" };
  }

  const companyId = Number(pending.company_id);
  if (!companyId || !companyRows.some((c) => Number(c.id) === companyId)) {
    throw new HttpError("La empresa seleccionada ya no está disponible para este teléfono.", 422);
  }

  const media = await gowaDownloadMessageMedia(
    env,
    deviceId,
    String(pending.message_id),
    String(pending.chat_jid),
  );
  const [settings, oauth] = await Promise.all([
    readSettings(env.DB, companyId, env),
    loadUserOpenAiOAuth(env, userId),
  ]);

  let vision: Partial<ExpenseDocumentInput> = {};
  let visionError = "";
  try {
    vision = await extractExpenseFromImage(media.data_url, String(pending.caption ?? ""), {
      baseUrl: settings.ollama_url || undefined,
      env,
      settings,
      openaiOAuthToken: oauth.access_token || undefined,
    });
  } catch (err) {
    visionError = err instanceof Error ? err.message : "El lector automático no está disponible";
  }

  const hints = { ...extractExpenseHints(String(pending.caption ?? "")), ...vision };
  const attachments = [
    {
      id: `wa-${String(pending.message_id)}`,
      name: media.name,
      mime_type: media.mime_type,
      size: Math.floor((stripDataUrlBase64(media.data_url).length * 3) / 4),
      data_url: media.data_url,
    },
  ];

  const batchResults = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO expense_documents (
         company_id, status, kind, title, supplier_name, supplier_tax_id, invoice_number,
         issued_at, accounting_date, base_cents, vat_cents, total_cents, notes,
         attachments, source, source_phone, ocr_confidence, created_by
       ) VALUES (?, 'review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'whatsapp', ?, ?, ?)`,
    ).bind(
      companyId,
      kind,
      hints.title || media.name,
      hints.supplier_name || "",
      hints.supplier_tax_id || "",
      hints.invoice_number || "",
      hints.issued_at || null,
      hints.issued_at || null,
      Number(hints.base_cents || 0),
      Number(hints.vat_cents || 0),
      Number(hints.total_cents || 0),
      hints.notes || String(pending.caption ?? ""),
      JSON.stringify(attachments),
      String(pending.from_phone ?? ""),
      visionError ? 0 : (hints.ocr_confidence ?? 0.8),
      userId,
    ),
    env.DB.prepare(
      `UPDATE whatsapp_expense_pending
       SET status = 'processed', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'awaiting_type'`,
    ).bind(Number(pending.id)),
  ]);

  const createdId = Number(batchResults[0]?.meta?.last_row_id ?? 0);
  const createdRow = await env.DB.prepare("SELECT * FROM expense_documents WHERE id = ?")
    .bind(createdId)
    .first<Record<string, unknown>>();

  const expense: Record<string, unknown> = createdRow
    ? {
        ...createdRow,
        id: Number(createdRow.id),
        company_id: Number(createdRow.company_id),
        deductible: createdRow.deductible !== 0,
        attachments: parseJsonArray(createdRow.attachments, []),
        issued_at: createdRow.issued_at ? toIso(createdRow.issued_at) || null : null,
        accounting_date: createdRow.accounting_date ? toIso(createdRow.accounting_date) || null : null,
        due_at: createdRow.due_at ? toIso(createdRow.due_at) || null : null,
        created_at: toIso(createdRow.created_at),
        updated_at: toIso(createdRow.updated_at),
        approved_at: createdRow.approved_at ? toIso(createdRow.approved_at) || null : null,
      }
    : { id: createdId, status: "review" };

  const kindLabel = kind === "ticket" ? "ticket" : kind === "credit_note" ? "abono" : "factura";
  await gowaSendText(
    env,
    deviceId,
    from,
    visionError
      ? `Documento recibido como ${kindLabel}. Lo he dejado en Gastos y facturas para revisión; no he podido leer automáticamente todos los datos.`
      : `Documento recibido como ${kindLabel}. Lo he dejado en Gastos y facturas para revisión.`,
  );

  return { state: "processed", expense };
}

const UPLOAD_PRIVATE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store, private",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

function uploadErrorStatus(err: unknown): number {
  if (err instanceof HttpError && (err.status === 410 || err.status === 422)) {
    return err.status;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/no válido|caducado|ya no está disponible/i.test(message)) return 410;
  return /selecciona|tipo de documento/i.test(message) ? 422 : 400;
}

async function handleWhatsAppUploadToken(
  request: Request,
  env: Env,
  url: URL,
  token: string,
): Promise<Response> {
  if (request.method === "GET") {
    try {
      const pending = await resolveWhatsAppUploadLink(env.DB, token);
      const linkedCompanies = await env.DB.prepare(
        `SELECT c.id, c.trade_name, c.legal_name, c.logo_data_url
         FROM companies c
         INNER JOIN company_whatsapp_links wl ON wl.company_id = c.id
         WHERE wl.device_id = ? AND c.active = 1
         ORDER BY c.trade_name, c.id
         LIMIT ?`,
      )
        .bind(String(pending.device_id), MAX_PAGE_LIMIT)
        .all<{ id: number; trade_name: string; legal_name: string; logo_data_url: string }>();

      const companies = linkedCompanies.results.length
        ? linkedCompanies.results
        : pending.company_id != null
          ? (
              await env.DB.prepare(
                "SELECT id, trade_name, legal_name, logo_data_url FROM companies WHERE id = ? AND active = 1 LIMIT 1",
              )
                .bind(Number(pending.company_id))
                .all<{ id: number; trade_name: string; legal_name: string; logo_data_url: string }>()
            ).results
          : [];

      const media = await gowaDownloadMessageMedia(
        env,
        String(pending.device_id),
        String(pending.message_id),
        String(pending.chat_jid),
      );

      return json(
        {
          title: "Revisar documento",
          description: "Confirma el tipo para guardarlo en Gastos y facturas.",
          expires_at: toIso(pending.expires_at),
          caption: String(pending.caption ?? ""),
          preview: {
            data_url: media.data_url,
            mime_type: media.mime_type,
            name: media.name,
          },
          companies: companies.map((c) => ({
            id: Number(c.id),
            name: String(c.trade_name || c.legal_name || "Empresa"),
            logo_data_url: String(c.logo_data_url ?? ""),
          })),
          selected_company_id: pending.company_id == null ? null : Number(pending.company_id),
          kind_options: [
            { value: "ticket", label: "Ticket" },
            { value: "invoice", label: "Factura" },
            { value: "simplified_invoice", label: "Factura simplificada" },
            { value: "credit_note", label: "Abono / rectificativa" },
            { value: "receipt", label: "Justificante" },
          ],
        },
        200,
        UPLOAD_PRIVATE_HEADERS,
      );
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "No se pudo abrir el documento" },
        uploadErrorStatus(err),
        UPLOAD_PRIVATE_HEADERS,
      );
    }
  }

  if (request.method === "POST") {
    try {
      const body = (await request.json().catch(() => ({}))) as {
        kind?: string;
        company_id?: number | null;
      };
      const kind = String(body.kind ?? "");
      const companyId = body.company_id == null ? null : Number(body.company_id);
      if (companyId !== null && !Number.isInteger(companyId)) {
        throw new HttpError("Empresa no válida.", 400);
      }
      const allowed = new Set([
        "ticket",
        "invoice",
        "simplified_invoice",
        "credit_note",
        "receipt",
      ]);
      if (!allowed.has(kind)) {
        throw new HttpError("Tipo de documento no válido.", 422);
      }

      const pending = await resolveWhatsAppUploadLink(env.DB, token);
      const linkedCompanies = await env.DB.prepare(
        `SELECT c.id, c.trade_name, c.legal_name, c.logo_data_url
         FROM companies c
         INNER JOIN company_whatsapp_links wl ON wl.company_id = c.id
         WHERE wl.device_id = ? AND c.active = 1
         ORDER BY c.trade_name, c.id
         LIMIT ?`,
      )
        .bind(String(pending.device_id), MAX_PAGE_LIMIT)
        .all<{ id: number; trade_name: string; legal_name: string; logo_data_url: string }>();

      const companies = linkedCompanies.results.length
        ? linkedCompanies.results
        : pending.company_id != null
          ? (
              await env.DB.prepare(
                "SELECT id, trade_name, legal_name, logo_data_url FROM companies WHERE id = ? AND active = 1 LIMIT 1",
              )
                .bind(Number(pending.company_id))
                .all<{ id: number; trade_name: string; legal_name: string; logo_data_url: string }>()
            ).results
          : [];

      const requestedCompany =
        companyId == null ? null : companies.find((c) => Number(c.id) === Number(companyId));
      let resolvedCompanyId: number | null =
        pending.company_id == null
          ? requestedCompany
            ? Number(requestedCompany.id)
            : null
          : Number(pending.company_id);

      if (!resolvedCompanyId) {
        if (companies.length > 1) {
          throw new HttpError("Selecciona la empresa para este documento.", 422);
        }
        if (companies.length === 1) {
          resolvedCompanyId = Number(companies[0]!.id);
          await env.DB.prepare(
            `UPDATE whatsapp_expense_pending
             SET company_id = ?, status = 'awaiting_type', updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND status = 'awaiting_company'`,
          )
            .bind(resolvedCompanyId, Number(pending.pending_id))
            .run();
        } else {
          throw new HttpError("La empresa de este documento ya no está disponible.", 422);
        }
      } else if (pending.company_id == null) {
        await env.DB.prepare(
          `UPDATE whatsapp_expense_pending
           SET company_id = ?, status = 'awaiting_type', updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'awaiting_company'`,
        )
          .bind(resolvedCompanyId, Number(pending.pending_id))
          .run();
      }

      const claimed = await env.DB.prepare(
        `UPDATE whatsapp_expense_links
         SET used_at = CURRENT_TIMESTAMP
         WHERE token_hash = ? AND used_at IS NULL AND datetime(expires_at) > CURRENT_TIMESTAMP`,
      )
        .bind(String(pending.token_hash))
        .run();
      if (!claimed.meta.changes) {
        throw new HttpError("Este enlace ya no está disponible.", 410);
      }

      try {
        const result = await processWhatsAppExpenseMessage(env, url, String(pending.device_id), {
          from: String(pending.from_phone),
          chat_jid: String(pending.chat_jid),
          body: kind,
          id: `public-upload-${String(pending.message_id)}`,
        });
        if (result?.state !== "processed" || !result?.expense) {
          throw new HttpError("No se pudo procesar el documento recibido.", 422);
        }
        return json(
          {
            ...result,
            selected_company_id: Number(resolvedCompanyId ?? pending.company_id ?? 0),
          },
          200,
          UPLOAD_PRIVATE_HEADERS,
        );
      } catch (err) {
        await env.DB.prepare(
          "UPDATE whatsapp_expense_links SET used_at = NULL WHERE token_hash = ?",
        )
          .bind(String(pending.token_hash))
          .run()
          .catch(() => undefined);
        throw err;
      }
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : "No se pudo guardar el documento" },
        uploadErrorStatus(err),
        UPLOAD_PRIVATE_HEADERS,
      );
    }
  }

  return errorResponse("Método no permitido", 405, undefined);
}

async function handleWhatsAppWebhook(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const raw = await request.text();
  const valid = await verifyGowaWebhookSignature(
    env,
    raw,
    request.headers.get("x-hub-signature-256"),
  );
  if (!valid) {
    return errorResponse("Firma de webhook no válida", 401);
  }

  try {
    const event = JSON.parse(raw) as {
      event?: string;
      device_id?: string;
      session_id?: string;
      payload?: Record<string, unknown>;
    };
    const sessionDeviceId = /^hexa-\d+-\d+$/.test(event.session_id || "")
      ? event.session_id!
      : event.device_id || resolveGowaDefaultDeviceId(env);

    await traceWebhook(env.DB, "received", {
      event: event.event,
      device_id: event.device_id,
      session_id: event.session_id,
      routed_device_id: sessionDeviceId,
      payload_keys: event.payload ? Object.keys(event.payload) : [],
    });

    const hasExpenseMedia = Boolean(
      event.payload &&
        (event.payload.image ||
          event.payload.document ||
          event.payload.media ||
          event.payload.filename ||
          event.payload.url),
    );
    const ownTextMessage = event.payload?.is_from_me === true && !hasExpenseMedia;
    if (
      event.event?.toLowerCase() !== "message" ||
      !sessionDeviceId ||
      !event.payload ||
      ownTextMessage
    ) {
      await traceWebhook(env.DB, "ignored", {
        event: event.event,
        reason: ownTextMessage ? "own_text_message" : "unsupported_event_or_device",
      });
      return json({ ok: true, ignored: true });
    }

    const result = await processWhatsAppExpenseMessage(env, url, sessionDeviceId, event.payload);
    await traceWebhook(env.DB, result.state, {
      event: event.event,
      routed_device_id: sessionDeviceId,
      expense_id: result.expense?.id,
    });
    return json({
      ok: true,
      state: result.state,
      expense_id: result.expense?.id,
      status: result.expense?.status,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "No se pudo registrar la factura recibida";
    await traceWebhook(env.DB, "error", { error: message }).catch(() => undefined);
    return errorResponse(message, 400);
  }
}

// ---------------------------------------------------------------------------
// Public Handler Entrypoints
// ---------------------------------------------------------------------------

export async function handleIntegrationsRpc(ctx: RpcContext): Promise<unknown> {
  if (!ctx.session) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  const user = ctx.session.user;
  const companyId = await requireActiveCompany(ctx.env, ctx.session.rawUser, ctx.token);

  switch (ctx.cmd) {
    case "list_plugins":
      return listPlugins(ctx.env, companyId);
    case "update_plugin":
      return updatePlugin(ctx.env, user, companyId, ctx.args);
    case "test_plugin":
      return testPlugin(ctx.env, user, companyId, ctx.args.plugin_key as PluginKey);
    case "list_plugin_tools":
      return listPluginTools(ctx.env, companyId, ctx.args.plugin_key as PluginKey);
    case "call_plugin_tool":
      return callPluginTool(
        ctx.env,
        user,
        companyId,
        ctx.args.plugin_key as PluginKey,
        String(ctx.args.tool_name ?? ""),
        (ctx.args.arguments ?? {}) as Record<string, unknown>,
        Boolean(ctx.args.confirmed),
      );
    case "list_plugin_logs":
      return listPluginLogs(
        ctx.env,
        user,
        companyId,
        ctx.args.plugin_key as PluginKey,
        Number(ctx.args.limit ?? 20),
      );
    case "upload_project_file":
      return uploadProjectFile(
        ctx.env,
        user,
        companyId,
        (ctx.args.input ?? {}) as StorageUploadInput,
      );
    case "whatsapp_status":
      return whatsappStatusRpc(ctx.env, user.id, companyId);
    case "whatsapp_available_links":
      return whatsappAvailableLinksRpc(ctx.env, user.id, companyId);
    case "whatsapp_use_shared_link":
      return whatsappUseSharedLinkRpc(
        ctx.env,
        user.id,
        companyId,
        Number(ctx.args.source_company_id),
      );
    case "whatsapp_login_qr":
      return whatsappLoginQrRpc(ctx.env, user.id, companyId);
    case "whatsapp_logout":
      return whatsappLogoutRpc(ctx.env, user.id, companyId);
    case "whatsapp_send":
      return whatsappSendRpc(
        ctx.env,
        user.id,
        companyId,
        String(ctx.args.phone ?? ""),
        String(ctx.args.message ?? ""),
        Boolean(ctx.args.confirmed),
      );
    case "sync_whatsapp_expense":
      return syncWhatsAppExpenseRpc(
        ctx.env,
        user.id,
        companyId,
        (ctx.args.kind as ExpenseDocument["kind"]) ?? "invoice",
      );
    default:
      throw new HttpError(`Comando de integración no soportado: ${ctx.cmd}`, 400);
  }
}

export async function handleIntegrationsHttp(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (url.pathname.startsWith("/api/storage/google-drive/")) {
    return handleGoogleDriveHttp(request, env, url);
  }

  const uploadMatch = /^\/api\/whatsapp\/upload\/([^/]+)$/.exec(url.pathname);
  if (uploadMatch) {
    let token: string;
    try {
      token = decodeURIComponent(uploadMatch[1]!);
    } catch {
      return json({ error: "Enlace de documento no válido." }, 410, UPLOAD_PRIVATE_HEADERS);
    }
    return handleWhatsAppUploadToken(request, env, url, token);
  }

  if (url.pathname === "/api/whatsapp/webhook" && request.method === "POST") {
    return handleWhatsAppWebhook(request, env, url);
  }

  return null;
}
