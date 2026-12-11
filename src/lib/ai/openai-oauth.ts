import { pkceS256Challenge, randomBase64Url } from "./oauth-crypto";

export const OPENAI_OAUTH_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_OAUTH_REVOKE_URL = "https://auth.openai.com/api/accounts/oauth/revoke";
export const OPENAI_OAUTH_USERINFO_URL = "https://auth.openai.com/api/accounts/oauth/userinfo";
export const OPENAI_OAUTH_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_OAUTH_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const OPENAI_OAUTH_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

export type OpenAiOAuthCredential = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope: string;
  client_id: string;
  account_email?: string;
  account_sub?: string;
};

export type OpenAiOAuthClientResolution = {
  clientId: string;
  mode: "registered" | "dynamic" | "needs_client_id";
  redirectUri: string;
};

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "[::1]";
}

export function openaiOAuthRedirectUri(requestUrl: URL): string {
  return `${requestUrl.origin}/api/ai/openai/callback`;
}

export function resolveOpenAiOAuthClient(
  requestUrl: URL,
  configuredClientId?: string | null,
  persistedIssuedClientId?: string | null,
): OpenAiOAuthClientResolution {
  const redirectUri = openaiOAuthRedirectUri(requestUrl);
  const configured = (configuredClientId ?? "").trim();
  if (configured) {
    return { clientId: configured, mode: "registered", redirectUri };
  }
  const persisted = (persistedIssuedClientId ?? "").trim();
  if (persisted) {
    return { clientId: persisted, mode: "dynamic", redirectUri };
  }
  if (isLoopbackHost(requestUrl.hostname)) {
    return { clientId: OPENAI_OAUTH_DYNAMIC_CLIENT_ID, mode: "dynamic", redirectUri };
  }
  return { clientId: "", mode: "needs_client_id", redirectUri };
}

