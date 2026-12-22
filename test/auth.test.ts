import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  authenticateRequest,
  buildProtectedResourceMetadata,
  clearJwksCache,
  isAuthConfigured
} from "../src/auth.js";

function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function createRsaKeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicJwk: { ...jwk, kid, use: "sig", alg: "RS256" }
  };
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): Promise<string> {
  const headerSeg = base64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const payloadSeg = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput);
  return `${headerSeg}.${payloadSeg}.${base64UrlEncode(new Uint8Array(sig))}`;
}

describe("MCP OAuth 2.1 / Bearer auth middleware", () => {
  const BASE_URL = "https://fashion.example.workers.dev";

  beforeEach(() => {
    clearJwksCache();
  });

  it("runs in open dev mode when no auth env vars are set", async () => {
    assert.equal(isAuthConfigured({}), false);
    const req = new Request(`${BASE_URL}/mcp`, { method: "POST" });
    const result = await authenticateRequest(req, {}, BASE_URL);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.mode, "open");
    }
  });

  it("builds RFC 9728 protected resource metadata", () => {
    const meta = buildProtectedResourceMetadata(BASE_URL, {
      MCP_AUTH_ISSUER: "https://auth.example.com/",
      MCP_AUTH_SCOPES: "mcp:tools mcp:read"
    });
    assert.deepEqual(meta, {
      resource: `${BASE_URL}/mcp`,
      authorization_servers: ["https://auth.example.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools", "mcp:read"]
    });
  });

  it("validates static Bearer token and returns 401 with WWW-Authenticate on failure", async () => {
    const env = { MCP_AUTH_BEARER_TOKEN: "top-secret-token" };

    const missing = await authenticateRequest(new Request(`${BASE_URL}/mcp`), env, BASE_URL);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.response.status, 401);
      const wwwAuth = missing.response.headers.get("www-authenticate") ?? "";
      assert.ok(wwwAuth.includes("Bearer"));
      assert.ok(wwwAuth.includes(`${BASE_URL}/.well-known/oauth-protected-resource`));
    }

    const wrong = await authenticateRequest(
      new Request(`${BASE_URL}/mcp`, { headers: { authorization: "Bearer wrong-token" } }),
      env,
      BASE_URL
    );
    assert.equal(wrong.ok, false);

    const valid = await authenticateRequest(
      new Request(`${BASE_URL}/mcp`, { headers: { authorization: "Bearer top-secret-token" } }),
      env,
      BASE_URL
    );
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.mode, "bearer");
    }
  });

  it("verifies RS256 JWTs via JWKS, rejects expired/wrong-aud tokens, and handles key rotation", async () => {
    const key1 = await createRsaKeyPair("key-1");
    const key2 = await createRsaKeyPair("key-2");
    let activeKeys = [key1.publicJwk];
    let fetchCount = 0;

    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ keys: activeKeys }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    const env = {
      MCP_AUTH_ISSUER: "https://auth.example.com",
      MCP_AUTH_AUDIENCE: `${BASE_URL}/mcp`
    };
    const now = Math.floor(Date.now() / 1000);

    const validToken = await signJwt(
      key1.privateKey,
      { alg: "RS256", typ: "JWT", kid: "key-1" },
      { iss: "https://auth.example.com", aud: `${BASE_URL}/mcp`, sub: "user-42", exp: now + 300 }
    );

    const okRes = await authenticateRequest(
      new Request(`${BASE_URL}/mcp`, { headers: { authorization: `Bearer ${validToken}` } }),
      env,
      BASE_URL,
      { fetchFn: mockFetch }
    );
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.mode, "jwt");
      assert.equal(okRes.subject, "user-42");
    }
    assert.equal(fetchCount, 1);

    const expiredToken = await signJwt(
      key1.privateKey,
      { alg: "RS256", typ: "JWT", kid: "key-1" },
      { iss: "https://auth.example.com", aud: `${BASE_URL}/mcp`, sub: "user-42", exp: now - 120 }
    );
    const expiredRes = await authenticateRequest(
      new Request(`${BASE_URL}/mcp`, { headers: { authorization: `Bearer ${expiredToken}` } }),
      env,
      BASE_URL,
      { fetchFn: mockFetch }
    );
    assert.equal(expiredRes.ok, false);

    const wrongAudToken = await signJwt(
      key1.privateKey,
      { alg: "RS256", typ: "JWT", kid: "key-1" },
      { iss: "https://auth.example.com", aud: "https://other.example.com/mcp", exp: now + 300 }
    );
    const wrongAudRes = await authenticateRequest(
      new Request(`${BASE_URL}/mcp`, { headers: { authorization: `Bearer ${wrongAudToken}` } }),
      env,
      BASE_URL,
      { fetchFn: mockFetch }
    );
    assert.equal(wrongAudRes.ok, false);

    // Rotate signing key on JWKS endpoint and verify automatic cache refresh on unknown kid
    activeKeys = [key1.publicJwk, key2.publicJwk];
    const rotatedToken = await signJwt(
      key2.privateKey,
      { alg: "RS256", typ: "JWT", kid: "key-2" },
      { iss: "https://auth.example.com", aud: `${BASE_URL}/mcp`, sub: "user-99", exp: now + 300 }
    );
    const rotatedRes = await authenticateRequest(
      new Request(`${BASE_URL}/mcp`, { headers: { authorization: `Bearer ${rotatedToken}` } }),
      env,
      BASE_URL,
      { fetchFn: mockFetch }
    );
    assert.equal(rotatedRes.ok, true);
    assert.equal(fetchCount, 2);
  });
});
