import { pkceS256Challenge, randomBase64Url } from "./oauth-crypto";

export const OPENAI_OAUTH_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_OAUTH_REVOKE_URL = "https://auth.openai.com/api/accounts/oauth/revoke";
export const OPENAI_OAUTH_USERINFO_URL = "https://auth.openai.com/api/accounts/oauth/userinfo";
export const OPENAI_OIDC_ISSUER = "https://auth.openai.com";
export const OPENAI_OIDC_DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
export const OPENAI_OIDC_JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
export const OPENAI_OAUTH_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_OAUTH_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const OPENAI_OAUTH_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const OPENAI_OAUTH_PUBLIC_PAUSED_MSG =
  "Sign in with ChatGPT (OAuth) está pausado temporalmente en dominios públicos hasta confirmar la aprobación de la aplicación en OpenAI. Usa OPENAI_API_KEY u Ollama en Ajustes → Asistente IA.";

export class OpenAiOAuthValidationError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "OpenAiOAuthValidationError";
    this.status = status;
  }
}

export function isOpenAiOAuthPublicEnabled(flag?: string | null): boolean {
  const normalized = (flag ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isOpenAiOAuthAllowedForOrigin(
  requestUrl: URL | string | null | undefined,
  publicEnabledFlag?: string | null,
): boolean {
  if (isOpenAiOAuthPublicEnabled(publicEnabledFlag)) return true;
  if (!requestUrl) return false;
  let hostname = "";
  if (typeof requestUrl === "string") {
    try {
      hostname = new URL(requestUrl).hostname;
    } catch {
      return false;
    }
  } else {
    hostname = requestUrl.hostname;
  }
  return isLoopbackHost(hostname);
}

export type OpenAiOAuthCredential = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope: string;
  client_id: string;
  id_token?: string;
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

type SupportedJwtAlg = "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "ES512";

const JWT_ALG_PARAMS: Record<
  SupportedJwtAlg,
  {
    kty: "RSA" | "EC";
    importParams: RsaHashedImportParams | EcKeyImportParams;
    verifyParams: AlgorithmIdentifier | EcdsaParams;
  }
> = {
  RS256: {
    kty: "RSA",
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyParams: "RSASSA-PKCS1-v1_5",
  },
  RS384: {
    kty: "RSA",
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    verifyParams: "RSASSA-PKCS1-v1_5",
  },
  RS512: {
    kty: "RSA",
    importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
    verifyParams: "RSASSA-PKCS1-v1_5",
  },
  ES256: {
    kty: "EC",
    importParams: { name: "ECDSA", namedCurve: "P-256" },
    verifyParams: { name: "ECDSA", hash: "SHA-256" },
  },
  ES384: {
    kty: "EC",
    importParams: { name: "ECDSA", namedCurve: "P-384" },
    verifyParams: { name: "ECDSA", hash: "SHA-384" },
  },
  ES512: {
    kty: "EC",
    importParams: { name: "ECDSA", namedCurve: "P-521" },
    verifyParams: { name: "ECDSA", hash: "SHA-512" },
  },
};

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;
const MAX_FUTURE_IAT_MS = 5 * 60 * 1000;

let jwksCache: { url: string; keys: JsonWebKey[]; expiresAt: number } | null = null;

export function clearOpenAiJwksCache(): void {
  jwksCache = null;
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Codificación base64url del id_token no válida.");
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + padding);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson(segment: string, label: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`El ${label} del id_token no es un objeto JSON válido.`);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && err.message.includes("id_token")) throw err;
    throw new Error(`No se pudo decodificar el ${label} del id_token.`);
  }
}

