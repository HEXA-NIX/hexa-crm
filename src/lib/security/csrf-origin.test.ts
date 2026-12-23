import { describe, expect, it, vi } from "vitest";
import { handle, isSameOriginMutationAllowed, isStatelessApiPath } from "../../hooks.server";

async function runHandle(request: Request, originOverride?: string) {
  const url = new URL(request.url);
  if (originOverride) {
    Object.defineProperty(url, "origin", { value: originOverride });
  }
  const resolve = vi.fn(async () => Response.json({ ok: true }, { status: 200 }));
  const response = await handle({
    event: { request, url } as Parameters<typeof handle>[0]["event"],
    resolve,
  });
  return { response, resolve };
}

describe("CSRF / Origin protection matrix (Issue #84)", () => {
  const selfOrigin = "https://crm.example.com";

  describe("cookie-authenticated Google Drive endpoints (/api/storage/google-drive/*)", () => {
    const cookieEndpoints = [
      "/api/storage/google-drive/connect",
      "/api/storage/google-drive/disconnect",
      "/api/storage/google-drive/test",
      "/api/storage/google-drive/upload",
    ];

    it.each(cookieEndpoints)("allows same-origin POST %s with JSON or empty body", async (path) => {
      const req = new Request(`${selfOrigin}${path}`, {
        method: "POST",
        headers: {
          Origin: selfOrigin,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "doc.pdf" }),
      });
      const { response, resolve } = await runHandle(req);
      expect(response.status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it.each(cookieEndpoints)("blocks cross-origin JSON POST %s with 403", async (path) => {
      const req = new Request(`${selfOrigin}${path}`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
          Cookie: "hexa_google_drive_oauth=secret",
        },
        body: JSON.stringify({ name: "evil.pdf" }),
      });
      const { response, resolve } = await runHandle(req);
      expect(response.status).toBe(403);
      expect(resolve).not.toHaveBeenCalled();
    });

    it("blocks cross-origin text/plain and form submissions on Google Drive endpoints", async () => {
      for (const contentType of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
      ]) {
        const req = new Request(`${selfOrigin}/api/storage/google-drive/upload`, {
          method: "POST",
          headers: {
            Origin: "https://attacker.test",
            "Content-Type": contentType,
          },
          body: "payload",
        });
        const { response, resolve } = await runHandle(req);
        expect(response.status, contentType).toBe(403);
        expect(resolve).not.toHaveBeenCalled();
      }
    });

    it("blocks same-site subdomain, null Origin, and missing Origin/Sec-Fetch-Site mutations", async () => {
      const cases = [
        new Request(`${selfOrigin}/api/storage/google-drive/disconnect`, {
          method: "POST",
          headers: { Origin: "https://sub.crm.example.com", "Sec-Fetch-Site": "same-site" },
        }),
        new Request(`${selfOrigin}/api/storage/google-drive/disconnect`, {
          method: "POST",
          headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" },
        }),
        new Request(`${selfOrigin}/api/storage/google-drive/test`, {
          method: "POST",
        }),
        new Request(`${selfOrigin}/api/storage/google-drive/connect`, {
          method: "POST",
          headers: { Origin: selfOrigin, "Sec-Fetch-Site": "cross-site" },
        }),
      ];

      for (const req of cases) {
        const { response, resolve } = await runHandle(req);
        expect(response.status).toBe(403);
        expect(resolve).not.toHaveBeenCalled();
      }
    });

    it("allows safe GET OAuth callback redirects and status reads", async () => {
      const callbackReq = new Request(
        `${selfOrigin}/api/storage/google-drive/callback?code=abc&state=xyz`,
        {
          method: "GET",
          headers: { "Sec-Fetch-Site": "cross-site" },
        },
      );
      const statusReq = new Request(`${selfOrigin}/api/storage/google-drive/status`, {
        method: "GET",
      });

      expect((await runHandle(callbackReq)).response.status).toBe(200);
      expect((await runHandle(statusReq)).response.status).toBe(200);
    });
  });

  describe("Bearer / HMAC / capability-token endpoints accept cross-origin & headless callers", () => {
    it("allows Tauri cross-origin requests to /api/rpc and /api/v1/operator/*", async () => {
      for (const origin of ["tauri://localhost", "http://tauri.localhost"]) {
        const rpcReq = new Request(`${selfOrigin}/api/rpc`, {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            Authorization: "Bearer tok-123",
          },
          body: JSON.stringify({ cmd: "list_products", args: {} }),
        });
        const opReq = new Request(`${selfOrigin}/api/v1/operator/products`, {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            Authorization: "Bearer op-123",
          },
          body: JSON.stringify({ sku: "A1", name: "Test", stock: 1, price_cents: 100 }),
        });

        expect((await runHandle(rpcReq)).response.status).toBe(200);
        expect((await runHandle(opReq)).response.status).toBe(200);
      }
    });

    it("allows headless bodyless POSTs and GOWA HMAC webhooks without Origin", async () => {
      const cases = [
        new Request(`${selfOrigin}/api/v1/admin/migrate`, {
          method: "POST",
          headers: { Authorization: "Bearer mig-secret" },
        }),
        new Request(`${selfOrigin}/api/v1/reservations/expire`, {
          method: "POST",
          headers: { "X-Service-Key": "svc", "X-Service-Signature": "hmac" },
        }),
        new Request(`${selfOrigin}/api/v1/reservations/res-1`, {
          method: "DELETE",
          headers: { Origin: "https://shop.example", "X-Service-Signature": "hmac" },
        }),
        new Request(`${selfOrigin}/api/whatsapp/webhook`, {
          method: "POST",
          headers: {
            Origin: "https://gowa.internal",
            "x-hub-signature-256": "sha256=deadbeef",
            "Content-Type": "text/plain",
          },
          body: '{"event":"message"}',
        }),
        new Request(`${selfOrigin}/api/whatsapp/local`, {
          method: "POST",
          headers: { Origin: "tauri://localhost", Authorization: "Bearer local-tok" },
        }),
        new Request(`${selfOrigin}/api/whatsapp/upload/cap-token-1`, {
          method: "POST",
          headers: { Origin: "https://mobile-browser.example" },
          body: JSON.stringify({ kind: "invoice" }),
        }),
        new Request(`${selfOrigin}/api/ai/openai/disconnect`, {
          method: "POST",
          headers: { Origin: "tauri://localhost", Authorization: "Bearer sess-tok" },
        }),
        new Request(`${selfOrigin}/api/ai/stream`, {
          method: "POST",
          headers: { Origin: "tauri://localhost", Authorization: "Bearer sess-tok" },
        }),
      ];

      for (const req of cases) {
        const { response, resolve } = await runHandle(req);
        expect(response.status, req.url).toBe(200);
        expect(resolve).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe("unknown /api/* and non-API mutations fail closed", () => {
    it("rejects cross-origin mutations on non-allowlisted paths", () => {
      const unknownApi = new Request(`${selfOrigin}/api/other/mutate`, {
        method: "POST",
        headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      });
      const formPost = new Request(`${selfOrigin}/ajustes`, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      });

      expect(isStatelessApiPath("/api/other/mutate")).toBe(false);
      expect(isSameOriginMutationAllowed(unknownApi, selfOrigin)).toBe(false);
      expect(isSameOriginMutationAllowed(formPost, selfOrigin)).toBe(false);
    });

    it("preserves no-store headers on HTML responses", async () => {
      const htmlReq = new Request(`${selfOrigin}/`, { method: "GET" });
      const response = await handle({
        event: { request: htmlReq, url: new URL(htmlReq.url) } as Parameters<typeof handle>[0]["event"],
        resolve: async () =>
          new Response("<!doctype html><html></html>", {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
      });

      expect(response.headers.get("Cache-Control")).toBe("no-store, max-age=0");
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });
  });
});
