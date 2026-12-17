import {
  decodeBase64Chunked,
  encodeBase64,
  hmacSha256Hex,
  HttpError,
  timingSafeEqual,
} from "../db";
import type { Env } from "../types";

export type GowaStatus = {
  connected: boolean;
  logged_in: boolean;
  device_id: string;
  phone?: string;
};

const textEncoder = new TextEncoder();

function gowaConfig(env: Env): { baseUrl: string; authorization: string } {
  const baseUrl = (env.GOWA_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new HttpError("WhatsApp no está configurado por el administrador de Hexa", 503);
  }
  const username = env.GOWA_USERNAME || "";
  const password = env.GOWA_PASSWORD || "";
  const authorization =
    username || password
      ? `Basic ${encodeBase64(textEncoder.encode(`${username}:${password}`))}`
      : "";
  return { baseUrl, authorization };
}

async function gowaRequest(
  env: Env,
  path: string,
  init: RequestInit = {},
): Promise<Record<string, any>> {
  const { baseUrl, authorization } = gowaConfig(env);
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (authorization) headers.set("Authorization", authorization);
  if (init.body) headers.set("Content-Type", "application/json");

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new HttpError(
      `No se puede conectar con GOWA en ${baseUrl}: ${err instanceof Error ? err.message : "fallo de red"}`,
      502,
    );
  }

  const data = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (!response.ok) {
    const message = String(data.message || data.error || `HTTP ${response.status}`);
    const err = new HttpError(`GOWA: ${message}`, response.status >= 400 ? response.status : 502) as HttpError & {
      upstreamStatus?: number;
    };
    err.upstreamStatus = response.status;
    throw err;
  }
  return data;
}

async function gowaRequestBinary(
  env: Env,
  path: string,
  headersInit: HeadersInit = {},
): Promise<{ bytes: Uint8Array; mimeType: string; fileName?: string }> {
  const { baseUrl, authorization } = gowaConfig(env);
  const headers = new Headers(headersInit);
  headers.set("Accept", "application/octet-stream, application/json");
  if (authorization) headers.set("Authorization", authorization);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new HttpError(
      `No se puede descargar el multimedia desde GOWA: ${err instanceof Error ? err.message : "fallo de red"}`,
      502,
    );
  }

  const mimeType = response.headers.get("content-type") || "application/octet-stream";
  const disposition = response.headers.get("content-disposition") || "";
  const fileName = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  if (!response.ok) {
    throw new HttpError(`GOWA: HTTP ${response.status}`, response.status >= 400 ? response.status : 502);
  }

  if (mimeType.includes("application/json")) {
    const data = (await response.json()) as any;
    const result = data.results || data;
    const encoded = String(result.data_base64 || result.base64 || result.content_base64 || "");
    if (!encoded && result.file_url) {
      const fileUrl = new URL(String(result.file_url), `${baseUrl}/`);
      const configuredUrl = new URL(baseUrl);
      if (["localhost", "127.0.0.1", "::1"].includes(fileUrl.hostname)) {
        fileUrl.protocol = configuredUrl.protocol;
        fileUrl.hostname = configuredUrl.hostname;
        fileUrl.port = configuredUrl.port;
      }
      let fileResponse: Response;
      try {
        fileResponse = await fetch(fileUrl.toString(), {
          headers,
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        throw new HttpError(
          `GOWA devolvió una URL de archivo inaccesible (${fileUrl}): ${err instanceof Error ? err.message : "fallo de red"}`,
          502,
        );
      }
      if (!fileResponse.ok) {
        throw new HttpError(`GOWA no pudo descargar el archivo (HTTP ${fileResponse.status})`, 502);
      }
      return {
        bytes: new Uint8Array(await fileResponse.arrayBuffer()),
        mimeType: fileResponse.headers.get("content-type") || "application/octet-stream",
        fileName: result.filename || result.file_name,
      };
    }
    if (!encoded) {
      throw new HttpError("GOWA no devolvió el contenido multimedia", 502);
    }
    return {
      bytes: decodeBase64Chunked(encoded),
      mimeType: String(result.mime_type || result.mimetype || "application/octet-stream"),
      fileName: result.file_name || result.filename,
    };
  }

  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    mimeType,
    fileName,
  };
}

function unwrapResults<T = any>(data: any): T {
  const result = data?.results ?? data;
  return (result?.data ?? result) as T;
}