async function fetchOpenAiJwks(
  jwksUri: string | undefined,
  fetchImpl: typeof fetch,
  opts?: { forceRefresh?: boolean },
): Promise<JsonWebKey[]> {
  const useCache = fetchImpl === fetch;
  const cacheKey = jwksUri || OPENAI_OIDC_DISCOVERY_URL;
  if (
    !opts?.forceRefresh &&
    useCache &&
    jwksCache &&
    jwksCache.url === cacheKey &&
    jwksCache.expiresAt > Date.now()
  ) {
    return jwksCache.keys;
  }

  let resolvedJwksUri = jwksUri?.trim() || "";
  if (!resolvedJwksUri) {
    try {
      const discoveryRes = await fetchImpl(OPENAI_OIDC_DISCOVERY_URL, { method: "GET" });
      if (discoveryRes.ok) {
        const discovery = (await discoveryRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof discovery.jwks_uri === "string" && discovery.jwks_uri.startsWith("https://")) {
          resolvedJwksUri = discovery.jwks_uri;
        }
      }
    } catch {
      // Fall back to canonical JWKS endpoint below.
    }
    if (!resolvedJwksUri) {
      resolvedJwksUri = OPENAI_OIDC_JWKS_URL;
    }
  }

  const jwksRes = await fetchImpl(resolvedJwksUri, { method: "GET" });
  if (!jwksRes.ok) {
    throw new Error(`No se pudieron obtener las claves JWKS de OpenAI (HTTP ${jwksRes.status}).`);
  }
  const jwksData = (await jwksRes.json().catch(() => ({}))) as { keys?: unknown };
  if (!Array.isArray(jwksData.keys) || jwksData.keys.length === 0) {
    throw new Error("El documento JWKS de OpenAI no contiene claves válidas.");
  }
  const keys = jwksData.keys.filter(
    (item): item is JsonWebKey => Boolean(item && typeof item === "object"),
  );
  if (keys.length === 0) {
    throw new Error("El documento JWKS de OpenAI no contiene claves válidas.");
  }

  if (useCache) {
    jwksCache = { url: cacheKey, keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS };
  }
  return keys;
}

function isCompatibleJwk(
  jwk: JsonWebKey & { use?: unknown; alg?: unknown; crv?: unknown },
  alg: SupportedJwtAlg,
  spec: (typeof JWT_ALG_PARAMS)[SupportedJwtAlg],
): boolean {
  if (jwk.kty !== spec.kty) return false;
  if (typeof jwk.use === "string" && jwk.use && jwk.use !== "sig") return false;
  if (typeof jwk.alg === "string" && jwk.alg && jwk.alg !== alg) return false;
  if (spec.kty === "EC") {
    const expectedCurve = (spec.importParams as EcKeyImportParams).namedCurve;
    if (jwk.crv !== expectedCurve) return false;
  }
  return true;
}