export async function createOpenAiAuthorization(args: {
  requestUrl: URL;
  configuredClientId?: string | null;
  persistedIssuedClientId?: string | null;
  existingHostId?: string | null;
}) {
  const resolution = resolveOpenAiOAuthClient(
    args.requestUrl,
    args.configuredClientId,
    args.persistedIssuedClientId,
  );
  if (resolution.mode === "needs_client_id" || !resolution.clientId) {
    throw new Error(
      `Para iniciar sesión con ChatGPT en este dominio (${args.requestUrl.origin}), registra primero una app OAuth en OpenAI Platform (OAuth apps) con la URL de retorno ${resolution.redirectUri} y guarda su Client ID (oaiapp_...) en Ajustes → Asistente IA o en la variable OPENAI_OAUTH_CLIENT_ID.`,
    );
  }

  const code_verifier = randomBase64Url(32);
  const code_challenge = await pkceS256Challenge(code_verifier);
  const state = randomBase64Url(24);
  const nonce = randomBase64Url(16);
  const ext_agent_host_id = (args.existingHostId ?? "").trim() || `urn:uuid:${crypto.randomUUID()}`;

  const authUrl = new URL(OPENAI_OAUTH_AUTHORIZE_URL);
  authUrl.searchParams.set("client_id", resolution.clientId);
  authUrl.searchParams.set("redirect_uri", resolution.redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", OPENAI_OAUTH_SCOPES);
  authUrl.searchParams.set("resource", OPENAI_OAUTH_RESOURCE);
  authUrl.searchParams.set("code_challenge", code_challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("nonce", nonce);

  if (resolution.clientId === OPENAI_OAUTH_DYNAMIC_CLIENT_ID) {
    authUrl.searchParams.set("agent_name_hint", "Hexa CRM");
    authUrl.searchParams.set("ext_agent_host_id", ext_agent_host_id);
  }

  return {
    authorization_url: authUrl.toString(),
    state,
    nonce,
    code_verifier,
    redirect_uri: resolution.redirectUri,
    client_id: resolution.clientId,
    ext_agent_host_id,
    mode: resolution.mode,
  };
}

export function decodeJwtPayloadUnsafe(jwt?: string | null): Record<string, unknown> {
  if (!jwt || typeof jwt !== "string") return {};
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return {};
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
    const binary = atob(normalized + padding);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function hasDirectPlanScope(scope?: string | null): boolean {
  if (!scope || typeof scope !== "string") return false;
  return scope.split(/\s+/).includes("chatgpt.tokens.use.direct");
}

function tokenErrorMessage(data: Record<string, unknown>, status: number, fallback: string): string {
  const desc = typeof data.error_description === "string" ? data.error_description.trim() : "";
  const err = typeof data.error === "string" ? data.error.trim() : "";
  return desc || err || `${fallback} (HTTP ${status})`;
}

export async function exchangeOpenAiCode(
  args: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
    clientId: string;
    clientSecret?: string | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<OpenAiOAuthCredential> {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    client_id: args.clientId,
    code_verifier: args.codeVerifier,
    resource: OPENAI_OAUTH_RESOURCE,
  });
  if (args.clientSecret?.trim()) {
    params.set("client_secret", args.clientSecret.trim());
  }

  const response = await fetchImpl(OPENAI_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error(tokenErrorMessage(data, response.status, "OpenAI no devolvió un token OAuth válido"));
  }

  const accessToken = data.access_token;
  const issuedClientId =
    typeof data.client_id === "string" && data.client_id.trim()
      ? data.client_id.trim()
      : args.clientId;
  const claims = decodeJwtPayloadUnsafe(typeof data.id_token === "string" ? data.id_token : null);
  let accountEmail = typeof claims.email === "string" ? claims.email.trim() : "";
  let accountSub = typeof claims.sub === "string" ? claims.sub.trim() : "";

  if (!accountEmail) {
    try {
      const uiRes = await fetchImpl(OPENAI_OAUTH_USERINFO_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (uiRes.ok) {
        const ui = (await uiRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof ui.email === "string" && ui.email.trim()) accountEmail = ui.email.trim();
        if (!accountSub && typeof ui.sub === "string" && ui.sub.trim()) accountSub = ui.sub.trim();
      }
    } catch {
      // Best-effort profile enrichment.
    }
  }

  const expiresIn = Number(data.expires_in ?? 3600);
  const ttlSeconds = Number.isFinite(expiresIn) ? Math.max(60, expiresIn - 60) : 3540;

  return {
    access_token: accessToken,
    refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : "",
    expires_at: Date.now() + ttlSeconds * 1000,
    scope: typeof data.scope === "string" ? data.scope : "",
    client_id: issuedClientId,
    account_email: accountEmail,
    account_sub: accountSub,
  };
}

export async function refreshOpenAiToken(
  args: {
    credential: OpenAiOAuthCredential;
    clientSecret?: string | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<OpenAiOAuthCredential> {
  if (args.credential.access_token && args.credential.expires_at > Date.now() + 60_000) {
    return args.credential;
  }
  if (!args.credential.refresh_token) {
    throw new Error(
      "La sesión OAuth de ChatGPT ha caducado y no dispone de refresh_token. Vuelve a conectar tu cuenta.",
    );
  }

  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: args.credential.refresh_token,
    client_id: args.credential.client_id,
    resource: OPENAI_OAUTH_RESOURCE,
  });
  if (args.clientSecret?.trim()) {
    params.set("client_secret", args.clientSecret.trim());
  }

  const response = await fetchImpl(OPENAI_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error(
      tokenErrorMessage(
        data,
        response.status,
        "No se pudo renovar la sesión OAuth de ChatGPT. Vuelve a iniciar sesión.",
      ),
    );
  }

  const expiresIn = Number(data.expires_in ?? 3600);
  const ttlSeconds = Number.isFinite(expiresIn) ? Math.max(60, expiresIn - 60) : 3540;

  return {
    ...args.credential,
    access_token: data.access_token,
    refresh_token:
      typeof data.refresh_token === "string" && data.refresh_token
        ? data.refresh_token
        : args.credential.refresh_token,
    expires_at: Date.now() + ttlSeconds * 1000,
    scope: typeof data.scope === "string" && data.scope ? data.scope : args.credential.scope,
  };
}

export async function revokeOpenAiToken(
  args: { token: string; clientId: string; clientSecret?: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!args.token || !args.clientId) return;
  const params = new URLSearchParams({
    token: args.token,
    client_id: args.clientId,
  });
  if (args.clientSecret?.trim()) {
    params.set("client_secret", args.clientSecret.trim());
  }
  await fetchImpl(OPENAI_OAUTH_REVOKE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  }).catch(() => {});
}
