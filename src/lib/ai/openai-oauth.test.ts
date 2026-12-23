import { beforeEach, describe, expect, it } from "vitest";
import {
  decryptOAuthPayload,
  encryptOAuthPayload,
  pkceS256Challenge,
} from "./oauth-crypto";
import {
  clearOpenAiJwksCache,
  createOpenAiAuthorization,
  exchangeOpenAiCode,
  hasDirectPlanScope,
  OPENAI_OAUTH_DYNAMIC_CLIENT_ID,
  OPENAI_OAUTH_RESOURCE,
  OPENAI_OIDC_DISCOVERY_URL,
  OPENAI_OIDC_ISSUER,
  OPENAI_OIDC_JWKS_URL,
  refreshOpenAiToken,
  resolveOpenAiOAuthClient,
  revokeOpenAiToken,
  verifyOpenAiIdToken,
} from "./openai-oauth";

function base64UrlEncode(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes).toString("base64url");
}

async function generateRsaSigner(kid = "rsa-key-1") {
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
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
    kid?: string;
    use?: string;
    alg?: string;
  };
  publicJwk.kid = kid;
  publicJwk.use = "sig";
  publicJwk.alg = "RS256";
  return {
    publicJwk,
    async sign(payload: Record<string, unknown>, headerOverride?: Record<string, unknown>) {
      const header = { alg: "RS256", typ: "JWT", kid, ...headerOverride };
      const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          pair.privateKey,
          new TextEncoder().encode(signingInput),
        ),
      );
      return `${signingInput}.${base64UrlEncode(sig)}`;
    },
  };
}

async function generateEcSigner(kid = "ec-key-1") {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
    kid?: string;
    use?: string;
    alg?: string;
  };
  publicJwk.kid = kid;
  publicJwk.use = "sig";
  publicJwk.alg = "ES256";
  return {
    publicJwk,
    async sign(payload: Record<string, unknown>, headerOverride?: Record<string, unknown>) {
      const header = { alg: "ES256", typ: "JWT", kid, ...headerOverride };
      const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          new TextEncoder().encode(signingInput),
        ),
      );
      return `${signingInput}.${base64UrlEncode(sig)}`;
    },
  };
}

function makeJwksFetch(keys: JsonWebKey[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === OPENAI_OIDC_DISCOVERY_URL) {
      return Response.json({ issuer: OPENAI_OIDC_ISSUER, jwks_uri: OPENAI_OIDC_JWKS_URL });
    }
    if (url === OPENAI_OIDC_JWKS_URL) {
      return Response.json({ keys });
    }
    throw new Error(`Unexpected fetch URL in JWKS mock: ${url}`);
  }) as typeof fetch;
}

