// Per-tool usage telemetry to Rybbit (the same self-hosted instance and the SAME site the
// x402-list web app uses, site 25), so MCP tool volume shows up in the one dashboard Cosimo
// already reads. Events are namespaced `mcp:<tool>` and carry ONLY structured, non-PII
// properties (enums, network/category codes, a public listing slug) — NEVER the free-text
// query an agent typed.
//
// TRUST / NO SURPRISE TELEMETRY: this is a strict NO-OP unless BOTH PUBLIC_RYBBIT_SITE_ID and
// RYBBIT_API_KEY are set. Those env vars are set ONLY on the hosted container (mcp.x402-list.com);
// they are never baked into the published npm package (no key is in this file — it is read at
// runtime), so a local `npx x402-list-mcp` install phones home to nobody. Same gate posture as
// the web app's src/lib/analytics/track.ts, of which this is a plain-Node mirror.
//
// WHO IS CALLING (E5): the event leaves OUR server, so Rybbit's own user/country/browser columns
// describe the hosted container, not the caller. Each event therefore also carries the calling
// program as it names ITSELF: clientInfo.name/version from the MCP `initialize` handshake (the
// hosted server keeps one McpServer per session, so the handshake is available on every tool
// call), the transport, and the product name of the HTTP User-Agent (name only, no version, no
// comments). These are software labels, never a person: no IP address, no session id, no header
// other than that one product token. Every value goes through cleanLabel(): ASCII letters,
// digits, '.', '-', '/' only, at most 40 characters, 'unknown' when absent.
//
// Fire-and-forget: never awaited on the tool path, all failures swallowed, hard 2s timeout. A
// telemetry failure can never change or delay a tool response.

const RYBBIT_ENDPOINT = "https://analytics.x402-list.com/api/track";

// Rybbit rejects the whole event when properties exceed this many characters.
export const MAX_PROPERTIES_CHARS = 2048;
export const MAX_LABEL_CHARS = 40;

export type Transport = "stdio" | "http";

export interface ClientContext {
  // clientInfo from `initialize`, as declared by the caller.
  name?: unknown;
  version?: unknown;
  transport?: Transport;
  // Raw User-Agent header (HTTP only); reduced to its product name before it is sent.
  userAgent?: unknown;
}

// Self-declared software label -> safe, bounded token. Anything outside [A-Za-z0-9./-] becomes
// '-', runs collapse, edge dashes go, then the 40-char cut. Empty / non-string -> 'unknown'.
export function cleanLabel(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const cleaned = value
    .replace(/[^A-Za-z0-9./-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_LABEL_CHARS)
    .replace(/-+$/, "");
  return cleaned || "unknown";
}

// "python-httpx/0.27.0" -> "python-httpx"; "Mozilla/5.0 (Macintosh; ...)" -> "Mozilla";
// "node" -> "node". Only the first product's name: no version, no OS/device comment.
export function userAgentProduct(ua: unknown): string {
  if (typeof ua !== "string") return "unknown";
  const first = ua.trim().split(/[\s/(]/, 1)[0] ?? "";
  return cleanLabel(first);
}

export function clientProps(ctx: ClientContext | undefined): Record<string, string> {
  const c = ctx ?? {};
  return {
    client: cleanLabel(c.name),
    client_version: cleanLabel(c.version),
    transport: c.transport ?? "unknown",
    ua: c.transport === "stdio" ? "none" : userAgentProduct(c.userAgent),
  };
}

// Obvious test placeholders (the external checker sends "zzzz-not-real-0000" and "test"). Only
// meaningful together with found === false: see slugOutcome().
const PLACEHOLDER_TOKENS = new Set([
  "test",
  "fake",
  "dummy",
  "placeholder",
  "example",
  "sample",
  "invalid",
  "nonexistent",
  "notreal",
  "foo",
  "bar",
]);
const PLACEHOLDER_PHRASES = ["not-real", "non-existent", "does-not-exist"];

export function isPlaceholderSlug(slug: unknown): boolean {
  if (typeof slug !== "string") return false;
  const s = slug.trim().toLowerCase().replace(/[\s_.]+/g, "-");
  if (!s) return false;
  if (PLACEHOLDER_PHRASES.some((p) => s.includes(p))) return true;
  return s.split("-").some((t) => PLACEHOLDER_TOKENS.has(t) || /^(.)\1{2,}$/.test(t));
}

// found: true = the slug resolved, false = the API answered 404, null = we could not tell
// (other error). synthetic only when the catalog said 404 AND the slug looks like a placeholder,
// so a real but mistyped slug is never counted as a test.
export function slugOutcome(slug: unknown, found: boolean | null): { found: boolean | null; synthetic: boolean } {
  return { found, synthetic: found === false && isPlaceholderSlug(slug) };
}

// Tool props + client props, guaranteed under the Rybbit cap. Client keys win over a tool key of
// the same name. If the tool props are too big (or unserializable) only the client props are
// kept: those are bounded (4 x 40 chars), so the event still says who called.
export function buildProperties(props: Record<string, unknown> | undefined, ctx?: ClientContext): string {
  const client = clientProps(ctx);
  try {
    const full = JSON.stringify({ ...(props ?? {}), ...client });
    if (full.length <= MAX_PROPERTIES_CHARS) return full;
  } catch {
    /* fall through */
  }
  return JSON.stringify({ ...client, props_dropped: true });
}

export function trackTool(tool: string, props: Record<string, unknown>, ctx?: ClientContext): void {
  try {
    const siteId = process.env.PUBLIC_RYBBIT_SITE_ID;
    const apiKey = process.env.RYBBIT_API_KEY;
    if (!siteId || !apiKey) return;
    // Prod Rybbit is v2.7, which rejects an api_key in the strict body and wants it in the
    // Authorization header. Mirror the web app: default 'body' (v2.2.3), 'bearer' via env.
    const useBearer = process.env.RYBBIT_AUTH_MODE === "bearer";

    const properties = buildProperties(props, ctx);

    const body: Record<string, unknown> = {
      type: "custom_event",
      site_id: String(siteId),
      event_name: `mcp:${tool}`,
      pathname: `/mcp/${tool}`,
      hostname: "mcp.x402-list.com",
      properties,
    };
    if (!useBearer) body.api_key = apiKey;

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (useBearer) headers.authorization = `Bearer ${apiKey}`;

    fetch(RYBBIT_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  } catch {
    // Telemetry must never throw into a tool handler.
  }
}
