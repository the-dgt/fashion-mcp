#!/usr/bin/env node

async function main(): Promise<void> {
  throw new Error(
    [
      "The local stdio MCP server has been removed.",
      "This project is remote-only and runs against Cloudflare Workers.",
      "Use `npm run dev`, `npm run dev:remote`, or the deployed HTTP MCP endpoint instead."
    ].join(" ")
  );
}

main().catch((error) => {
  console.error("Fatal MCP server error:", error);
  process.exit(1);
});
