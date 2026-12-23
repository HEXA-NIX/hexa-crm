import type { RequestHandler } from "@sveltejs/kit";
import * as env from "$app/env/private";
import { postgresApi } from "$lib/api/postgres-db";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function popupResponse(ok: boolean, message: string, status = 200) {
  const payload = JSON.stringify({ type: "hexa-openai-oauth", ok, message }).replace(/</g, "\\u003c");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>ChatGPT OAuth</title><p>${ok ? "ChatGPT conectado. Ya puedes cerrar esta ventana." : "No se pudo conectar ChatGPT."}</p>${!ok && message ? `<p>${escapeHtml(message)}</p>` : ""}<script>window.opener?.postMessage(${payload}, window.location.origin); window.close();</script>`,
    {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    },
  );
}

export const GET: RequestHandler = async ({ url }) => {
  const result = await postgresApi.openai_oauth_callback(url, env.OPENAI_OAUTH_PUBLIC_ENABLED);
  return popupResponse(result.ok, result.message, result.status);
};
