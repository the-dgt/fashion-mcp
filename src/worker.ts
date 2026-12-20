import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { putTextAsset, buildAssetKey, getAssetResponse, buildAssetUrl } from "./workerAssetStore.js";
import {
  authenticateRequest,
  buildProtectedResourceMetadata,
  isOAuthConfigured,
  type WorkerAuthEnv
} from "./auth.js";
import { resourceLinksFromUrls, type ResourceLinkBlock } from "./workerMedia.js";
import { createEmptySession, FashionSessionDurableObject, loadSession, saveSession, type WorkerSessionEnv } from "./workerStore.js";
import {
  generateRemoteCustomModelPreview,
  generateRemoteImages,
  generateRemoteModelOptionPreviews,
  generateRemoteRefinedModelPreview
} from "./workerImageProvider.js";
import { FASHION_GALLERY_RESOURCE_URI, renderFashionGalleryAppHtml } from "./workerApp.js";
import type { GeneratedVariant, ModelOption, SessionState, ShotConcept, ShotGeneration } from "./types.js";
import {
  buildClothingAnalysis,
  buildOutfitFromProducts,
  buildVariantReview,
  buildVisualDNA,
  CLOTHING_SOURCE_OPTIONS,
  enrichOutfitItem,
  enrichProductInput,
  formatModelOptions,
  formatOutfit,
  formatSelectedProducts,
  formatShotConcepts,
  formatVisualDNAForChat,
  getModelOptions,
  getNextToolForStep,
  getNextActionOptions,
  getShotConfirmOptions,
  MODEL_GENDER_OPTIONS,
  normalizeClothingSource,
  summarizeSession,
  VISUAL_DNA_CONFIRM_OPTIONS
} from "./workflow.js";

export type WorkerEnv = WorkerSessionEnv & WorkerAuthEnv & {
  FASHION_ASSETS: R2Bucket;
  IMAGES?: ImagesBinding;
  GEMINI_API_KEY?: string;
  GOOGLE_API_KEY?: string;
  GEMINI_IMAGE_MODEL?: string;
  PUBLIC_BASE_URL?: string;
};

type StructuredContent = Record<string, unknown>;
type TextContent = { type: "text"; text: string };
type ImageContentBlock = { type: "image"; data: string; mimeType: string };
type ToolContentBlock = TextContent | ResourceLinkBlock | ImageContentBlock;

function serializeAsync<T>(handler: (value: T) => Promise<void>) {
  let queue = Promise.resolve();
  return async (value: T): Promise<void> => {
    queue = queue.then(() => handler(value));
    await queue;
  };
}

function textBlock(text: string): TextContent {
  return {
    type: "text",
    text
  };
}

function sessionArtifactsBaseUrl(publicBaseUrl: string, sessionId: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/assets/${sessionId}/`;
}

function assetKeyFromUrl(publicBaseUrl: string, resourceUrl: string): string | undefined {
  const prefix = `${publicBaseUrl.replace(/\/$/, "")}/assets/`;
  if (!resourceUrl.startsWith(prefix)) {
    return undefined;
  }
  return resourceUrl.slice(prefix.length);
}

async function loadInlinePreviewBlocks(
  env: WorkerEnv,
  publicBaseUrl: string,
  resourceUrls: string[],
  options?: {
    maxCount?: number;
    maxTotalBytes?: number;
  }
): Promise<ImageContentBlock[]> {
  const uniqueUrls = Array.from(new Set(resourceUrls));
  const blocks: ImageContentBlock[] = [];
  const maxCount = options?.maxCount ?? 3;
  const maxTotalBytes = options?.maxTotalBytes ?? 550_000;
  let totalBytes = 0;

  for (const resourceUrl of uniqueUrls) {
    if (blocks.length >= maxCount) {
      break;
    }
    const key = assetKeyFromUrl(publicBaseUrl, resourceUrl);
    if (!key) {
      continue;
    }
    const object = await env.FASHION_ASSETS.get(key);
    if (!object) {
      continue;
    }
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    const mimeType = headers.get("content-type")?.split(";")[0];
    if (!mimeType?.startsWith("image/")) {
      continue;
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (totalBytes + bytes.byteLength > maxTotalBytes) {
      continue;
    }
    totalBytes += bytes.byteLength;
    blocks.push({
      type: "image",
      data: Buffer.from(bytes).toString("base64"),
      mimeType
    });
  }

  return blocks;
}

export function createServer(env: WorkerEnv, publicBaseUrl: string) {
  const server = new McpServer(
    {
      name: "fashion-photo-workflow",
      version: "0.3.0"
    },
    {
      capabilities: {
        logging: {},
        resources: {}
      }
    }
  );

  registerAppResource(
    server,
    "Fashion Gallery",
    FASHION_GALLERY_RESOURCE_URI,
    {
      description: "Inline MCP App gallery for casting previews and generated fashion results.",
      _meta: {
        ui: {
          prefersBorder: true,
          csp: {
            resourceDomains: [new URL(publicBaseUrl).origin, "https://esm.sh"]
          }
        }
      }
    },
    async () => ({
      contents: [
        {
          uri: FASHION_GALLERY_RESOURCE_URI,
          mimeType: "text/html;profile=mcp-app",
          text: renderFashionGalleryAppHtml(publicBaseUrl),
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                resourceDomains: [new URL(publicBaseUrl).origin, "https://esm.sh"]
              }
            }
          }
        }
      ]
    })
  );

  async function toolResult(input: {
    text: string;
    structuredContent?: StructuredContent;
    resourceUrls?: string[];
    sourceRefs?: string[];
    inlinePreviewUrls?: string[];
  }) {
  const sessionId =
    input.structuredContent && typeof input.structuredContent["sessionId"] === "string"
      ? (input.structuredContent["sessionId"] as string)
      : undefined;
  const step =
    input.structuredContent && typeof input.structuredContent["step"] === "string"
      ? (input.structuredContent["step"] as string)
      : undefined;
  const prefixedText = [sessionId ? `Session ID: ${sessionId}` : undefined, step ? `Current step: ${step}` : undefined, input.text]
    .filter(Boolean)
    .join("\n");
  const content: ToolContentBlock[] = [textBlock(input.text)];
  if (input.sourceRefs?.length) {
    content.push(
      ...resourceLinksFromUrls(input.sourceRefs, {
        labelPrefix: "Source image",
        description: "Reference or product image used by the workflow."
      })
    );
  }
  if (input.resourceUrls?.length) {
    content.push(
      ...resourceLinksFromUrls(input.resourceUrls, {
        labelPrefix: "Generated asset",
        description: "Generated workflow artifact."
      })
    );
  }
  if (input.inlinePreviewUrls?.length) {
    content.push(...(await loadInlinePreviewBlocks(env, publicBaseUrl, input.inlinePreviewUrls)));
  }

  if (input.structuredContent) {
    return {
      content: [textBlock(prefixedText), ...content.slice(1)],
      structuredContent: input.structuredContent
    };
  }

  return {
    content: [textBlock(prefixedText), ...content.slice(1)]
  };
}

function assertStep(session: SessionState, allowed: SessionState["step"][]): void {
  if (!allowed.includes(session.step)) {
    throw new Error(
      `Session ${session.sessionId} is at step '${session.step}', but this tool only supports: ${allowed.join(
        ", "
      )}`
    );
  }
}

async function logInfo(message: string, sessionId?: string): Promise<void> {
  try {
    await server.sendLoggingMessage(
      {
        level: "info",
        data: message
      },
      sessionId
    );
  } catch {
    // Client-side logging is optional.
  }
}

function logWorkerEvent(data: Record<string, unknown>): void {
  console.log(JSON.stringify(data));
}

function stepTitle(title: string): string {
  return `# ${title}`;
}

function modelImagePaths(options: ModelOption[] | undefined): string[] {
  return (options ?? []).flatMap((option) => (option.previewPath ? [option.previewPath] : []));
}

function modelThumbnailPaths(options: ModelOption[] | undefined): string[] {
  return (options ?? []).flatMap((option) => (option.previewPath ? [option.previewPath] : option.thumbnailPath ? [option.thumbnailPath] : []));
}

function generationThumbnailPaths(generations: SessionState["generations"]): string[] {
  return generations.flatMap((generation) => generation.variants.map((variant) => variant.previewPath));
}

