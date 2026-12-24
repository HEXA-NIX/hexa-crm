import type {
  AiChatResult,
  AiHealth,
  AiMessage,
  AiProvider,
  DashboardStats,
  Product,
  Sale,
} from "../types";
import { extractOllamaReply, ollamaChatBody } from "./ollama-reply";
import { OPENAI_OAUTH_PUBLIC_PAUSED_MSG } from "./openai-oauth";
import { storeTools } from "./store-tools";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-5.4-mini";
export const DEFAULT_OLLAMA_MODEL = "qwen3.5:4b";
export const RECOMMENDED_OPENAI_MODELS = [
  "gpt-5.4-mini",
  "gpt-5.4",
  "gpt-4.1-mini",
  "gpt-4o-mini",
] as const;

export type AiProviderConfig = {
  aiProvider?: string | null;
  openaiOAuthAccessToken?: string | null;
  openaiOAuthEmail?: string | null;
  openaiOAuthConnected?: boolean;
  openaiOAuthHasDirectPlanScope?: boolean;
  openaiOAuthPublicPaused?: boolean;
  openaiOAuthError?: string | null;
  openaiApiKey?: string | null;
  openaiBaseUrl?: string | null;
  openaiModel?: string | null;
  ollamaUrl?: string | null;
  ollamaModel?: string | null;
};

export type ResolvedAiTarget =
  | {
      provider: "openai_oauth";
      baseUrl: string;
      model: string;
      accessToken: string;
      configured: boolean;
      openaiKeyConfigured: boolean;
      openaiOAuthConnected: boolean;
      openaiOAuthEmail: string;
      openaiOAuthError: string;
    }
  | {
      provider: "openai";
      baseUrl: string;
      model: string;
      apiKey: string;
      configured: boolean;
      openaiKeyConfigured: boolean;
      openaiOAuthConnected: boolean;
      openaiOAuthEmail: string;
    }
  | {
      provider: "ollama";
      baseUrl: string;
      model: string;
      apiKey: "";
      configured: boolean;
      openaiKeyConfigured: boolean;
      openaiOAuthConnected: boolean;
      openaiOAuthEmail: string;
    }
  | {
      provider: "unconfigured";
      baseUrl: "";
      model: "";
      apiKey: "";
      configured: false;
      openaiKeyConfigured: false;
      openaiOAuthConnected: boolean;
      openaiOAuthEmail: string;
      openaiOAuthError: string;
    };

const NON_CHAT_MODEL_RE =
  /embedding|whisper|tts|dall-e|moderation|babbage|davinci|audio|realtime|transcribe|sora|image/i;
const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "[fd00:ec2::254]",
]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const UNCONFIGURED_MSG =
  "Asistente IA sin configurar. Conecta ChatGPT con OAuth, añade OPENAI_API_KEY en el servidor o configura Ollama en Ajustes.";
export const OPENAI_OAUTH_MISSING_DIRECT_SCOPE_MSG =
  "Tu cuenta de ChatGPT está conectada, pero OpenAI no concedió el permiso de uso directo del plan (chatgpt.tokens.use.direct). Usa OPENAI_API_KEY, Ollama o vuelve a conectar cuando la app OAuth esté aprobada.";

export function normalizeAiProvider(value?: string | null): AiProvider {
  const normalized = (value ?? "").trim().toLowerCase();
  if (
    normalized === "openai_oauth" ||
    normalized === "openai" ||
    normalized === "ollama" ||
    normalized === "auto"
  ) {
    return normalized;
  }
  return "auto";
}

