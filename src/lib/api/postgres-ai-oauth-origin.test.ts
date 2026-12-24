import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENAI_OAUTH_PUBLIC_PAUSED_MSG } from "$lib/ai/openai-oauth";

vi.mock("postgres", () => {
  const sqlTag = vi.fn(async () => [
    {
      id: 1,
      username: "admin",
      display_name: "Admin",
      phone: "",
      avatar_data_url: "",
      role: "admin",
      active: true,
      created_at: new Date("2026-01-01T00:00:00Z"),
      must_change_password: false,
      temp_password_issued_at: null,
      is_master: true,
    },
  ]);
  return {
    default: vi.fn(() => sqlTag),
  };
});

import { postgresApi } from "./postgres-db";

describe("postgresApi OAuth public pause origin parity", () => {
  const originalPublicAppUrl = process.env.HEXA_PUBLIC_APP_URL;
  const originalPublicEnabled = process.env.OPENAI_OAUTH_PUBLIC_ENABLED;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    delete process.env.HEXA_PUBLIC_APP_URL;
    delete process.env.OPENAI_OAUTH_PUBLIC_ENABLED;
    delete process.env.OPENAI_API_KEY;

    vi.spyOn(postgresApi, "get_settings").mockResolvedValue({
      shop_name: "Hexa Test",
      ai_provider: "openai_oauth",
      openai_oauth_client_id: "oaiapp_test",
      openai_base_url: "https://api.openai.com/v1",
      openai_model: "gpt-5.4-mini",
      ollama_url: "",
      ollama_model: "",
    } as never);
    vi.spyOn(postgresApi, "get_user_openai_oauth_state").mockResolvedValue({
      connected: true,
      access_token: "oauth-token-123",
      account_email: "admin@example.com",
      has_direct_plan_scope: true,
      client_id: "oaiapp_test",
      error: null,
    } as never);
    vi.spyOn(postgresApi, "dashboard_stats").mockResolvedValue({
      sales_today_cents: 0,
      sales_today_count: 0,
      sales_yesterday_cents: 0,
      sales_month_cents: 0,
      sales_month_count: 0,
      cash_balance_cents: 0,
      vat_month_cents: 0,
      low_stock: [],
      recent_sales: [],
    } as never);
    vi.spyOn(postgresApi, "list_products").mockResolvedValue([]);
    vi.spyOn(postgresApi, "list_sales").mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    if (originalPublicAppUrl === undefined) delete process.env.HEXA_PUBLIC_APP_URL;
    else process.env.HEXA_PUBLIC_APP_URL = originalPublicAppUrl;
    if (originalPublicEnabled === undefined) delete process.env.OPENAI_OAUTH_PUBLIC_ENABLED;
    else process.env.OPENAI_OAUTH_PUBLIC_ENABLED = originalPublicEnabled;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
  });

  it("pauses OAuth in ai_chat and ollama_health on public HTTPS requestOrigin even when HEXA_PUBLIC_APP_URL is unset", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("outbound OAuth fetch must not execute when public origin is paused");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const health = await postgresApi.ollama_health("sess-token", "https://crm.nix-0.com");
    expect(health.ok).toBe(false);
    expect(health.error).toBe(OPENAI_OAUTH_PUBLIC_PAUSED_MSG);

    const chat = await postgresApi.ai_chat(
      [{ role: "user", content: "Hola" }],
      "sess-token",
      "https://crm.nix-0.com",
    );
    expect(chat.offline).toBe(true);
    expect(chat.reply).toBe(OPENAI_OAUTH_PUBLIC_PAUSED_MSG);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows OAuth in ai_chat and ollama_health on loopback 127.0.0.1 even if HEXA_PUBLIC_APP_URL is set to a public domain", async () => {
    process.env.HEXA_PUBLIC_APP_URL = "https://crm.nix-0.com";

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "gpt-5.4-mini" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"Respuesta loopback OAuth"}\n\ndata: {"type":"response.completed"}\n\n',
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        },
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const health = await postgresApi.ollama_health("sess-token", "http://127.0.0.1:4173");
    expect(health.ok).toBe(true);
    expect(health.provider).toBe("openai_oauth");

    const chat = await postgresApi.ai_chat(
      [{ role: "user", content: "Hola" }],
      "sess-token",
      "http://127.0.0.1:4173",
    );
    expect(chat.offline).toBe(false);
    expect(chat.reply).toBe("Respuesta loopback OAuth");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