function generationPreviewPaths(generations: SessionState["generations"]): string[] {
  return generations.flatMap((generation) => generation.variants.map((variant) => variant.previewPath));
}

function selectedModelPreviewUrls(session: SessionState): string[] {
  return session.selectedModel?.previewPath ? [session.selectedModel.previewPath] : [];
}

function selectedModelThumbnailUrls(session: SessionState): string[] {
  return session.selectedModel?.previewPath
    ? [session.selectedModel.previewPath]
    : session.selectedModel?.thumbnailPath
      ? [session.selectedModel.thumbnailPath]
      : [];
}

function resumeSourceRefs(session: SessionState): string[] {
  switch (session.step) {
    case "collect_reference_images":
    case "analyze_visual_dna":
    case "confirm_visual_dna":
      return referenceSourceRefs(session);
    case "collect_product_images":
    case "review_clothing_analysis":
    case "set_outfit":
    case "set_shot_concepts":
    case "confirm_shot_concepts":
      return wardrobeSourceRefs(session);
    default:
      return [];
  }
}

function buildResumeText(session: SessionState): string {
  const nextTool = getNextToolForStep(session.step);
  return [
    "Resumed existing fashion workflow session.",
    "",
    summarizeSession(session),
    session.outfit?.summary ? `Wardrobe: ${session.outfit.summary}` : undefined,
    session.approvedShotIds.length > 0 ? `Approved shots: ${session.approvedShotIds.join(", ")}` : undefined,
    session.reusableSkillDir ? `Reusable skill dir: ${session.reusableSkillDir}` : undefined,
    session.videoAdBriefPath ? `Video ad brief: ${session.videoAdBriefPath}` : undefined,
    nextTool ? `Recommended next tool: ${nextTool}` : "Session is complete."
  ]
    .filter(Boolean)
    .join("\n");
}

function buildCastingGalleryUi(
  title: string,
  subtitle: string,
  options: ModelOption[] | undefined
): StructuredContent["ui"] {
  return {
    view: "casting_gallery",
    eyebrow: "Step 2: Model Face",
    title,
    subtitle,
    items: (options ?? [])
      .filter((option) => option.previewPath || option.thumbnailPath)
      .map((option) => ({
        id: option.id,
        title: option.label,
        subtitle: option.description,
        imageUrl: option.previewPath ?? option.thumbnailPath,
        fullUrl: option.previewPath,
        badge: option.setName === "characterful" ? "Character" : "Casting"
      }))
  };
}

function buildSelectedModelUi(selectedModel: SessionState["selectedModel"]): StructuredContent["ui"] | undefined {
  if (!selectedModel?.previewPath && !selectedModel?.thumbnailPath) {
    return undefined;
  }

  return {
    view: "selected_model",
    eyebrow: "Step 2: Model Face",
    title: "Selected model",
    subtitle: "Locked for the next stage of the workflow.",
    items: [
      {
        id: selectedModel.id,
        title: selectedModel.label,
        subtitle: selectedModel.description,
        imageUrl: selectedModel.previewPath ?? selectedModel.thumbnailPath,
        fullUrl: selectedModel.previewPath,
        badge: "Locked"
      }
    ]
  };
}

function buildGenerationGalleryUi(
  eyebrow: string,
  title: string,
  subtitle: string,
  generations: ShotGeneration[],
  concepts: ShotConcept[]
): StructuredContent["ui"] {
  const conceptsById = new Map(concepts.map((concept) => [concept.id, concept]));

  return {
    view: "results_gallery",
    eyebrow,
    title,
    subtitle,
    items: generations.flatMap((generation) => {
      const concept = conceptsById.get(generation.shotId);
      return generation.variants.map((variant) => ({
        id: `${generation.shotId}_${variant.index}`,
        title: concept ? `${concept.title} · Variation ${variant.index}` : variant.title,
        subtitle: concept?.summary ?? variant.title,
        imageUrl: variant.previewPath,
        fullUrl: variant.previewPath,
        badge: concept?.title ?? generation.shotId
      }));
    })
  };
}

function buildIdentityFingerprint(selectedModel: SessionState["selectedModel"], modelDirection?: string): string[] {
  return Array.from(
    new Set(
      [
        ...(selectedModel?.identityFingerprint ?? []),
        ...(selectedModel?.description
          ? selectedModel.description
              .split(",")
              .map((part) => part.trim())
              .filter(Boolean)
          : []),
        ...(modelDirection
          ? modelDirection
              .split(/[.;]/)
              .map((part) => part.trim())
              .filter(Boolean)
              .slice(0, 6)
          : [])
      ].filter(Boolean)
    )
  ).slice(0, 12);
}

function productSourceRefs(session: SessionState): string[] {
  return (session.products ?? [])
    .slice()
    .sort((left, right) => Number(right.selectedForShoot) - Number(left.selectedForShoot))
    .flatMap((product) => {
      if (product.type !== "image") {
        return [];
      }
      if (product.sourceRefs && product.sourceRefs.length > 0) {
        return product.sourceRefs;
      }
      return product.sourceRef ? [product.sourceRef] : [];
    })
    .slice(0, 6);
}

function outfitSourceRefs(session: SessionState): string[] {
  return (session.outfit?.items ?? [])
    .flatMap((item) => {
      if (item.sourceRefs && item.sourceRefs.length > 0) {
        return item.sourceRefs;
      }
      return item.sourceRef ? [item.sourceRef] : [];
    })
    .slice(0, 6);
}

function wardrobeSourceRefs(session: SessionState): string[] {
  return Array.from(new Set([...productSourceRefs(session), ...outfitSourceRefs(session)])).slice(0, 6);
}

function referenceSourceRefs(session: SessionState): string[] {
  return session.references
    .flatMap((reference) => (reference.type === "image" && reference.sourceRef ? [reference.sourceRef] : []))
    .slice(0, 3);
}

function isRemoteAssetUrl(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://");
}

function assertRemoteSourceRefs(sourceRefs: Array<string | undefined>, label: string): void {
  const invalid = sourceRefs.filter((value): value is string => Boolean(value) && !isRemoteAssetUrl(value));
  if (invalid.length === 0) {
    return;
  }
  throw new Error(
    `${label} must be public HTTP(S) URLs in the deployed Cloudflare worker. Local filesystem paths are not accessible remotely. Invalid value(s): ${invalid
      .slice(0, 3)
      .join(", ")}`
  );
}

function resolveApprovedShotIds(
  session: SessionState,
  decision?: string,
  approvedShotIds?: string[]
): string[] {
  if (approvedShotIds && approvedShotIds.length > 0) {
    return approvedShotIds;
  }

  if (decision === "approve_both") {
    return session.shotConcepts.map((concept) => concept.id);
  }

  if (decision?.startsWith("approve_")) {
    return [decision.slice("approve_".length)];
  }

  return [];
}

function buildReusableSkillMarkdown(session: SessionState): string {
  return [
    "# Fashion Photo Reusable Skill",
    "",
    "Use this saved style when the user wants to generate campaign imagery with the same creative DNA.",
    "",
    "## Goal",
    session.goal,
    "",
    "## Visual DNA",
    session.visualDNA ? formatVisualDNAForChat(session.visualDNA) : "Not captured.",
    "",
    "## Model Direction",
    session.modelDirection ?? session.selectedModel?.description ?? "Not captured.",
    "",
    "## Clothing Analysis",
    session.clothingAnalysis ?? "Not captured.",
    "",
    "## Shot Concepts",
    session.shotConcepts.length ? formatShotConcepts(session.shotConcepts).join("\n") : "No shot concepts saved."
  ].join("\n");
}

