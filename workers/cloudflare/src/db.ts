import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  normalizeAiProvider,
  sanitizeAiBaseUrl,
} from "../../../src/lib/ai/provider";
import {
  canAccessCompany,
  companiesForUser,
  companiesVisibleToUser,
  pickDefaultCompanyId,
} from "../../../src/lib/company/context";
import { extractExpenseHints } from "../../../src/lib/expenses/ocr";
import type { Company, ExpenseDocumentInput, UserRole } from "../../../src/lib/types";
import { isVatRate } from "../../../src/lib/vat";
import type {
  AuthenticatedSession,
  AuthUser,
  CompanyRow,
  D1Database,
  Env,
  SessionUserRow,
  UserRow,
  WorkerSettings,
} from "./types";

export { canAccessCompany, companiesForUser, companiesVisibleToUser, pickDefaultCompanyId };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 100;

export type PaginatedResult<T> = {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
};

export type PaginationArgs = {
  paginated: boolean;
  cursor: string | null;
  limit: number;
};

export function parsePaginationArgs(args: Record<string, unknown> = {}): PaginationArgs {
  const paginated =
    args.paginated === true || args.cursor !== undefined || args.limit !== undefined;
  let limit = DEFAULT_PAGE_LIMIT;
  if (args.limit !== undefined) {
    if (
      args.limit === null ||
      typeof args.limit === "boolean" ||
      (typeof args.limit === "string" && !args.limit.trim())
    ) {
      throw new HttpError("Límite de paginación no válido", 400, "invalid_limit");
    }
    const num = Number(args.limit);
    if (!Number.isFinite(num) || num <= 0) {
      throw new HttpError("Límite de paginación no válido", 400, "invalid_limit");
    }
    limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(num)));
  }
  if (args.cursor !== undefined && args.cursor !== null && typeof args.cursor !== "string") {
    throw new HttpError("Cursor de paginación no válido", 400, "invalid_cursor");
  }
  const cursor =
    typeof args.cursor === "string" && args.cursor.trim() ? args.cursor.trim() : null;
  return { paginated, cursor, limit };
}

export function parseOperatorPagination(url: URL): PaginationArgs {
  const hasCursor = url.searchParams.has("cursor");
  const hasLimit = url.searchParams.has("limit");
  const hasPaginated =
    url.searchParams.get("paginated") === "1" || url.searchParams.get("paginated") === "true";
  const paginated = hasCursor || hasLimit || hasPaginated;
  let limit = DEFAULT_PAGE_LIMIT;
  if (hasLimit) {
    const rawLimit = url.searchParams.get("limit")?.trim() ?? "";
    const num = Number(rawLimit);
    if (!rawLimit || !Number.isFinite(num) || num <= 0) {
      throw new HttpError("Límite de paginación no válido", 400, "invalid_limit");
    }
    limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(num)));
  }
  const rawCursor = url.searchParams.get("cursor")?.trim() ?? "";
  return {
    paginated,
    cursor: rawCursor || null,
    limit,
  };
}

export type CursorFieldType = "string" | "int" | "positive_int" | "number";
export type CursorSchema = Record<string, CursorFieldType>;
type CursorFieldValue<K extends CursorFieldType> = K extends "string" ? string : number;
export type DecodedCursor<S extends CursorSchema> = {
  [K in keyof S]: CursorFieldValue<S[K]>;
};

