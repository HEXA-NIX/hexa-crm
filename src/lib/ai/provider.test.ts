import { describe, expect, it } from "vitest";
import { OPENAI_OAUTH_PUBLIC_PAUSED_MSG } from "./openai-oauth";
import {
  checkAiHealth,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  normalizeAiProvider,
  OPENAI_OAUTH_MISSING_DIRECT_SCOPE_MSG,
  runAiChat,
  sanitizeAiBaseUrl,
  resolveAiTarget,
  streamAiChat,
} from "./provider";

function sseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of events) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("AI provider shared module (OpenAI + Ollama)", () => {
  it("normalizes provider choices with safe auto fallback", () => {
    expect(normalizeAiProvider("openai")).toBe("openai");
    expect(normalizeAiProvider(" OLLAMA ")).toBe("ollama");
    expect(normalizeAiProvider("auto")).toBe("auto");
    expect(normalizeAiProvider("invalid")).toBe("auto");
    expect(normalizeAiProvider(null)).toBe("auto");
  });

  it("validates and normalizes AI base URLs while blocking insecure or metadata hosts", () => {
    expect(sanitizeAiBaseUrl("https://api.openai.com/v1/", DEFAULT_OPENAI_BASE_URL)).toBe(
      "https://api.openai.com/v1",
    );
    expect(sanitizeAiBaseUrl("http://127.0.0.1:11434/", "", { allowHttp: true })).toBe(
      "http://127.0.0.1:11434",
    );
    expect(sanitizeAiBaseUrl("http://localhost:8080/v1", DEFAULT_OPENAI_BASE_URL)).toBe(
      "http://localhost:8080/v1",
    );
    expect(() => sanitizeAiBaseUrl("file:///etc/passwd", DEFAULT_OPENAI_BASE_URL)).toThrow();
    expect(() =>
      sanitizeAiBaseUrl("http://169.254.169.254/latest/meta-data", DEFAULT_OPENAI_BASE_URL),
    ).toThrow();
    expect(() =>
      sanitizeAiBaseUrl("http://openai-proxy.example.com/v1", DEFAULT_OPENAI_BASE_URL),
    ).toThrow(/HTTPS/);
    expect(() =>
      sanitizeAiBaseUrl("https://user:pass@api.openai.com/v1", DEFAULT_OPENAI_BASE_URL),
    ).toThrow();
  });

  it("resolves auto / openai / ollama / unconfigured targets properly", () => {
    expect(resolveAiTarget({})).toMatchObject({
      provider: "unconfigured",
      configured: false,
      openaiKeyConfigured: false,
    });

    expect(resolveAiTarget({ aiProvider: "auto", openaiApiKey: "sk-test" })).toMatchObject({
      provider: "openai",
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      model: DEFAULT_OPENAI_MODEL,
      configured: true,
      openaiKeyConfigured: true,
    });

    expect(
      resolveAiTarget({ aiProvider: "auto", ollamaUrl: "http://127.0.0.1:11434" }),
    ).toMatchObject({
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      configured: true,
      openaiKeyConfigured: false,
    });

    expect(
      resolveAiTarget({
        aiProvider: "ollama",
        openaiApiKey: "sk-test",
        ollamaUrl: "http://127.0.0.1:11434",
      }),
    ).toMatchObject({
      provider: "ollama",
      configured: true,
      openaiKeyConfigured: true,
    });
  });

  it("checks OpenAI health, filters non-chat models, and surfaces clear auth/key errors", async () => {
    const missingKey = await checkAiHealth({ aiProvider: "openai" });
    expect(missingKey.ok).toBe(false);
    expect(missingKey.provider).toBe("openai");
    expect(missingKey.openai_key_configured).toBe(false);
    expect(missingKey.error).toContain("OPENAI_API_KEY");

    const okFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.openai.com/v1/models");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer sk-valid");
      return Response.json({
        data: [
          { id: "text-embedding-3-small" },
          { id: "whisper-1" },
          { id: "gpt-4o-mini" },
          { id: "gpt-5.4-mini" },
          { id: "gpt-6.2-sol" },
          { id: "gpt-4.1-mini" },
        ],
      });
    };
    const healthy = await checkAiHealth(
      { aiProvider: "openai", openaiApiKey: "sk-valid", openaiModel: "gpt-5.4-mini" },
      okFetch as typeof fetch,
    );
    expect(healthy.ok).toBe(true);
    expect(healthy.provider).toBe("openai");
    expect(healthy.openai_key_configured).toBe(true);
    expect(healthy.models).toEqual(["gpt-6.2-sol", "gpt-5.4-mini", "gpt-4.1-mini", "gpt-4o-mini"]);

    const badKeyFetch = async () => new Response("Unauthorized", { status: 401 });
    const badKey = await checkAiHealth(
      { aiProvider: "openai", openaiApiKey: "sk-bad" },
      badKeyFetch as typeof fetch,
    );
    expect(badKey.ok).toBe(false);
    expect(badKey.error).toContain("OPENAI_API_KEY inválida");

    const ollamaFetch = async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("http://127.0.0.1:11434/api/tags");
      return Response.json({ models: [{ name: "qwen3.5:4b" }] });
    };
    const ollamaHealthy = await checkAiHealth(
      { aiProvider: "ollama", ollamaUrl: "http://127.0.0.1:11434" },
      ollamaFetch as typeof fetch,
    );
    expect(ollamaHealthy).toMatchObject({
      ok: true,
      provider: "ollama",
      models: ["qwen3.5:4b"],
    });
  });

  it("calls OpenAI chat completions with max_completion_tokens (no temperature) and handles billing errors", async () => {
    let capturedBody: Record<string, unknown> = {};
    const okChatFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        model: "gpt-5.4-mini",
        choices: [{ message: { content: "Ventas de hoy: 150,00 €" } }],
      });
    };

    const reply = await runAiChat(
      { aiProvider: "openai", openaiApiKey: "sk-valid", openaiModel: "gpt-5.4-mini" },
      "Sistema CRM",
      [{ role: "user", content: "¿Cuánto hemos vendido?" }],
      okChatFetch as typeof fetch,
    );

    expect(capturedBody.model).toBe("gpt-5.4-mini");
    expect(capturedBody.max_completion_tokens).toBe(1024);
    expect(capturedBody).not.toHaveProperty("temperature");
    expect(capturedBody).not.toHaveProperty("max_tokens");
    expect(reply).toEqual({
      reply: "Ventas de hoy: 150,00 €",
      model: "gpt-5.4-mini",
      offline: false,
    });

    const quotaFetch = async () =>
      new Response(
        JSON.stringify({
          error: { code: "insufficient_quota", message: "You exceeded your current quota" },
        }),
        { status: 429 },
      );
    const quotaReply = await runAiChat(
      { aiProvider: "openai", openaiApiKey: "sk-valid" },
      "Sistema",
      [{ role: "user", content: "Hola" }],
      quotaFetch as typeof fetch,
    );
    expect(quotaReply.offline).toBe(true);
    expect(quotaReply.reply).toContain("ChatGPT Pro/Business");
  });

  it("streams OpenAI SSE and Ollama NDJSON into normalized Uint8Array SSE chunks and returns 503 unconfigured", async () => {
    const unconfigured = await streamAiChat({}, "Sistema", [{ role: "user", content: "Hola" }]);
    expect(unconfigured.status).toBe(503);

    const openAiFetch = async () =>
      new Response(
        sseStream([
          'data: {"choices":[{"delta":{"content":"Hola "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"tienda"}}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    const openAiRes = await streamAiChat(
      { aiProvider: "openai", openaiApiKey: "sk-valid" },
      "Sistema",
      [{ role: "user", content: "Hola" }],
      openAiFetch as typeof fetch,
    );
    expect(openAiRes.status).toBe(200);
    expect(openAiRes.headers.get("Content-Type")).toContain("text/event-stream");
    const openAiText = await openAiRes.text();
    expect(openAiText).toContain('data: {"content":"Hola ","thinking":""}');
    expect(openAiText).toContain('data: {"content":"tienda","thinking":""}');

    const ollamaFetch = async () =>
      new Response(
        sseStream([
          '{"message":{"content":"Caja ","thinking":"razonando"}}\n',
          '{"message":{"content":"al día"}}\n',
        ]),
        { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
      );
    const ollamaRes = await streamAiChat(
      { aiProvider: "ollama", ollamaUrl: "http://127.0.0.1:11434" },
      "Sistema",
      [{ role: "user", content: "Caja" }],
      ollamaFetch as typeof fetch,
    );
    expect(ollamaRes.status).toBe(200);
    const ollamaText = await ollamaRes.text();
    expect(ollamaText).toContain('data: {"content":"Caja ","thinking":"razonando"}');
    expect(ollamaText).toContain('data: {"content":"al día","thinking":""}');
  });

  it("supports openai_oauth SIWC /models (slug+visibility) and /v1/responses streaming + usage caps", async () => {
    const siwcModelsFetch = async () =>
      Response.json({
        models: [
          { slug: "gpt-5.4-mini", visibility: "list" },
          { slug: "internal-hidden", visibility: "hide" },
          { slug: "gpt-4o-mini", visibility: "list" },
        ],
      });
    const oauthHealth = await checkAiHealth(
      {
        aiProvider: "auto",
        openaiOAuthAccessToken: "oauth-token-1",
        openaiOAuthEmail: "owner@tienda.es",
        openaiModel: "gpt-5.4-mini",
      },
      siwcModelsFetch as typeof fetch,
    );
    expect(oauthHealth).toMatchObject({
      ok: true,
      provider: "openai_oauth",
      openai_oauth_connected: true,
      openai_oauth_email: "owner@tienda.es",
      models: ["gpt-5.4-mini", "gpt-4o-mini"],
    });

    let capturedBody: Record<string, unknown> = {};
    const responsesFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.openai.com/v1/responses");
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        sseStream([
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Caja "}\n\n',
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"cuadrada."}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5.4-mini"}}\n\n',
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    };

    const oauthStream = await streamAiChat(
      { aiProvider: "openai_oauth", openaiOAuthAccessToken: "oauth-token-1" },
      "Eres Lucía",
      [{ role: "user", content: "Resumen" }],
      responsesFetch as typeof fetch,
    );
    expect(capturedBody).toMatchObject({
      model: "gpt-5.4-mini",
      instructions: "Eres Lucía",
      store: false,
      stream: true,
    });
    const sseText = await oauthStream.text();
    expect(sseText).toContain('data: {"content":"Caja ","thinking":""}');
    expect(sseText).toContain('data: {"content":"cuadrada.","thinking":""}');

    const oauthChat = await runAiChat(
      { aiProvider: "openai_oauth", openaiOAuthAccessToken: "oauth-token-1" },
      "Eres Lucía",
      [{ role: "user", content: "Resumen" }],
      responsesFetch as typeof fetch,
    );
    expect(oauthChat).toEqual({
      reply: "Caja cuadrada.",
      model: "gpt-5.4-mini",
      offline: false,
    });

    const capFetch = async () =>
      new Response(
        JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }),
        { status: 429 },
      );
    const capRes = await streamAiChat(
      { aiProvider: "openai_oauth", openaiOAuthAccessToken: "oauth-token-1" },
      "Eres Lucía",
      [{ role: "user", content: "Hola" }],
      capFetch as typeof fetch,
    );
    expect(capRes.status).toBe(502);
    expect(((await capRes.json()) as { error: string }).error).toContain("límite semanal");
  });

  it("blocks OAuth inference when chatgpt.tokens.use.direct scope is missing and falls back in auto mode", async () => {
    const failIfCalled = async () => {
      throw new Error("fetch must not be called with missing direct plan scope");
    };

    const blockedChat = await runAiChat(
      {
        aiProvider: "openai_oauth",
        openaiOAuthAccessToken: "oauth-token-no-scope",
        openaiOAuthConnected: true,
        openaiOAuthHasDirectPlanScope: false,
      },
      "Eres Lucía",
      [{ role: "user", content: "Hola" }],
      failIfCalled as typeof fetch,
    );
    expect(blockedChat.offline).toBe(true);
    expect(blockedChat.reply).toBe(OPENAI_OAUTH_MISSING_DIRECT_SCOPE_MSG);

    const blockedStream = await streamAiChat(
      {
        aiProvider: "openai_oauth",
        openaiOAuthAccessToken: "oauth-token-no-scope",
        openaiOAuthConnected: true,
        openaiOAuthHasDirectPlanScope: false,
      },
      "Eres Lucía",
      [{ role: "user", content: "Hola" }],
      failIfCalled as typeof fetch,
    );
    expect(blockedStream.status).toBe(503);
    expect(((await blockedStream.json()) as { error: string }).error).toBe(
      OPENAI_OAUTH_MISSING_DIRECT_SCOPE_MSG,
    );

    const autoApiKey = resolveAiTarget({
      aiProvider: "auto",
      openaiOAuthAccessToken: "oauth-token-no-scope",
      openaiOAuthConnected: true,
      openaiOAuthHasDirectPlanScope: false,
      openaiApiKey: "sk-fallback",
    });
    expect(autoApiKey.provider).toBe("openai");
    expect(autoApiKey.configured).toBe(true);

    const autoOllama = resolveAiTarget({
      aiProvider: "auto",
      openaiOAuthAccessToken: "oauth-token-no-scope",
      openaiOAuthConnected: true,
      openaiOAuthHasDirectPlanScope: false,
      ollamaUrl: "http://127.0.0.1:11434",
    });
    expect(autoOllama.provider).toBe("ollama");
    expect(autoOllama.configured).toBe(true);

    const autoNone = resolveAiTarget({
      aiProvider: "auto",
      openaiOAuthAccessToken: "oauth-token-no-scope",
      openaiOAuthConnected: true,
      openaiOAuthHasDirectPlanScope: false,
    });
    expect(autoNone.provider).toBe("openai_oauth");
    expect(autoNone.configured).toBe(false);
    if (autoNone.provider === "openai_oauth") {
      expect(autoNone.openaiOAuthError).toBe(OPENAI_OAUTH_MISSING_DIRECT_SCOPE_MSG);
    }
  });

  it("blocks OAuth inference when public SIWC is paused while preserving API key and Ollama fallbacks", async () => {
    const failIfCalled = async () => {
      throw new Error("fetch must not be called when public OAuth is paused");
    };

    const pausedChat = await runAiChat(
      {
        aiProvider: "openai_oauth",
        openaiOAuthAccessToken: "oauth-token-1",
        openaiOAuthConnected: true,
        openaiOAuthPublicPaused: true,
      },
      "Eres Lucía",
      [{ role: "user", content: "Hola" }],
      failIfCalled as typeof fetch,
    );
    expect(pausedChat.offline).toBe(true);
    expect(pausedChat.reply).toBe(OPENAI_OAUTH_PUBLIC_PAUSED_MSG);

    const pausedStream = await streamAiChat(
      {
        aiProvider: "auto",
        openaiOAuthAccessToken: "oauth-token-1",
        openaiOAuthConnected: true,
        openaiOAuthPublicPaused: true,
      },
      "Eres Lucía",
      [{ role: "user", content: "Hola" }],
      failIfCalled as typeof fetch,
    );
    expect(pausedStream.status).toBe(503);
    expect(((await pausedStream.json()) as { error: string }).error).toBe(
      OPENAI_OAUTH_PUBLIC_PAUSED_MSG,
    );

    const fallbackKey = resolveAiTarget({
      aiProvider: "auto",
      openaiOAuthAccessToken: "oauth-token-1",
      openaiOAuthConnected: true,
      openaiOAuthPublicPaused: true,
      openaiApiKey: "sk-fallback",
    });
    expect(fallbackKey.provider).toBe("openai");
    expect(fallbackKey.configured).toBe(true);

    const fallbackOllama = resolveAiTarget({
      aiProvider: "auto",
      openaiOAuthAccessToken: "oauth-token-1",
      openaiOAuthConnected: true,
      openaiOAuthPublicPaused: true,
      ollamaUrl: "http://127.0.0.1:11434",
    });
    expect(fallbackOllama.provider).toBe("ollama");
    expect(fallbackOllama.configured).toBe(true);
  });

  it("propagates external AbortSignal and handles AbortError cleanly in checkAiHealth, runAiChat, and streamAiChat", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const abortableFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      throw new DOMException("Aborted", "AbortError");
    }) as typeof fetch;

    controller.abort();
    const healthRes = await checkAiHealth(
      { aiProvider: "openai", openaiApiKey: "sk-test" },
      abortableFetch,
      { signal: controller.signal },
    );
    expect(seenSignal?.aborted).toBe(true);
    expect(healthRes.ok).toBe(false);
    expect(healthRes.error).toContain("cancelada");

    const chatRes = await runAiChat(
      { aiProvider: "openai", openaiApiKey: "sk-test" },
      "Sistema",
      [{ role: "user", content: "Hola" }],
      abortableFetch,
      { signal: controller.signal },
    );
    expect(chatRes.offline).toBe(true);
    expect(chatRes.reply).toContain("cancelada");

    const streamRes = await streamAiChat(
      { aiProvider: "openai", openaiApiKey: "sk-test" },
      "Sistema",
      [{ role: "user", content: "Hola" }],
      abortableFetch,
      { signal: controller.signal },
    );
    expect(streamRes.status).toBe(499);
  });
});
