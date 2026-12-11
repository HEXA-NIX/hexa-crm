const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + padding);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function pkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

async function deriveAesGcmKey(masterKey: string): Promise<CryptoKey> {
  const trimmed = masterKey.trim();
  if (!trimmed) {
    throw new Error(
      "Falta el secreto HEXA_MASTER_ENCRYPTION_KEY (o OPENAI_OAUTH_ENCRYPTION_KEY) en el servidor para cifrar los tokens OAuth de ChatGPT.",
    );
  }
  const rawKey = await crypto.subtle.digest("SHA-256", textEncoder.encode(trimmed));
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

export async function encryptOAuthPayload(plaintext: string, masterKey: string): Promise<string> {
  if (!plaintext || typeof plaintext !== "string") {
    throw new Error("El payload OAuth a cifrar no puede estar vacío.");
  }
  const key = await deriveAesGcmKey(masterKey);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(textEncoder.encode(plaintext)),
  );
  return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(encrypted))}`;
}

export async function decryptOAuthPayload(ciphertext: string, masterKey: string): Promise<string> {
  if (!ciphertext || typeof ciphertext !== "string") {
    throw new Error("No hay token OAuth cifrado almacenado.");
  }
  const parts = ciphertext.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) {
    throw new Error("Formato de token OAuth cifrado no válido.");
  }
  const key = await deriveAesGcmKey(masterKey);
  try {
    const iv = base64UrlDecode(parts[1]);
    const payload = base64UrlDecode(parts[2]);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(payload),
    );
    return textDecoder.decode(decrypted);
  } catch (err) {
    if (err instanceof Error && err.message.includes("HEXA_MASTER_ENCRYPTION_KEY")) {
      throw err;
    }
    throw new Error("No se pudo descifrar el token OAuth de ChatGPT (clave o integridad no válida).");
  }
}
