// E5: telemetry carries WHO is calling (self-declared clientInfo, transport, User-Agent product name)
// and a `synthetic` flag for obvious test slugs, always sanitized, bounded, and OFF without both env
// vars. Run with: npx tsx --test src/track.test.ts (from mcp/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MAX_LABEL_CHARS,
  MAX_PROPERTIES_CHARS,
  buildProperties,
  cleanLabel,
  clientProps,
  isPlaceholderSlug,
  slugOutcome,
  trackTool,
  userAgentProduct,
} from "./track.js";
import { callerContext } from "./tools.js";
import { buildServer } from "./server.js";

// Same form as src/lib/analytics/track.test.ts: the key value lives in a plain constant, never quoted
// next to the env var name (scripts/ci/no-secrets.mjs flags that as a literal secret).
const KEY = "rybbit-key-under-test";
const ENV_KEYS = ["PUBLIC_RYBBIT_SITE_ID", "RYBBIT_API_KEY", "RYBBIT_AUTH_MODE"] as const;

function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, t: { after(fn: () => void): void }) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    if (values[k] === undefined) delete process.env[k];
    else process.env[k] = values[k];
  }
  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test("cleanLabel keeps only letters, digits, '.', '-', '/' and maps the rest to '-'", () => {
  assert.equal(cleanLabel("claude-ai"), "claude-ai");
  assert.equal(cleanLabel("Claude Code"), "Claude-Code");
  assert.equal(cleanLabel("1.2.3-beta/x"), "1.2.3-beta/x");
  assert.equal(cleanLabel("<script>alert(1)</script>"), "script-alert-1-/script");
  assert.equal(cleanLabel('a"b\\c\nd'), "a-b-c-d");
  assert.equal(cleanLabel("Ünïcode ✓"), "n-code");
  assert.equal(cleanLabel("  --spaced--  "), "spaced");
});

test("cleanLabel: absent or empty -> 'unknown'", () => {
  for (const v of [undefined, null, "", "   ", "!!!", 42, {}, ["x"]]) {
    assert.equal(cleanLabel(v), "unknown", `value ${JSON.stringify(v)}`);
  }
});

test("cleanLabel cuts at 40 characters and never ends on a dash", () => {
  assert.equal(cleanLabel("a".repeat(100)).length, MAX_LABEL_CHARS);
  assert.equal(MAX_LABEL_CHARS, 40);
  const cut = cleanLabel(`${"b".repeat(39)} tail`);
  assert.equal(cut, "b".repeat(39));
});

test("userAgentProduct keeps the first product name only (no version, no OS comment)", () => {
  assert.equal(userAgentProduct("python-httpx/0.27.0"), "python-httpx");
  assert.equal(userAgentProduct("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"), "Mozilla");
  assert.equal(userAgentProduct("node"), "node");
  assert.equal(userAgentProduct("claude-code/1.0.0 (cli)"), "claude-code");
  assert.equal(userAgentProduct(undefined), "unknown");
  assert.equal(userAgentProduct(""), "unknown");
});

test("clientProps: missing client -> every field 'unknown'; stdio has no User-Agent", () => {
  assert.deepEqual(clientProps(undefined), {
    client: "unknown",
    client_version: "unknown",
    transport: "unknown",
    ua: "unknown",
  });
  assert.deepEqual(clientProps({ transport: "stdio", name: "cursor-vscode", version: "1.0.0", userAgent: "x/1" }), {
    client: "cursor-vscode",
    client_version: "1.0.0",
    transport: "stdio",
    ua: "none",
  });
});

test("callerContext reads clientInfo from the session and the User-Agent from the HTTP request", () => {
  const fakeServer = {
    server: { getClientVersion: () => ({ name: "Claude Desktop", version: "0.9.1" }) },
  } as unknown as McpServer;
  const ctx = callerContext(fakeServer, "http", { requestInfo: { headers: { "user-agent": "node" } } });
  assert.deepEqual(clientProps(ctx), {
    client: "Claude-Desktop",
    client_version: "0.9.1",
    transport: "http",
    ua: "node",
  });
  // No session server (unit-test harness) and no extra: never throws, just unknown.
  assert.deepEqual(clientProps(callerContext({} as McpServer, "http", undefined)), {
    client: "unknown",
    client_version: "unknown",
    transport: "http",
    ua: "unknown",
  });
  const throwing = { server: { getClientVersion: () => { throw new Error("boom"); } } } as unknown as McpServer;
  assert.equal(clientProps(callerContext(throwing, "http", null)).client, "unknown");
});