export function encodeCursor(payload: Record<string, unknown>): string {
  return encodeBase64(encoder.encode(JSON.stringify(payload)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function decodeCursor<const S extends CursorSchema>(
  cursor: string | null | undefined,
  schema: S,
): DecodedCursor<S> | null {
  if (!cursor || typeof cursor !== "string" || !cursor.trim()) return null;
  try {
    const bytes = decodeBase64Chunked(cursor.trim());
    const parsed = JSON.parse(decoder.decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError("Cursor de paginación no válido", 400, "invalid_cursor");
    }
    const record = parsed as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!(key in schema)) {
        throw new HttpError("Cursor de paginación no válido", 400, "invalid_cursor");
      }
    }
    for (const [key, kind] of Object.entries(schema)) {
      const val = record[key];
      const valid =
        kind === "string"
          ? typeof val === "string"
          : kind === "int"
            ? typeof val === "number" && Number.isInteger(val)
            : kind === "positive_int"
              ? typeof val === "number" && Number.isInteger(val) && val > 0
              : typeof val === "number" && Number.isFinite(val);
      if (!valid) {
        throw new HttpError("Cursor de paginación no válido", 400, "invalid_cursor");
      }
    }
    return record as DecodedCursor<S>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError("Cursor de paginación no válido", 400, "invalid_cursor");
  }
}

export async function collectAllKeysetPages<T>(
  fetchPage: (cursor: string | null, limit: number) => Promise<PaginatedResult<T>>,
  pageSize = MAX_PAGE_LIMIT,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  do {
    const page = await fetchPage(cursor, pageSize);
    all.push(...page.items);
    if (!page.has_more || !page.next_cursor) break;
    if (seenCursors.has(page.next_cursor)) break;
    seenCursors.add(page.next_cursor);
    cursor = page.next_cursor;
  } while (true);
  return all;
}

export function combineAbortAndTimeout(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

export function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  return Response.json(data, { status, headers });
}

export function errorResponse(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return json({ error: message, ...(extra ?? {}) }, status);
}

export function toIso(value: unknown): string {
  if (value == null || value === "") return "";
  if (value instanceof Date) return value.toISOString();
  const str = String(value).trim();
  if (!str) return "";
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(str)) {
    return `${str.replace(" ", "T")}Z`;
  }
  return str;
}

export function parseJsonArray<T = unknown>(value: unknown, fallback: T[] = []): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== "string" || !value.trim()) return fallback;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

export function parseJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  value: unknown,
  fallback: T = {} as T,
): T {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as T;
  }
  if (typeof value !== "string" || !value.trim()) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Split large ID lists into chunks of <= 50 to stay well under D1's 100 bind-param limit. */
export function chunkArray<T>(items: readonly T[], size = 50): T[][] {
  const chunkSize = Math.max(1, Math.min(50, Math.trunc(size)));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Memory-safe chunked Base64 decoder for Cloudflare Workers (128 MB isolate RAM limit).
 * Allocates a single exact-size Uint8Array and decodes in 64 KiB character slices.
 */
export function decodeBase64Chunked(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!clean) return new Uint8Array(0);
  const rem = clean.length % 4;
  if (rem === 1) throw new HttpError("Contenido base64 no válido", 400);
  const padded = rem === 0 ? clean : `${clean}${"=".repeat(4 - rem)}`;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) {
    throw new HttpError("Contenido base64 no válido", 400);
  }
  const padding = padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0;
  const outLength = (padded.length / 4) * 3 - padding;
  const out = new Uint8Array(outLength);

  // 65,536 chars is divisible by 4, producing 49,152 bytes per iteration with zero intermediate full-buffer copies.
  const CHAR_CHUNK = 65_536;
  let outOffset = 0;
  for (let offset = 0; offset < padded.length; offset += CHAR_CHUNK) {
    const slice = padded.slice(offset, offset + CHAR_CHUNK);
    const binary = atob(slice);
    for (let i = 0; i < binary.length; i++) {
      out[outOffset++] = binary.charCodeAt(i);
    }
  }
  return out;
}

/** Chunked Base64 encoder that avoids call-stack limits and intermediate padding. */
export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  // 24,576 is a multiple of 3, so every non-final chunk encodes without '=' padding.
  const BYTE_CHUNK = 24_576;
  const SUB_SLICE = 8_192;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BYTE_CHUNK) {
    const end = Math.min(offset + BYTE_CHUNK, bytes.length);
    let binary = "";
    for (let i = offset; i < end; i += SUB_SLICE) {
      const sub = bytes.subarray(i, Math.min(i + SUB_SLICE, end));
      binary += String.fromCharCode(...sub);
    }
    parts.push(btoa(binary));
  }
  return parts.join("");
}

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < view.length; i++) {
    out += view[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(value: string): Uint8Array {
  if (!value || value.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new HttpError("Formato hexadecimal inválido", 400);
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return hex(sig);
}

export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i]! ^ bBytes[i]!;
  }
  return diff === 0;
}

export async function tokenHash(token: string): Promise<string> {
  return sha256Hex(`session:${token}`);
}

export async function hashCredential(secret: string): Promise<string> {
  const value = secret.trim();
  if (!value) throw new HttpError("Credencial vacía", 400);
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const salt = hex(bytes);
  return `v1$${salt}$${await sha256Hex(`${salt}:${value}`)}`;
}

