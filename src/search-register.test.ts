// D7 search register, MCP side: the hosted server marks its two search tools with the shared key;
// without the key (the npm package, a local install) nothing extra is sent, and no caller data is
// ever forwarded. Run with: npx tsx --test mcp/src/search-register.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "./tools.js";
import { searchRegisterHeaders, USER_AGENT } from "./api.js";

type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<unknown>;
const HANDLERS: Record<string, Handler> = {};
registerTools({
  registerTool(name: string, _def: unknown, handler: Handler) {
    HANDLERS[name] = handler;
  },
} as unknown as McpServer);

const KEY = "k".repeat(48);

async function callsOf(env: string | undefined, run: () => Promise<unknown>) {
  const saved = process.env.SEARCH_REGISTER_MCP_KEY;
  if (env === undefined) delete process.env.SEARCH_REGISTER_MCP_KEY;
  else process.env.SEARCH_REGISTER_MCP_KEY = env;
  const original = globalThis.fetch;
  const calls: { path: string; headers: Headers }[] = [];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, headers: new Headers(init?.headers) });
    const body = u.pathname.endsWith("/best")
      ? { data: { recommendations: [], ranking_basis: "x", excluded_danger: [], facilitator_context: null }, meta: {} }
      : u.pathname.endsWith("/networks")
        ? { data: [] }
        : { data: [], meta: { total: 0 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.SEARCH_REGISTER_MCP_KEY;
    else process.env.SEARCH_REGISTER_MCP_KEY = saved;
  }
  return calls;
}

test("no key: the search tools send no register header (npm package, local install)", async () => {
  const calls = await callsOf(undefined, async () => {
    await HANDLERS.x402_search_services({ q: "weather", status: "all", sort: "newest", verified_only: false, page: 1, per_page: 25 });
    await HANDLERS.x402_find_best_service({ q: "weather" });
  });
  assert.ok(calls.length >= 2);
  for (const c of calls) {
    assert.equal(c.headers.get("x-x402-search-key"), null);
    assert.equal(c.headers.get("x-x402-search-tool"), null);
  }
});

test("hosted (key set): each search tool names itself, other calls stay unmarked, nothing about the caller", async () => {
  const calls = await callsOf(KEY, async () => {
    await HANDLERS.x402_search_services(
      { q: "weather", status: "all", sort: "newest", verified_only: false, page: 1, per_page: 25 },
      { requestInfo: { headers: { "user-agent": "Claude-User/1.0 private-detail", "x-forwarded-for": "203.0.113.9" } } },
    );
    await HANDLERS.x402_find_best_service({ q: "translate pdf" });
    await HANDLERS.x402_get_service({ slug: "some-service", include_series: false });
  });
  const services = calls.find((c) => c.path.endsWith("/api/v1/services"))!;
  assert.equal(services.headers.get("x-x402-search-tool"), "x402_search_services");
  assert.equal(services.headers.get("x-x402-search-key"), KEY);
  const best = calls.find((c) => c.path.endsWith("/api/v1/best"))!;
  assert.equal(best.headers.get("x-x402-search-tool"), "x402_find_best_service");
  const detail = calls.find((c) => c.path.includes("/services/some-service"))!;
  assert.equal(detail.headers.get("x-x402-search-key"), null, "only search calls carry the key");
  for (const c of calls) {
    assert.equal(c.headers.get("user-agent"), USER_AGENT);
    assert.doesNotMatch(JSON.stringify([...c.headers]), /private-detail|203\.0\.113/);
  }
});

test("searchRegisterHeaders: both headers or none", () => {
  assert.deepEqual(searchRegisterHeaders(undefined, { SEARCH_REGISTER_MCP_KEY: KEY }), {});
  assert.deepEqual(searchRegisterHeaders("x402_search_services", {}), {});
  const blank = "  ";
  assert.deepEqual(searchRegisterHeaders("x402_search_services", { SEARCH_REGISTER_MCP_KEY: blank }), {});
  assert.deepEqual(searchRegisterHeaders("x402_search_services", { SEARCH_REGISTER_MCP_KEY: KEY }), {
    "x-x402-search-tool": "x402_search_services",
    "x-x402-search-key": KEY,
  });
});