function buildVideoAdBrief(session: SessionState, shotId?: string): string {
  const targetShots = shotId
    ? session.shotConcepts.filter((concept) => concept.id === shotId)
    : session.shotConcepts.filter((concept) => session.approvedShotIds.includes(concept.id));
  const shotSummary = targetShots.length
    ? targetShots
        .map((concept) => `${concept.title}: ${concept.summary} Scene=${concept.scene}; Pose=${concept.pose}`)
        .join("\n")
    : "No approved shot concept selected yet.";

  return [
    "# Short Video Ad Brief",
    "",
    `Campaign goal: ${session.goal}`,
    "",
    "Visual DNA",
    session.visualDNA ? formatVisualDNAForChat(session.visualDNA) : "Not captured.",
    "",
    "Selected model",
    session.selectedModel ? `${session.selectedModel.label}: ${session.selectedModel.description}` : "Not captured.",
    "",
    "Clothing analysis",
    session.clothingAnalysis ?? "Not captured.",
    "",
    "Shot directions",
    shotSummary,
    "",
    "Direction",
    "Turn the approved still-image concept into a short vertical video ad with the same wardrobe, mood, and location. Keep the camera language natural and campaign-ready."
  ].join("\n");
}

server.registerPrompt(
  "fashion-photo-workflow",
  {
    title: "Fashion Photo Workflow",
    description:
      "Starts the guided skill-like fashion photo workflow from the demo: references -> visual DNA -> model face -> clothing items -> clothing analysis -> shot concepts -> generation -> review -> expansion.",
    argsSchema: {
      goal: z.string().describe("The campaign goal or user request."),
      brandName: z.string().optional().describe("Optional brand name."),
      notes: z.string().optional().describe("Optional extra context.")
    }
  },
  ({ goal, brandName, notes }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: [
            "Use the fashion photo workflow tools in order and make the chat feel like the Fashion Photo skill demo.",
            `Goal: ${goal}`,
            brandName ? `Brand: ${brandName}` : undefined,
            notes ? `Notes: ${notes}` : undefined,
            "If the user already has a sessionId, call creative_resume_session first.",
            "Start by creating a session, then gather 1-3 reference inputs, analyze visual DNA, confirm it, ask for model gender, ask for model direction, present casting options with images, choose clothing source, collect selected product inputs or a freeform outfit brief, show a clothing analysis, propose shot concepts, confirm which concepts to shoot, generate three variations, review the outputs, and offer campaign expansion / reusable skill / video-ad follow-up.",
            "Do not invent hardcoded garment categories, locations, or poses. Infer product labels and shot concepts from the user's prompt and images, then pass them into the tools as free-form strings."
          ]
            .filter(Boolean)
            .join("\n")
        }
      }
    ]
  })
);

function assertSelectedProductsHaveSourceImages(session: SessionState, products: ProductInput[]): void {
  const missingRefs = products.filter((product) => {
    if (!product.selectedForShoot) {
      return false;
    }
    if (product.type !== "image") {
      return false;
    }
    const sourceRefs = Array.from(new Set([...(product.sourceRefs ?? []), ...(product.sourceRef ? [product.sourceRef] : [])]));
    return sourceRefs.length === 0;
  });

  if (missingRefs.length === 0) {
    return;
  }

  const productList = missingRefs.map((product) => `'${product.name}'`).join(", ");
  const clothingSource = session.clothingSource ?? "unknown";
  throw new Error(
    `Selected image product(s) ${productList} are missing sourceRef/sourceRefs. Pass the actual product image URLs in creative_add_product_inputs. Session reference images are not reused automatically as product refs. Current clothingSource='${clothingSource}'.`
  );
}

server.registerTool(
  "creative_create_session",
  {
    title: "Create creative session",
    description:
      "Creates a new stateful fashion photo workflow session. Use first when the user asks to generate a fashion campaign or ad.",
    inputSchema: {
      goal: z.string().describe("The user's goal, e.g. 'Generate a fashion ad'."),
      brandName: z.string().optional().describe("Optional brand or store name."),
      notes: z.string().optional().describe("Optional extra context.")
    }
  },
  async ({ goal, brandName, notes }, ctx) => {
    await logInfo(`Creating creative session for goal: ${goal}`, ctx.sessionId);
    const session = createEmptySession({ goal, brandName, notes });
    await saveSession(env, session);

    return toolResult({
      text: [
        "Fashion Photo skill activated.",
        "",
        stepTitle("Step 1: Reference Images"),
        "To get started, upload 1-3 reference photos that define the visual style. These can be campaign images, mood references, or brand visuals.",
        "",
        "Recommended next tool: creative_add_reference_inputs"
      ].join("\n"),
      structuredContent: {
        sessionId: session.sessionId,
        step: session.step,
        nextTool: "creative_add_reference_inputs"
      }
    });
  }
);

server.registerTool(
  "creative_add_reference_inputs",
  {
    title: "Add reference inputs",
    description:
      "Adds 1-3 reference images or text descriptions to the active creative session. Claude can inspect uploaded images itself and pass short summaries here.",
    inputSchema: {
      sessionId: z.string(),
      references: z
        .array(
          z.object({
            id: z.string().optional(),
            type: z.enum(["image", "text"]),
            label: z.string(),
            summary: z.string().describe("What matters visually in this reference."),
            sourceRef: z.string().optional().describe("Optional public HTTP(S) URL for an attached reference image.")
          })
        )
        .min(1)
        .max(3)
    }
  },
  async ({ sessionId, references }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["collect_reference_images", "analyze_visual_dna"]);
    assertRemoteSourceRefs(
      references.map((reference) => reference.sourceRef),
      "Reference image sourceRef"
    );

    session.references = references.map((reference, index) => ({
      id: reference.id ?? `ref_${index + 1}`,
      type: reference.type,
      label: reference.label,
      summary: reference.summary,
      sourceRef: reference.sourceRef
    }));
    session.step = "analyze_visual_dna";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: stored ${references.length} references`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 1: Reference Images"),
        `Stored ${references.length} reference inputs.`,
        "I'm inspecting the uploaded references to extract the visual DNA for the shoot.",
        "",
        "Recommended next tool: creative_analyze_visual_dna"
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        references: session.references,
        nextTool: "creative_analyze_visual_dna"
      },
      sourceRefs: referenceSourceRefs(session)
    });
  }
);

server.registerTool(
  "creative_analyze_visual_dna",
  {
    title: "Analyze visual DNA",
    description:
      "Builds the visual DNA summary from the stored references. Mirrors the video step where the agent summarizes brand positioning, vibe, camera, lighting, color, texture, post, and locations.",
    inputSchema: {
      sessionId: z.string(),
      brandPositioning: z.string().optional(),
      brandReferenceLine: z.string().optional(),
      vibe: z.string().optional(),
      cameraLook: z.string().optional(),
      lighting: z.string().optional(),
      colorPalette: z.array(z.string()).optional(),
      textures: z.array(z.string()).optional(),
      postProcessing: z.string().optional(),
      suggestedLocations: z.array(z.string()).optional(),
      summary: z.string().optional()
    }
  },
  async ({ sessionId, ...overrides }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["analyze_visual_dna", "confirm_visual_dna"]);

    session.visualDNA = buildVisualDNA({
      referenceSummaries: session.references.map((item) => item.summary),
      brandName: session.brandName,
      overrides: Object.keys(overrides).some((key) => (overrides as Record<string, unknown>)[key] !== undefined)
        ? overrides
        : undefined
    });
    session.step = "confirm_visual_dna";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: visual DNA analyzed`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Visual DNA"),
        formatVisualDNAForChat(session.visualDNA),
        "",
        "Does this visual DNA capture the style you're going for?",
        ...VISUAL_DNA_CONFIRM_OPTIONS.map((option) => `- ${option.label} [${option.value}]`)
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        visualDNA: session.visualDNA,
        options: VISUAL_DNA_CONFIRM_OPTIONS
      },
      sourceRefs: referenceSourceRefs(session)
    });
  }
);

