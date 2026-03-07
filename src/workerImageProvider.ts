import type { GeneratedVariant, ModelOption, SelectedModel, SessionState, ShotConcept, ShotGeneration } from "./types.js";
import { getModelOptions } from "./workflow.js";
import { buildAssetKey, putBinaryAsset, putTextAsset, type WorkerAssetEnv } from "./workerAssetStore.js";

type WorkerImageEnv = WorkerAssetEnv & {
  IMAGES?: ImagesBinding;
  GEMINI_API_KEY?: string;
  GOOGLE_API_KEY?: string;
  GEMINI_IMAGE_MODEL?: string;
  GEMINI_CASTING_MODEL?: string;
  GEMINI_FINAL_MODEL?: string;
  IMAGE_GENERATION_CONCURRENCY?: string;
};

function getGoogleApiKey(env: WorkerImageEnv): string | undefined {
  return env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;
}

function getCastingImageModel(env: WorkerImageEnv): string {
  return env.GEMINI_CASTING_MODEL ?? env.GEMINI_IMAGE_MODEL ?? "gemini-3.1-flash-image-preview";
}

function getFinalImageModel(env: WorkerImageEnv): string {
  return env.GEMINI_FINAL_MODEL ?? "gemini-3-pro-image-preview";
}

function getGenerationConcurrency(env: WorkerImageEnv): number {
  const parsed = Number.parseInt(env.IMAGE_GENERATION_CONCURRENCY ?? "3", 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return 3;
  }
  return Math.min(parsed, 6);
}

function logWorkerEvent(data: Record<string, unknown>): void {
  console.log(JSON.stringify(data));
}

function getWardrobeContext(input: {
  session: SessionState;
}): {
  selectedProducts: SessionState["products"];
  identityFingerprint: string[];
  wardrobeLines: string[];
  referenceLines: string[];
  fidelityLines: string[];
} {
  const selectedProducts = (input.session.products ?? []).filter((product) => product.selectedForShoot);
  const identityFingerprint = input.session.selectedModel?.identityFingerprint ?? [];
  const wardrobeLines =
    selectedProducts.length > 0
      ? selectedProducts.map((product) =>
          product.category ? `${product.name} (${product.category}) — ${product.summary}` : `${product.name} — ${product.summary}`
        )
      : input.session.outfit?.items.map((item) =>
          item.category ? `${item.name} (${item.category}) — ${item.summary ?? "selected wardrobe item"}` : `${item.name} — ${item.summary ?? "selected wardrobe item"}`
        ) ?? [];
  const referenceLines = input.session.references.map((reference) => `${reference.label}: ${reference.summary}`);
  const fidelityLines =
    selectedProducts.length > 0
      ? selectedProducts.flatMap((product) => (product.fidelityNotes ?? []).map((note) => `${product.name}: ${note}`))
      : input.session.outfit?.items.flatMap((item) => (item.fidelityNotes ?? []).map((note) => `${item.name}: ${note}`)) ?? [];

  return {
    selectedProducts,
    identityFingerprint,
    wardrobeLines,
    referenceLines,
    fidelityLines
  };
}

