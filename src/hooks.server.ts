import type { Handle } from "@sveltejs/kit/hooks";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * API prefixes authenticated via Bearer tokens, HMAC signatures, or one-time
 * URL capability tokens (never cookies). These endpoints must continue
 * accepting cross-origin and headless requests from Tauri (`tauri://localhost`,
 * `http://tauri.localhost`), remote-operator, MCP, and GOWA webhooks.
 */
const STATELESS_API_PREFIXES = [
  "/api/rpc",
  "/api/v1/",
  "/api/whatsapp/",
  "/api/ai/",
];

export function isStatelessApiPath(pathname: string): boolean {
  return STATELESS_API_PREFIXES.some((prefix) =>
    prefix.endsWith("/")
      ? pathname.startsWith(prefix)
      : pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Validates same-origin `Origin` and `Sec-Fetch-Site` headers for mutable
 * cookie-authenticated endpoints (e.g. `/api/storage/google-drive/*`) and
 * non-API routes, regardless of `Content-Type` (covering `application/json`,
 * form submissions, `text/plain`, and bodyless `POST` requests).
 */
export function isSameOriginMutationAllowed(
  request: Request,
  expectedOrigin: string = new URL(request.url).origin,
): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return true;
  }

  const pathname = new URL(request.url).pathname;
  if (isStatelessApiPath(pathname)) {
    return true;
  }

  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return false;
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    return origin !== "null" && origin === expectedOrigin;
  }

  return secFetchSite === "same-origin";
}

/**
 * The web app is served as a long-running Node process.  HTML must not be
 * cached between deployments: an old Vite/SvelteKit document can reference
 * generated development modules that no longer exist and leave the app in a
 * half-working state after a restart.  Immutable build assets keep their own
 * hashed URLs and remain cacheable.
 */
export const handle: Handle = async ({ event, resolve }) => {
  if (!isSameOriginMutationAllowed(event.request, event.url.origin)) {
    return Response.json(
      { error: "Solicitud cross-origin rechazada por política CSRF" },
      { status: 403 },
    );
  }

  const response = await resolve(event);
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    response.headers.set("Cache-Control", "no-store, max-age=0");
    response.headers.set("Pragma", "no-cache");
  }
  return response;
};
