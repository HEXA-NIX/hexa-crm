import {
  assertRpcAccess,
  bearerToken,
  errorResponse,
  HttpError,
  json,
  loadSessionRow,
  publicUser,
} from "./db";
import { AI_COMMANDS, handleAiHttp, handleAiRpc } from "./handlers/ai";
import { AUTH_COMPANIES_COMMANDS, handleAuthCompaniesRpc } from "./handlers/auth_companies";
import { FINANCE_COMMANDS, handleFinanceRpc } from "./handlers/finance";
import {
  handleIntegrationsHttp,
  handleIntegrationsRpc,
  INTEGRATIONS_COMMANDS,
} from "./handlers/integrations";
import {
  handleInventorySalesRpc,
  INVENTORY_SALES_COMMANDS,
} from "./handlers/inventory_sales";
import { handleOperatorRequest } from "./handlers/operator";
import { handleWorkPortalRpc, WORK_PORTAL_COMMANDS } from "./handlers/work_portal";
import type {
  AuthenticatedSession,
  D1Database,
  D1ExecResult,
  D1PreparedStatement,
  D1Result,
  Env,
  ExecutionContext,
  Fetcher,
  RpcContext,
} from "./types";

export type {
  D1Database,
  D1ExecResult,
  D1PreparedStatement,
  D1Result,
  Env,
  ExecutionContext,
  Fetcher,
};

export const SUPPORTED_RPC_COMMANDS: ReadonlySet<string> = new Set([
  ...AUTH_COMPANIES_COMMANDS,
  ...INVENTORY_SALES_COMMANDS,
  ...FINANCE_COMMANDS,
  ...WORK_PORTAL_COMMANDS,
  ...INTEGRATIONS_COMMANDS,
  ...AI_COMMANDS,
]);

function isAbortCause(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return cause instanceof Error && cause.name === "AbortError";
}

async function handleRpc(request: Request, env: Env): Promise<Response> {
  let payload: { cmd?: unknown; args?: unknown };
  try {
    payload = await request.json();
  } catch {
    return errorResponse("JSON no válido", 400);
  }

  const cmd = typeof payload?.cmd === "string" ? payload.cmd.trim() : "";
  const args =
    payload?.args && typeof payload.args === "object" && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {};
  if (!cmd) {
    return errorResponse("Comando ausente", 400);
  }

  try {
    const token = bearerToken(request, args);
    const rawUser = token ? await loadSessionRow(env, token) : null;
    const session: AuthenticatedSession | null =
      rawUser && rawUser.active && token
        ? {
            user: publicUser(rawUser),
            rawUser,
            token,
            active_company_id:
              rawUser.active_company_id == null ? null : Number(rawUser.active_company_id),
          }
        : null;

    assertRpcAccess(cmd, session?.user ?? null);

    const ctx: RpcContext = {
      request,
      env,
      cmd,
      args,
      token,
      session,
      companyId: session?.active_company_id ?? null,
    };

    if (AUTH_COMPANIES_COMMANDS.has(cmd)) {
      const response = await handleAuthCompaniesRpc(ctx);
      if (response) return response;
    }

    if (INVENTORY_SALES_COMMANDS.has(cmd)) {
      const response = await handleInventorySalesRpc(ctx);
      if (response) return response;
    }

    if (FINANCE_COMMANDS.has(cmd)) {
      const result = await handleFinanceRpc(ctx);
      return json(result === undefined ? { ok: true } : result);
    }

    if (WORK_PORTAL_COMMANDS.has(cmd)) {
      const result = await handleWorkPortalRpc(ctx);
      return json(result === undefined ? { ok: true } : result);
    }

    if (INTEGRATIONS_COMMANDS.has(cmd)) {
      const result = await handleIntegrationsRpc(ctx);
      return json(result === undefined ? { ok: true } : result);
    }

    if (AI_COMMANDS.has(cmd)) {
      const result = await handleAiRpc(ctx);
      return json(result === undefined ? { ok: true } : result);
    }

    return errorResponse(`Comando no disponible todavía en Cloudflare: ${cmd}`, 501);
  } catch (cause) {
    if (cause instanceof HttpError) {
      return errorResponse(cause.message, cause.status, cause.code ? { code: cause.code } : undefined);
    }
    if (isAbortCause(cause, request.signal)) {
      return errorResponse("Solicitud cancelada", 499);
    }
    return errorResponse(cause instanceof Error ? cause.message : "Error interno", 500);
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    if (request.signal?.aborted) {
      return errorResponse("Solicitud cancelada", 499);
    }
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/health") {
        try {
          await env.DB.prepare("SELECT 1 AS ok").first();
          return json({ ok: true, backend: "cloudflare-d1" });
        } catch {
          return errorResponse("D1 no disponible", 503);
        }
      }

      if (url.pathname === "/api/v1/health" && request.method === "GET") {
        try {
          await env.DB.prepare("SELECT 1 AS ok").first();
          return json({ status: "ok", database: "ok", backend: "cloudflare-d1" });
        } catch {
          return json({ status: "degraded", database: "unavailable", backend: "cloudflare-d1" }, 503);
        }
      }

      if (url.pathname.startsWith("/api/v1/operator/")) {
        const operatorResponse = await handleOperatorRequest(request, env, url);
        if (operatorResponse) return operatorResponse;
      }

      if (url.pathname.startsWith("/api/ai/")) {
        const aiResponse = await handleAiHttp(request, env, url);
        if (aiResponse) return aiResponse;
      }

      if (
        url.pathname.startsWith("/api/storage/google-drive/") ||
        url.pathname.startsWith("/api/whatsapp/")
      ) {
        const integrationsResponse = await handleIntegrationsHttp(request, env, url);
        if (integrationsResponse) return integrationsResponse;
      }

      if (url.pathname === "/api/rpc" && request.method === "POST") {
        return await handleRpc(request, env);
      }

      if (url.pathname.startsWith("/api/")) {
        return errorResponse("Ruta de API no encontrada", 404);
      }

      if (!env.ASSETS) {
        return errorResponse("Activos estáticos no configurados", 503);
      }

      const assetResponse = await env.ASSETS.fetch(request);
      const lastSegment = url.pathname.split("/").pop() ?? "";
      if (
        assetResponse.status === 404 &&
        (request.method === "GET" || request.method === "HEAD") &&
        !lastSegment.includes(".")
      ) {
        return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin).toString(), request));
      }
      return assetResponse;
    } catch (cause) {
      if (cause instanceof HttpError) {
        return errorResponse(cause.message, cause.status, cause.code ? { code: cause.code } : undefined);
      }
      if (isAbortCause(cause, request.signal)) {
        return errorResponse("Solicitud cancelada", 499);
      }
      return errorResponse(cause instanceof Error ? cause.message : "Error interno", 500);
    }
  },
};