type OrderedReference = {
  label: string;
  sourceRef: string;
};

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function getInternalAssetKey(publicBaseUrl: string, sourceRef: string): string | undefined {
  try {
    const assetUrl = new URL(sourceRef);
    const baseUrl = new URL(publicBaseUrl);
    if (assetUrl.origin !== baseUrl.origin || !assetUrl.pathname.startsWith("/assets/")) {
      return undefined;
    }
    return assetUrl.pathname.replace(/^\/assets\//, "");
  } catch {
    const prefix = `${trimTrailingSlash(publicBaseUrl)}/assets/`;
    return sourceRef.startsWith(prefix) ? sourceRef.slice(prefix.length) : undefined;
  }
}

function joinPromptSections(sections: Array<string | undefined>): string {
  return sections.filter(Boolean).join("\n\n");
}

function buildStyleAnchor(session: SessionState, referenceLines: string[]): string | undefined {
  const styleNotes = [
    session.visualDNA?.cameraLook,
    session.visualDNA?.lighting,
    session.visualDNA?.postProcessing,
    session.visualDNA?.vibe
  ].filter(Boolean);

  if (styleNotes.length === 0 && referenceLines.length === 0) {
    return undefined;
  }

  return [
    "STYLE ANCHOR:",
    `Match the photography style of the attached style reference image${referenceLines.length === 1 ? "" : "s"} only.`,
    styleNotes.length > 0 ? styleNotes.join(" | ") : undefined,
    referenceLines.length > 0 ? `Reference style notes:\n- ${referenceLines.join("\n- ")}` : undefined,
    "Use the style references for camera language, lighting, environment mood, and color feeling only.",
    "Do NOT copy garments, logos, or product design details from the style references."
  ]
    .filter(Boolean)
    .join("\n");
}

function buildModelIdentityBlock(session: SessionState, identityFingerprint: string[]): string {
  const identityLines = [
    session.selectedModel?.previewPath
      ? `Use the exact same person identity as the selected model preview image: ${session.selectedModel.label} — ${session.selectedModel.description}.`
      : session.selectedModel
        ? `Use this locked person identity: ${session.selectedModel.label} — ${session.selectedModel.description}.`
        : "Use the locked selected model preview as the exact face identity.",
    session.modelDirection ? `Casting direction: ${session.modelDirection}` : undefined,
    identityFingerprint.length > 0 ? `Identity fingerprint:\n- ${identityFingerprint.join("\n- ")}` : undefined,
    "Keep the same face identity, age impression, hair character, skin texture, and overall facial energy.",
    "Face should remain visible and believable unless the shot direction explicitly hides it."
  ];

  return ["FACE / MODEL IDENTITY:", ...identityLines.filter(Boolean)].join("\n");
}

function buildSceneBlock(input: {
  session: SessionState;
  shot: ShotConcept;
}): string {
  return [
    "SCENE:",
    `Campaign goal: ${input.session.goal}`,
    `Shot concept title: ${input.shot.title}`,
    `Shot concept summary: ${input.shot.summary}`,
    `Scene: ${input.shot.scene}`,
    `Pose: ${input.shot.pose}`,
    `Framing: ${input.shot.framing}`,
    `Lighting: ${input.shot.lighting}`,
    `Prompt seed:\n${input.shot.promptSeed}`
  ].join("\n");
}

function buildWardrobeItemBlocks(input: {
  session: SessionState;
  wardrobeLines: string[];
  fidelityLines: string[];
}): string[] {
  if (input.wardrobeLines.length === 0) {
    return [];
  }

  const selectedProducts = (input.session.products ?? []).filter((product) => product.selectedForShoot);
  if (selectedProducts.length > 0) {
    return selectedProducts.map((product, index) => {
      const title = index === 0 ? "HERO GARMENT" : `WARDROBE ITEM ${index + 1}`;
      const sourceLabel =
        product.sourceRefs && product.sourceRefs.length > 1
          ? "attached product reference images"
          : "attached product reference image";
      const details = [
        `${title}: The model wears the EXACT ${product.name}${product.category ? ` (${product.category})` : ""} from the ${sourceLabel}.`,
        product.summary,
        product.fidelityNotes && product.fidelityNotes.length > 0
          ? `Critical identifying details:\n- ${product.fidelityNotes.join("\n- ")}`
          : undefined,
        "Reproduce this garment EXACTLY. Preserve the silhouette, construction, panel layout, closures, trim, hardware, and exact color relationship."
      ];
      return details.filter(Boolean).join("\n");
    });
  }

  return input.wardrobeLines.map((line, index) =>
    [
      `${index === 0 ? "HERO GARMENT" : `WARDROBE ITEM ${index + 1}`}: ${line}`,
      input.fidelityLines.length > 0 && index === 0
        ? `Critical identifying details:\n- ${input.fidelityLines.join("\n- ")}`
        : undefined,
      "Keep the garment description exact and do not redesign it."
    ]
      .filter(Boolean)
      .join("\n")
  );
}

function buildCriticalRulesBlock(fidelityLines: string[]): string {
  return [
    "CRITICAL FIDELITY RULES:",
    "Preserve all provided logo content, symbol shape, placement, scale, color, and orientation exactly when present.",
    "Do NOT add any other text, logos, or brand names anywhere on the clothing, accessories, or gear.",
    "Do NOT invent or hallucinate text on gloves, pants, hardware, helmets, goggles, or secondary garments.",
    "Preserve closures, zipper paths, drawcords, seams, panels, pockets, cuffs, hems, trim, hardware, folds, silhouette, and color blocking exactly as shown.",
    "Do NOT simplify, replace, restyle, or reinterpret the selected garments.",
    fidelityLines.length > 0 ? `Non-negotiable garment notes:\n- ${fidelityLines.join("\n- ")}` : undefined
  ]
    .filter(Boolean)
    .join("\n");
}

function buildAvoidBlock(): string {
  return [
    "AVOID:",
    "golden hour lighting unless explicitly requested",
    "cinematic color grading unless explicitly requested",
    "stock photo feel",
    "AI plastic skin or plastic fabric smoothness",
    "misspelled logos or hallucinated brand text",
    "extra text on garments or accessories",
    "changing garment color, panel pattern, or construction",
    "invented fashion details not present in the selected wardrobe references"
  ].join("\n- ");
}

function getOrderedStyleReferences(session: SessionState): OrderedReference[] {
  return session.references
    .flatMap((reference, index) =>
      reference.type === "image" && reference.sourceRef
        ? [
            {
              label: reference.label || `Style reference ${index + 1}`,
              sourceRef: reference.sourceRef
            }
          ]
        : []
    )
    .slice(0, 3);
}

function getOrderedWardrobeReferences(session: SessionState): OrderedReference[] {
  const ordered: OrderedReference[] = [];
  const seen = new Set<string>();

  for (const product of (session.products ?? []).filter((item) => item.selectedForShoot)) {
    const refs = Array.from(new Set([...(product.sourceRefs ?? []), ...(product.sourceRef ? [product.sourceRef] : [])]));
    refs.forEach((sourceRef, index) => {
      if (seen.has(sourceRef)) {
        return;
      }
      seen.add(sourceRef);
      ordered.push({
        label: `${product.name}${refs.length > 1 ? ` view ${index + 1}` : ""}`,
        sourceRef
      });
    });
  }

  for (const item of session.outfit?.items ?? []) {
    const refs = Array.from(new Set([...(item.sourceRefs ?? []), ...(item.sourceRef ? [item.sourceRef] : [])]));
    refs.forEach((sourceRef, index) => {
      if (seen.has(sourceRef)) {
        return;
      }
      seen.add(sourceRef);
      ordered.push({
        label: `${item.name}${refs.length > 1 ? ` view ${index + 1}` : ""}`,
        sourceRef
      });
    });
  }

  return ordered;
}

function buildInputImageOrderBlock(lines: string[]): string | undefined {
  if (lines.length === 0) {
    return undefined;
  }

  return ["INPUT IMAGE ORDER:", ...lines.map((line) => `- ${line}`)].join("\n");
}

function getBaseScenePrompt(input: {
  session: SessionState;
  shot: ShotConcept;
  variation: number;
}): string {
  const { identityFingerprint, referenceLines } = getWardrobeContext(input);
  const styleRefs = getOrderedStyleReferences(input.session);
  const inputImageOrder = buildInputImageOrderBlock([
    ...styleRefs.map((reference, index) => `Image ${index + 1}: style reference — ${reference.label}`),
    ...(input.session.selectedModel?.previewPath
      ? [`Image ${styleRefs.length + 1}: selected model preview — ${input.session.selectedModel.label}`]
      : [])
  ]);

  return joinPromptSections([
    [
      `Photorealistic editorial fashion campaign image, variation ${input.variation}.`,
      "Build the base scene first before final wardrobe locking."
    ].join("\n"),
    buildStyleAnchor(input.session, referenceLines),
    buildModelIdentityBlock(input.session, identityFingerprint),
    buildSceneBlock(input),
    inputImageOrder,
    [
      "BASE SCENE PASS RULES:",
      "Output one high-quality, photorealistic fashion campaign base frame.",
      "This is only the base scene pass. Put the model in a plain neutral charcoal base layer with no logos, no graphics, no jacket, no standout styling details, and no accessories.",
      "Do not invent any final garment branding or technical garment details yet.",
      "Keep the same person identity as the selected model preview image.",
      "Vary only environment, framing, pose, and ambient mood in this pass.",
      "No text, no watermark, no collage, no diptych."
    ].join("\n"),
    buildAvoidBlock()
  ]);
}

function getGarmentLockPrompt(input: {
  session: SessionState;
  shot: ShotConcept;
  variation: number;
}): string {
  const { identityFingerprint, wardrobeLines, fidelityLines, referenceLines } = getWardrobeContext(input);
  const wardrobeRefs = getOrderedWardrobeReferences(input.session);
  const inputImageOrder = buildInputImageOrderBlock([
    "Image 1: locked base scene",
    ...(input.session.selectedModel?.previewPath ? [`Image 2: selected model preview — ${input.session.selectedModel.label}`] : []),
    ...wardrobeRefs.map((reference, index) => {
      const imageIndex = 1 + (input.session.selectedModel?.previewPath ? 1 : 0) + index + 1;
      return `Image ${imageIndex}: wardrobe reference — ${reference.label}`;
    })
  ]);

  return joinPromptSections([
    [
      `Photorealistic editorial fashion campaign image, variation ${input.variation}.`,
      "Edit the locked base scene and replace the placeholder clothing with the exact selected wardrobe."
    ].join("\n"),
    buildStyleAnchor(input.session, referenceLines),
    buildModelIdentityBlock(input.session, identityFingerprint),
    buildSceneBlock(input),
    inputImageOrder,
    buildWardrobeItemBlocks({
      session: input.session,
      wardrobeLines,
      fidelityLines
    }).join("\n\n"),
    [
      "WARDROBE LOCK RULES:",
      `Clothing analysis: ${input.session.clothingAnalysis ?? "n/a"}`,
      "Image 1 is the locked base scene. Preserve its face identity, body proportions, pose, framing, lighting, and environment.",
      "Any later input images after the locked base scene are attached in the exact order listed above. Use that exact image order when interpreting the references.",
      "The attached wardrobe reference images are the exact wardrobe source of truth.",
      "Replace the placeholder base-layer clothing with the exact garments from the selected wardrobe references.",
      "The wardrobe in the final image must come only from the selected wardrobe reference images or explicit outfit items from the clothing step.",
      "Color must match the selected wardrobe references exactly. Do not create a new tint, saturation shift, or alternate colorway.",
      "Garment state must match the selected wardrobe references exactly: zipped stays zipped, open stays open, visible drawcords stay visible, and missing features must remain absent.",
      "Do not change the person's face, hair, identity, body, pose, camera angle, or environment in this pass. Only replace the wardrobe and preserve it exactly.",
      "Output one photorealistic edited image."
    ].join("\n"),
    buildCriticalRulesBlock(fidelityLines),
    buildAvoidBlock()
  ]);
}

function getGarmentFidelityPolishPrompt(input: {
  session: SessionState;
  shot: ShotConcept;
  variation: number;
}): string {
  const { fidelityLines } = getWardrobeContext(input);
  const wardrobeRefs = getOrderedWardrobeReferences(input.session);
  const inputImageOrder = buildInputImageOrderBlock([
    "Image 1: current near-final frame",
    ...wardrobeRefs.map((reference, index) => `Image ${index + 2}: wardrobe reference — ${reference.label}`)
  ]);

  return joinPromptSections([
    `Perform a final garment fidelity correction pass for variation ${input.variation}.`,
    inputImageOrder,
    [
      "POLISH RULES:",
      "Image 1 is the current near-final frame. Preserve the face, body, pose, camera, environment, and lighting exactly.",
      "Any later input images after Image 1 are attached in the exact order listed above. Use that exact image order when interpreting the references.",
      "The attached wardrobe reference images are the source of truth for the garments.",
      "Correct only garment fidelity issues: logo content, logo size, logo position, logo color, symbol shape, seam placement, zipper line, zipper state, pocket placement, hem shape, cuffs, trim, hardware, folds, silhouette, and exact garment colors.",
      "Do not alter the composition or identity. Do not stylize. Do not reinterpret the garments.",
      "Output one photorealistic corrected image."
    ].join("\n"),
    buildCriticalRulesBlock(fidelityLines),
    buildAvoidBlock()
  ]);
}

type GooglePart =
  | { text: string }
  | {
      inlineData: {
        data: string;
        mimeType: string;
        mediaResolution?: "MEDIA_RESOLUTION_UNSPECIFIED" | "MEDIA_RESOLUTION_LOW" | "MEDIA_RESOLUTION_MEDIUM" | "MEDIA_RESOLUTION_HIGH";
      };
    };

async function loadSourceImagePart(
  input: {
    env: WorkerImageEnv;
    publicBaseUrl: string;
    sourceRef: string;
  },
  options?: {
    mediaResolution?: "MEDIA_RESOLUTION_UNSPECIFIED" | "MEDIA_RESOLUTION_LOW" | "MEDIA_RESOLUTION_MEDIUM" | "MEDIA_RESOLUTION_HIGH";
  }
): Promise<GooglePart | undefined> {
  const { env, publicBaseUrl, sourceRef } = input;
  if (!sourceRef.startsWith("http://") && !sourceRef.startsWith("https://")) {
    throw new Error(
      `Remote worker cannot access local source path '${sourceRef}'. Use a public HTTP(S) URL or uploaded asset URL instead.`
    );
  }

  try {
    const internalAssetKey = getInternalAssetKey(publicBaseUrl, sourceRef);
    if (internalAssetKey) {
      const object = await env.FASHION_ASSETS.get(internalAssetKey);
      if (!object) {
        throw new Error(`R2 asset not found for key '${internalAssetKey}'`);
      }
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      const mimeType = headers.get("content-type")?.split(";")[0];
      if (!mimeType?.startsWith("image/")) {
        return undefined;
      }
      const bytes = Buffer.from(await object.arrayBuffer());
      return {
        inlineData: {
          data: bytes.toString("base64"),
          mimeType,
          mediaResolution: options?.mediaResolution
        }
      };
    }

    const response = await fetch(sourceRef);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const mimeType = response.headers.get("content-type")?.split(";")[0];
    if (!mimeType?.startsWith("image/")) {
      return undefined;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      inlineData: {
        data: bytes.toString("base64"),
        mimeType,
        mediaResolution: options?.mediaResolution
      }
    };
  } catch (error) {
    console.error(`Unable to load source image '${sourceRef}' for generation:`, error);
    return undefined;
  }
}

async function loadModelIdentityParts(env: WorkerImageEnv, publicBaseUrl: string, session: SessionState): Promise<GooglePart[]> {
  const parts: GooglePart[] = [];
  const sourceRefs = [session.selectedModel?.previewPath].filter(Boolean) as string[];

  for (const sourceRef of sourceRefs) {
    const part = await loadSourceImagePart({ env, publicBaseUrl, sourceRef });
    if (part) {
      parts.push(part);
    }
  }

  return parts;
}

function countSelectedProductSourceRefs(session: SessionState): number {
  return Array.from(new Set(getSelectedProductSourceRefs(session))).length;
}

function getOutfitItemSourceRefs(session: SessionState): string[] {
  return getOrderedWardrobeReferences({
    ...session,
    products: [],
    outfit: session.outfit
  }).map((reference) => reference.sourceRef);
}

function getSelectedWardrobeSourceRefs(session: SessionState): string[] {
  return getOrderedWardrobeReferences(session).map((reference) => reference.sourceRef);
}

function countSelectedWardrobeSourceRefs(session: SessionState): number {
  return getSelectedWardrobeSourceRefs(session).length;
}

function assertRequiredGenerationAssets(input: {
  session: SessionState;
  styleReferenceParts: GooglePart[];
  modelIdentityParts: GooglePart[];
  wardrobeReferenceParts: GooglePart[];
}): void {
  const styleImageRefCount = input.session.references.filter(
    (reference) => reference.type === "image" && Boolean(reference.sourceRef)
  ).length;
  const expectedModelRefCount = input.session.selectedModel?.previewPath ? 1 : 0;
  const expectedWardrobeRefCount = countSelectedWardrobeSourceRefs(input.session);

  if (input.session.selectedModel && !input.session.selectedModel.previewPath) {
    throw new Error(
      "Selected model has no locked preview image. The worker would drift face identity, so generation was stopped."
    );
  }

  if (styleImageRefCount > 0 && input.styleReferenceParts.length === 0) {
    throw new Error("Style reference images were provided but could not be loaded for generation.");
  }

  if (expectedModelRefCount > 0 && input.modelIdentityParts.length < expectedModelRefCount) {
    throw new Error(
      "Selected model preview could not be loaded for generation. The worker would drift face identity, so generation was stopped."
    );
  }

  if (expectedWardrobeRefCount > 0 && input.wardrobeReferenceParts.length < expectedWardrobeRefCount) {
    throw new Error(
      "One or more wardrobe reference images could not be loaded for generation. The worker would drift wardrobe fidelity, so generation was stopped."
    );
  }
}

async function loadStyleReferenceParts(env: WorkerImageEnv, publicBaseUrl: string, session: SessionState): Promise<GooglePart[]> {
  const parts: GooglePart[] = [];
  const sourceRefs = getOrderedStyleReferences(session).map((reference) => reference.sourceRef);

  for (const sourceRef of sourceRefs) {
    const part = await loadSourceImagePart({ env, publicBaseUrl, sourceRef });
    if (part) {
      parts.push(part);
    }
  }

  return parts;
}

function getSelectedProductSourceRefs(session: SessionState): string[] {
  return (session.products ?? [])
    .filter((product) => product.selectedForShoot)
    .flatMap((product) => {
      if (product.sourceRefs && product.sourceRefs.length > 0) {
        return product.sourceRefs;
      }
      return product.sourceRef ? [product.sourceRef] : [];
    });
}

async function loadWardrobeReferenceParts(env: WorkerImageEnv, publicBaseUrl: string, session: SessionState): Promise<GooglePart[]> {
  const parts: GooglePart[] = [];
  const sourceRefs = getSelectedWardrobeSourceRefs(session);

  for (const sourceRef of sourceRefs) {
    const part = await loadSourceImagePart({ env, publicBaseUrl, sourceRef });
    if (part) {
      parts.push(part);
    }
  }

  return parts;
}

function buildBaseSceneParts(input: {
  session: SessionState;
  shot: ShotConcept;
  variation: number;
  styleReferenceParts: GooglePart[];
  modelIdentityParts: GooglePart[];
}): GooglePart[] {
  return [
    ...input.styleReferenceParts,
    ...input.modelIdentityParts,
    {
      text: getBaseScenePrompt(input)
    }
  ];
}

function buildGarmentLockParts(input: {
  session: SessionState;
  shot: ShotConcept;
  variation: number;
  baseFramePart: GooglePart;
  modelIdentityParts: GooglePart[];
  wardrobeReferenceParts: GooglePart[];
}): GooglePart[] {
  return [
    input.baseFramePart,
    ...input.modelIdentityParts,
    ...input.wardrobeReferenceParts,
    {
      text: getGarmentLockPrompt(input)
    }
  ];
}

function buildGarmentFidelityPolishParts(input: {
  session: SessionState;
  shot: ShotConcept;
  variation: number;
  garmentLockedPart: GooglePart;
  wardrobeReferenceParts: GooglePart[];
}): GooglePart[] {
  return [
    input.garmentLockedPart,
    ...input.wardrobeReferenceParts,
    {
      text: getGarmentFidelityPolishPrompt(input)
    }
  ];
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        return;
      }
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function generateGoogleImage(
  env: WorkerImageEnv,
  parts: GooglePart[],
  options?: {
    model?: string;
    imageSize?: "1K" | "2K" | "4K";
    aspectRatio?: "1:1" | "3:4" | "4:3" | "9:16" | "16:9";
    mediaResolution?: "MEDIA_RESOLUTION_UNSPECIFIED" | "MEDIA_RESOLUTION_LOW" | "MEDIA_RESOLUTION_MEDIUM" | "MEDIA_RESOLUTION_HIGH";
  }
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const apiKey = getGoogleApiKey(env);
  if (!apiKey) {
    throw new Error("Google image generation is not configured. Set GEMINI_API_KEY or GOOGLE_API_KEY.");
  }

  const model = options?.model ?? getFinalImageModel(env);
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts
        }
      ],
      generationConfig: {
        responseModalities: ["Image"],
        imageConfig: {
          aspectRatio: options?.aspectRatio ?? "3:4",
          imageSize: options?.imageSize ?? "1K"
        }
      }
    })
  });

  if (!response.ok) {
    throw new Error(`Google image generation failed (${response.status}): ${await response.text()}`);
  }

  const payload = (await response.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: {
            data?: string;
            mimeType?: string;
          };
        }>;
      };
    }>;
  };

  const inlineData = payload.candidates
    ?.flatMap((candidate) => candidate.content?.parts ?? [])
    .find((part) => part.inlineData?.data)?.inlineData;

  if (!inlineData?.data || !inlineData.mimeType) {
    throw new Error(`Google image generation returned no image payload for model '${model}'.`);
  }

  return {
    bytes: Buffer.from(inlineData.data, "base64"),
    mimeType: inlineData.mimeType
  };
}

