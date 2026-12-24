import type { RequestHandler } from "@sveltejs/kit";
import * as env from "$app/env/private";
import { postgresApi } from "$lib/api/postgres-db";
import { isOpenAiOAuthAllowedForOrigin } from "$lib/ai/openai-oauth";
import {
  buildCrmSystemPrompt,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  resolveAiTarget,
  streamAiChat,
  type AiProviderConfig,
} from "$lib/ai/provider";
import { STRIPE_WRITE_TOOLS } from "$lib/plugins/catalog";
import type { AiMessage } from "$lib/types";

function sseEvent(payload: unknown): Response {
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
    },
  });
}

function toolArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export const POST: RequestHandler = async ({ request, url: requestUrl }) => {
  const authHeader = request.headers.get("Authorization");
  let token: string | null = null;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7);
  }

  // Validar sesión
  const me = await postgresApi.session_me(token);
  if (!me) {
    return new Response(JSON.stringify({ error: "Sesión no válida o expirada" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const { messages } = (await request.json()) as { messages?: unknown };
    if (!Array.isArray(messages)) {
      return new Response(JSON.stringify({ error: "Mensajes inválidos" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const settings = await postgresApi.get_settings(token);
    const configuredClientId = (settings.openai_oauth_client_id || process.env.OPENAI_OAUTH_CLIENT_ID || "").trim();
    const [stats, products, sales, oauth] = await Promise.all([
      postgresApi.dashboard_stats(token),
      postgresApi.list_products(true, token),
      postgresApi.list_sales(token),
      postgresApi.get_user_openai_oauth_state(me.id, configuredClientId),
    ]);
    const oauthAllowed = isOpenAiOAuthAllowedForOrigin(
      requestUrl,
      env.OPENAI_OAUTH_PUBLIC_ENABLED || process.env.OPENAI_OAUTH_PUBLIC_ENABLED,
    );

    const aiConfig: AiProviderConfig = {
      aiProvider: settings.ai_provider ?? "auto",
      openaiOAuthAccessToken: oauth.access_token || null,
      openaiOAuthEmail: oauth.account_email || null,
      openaiOAuthConnected: oauth.connected && !oauth.error && Boolean(oauth.access_token),
      openaiOAuthHasDirectPlanScope: oauth.has_direct_plan_scope,
      openaiOAuthPublicPaused: !oauthAllowed,
      openaiOAuthError: oauth.error || null,
      openaiApiKey: process.env.OPENAI_API_KEY,
      openaiBaseUrl: settings.openai_base_url || process.env.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL,
      openaiModel: settings.openai_model || process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
      ollamaUrl: settings.ollama_url,
      ollamaModel: settings.ollama_model,
    };

    const target = resolveAiTarget(aiConfig);
    const systemPrompt = buildCrmSystemPrompt({
      shopName: settings.shop_name,
      stats,
      products,
      sales,
    });

    if (target.provider !== "ollama" || !target.configured) {
      return await streamAiChat(aiConfig, systemPrompt, messages as AiMessage[], fetch, {
        signal: request.signal,
      });
    }

    const payloadMsgs = [
      { role: "system", content: systemPrompt },
      ...messages.map((m: any) => ({ role: m.role, content: m.content })),
    ];

    const url = `${target.baseUrl}/api/chat`;
    const ollamaPayload: Record<string, unknown> = {
      model: target.model,
      stream: true,
      think: false,
      messages: payloadMsgs,
      options: {
        temperature: 0.4,
        num_predict: 512,
      },
    };

    // Stripe MCP is tenant-scoped. Only tools enabled for the active company
    // are exposed to Ollama; unknown or disabled operations never reach Stripe.
    const stripeTools = await postgresApi.list_plugin_tools("stripe_mcp", token).catch(() => []);
    if (stripeTools.length > 0) {
      const ollamaTools = stripeTools.map((tool: any) => ({
        type: "function",
        function: {
          name: tool.name,
          description: `[Stripe] ${tool.description ?? "Herramienta de la cuenta Stripe conectada"}`,
          parameters: tool.inputSchema ?? { type: "object", properties: {} },
        },
      }));
      const plannerResponse = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...ollamaPayload,
          stream: false,
          messages: payloadMsgs,
          tools: ollamaTools,
        }),
      });
      if (!plannerResponse.ok) {
        return new Response(JSON.stringify({ error: `Error de Ollama al elegir herramienta: HTTP ${plannerResponse.status}` }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
      const planner = await plannerResponse.json() as any;
      const calls = Array.isArray(planner?.message?.tool_calls) ? planner.message.tool_calls : [];
      if (calls.length === 0) {
        return sseEvent({ content: planner?.message?.content || "No he podido completar la consulta." });
      }

      for (const call of calls) {
        const name = String(call?.function?.name ?? "");
        const args = toolArguments(call?.function?.arguments);
        if (STRIPE_WRITE_TOOLS.has(name)) {
          return sseEvent({
            content: "He preparado una operación en Stripe. Revísala antes de ejecutarla.",
            approval: {
              plugin_key: "stripe_mcp",
              tool_name: name,
              arguments: args,
              label: `Confirmar ${name.replaceAll("_", " ")}`,
            },
          });
        }
      }

      const toolMessages: any[] = [planner.message];
      for (const call of calls) {
        const name = String(call?.function?.name ?? "");
        const result = await postgresApi.call_plugin_tool(
          "stripe_mcp",
          name,
          toolArguments(call?.function?.arguments),
          false,
          token,
        );
        toolMessages.push({ role: "tool", content: JSON.stringify(result.result) });
      }
      ollamaPayload.messages = [...payloadMsgs, ...toolMessages];
      ollamaPayload.tools = ollamaTools;
    }

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ollamaPayload),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return new Response(JSON.stringify({ error: `Error de Ollama: HTTP ${response.status} ${errText}` }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Configurar respuesta de Server-Sent Events (SSE)
    const sseEncoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        if (!response.body) {
          controller.close();
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");

            // Conservar el fragmento incompleto al final
            buffer = lines.pop() || "";

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed = JSON.parse(trimmed);
                const content = parsed.message?.content || "";

                // Si hay pensamiento en el JSON (para modelos que admitan el campo thinking nativamente)
                const thinking = parsed.message?.thinking || "";

                const dataPayload = JSON.stringify({ content, thinking });
                controller.enqueue(sseEncoder.encode(`data: ${dataPayload}\n\n`));
              } catch {
                // Si la línea no es JSON válido, ignorar
              }
            }
          }

          // Procesar el buffer final si contiene algo
          buffer += decoder.decode();
          if (buffer.trim()) {
            try {
              const parsed = JSON.parse(buffer.trim());
              const content = parsed.message?.content || "";
              const thinking = parsed.message?.thinking || "";
              controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify({ content, thinking })}\n\n`));
            } catch {}
          }
        } catch (err) {
          console.error("Error leyendo stream de Ollama:", err);
          controller.error(err);
          return;
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        "Connection": "keep-alive",
      },
    });

  } catch (error: any) {
    console.error("Error en endpoint de streaming:", error);
    return new Response(JSON.stringify({ error: error.message || "Error interno de streaming" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
};
