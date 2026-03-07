export type WorkerAssetEnv = {
  FASHION_ASSETS: R2Bucket;
};

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

export function buildAssetKey(sessionId: string, relativePath: string): string {
  return `${sessionId}/${relativePath.replace(/^\/+/, "")}`;
}

export function buildAssetUrl(publicBaseUrl: string, key: string): string {
  return `${trimTrailingSlash(publicBaseUrl)}/assets/${key}`;
}

export async function putTextAsset(input: {
  env: WorkerAssetEnv;
  publicBaseUrl: string;
  key: string;
  text: string;
  contentType?: string;
}): Promise<string> {
  await input.env.FASHION_ASSETS.put(input.key, input.text, {
    httpMetadata: {
      contentType: input.contentType ?? "text/plain; charset=utf-8"
    }
  });

  return buildAssetUrl(input.publicBaseUrl, input.key);
}

export async function putBinaryAsset(input: {
  env: WorkerAssetEnv;
  publicBaseUrl: string;
  key: string;
  bytes: Uint8Array;
  contentType: string;
}): Promise<string> {
  await input.env.FASHION_ASSETS.put(input.key, input.bytes, {
    httpMetadata: {
      contentType: input.contentType
    }
  });

  return buildAssetUrl(input.publicBaseUrl, input.key);
}

export async function getAssetResponse(env: WorkerAssetEnv, key: string): Promise<Response> {
  const object = await env.FASHION_ASSETS.get(key);
  if (!object) {
    return new Response("Not found", { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=31536000, immutable");

  return new Response(object.body, {
    headers
  });
}