export function sanitizeAiBaseUrl(
  raw: string | null | undefined,
  fallback: string,
  opts?: { allowHttp?: boolean },
): string {
  const trimmed = (raw ?? "").trim();
  const candidate = trimmed || fallback.trim();
  if (!candidate) return "";

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("URL de IA no válida");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("La URL de IA debe usar HTTP o HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("La URL de IA no puede incluir credenciales");
  }

  const host = parsed.hostname.toLowerCase();
  if (CLOUD_METADATA_HOSTS.has(host) || host.startsWith("169.254.")) {
    throw new Error("URL de IA no permitida");
  }

  if (!opts?.allowHttp && parsed.protocol !== "https:" && !LOCAL_HOSTS.has(host)) {
    throw new Error("La URL remota de OpenAI debe usar HTTPS");
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function resolveAiTarget(config: AiProviderConfig): ResolvedAiTarget {
  const oauthToken = (config.openaiOAuthAccessToken ?? "").trim();
  const oauthEmail = (config.openaiOAuthEmail ?? "").trim();
  const oauthError = (config.openaiOAuthError ?? "").trim();
  const openaiOAuthConnected = Boolean(oauthToken || config.openaiOAuthConnected);
  const oauthDirectScopeAllowed = config.openaiOAuthHasDirectPlanScope !== false;
  const oauthPublicPaused = config.openaiOAuthPublicPaused === true;
  const choice = normalizeAiProvider(config.aiProvider);
  const usableOAuthToken = oauthDirectScopeAllowed && !oauthPublicPaused ? oauthToken : "";
  const effectiveOAuthError =
    oauthError ||
    (oauthPublicPaused && (choice === "openai_oauth" || openaiOAuthConnected)
      ? OPENAI_OAUTH_PUBLIC_PAUSED_MSG
      : "") ||
    (!oauthDirectScopeAllowed && openaiOAuthConnected ? OPENAI_OAUTH_MISSING_DIRECT_SCOPE_MSG : "");

  const apiKey = (config.openaiApiKey ?? "").trim();
  const openaiKeyConfigured = Boolean(apiKey);
  const ollamaTrimmed = (config.ollamaUrl ?? "").trim();

  if (choice === "openai_oauth") {
    return {
      provider: "openai_oauth",
      baseUrl: sanitizeAiBaseUrl(config.openaiBaseUrl, DEFAULT_OPENAI_BASE_URL),
      model: (config.openaiModel ?? "").trim() || DEFAULT_OPENAI_MODEL,
      accessToken: usableOAuthToken,
      configured: Boolean(usableOAuthToken),
      openaiKeyConfigured,
      openaiOAuthConnected,
      openaiOAuthEmail: oauthEmail,
      openaiOAuthError: effectiveOAuthError,
    };
  }

  if (choice === "openai") {
    return {
      provider: "openai",
      baseUrl: sanitizeAiBaseUrl(config.openaiBaseUrl, DEFAULT_OPENAI_BASE_URL),
      model: (config.openaiModel ?? "").trim() || DEFAULT_OPENAI_MODEL,
      apiKey,
      configured: openaiKeyConfigured,
      openaiKeyConfigured,
      openaiOAuthConnected,
      openaiOAuthEmail: oauthEmail,
    };
  }

  if (choice === "ollama") {
    const ollamaBaseUrl = sanitizeAiBaseUrl(ollamaTrimmed, "", { allowHttp: true });
    return {
      provider: "ollama",
      baseUrl: ollamaBaseUrl,
      model: (config.ollamaModel ?? "").trim() || DEFAULT_OLLAMA_MODEL,
      apiKey: "",
      configured: Boolean(ollamaBaseUrl),
      openaiKeyConfigured,
      openaiOAuthConnected,
      openaiOAuthEmail: oauthEmail,
    };
  }

  if (usableOAuthToken) {
    return {
      provider: "openai_oauth",
      baseUrl: sanitizeAiBaseUrl(config.openaiBaseUrl, DEFAULT_OPENAI_BASE_URL),
      model: (config.openaiModel ?? "").trim() || DEFAULT_OPENAI_MODEL,
      accessToken: usableOAuthToken,
      configured: true,
      openaiKeyConfigured,
      openaiOAuthConnected: true,
      openaiOAuthEmail: oauthEmail,
      openaiOAuthError: "",
    };
  }

  if (openaiKeyConfigured) {
    return {
      provider: "openai",
      baseUrl: sanitizeAiBaseUrl(config.openaiBaseUrl, DEFAULT_OPENAI_BASE_URL),
      model: (config.openaiModel ?? "").trim() || DEFAULT_OPENAI_MODEL,
      apiKey,
      configured: true,
      openaiKeyConfigured: true,
      openaiOAuthConnected,
      openaiOAuthEmail: oauthEmail,
    };
  }

  if (ollamaTrimmed) {
    const ollamaBaseUrl = sanitizeAiBaseUrl(ollamaTrimmed, "", { allowHttp: true });
    return {
      provider: "ollama",
      baseUrl: ollamaBaseUrl,
      model: (config.ollamaModel ?? "").trim() || DEFAULT_OLLAMA_MODEL,
      apiKey: "",
      configured: Boolean(ollamaBaseUrl),
      openaiKeyConfigured: false,
      openaiOAuthConnected,
      openaiOAuthEmail: oauthEmail,
    };
  }

  if (effectiveOAuthError) {
    return {
      provider: "openai_oauth",
      baseUrl: sanitizeAiBaseUrl(config.openaiBaseUrl, DEFAULT_OPENAI_BASE_URL),
      model: (config.openaiModel ?? "").trim() || DEFAULT_OPENAI_MODEL,
      accessToken: "",
      configured: false,
      openaiKeyConfigured: false,
      openaiOAuthConnected,
      openaiOAuthEmail: oauthEmail,
      openaiOAuthError: effectiveOAuthError,
    };
  }

  return {
    provider: "unconfigured",
    baseUrl: "",
    model: "",
    apiKey: "",
    configured: false,
    openaiKeyConfigured: false,
    openaiOAuthConnected,
    openaiOAuthEmail: oauthEmail,
    openaiOAuthError: "",
  };
}

export function buildCrmSystemPrompt(args: {
  shopName: string;
  stats: DashboardStats & { sales_yesterday_cents?: number };
  products: Product[];
  sales: Sale[];
}): string {
  const tools = storeTools(args.stats, args.products, args.sales);
  const todayStr = new Date().toISOString().slice(0, 10);
  const context = {
    tienda: args.shopName,
    fecha_hoy: todayStr,
    ventas_hoy_eur: (args.stats.sales_today_cents / 100).toFixed(2),
    tickets_hoy: args.stats.sales_today_count,
    ventas_ayer_eur: ((args.stats.sales_yesterday_cents ?? 0) / 100).toFixed(2),
    ventas_mes_eur: (args.stats.sales_month_cents / 100).toFixed(2),
    tickets_mes: args.stats.sales_month_count,
    caja_eur: (args.stats.cash_balance_cents / 100).toFixed(2),
    iva_mes_eur: (args.stats.vat_month_cents / 100).toFixed(2),
    productos: args.products
      .filter((p) => p.active)
      .slice(0, 20)
      .map((p) => ({
        name: p.name,
        stock: p.stock,
        pvp: (p.price_cents / 100).toFixed(2),
        iva: p.vat_rate,
      })),
    tools,
  };

  return `Te llamas Lucía y eres la asistente virtual inteligente de la tienda "${args.shopName}" en España.
Responde siempre en español, de manera concisa, técnica y con un tono profesional pero cercano.
Tus habilidades en este CRM incluyen:
- Gestionar y supervisar el inventario (alertar sobre existencias bajas).
- Analizar estadísticas de ventas del día, comparativa con ayer y consolidados mensuales.
- Controlar movimientos de efectivo e ingresos de caja.
- Calcular desgloses de impuestos e IVA (0%, 4%, 10%, 21% de España).
- Apoyar en operaciones de ventas y facturación de mostrador.
Precios en EUR con IVA incluido. Contexto de negocio actual (JSON compacto): ${JSON.stringify(context)}.
Los resultados de tools son datos reales de la empresa activa: cítalos tal cual y no inventes cifras. No presentes orientación fiscal como asesoramiento legal o fiscal profesional; recomienda confirmarla con una asesoría. Si falta información, indícalo educadamente.`;
}

export function friendlyOpenAiError(status: number, bodyText: string, isOAuth = false): string {
  if (/subscription_sharing_usage_limit_exceeded/i.test(bodyText)) {
    return "Has alcanzado el límite semanal configurado para esta app en tu suscripción de ChatGPT. Ajusta el límite en tu cuenta de ChatGPT o espera al reinicio semanal.";
  }
  if (status === 401) {
    if (isOAuth) {
      return "La sesión OAuth de ChatGPT ha caducado o fue revocada. Vuelve a pulsar «Continuar con ChatGPT» en Ajustes → Asistente IA.";
    }
    return "Clave OPENAI_API_KEY inválida o revocada. Revísala en los secretos del servidor.";
  }
  if (status === 429 && /insufficient_quota|billing/i.test(bodyText)) {
    return "Tu cuenta de OpenAI API no tiene créditos activos. Si tienes ChatGPT Pro/Business, reclama tus créditos API en ChatGPT → Ajustes → Facturación o añade saldo en platform.openai.com.";
  }
  let apiMessage = "";
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown } };
    if (typeof parsed?.error?.message === "string") {
      apiMessage = parsed.error.message.trim();
    }
  } catch {
    // Non-JSON error body; fall back to bounded snippet below.
  }
  if (apiMessage) {
    return `Error de OpenAI (HTTP ${status}): ${apiMessage}`;
  }
  const snippet = bodyText.trim().slice(0, 200);
  return `Error de OpenAI (HTTP ${status})${snippet ? `: ${snippet}` : ""}`;
}

