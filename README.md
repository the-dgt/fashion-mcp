# Fashion Photo Workflow MCP

Remote MCP server for a multi-step fashion photography workflow, deployed on Cloudflare Workers.

It handles creative sessions end to end: reference collection, visual DNA extraction, model casting, outfit and product fidelity analysis, shot concepts, multi-variant image generation, gallery review via MCP Apps, and campaign expansion.

## Architecture

Instead of local JSON files and oversized inline base64 payloads, the server runs on Cloudflare Workers:

- **Cloudflare Worker (`src/worker.ts`)**: Streamable HTTP MCP endpoint (`/mcp`), health check (`/health`), asset delivery (`/assets/*`), and RFC 9728 OAuth metadata (`/.well-known/oauth-protected-resource`).
- **Durable Objects (`src/workerStore.ts`)**: SQLite-backed `FashionSessionDurableObject` storing per-session workflow state.
- **R2 (`src/workerAssetStore.ts`)**: Stores generated images, thumbnails, prompts, and campaign templates, returned as short text + `resource_link` blocks.
- **MCP Apps (`src/workerApp.ts`)**: Interactive gallery UI registered with `@modelcontextprotocol/ext-apps`.
- **Image Generation (`src/workerImageProvider.ts`)**: Gemini image generation with bounded concurrency and Cloudflare Images thumbnail resizing.
- **Optional Auth (`src/auth.ts`)**: Standards-compliant MCP OAuth 2.1 / JWT (JWKS with key rotation) and static Bearer token middleware built on Web Crypto API.

## Optional OAuth 2.1 and Bearer Auth

When no auth variables are set, `/mcp` runs in open development mode.

To protect `/mcp` in production, configure either OAuth 2.1 (JWT + JWKS) or a static Bearer token:

- `MCP_AUTH_ISSUER`: OAuth 2.1 authorization server issuer URL. Enables `/.well-known/oauth-protected-resource` (RFC 9728) and validates the JWT `iss` claim.
- `MCP_AUTH_JWKS_URI`: JWKS endpoint URL (defaults to `<MCP_AUTH_ISSUER>/.well-known/jwks.json`). Keys are cached in memory and automatically refreshed once when an unknown `kid` appears, supporting zero-downtime key rotation. Supports `RS256` and `ES256`.
- `MCP_AUTH_AUDIENCE`: Expected JWT `aud` claim (defaults to `<PUBLIC_BASE_URL>/mcp`).
- `MCP_AUTH_SCOPES`: Optional space- or comma-separated scopes advertised in protected resource metadata.
- `MCP_AUTH_BEARER_TOKEN`: Optional static Bearer token (set via `wrangler secret put MCP_AUTH_BEARER_TOKEN`), verified with constant-time digest comparison.

Unauthenticated or invalid requests receive `401 Unauthorized` with a `WWW-Authenticate: Bearer resource_metadata="..."` header per the MCP Authorization specification.

## Local Development

Install dependencies:

```bash
npm install
```

Typecheck and build:

```bash
npm run build
```

Run the test suite:

```bash
npm test
```

Local preview against remote bindings:

```bash
npm run preview:remote
```

Deploy and tail live logs:

```bash
npm run dev
```

## Deployment

Create the R2 buckets:

```bash
npx wrangler r2 bucket create fashion-assets
npx wrangler r2 bucket create fashion-assets-dev
```

Set the Gemini API key secret:

```bash
npx wrangler secret put GEMINI_API_KEY
```

Optional concurrency tuning in `wrangler.toml`:

```toml
IMAGE_GENERATION_CONCURRENCY = "3"
```

Deploy to Cloudflare Workers:

```bash
npm run deploy:remote
```

## Connecting Clients

### Claude Code

Add the deployed server over Streamable HTTP:

```bash
claude mcp add --transport http fashion https://fashion.<your-subdomain>.workers.dev/mcp
```

Or copy `.mcp.json.example` to `.mcp.json` and replace `<your-subdomain>`:

```json
{
  "mcpServers": {
    "fashion": {
      "type": "http",
      "url": "https://fashion.<your-subdomain>.workers.dev/mcp"
    }
  }
}
```

### Claude Desktop

Add the remote MCP URL via **Settings -> Connectors** in Claude Desktop (remote HTTP servers are configured there rather than in `claude_desktop_config.json`).

## Workflow Steps

1. Create session (`creative_create_session`)
2. Collect reference images (`creative_add_reference_inputs`)
3. Analyze and confirm visual DNA (`creative_analyze_visual_dna`, `creative_confirm_visual_dna`)
4. Choose model gender and direction, cast or refine model (`creative_set_model_gender`, `creative_set_model_direction`, `creative_select_model`)
5. Select clothing source, attach product images or describe outfit, review fidelity analysis
6. Define and confirm shot concepts (`creative_set_shot_concepts`, `creative_confirm_shot_concepts`)
7. Generate variations per concept (`creative_generate_images`)
8. Review results in the MCP App gallery, regenerate or expand campaign (`creative_review_results`)
9. Resume or inspect sessions at any time (`creative_resume_session`, `creative_get_session_status`)

## License

MIT
