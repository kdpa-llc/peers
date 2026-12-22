/** The only traffic the optional connector may carry. Shared by the two ends
 * so a changed route on one end cannot turn this into a general HTTP proxy. */
import { randomBytes, sign, type KeyObject } from "node:crypto";

export const CONSENT_COOKIE = "__Host-peers-consent";
export const CALLBACKS = {
  claude: "https://claude.ai/api/mcp/auth_callback",
  grok: "https://www.cursor.com/agents/mcp/oauth/callback",
} as const;

export type RelayRequest = { service?: "grok"|"claude"; method: string; target: string; body: string; headers: Record<string,string> };
export type RelayReply = { status: number; body?: unknown; headers?: Record<string,string> };
export type Envelope = { message: string; signature: string };
export const WIRE_PREFIX = "peers-assistant-v1\n";
export const MAX_BODY = 24 * 1024;
export const MAX_ENVELOPE = 192 * 1024;

export function httpsOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 255 || !/^https:\/\/[a-z0-9.-]+$/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.origin === value && !url.port && url.hostname.includes(".") && !/^[\d.]+$/.test(url.hostname)
      && !url.hostname.endsWith(".localhost") && url.hostname.split(".").every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch { return false; }
}

export function route(method: string, target: string): string | undefined {
  if (typeof target !== "string" || target.length > 8192 || /[^\x21-\x7e]|#/.test(target)) return;
  if (method === "GET") {
    if (target === "/authorize" || target.startsWith("/authorize?")) return "/authorize";
    if (["/.well-known/oauth-protected-resource/mcp","/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server","/mcp"].includes(target)) return target;
  }
  if (method === "POST" && ["/authorize","/token","/revoke","/mcp"].includes(target)) return target;
  if (method === "DELETE" && target === "/mcp") return target;
  return;
}

export function serviceRoute(path: string): boolean {
  return path === "/mcp" || path === "/token" || path === "/revoke";
}

export function permittedHeaders(path: string, method: string): readonly string[] {
  const common = ["origin","content-type"];
  if (path === "/mcp") return [...common,"authorization","accept","mcp-protocol-version","mcp-method","mcp-name"];
  if (path === "/token" || path === "/revoke") return [...common,"authorization"];
  if (path === "/authorize" && method === "POST") return [...common,"cookie"];
  return common;
}

export function signedRequest(request: RelayRequest, origin: string, privateKey: KeyObject, at = Date.now()): Envelope {
  const message = JSON.stringify({...request,at,nonce:randomBytes(24).toString("base64url"),audience:origin+"/mcp"});
  return {message,signature:sign(null,Buffer.from(WIRE_PREFIX+message),privateKey).toString("base64url")};
}