function extensionFromMimeType(mimeType: string): string {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    default:
      return "bin";
  }
}

async function readableStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function createThumbnail(input: {
  env: WorkerImageEnv;
  bytes: Uint8Array;
  mimeType: string;
}): Promise<{ bytes: Uint8Array; mimeType: string } | undefined> {
  if (!input.env.IMAGES) {
    return undefined;
  }

  try {
    const result = await input.env.IMAGES.input(new Blob([input.bytes], { type: input.mimeType }).stream())
      .transform({
        width: 256,
        fit: "scale-down"
      })
      .output({
        format: "image/webp",
        quality: 60
      });
    return {
      bytes: await readableStreamToBytes(result.image()),
      mimeType: result.contentType()
    };
  } catch (error) {
    console.error("Unable to create image thumbnail:", error);
    return undefined;
  }
}

function imageBytesToPart(input: {
  bytes: Uint8Array;
  mimeType: string;
  mediaResolution?: "MEDIA_RESOLUTION_UNSPECIFIED" | "MEDIA_RESOLUTION_LOW" | "MEDIA_RESOLUTION_MEDIUM" | "MEDIA_RESOLUTION_HIGH";
}): GooglePart {
  return {
    inlineData: {
      data: Buffer.from(input.bytes).toString("base64"),
      mimeType: input.mimeType,
      mediaResolution: input.mediaResolution
    }
  };
}