server.registerTool(
  "creative_confirm_visual_dna",
  {
    title: "Confirm visual DNA",
    description:
      "Handles the confirmation step after visual DNA is shown.",
    inputSchema: {
      sessionId: z.string(),
      decision: z.enum(["yes_proceed", "adjust_details", "not_quite_more_direction", "other"]),
      adjustments: z.string().optional()
    }
  },
  async ({ sessionId, decision, adjustments }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["confirm_visual_dna"]);

    session.visualDNADecision = decision;
    if (adjustments && session.visualDNA) {
      session.visualDNA.summary = `${session.visualDNA.summary}\nAdjustments requested: ${adjustments}`;
    }

    if (decision === "yes_proceed" || decision === "adjust_details") {
      session.step = "choose_model_gender";
      await saveSession(env, session);
      await logInfo(`Session ${sessionId}: visual DNA confirmed`, ctx.sessionId);
      return toolResult({
        text: [
          "Visual DNA locked in.",
          "",
          stepTitle("Step 2: Model Face"),
          "Model Details",
          "What gender model do you want?",
          ...MODEL_GENDER_OPTIONS.map((option) => `- ${option.label} [${option.value}]`)
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          options: MODEL_GENDER_OPTIONS
        }
      });
    }

    session.step = "analyze_visual_dna";
    await saveSession(env, session);
    return toolResult({
      text: [
        "Visual DNA is not approved yet.",
        adjustments ? `Captured additional direction: ${adjustments}` : "Collect more direction, then analyze again.",
        "",
        "Recommended next tool: creative_analyze_visual_dna"
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        nextTool: "creative_analyze_visual_dna"
      }
    });
  }
);

server.registerTool(
  "creative_set_model_gender",
  {
    title: "Set model gender",
    description:
      "Stores the chosen model gender and moves the session into the explicit model-direction stage before casting generation.",
    inputSchema: {
      sessionId: z.string(),
      modelGender: z.enum(["Male", "Female"])
    }
  },
  async ({ sessionId, modelGender }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["choose_model_gender", "set_model_direction", "choose_model"]);

    session.modelGender = modelGender;
    session.modelDirection = undefined;
    session.modelOptionsSet = undefined;
    session.modelOptions = undefined;
    session.selectedModel = undefined;
    session.step = "set_model_direction";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: model gender set to ${modelGender}`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 2: Model Face"),
        `Gender locked: ${modelGender}.`,
        "Before I generate casting options, give me the face direction you want: age range, energy, grooming, facial character, or any other casting notes.",
        "If you want me to infer it from the references and visual DNA, say so and I will use a concise direction summary.",
        "",
        "Recommended next tool: creative_set_model_direction"
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        modelGender,
        nextTool: "creative_set_model_direction"
      }
    });
  }
);

registerAppTool(
  server,
  "creative_set_model_direction",
  {
    title: "Set model direction",
    description:
      "Stores the model-direction brief and generates the initial casting headshots for in-chat selection.",
    _meta: {
      ui: {
        resourceUri: FASHION_GALLERY_RESOURCE_URI
      }
    },
    inputSchema: {
      sessionId: z.string(),
      directionSummary: z.string().optional().describe("Free-form casting brief for the face and energy of the model.")
    }
  },
  async ({ sessionId, directionSummary }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["set_model_direction", "choose_model"]);

    session.modelDirection =
      directionSummary ??
      `${session.visualDNA?.vibe ?? "Editorial fashion"}; ${session.visualDNA?.brandReferenceLine ?? "natural casting energy"}`;
    session.modelOptionsSet = "initial";
    session.modelOptions = getModelOptions("initial");
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: generating initial model options`, ctx.sessionId);
    session.modelOptions = await generateRemoteModelOptionPreviews({
      env,
      publicBaseUrl,
      session,
      setName: "initial",
      modelGender: session.modelGender ?? "Female",
      onPreviewGenerated: serializeAsync(async (option) => {
        session.modelOptions = (session.modelOptions ?? []).map((currentOption) =>
          currentOption.id === option.id ? option : currentOption
        );
        await saveSession(env, session);
      })
    });
    session.step = "choose_model";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: initial model options ready`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 2: Model Face"),
        `Casting direction: ${session.modelDirection}`,
        "Which model do you want to use for the shoot?",
        ...formatModelOptions(session.modelOptions)
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        modelGender: session.modelGender,
        modelDirection: session.modelDirection,
        options: session.modelOptions,
        ui: buildCastingGalleryUi(
          "Casting options",
          "Review the generated headshots in the gallery canvas or open the full images.",
          session.modelOptions
        )
      },
      resourceUrls: modelImagePaths(session.modelOptions),
      inlinePreviewUrls: modelThumbnailPaths(session.modelOptions)
    });
  }
);

registerAppTool(
  server,
  "creative_get_model_options",
  {
    title: "Get model options",
    description:
      "Returns either the initial model options or the more characterful regenerated set.",
    _meta: {
      ui: {
        resourceUri: FASHION_GALLERY_RESOURCE_URI
      }
    },
    inputSchema: {
      sessionId: z.string(),
      setName: z.enum(["initial", "characterful"]).default("characterful")
    }
  },
  async ({ sessionId, setName }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["choose_model"]);

    session.modelOptionsSet = setName;
    session.modelOptions = getModelOptions(setName);
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: generating ${setName} model options`, ctx.sessionId);
    session.modelOptions = await generateRemoteModelOptionPreviews({
      env,
      publicBaseUrl,
      session,
      setName,
      modelGender: session.modelGender ?? "Female",
      onPreviewGenerated: serializeAsync(async (option) => {
        session.modelOptions = (session.modelOptions ?? []).map((currentOption) =>
          currentOption.id === option.id ? option : currentOption
        );
        await saveSession(env, session);
      })
    });
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: ${setName} model options ready`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 2: Model Face"),
        setName === "characterful"
          ? "Much more character this time. Here's what we've got:"
          : "Here are the initial casting options:",
        ...formatModelOptions(session.modelOptions)
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        setName,
        options: session.modelOptions,
        ui: buildCastingGalleryUi(
          setName === "characterful" ? "Characterful casting options" : "Casting options",
          setName === "characterful" ? "Regenerated set with more character." : "Initial casting set.",
          session.modelOptions
        )
      },
      resourceUrls: modelImagePaths(session.modelOptions),
      inlinePreviewUrls: modelThumbnailPaths(session.modelOptions)
    });
  }
);

registerAppTool(
  server,
  "creative_select_model",
  {
    title: "Select model",
    description:
      "Locks in the selected model, or captures a custom model direction. If the current options are rejected, it regenerates a more characterful set immediately.",
    _meta: {
      ui: {
        resourceUri: FASHION_GALLERY_RESOURCE_URI
      }
    },
    inputSchema: {
      sessionId: z.string(),
      modelId: z.string(),
      customDescription: z.string().optional().describe("Optional custom model direction or refinement note.")
    }
  },
  async ({ sessionId, modelId, customDescription }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["choose_model"]);

    const availableOptions = session.modelOptions ?? getModelOptions(session.modelOptionsSet ?? "initial");
    const chosen = availableOptions.find((option) => option.id === modelId);

    if (modelId === "none_generate_new_options") {
      const previousSetName = session.modelOptionsSet ?? "initial";
      session.modelOptionsSet = "characterful";
      session.modelOptions = getModelOptions("characterful");
      await saveSession(env, session);
      logWorkerEvent({
        event: "casting_regeneration_requested",
        sessionId,
        previousSetName,
        nextSetName: "characterful",
        reason: "none_generate_new_options"
      });
      await logInfo(`Session ${sessionId}: initial model options rejected, generating characterful set`, ctx.sessionId);
      session.modelOptions = await generateRemoteModelOptionPreviews({
        env,
        publicBaseUrl,
        session,
        setName: "characterful",
        modelGender: session.modelGender ?? "Female",
        onPreviewGenerated: serializeAsync(async (option) => {
          session.modelOptions = (session.modelOptions ?? []).map((currentOption) =>
            currentOption.id === option.id ? option : currentOption
          );
          await saveSession(env, session);
        })
      });
      await saveSession(env, session);

      return toolResult({
        text: [
          stepTitle("Step 2: Model Face"),
          "Much more character this time. Here's what we've got:",
          ...formatModelOptions(session.modelOptions)
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          setName: "characterful",
          options: session.modelOptions,
          ui: buildCastingGalleryUi(
            "Characterful casting options",
            "Review the new model set in the gallery canvas.",
            session.modelOptions
          )
        },
        resourceUrls: modelImagePaths(session.modelOptions),
        inlinePreviewUrls: modelThumbnailPaths(session.modelOptions)
      });
    }

    if (modelId === "other") {
      if (!customDescription) {
        throw new Error("customDescription is required when modelId is 'other'.");
      }
      await logInfo(`Session ${sessionId}: generating custom model preview`, ctx.sessionId);
      session.selectedModel = await generateRemoteCustomModelPreview({
        env,
        publicBaseUrl,
        session,
        modelGender: session.modelGender ?? "Female",
        directionSummary: customDescription
      });
      logWorkerEvent({
        event: "casting_model_selected_custom",
        sessionId,
        modelId: session.selectedModel.id,
        modelLabel: session.selectedModel.label,
        setName: session.selectedModel.setName,
        customDescription,
        promptPath: session.selectedModel.promptPath ?? null,
        previewPath: session.selectedModel.previewPath ?? null,
        thumbnailPath: session.selectedModel.thumbnailPath ?? null,
        identityFingerprintCount: session.selectedModel.identityFingerprint?.length ?? 0
      });
    } else if (chosen && customDescription) {
      await logInfo(`Session ${sessionId}: refining model ${chosen.id}`, ctx.sessionId);
      logWorkerEvent({
        event: "casting_refinement_requested",
        sessionId,
        modelId: chosen.id,
        modelLabel: chosen.label,
        currentPromptPath: chosen.promptPath ?? null,
        currentPreviewPath: chosen.previewPath ?? null,
        refinementRequest: customDescription
      });
      const refinedOption = await generateRemoteRefinedModelPreview({
        env,
        publicBaseUrl,
        session,
        modelGender: session.modelGender ?? "Female",
        option: chosen,
        refinementRequest: customDescription
      });
      session.modelOptions = availableOptions.map((option) => (option.id === refinedOption.id ? refinedOption : option));
      session.selectedModel = undefined;
      session.step = "choose_model";
      await saveSession(env, session);
      logWorkerEvent({
        event: "casting_refinement_ready_for_review",
        sessionId,
        refinedModelId: refinedOption.id,
        refinedModelLabel: refinedOption.label,
        promptPath: refinedOption.promptPath ?? null,
        previewPath: refinedOption.previewPath ?? null,
        thumbnailPath: refinedOption.thumbnailPath ?? null,
        refinementRequest: customDescription
      });

      return toolResult({
        text: [
          stepTitle("Step 2: Model Face"),
          `Refined ${refinedOption.label} with your note: ${customDescription}`,
          "Review the updated casting option and choose again when it feels right.",
          ...formatModelOptions(session.modelOptions)
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          options: session.modelOptions,
          refinedModelId: refinedOption.id,
          refinementRequest: customDescription,
          ui: buildCastingGalleryUi(
            `${refinedOption.label} refined`,
            `Updated using: ${customDescription}`,
            session.modelOptions
          )
        },
        resourceUrls: refinedOption.previewPath ? [refinedOption.previewPath] : [],
        inlinePreviewUrls: refinedOption.previewPath ? [refinedOption.previewPath] : refinedOption.thumbnailPath ? [refinedOption.thumbnailPath] : []
      });
    } else if (chosen) {
      session.selectedModel = {
        id: chosen.id,
        label: chosen.label,
        description: chosen.description,
        identityFingerprint: buildIdentityFingerprint(chosen, session.modelDirection),
        setName: session.modelOptionsSet ?? "initial",
        thumbnailPath: chosen.thumbnailPath,
        previewPath: chosen.previewPath,
        promptPath: chosen.promptPath
      };
    } else {
      throw new Error(`Unknown modelId '${modelId}'.`);
    }

    session.step = "choose_clothing_source";
    await saveSession(env, session);
    logWorkerEvent({
      event: "casting_model_selected",
      sessionId,
      modelId: session.selectedModel.id,
      modelLabel: session.selectedModel.label,
      setName: session.selectedModel.setName,
      promptPath: session.selectedModel.promptPath ?? null,
      previewPath: session.selectedModel.previewPath ?? null,
      thumbnailPath: session.selectedModel.thumbnailPath ?? null,
      identityFingerprintCount: session.selectedModel.identityFingerprint?.length ?? 0
    });
    await logInfo(`Session ${sessionId}: model selected ${session.selectedModel.label}`, ctx.sessionId);

    return toolResult({
      text: [
        `Great pick. ${session.selectedModel.label} is locked in.`,
        "",
        stepTitle("Step 3: Clothing Items"),
        "I need the product images you want to feature in the shoot.",
        "How would you like to provide the clothing/product images to feature?",
        ...CLOTHING_SOURCE_OPTIONS.map((option) => `- ${option.label} [${option.value}]`)
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        selectedModel: session.selectedModel,
        options: CLOTHING_SOURCE_OPTIONS,
        ui: buildSelectedModelUi(session.selectedModel)
      },
      resourceUrls: session.selectedModel.previewPath ? [session.selectedModel.previewPath] : [],
      inlinePreviewUrls: session.selectedModel.previewPath ? [session.selectedModel.previewPath] : session.selectedModel.thumbnailPath ? [session.selectedModel.thumbnailPath] : []
    });
  }
);

server.registerTool(
  "creative_set_clothing_source",
  {
    title: "Set clothing source",
    description:
      "Stores how the outfit will be provided. This mirrors the clothing sourcing step from the demo, with the sales-analysis branch intentionally skipped.",
    inputSchema: {
      sessionId: z.string(),
      clothingSource: z.enum([
        "upload_product_images_now",
        "pull_product_images_from_store_data",
        "pull_product_images_from_local_catalog",
        "describe_the_outfit_no_product_images",
        "other"
      ]),
      notes: z.string().optional()
    }
  },
  async ({ sessionId, clothingSource, notes }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["choose_clothing_source", "collect_product_images", "review_clothing_analysis", "set_outfit"]);

    session.clothingSource = normalizeClothingSource(clothingSource);
    session.notes = notes ?? session.notes;
    session.step =
      session.clothingSource === "upload_product_images_now" || session.clothingSource === "pull_product_images_from_store_data"
        ? "collect_product_images"
        : "set_outfit";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: clothing source set to ${session.clothingSource}`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 3: Clothing Items"),
        `Clothing source locked: ${session.clothingSource}.`,
        notes ? `Notes: ${notes}` : undefined,
        session.step === "collect_product_images"
          ? "Upload or identify the product images now. For each item, include a free-form name, optional category, a short but concrete visual summary, any non-negotiable fidelity notes, and whether it is selected for the shoot."
          : "Describe the outfit that should be featured in the shoot. You can include as many free-form wardrobe items as you want.",
        "",
        `Recommended next tool: ${
          session.step === "collect_product_images" ? "creative_add_product_inputs" : "creative_set_outfit"
        }`
      ]
        .filter(Boolean)
        .join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        clothingSource: session.clothingSource,
        nextTool: session.step === "collect_product_images" ? "creative_add_product_inputs" : "creative_set_outfit"
      }
    });
  }
);

