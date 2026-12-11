import { describe, expect, it } from "vitest";
import {
  decryptOAuthPayload,
  encryptOAuthPayload,
  pkceS256Challenge,
} from "./oauth-crypto";
import {
  createOpenAiAuthorization,
  exchangeOpenAiCode,
  hasDirectPlanScope,
  OPENAI_OAUTH_DYNAMIC_CLIENT_ID,
  OPENAI_OAUTH_RESOURCE,
  refreshOpenAiToken,
  resolveOpenAiOAuthClient,
} from "./openai-oauth";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

describe("OpenAI ChatGPT OAuth (PKCE + AES-GCM + dynamic/registered client)", () => {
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

  it("exchanges authorization code and refreshes expiring OAuth tokens", async () => {
    const idToken = makeJwt({ email: "david@example.com", sub: "user_abc" });
    const exchangeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://auth.openai.com/api/accounts/oauth/token");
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
      },
      exchangeFetch as typeof fetch,
    );

    expect(cred.client_id).toBe("oaiapp_issued_789");
    expect(cred.account_email).toBe("david@example.com");
    expect(cred.account_sub).toBe("user_abc");
    expect(hasDirectPlanScope(cred.scope)).toBe(true);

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
});
