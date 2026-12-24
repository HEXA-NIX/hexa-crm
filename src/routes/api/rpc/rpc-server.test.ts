import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SUPPORTED_RPC_COMMANDS } from "../../../../workers/cloudflare/src/index";

const {
  mockInitDb,
  mockAssertRpcAccess,
  mockReopenInvoicedBudget,
  mockReanalyzeExpenseDocument,
  mockAiChat,
  mockOllamaHealth,
} = vi.hoisted(() => ({
  mockInitDb: vi.fn(),
  mockAssertRpcAccess: vi.fn(),
  mockReopenInvoicedBudget: vi.fn(),
  mockReanalyzeExpenseDocument: vi.fn(),
  mockAiChat: vi.fn(),
  mockOllamaHealth: vi.fn(),
}));

vi.mock("$lib/api/postgres-db", () => ({
  initDb: mockInitDb,
  postgresApi: {
    assert_rpc_access: mockAssertRpcAccess,
    reopen_invoiced_budget: mockReopenInvoicedBudget,
    reanalyze_expense_document: mockReanalyzeExpenseDocument,
    ai_chat: mockAiChat,
    ollama_health: mockOllamaHealth,
  },
}));

import { POST } from "./+server";

describe("POST /api/rpc", () => {
  it("returns structured 503 JSON when PostgreSQL initialization fails with ECONNREFUSED", async () => {
    mockInitDb.mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }));

    const request = new Request("http://localhost/api/rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd: "public_meta" }),
    });

    const response = await POST({ request } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toContain("No hay conexión a PostgreSQL");
  });

  it("dispatches reopen_invoiced_budget to postgresApi", async () => {
    mockInitDb.mockResolvedValueOnce(undefined);
    mockAssertRpcAccess.mockResolvedValueOnce(undefined);
    mockReopenInvoicedBudget.mockResolvedValueOnce({ id: 42, status: "sent" });

    const request = new Request("http://localhost/api/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ cmd: "reopen_invoiced_budget", args: { id: 42 } }),
    });

    const response = await POST({ request } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);
    expect(mockReopenInvoicedBudget).toHaveBeenCalledWith(42, "test-token");
    const body = (await response.json()) as { error?: string };
    expect(body).toEqual({ id: 42, status: "sent" });
  });

  it("dispatches reanalyze_expense_document to postgresApi", async () => {
    mockInitDb.mockResolvedValueOnce(undefined);
    mockAssertRpcAccess.mockResolvedValueOnce(undefined);
    mockReanalyzeExpenseDocument.mockResolvedValueOnce({ id: 9, title: "Factura OCR" });

    const request = new Request("http://localhost/api/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ cmd: "reanalyze_expense_document", args: { id: 9 } }),
    });

    const response = await POST({ request } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);
    expect(mockReanalyzeExpenseDocument).toHaveBeenCalledWith(9, "test-token");
    expect(await response.json()).toEqual({ id: 9, title: "Factura OCR" });
  });

  it("forwards request origin to postgresApi.ai_chat and ollama_health", async () => {
    mockInitDb.mockResolvedValue(undefined);
    mockAssertRpcAccess.mockResolvedValue(undefined);
    mockAiChat.mockResolvedValueOnce({ reply: "ok", model: "gpt-5.4-mini", offline: false });
    mockOllamaHealth.mockResolvedValueOnce({ ok: false, models: [], provider: "openai_oauth", configured: false });

    const chatRequest = new Request("https://crm.nix-0.com/api/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ cmd: "ai_chat", args: { messages: [{ role: "user", content: "Hola" }] } }),
    });
    const chatResponse = await POST({ request: chatRequest } as Parameters<typeof POST>[0]);
    expect(chatResponse.status).toBe(200);
    expect(mockAiChat).toHaveBeenCalledWith(
      [{ role: "user", content: "Hola" }],
      "test-token",
      "https://crm.nix-0.com",
    );

    const healthRequest = new Request("http://127.0.0.1:4173/api/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ cmd: "ollama_health", args: {} }),
    });
    const healthResponse = await POST({
      request: healthRequest,
      url: new URL("http://127.0.0.1:4173/api/rpc"),
    } as Parameters<typeof POST>[0]);
    expect(healthResponse.status).toBe(200);
    expect(mockOllamaHealth).toHaveBeenCalledWith("test-token", "http://127.0.0.1:4173");
  });

  it("covers every RPC command called by client.ts and has 100% parity with Cloudflare Worker SUPPORTED_RPC_COMMANDS", () => {
    const rootDir = process.cwd();
    const serverSrc = readFileSync(path.join(rootDir, "src/routes/api/rpc/+server.ts"), "utf8");
    const clientSrc = readFileSync(path.join(rootDir, "src/lib/api/client.ts"), "utf8");

    const serverCommands = [...serverSrc.matchAll(/case\s+"([^"]+)":/g)].map((m) => m[1]);
    const serverSet = new Set(serverCommands);
    const clientCommands = [...new Set([...clientSrc.matchAll(/call(?:<[^>]+>)?\(\s*"([^"]+)"/g)].map((m) => m[1]))];

    expect(serverCommands.length).toBe(111);
    expect(serverSet.size).toBe(111);
    expect(clientCommands).toContain("reanalyze_expense_document");

    const missingInServer = clientCommands.filter((cmd) => !serverSet.has(cmd));
    expect(missingInServer).toEqual([]);

    const missingInCloudflare = serverCommands.filter((cmd) => !SUPPORTED_RPC_COMMANDS.has(cmd));
    expect(missingInCloudflare).toEqual([]);
    expect(SUPPORTED_RPC_COMMANDS.size).toBe(serverSet.size);
  });
});