export async function verifyOpenAiIdToken(
  args: {
    idToken: string;
    expectedNonce?: string | null;
    expectedClientId: string;
    expectedIssuer?: string;
    nowMs?: number;
    jwksUri?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const rawToken = (args.idToken ?? "").trim();
  const parts = rawToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new OpenAiOAuthValidationError("El id_token de OpenAI no tiene formato JWT válido.", 400);
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson(headerB64, "header");
  const claims = decodeBase64UrlJson(payloadB64, "payload");

  const alg = typeof header.alg === "string" ? header.alg : "";
  if (alg === "none" || !(alg in JWT_ALG_PARAMS)) {
    throw new OpenAiOAuthValidationError(
      `Algoritmo de firma del id_token no soportado: ${alg || "vacío"}.`,
      400,
    );
  }
  const supportedAlg = alg as SupportedJwtAlg;
  const spec = JWT_ALG_PARAMS[supportedAlg];

  const signature = base64UrlToBytes(signatureB64);
  let keys = await fetchOpenAiJwks(args.jwksUri, fetchImpl);
  const headerKid = typeof header.kid === "string" && header.kid.trim() ? header.kid.trim() : "";

  const findCompatibleByKid = (candidateKeys: JsonWebKey[], kid: string): JsonWebKey | undefined =>
    candidateKeys.find((k) => {
      const candidate = k as JsonWebKey & { kid?: unknown; use?: unknown; alg?: unknown; crv?: unknown };
      return candidate.kid === kid && isCompatibleJwk(candidate, supportedAlg, spec);
    });

  let selectedJwk: JsonWebKey | undefined;
  if (headerKid) {
    selectedJwk = findCompatibleByKid(keys, headerKid);
    if (!selectedJwk) {
      clearOpenAiJwksCache();
      keys = await fetchOpenAiJwks(args.jwksUri, fetchImpl, { forceRefresh: true });
      selectedJwk = findCompatibleByKid(keys, headerKid);
    }
    if (!selectedJwk) {
      throw new OpenAiOAuthValidationError(
        `No se encontró una clave JWKS compatible para kid="${headerKid}".`,
        400,
      );
    }
  } else {
    const compatible = keys.filter((k) =>
      isCompatibleJwk(
        k as JsonWebKey & { use?: unknown; alg?: unknown; crv?: unknown },
        supportedAlg,
        spec,
      ),
    );
    if (compatible.length !== 1) {
      throw new OpenAiOAuthValidationError(
        "El id_token no especifica kid y el JWKS no tiene una única clave compatible.",
        400,
      );
    }
    selectedJwk = compatible[0];
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey("jwk", selectedJwk, spec.importParams, false, ["verify"]);
  } catch {
    throw new OpenAiOAuthValidationError("No se pudo importar la clave pública JWKS de OpenAI.", 400);
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const validSignature = await crypto.subtle.verify(spec.verifyParams, cryptoKey, signature, signingInput);
  if (!validSignature) {
    throw new OpenAiOAuthValidationError("La firma criptográfica del id_token de OpenAI no es válida.", 400);
  }

  const expectedIssuer = (args.expectedIssuer ?? OPENAI_OIDC_ISSUER).trim();
  if (claims.iss !== expectedIssuer) {
    throw new OpenAiOAuthValidationError("El emisor (iss) del id_token de OpenAI no es válido.", 400);
  }

  const expectedClientId = args.expectedClientId.trim();
  if (!expectedClientId) {
    throw new OpenAiOAuthValidationError("Falta el client_id esperado para validar el id_token.", 400);
  }
  const aud = claims.aud;
  if (typeof aud === "string") {
    if (aud !== expectedClientId) {
      throw new OpenAiOAuthValidationError(
        "La audiencia (aud) del id_token de OpenAI no coincide con el client_id.",
        400,
      );
    }
  } else if (Array.isArray(aud)) {
    if (!aud.includes(expectedClientId)) {
      throw new OpenAiOAuthValidationError(
        "La audiencia (aud) del id_token de OpenAI no incluye el client_id.",
        400,
      );
    }
    if (aud.length > 1 && claims.azp !== expectedClientId) {
      throw new OpenAiOAuthValidationError(
        "El claim azp del id_token de OpenAI no coincide con el client_id.",
        400,
      );
    }
  } else {
    throw new OpenAiOAuthValidationError("Falta la audiencia (aud) en el id_token de OpenAI.", 400);
  }

  const nowMs = args.nowMs ?? Date.now();
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= nowMs - CLOCK_SKEW_MS) {
    throw new OpenAiOAuthValidationError("El id_token de OpenAI ha caducado.", 400);
  }
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf * 1000 > nowMs + CLOCK_SKEW_MS) {
      throw new OpenAiOAuthValidationError("El id_token de OpenAI todavía no es válido (nbf).", 400);
    }
  }
  if (claims.iat !== undefined) {
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat * 1000 > nowMs + MAX_FUTURE_IAT_MS) {
      throw new OpenAiOAuthValidationError("La marca temporal iat del id_token de OpenAI no es válida.", 400);
    }
  }
  if (typeof claims.sub !== "string" || !claims.sub.trim()) {
    throw new OpenAiOAuthValidationError("El id_token de OpenAI no contiene un identificador sub válido.", 400);
  }

  const expectedNonce = (args.expectedNonce ?? "").trim();
  if (expectedNonce && claims.nonce !== expectedNonce) {
    throw new OpenAiOAuthValidationError("El nonce del id_token de OpenAI no coincide con la sesión iniciada.", 400);
  }

  return claims;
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
    callbackClientId?: string | null;
    clientSecret?: string | null;
    expectedNonce?: string | null;
    jwksUri?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<OpenAiOAuthCredential> {
  const requestedClientId = (args.clientId ?? "").trim();
  const callbackClientId = (args.callbackClientId ?? "").trim();
  if (!requestedClientId) {
    throw new OpenAiOAuthValidationError("Falta el client_id de la sesión OAuth.", 400);
  }
  if (callbackClientId === OPENAI_OAUTH_DYNAMIC_CLIENT_ID) {
    throw new OpenAiOAuthValidationError(
      "El callback OAuth no devolvió un client_id emitido válido.",
      400,
    );
  }
  if (
    requestedClientId !== OPENAI_OAUTH_DYNAMIC_CLIENT_ID &&
    callbackClientId &&
    callbackClientId !== requestedClientId
  ) {
    throw new OpenAiOAuthValidationError(
      "El client_id del callback OAuth no coincide con la aplicación registrada.",
      400,
    );
  }

  const tokenRequestClientId = callbackClientId || requestedClientId;
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    client_id: tokenRequestClientId,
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
  const responseClientId = typeof data.client_id === "string" ? data.client_id.trim() : "";
  if (requestedClientId !== OPENAI_OAUTH_DYNAMIC_CLIENT_ID) {
    if (responseClientId && responseClientId !== requestedClientId) {
      throw new OpenAiOAuthValidationError(
        "El client_id devuelto por OpenAI no coincide con la aplicación registrada.",
        400,
      );
    }
  } else if (callbackClientId && responseClientId && callbackClientId !== responseClientId) {
    throw new OpenAiOAuthValidationError(
      "El client_id devuelto por OpenAI no coincide con el recibido en el callback.",
      400,
    );
  }
  const issuedClientId =
    requestedClientId === OPENAI_OAUTH_DYNAMIC_CLIENT_ID
      ? callbackClientId || responseClientId
      : requestedClientId;
  if (!issuedClientId || issuedClientId === OPENAI_OAUTH_DYNAMIC_CLIENT_ID) {
    throw new OpenAiOAuthValidationError(
      "OpenAI no emitió un client_id válido para completar el registro dinámico.",
      400,
    );
  }
  if (typeof data.id_token !== "string" || !data.id_token.trim()) {
    throw new OpenAiOAuthValidationError("OpenAI no devolvió un id_token OIDC verificable.", 400);
  }
  const rawIdToken = data.id_token.trim();
  const claims = await verifyOpenAiIdToken(
    {
      idToken: rawIdToken,
      expectedNonce: args.expectedNonce,
      expectedClientId: issuedClientId,
      jwksUri: args.jwksUri,
    },
    fetchImpl,
  );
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
    id_token: rawIdToken,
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
  if (!args.credential.client_id || args.credential.client_id === OPENAI_OAUTH_DYNAMIC_CLIENT_ID) {
    throw new OpenAiOAuthValidationError(
      "La sesión OAuth de ChatGPT no dispone de un client_id válido. Vuelve a conectar tu cuenta.",
      400,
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
  args: {
    token: string;
    clientId: string;
    clientSecret?: string | null;
    tokenTypeHint?: "refresh_token" | "access_token";
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!args.token || !args.clientId) return;
  const params = new URLSearchParams({
    token: args.token,
    client_id: args.clientId,
    token_type_hint: args.tokenTypeHint ?? "refresh_token",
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