test("buildProperties stays under Rybbit's 2048-char cap and keeps the client when props are too big", () => {
  const small = JSON.parse(buildProperties({ slug: "lookup-kit" }, { name: "x", transport: "http" }));
  assert.equal(small.slug, "lookup-kit");
  assert.equal(small.client, "x");
  // Client keys win over a tool prop of the same name.
  assert.equal(JSON.parse(buildProperties({ client: "spoof" }, { name: "real" })).client, "real");

  const huge = buildProperties({ blob: "y".repeat(5000) }, { name: "a".repeat(500), version: "b".repeat(500), userAgent: "c".repeat(500), transport: "http" });
  assert.ok(huge.length <= MAX_PROPERTIES_CHARS, `length ${huge.length}`);
  const parsed = JSON.parse(huge);
  assert.equal(parsed.props_dropped, true);
  assert.equal(parsed.blob, undefined);
  assert.equal(parsed.client.length, 40);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(JSON.parse(buildProperties(circular)).client, "unknown");
});

test("isPlaceholderSlug: the observed test slugs match, real-looking slugs do not", () => {
  for (const s of ["zzzz-not-real-0000", "test", "TEST", "fake-service", "does-not-exist", "xxx", "my_dummy_api", "example"]) {
    assert.equal(isPlaceholderSlug(s), true, s);
  }
  for (const s of ["onchaincheck", "lookup-kit", "weather-api", "testnet-faucet", "latest-news", "foobar-api", "a1", "", undefined]) {
    assert.equal(isPlaceholderSlug(s), false, String(s));
  }
});

test("slugOutcome: synthetic only when the catalog said 404 AND the slug is a placeholder", () => {
  assert.deepEqual(slugOutcome("zzzz-not-real-0000", false), { found: false, synthetic: true });
  assert.deepEqual(slugOutcome("test", true), { found: true, synthetic: false });
  assert.deepEqual(slugOutcome("test", null), { found: null, synthetic: false });
  assert.deepEqual(slugOutcome("weather-pro", false), { found: false, synthetic: false });
});

test("trackTool is a no-op without BOTH env vars (local npm install phones home to nobody)", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  withEnv({}, t);
  trackTool("x402_get_service", { slug: "x" }, { name: "c" });
  process.env.PUBLIC_RYBBIT_SITE_ID = "25";
  trackTool("x402_get_service", { slug: "x" }, { name: "c" });
  delete process.env.PUBLIC_RYBBIT_SITE_ID;
  process.env.RYBBIT_API_KEY = KEY;
  trackTool("x402_get_service", { slug: "x" }, { name: "c" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("trackTool with both env vars sends the client fields inside properties, never an IP", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  withEnv({ PUBLIC_RYBBIT_SITE_ID: "25", RYBBIT_API_KEY: KEY, RYBBIT_AUTH_MODE: "bearer" }, t);
  trackTool("x402_search_services", { has_query: true }, { name: "cursor-vscode", version: "1.0.0", transport: "http", userAgent: "node" });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0]!.arguments as [string, RequestInit];
  assert.equal(url, "https://analytics.x402-list.com/api/track");
  const body = JSON.parse(String(init.body));
  assert.equal(body.event_name, "mcp:x402_search_services");
  assert.equal(body.ip_address, undefined);
  assert.deepEqual(JSON.parse(body.properties), {
    has_query: true,
    client: "cursor-vscode",
    client_version: "1.0.0",
    transport: "http",
    ua: "node",
  });
});

test("end to end: clientInfo from initialize reaches the event, and a 404 placeholder slug is synthetic", async (t) => {
  withEnv({ PUBLIC_RYBBIT_SITE_ID: "25", RYBBIT_API_KEY: KEY, RYBBIT_AUTH_MODE: "bearer" }, t);
  const sent: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://analytics.x402-list.com/")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    }
    return new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  });
  const server = buildServer("http");
  const client = new Client({ name: "Smoke Checker", version: "2.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const res = await client.callTool({ name: "x402_get_service", arguments: { slug: "zzzz-not-real-0000" } });
  assert.equal(res.isError, true);
  await client.callTool({ name: "x402_check_health", arguments: { slug: "weather-pro" } });

  assert.equal(sent.length, 2);
  const [first, second] = sent.map((b) => JSON.parse(String(b.properties)));
  assert.equal(sent[0]!.event_name, "mcp:x402_get_service");
  assert.deepEqual(
    { client: first.client, client_version: first.client_version, transport: first.transport, ua: first.ua },
    { client: "Smoke-Checker", client_version: "2.0.0", transport: "http", ua: "unknown" },
  );
  assert.equal(first.found, false);
  assert.equal(first.synthetic, true);
  assert.equal(sent[1]!.event_name, "mcp:x402_check_health");
  assert.equal(second.found, false);
  assert.equal(second.synthetic, false);
});
