export type WorkerAuthEnv = {
  MCP_AUTH_ISSUER?: string;
  MCP_AUTH_JWKS_URI?: string;
  MCP_AUTH_AUDIENCE?: string;
  MCP_AUTH_SCOPES?: string;
  MCP_AUTH_BEARER_TOKEN?: string;
};

export type AuthResult =
  | {
      ok: true;
      mode: "open" | "bearer" | "jwt";
      subject?: string;
      claims?: Record<string, unknown>;
    }
  | {
      ok: false;
      response: Response;
    };

export type ProtectedResourceMetadata = {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: ["header"];
  scopes_supported?: string[];
};

type JwkKey = JsonWebKey & {
  kid?: string;
  use?: string;
  alg?: string;
};

type JwksResponse = {
  keys: JwkKey[];
};

type JwtHeader = {
  alg?: string;
  kid?: string;
  typ?: string;
};

type JwtPayload = Record<string, unknown> & {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
};

type CachedJwks = {
  keys: JwkKey[];
  expiresAt: number;
};

const JWKS_TTL_MS = 5 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 30;
const jwksCache = new Map<string, CachedJwks>();

export function clearJwksCache(): void {
  jwksCache.clear();
}

export function isAuthConfigured(env: WorkerAuthEnv): boolean {
  return Boolean(
    env.MCP_AUTH_ISSUER?.trim() ||
      env.MCP_AUTH_JWKS_URI?.trim() ||
      env.MCP_AUTH_BEARER_TOKEN?.trim()
  );
}

export function isOAuthConfigured(env: WorkerAuthEnv): boolean {
  return Boolean(env.MCP_AUTH_ISSUER?.trim() || env.MCP_AUTH_JWKS_URI?.trim());
}

export function buildProtectedResourceMetadata(
  publicBaseUrl: string,
  env: WorkerAuthEnv
): ProtectedResourceMetadata {
  const normalizedBase = publicBaseUrl.replace(/\/$/, "");
  const resource = `${normalizedBase}/mcp`;
  const issuer = env.MCP_AUTH_ISSUER?.trim();
  const scopes = env.MCP_AUTH_SCOPES
    ?.split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);

  return {
    resource,
    authorization_servers: issuer ? [issuer.replace(/\/$/, "")] : [],
    bearer_methods_supported: ["header"],
    ...(scopes && scopes.length > 0 ? { scopes_supported: scopes } : {})
  };
}

