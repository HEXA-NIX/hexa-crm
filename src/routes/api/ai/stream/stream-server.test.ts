import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPostgresApi } = vi.hoisted(() => ({
  mockPostgresApi: {
    session_me: vi.fn(),
    get_settings: vi.fn(),
    dashboard_stats: vi.fn(),
    list_products: vi.fn(),
    list_sales: vi.fn(),
    get_user_openai_oauth_state: vi.fn(),
    list_plugin_tools: vi.fn(),
    call_plugin_tool: vi.fn(),
  },
}));

vi.mock("$app/env/private", () => ({
  OPENAI_OAUTH_PUBLIC_ENABLED: "",
}));

vi.mock("$lib/api/postgres-db", () => ({
  postgresApi: mockPostgresApi,
}));

import { POST } from "./+server";

describe("POST /api/ai/stream (Ollama Request.signal & ReadableStream lifecycle)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockPostgresApi.session_me.mockResolvedValue({ id: 1, username: "admin", role: "admin" });
    mockPostgresApi.get_settings.mockResolvedValue({
      shop_name: "Hexa Test",
      ai_provider: "ollama",
      ollama_url: "http://127.0.0.1:11434",
      ollama_model: "qwen3.5:4b",
      openai_oauth_client_id: "",
    });
    mockPostgresApi.dashboard_stats.mockResolvedValue({
      sales_today_cents: 0,
      sales_today_count: 0,
      sales_yesterday_cents: 0,
      sales_month_cents: 0,
      sales_month_count: 0,
      cash_balance_cents: 0,
      vat_month_cents: 0,
      low_stock: [],
      recent_sales: [],
    });
    mockPostgresApi.list_products.mockResolvedValue([]);
    mockPostgresApi.list_sales.mockResolvedValue([]);
    mockPostgresApi.get_user_openai_oauth_state.mockResolvedValue({
      connected: false,
      access_token: "",
      has_direct_plan_scope: true,
      error: null,
    });
    mockPostgresApi.list_plugin_tools.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  it("propagates request.signal to both Ollama tool planner and streaming fetches and returns 499 on abort", async () => {
    mockPostgresApi.list_plugin_tools.mockResolvedValue([
      {
        name: "list_invoices",
        description: "Lista facturas de Stripe",
        inputSchema: { type: "object", properties: {} },
      },
    ]);
    mockPostgresApi.call_plugin_tool.mockResolvedValue({ result: { ok: true } });

    const seenSignals: Array<AbortSignal | undefined> = [];
    const controller = new AbortController();

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
      seenSignals.push(init?.signal ?? undefined);
      if (body.stream === false) {
        return new Response(
          JSON.stringify({
            message: {
              tool_calls: [{ function: { name: "list_invoices", arguments: {} } }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const request = new Request("http://127.0.0.1:4173/api/ai/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sess-token",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "Lista facturas" }] }),
      signal: controller.signal,
    });

    const responsePromise = POST({
      request,
      url: new URL("http://127.0.0.1:4173/api/ai/stream"),
    } as Parameters<typeof POST>[0]);

    await new Promise((r) => setTimeout(r, 20));
    controller.abort();

    const response = await responsePromise;
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[0]).toBeDefined();
    expect(seenSignals[1]).toBeDefined();
    expect(seenSignals[1]?.aborted).toBe(true);
    expect(response.status).toBe(499);
  });

  it("propagates stream errors cleanly without throwing ReadableStream double-close TypeError", async () => {
    const encoder = new TextEncoder();
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "Hola" } })}\n`));
      },
      pull() {
        throw new Error("upstream socket reset");
      },
    });

    globalThis.fetch = vi.fn(async () => {
      return new Response(brokenStream, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    }) as unknown as typeof fetch;

    const request = new Request("http://127.0.0.1:4173/api/ai/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sess-token",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hola" }] }),
    });

    const response = await POST({
      request,
      url: new URL("http://127.0.0.1:4173/api/ai/stream"),
    } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);

    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    let caught: unknown = null;
    try {
      await reader.read();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("upstream socket reset");
    expect((caught as Error).message).not.toContain("already been errored");
  });
});