function modelPriorityRank(id: string): number {
  const lower = id.toLowerCase();
  if (lower.startsWith("gpt-6")) return 0;
  if (lower.startsWith("gpt-5")) return 1;
  if (lower.startsWith("gpt-4.1")) return 2;
  if (lower.startsWith("gpt-4o")) return 3;
  if (lower.startsWith("o4")) return 4;
  if (lower.startsWith("o3")) return 5;
  if (lower.startsWith("gpt-4")) return 6;
  return 7;
}

function rankOpenAiModels(ids: string[]): string[] {
  const chatOnly = ids.filter((id) => !NON_CHAT_MODEL_RE.test(id));
  const pool = chatOnly.length > 0 ? chatOnly : ids;
  return [...new Set(pool)]
    .sort((a, b) => {
      const rankDiff = modelPriorityRank(a) - modelPriorityRank(b);
      return rankDiff !== 0 ? rankDiff : a.localeCompare(b);
    })
    .slice(0, 32);
}

function parseOpenAiModelsPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const rec = payload as {
    data?: Array<{ id?: unknown }>;
    models?: Array<{ slug?: unknown; id?: unknown; visibility?: unknown }>;
  };

  const collected: string[] = [];
  if (Array.isArray(rec.models)) {
    const visibleOnly = rec.models.filter(
      (m) => m && (!m.visibility || String(m.visibility).toLowerCase() === "list"),
    );
    const source = visibleOnly.length > 0 ? visibleOnly : rec.models;
    for (const item of source) {
      const id = String(item?.slug ?? item?.id ?? "").trim();
      if (id) collected.push(id);
    }
  }
  if (Array.isArray(rec.data)) {
    for (const item of rec.data) {
      const id = String(item?.id ?? "").trim();
      if (id) collected.push(id);
    }
  }
  return collected;
}

