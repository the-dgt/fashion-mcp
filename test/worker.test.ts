import { describe, it } from "node:test";
import assert from "node:assert/strict";
import worker, { type WorkerEnv } from "../src/worker.js";

function makeMockEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    FASHION_SESSIONS: {} as DurableObjectNamespace,
    FASHION_ASSETS: {} as R2Bucket,
    ...overrides
  };
}

describe("worker HTTP & MCP endpoints", () => {
  it("serves /health", async () => {
    const res = await worker.fetch(new Request("https://fashion.example.workers.dev/health"), makeMockEnv());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, service: "fashion" });
  });

  it("handles CORS preflight including Authorization header", async () => {
    const res = await worker.fetch(
      new Request("https://fashion.example.workers.dev/mcp", { method: "OPTIONS" }),
      makeMockEnv()
    );
    assert.equal(res.status, 200);
    const allowHeaders = res.headers.get("access-control-allow-headers") ?? "";
    assert.ok(allowHeaders.includes("authorization"));
    assert.ok(allowHeaders.includes("mcp-protocol-version"));
  });

  it("serves RFC 9728 metadata only when OAuth is configured", async () => {
    const unconfigured = await worker.fetch(
      new Request("https://fashion.example.workers.dev/.well-known/oauth-protected-resource"),
      makeMockEnv()
    );
    assert.equal(unconfigured.status, 404);

    const configured = await worker.fetch(
      new Request("https://fashion.example.workers.dev/.well-known/oauth-protected-resource"),
      makeMockEnv({ MCP_AUTH_ISSUER: "https://auth.example.com" })
    );
    assert.equal(configured.status, 200);
    const body = (await configured.json()) as { resource: string; authorization_servers: string[] };
    assert.equal(body.resource, "https://fashion.example.workers.dev/mcp");
    assert.deepEqual(body.authorization_servers, ["https://auth.example.com"]);
  });

  it("rejects unauthenticated /mcp requests when auth is configured", async () => {
    const res = await worker.fetch(
      new Request("https://fashion.example.workers.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      }),
      makeMockEnv({ MCP_AUTH_BEARER_TOKEN: "secret-123" })
    );
    assert.equal(res.status, 401);
    assert.ok((res.headers.get("www-authenticate") ?? "").includes("Bearer"));
  });

  it("lists registered MCP tools over Streamable HTTP", async () => {
    const res = await worker.fetch(
      new Request("https://fashion.example.workers.dev/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer secret-123"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      }),
      makeMockEnv({ MCP_AUTH_BEARER_TOKEN: "secret-123" })
    );
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.ok(raw.includes("creative_create_session"));
    assert.ok(raw.includes("creative_generate_images"));
    assert.ok(raw.includes("creative_resume_session"));
  });
});