function getModelHeadshotPrompt(input: {
  session: SessionState;
  modelGender: "Male" | "Female";
  option: ModelOption;
  refinementRequest?: string;
}): string {
  return [
    `Create a realistic casting headshot for ${input.option.label}.`,
    `Gender direction: ${input.modelGender}`,
    `Face direction: ${input.option.description}`,
    input.refinementRequest ? `Refinement request: ${input.refinementRequest}` : undefined,
    `Visual DNA context: ${input.session.visualDNA?.summary ?? "fashion editorial campaign"}`,
    "Shot type: close-up portrait, straight-on, head and upper shoulders only.",
    "Background: clean white seamless studio background, passport or casting-polaroid style.",
    "Lighting: soft even studio light, minimal shadows, neutral color.",
    "Expression: calm, neutral, natural, not smiling broadly.",
    "Styling: simple black or white crew-neck top, no distracting accessories.",
    "Preserve the same person identity if this is a refinement of an already selected casting option.",
    "Output one single photorealistic portrait image, no text, no collage, no border."
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function generateRemoteRefinedModelPreview(input: {
  env: WorkerImageEnv;
  publicBaseUrl: string;
  session: SessionState;
  modelGender: "Male" | "Female";
  option: ModelOption;
  refinementRequest: string;
}): Promise<ModelOption> {
  const genderSlug = input.modelGender.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const prompt = getModelHeadshotPrompt({
    session: input.session,
    modelGender: input.modelGender,
    option: {
      ...input.option,
      description: `${input.option.description}; ${input.refinementRequest}`
    },
    refinementRequest: input.refinementRequest
  });
  const promptKey = buildAssetKey(
    input.session.sessionId,
    `models/refined_${genderSlug}_${input.option.id}.prompt.txt`
  );
  const promptPath = await putTextAsset({
    env: input.env,
    publicBaseUrl: input.publicBaseUrl,
    key: promptKey,
    text: prompt
  });
  const lockedPreview = input.option.previewPath ?? input.session.selectedModel?.previewPath;
  logWorkerEvent({
    event: "casting_refinement_prompt_compiled",
    sessionId: input.session.sessionId,
    modelGender: input.modelGender,
    optionId: input.option.id,
    optionLabel: input.option.label,
    refinementRequest: input.refinementRequest,
    promptPath,
    lockedPreviewPath: lockedPreview ?? null,
    lockedPreviewExpected: Boolean(lockedPreview)
  });

  const imageParts = [{ text: prompt }];
  let lockedPreviewLoaded = false;
  if (lockedPreview) {
    const lockedPart = await loadSourceImagePart({
      env: input.env,
      publicBaseUrl: input.publicBaseUrl,
      sourceRef: lockedPreview
    });
    if (lockedPart) {
      imageParts.push(lockedPart);
      lockedPreviewLoaded = true;
    }
  }

  if (lockedPreview && !lockedPreviewLoaded) {
    throw new Error(
      "Locked casting preview could not be loaded for refinement. The worker would drift face identity, so model refinement was stopped."
    );
  }

  const image = await generateGoogleImage(input.env, imageParts, {
    model: getCastingImageModel(input.env),
    imageSize: "1K",
    aspectRatio: "3:4"
  });
  const extension = extensionFromMimeType(image.mimeType);
  const previewKey = buildAssetKey(
    input.session.sessionId,
    `models/refined_${genderSlug}_${input.option.id}.${extension}`
  );
  const previewPath = await putBinaryAsset({
    env: input.env,
    publicBaseUrl: input.publicBaseUrl,
    key: previewKey,
    bytes: image.bytes,
    contentType: image.mimeType
  });
  const thumbnail = await createThumbnail({
    env: input.env,
    bytes: image.bytes,
    mimeType: image.mimeType
  });
  const thumbnailPath = thumbnail
    ? await putBinaryAsset({
        env: input.env,
        publicBaseUrl: input.publicBaseUrl,
        key: buildAssetKey(input.session.sessionId, `models/refined_${genderSlug}_${input.option.id}.thumb.webp`),
        bytes: thumbnail.bytes,
        contentType: thumbnail.mimeType
      })
    : undefined;

  logWorkerEvent({
    event: "casting_refinement_generated",
    sessionId: input.session.sessionId,
    modelGender: input.modelGender,
    optionId: input.option.id,
    optionLabel: input.option.label,
    refinementRequest: input.refinementRequest,
    promptPath,
    previewPath,
    thumbnailPath: thumbnailPath ?? null,
    lockedPreviewPath: lockedPreview ?? null,
    lockedPreviewLoaded
  });

  return {
    ...input.option,
    description: `${input.option.description}; ${input.refinementRequest}`,
    identityFingerprint: Array.from(new Set([...(input.option.identityFingerprint ?? []), input.refinementRequest])),
    thumbnailPath,
    promptPath,
    previewPath
  };
}

export async function generateRemoteCustomModelPreview(input: {
  env: WorkerImageEnv;
  publicBaseUrl: string;
  session: SessionState;
  modelGender: "Male" | "Female";
  directionSummary: string;
}): Promise<SelectedModel> {
  const genderSlug = input.modelGender.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const customModelOption: ModelOption = {
    id: "custom",
    label: "Custom model",
    description: input.directionSummary,
    identityFingerprint: input.directionSummary
      .split(/[.,;]/)
      .map((part) => part.trim())
      .filter(Boolean)
      .slice(0, 12)
  };
  const prompt = getModelHeadshotPrompt({
    session: input.session,
    modelGender: input.modelGender,
    option: customModelOption
  });
  const baseName = `models/custom_${genderSlug}_${Date.now()}`;
  const promptPath = await putTextAsset({
    env: input.env,
    publicBaseUrl: input.publicBaseUrl,
    key: buildAssetKey(input.session.sessionId, `${baseName}.prompt.txt`),
    text: prompt
  });
  logWorkerEvent({
    event: "casting_custom_prompt_compiled",
    sessionId: input.session.sessionId,
    modelGender: input.modelGender,
    promptPath
  });

  const image = await generateGoogleImage(input.env, [{ text: prompt }], {
    model: getCastingImageModel(input.env),
    imageSize: "1K",
    aspectRatio: "3:4"
  });
  const extension = extensionFromMimeType(image.mimeType);
  const previewPath = await putBinaryAsset({
    env: input.env,
    publicBaseUrl: input.publicBaseUrl,
    key: buildAssetKey(input.session.sessionId, `${baseName}.${extension}`),
    bytes: image.bytes,
    contentType: image.mimeType
  });
  const thumbnail = await createThumbnail({
    env: input.env,
    bytes: image.bytes,
    mimeType: image.mimeType
  });
  const thumbnailPath = thumbnail
    ? await putBinaryAsset({
        env: input.env,
        publicBaseUrl: input.publicBaseUrl,
        key: buildAssetKey(input.session.sessionId, `${baseName}.thumb.webp`),
        bytes: thumbnail.bytes,
        contentType: thumbnail.mimeType
      })
    : undefined;

  logWorkerEvent({
    event: "casting_custom_generated",
    sessionId: input.session.sessionId,
    modelGender: input.modelGender,
    promptPath,
    previewPath,
    thumbnailPath: thumbnailPath ?? null
  });

  return {
    id: "custom",
    label: "Custom model",
    description: input.directionSummary,
    identityFingerprint: customModelOption.identityFingerprint,
    setName: "custom",
    promptPath,
    previewPath,
    thumbnailPath
  };
}

export async function generateRemoteModelOptionPreviews(input: {
  env: WorkerImageEnv;
  publicBaseUrl: string;
  session: SessionState;
  setName: "initial" | "characterful";
  modelGender: "Male" | "Female";
  onPreviewGenerated?: (option: ModelOption) => Promise<void>;
}): Promise<ModelOption[]> {
  const baseOptions = getModelOptions(input.setName);
  const genderSlug = input.modelGender.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const concurrency = getGenerationConcurrency(input.env);
  const realOptions = baseOptions.filter((option) => option.id !== "none_generate_new_options" && option.id !== "other");
  const generatedOptions = await mapWithConcurrency(realOptions, concurrency, async (option) => {
    const prompt = getModelHeadshotPrompt({
      session: input.session,
      modelGender: input.modelGender,
      option
    });
    const promptKey = buildAssetKey(input.session.sessionId, `models/${input.setName}_${genderSlug}_${option.id}.prompt.txt`);
    const promptPath = await putTextAsset({
      env: input.env,
      publicBaseUrl: input.publicBaseUrl,
      key: promptKey,
      text: prompt
    });
    logWorkerEvent({
      event: "casting_prompt_compiled",
      sessionId: input.session.sessionId,
      setName: input.setName,
      modelGender: input.modelGender,
      optionId: option.id,
      optionLabel: option.label,
      optionDescription: option.description,
      promptPath
    });

    const image = await generateGoogleImage(input.env, [{ text: prompt }], {
      model: getCastingImageModel(input.env),
      imageSize: "1K",
      aspectRatio: "3:4"
    });
    const extension = extensionFromMimeType(image.mimeType);
    const previewKey = buildAssetKey(input.session.sessionId, `models/${input.setName}_${genderSlug}_${option.id}.${extension}`);
    const previewPath = await putBinaryAsset({
      env: input.env,
      publicBaseUrl: input.publicBaseUrl,
      key: previewKey,
      bytes: image.bytes,
      contentType: image.mimeType
    });
    const thumbnail = await createThumbnail({
      env: input.env,
      bytes: image.bytes,
      mimeType: image.mimeType
    });
    const thumbnailPath = thumbnail
      ? await putBinaryAsset({
          env: input.env,
          publicBaseUrl: input.publicBaseUrl,
          key: buildAssetKey(input.session.sessionId, `models/${input.setName}_${genderSlug}_${option.id}.thumb.webp`),
          bytes: thumbnail.bytes,
          contentType: thumbnail.mimeType
        })
      : undefined;

    logWorkerEvent({
      event: "casting_preview_generated",
      sessionId: input.session.sessionId,
      setName: input.setName,
      modelGender: input.modelGender,
      optionId: option.id,
      optionLabel: option.label,
      promptPath,
      previewPath,
      thumbnailPath: thumbnailPath ?? null
    });

    const generatedOption = {
      ...option,
      thumbnailPath,
      promptPath,
      previewPath
    };

    if (input.onPreviewGenerated) {
      await input.onPreviewGenerated(generatedOption);
    }

    return generatedOption;
  });
  const generatedMap = new Map(generatedOptions.map((option) => [option.id, option]));

  return baseOptions.map((option) => generatedMap.get(option.id) ?? option);
}

export async function generateRemoteImages(input: {
  env: WorkerImageEnv;
  publicBaseUrl: string;
  session: SessionState;
  shot: ShotConcept;
  variations: number;
  onVariantGenerated?: (partialGeneration: ShotGeneration) => Promise<void>;
}): Promise<ShotGeneration> {
  const concurrency = getGenerationConcurrency(input.env);
  const styleReferenceParts = await loadStyleReferenceParts(input.env, input.publicBaseUrl, input.session);
  const modelIdentityParts = await loadModelIdentityParts(input.env, input.publicBaseUrl, input.session);
  const wardrobeReferenceParts = await loadWardrobeReferenceParts(input.env, input.publicBaseUrl, input.session);
  assertRequiredGenerationAssets({
    session: input.session,
    styleReferenceParts,
    modelIdentityParts,
    wardrobeReferenceParts
  });
  const variationNumbers = Array.from({ length: input.variations }, (_, index) => index + 1);
  const variants = await mapWithConcurrency(variationNumbers, concurrency, async (index) => {
    const baseName = `${input.shot.id}_v${String(index).padStart(2, "0")}`;
    const baseScenePrompt = getBaseScenePrompt({
      session: input.session,
      shot: input.shot,
      variation: index
    });
    const garmentLockPrompt = getGarmentLockPrompt({
      session: input.session,
      shot: input.shot,
      variation: index
    });
    const garmentFidelityPrompt = getGarmentFidelityPolishPrompt({
      session: input.session,
      shot: input.shot,
      variation: index
    });
    const promptPath = await putTextAsset({
      env: input.env,
      publicBaseUrl: input.publicBaseUrl,
      key: buildAssetKey(input.session.sessionId, `${baseName}.prompt.txt`),
      text: [
        `Title: ${input.shot.title} — variation ${index}`,
        "=== BASE SCENE PASS ===",
        baseScenePrompt,
        "=== GARMENT LOCK PASS ===",
        garmentLockPrompt,
        "=== FIDELITY POLISH PASS ===",
        garmentFidelityPrompt
      ].join("\n\n")
    });
    logWorkerEvent({
      event: "image_generation_prompt_compiled",
      sessionId: input.session.sessionId,
      shotId: input.shot.id,
      shotTitle: input.shot.title,
      variation: index,
      promptPath,
      styleReferenceCount: styleReferenceParts.length,
      modelIdentityCount: modelIdentityParts.length,
      selectedProductReferenceCount: countSelectedProductSourceRefs(input.session),
      wardrobeReferenceCount: wardrobeReferenceParts.length,
      approvedShotIds: input.session.approvedShotIds
    });

    const baseSceneImage = await generateGoogleImage(
      input.env,
      buildBaseSceneParts({
        session: input.session,
        shot: input.shot,
        variation: index,
        styleReferenceParts,
        modelIdentityParts
      }),
      {
        model: getFinalImageModel(input.env),
        imageSize: "2K",
        aspectRatio: "3:4"
      }
    );

    const garmentLockedImage = await generateGoogleImage(
      input.env,
      buildGarmentLockParts({
        session: input.session,
        shot: input.shot,
        variation: index,
        baseFramePart: imageBytesToPart({
          bytes: baseSceneImage.bytes,
          mimeType: baseSceneImage.mimeType
        }),
        modelIdentityParts,
        wardrobeReferenceParts
      }),
      {
        model: getFinalImageModel(input.env),
        imageSize: "2K",
        aspectRatio: "3:4"
      }
    );

    const image = await generateGoogleImage(
      input.env,
      buildGarmentFidelityPolishParts({
        session: input.session,
        shot: input.shot,
        variation: index,
        garmentLockedPart: imageBytesToPart({
          bytes: garmentLockedImage.bytes,
          mimeType: garmentLockedImage.mimeType
        }),
        wardrobeReferenceParts
      }),
      {
        model: getFinalImageModel(input.env),
        imageSize: "2K",
        aspectRatio: "3:4"
      }
    );
    const extension = extensionFromMimeType(image.mimeType);
    const previewKey = buildAssetKey(input.session.sessionId, `${baseName}.${extension}`);
    const previewPath = await putBinaryAsset({
      env: input.env,
      publicBaseUrl: input.publicBaseUrl,
      key: previewKey,
      bytes: image.bytes,
      contentType: image.mimeType
    });
    const thumbnail = await createThumbnail({
      env: input.env,
      bytes: image.bytes,
      mimeType: image.mimeType
    });
    const thumbnailPath = thumbnail
      ? await putBinaryAsset({
          env: input.env,
          publicBaseUrl: input.publicBaseUrl,
          key: buildAssetKey(input.session.sessionId, `${baseName}.thumb.webp`),
          bytes: thumbnail.bytes,
          contentType: thumbnail.mimeType
        })
      : undefined;

    const variant = {
      index,
      promptPath,
      thumbnailPath,
      previewPath,
      shotId: input.shot.id,
      title: `${input.shot.title} — variation ${index}`
    };

    if (input.onVariantGenerated) {
      await input.onVariantGenerated({
        shotId: input.shot.id,
        generatedAt: new Date().toISOString(),
        variants: [variant]
      });
    }

    return variant;
  });
  variants.sort((left, right) => left.index - right.index);

  return {
    shotId: input.shot.id,
    generatedAt: new Date().toISOString(),
    variants
  };
}