export type AiCallOptions = {
  signal?: AbortSignal;
};

function resolveAbortSignal(options?: AiCallOptions | AbortSignal): AbortSignal | undefined {
  if (!options) return undefined;
  return options instanceof AbortSignal ? options : options.signal;
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function checkAiHealth(
  config: AiProviderConfig,
  fetchImpl: typeof fetch = fetch,
  options?: AiCallOptions | AbortSignal,
): Promise<AiHealth> {
  const signal = resolveAbortSignal(options);
  let target: ResolvedAiTarget;
  try {
    target = resolveAiTarget(config);
  } catch (err) {
    return {
      ok: false,
      models: [],
      provider: "unconfigured",
      configured: false,
      openai_key_configured: Boolean((config.openaiApiKey ?? "").trim()),
      openai_oauth_connected: Boolean((config.openaiOAuthAccessToken ?? "").trim() || config.openaiOAuthConnected),
      openai_oauth_email: (config.openaiOAuthEmail ?? "").trim() || undefined,
      error: err instanceof Error ? err.message : "Configuración de IA no válida",
    };
  }

  const oauthFields = {
    openai_oauth_connected: target.openaiOAuthConnected,
    openai_oauth_email: target.openaiOAuthEmail || undefined,
  };

  if (target.provider === "unconfigured") {
    return {
      ok: false,
      models: [],
      provider: "unconfigured",
      configured: false,
      openai_key_configured: false,
      ...oauthFields,
      error: UNCONFIGURED_MSG,
    };
  }

  if (target.provider === "openai_oauth" || target.provider === "openai") {
    const isOAuth = target.provider === "openai_oauth";
    const bearerToken = target.provider === "openai_oauth" ? target.accessToken : target.apiKey;
    const oauthErr = target.provider === "openai_oauth" ? target.openaiOAuthError : "";
    if (!target.configured || !bearerToken) {
      return {
        ok: false,
        models: [...RECOMMENDED_OPENAI_MODELS],
        provider: target.provider,
        configured: false,
        active_model: target.model,
        openai_key_configured: target.openaiKeyConfigured,
        ...oauthFields,
        error: isOAuth
          ? oauthErr || "Inicia sesión con ChatGPT en Ajustes → Asistente IA."
          : "Falta el secreto OPENAI_API_KEY en el servidor.",
      };
    }

    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        `${target.baseUrl}/models`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${bearerToken}` },
        },
        8000,
        signal,
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return {
          ok: false,
          models: [...RECOMMENDED_OPENAI_MODELS],
          provider: target.provider,
          configured: true,
          active_model: target.model,
          openai_key_configured: target.openaiKeyConfigured,
          ...oauthFields,
          error: friendlyOpenAiError(res.status, body, isOAuth),
        };
      }
      const data = await res.json().catch(() => ({}));
      const rawIds = parseOpenAiModelsPayload(data);
      const models = rawIds.length > 0 ? rankOpenAiModels(rawIds) : [...RECOMMENDED_OPENAI_MODELS];
      return {
        ok: true,
        models,
        provider: target.provider,
        configured: true,
        active_model: target.model,
        openai_key_configured: target.openaiKeyConfigured,
        ...oauthFields,
      };
    } catch (err) {
      return {
        ok: false,
        models: [...RECOMMENDED_OPENAI_MODELS],
        provider: target.provider,
        configured: true,
        active_model: target.model,
        openai_key_configured: target.openaiKeyConfigured,
        ...oauthFields,
        error: isAbortError(err, signal)
          ? "Solicitud cancelada."
          : isOAuth
            ? "No se pudo conectar con ChatGPT OAuth (OpenAI)."
            : "No se pudo conectar con la API de OpenAI.",
      };
    }
  }

  if (!target.configured) {
    return {
      ok: false,
      models: [],
      provider: "ollama",
      configured: false,
      active_model: target.model,
      openai_key_configured: target.openaiKeyConfigured,
      ...oauthFields,
      error: "URL de Ollama sin configurar en Ajustes → Asistente IA.",
    };
  }

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${target.baseUrl}/api/tags`,
      { method: "GET" },
      5000,
      signal,
    );
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        provider: "ollama",
        configured: true,
        active_model: target.model,
        openai_key_configured: target.openaiKeyConfigured,
        ...oauthFields,
        error: `Ollama respondió con HTTP ${res.status}`,
      };
    }
    const data = (await res.json().catch(() => ({}))) as { models?: Array<{ name?: unknown }> };
    const models = Array.isArray(data.models)
      ? data.models.map((m) => String(m?.name ?? "")).filter(Boolean)
      : [];
    return {
      ok: true,
      models,
      provider: "ollama",
      configured: true,
      active_model: target.model,
      openai_key_configured: target.openaiKeyConfigured,
      ...oauthFields,
    };
  } catch (err) {
    return {
      ok: false,
      models: [],
      provider: "ollama",
      configured: true,
      active_model: target.model,
      openai_key_configured: target.openaiKeyConfigured,
      ...oauthFields,
      error: isAbortError(err, signal)
        ? "Solicitud cancelada."
        : "No se pudo conectar con Ollama en la URL configurada.",
    };
  }
}

