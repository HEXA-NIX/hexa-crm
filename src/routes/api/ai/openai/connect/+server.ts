import { json, type RequestHandler } from "@sveltejs/kit";
import * as env from "$app/env/private";
import { OpenAiOAuthValidationError } from "$lib/ai/openai-oauth";
import { postgresApi } from "$lib/api/postgres-db";

export const POST: RequestHandler = async ({ request, url }) => {
  const auth = request.headers.get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  try {
    return json(await postgresApi.openai_oauth_connect(url, token, env.OPENAI_OAUTH_PUBLIC_ENABLED));
  } catch (error) {
    const message = error instanceof Error ? error.message : "No se pudo iniciar OAuth";
    const status =
      error instanceof OpenAiOAuthValidationError
        ? error.status
        : /sesión/i.test(message)
          ? 401
          : /HEXA_MASTER_ENCRYPTION_KEY|OPENAI_OAUTH_ENCRYPTION_KEY|pausado/i.test(message)
            ? 503
            : 400;
    return json({ error: message }, { status });
  }
};
