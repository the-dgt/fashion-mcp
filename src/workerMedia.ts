export type ResourceLinkBlock = {
  type: "resource_link";
  uri: string;
  name: string;
  mimeType?: string;
  description?: string;
};

function fileNameFromUri(uri: string): string {
  try {
    const url = new URL(uri);
    const pathname = url.pathname.replace(/\/+$/, "");
    const lastSegment = pathname.split("/").filter(Boolean).at(-1);
    return lastSegment || url.hostname || "asset";
  } catch {
    const lastSegment = uri.split("/").filter(Boolean).at(-1);
    return lastSegment || "asset";
  }
}

function inferMimeType(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    const pathname = url.pathname.toLowerCase();
    if (pathname.endsWith(".png")) return "image/png";
    if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "image/jpeg";
    if (pathname.endsWith(".webp")) return "image/webp";
    if (pathname.endsWith(".gif")) return "image/gif";
    if (pathname.endsWith(".txt")) return "text/plain";
    if (pathname.endsWith(".md")) return "text/markdown";
    if (pathname.endsWith(".json")) return "application/json";
    return undefined;
  } catch {
    return undefined;
  }
}

export function resourceLinksFromUrls(
  urls: string[],
  options?: {
    labelPrefix?: string;
    description?: string;
  }
): ResourceLinkBlock[] {
  return Array.from(new Set(urls.filter(Boolean))).map((uri, index) => ({
    type: "resource_link",
    uri,
    name: options?.labelPrefix ? `${options.labelPrefix} ${index + 1}` : fileNameFromUri(uri),
    mimeType: inferMimeType(uri),
    description: options?.description
  }));
}