export async function verifyCredential(secret: string, stored: string): Promise<boolean> {
  const [version, salt, expected] = stored.split("$");
  return version === "v1" && !!salt && expected === (await sha256Hex(`${salt}:${secret.trim()}`));
}

export function generateTemporaryPassword(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => chars[byte % chars.length]).join("");
}

export function permanentPasswordError(password: string): string | null {
  const value = password.trim();
  if (value.length < 8) return "La contraseña debe tener al menos 8 caracteres";
  if (value.length > 128) return "La contraseña es demasiado larga";
  return null;
}

export function oauthMasterKey(env: Env): string {
  return (
    env.OPENAI_OAUTH_ENCRYPTION_KEY ||
    env.HEXA_MASTER_ENCRYPTION_KEY ||
    env.STRIPE_ENCRYPTION_KEY ||
    env.MASTER_ENCRYPTION_KEY ||
    ""
  ).trim();
}

export function pluginMasterKey(env: Env): string {
  return (
    env.STRIPE_ENCRYPTION_KEY ||
    env.HEXA_MASTER_ENCRYPTION_KEY ||
    env.MASTER_ENCRYPTION_KEY ||
    env.OPENAI_OAUTH_ENCRYPTION_KEY ||
    ""
  ).trim();
}

async function deriveAes256GcmKey(masterKey: string): Promise<CryptoKey> {
  const trimmed = masterKey.trim();
  if (!trimmed) {
    throw new HttpError(
      "Clave maestra de cifrado no configurada en el servidor (STRIPE_ENCRYPTION_KEY / HEXA_MASTER_ENCRYPTION_KEY)",
      503,
    );
  }
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(trimmed));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/**
 * Encrypts a secret with AES-256-GCM using the `ivHex:authTagHex:ciphertextHex` format,
 * byte-compatible with Node's `src/lib/plugins/secret-vault.ts`.
 */
export async function encryptSecret(plaintext: string, masterKey: string): Promise<string> {
  if (!plaintext || typeof plaintext !== "string" || !plaintext.trim()) {
    throw new HttpError("El secreto a cifrar no puede estar vacío", 400);
  }
  const key = await deriveAes256GcmKey(masterKey);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), tagLength: 128 },
      key,
      toArrayBuffer(encoder.encode(plaintext.trim())),
    ),
  );
  const ciphertext = sealed.subarray(0, sealed.length - 16);
  const authTag = sealed.subarray(sealed.length - 16);
  return `${hex(iv)}:${hex(authTag)}:${hex(ciphertext)}`;
}

/**
 * Decrypts a secret produced by `encryptSecret` (`ivHex:authTagHex:ciphertextHex`).
 */
export async function decryptSecret(cipherText: string, masterKey: string): Promise<string> {
  if (!cipherText || typeof cipherText !== "string" || !cipherText.trim()) {
    throw new HttpError("No hay secreto cifrado almacenado", 400);
  }
  const key = await deriveAes256GcmKey(masterKey);
  const parts = cipherText.trim().split(":");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new HttpError("Formato de secreto cifrado inválido", 400);
  }
  try {
    const iv = hexToBytes(parts[0]);
    const authTag = hexToBytes(parts[1]);
    const encrypted = hexToBytes(parts[2]);
    const sealed = new Uint8Array(encrypted.length + authTag.length);
    sealed.set(encrypted, 0);
    sealed.set(authTag, encrypted.length);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), tagLength: 128 },
      key,
      toArrayBuffer(sealed),
    );
    return decoder.decode(plain);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError("Error al descifrar el secreto: clave o integridad no válida", 500);
  }
}

export const PUBLIC_COMMANDS = new Set(["public_meta", "login", "logout", "session_me"]);

export const CLIENT_RPC_COMMANDS = new Set([
  "logout",
  "session_me",
  "complete_forced_password_change",
  "change_own_pin",
  "portal_list_projects",
  "portal_get_project",
  "portal_create_request",
  "portal_add_request_message",
  "portal_validate_task",
]);

export function bearerToken(request: Request, args: Record<string, unknown> = {}): string | null {
  const value = request.headers.get("Authorization");
  if (value?.startsWith("Bearer ")) return value.slice(7);
  return typeof args.token === "string" ? args.token : null;
}