function buildUnauthorizedResponse(
  publicBaseUrl: string,
  error?: string,
  description?: string
): Response {
  const metadataUrl = `${publicBaseUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource`;
  const parts = [`resource_metadata="${metadataUrl}"`];
  if (error) {
    parts.push(`error="${error}"`);
  }
  if (description) {
    parts.push(`error_description="${description.replace(/"/g, "'")}"`);
  }

  return new Response(
    JSON.stringify({
      error: error ?? "unauthorized",
      error_description: description ?? "Bearer authentication required"
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer ${parts.join(", ")}`,
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "www-authenticate,mcp-session-id,mcp-protocol-version"
      }
    }
  );
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const bytes = base64UrlToBytes(segment);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as T;
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b))
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i += 1) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

function resolveJwksUri(env: WorkerAuthEnv): string | undefined {
  if (env.MCP_AUTH_JWKS_URI?.trim()) {
    return env.MCP_AUTH_JWKS_URI.trim();
  }
  if (env.MCP_AUTH_ISSUER?.trim()) {
    return `${env.MCP_AUTH_ISSUER.trim().replace(/\/$/, "")}/.well-known/jwks.json`;
  }
  return undefined;
}

async function fetchJwksKeys(
  jwksUri: string,
  fetchFn: typeof fetch,
  forceRefresh = false
): Promise<JwkKey[]> {
  const now = Date.now();
  const cached = jwksCache.get(jwksUri);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.keys;
  }

  const response = await fetchFn(jwksUri, {
    headers: { accept: "application/json" }
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch JWKS (${response.status})`);
  }

  const data = (await response.json()) as Partial<JwksResponse>;
  if (!Array.isArray(data.keys)) {
    throw new Error("Invalid JWKS payload: missing keys array");
  }

  jwksCache.set(jwksUri, {
    keys: data.keys,
    expiresAt: now + JWKS_TTL_MS
  });
  return data.keys;
}

function getVerificationParams(alg: string | undefined): {
  importParams: RsaHashedImportParams | EcKeyImportParams;
  verifyParams: AlgorithmIdentifier | EcdsaParams;
} | null {
  if (alg === "RS256") {
    return {
      importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      verifyParams: "RSASSA-PKCS1-v1_5"
    };
  }
  if (alg === "ES256") {
    return {
      importParams: { name: "ECDSA", namedCurve: "P-256" },
      verifyParams: { name: "ECDSA", hash: "SHA-256" }
    };
  }
  return null;
}

function selectMatchingKey(keys: JwkKey[], header: JwtHeader): JwkKey | undefined {
  const signingKeys = keys.filter((key) => !key.use || key.use === "sig");
  if (header.kid) {
    return signingKeys.find((key) => key.kid === header.kid);
  }
  if (signingKeys.length === 1) {
    return signingKeys[0];
  }
  return signingKeys.find((key) => !header.alg || !key.alg || key.alg === header.alg);
}

function matchesAudience(claim: string | string[] | undefined, expected: string): boolean {
  if (!claim) {
    return false;
  }
  if (Array.isArray(claim)) {
    return claim.includes(expected);
  }
  return claim === expected;
}

async function verifyJwt(
  token: string,
  env: WorkerAuthEnv,
  publicBaseUrl: string,
  fetchFn: typeof fetch
): Promise<{ ok: true; payload: JwtPayload } | { ok: false; reason: string }> {
  const segments = token.split(".");
  if (segments.length !== 3) {
    return { ok: false, reason: "Malformed JWT" };
  }

  const [headerSeg, payloadSeg, signatureSeg] = segments;
  let header: JwtHeader;
  let payload: JwtPayload;
  try {
    header = decodeBase64UrlJson<JwtHeader>(headerSeg);
    payload = decodeBase64UrlJson<JwtPayload>(payloadSeg);
  } catch {
    return { ok: false, reason: "Invalid JWT encoding" };
  }

  const cryptoParams = getVerificationParams(header.alg);
  if (!cryptoParams) {
    return { ok: false, reason: `Unsupported JWT algorithm: ${header.alg ?? "none"}` };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === "number" && payload.exp + CLOCK_SKEW_SECONDS < nowSeconds) {
    return { ok: false, reason: "Token expired" };
  }
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_SECONDS > nowSeconds) {
    return { ok: false, reason: "Token not yet valid" };
  }

  const expectedIssuer = env.MCP_AUTH_ISSUER?.trim().replace(/\/$/, "");
  if (expectedIssuer && payload.iss?.replace(/\/$/, "") !== expectedIssuer) {
    return { ok: false, reason: "Invalid token issuer" };
  }

  const expectedAudience =
    env.MCP_AUTH_AUDIENCE?.trim() ||
    (expectedIssuer ? `${publicBaseUrl.replace(/\/$/, "")}/mcp` : undefined);
  if (expectedAudience && !matchesAudience(payload.aud, expectedAudience)) {
    return { ok: false, reason: "Invalid token audience" };
  }

  const jwksUri = resolveJwksUri(env);
  if (!jwksUri) {
    return { ok: false, reason: "JWKS URI not configured" };
  }

  let keys: JwkKey[];
  try {
    keys = await fetchJwksKeys(jwksUri, fetchFn, false);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "Failed to load JWKS"
    };
  }

  let jwk = selectMatchingKey(keys, header);
  if (!jwk && header.kid) {
    try {
      keys = await fetchJwksKeys(jwksUri, fetchFn, true);
      jwk = selectMatchingKey(keys, header);
    } catch {
      return { ok: false, reason: "Failed to refresh JWKS" };
    }
  }

  if (!jwk) {
    return { ok: false, reason: "Signing key not found" };
  }

  try {
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      cryptoParams.importParams,
      false,
      ["verify"]
    );
    const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
    const signatureBytes = base64UrlToBytes(signatureSeg);
    const valid = await crypto.subtle.verify(
      cryptoParams.verifyParams,
      cryptoKey,
      signatureBytes,
      signingInput
    );
    if (!valid) {
      return { ok: false, reason: "Invalid token signature" };
    }
  } catch {
    return { ok: false, reason: "Signature verification failed" };
  }

  return { ok: true, payload };
}

export async function authenticateRequest(
  request: Request,
  env: WorkerAuthEnv,
  publicBaseUrl: string,
  options?: { fetchFn?: typeof fetch }
): Promise<AuthResult> {
  if (!isAuthConfigured(env)) {
    return { ok: true, mode: "open" };
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
    return {
      ok: false,
      response: buildUnauthorizedResponse(publicBaseUrl)
    };
  }

  const token = authHeader.slice("bearer ".length).trim();
  if (!token) {
    return {
      ok: false,
      response: buildUnauthorizedResponse(publicBaseUrl, "invalid_token", "Empty bearer token")
    };
  }

  if (env.MCP_AUTH_BEARER_TOKEN?.trim()) {
    const matched = await constantTimeEqual(token, env.MCP_AUTH_BEARER_TOKEN.trim());
    if (matched) {
      return { ok: true, mode: "bearer" };
    }
  }

  if (isOAuthConfigured(env)) {
    const verified = await verifyJwt(token, env, publicBaseUrl, options?.fetchFn ?? fetch);
    if (verified.ok) {
      return {
        ok: true,
        mode: "jwt",
        subject: verified.payload.sub,
        claims: verified.payload
      };
    }
    return {
      ok: false,
      response: buildUnauthorizedResponse(publicBaseUrl, "invalid_token", verified.reason)
    };
  }

  return {
    ok: false,
    response: buildUnauthorizedResponse(publicBaseUrl, "invalid_token", "Invalid bearer token")
  };
}