server.registerTool(
  "creative_add_product_inputs",
  {
    title: "Add product inputs",
    description:
      "Stores product images or text product references for the shoot. Categories are free-form and must come from the LLM's reading of the prompt and images.",
    inputSchema: {
      sessionId: z.string(),
      products: z
        .array(
          z.object({
            id: z.string().optional(),
            type: z.enum(["image", "text"]),
            name: z.string().describe("Free-form product name inferred from the user's product image or prompt."),
            category: z.string().optional().describe("Optional free-form category label inferred by the LLM."),
            summary: z
              .string()
              .describe(
                "Short but concrete visual summary for this item. Include discriminative details such as exact colors, paneling, silhouette, closures, hardware, logos, text, and accessory state when visible."
              ),
            fidelityNotes: z
              .array(z.string())
              .optional()
              .describe(
                "Free-form non-negotiable garment details to preserve. Prefer exact logo text, symbol-vs-text branding rules, color blocking, zipper state, hem shape, folds, closures, trim, hardware, silhouette, and placement."
              ),
            sourceRef: z.string().optional().describe("Optional public HTTP(S) URL for the product reference."),
            sourceRefs: z
              .array(z.string())
              .optional()
              .describe(
                "Optional additional public HTTP(S) product-view URLs for the same exact item: front, back, side, logo close-up, zipper close-up, hem detail, texture detail, hardware detail."
              ),
            selectedForShoot: z.boolean().describe("Whether this product is selected for the photoshoot.")
          })
        )
        .min(1)
    }
  },
  async ({ sessionId, products }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["collect_product_images", "review_clothing_analysis", "set_outfit", "set_shot_concepts"]);
    assertRemoteSourceRefs(
      products.flatMap((product) => [product.sourceRef, ...(product.sourceRefs ?? [])]),
      "Product sourceRef/sourceRefs"
    );
    assertSelectedProductsHaveSourceImages(session, products);

    session.products = products.map((product, index) =>
      enrichProductInput({
        id: product.id ?? `product_${index + 1}`,
        type: product.type,
        name: product.name,
        category: product.category,
        summary: product.summary,
        fidelityNotes: product.fidelityNotes,
        sourceRef: product.sourceRef,
        sourceRefs: Array.from(new Set([...(product.sourceRefs ?? []), ...(product.sourceRef ? [product.sourceRef] : [])])),
        selectedForShoot: product.selectedForShoot
      })
    );
    session.selectedProductIds = session.products
      .filter((product) => product.selectedForShoot)
      .map((product) => product.id);

    if (session.selectedProductIds.length === 0) {
      throw new Error("At least one product must be marked selectedForShoot=true.");
    }

    session.outfit = buildOutfitFromProducts(session.products);
    session.clothingAnalysis = buildClothingAnalysis({
      outfit: session.outfit,
      selectedModel: session.selectedModel,
      products: session.products
    });
    session.shotConcepts = [];
    session.approvedShotIds = [];
    session.step = "review_clothing_analysis";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: stored ${session.products.length} products`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 3: Clothing Items"),
        "Product inputs stored.",
        "Selected vs not selected items:",
        ...formatSelectedProducts(session.products),
        "",
        "Clothing analysis",
        session.clothingAnalysis,
        "",
        "Next, propose two concrete shot concepts that fit the references, selected model, and chosen products.",
        "Recommended next tool: creative_set_shot_concepts"
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        products: session.products,
        selectedProductIds: session.selectedProductIds,
        outfit: session.outfit,
        clothingAnalysis: session.clothingAnalysis,
        nextTool: "creative_set_shot_concepts"
      },
      sourceRefs: wardrobeSourceRefs(session)
    });
  }
);

server.registerTool(
  "creative_set_outfit",
  {
    title: "Set outfit",
    description:
      "Stores a free-form wardrobe summary and optional item list for the shoot. No garment categories are hardcoded by the server.",
    inputSchema: {
      sessionId: z.string(),
      wardrobeSummary: z.string().describe("Free-form description of the wardrobe that should appear in the photos."),
      items: z
        .array(
          z.object({
            name: z.string(),
            category: z.string().optional(),
            summary: z.string().optional(),
            fidelityNotes: z
              .array(z.string())
              .optional()
              .describe(
                "Free-form garment fidelity notes to preserve, such as exact logo text, color blocking, closures, drawcords, hem shape, folds, trim, hardware, and overall silhouette."
              ),
            sourceRef: z.string().optional().describe("Optional public HTTP(S) URL for the wardrobe item reference."),
            sourceRefs: z.array(z.string()).optional().describe("Optional additional public HTTP(S) URLs for the same wardrobe item.")
          })
        )
        .optional(),
      notes: z.string().optional()
    }
  },
  async ({ sessionId, wardrobeSummary, items, notes }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["set_outfit", "review_clothing_analysis", "set_shot_concepts"]);
    assertRemoteSourceRefs(
      (items ?? []).flatMap((item) => [item.sourceRef, ...(item.sourceRefs ?? [])]),
      "Wardrobe item sourceRef/sourceRefs"
    );

    session.outfit = {
      summary: wardrobeSummary,
      items:
        items?.map((item) =>
          enrichOutfitItem({
            ...item,
            sourceRefs: Array.from(new Set([...(item.sourceRefs ?? []), ...(item.sourceRef ? [item.sourceRef] : [])]))
          })
        ) ?? [],
      notes
    };
    session.clothingAnalysis = buildClothingAnalysis({
      outfit: session.outfit,
      selectedModel: session.selectedModel,
      products: session.products
    });
    session.shotConcepts = [];
    session.approvedShotIds = [];
    session.step = "review_clothing_analysis";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: outfit stored`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle("Step 3: Clothing Items"),
        "Clothing analysis",
        formatOutfit(session.outfit),
        "",
        session.clothingAnalysis,
        "",
        "Next, propose two concrete shot concepts that fit the references, selected model, and wardrobe.",
        "Recommended next tool: creative_set_shot_concepts"
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        outfit: session.outfit,
        clothingAnalysis: session.clothingAnalysis,
        nextTool: "creative_set_shot_concepts"
      },
      sourceRefs: wardrobeSourceRefs(session)
    });
  }
);