export function publicUser(
  user: UserRow,
  companyIds?: number[],
  projectIds?: number[],
): AuthUser {
  const safe: AuthUser = {
    id: Number(user.id),
    username: String(user.username),
    display_name: String(user.display_name),
    phone: String(user.phone ?? ""),
    avatar_data_url: String(user.avatar_data_url ?? ""),
    role: (user.role === "cliente" || user.role === "cajero" ? user.role : "admin") as UserRole,
    active: !!user.active,
    created_at: toIso(user.created_at),
    must_change_password: !!user.must_change_password,
    temp_password_issued_at: user.temp_password_issued_at ? toIso(user.temp_password_issued_at) : null,
    is_master: !!user.is_master,
  };
  if (companyIds !== undefined) safe.company_ids = companyIds;
  if (projectIds !== undefined) safe.project_ids = projectIds;
  return safe;
}

export function formatCompanyRow(row: CompanyRow | Record<string, unknown>): Company {
  const kindRaw = String(row.kind ?? "generic");
  const kind = kindRaw === "retail_secondhand" || kindRaw === "software_studio" ? kindRaw : "generic";
  const entityRaw = String(row.entity_type ?? "otra");
  const entity_type =
    entityRaw === "autonomo" || entityRaw === "sl" || entityRaw === "sa" || entityRaw === "cooperativa"
      ? entityRaw
      : "otra";
  return {
    id: Number(row.id),
    code: String(row.code ?? ""),
    legal_name: String(row.legal_name ?? ""),
    trade_name: String(row.trade_name ?? ""),
    nif: String(row.nif ?? ""),
    kind,
    entity_type,
    address: String(row.address ?? ""),
    postal_code: String(row.postal_code ?? ""),
    city: String(row.city ?? ""),
    province: String(row.province ?? ""),
    country: String(row.country ?? "España") || "España",
    email: String(row.email ?? ""),
    phone: String(row.phone ?? ""),
    logo_data_url: String(row.logo_data_url ?? ""),
    active: !!row.active,
    created_at: toIso(row.created_at),
  };
}

export async function loadSessionRow(env: Env, token: string | null): Promise<SessionUserRow | null> {
  if (!token) return null;
  return env.DB.prepare(
    `SELECT u.*, s.active_company_id
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?
       AND datetime(s.expires_at) > CURRENT_TIMESTAMP`,
  )
    .bind(await tokenHash(token))
    .first<SessionUserRow>();
}

export async function authenticate(
  env: Env,
  request: Request,
  args: Record<string, unknown> = {},
): Promise<SessionUserRow> {
  const current = await loadSessionRow(env, bearerToken(request, args));
  if (!current || !current.active) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  return current;
}

export async function requireAuth(
  env: Env,
  request: Request,
  args: Record<string, unknown> = {},
): Promise<AuthenticatedSession> {
  const token = bearerToken(request, args);
  const rawUser = await loadSessionRow(env, token);
  if (!rawUser || !rawUser.active || !token) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  const activeCompanyId = rawUser.active_company_id == null ? null : Number(rawUser.active_company_id);
  return {
    user: publicUser(rawUser),
    rawUser,
    token,
    active_company_id: activeCompanyId,
  };
}

export function requireAdmin(user: { role: string }): void {
  if (user.role !== "admin") {
    throw new HttpError("Se requieren permisos de administrador", 403);
  }
}

export function requireAdminProjectManagement(user: { role: string; is_master?: boolean | number }): void {
  if (user.role !== "admin" && !user.is_master) {
    throw new HttpError("Solo los administradores pueden gestionar proyectos.", 403);
  }
}

export function requireAdminCategoryManagement(user: { role: string; is_master?: boolean | number }): void {
  if (user.role !== "admin" && !user.is_master) {
    throw new HttpError("Solo los administradores pueden gestionar categorías.", 403);
  }
}

export function assertRpcAccess(cmd: string, user: { role: string } | null): void {
  if (PUBLIC_COMMANDS.has(cmd)) return;
  if (!user) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  if (user.role === "cliente" && !CLIENT_RPC_COMMANDS.has(cmd)) {
    throw new HttpError("Este perfil solo puede acceder al portal de cliente.", 403);
  }
}

export async function canUserAccessCompany(
  env: Env,
  user: { id: number; is_master?: boolean | number },
  companyId: number,
): Promise<boolean> {
  if (!Number.isInteger(companyId) || companyId <= 0) return false;
  const company = await env.DB.prepare("SELECT * FROM companies WHERE id=?")
    .bind(companyId)
    .first<CompanyRow>();
  if (!company || !company.active) return false;
  if (user.is_master) return true;
  const member = await env.DB.prepare("SELECT 1 FROM company_members WHERE user_id=? AND company_id=?")
    .bind(user.id, companyId)
    .first();
  return Boolean(member);
}