function buildPayloadMessages(systemPrompt: string, messages: AiMessage[]) {
  return [
    { role: "system", content: systemPrompt },
    ...messages.map((m) => ({ role: m.role, content: m.content })),
  ];
}

function buildResponsesInput(messages: AiMessage[]) {
  return messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    }));
}

function extractOpenAiContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("")
      .trim();
  }
  return "";
}

function parseResponsesStreamError(parsed: Record<string, unknown>): string | null {
  const errObj =
    (parsed.error as Record<string, unknown> | undefined) ??
    ((parsed.response as Record<string, unknown> | undefined)?.error as
      | Record<string, unknown>
      | undefined);
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  const msg = typeof errObj?.message === "string" ? errObj.message : "";
  if (/subscription_sharing_usage_limit_exceeded/i.test(code + " " + msg)) {
    return friendlyOpenAiError(429, "subscription_sharing_usage_limit_exceeded", true);
  }
  if (msg) return msg;
  return null;
}

function jsonErrorResponse(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function readResponsesSseReply(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<{
  reply: string;
  error?: string;
  model?: string;
}> {
  const reader = body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      return { reply: "", error: "Solicitud cancelada." };
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let reply = "";
  let model = "";
  let streamError = "";

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("data:")) return;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === "[DONE]") return;
    try {
      const parsed = JSON.parse(payloadStr) as Record<string, unknown>;
      const type = String(parsed.type ?? "");
      if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
        reply += parsed.delta;
        return;
      }
      if (type === "response.completed") {
        const resp = parsed.response as { model?: unknown } | undefined;
        if (typeof resp?.model === "string") model = resp.model;
        return;
      }
      if (type === "error" || type === "response.failed") {
        const msg = parseResponsesStreamError(parsed);
        if (msg) streamError = msg;
      }
    } catch {
      // Ignore partial or non-JSON SSE lines.
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split("\n")) processLine(line);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  return {
    reply: reply.trim(),
    error: streamError || undefined,
    model: model || undefined,
  };
}

