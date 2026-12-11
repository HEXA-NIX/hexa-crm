import { describe, expect, it, vi } from "vitest";

const { mockInitDb, mockAssertRpcAccess, mockReopenInvoicedBudget } = vi.hoisted(() => ({
  mockInitDb: vi.fn(),
  mockAssertRpcAccess: vi.fn(),
  mockReopenInvoicedBudget: vi.fn(),
}));

vi.mock("$lib/api/postgres-db", () => ({
  initDb: mockInitDb,
  postgresApi: {
    assert_rpc_access: mockAssertRpcAccess,
    reopen_invoiced_budget: mockReopenInvoicedBudget,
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
    const body = await response.json();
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
    const body = await response.json();
    expect(body).toEqual({ id: 42, status: "sent" });
  });
});
