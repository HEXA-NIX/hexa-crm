import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SUPPORTED_RPC_COMMANDS } from "../../../../workers/cloudflare/src/index";

const { mockInitDb, mockAssertRpcAccess, mockReopenInvoicedBudget, mockReanalyzeExpenseDocument } = vi.hoisted(() => ({
  mockInitDb: vi.fn(),
  mockAssertRpcAccess: vi.fn(),
  mockReopenInvoicedBudget: vi.fn(),
  mockReanalyzeExpenseDocument: vi.fn(),
}));

vi.mock("$lib/api/postgres-db", () => ({
  initDb: mockInitDb,
  postgresApi: {
    assert_rpc_access: mockAssertRpcAccess,
    reopen_invoiced_budget: mockReopenInvoicedBudget,
    reanalyze_expense_document: mockReanalyzeExpenseDocument,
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
