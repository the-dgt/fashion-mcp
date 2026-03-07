export const FASHION_GALLERY_RESOURCE_URI = "ui://fashion/gallery.html";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderFashionGalleryAppHtml(publicBaseUrl: string): string {
  const assetOrigin = new URL(publicBaseUrl).origin;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Fashion Gallery</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #0d0d0d;
        --panel: rgba(255, 255, 255, 0.06);
        --panel-border: rgba(255, 255, 255, 0.12);
        --text: rgba(255, 255, 255, 0.96);
        --muted: rgba(255, 255, 255, 0.68);
        --accent: #d7c8ab;
        --shadow: 0 20px 40px rgba(0, 0, 0, 0.28);
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        margin: 0;
        padding: 0;
        background:
          radial-gradient(circle at top left, rgba(215, 200, 171, 0.18), transparent 40%),
          linear-gradient(180deg, rgba(255, 255, 255, 0.04), rgba(255, 255, 255, 0)),
          var(--bg);
        color: var(--text);
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }

      body {
        padding: 12px;
      }

      .shell {
        display: grid;
        align-content: start;
      }

      .grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(172px, 1fr));
        gap: 12px;
      }

      .card {
        display: block;
        border: 1px solid var(--panel-border);
        border-radius: 18px;
        background: var(--panel);
        box-shadow: var(--shadow);
        overflow: hidden;
        text-decoration: none;
      }

      .image-wrap {
        overflow: hidden;
        background: rgba(255, 255, 255, 0.06);
        aspect-ratio: 4 / 5;
      }

      img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }

      .empty {
        padding: 16px;
        border: 1px dashed var(--panel-border);
        border-radius: 18px;
        color: var(--muted);
        text-align: center;
        font-size: 13px;
      }
    </style>
  </head>
  <body>
    <main class="shell">
      <section id="content" class="empty">Waiting for generated assets.</section>
    </main>
    <script type="module">
      import { App, applyDocumentTheme, applyHostStyleVariables, applyHostFonts } from "https://esm.sh/@modelcontextprotocol/ext-apps/app-with-deps";

      const app = new App(
        { name: "fashion-gallery", version: "1.0.0" },
        { availableDisplayModes: ["inline", "fullscreen"] }
      );

      const assetOrigin = ${JSON.stringify(assetOrigin)};
      const contentEl = document.getElementById("content");

      function sameOriginAsset(url) {
        try {
          return new URL(url).origin === assetOrigin;
        } catch {
          return false;
        }
      }

      function normalizeImageUrl(url) {
        return typeof url === "string" && url ? url : undefined;
      }

      function buildFallbackUi(params) {
        const resourceLinks = (params.content || []).filter(
          (block) => block && block.type === "resource_link" && typeof block.uri === "string" && sameOriginAsset(block.uri)
        );
        const items = resourceLinks.map((block, index) => ({
          id: "asset_" + index,
          title: block.name || "Asset " + (index + 1),
          subtitle: block.description || "",
          imageUrl: normalizeImageUrl(block.uri),
          fullUrl: normalizeImageUrl(block.uri),
          badge: "Asset"
        }));

        return {
          view: "gallery",
          items
        };
      }

      function normalizeUi(params) {
        const structured = params.structuredContent || {};
        const explicitUi = structured.ui;
        if (explicitUi && Array.isArray(explicitUi.items)) {
          return explicitUi;
        }
        return buildFallbackUi(params);
      }

      function render(ui) {
        const items = Array.isArray(ui.items) ? ui.items.filter((item) => item && item.imageUrl) : [];
        if (!items.length) {
          contentEl.className = "empty";
          contentEl.innerHTML = "No image previews were available for this step.";
          return;
        }

        contentEl.className = "grid";
        contentEl.innerHTML = items
          .map((item) => {
            const title = item.title || "Image";
            const imageUrl = escapeHtml(item.imageUrl);
            const fullUrl = escapeHtml(item.fullUrl || item.imageUrl);
            return (
              '<a class="card" href="' + fullUrl + '" target="_blank" rel="noopener noreferrer">' +
              '<div class="image-wrap">' +
              '<img src="' + imageUrl + '" alt="' + escapeHtml(title) + '" loading="lazy" />' +
              "</div>" +
              "</a>"
            );
          })
          .join("");
      }

      app.onhostcontextchanged = (context) => {
        if (context.theme) applyDocumentTheme(context.theme);
        if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
        if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
      };

      app.ontoolresult = (params) => {
        render(normalizeUi(params));
      };

      try {
        await app.connect();
      } catch (error) {
        contentEl.className = "empty";
        contentEl.textContent = error instanceof Error ? error.message : "Unknown MCP App error";
      }

      function escapeHtml(value) {
        return String(value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }
    </script>
  </body>
</html>`;
}