describe("OpenAI ChatGPT OAuth (PKCE + AES-GCM + OIDC JWKS)", () => {
  beforeEach(() => {
    clearOpenAiJwksCache();
  });

  it("encrypts and decrypts OAuth payloads with AES-256-GCM and rejects missing or wrong keys", async () => {
    const secretPayload = JSON.stringify({ access_token: "at-123", refresh_token: "rt-456" });
    await expect(encryptOAuthPayload(secretPayload, "")).rejects.toThrow(
      /HEXA_MASTER_ENCRYPTION_KEY/,
    );

    const encrypted = await encryptOAuthPayload(secretPayload, "master-secret-key-xyz");
    expect(encrypted.startsWith("v1.")).toBe(true);
    expect(encrypted).not.toContain("rt-456");

    const decrypted = await decryptOAuthPayload(encrypted, "master-secret-key-xyz");
    expect(decrypted).toBe(secretPayload);

    await expect(decryptOAuthPayload(encrypted, "wrong-key")).rejects.toThrow(/descifrar/i);
  });

  it("computes valid base64url SHA-256 PKCE code challenge", async () => {
    const challenge = await pkceS256Challenge("test-verifier-12345");
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await pkceS256Challenge("test-verifier-12345")).toBe(challenge);
  });

  it("resolves dynamic loopback, persisted dynamic, registered HTTPS, and needs_client_id modes", async () => {
    expect(resolveOpenAiOAuthClient(new URL("http://127.0.0.1:1420/api/ai/openai/connect"))).toEqual({
      clientId: OPENAI_OAUTH_DYNAMIC_CLIENT_ID,
      mode: "dynamic",
      redirectUri: "http://127.0.0.1:1420/api/ai/openai/callback",
    });

    expect(resolveOpenAiOAuthClient(new URL("https://crm.nix-0.com/api/ai/openai/connect"))).toEqual({
      clientId: "",
      mode: "needs_client_id",
      redirectUri: "https://crm.nix-0.com/api/ai/openai/callback",
    });

    expect(
      resolveOpenAiOAuthClient(new URL("https://crm.nix-0.com/api/ai/openai/connect"), "oaiapp_live"),
    ).toEqual({
      clientId: "oaiapp_live",
      mode: "registered",
      redirectUri: "https://crm.nix-0.com/api/ai/openai/callback",
    });

    const localAuth = await createOpenAiAuthorization({
      requestUrl: new URL("http://localhost:1420/api/ai/openai/connect"),
    });
    const localParsed = new URL(localAuth.authorization_url);
    expect(localParsed.origin + localParsed.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(localParsed.searchParams.get("client_id")).toBe(OPENAI_OAUTH_DYNAMIC_CLIENT_ID);
    expect(localParsed.searchParams.get("agent_name_hint")).toBe("Hexa CRM");
    expect(localParsed.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(localParsed.searchParams.get("resource")).toBe(OPENAI_OAUTH_RESOURCE);
    expect(localParsed.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
    expect(localParsed.searchParams.get("code_challenge_method")).toBe("S256");

    await expect(
      createOpenAiAuthorization({
        requestUrl: new URL("https://crm.nix-0.com/api/ai/openai/connect"),
      }),
    ).rejects.toThrow(/https:\/\/crm\.nix-0\.com\/api\/ai\/openai\/callback/);

    const registeredAuth = await createOpenAiAuthorization({
      requestUrl: new URL("https://crm.nix-0.com/api/ai/openai/connect"),
      configuredClientId: "oaiapp_prod_123",
    });
    const regParsed = new URL(registeredAuth.authorization_url);
    expect(regParsed.searchParams.get("client_id")).toBe("oaiapp_prod_123");
    expect(regParsed.searchParams.has("agent_name_hint")).toBe(false);
  });

  it("verifies RS256 and ES256 id_tokens and rejects tampered or invalid claims", async () => {
    const rsa = await generateRsaSigner();
    const ec = await generateEcSigner();
    const jwksFetch = makeJwksFetch([rsa.publicJwk, ec.publicJwk]);
    const nowSec = Math.floor(Date.now() / 1000);
    const validPayload = {
      iss: OPENAI_OIDC_ISSUER,
      aud: "oaiapp_prod_123",
      sub: "user_abc",
      email: "david@example.com",
      nonce: "nonce-ok",
      iat: nowSec,
      exp: nowSec + 300,
    };

    const rsToken = await rsa.sign(validPayload);
    const rsClaims = await verifyOpenAiIdToken(
      { idToken: rsToken, expectedClientId: "oaiapp_prod_123", expectedNonce: "nonce-ok" },
      jwksFetch,
    );
    expect(rsClaims.sub).toBe("user_abc");
    expect(rsClaims.email).toBe("david@example.com");

    const esToken = await ec.sign(validPayload);
    const esClaims = await verifyOpenAiIdToken(
      { idToken: esToken, expectedClientId: "oaiapp_prod_123", expectedNonce: "nonce-ok" },
      jwksFetch,
    );
    expect(esClaims.sub).toBe("user_abc");

    // alg: none
    const noneJwt = `${base64UrlEncode(JSON.stringify({ alg: "none" }))}.${base64UrlEncode(JSON.stringify(validPayload))}.sig`;
    await expect(
      verifyOpenAiIdToken({ idToken: noneJwt, expectedClientId: "oaiapp_prod_123" }, jwksFetch),
    ).rejects.toThrow(/no soportado/i);

    // Tampered payload
    const [h, , s] = rsToken.split(".");
    const tampered = `${h}.${base64UrlEncode(JSON.stringify({ ...validPayload, email: "evil@example.com" }))}.${s}`;
    await expect(
      verifyOpenAiIdToken({ idToken: tampered, expectedClientId: "oaiapp_prod_123" }, jwksFetch),
    ).rejects.toThrow(/firma/i);

    // Wrong iss
    const badIss = await rsa.sign({ ...validPayload, iss: "https://evil.example.com" });
    await expect(
      verifyOpenAiIdToken({ idToken: badIss, expectedClientId: "oaiapp_prod_123" }, jwksFetch),
    ).rejects.toThrow(/emisor/i);

    // Wrong aud
    const badAud = await rsa.sign({ ...validPayload, aud: "other_app" });
    await expect(
      verifyOpenAiIdToken({ idToken: badAud, expectedClientId: "oaiapp_prod_123" }, jwksFetch),
    ).rejects.toThrow(/audiencia/i);

    // Expired token
    const expired = await rsa.sign({ ...validPayload, exp: nowSec - 120 });
    await expect(
      verifyOpenAiIdToken({ idToken: expired, expectedClientId: "oaiapp_prod_123" }, jwksFetch),
    ).rejects.toThrow(/caducado/i);

    // Wrong nonce
    await expect(
      verifyOpenAiIdToken(
        { idToken: rsToken, expectedClientId: "oaiapp_prod_123", expectedNonce: "wrong-nonce" },
        jwksFetch,
      ),
    ).rejects.toThrow(/nonce/i);
  });

  it("exchanges authorization code with verified id_token, rejects missing id_token and mismatched client_id, and refreshes tokens", async () => {
    const rsa = await generateRsaSigner("exchange-rsa");
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = await rsa.sign({
      iss: OPENAI_OIDC_ISSUER,
      aud: "oaiapp_issued_789",
      sub: "user_abc",
      email: "david@example.com",
      nonce: "nonce-123",
      iat: nowSec,
      exp: nowSec + 300,
    });

    const exchangeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === OPENAI_OIDC_DISCOVERY_URL) {
        return Response.json({ issuer: OPENAI_OIDC_ISSUER, jwks_uri: OPENAI_OIDC_JWKS_URL });
      }
      if (url === OPENAI_OIDC_JWKS_URL) {
        return Response.json({ keys: [rsa.publicJwk] });
      }
      expect(url).toBe("https://auth.openai.com/api/accounts/oauth/token");
      const params = new URLSearchParams(String(init?.body ?? ""));
      expect(params.get("grant_type")).toBe("authorization_code");
      expect(params.get("code")).toBe("auth-code-1");
      expect(params.get("code_verifier")).toBe("verifier-xyz");
      expect(params.get("resource")).toBe(OPENAI_OAUTH_RESOURCE);
      return Response.json({
        access_token: "at-initial",
        refresh_token: "rt-initial",
        expires_in: 3600,
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        client_id: "oaiapp_issued_789",
        id_token: idToken,
      });
    };

    const cred = await exchangeOpenAiCode(
      {
        code: "auth-code-1",
        redirectUri: "https://crm.nix-0.com/api/ai/openai/callback",
        codeVerifier: "verifier-xyz",
        clientId: OPENAI_OAUTH_DYNAMIC_CLIENT_ID,
        expectedNonce: "nonce-123",
      },
      exchangeFetch as typeof fetch,
    );

    expect(cred.client_id).toBe("oaiapp_issued_789");
    expect(cred.account_email).toBe("david@example.com");
    expect(cred.account_sub).toBe("user_abc");
    expect(hasDirectPlanScope(cred.scope)).toBe(true);

    // Reject missing id_token
    const missingIdTokenFetch = async () =>
      Response.json({
        access_token: "at-initial",
        expires_in: 3600,
        client_id: "oaiapp_prod_123",
      });
    await expect(
      exchangeOpenAiCode(
        {
          code: "auth-code-2",
          redirectUri: "https://crm.nix-0.com/api/ai/openai/callback",
          codeVerifier: "verifier-xyz",
          clientId: "oaiapp_prod_123",
        },
        missingIdTokenFetch as typeof fetch,
      ),
    ).rejects.toThrow(/id_token/i);

    // Reject mismatched client_id for registered app
    const mismatchFetch = async () =>
      Response.json({
        access_token: "at-initial",
        expires_in: 3600,
        client_id: "oaiapp_other",
        id_token: idToken,
      });
    await expect(
      exchangeOpenAiCode(
        {
          code: "auth-code-3",
          redirectUri: "https://crm.nix-0.com/api/ai/openai/callback",
          codeVerifier: "verifier-xyz",
          clientId: "oaiapp_prod_123",
        },
        mismatchFetch as typeof fetch,
      ),
    ).rejects.toThrow(/client_id/i);

    // Valid token returns immediately without fetch
    const stillValid = await refreshOpenAiToken({ credential: cred });
    expect(stillValid.access_token).toBe("at-initial");

    // Expiring token triggers refresh_token grant
    const expiringCred = { ...cred, expires_at: Date.now() - 10_000 };
    const refreshFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      expect(params.get("grant_type")).toBe("refresh_token");
      expect(params.get("refresh_token")).toBe("rt-initial");
      expect(params.get("client_id")).toBe("oaiapp_issued_789");
      return Response.json({
        access_token: "at-refreshed",
        expires_in: 3600,
      });
    };
    const refreshed = await refreshOpenAiToken(
      { credential: expiringCred },
      refreshFetch as typeof fetch,
    );
    expect(refreshed.access_token).toBe("at-refreshed");
    expect(refreshed.refresh_token).toBe("rt-initial");
  });

  it("sends token_type_hint=refresh_token when revoking OAuth tokens", async () => {
    let capturedBody = "";
    const revokeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = String(init?.body ?? "");
      return new Response("", { status: 200 });
    };
    await revokeOpenAiToken(
      { token: "rt-123", clientId: "oaiapp_prod_123" },
      revokeFetch as typeof fetch,
    );
    const params = new URLSearchParams(capturedBody);
    expect(params.get("token")).toBe("rt-123");
    expect(params.get("client_id")).toBe("oaiapp_prod_123");
    expect(params.get("token_type_hint")).toBe("refresh_token");
  });
});
