import { describe, expect, it } from "vitest";
import { remoteOperatorApi, remoteOperatorLogin } from "./remote-operator";

const config = { endpoint: "https://crm.example/", tenantCode: "MEIGA" };

describe("remote operator adapter", () => {
  it("logs an operator into its configured tenant", async () => {
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("https://crm.example/api/v1/operator/login");
      expect(JSON.parse(String(init?.body))).toMatchObject({ tenant_code: "MEIGA", username: "operador" });
      return new Response(JSON.stringify({ token: "token", operator: { username: "operador", display_name: "Operador", role: "admin" }, expires_at: "2026-01-01" }));
    };
    await expect(remoteOperatorLogin(config, "operador", "clave", fetchImpl as typeof fetch)).resolves.toMatchObject({ token: "token", user: { username: "operador" } });
  });

  it("reads remote inventory with the operator bearer token and auto-paginates across cursor pages", async () => {
    const seenUrls: string[] = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      seenUrls.push(urlStr);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
      const url = new URL(urlStr);
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return new Response(
          JSON.stringify({
            data: [{ id: 1, sku: "A", name: "Producto 1", description: "", category: "", stock: 1, min_stock: 0, cost_cents: 0, price_cents: 100, vat_rate: 21, active: true, created_at: "", updated_at: "" }],
            next_cursor: "page2",
            has_more: true,
          }),
        );
      }
      expect(cursor).toBe("page2");
      return new Response(
        JSON.stringify({
          data: [{ id: 2, sku: "B", name: "Producto 2", description: "", category: "", stock: 2, min_stock: 0, cost_cents: 0, price_cents: 200, vat_rate: 21, active: true, created_at: "", updated_at: "" }],
          next_cursor: null,
          has_more: false,
        }),
      );
    };
    const items = await remoteOperatorApi.products(config, "token", fetchImpl as typeof fetch);
    expect(items.map((p) => p.id)).toEqual([1, 2]);
    expect(seenUrls).toEqual([
      "https://crm.example/api/v1/operator/products?limit=100",
      "https://crm.example/api/v1/operator/products?limit=100&cursor=page2",
    ]);
  });

  it("does not mask a central network failure as a local write", async () => {
    const fetchImpl = async () => { throw new TypeError("network down"); };
    await expect(remoteOperatorApi.saveCustomer(config, "token", { name: "Meiga" }, fetchImpl as typeof fetch)).rejects.toThrow("network down");
  });
});