export function normalizeWhatsAppPhone(value: string): string {
  const clean = value.trim().replace(/[\s().-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(clean)) {
    throw new HttpError("Escribe el teléfono con prefijo internacional, por ejemplo +34600111222", 400);
  }
  return clean;
}

export function gowaDeviceId(companyId: number, userId: number): string {
  return `hexa-${companyId}-${userId}`;
}

export function resolveGowaDefaultDeviceId(env: Env): string {
  return (env.GOWA_DEVICE_ID || "").trim();
}

function isDeviceNotFound(err: unknown): boolean {
  const status = (err as { upstreamStatus?: number; status?: number })?.upstreamStatus ?? (err as { status?: number })?.status;
  return status === 404 || /not found|no encontrado/i.test(err instanceof Error ? err.message : String(err));
}

export async function verifyGowaWebhookSignature(
  env: Env,
  rawBody: string,
  receivedSignature: string | null,
): Promise<boolean> {
  const secret = (env.GOWA_WEBHOOK_SECRET || "").trim();
  if (!secret || !receivedSignature) return false;
  const expected = `sha256=${await hmacSha256Hex(secret, rawBody)}`;
  return timingSafeEqual(expected, receivedSignature);
}

export async function ensureGowaDevice(env: Env, deviceId: string): Promise<void> {
  try {
    await gowaRequest(env, `/devices/${encodeURIComponent(deviceId)}`);
  } catch (err) {
    if (!isDeviceNotFound(err)) throw err;
    await gowaRequest(env, "/devices", {
      method: "POST",
      body: JSON.stringify({ device_id: deviceId }),
    });
  }
}

export async function gowaStatus(env: Env, deviceId: string): Promise<GowaStatus> {
  try {
    const data = await gowaRequest(env, `/devices/${encodeURIComponent(deviceId)}/status`);
    const result = data.results || data;
    return {
      device_id: deviceId,
      connected: Boolean(result.connected ?? result.is_connected),
      logged_in: Boolean(result.logged_in ?? result.is_logged_in),
      phone: result.phone ? String(result.phone) : undefined,
    };
  } catch (err) {
    if (isDeviceNotFound(err)) {
      return { device_id: deviceId, connected: false, logged_in: false };
    }
    throw err;
  }
}

export async function gowaLoginQr(env: Env, deviceId: string): Promise<{ qr_url: string; qr_data?: string }> {
  await ensureGowaDevice(env, deviceId);
  const data = await gowaRequest(env, `/devices/${encodeURIComponent(deviceId)}/login`);
  const result = data.results || data;
  const qr_url = String(result.qr_link || result.qr_url || result.link || "");
  let qr_data = result.qr_code || result.qr ? String(result.qr_code || result.qr) : undefined;
  if (!qr_data && qr_url) {
    const { baseUrl, authorization } = gowaConfig(env);
    const headers = new Headers();
    if (authorization) headers.set("Authorization", authorization);
    const source = new URL(qr_url, `${baseUrl}/`);
    const imageUrl = new URL(`${source.pathname}${source.search}`, `${baseUrl}/`).toString();
    const image = await fetch(imageUrl, { headers, signal: AbortSignal.timeout(10_000) });
    if (image.ok) {
      const mime = image.headers.get("content-type") || "image/png";
      qr_data = `data:${mime};base64,${encodeBase64(new Uint8Array(await image.arrayBuffer()))}`;
    }
  }
  if (!qr_url && !qr_data) {
    throw new HttpError("GOWA no devolvió el código QR", 502);
  }
  return { qr_url: qr_data || qr_url, qr_data };
}

export async function gowaLogout(env: Env, deviceId: string): Promise<void> {
  await gowaRequest(env, `/devices/${encodeURIComponent(deviceId)}/logout`, { method: "POST" });
}

export async function gowaSendText(
  env: Env,
  deviceId: string,
  phone: string,
  message: string,
): Promise<{ message_id?: string }> {
  const text = message.trim();
  if (!text) throw new HttpError("El mensaje no puede estar vacío", 400);
  if (text.length > 4000) throw new HttpError("El mensaje supera los 4.000 caracteres", 400);
  const destination =
    phone.includes("@g.us") || phone.includes("@s.whatsapp.net")
      ? phone
      : `${normalizeWhatsAppPhone(phone).slice(1)}@s.whatsapp.net`;
  const data = await gowaRequest(env, "/send/message", {
    method: "POST",
    headers: { "X-Device-Id": deviceId },
    body: JSON.stringify({ phone: destination, message: text }),
  });
  const result = data.results || data;
  return { message_id: result.message_id ? String(result.message_id) : undefined };
}

export async function gowaSendExpenseTypePoll(env: Env, deviceId: string, phone: string): Promise<void> {
  const destination =
    phone.includes("@g.us") || phone.includes("@s.whatsapp.net")
      ? phone
      : `${normalizeWhatsAppPhone(phone).slice(1)}@s.whatsapp.net`;
  await gowaRequest(env, "/send/poll", {
    method: "POST",
    headers: { "X-Device-Id": deviceId },
    body: JSON.stringify({
      phone: destination,
      question: "¿Qué tipo de documento has enviado?",
      options: ["Ticket", "Factura", "Factura simplificada", "Abono", "Justificante"],
      max_answer: 1,
    }),
  });
}

export async function gowaListChats(env: Env, deviceId: string): Promise<any[]> {
  const data = await gowaRequest(env, "/chats?limit=50&has_media=true", {
    headers: { "X-Device-Id": deviceId },
  });
  const result = unwrapResults<any>(data);
  return Array.isArray(result) ? result : Array.isArray(result?.chats) ? result.chats : [];
}

export async function gowaGetChatMessages(env: Env, deviceId: string, chatJid: string): Promise<any[]> {
  const path = `/chat/${encodeURIComponent(chatJid)}/messages?limit=50&media_only=true`;
  const data = await gowaRequest(env, path, { headers: { "X-Device-Id": deviceId } });
  const result = unwrapResults<any>(data);
  return Array.isArray(result) ? result : Array.isArray(result?.messages) ? result.messages : [];
}

export async function gowaDownloadMessageMedia(
  env: Env,
  deviceId: string,
  messageId: string,
  phone: string,
): Promise<{ data_url: string; mime_type: string; name: string }> {
  const downloaded = await gowaRequestBinary(
    env,
    `/message/${encodeURIComponent(messageId)}/download?phone=${encodeURIComponent(phone)}`,
    { "X-Device-Id": deviceId },
  );
  const mime = downloaded.mimeType.split(";")[0] || "application/octet-stream";
  const extension = mime === "application/pdf" ? "pdf" : mime.split("/")[1]?.replace("jpeg", "jpg") || "bin";
  const rawName = downloaded.fileName || `whatsapp-${messageId}`;
  const name = /\.[a-z0-9]{2,8}$/i.test(rawName) ? rawName : `${rawName}.${extension}`;
  return {
    data_url: `data:${mime};base64,${encodeBase64(downloaded.bytes)}`,
    mime_type: mime,
    name,
  };
}

export async function gowaLatestMedia(env: Env, deviceId: string): Promise<{
  media: { data_url: string; mime_type: string; name: string };
  caption: string;
  from: string;
  message_id: string;
}> {
  const chats = await gowaListChats(env, deviceId);
  const candidates: any[] = [];
  for (const chat of chats.slice(0, 50)) {
    const jid = String(chat.jid || chat.chat_jid || chat.id || chat.phone || "");
    if (!jid) continue;
    const messages = await gowaGetChatMessages(env, deviceId, jid).catch(() => []);
    for (const message of messages) {
      const mediaType = String(message.media_type || message.type || message.message_type || "").toLowerCase();
      if (!message.id && !message.message_id) continue;
      const hasMedia =
        ["image", "document", "file", "pdf", "media"].some((kind) => mediaType.includes(kind)) ||
        Boolean(message.filename || message.url);
      if (!hasMedia) continue;
      const rawTimestamp = message.timestamp || message.time || message.created_at || 0;
      const timestamp = typeof rawTimestamp === "number" ? rawTimestamp : Date.parse(String(rawTimestamp)) || 0;
      candidates.push({ message, jid: String(message.chat_jid || jid), timestamp });
    }
  }
  candidates.sort((a, b) => b.timestamp - a.timestamp);
  const candidate = candidates[0];
  if (!candidate) {
    throw new HttpError("No hay imágenes o documentos nuevos en los chats de WhatsApp", 404);
  }
  const message = candidate.message;
  const messageId = String(message.id || message.message_id);
  const media = await gowaDownloadMessageMedia(env, deviceId, messageId, candidate.jid);
  return {
    media,
    caption: String(message.caption || message.content || message.body || message.text || ""),
    from: String(message.from || message.sender || candidate.jid),
    message_id: messageId,
  };
}