export async function requireActiveCompany(
  env: Env,
  user: { id: number; active_company_id: number | null; is_master?: boolean | number },
  token?: string | null,
): Promise<number> {
  const preferred = user.active_company_id == null ? null : Number(user.active_company_id);
  if (preferred != null && preferred > 0) {
    if (user.is_master) {
      const comp = await env.DB.prepare("SELECT * FROM companies WHERE id=?")
        .bind(preferred)
        .first<CompanyRow>();
      if (comp && comp.active) return preferred;
    } else {
      const member = await env.DB.prepare("SELECT 1 FROM company_members WHERE user_id=? AND company_id=?")
        .bind(user.id, preferred)
        .first();
      if (member) {
        const comp = await env.DB.prepare("SELECT * FROM companies WHERE id=?")
          .bind(preferred)
          .first<CompanyRow>();
        if (comp && comp.active) return preferred;
      }
    }
  }

  const accessibleRows: CompanyRow[] = [];
  let afterId = 0;
  while (true) {
    const page = await env.DB.prepare(
      `SELECT c.id, c.code, c.legal_name, c.trade_name, c.nif, c.kind, c.entity_type,
              c.address, c.postal_code, c.city, c.province, c.country, c.email, c.phone, c.active, c.created_at
       FROM companies c
       JOIN company_members m ON m.company_id = c.id
       WHERE m.user_id = ? AND c.active = 1 AND c.id > ?
       ORDER BY c.id ASC
       LIMIT ?`,
    )
      .bind(user.id, afterId, MAX_PAGE_LIMIT)
      .all<CompanyRow>();
    accessibleRows.push(...page.results);
    if (page.results.length < MAX_PAGE_LIMIT) break;
    const nextAfterId = Number(page.results[page.results.length - 1]?.id ?? 0);
    if (nextAfterId <= afterId) break;
    afterId = nextAfterId;
  }
  const accessible = accessibleRows.map(formatCompanyRow);
  let resolved = pickDefaultCompanyId(accessible, preferred);
  if (resolved == null && user.is_master) {
    const firstActive = await env.DB.prepare("SELECT id FROM companies WHERE active = 1 ORDER BY id LIMIT 1")
      .first<{ id: number }>();
    resolved = firstActive?.id != null ? Number(firstActive.id) : null;
  }
  if (resolved == null) {
    throw new HttpError("Sin empresa asignada al usuario", 403);
  }
  if (preferred !== resolved && token) {
    await env.DB.prepare("UPDATE sessions SET active_company_id=? WHERE token_hash=?")
      .bind(resolved, await tokenHash(token))
      .run();
  }
  return resolved;
}

export function companySettingKey(companyId: number, key: string): string {
  return `company:${companyId}:${key}`;
}