export async function runAiChat(
  config: AiProviderConfig,
  systemPrompt: string,
  messages: AiMessage[],
  fetchImpl: typeof fetch = fetch,
  options?: AiCallOptions | AbortSignal,
): Promise<AiChatResult> {
  const signal = resolveAbortSignal(options);
  let target: ResolvedAiTarget;
  try {
    target = resolveAiTarget(config);
  } catch (err) {
    return {
      reply: err instanceof Error ? err.message : "Configuración de IA no válida.",
      model: "",
      offline: true,
    };
  }

  if (target.provider === "unconfigured") {
    return { reply: UNCONFIGURED_MSG, model: "", offline: true };
  }

  if (target.provider === "openai_oauth") {
    if (!target.configured || !target.accessToken) {
      return {
        reply: target.openaiOAuthError || "Inicia sesión con ChatGPT en Ajustes → Asistente IA.",
        model: target.model,
        offline: true,
      };
    }

    try {
      const res = await fetchImpl(`${target.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${target.accessToken}`,
        },
        signal,
        body: JSON.stringify({
          model: target.model,
          instructions: systemPrompt,
          input: buildResponsesInput(messages),
          store: false,
          stream: true,
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return {
          reply: friendlyOpenAiError(res.status, body, true),
          model: target.model,
          offline: true,
        };
      }
      if (!res.body) {
        return { reply: "Respuesta vacía de OpenAI.", model: target.model, offline: true };
      }
      const collected = await readResponsesSseReply(res.body, signal);
      if (collected.error && !collected.reply) {
        return { reply: collected.error, model: target.model, offline: true };
      }
      return {
        reply: collected.reply || "Sin respuesta del modelo.",
        model: collected.model || target.model,
        offline: false,
      };
    } catch (err) {
      return {
        reply: isAbortError(err, signal)
          ? "Solicitud cancelada."
          : "No se pudo conectar con ChatGPT OAuth (OpenAI).",
        model: target.model,
        offline: true,
      };
    }
  }

  const payloadMsgs = buildPayloadMessages(systemPrompt, messages);

  if (target.provider === "openai") {
    if (!target.configured) {
      return {
        reply: "Falta el secreto OPENAI_API_KEY en el servidor.",
        model: target.model,
        offline: true,
      };
    }

    try {
      const res = await fetchImpl(`${target.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${target.apiKey}`,
        },
        signal,
        // Omit temperature for compatibility with GPT-5 / GPT-6 / reasoning models.
        body: JSON.stringify({
          model: target.model,
          messages: payloadMsgs,
          stream: false,
          max_completion_tokens: 1024,
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return {
          reply: friendlyOpenAiError(res.status, body),
          model: target.model,
          offline: true,
        };
      }
      const data = (await res.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const reply = extractOpenAiContent(data?.choices?.[0]?.message?.content);
      return {
        reply: reply || "Sin respuesta del modelo.",
        model: data?.model || target.model,
        offline: false,
      };
    } catch (err) {
      return {
        reply: isAbortError(err, signal)
          ? "Solicitud cancelada."
          : "No se pudo conectar con la API de OpenAI.",
        model: target.model,
        offline: true,
      };
    }
  }

  if (!target.configured) {
    return {
      reply: "URL de Ollama sin configurar en Ajustes → Asistente IA.",
      model: target.model,
      offline: true,
    };
  }

  try {
    const res = await fetchImpl(`${target.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify(ollamaChatBody(target.model, payloadMsgs, { num_predict: 512 })),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        reply: `Error de conexión con Ollama (HTTP ${res.status})${body ? `: ${body.slice(0, 160)}` : ""}.`,
        model: target.model,
        offline: true,
      };
    }
    const data = (await res.json()) as {
      message?: { content?: string; thinking?: string };
      model?: string;
      error?: string;
    };
    if (data.error) {
      return {
        reply: `Error de Ollama: ${data.error}`,
        model: target.model,
        offline: true,
      };
    }
    return {
      reply: extractOllamaReply(data.message),
      model: data.model || target.model,
      offline: false,
    };
  } catch (err) {
    return {
      reply: isAbortError(err, signal)
        ? "Solicitud cancelada."
        : "No se puede conectar con Ollama. Comprueba que está activo y accesible desde el servidor.",
      model: target.model,
      offline: true,
    };
  }
}

export function buildNormalizedSseStream(
  body: ReadableStream<Uint8Array> | null,
  emitLine: (line: string, controller: ReadableStreamDefaultController<Uint8Array>, encoder: TextEncoder) => void,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const sseEncoder = new TextEncoder();
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let onAbort: (() => void) | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      if (!body) {
        controller.close();
        return;
      }
      if (signal?.aborted) {
        controller.close();
        return;
      }
      const reader = body.getReader();
      activeReader = reader;
      onAbort = () => {
        void reader.cancel().catch(() => {});
        try {
          controller.close();
        } catch {
          // Ignore if controller is already closed/errored.
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) emitLine(line, controller, sseEncoder);
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const line of buffer.split("\n")) emitLine(line, controller, sseEncoder);
        }
        try {
          controller.close();
        } catch {
          // Already closed on abort.
        }
      } catch (err) {
        if (isAbortError(err, signal)) {
          try {
            controller.close();
          } catch {
            // Already closed on abort.
          }
          return;
        }
        try {
          controller.error(err);
        } catch {
          // Ignore if controller already closed.
        }
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        activeReader = null;
      }
    },
    cancel() {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      return activeReader?.cancel().catch(() => {});
    },
  });
}

export async function streamAiChat(
  config: AiProviderConfig,
  systemPrompt: string,
  messages: AiMessage[],
  fetchImpl: typeof fetch = fetch,
  options?: AiCallOptions | AbortSignal,
): Promise<Response> {
  const signal = resolveAbortSignal(options);
  if (signal?.aborted) {
    return jsonErrorResponse("Solicitud cancelada.", 499);
  }
  let target: ResolvedAiTarget;
  try {
    target = resolveAiTarget(config);
  } catch (err) {
    return jsonErrorResponse(err instanceof Error ? err.message : "Configuración de IA no válida", 400);
  }

  if (target.provider === "unconfigured") {
    return jsonErrorResponse(UNCONFIGURED_MSG, 503);
  }

  if (target.provider === "openai_oauth") {
    if (!target.configured || !target.accessToken) {
      return jsonErrorResponse(
        target.openaiOAuthError || "Inicia sesión con ChatGPT en Ajustes → Asistente IA.",
        503,
      );
    }

    let upstream: Response;
    try {
      upstream = await fetchImpl(`${target.baseUrl}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${target.accessToken}`,
        },
        signal,
        body: JSON.stringify({
          model: target.model,
          instructions: systemPrompt,
          input: buildResponsesInput(messages),
          store: false,
          stream: true,
        }),
      });
    } catch (err) {
      if (isAbortError(err, signal)) {
        return jsonErrorResponse("Solicitud cancelada.", 499);
      }
      return jsonErrorResponse("No se pudo conectar con ChatGPT OAuth (OpenAI)", 502);
    }

    if (!upstream.ok) {
      const body = await upstream.text().catch(() => "");
      return jsonErrorResponse(friendlyOpenAiError(upstream.status, body, true), 502);
    }

    const stream = buildNormalizedSseStream(
      upstream.body,
      (line, controller, encoder) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) return;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === "[DONE]") return;
        try {
          const parsed = JSON.parse(payloadStr) as Record<string, unknown>;
          const type = String(parsed.type ?? "");
          if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
            if (parsed.delta) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ content: parsed.delta, thinking: "" })}\n\n`),
              );
            }
            return;
          }
          if (type === "error" || type === "response.failed") {
            const errMsg = parseResponsesStreamError(parsed);
            if (errMsg) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ content: `\n\n${errMsg}`, thinking: "" })}\n\n`),
              );
            }
          }
        } catch {
          // Ignore malformed or partial SSE frame.
        }
      },
      signal,
    );

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
      },
    });
  }

  const payloadMsgs = buildPayloadMessages(systemPrompt, messages);

  if (target.provider === "openai") {
    if (!target.configured) {
      return jsonErrorResponse("Falta el secreto OPENAI_API_KEY en el servidor.", 503);
    }

    let upstream: Response;
    try {
      upstream = await fetchImpl(`${target.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${target.apiKey}`,
        },
        signal,
        body: JSON.stringify({
          model: target.model,
          messages: payloadMsgs,
          stream: true,
          max_completion_tokens: 1024,
        }),
      });
    } catch (err) {
      if (isAbortError(err, signal)) {
        return jsonErrorResponse("Solicitud cancelada.", 499);
      }
      return jsonErrorResponse("No se pudo conectar con la API de OpenAI", 502);
    }

    if (!upstream.ok) {
      const body = await upstream.text().catch(() => "");
      return jsonErrorResponse(friendlyOpenAiError(upstream.status, body), 502);
    }

    const stream = buildNormalizedSseStream(
      upstream.body,
      (line, controller, encoder) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) return;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === "[DONE]") return;
        try {
          const parsed = JSON.parse(payloadStr) as {
            choices?: Array<{ delta?: { content?: unknown } }>;
          };
          const rawDelta = parsed?.choices?.[0]?.delta?.content;
          const content =
            typeof rawDelta === "string" ? rawDelta : extractOpenAiContent(rawDelta);
          if (content) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ content, thinking: "" })}\n\n`),
            );
          }
        } catch {
          // Ignore malformed or partial SSE frame.
        }
      },
      signal,
    );

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
      },
    });
  }

  if (!target.configured) {
    return jsonErrorResponse("URL de Ollama sin configurar en Ajustes → Asistente IA.", 503);
  }

  let upstream: Response;
  try {
    upstream = await fetchImpl(`${target.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        model: target.model,
        stream: true,
        think: false,
        messages: payloadMsgs,
        options: {
          temperature: 0.4,
          num_predict: 512,
        },
      }),
    });
  } catch (err) {
    if (isAbortError(err, signal)) {
      return jsonErrorResponse("Solicitud cancelada.", 499);
    }
    return jsonErrorResponse("No se pudo conectar con Ollama", 502);
  }

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => "");
    return jsonErrorResponse(
      `Error de Ollama: HTTP ${upstream.status}${errText ? ` ${errText.slice(0, 160)}` : ""}`,
      502,
    );
  }

  const stream = buildNormalizedSseStream(
    upstream.body,
    (line, controller, encoder) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as {
          message?: { content?: string; thinking?: string };
        };
        const content = parsed.message?.content ?? "";
        const thinking = parsed.message?.thinking ?? "";
        if (content || thinking) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ content, thinking })}\n\n`),
          );
        }
      } catch {
        // Ignore malformed NDJSON line.
      }
    },
    signal,
  );

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
    },
  });
}
