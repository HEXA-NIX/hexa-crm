import { json, type RequestHandler } from "@sveltejs/kit";
import { postgresApi } from "$lib/api/postgres-db";

export const POST: RequestHandler = async ({ request }) => {
  const auth = request.headers.get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  try {
    return json(await postgresApi.openai_oauth_disconnect(token));
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "No se pudo desconectar ChatGPT" },
      { status: 401 },
    );
  }
};