export async function readSettings(
  db: D1Database,
  companyId: number,
  env?: Partial<Env>,
): Promise<WorkerSettings> {
  const settingsRows: { key: string; value: string }[] = [];
  const loadSettingsRows = async () => {
    let afterKey = "";
    while (true) {
      const page = await db
        .prepare("SELECT key, value FROM settings WHERE key > ? ORDER BY key ASC LIMIT ?")
        .bind(afterKey, MAX_PAGE_LIMIT)
        .all<{ key: string; value: string }>();
      settingsRows.push(...page.results);
      if (page.results.length < MAX_PAGE_LIMIT) break;
      const nextKey = String(page.results[page.results.length - 1]?.key ?? "");
      if (!nextKey || nextKey <= afterKey) break;
      afterKey = nextKey;
    }
  };
  const [, companyRow] = await Promise.all([
    loadSettingsRows(),
    companyId > 0
      ? db.prepare("SELECT trade_name FROM companies WHERE id = ?").bind(companyId).first<{ trade_name?: string }>()
      : Promise.resolve(null),
  ]);

  const raw = Object.fromEntries(settingsRows.map((row) => [row.key, row.value]));
  const getVal = (key: string, fallback = ""): string =>
    raw[companySettingKey(companyId, key)] ?? raw[key] ?? fallback;

  const vatNum = Number(getVal("default_vat", "21"));
  const idleNum = Number(getVal("idle_timeout_minutes", "15"));

  const goals = parseJsonObject<Record<string, number>>(getVal("monthly_economic_goals", "{}"), {});
  const rawFinancing = parseJsonObject<Record<string, unknown>>(getVal("company_financing", "{}"), {});

  return {
    shop_name: String(companyRow?.trade_name || getVal("shop_name", "Hexa") || "Hexa"),
    ollama_model: String(getVal("ollama_model", "")),
    // Keep default ollama_url empty in Cloudflare Workers so unconfigured instances report "unconfigured".
    ollama_url: String(getVal("ollama_url", "")),
    ai_provider: normalizeAiProvider(getVal("ai_provider", "auto")),
    openai_model: String(getVal("openai_model", "") || env?.OPENAI_MODEL || DEFAULT_OPENAI_MODEL),
    openai_base_url: String(getVal("openai_base_url", "") || env?.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL),
    openai_oauth_client_id: String(getVal("openai_oauth_client_id", "") || env?.OPENAI_OAUTH_CLIENT_ID || "").trim(),
    default_vat: isVatRate(vatNum) ? vatNum : 21,
    idle_timeout_minutes: Number.isInteger(idleNum) && idleNum >= 0 && idleNum <= 480 ? idleNum : 15,
    last_backup_at: getVal("last_backup_at", "") || null,
    monthly_economic_goals: goals,
    company_financing: {
      founders: Array.isArray(rawFinancing.founders) ? rawFinancing.founders : [],
      investors: Array.isArray(rawFinancing.investors) ? rawFinancing.investors : [],
      rounds: Array.isArray(rawFinancing.rounds) ? rawFinancing.rounds : [],
      loans: Array.isArray(rawFinancing.loans) ? rawFinancing.loans : [],
    },
  };
}

export async function writeSetting(
  db: D1Database,
  companyId: number,
  key: string,
  value: string,
): Promise<void> {
  await db
    .prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(companySettingKey(companyId, key), value)
    .run();
}

function parseVisionJson(content: string, caption: string): Partial<ExpenseDocumentInput> {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    const parsed = JSON.parse(trimmed) as Partial<ExpenseDocumentInput>;
    return {
      ...parsed,
      ocr_confidence: Math.max(0, Math.min(1, Number(parsed.ocr_confidence ?? 0.8))),
    };
  } catch {
    return extractExpenseHints(caption);
  }
}