server.registerTool(
  "creative_set_shot_concepts",
  {
    title: "Set shot concepts",
    description:
      "Stores the proposed shot concepts generated from the confirmed references, model, and wardrobe. Locations and poses are free-form and must not be hardcoded by the server.",
    inputSchema: {
      sessionId: z.string(),
      shotConcepts: z
        .array(
          z.object({
            id: z.string().optional(),
            title: z.string(),
            summary: z.string(),
            scene: z.string(),
            pose: z.string(),
            framing: z.string(),
            lighting: z.string(),
            promptSeed: z.string()
          })
        )
        .min(1)
    }
  },
  async ({ sessionId, shotConcepts }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["review_clothing_analysis", "set_shot_concepts", "confirm_shot_concepts", "expand_campaign"]);

    session.shotConcepts = shotConcepts.map((concept, index) => ({
      id: concept.id ?? `shot_${index + 1}`,
      title: concept.title,
      summary: concept.summary,
      scene: concept.scene,
      pose: concept.pose,
      framing: concept.framing,
      lighting: concept.lighting,
      promptSeed: concept.promptSeed
    }));
    session.approvedShotIds = [];
    session.step = "confirm_shot_concepts";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: stored ${session.shotConcepts.length} shot concepts`, ctx.sessionId);

    const shotOptions = getShotConfirmOptions(session.shotConcepts);
    const stageHeading =
      session.generations.length > 0 ? stepTitle("Step 6: Campaign Expansion") : stepTitle("Step 4: Shot Concepts");

    return toolResult({
      text: [
        stageHeading,
        ...formatShotConcepts(session.shotConcepts),
        "",
        session.shotConcepts.length >= 2
          ? "These 2 shots match the current references, styling, and mood. Want to proceed with both?"
          : "Does this shot concept feel right for the campaign?",
        ...shotOptions.map((option) => `- ${option.label} [${option.value}]`),
        "To approve concepts, call creative_confirm_shot_concepts with approvedShotIds or decision='approve_both'."
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        shotConcepts: session.shotConcepts,
        options: shotOptions
      }
    });
  }
);

server.registerTool(
  "creative_confirm_shot_concepts",
  {
    title: "Confirm shot concepts",
    description:
      "Approves one or more current shot concepts for generation, or records requested adjustments.",
    inputSchema: {
      sessionId: z.string(),
      decision: z
        .string()
        .optional()
        .describe("Use 'approve_both', 'adjust_concepts', 'other', or one of the option values like 'approve_shot_01'."),
      approvedShotIds: z.array(z.string()).min(1).optional(),
      adjustments: z.string().optional()
    }
  },
  async ({ sessionId, decision, approvedShotIds, adjustments }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["confirm_shot_concepts"]);

    const resolvedShotIds = resolveApprovedShotIds(session, decision, approvedShotIds);
    if (resolvedShotIds.length === 0) {
      session.step = session.generations.length > 0 ? "expand_campaign" : "set_shot_concepts";
      await saveSession(env, session);
      return toolResult({
        text: [
          `Concepts were not approved yet.${adjustments ? ` Adjustments: ${adjustments}` : ""}`,
          "Revise the concepts, then set a new concept list."
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          adjustments,
          nextTool: "creative_set_shot_concepts"
        }
      });
    }

    const validShotIds = new Set(session.shotConcepts.map((concept) => concept.id));
    for (const shotId of resolvedShotIds) {
      if (!validShotIds.has(shotId)) {
        throw new Error(`Shot '${shotId}' does not exist in the current concept set.`);
      }
    }

    session.approvedShotIds = resolvedShotIds;
    session.step = "generate_images";
    await saveSession(env, session);
    await logInfo(`Session ${sessionId}: approved shots ${session.approvedShotIds.join(",")}`, ctx.sessionId);

    return toolResult({
      text: [
        stepTitle(session.generations.length > 0 ? "Step 6: Campaign Expansion" : "Step 5: Generate Images"),
        `Approved shots: ${session.approvedShotIds.join(", ")}`,
        "You can now generate three images for any approved shot.",
        "Recommended next tool: creative_generate_images"
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        approvedShotIds: session.approvedShotIds,
        nextTool: "creative_generate_images"
      }
    });
  }
);

registerAppTool(
  server,
  "creative_generate_images",
  {
    title: "Generate images",
    description:
      "Generates real image variations for the approved shot concepts using the assembled workflow state.",
    _meta: {
      ui: {
        resourceUri: FASHION_GALLERY_RESOURCE_URI
      }
    },
    inputSchema: {
      sessionId: z.string(),
      shotIds: z.array(z.string()).min(1).describe("Approved shot IDs from the current concept set."),
      variationsPerShot: z.number().int().min(1).max(6).default(3)
    }
  },
  async ({ sessionId, shotIds, variationsPerShot }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["generate_images", "review_results"]);

    const conceptsById = new Map<string, ShotConcept>(session.shotConcepts.map((concept) => [concept.id, concept]));
    const requestedShots = shotIds.map((shotId) => {
      if (!session.approvedShotIds.includes(shotId)) {
        throw new Error(`Shot '${shotId}' is not approved in this session.`);
      }
      const concept = conceptsById.get(shotId);
      if (!concept) {
        throw new Error(`Unknown shot '${shotId}'.`);
      }
      return concept;
    });

    const pushPartialGeneration = serializeAsync(async (partialGeneration: ShotGeneration) => {
      const existing = session.generations.find((item) => item.shotId === partialGeneration.shotId);
      const variantsByIndex = new Map<number, GeneratedVariant>();
      for (const variant of existing?.variants ?? []) {
        variantsByIndex.set(variant.index, variant);
      }
      for (const variant of partialGeneration.variants) {
        variantsByIndex.set(variant.index, variant);
      }
      session.generations = session.generations
        .filter((item) => item.shotId !== partialGeneration.shotId)
        .concat({
          shotId: partialGeneration.shotId,
          generatedAt: partialGeneration.generatedAt,
          variants: Array.from(variantsByIndex.values()).sort((left, right) => left.index - right.index)
        });
      await saveSession(env, session);
    });

    const generationResults = await Promise.all(
      requestedShots.map(async (shot) => {
        await logInfo(
          `Session ${sessionId}: generating ${variationsPerShot} image variations for ${shot.id}`,
          ctx.sessionId
        );
        const generation = await generateRemoteImages({
          env,
          publicBaseUrl,
          session,
          shot,
          variations: variationsPerShot,
          onVariantGenerated: pushPartialGeneration
        });
        await pushPartialGeneration(generation);
        await logInfo(`Session ${sessionId}: completed generation for ${shot.id}`, ctx.sessionId);
        return generation;
      })
    );

    session.step = "review_results";
    await saveSession(env, session);

    const imagePaths = generationResults.flatMap((result) => result.variants.map((variant) => variant.previewPath));
    const nextActions = getNextActionOptions(session);
    const sourceSummary = [
      `Reference images: ${session.references.filter((reference) => reference.type === "image").length}`,
      `Model face: ${session.selectedModel?.label ?? "not selected"}`,
      `Wardrobe image refs: ${wardrobeSourceRefs(session).length}`,
      `Shot concepts: ${requestedShots.map((shot) => shot.title).join(", ")}`
    ];

    return toolResult({
      text: [
        stepTitle("Step 5: Generate Images"),
        requestedShots.length > 1
          ? `Execute code\nNow generating both shots in parallel — ${variationsPerShot} variations each.`
          : [
              "Thinking",
              `Building the prompt for ${requestedShots[0].title}.`,
              "Execute code",
              "Assembling the prompt from the confirmed workflow state before generation."
            ].join("\n"),
        "Using assets:",
        ...sourceSummary.map((line) => `- ${line}`),
        requestedShots.length === 1
          ? "Source order:"
          : undefined,
        ...(requestedShots.length === 1
          ? [
              `- Reference images (${session.references.filter((reference) => reference.type === "image").length})`,
              `- Model face (${session.selectedModel?.label ?? "not selected"})`,
              `- Wardrobe image refs (${wardrobeSourceRefs(session).length})`,
              `- Shot concept (${requestedShots[0].title})`
            ]
          : []),
        "",
        ...generationResults.flatMap((result) => {
          const concept = conceptsById.get(result.shotId);
          return [
            `Generated ${result.variants.length} images for ${concept?.title ?? result.shotId}.`,
            ...result.variants.map((variant) => `- Variation ${variant.index}: ${variant.title}`)
          ];
        }),
        "",
        "What would you like to do with these?",
        ...nextActions.map((option) => `- ${option.label} [${option.value}]`)
      ].join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        generations: generationResults,
        options: nextActions,
        artifactsDir: sessionArtifactsBaseUrl(publicBaseUrl, sessionId),
        ui: buildGenerationGalleryUi(
          "Step 5: Generate Images",
          requestedShots.length > 1 ? "Parallel generation results" : requestedShots[0]?.title ?? "Generation results",
          requestedShots.length > 1
            ? "Both approved shots were generated in parallel."
            : "The latest shot results are available in the gallery canvas.",
          generationResults,
          session.shotConcepts
        )
      },
      resourceUrls: imagePaths,
      inlinePreviewUrls: generationThumbnailPaths(generationResults)
    });
  }
);

registerAppTool(
  server,
  "creative_review_results",
  {
    title: "Review generated results",
    description:
      "Returns a comparative review of the generated variants and handles the next action branches from the demo flow.",
    _meta: {
      ui: {
        resourceUri: FASHION_GALLERY_RESOURCE_URI
      }
    },
    inputSchema: {
      sessionId: z.string(),
      shotId: z.string().optional(),
      nextAction: z
        .enum(["happy_with_results", "generate_more_shots", "regenerate", "save_template", "turn_into_video_ad", "other"])
        .optional(),
      notes: z.string().optional()
    }
  },
  async ({ sessionId, shotId, nextAction, notes }, ctx) => {
    const session = await loadSession(env, sessionId);
    assertStep(session, ["review_results", "video_ad_follow_up"]);

    const generations = shotId
      ? session.generations.filter((item) => item.shotId === shotId)
      : session.generations;
    const reviewLines = generations.flatMap((generation) => {
      const concept = session.shotConcepts.find((shot) => shot.id === generation.shotId);
      return [
        `These came out strong. ${concept?.title ?? generation.shotId}: ${generation.variants.length} variations available.`,
        ...generation.variants.map((variant) => {
          const conceptForVariant = concept ?? {
            id: generation.shotId,
            title: generation.shotId,
            summary: "",
            scene: "scene",
            pose: "pose",
            framing: "framing",
            lighting: "lighting",
            promptSeed: ""
          };
          return `- Variation ${variant.index}: ${buildVariantReview(conceptForVariant, variant.index)}`;
        })
      ];
    });

    if (!nextAction) {
      const nextActions = getNextActionOptions(session, shotId);
      const imagePaths = generations.flatMap((generation) => generation.variants.map((variant) => variant.previewPath));
      const campaignSetLine =
        session.generations.length > 1
          ? `You now have a full campaign set: ${session.generations.reduce(
              (count, generation) => count + generation.variants.length,
              0
            )} total generated images across ${session.generations.length} shot groups.`
          : undefined;

      return toolResult({
        text: [
          stepTitle("Step 5: Review Results"),
          ...reviewLines,
          campaignSetLine ?? "",
          notes ? `Notes: ${notes}` : "",
          "What would you like to do with these?",
          ...nextActions.map((option) => `- ${option.label} [${option.value}]`)
        ]
          .filter(Boolean)
          .join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          options: nextActions,
          ui: buildGenerationGalleryUi(
            "Step 5: Review Results",
            "Generated campaign images",
            "Review the latest set in the gallery canvas or open the full images.",
            generations,
            session.shotConcepts
          )
        },
        resourceUrls: imagePaths,
        inlinePreviewUrls: generationThumbnailPaths(generations)
      });
    }

    if (nextAction === "save_template") {
      const skillMarkdownPath = await putTextAsset({
        env,
        publicBaseUrl,
        key: buildAssetKey(sessionId, "reusable-skill/SKILL.md"),
        text: buildReusableSkillMarkdown(session),
        contentType: "text/markdown; charset=utf-8"
      });
      const styleContextPath = await putTextAsset({
        env,
        publicBaseUrl,
        key: buildAssetKey(sessionId, "reusable-skill/style-context.json"),
        text: JSON.stringify(
          {
            goal: session.goal,
            visualDNA: session.visualDNA,
            modelDirection: session.modelDirection,
            selectedModel: session.selectedModel,
            outfit: session.outfit,
            clothingAnalysis: session.clothingAnalysis,
            shotConcepts: session.shotConcepts
          },
          null,
          2
        ),
        contentType: "application/json"
      });
      session.templatePath = styleContextPath;
      session.reusableSkillDir = `${sessionArtifactsBaseUrl(publicBaseUrl, sessionId)}reusable-skill/`;
      await saveSession(env, session);
      await logInfo(`Session ${sessionId}: saved reusable skill artifact`, ctx.sessionId);

      return toolResult({
        text: [
          stepTitle("Reusable Skill Saved"),
          `Saved reusable skill files in ${session.reusableSkillDir}.`,
          `- ${skillMarkdownPath}`,
          `- ${styleContextPath}`,
          "The workflow remains in review mode so you can keep iterating or expand the campaign."
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          reusableSkillDir: session.reusableSkillDir,
          templatePath: session.templatePath
        }
      });
    }

    if (nextAction === "turn_into_video_ad") {
      const videoAdBriefPath = await putTextAsset({
        env,
        publicBaseUrl,
        key: buildAssetKey(sessionId, "video-ad-brief.md"),
        text: buildVideoAdBrief(session, shotId),
        contentType: "text/markdown; charset=utf-8"
      });
      session.videoAdBriefPath = videoAdBriefPath;
      session.step = "video_ad_follow_up";
      await saveSession(env, session);
      await logInfo(`Session ${sessionId}: created video ad brief`, ctx.sessionId);

      return toolResult({
        text: [
          stepTitle("Video Ad Follow-Up"),
          "Created a short video ad brief from the approved style and shots.",
          `Brief: ${videoAdBriefPath}`,
          "",
          buildVideoAdBrief(session, shotId),
          "",
          "Use this as the handoff for the motion-generation branch."
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          videoAdBriefPath: session.videoAdBriefPath
        }
      });
    }

    if (nextAction === "generate_more_shots") {
      const remainingApprovedShotIds = session.approvedShotIds.filter(
        (approvedShotId) => !session.generations.some((generation) => generation.shotId === approvedShotId)
      );

      if (remainingApprovedShotIds.length > 0) {
        session.step = "generate_images";
        await saveSession(env, session);

        return toolResult({
          text: [
            stepTitle("Step 5: Generate Images"),
            `There are still approved shots waiting to be generated: ${remainingApprovedShotIds.join(", ")}`,
            "Generate the remaining approved shot variations before expanding the campaign.",
            "Recommended next tool: creative_generate_images"
          ].join("\n"),
          structuredContent: {
            sessionId,
            step: session.step,
            approvedShotIds: remainingApprovedShotIds,
            nextTool: "creative_generate_images"
          }
        });
      }

      session.step = "expand_campaign";
      await saveSession(env, session);

      return toolResult({
        text: [
          stepTitle("Step 6: Campaign Expansion"),
          "Let's keep building the campaign family.",
          "Propose the next set of locations or directions, then store them as new shot concepts.",
          "Recommended next tool: creative_set_shot_concepts"
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          nextTool: "creative_set_shot_concepts"
        }
      });
    }

    if (nextAction === "regenerate") {
      session.step = "generate_images";
      await saveSession(env, session);

      return toolResult({
        text: [
          stepTitle("Step 5: Generate Images"),
          "Regeneration requested.",
          `Call creative_generate_images again for the same approved shots: ${session.approvedShotIds.join(", ")}`
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step,
          approvedShotIds: session.approvedShotIds,
          nextTool: "creative_generate_images"
        }
      });
    }

    if (nextAction === "happy_with_results") {
      session.step = "done";
      await saveSession(env, session);

      return toolResult({
        text: [
          "That's a wrap.",
          `Session ${sessionId} is complete.`
        ].join("\n"),
        structuredContent: {
          sessionId,
          step: session.step
        }
      });
    }

    return toolResult({
      text: [
        stepTitle("Step 5: Review Results"),
        ...reviewLines,
        notes ? `Notes: ${notes}` : "",
        `Session status: ${session.step}`
      ]
        .filter(Boolean)
        .join("\n"),
      structuredContent: {
        sessionId,
        step: session.step,
        notes,
        ui: buildGenerationGalleryUi(
          "Step 5: Review Results",
          "Generated campaign images",
          "Review the latest set in the gallery canvas or open the full images.",
          generations,
          session.shotConcepts
        )
      },
      resourceUrls: generations.flatMap((generation) => generation.variants.map((variant) => variant.previewPath)),
      inlinePreviewUrls: generationThumbnailPaths(generations)
    });
  }
);

server.registerTool(
  "creative_resume_session",
  {
    title: "Resume creative session",
    description:
      "Loads an existing fashion workflow session by sessionId and returns the stored state plus the recommended next tool to continue the flow.",
    inputSchema: { sessionId: z.string() }
  },
  async ({ sessionId }) => {
    const session = await loadSession(env, sessionId);
    const generationUrls = generationPreviewPaths(session.generations);
    const nextTool = getNextToolForStep(session.step);

    return toolResult({
      text: buildResumeText(session),
      structuredContent: {
        ...session,
        nextTool,
        canContinue: session.step !== "done"
      },
      resourceUrls:
        generationUrls.length > 0
          ? generationUrls
          : session.step === "choose_model"
            ? modelImagePaths(session.modelOptions)
            : selectedModelPreviewUrls(session),
      sourceRefs: generationUrls.length > 0 ? undefined : resumeSourceRefs(session),
      inlinePreviewUrls:
        generationUrls.length > 0
          ? generationThumbnailPaths(session.generations)
          : session.step === "choose_model"
            ? modelThumbnailPaths(session.modelOptions)
            : selectedModelThumbnailUrls(session)
    });
  }
);

server.registerTool(
  "creative_get_session_status",
  {
    title: "Get session status",
    description: "Returns the current session state and a concise summary for debugging or resume flows.",
    inputSchema: { sessionId: z.string() }
  },
  async ({ sessionId }) => {
    const session = await loadSession(env, sessionId);
    return toolResult({
      text: summarizeSession(session),
      structuredContent: session
    });
  }
);
  return server;
}

export { FashionSessionDurableObject };

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const publicBaseUrl = env.PUBLIC_BASE_URL ?? url.origin;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
          "access-control-allow-headers": "authorization,content-type,mcp-session-id,last-event-id,mcp-protocol-version",
          "access-control-expose-headers": "www-authenticate,mcp-session-id,mcp-protocol-version"
        }
      });
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "fashion" });
    }

    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (!isOAuthConfigured(env)) {
        return new Response("OAuth protected resource metadata not configured", { status: 404 });
      }
      return Response.json(buildProtectedResourceMetadata(publicBaseUrl, env), {
        headers: {
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=300"
        }
      });
    }

    if (url.pathname.startsWith("/assets/")) {
      const key = url.pathname.replace(/^\/assets\//, "");
      return getAssetResponse(env, key);
    }

    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }

    if (request.method === "GET") {
      return new Response("GET stream not supported for this deployment", {
        status: 405,
        headers: {
          "access-control-allow-origin": "*"
        }
      });
    }

    const auth = await authenticateRequest(request, env, publicBaseUrl);
    if (!auth.ok) {
      return auth.response;
    }

    const server = createServer(env, publicBaseUrl);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });
    await server.connect(transport);

    const response = await transport.handleRequest(request);
    response.headers.set("access-control-allow-origin", "*");
    response.headers.set("access-control-expose-headers", "mcp-session-id,mcp-protocol-version");
    return response;
  }
};
