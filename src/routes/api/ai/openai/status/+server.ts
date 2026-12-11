import { json, type RequestHandler } from "@sveltejs/kit";
import { postgresApi } from "$lib/api/postgres-db";

export const GET: RequestHandler = async ({ request, url }) => {
  const auth = request.headers.get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  try {
    return json(await postgresApi.openai_oauth_status(url, token));
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "Sesión no válida" },
      { status: 401 },
    );
  }
};