export async function extractExpenseFromImage(
  dataUrl: string,
  caption = "",
  options: {
    baseUrl?: string;
    model?: string;
    env?: Env;
    settings?: WorkerSettings;
    openaiOAuthToken?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Partial<ExpenseDocumentInput>> {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl.trim());
  if (!match) {
    throw new HttpError("La imagen recibida no tiene un formato válido", 400);
  }
  const mimeType = match[1]!.toLowerCase();
  if (!mimeType.startsWith("image/")) {
    throw new HttpError("El análisis visual automático solo admite imágenes; revisa el PDF manualmente.", 400);
  }

  const promptText = `Lee esta factura o ticket y devuelve SOLO JSON con estas claves: title, supplier_name, supplier_tax_id, invoice_number, issued_at (AAAA-MM-DD), base_cents, vat_cents, total_cents, notes, ocr_confidence. Si un dato no aparece usa cadena vacía, null o 0. No inventes datos. Texto adicional: ${caption}`;

  const rawOllamaUrl = (options.baseUrl ?? options.settings?.ollama_url ?? "").trim();
  const ollamaUrl = rawOllamaUrl ? sanitizeAiBaseUrl(rawOllamaUrl, "", { allowHttp: true }) : "";

  if (ollamaUrl) {
    const model = (options.model || "llama3.2-vision").trim();
    const { signal, cleanup } = combineAbortAndTimeout(90_000, options.signal);
    let response: Response;
    try {
      response = await fetch(`${ollamaUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          model,
          stream: false,
          think: false,
          format: "json",
          messages: [
            {
              role: "user",
              content: promptText,
              images: [match[2]],
            },
          ],
          options: { temperature: 0, num_predict: 300 },
        }),
      });
    } catch (err) {
      throw new HttpError(
        `No se puede conectar con Ollama Vision en ${ollamaUrl}: ${err instanceof Error ? err.message : "fallo de red"}`,
        options.signal?.aborted ? 499 : 503,
      );
    } finally {
      cleanup();
    }
    if (!response.ok) {
      throw new HttpError(`No se pudo ejecutar OCR/visión (HTTP ${response.status})`, 502);
    }
    const payload = (await response.json().catch(() => ({}))) as { message?: { content?: string } };
    return parseVisionJson(String(payload?.message?.content ?? ""), caption);
  }

  const apiKey = (options.env?.OPENAI_API_KEY ?? "").trim();
  const oauthToken = (options.openaiOAuthToken ?? "").trim();
  if (apiKey || oauthToken) {
    const baseUrl = sanitizeAiBaseUrl(
      options.settings?.openai_base_url || options.env?.OPENAI_BASE_URL,
      DEFAULT_OPENAI_BASE_URL,
    );
    const model = (
      options.env?.OPENAI_VISION_MODEL ||
      options.model ||
      options.settings?.openai_model ||
      options.env?.OPENAI_MODEL ||
      DEFAULT_OPENAI_MODEL
    ).trim();

    if (apiKey) {
      const { signal, cleanup } = combineAbortAndTimeout(90_000, options.signal);
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          signal,
          body: JSON.stringify({
            model,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: promptText },
                  { type: "image_url", image_url: { url: dataUrl } },
                ],
              },
            ],
            response_format: { type: "json_object" },
            max_completion_tokens: 400,
          }),
        });
      } catch (err) {
        throw new HttpError(
          `No se pudo conectar con OpenAI Vision: ${err instanceof Error ? err.message : "fallo de red"}`,
          options.signal?.aborted ? 499 : 503,
        );
      } finally {
        cleanup();
      }
      if (!response.ok) {
        throw new HttpError(`No se pudo ejecutar OCR/visión con OpenAI (HTTP ${response.status})`, 502);
      }
      const data = (await response.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return parseVisionJson(String(data?.choices?.[0]?.message?.content ?? ""), caption);
    }

    const { signal, cleanup } = combineAbortAndTimeout(90_000, options.signal);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${oauthToken}`,
        },
        signal,
        body: JSON.stringify({
          model,
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: promptText },
                { type: "input_image", image_url: dataUrl },
              ],
            },
          ],
          store: false,
          stream: false,
        }),
      });
    } catch (err) {
      throw new HttpError(
        `No se pudo conectar con ChatGPT OAuth Vision: ${err instanceof Error ? err.message : "fallo de red"}`,
        options.signal?.aborted ? 499 : 503,
      );
    } finally {
      cleanup();
    }
    if (!response.ok) {
      throw new HttpError(`No se pudo ejecutar OCR/visión con ChatGPT OAuth (HTTP ${response.status})`, 502);
    }
    const data = (await response.json().catch(() => ({}))) as {
      output_text?: string;
      output?: Array<{ content?: Array<{ text?: string }> }>;
    };
    const text =
      data.output_text ||
      data.output?.flatMap((item) => item.content ?? []).map((part) => part.text ?? "").join("") ||
      "";
    return parseVisionJson(text, caption);
  }

  throw new HttpError("El lector automático con IA no está configurado en el servidor.", 503);
}

export async function transcribeAudio(env: Env, dataUrl: string, fileName: string): Promise<string> {
  const endpoint = (env.HEXA_TRANSCRIPTION_URL || "").trim();
  if (!endpoint) {
    throw new HttpError("La transcripción de audio no está configurada", 503);
  }
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) {
    throw new HttpError("El audio descargado no tiene un formato válido", 400);
  }
  const mimeType = match[1]!;
  const bytes = decodeBase64Chunked(match[2]!);
  const form = new FormData();
  form.append("file", new Blob([toArrayBuffer(bytes)], { type: mimeType }), fileName || "audio.ogg");
  form.append("model", (env.HEXA_TRANSCRIPTION_MODEL || "whisper-1").trim());
  form.append("language", "es");

  const headers = new Headers();
  const apiKey = (env.HEXA_TRANSCRIPTION_API_KEY || "").trim();
  if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    throw new HttpError(
      `No se puede conectar con el transcriptor: ${err instanceof Error ? err.message : "fallo de red"}`,
      503,
    );
  }
  const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new HttpError(
      String(result.error || result.message || `El transcriptor respondió HTTP ${response.status}`),
      502,
    );
  }
  const text = String(result.text || result.transcription || "").trim();
  if (!text) {
    throw new HttpError("El transcriptor no devolvió texto", 502);
  }
  return text.slice(0, 5000);
}
