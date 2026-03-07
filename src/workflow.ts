import type {
  ClothingSource,
  DecisionOption,
  ModelOption,
  Outfit,
  OutfitItem,
  ProductInput,
  SessionState,
  SessionStep,
  ShotConcept,
  VisualDNA
} from "./types.js";

export const VISUAL_DNA_CONFIRM_OPTIONS: DecisionOption[] = [
  { value: "yes_proceed", label: "Yes, that's the vibe — proceed" },
  { value: "adjust_details", label: "Close but I'd like to adjust some details" },
  { value: "not_quite_more_direction", label: "Not quite — let me give more direction" },
  { value: "other", label: "Other" }
];

export const MODEL_GENDER_OPTIONS: DecisionOption[] = [
  { value: "Male", label: "Male" },
  { value: "Female", label: "Female" }
];

export const CLOTHING_SOURCE_OPTIONS: DecisionOption[] = [
  { value: "upload_product_images_now", label: "I'll upload product images now" },
  { value: "pull_product_images_from_store_data", label: "Pull product images from my store's data" },
  { value: "describe_the_outfit_no_product_images", label: "Just describe the outfit — no product images" },
  { value: "other", label: "Other" }
];

export const NEXT_ACTION_OPTIONS: DecisionOption[] = [
  { value: "happy_with_results", label: "These are great — I'm happy with the results" },
  { value: "generate_more_shots", label: "Generate more variations or try new locations" },
  { value: "regenerate", label: "Regenerate — I want different variations" },
  { value: "save_template", label: "Save this style as a reusable skill" },
  { value: "turn_into_video_ad", label: "Turn one of these into a short video ad" },
  { value: "other", label: "Other" }
];

const PRODUCT_DETAIL_PATTERN =
  /\b(colorblock|panel|logo|wordmark|branding|text|letter|symbol|cross|zip|zipper|snap|button|drawcord|toggle|closure|collar|hood|pocket|cuff|hem|waistband|belt|strap|buckle|d-ring|carabiner|hardware|quilted|ribbed|pleated|knit|shell|lens|mirror|matte|baggy|relaxed|wide leg|oversized|cropped|boxy|slim|fit|silhouette|black|white|grey|gray|cream|sand|tan|beige|brown|olive|navy|blue|green|red|pink|champagne|gold|silver|purple|orange|yellow)\b/i;
const PRODUCT_LOGO_PATTERN = /\b(logo|wordmark|branding|text|letters|lettering|spell|spelled|symbol|cross)\b/i;
const PRODUCT_COLOR_PATTERN =
  /\b(black|white|grey|gray|cream|sand|tan|beige|brown|olive|navy|blue|green|red|pink|champagne|gold|silver|purple|orange|yellow|colorblock|two-tone|contrast)\b/i;
const PRODUCT_HARDWARE_PATTERN =
  /\b(zip|zipper|snap|button|drawcord|toggle|closure|strap|belt|buckle|d-ring|carabiner|hardware|puller|fastener)\b/i;
const PRODUCT_SILHOUETTE_PATTERN =
  /\b(baggy|relaxed|wide leg|oversized|cropped|boxy|slim|tailored|high collar|silhouette|fit|volume|proportion)\b/i;
const PRODUCT_STATE_PATTERN =
  /\b(open|closed|zipped|unzipped|pushed up|pulled down|around the neck|on top|visible|peeking|resting)\b/i;

function normalizeProductDetail(value: string): string | undefined {
  const normalized = value.replace(/\s+/g, " ").trim().replace(/^[,\-–—:;\s]+|[,\-–—:;\s]+$/g, "");
  return normalized.length >= 8 ? normalized : undefined;
}

function appendUniqueDetail(target: string[], value?: string): void {
  const normalized = value ? normalizeProductDetail(value) : undefined;
  if (!normalized) {
    return;
  }
  const key = normalized.toLowerCase();
  if (!target.some((item) => item.toLowerCase() === key)) {
    target.push(normalized);
  }
}

function splitProductSummary(summary: string): string[] {
  return summary
    .split(/\r?\n|;|(?<!\d)\.(?!\d)/g)
    .map((part) => normalizeProductDetail(part))
    .filter((part): part is string => Boolean(part));
}

function deriveAutoFidelityNotes(input: {
  name: string;
  category?: string;
  summary?: string;
  fidelityNotes?: string[];
  sourceRefs?: string[];
}): string[] {
  const details: string[] = [];
  for (const note of input.fidelityNotes ?? []) {
    appendUniqueDetail(details, note);
  }

  const descriptiveText = [input.name, input.category, input.summary].filter(Boolean).join(". ");
  for (const clause of splitProductSummary(input.summary ?? "")) {
    if (PRODUCT_DETAIL_PATTERN.test(clause)) {
      appendUniqueDetail(details, clause);
    }
  }

  for (const match of descriptiveText.matchAll(/["“]([^"”]{1,50})["”]/g)) {
    appendUniqueDetail(
      details,
      `Any visible text logo must read exactly "${match[1]}" with matching letter case and no extra letters or misspellings.`
    );
  }

  if (PRODUCT_LOGO_PATTERN.test(descriptiveText)) {
    appendUniqueDetail(details, "Preserve any visible logo text, symbol shape, placement, scale, and color exactly as shown.");
  }
  if (/\b(not text|symbol logo|symbol mark|x-?cross|cross shape)\b/i.test(descriptiveText)) {
    appendUniqueDetail(details, "Keep symbol-style branding as a symbol, not spelled-out text.");
  }
  if (PRODUCT_COLOR_PATTERN.test(descriptiveText)) {
    appendUniqueDetail(details, "Preserve the exact color palette, color blocking, and contrast relationships of this item.");
  }
  if (PRODUCT_HARDWARE_PATTERN.test(descriptiveText)) {
    appendUniqueDetail(details, "Preserve all closures, hardware, straps, cords, pullers, and fasteners exactly as shown.");
  }
  if (PRODUCT_SILHOUETTE_PATTERN.test(descriptiveText)) {
    appendUniqueDetail(details, "Preserve the exact silhouette, fit, volume, and proportions of this item.");
  }
  if (PRODUCT_STATE_PATTERN.test(descriptiveText)) {
    appendUniqueDetail(details, "Preserve the item's wearing state and placement exactly as described.");
  }
  if ((input.sourceRefs ?? []).length > 1) {
    appendUniqueDetail(details, "Use all attached product views as the exact source of truth for this item.");
  }

  if (details.length === 0) {
    appendUniqueDetail(
      details,
      "Preserve the exact silhouette, closures, hems, logos, hardware, folds, trim, and color relationship shown in the reference."
    );
  }

  return details.slice(0, 10);
}

export function summarizeSession(session: SessionState): string {
  return [
    `Session: ${session.sessionId}`,
    `Goal: ${session.goal}`,
    `Current step: ${session.step}`,
    `References: ${session.references.length}`,
    `Model: ${session.selectedModel?.label ?? "not selected"}`,
    `Products: ${session.products?.length ?? 0}`,
    `Outfit: ${session.outfit ? JSON.stringify(session.outfit) : "not set"}`,
    `Shot concepts: ${session.shotConcepts.length}`,
    `Approved shots: ${session.approvedShotIds.length ? session.approvedShotIds.join(", ") : "none"}`,
    `Generations: ${session.generations.length}`
  ].join("\n");
}

export function getNextToolForStep(step: SessionStep): string | undefined {
  switch (step) {
    case "collect_reference_images":
      return "creative_add_reference_inputs";
    case "analyze_visual_dna":
      return "creative_analyze_visual_dna";
    case "confirm_visual_dna":
      return "creative_confirm_visual_dna";
    case "choose_model_gender":
      return "creative_set_model_gender";
    case "set_model_direction":
      return "creative_set_model_direction";
    case "choose_model":
      return "creative_select_model";
    case "choose_clothing_source":
      return "creative_set_clothing_source";
    case "collect_product_images":
      return "creative_add_product_inputs";
    case "review_clothing_analysis":
      return "creative_set_shot_concepts";
    case "set_outfit":
      return "creative_set_outfit";
    case "set_shot_concepts":
      return "creative_set_shot_concepts";
    case "confirm_shot_concepts":
      return "creative_confirm_shot_concepts";
    case "generate_images":
      return "creative_generate_images";
    case "review_results":
      return "creative_review_results";
    case "expand_campaign":
      return "creative_set_shot_concepts";
    case "video_ad_follow_up":
      return "creative_review_results";
    case "done":
      return undefined;
  }
}

export function buildVisualDNA(input: {
  referenceSummaries: string[];
  brandName?: string;
  overrides?: Partial<VisualDNA>;
}): VisualDNA {
  const text = input.referenceSummaries.join(" ").toLowerCase();
  const hints = {
    interior: text.includes("interior") || text.includes("hotel") || text.includes("corridor") || text.includes("hallway"),
    industrial: text.includes("industrial") || text.includes("metal") || text.includes("concrete"),
    wood: text.includes("wood") || text.includes("walnut"),
    film: text.includes("film") || text.includes("35mm") || text.includes("grain"),
    warm: text.includes("warm") || text.includes("brown") || text.includes("cream")
  };
  const suggestedLocations = Array.from(
    new Set(
      [
        hints.interior ? "tight interior spaces" : undefined,
        hints.industrial ? "textured transitional spaces" : undefined,
        hints.wood ? "wood-paneled interiors" : undefined,
        text.includes("tile") || text.includes("terrazzo") ? "stone or tiled flooring" : undefined,
        text.includes("studio") || text.includes("seamless") ? "minimal studio setups" : undefined
      ].filter((value): value is string => Boolean(value))
    )
  );

  const base: VisualDNA = {
    brandPositioning:
      input.brandName ?? "high-end contemporary menswear with late-90s / early-2000s edge",
    brandReferenceLine:
      "somewhere between Martine Rose and Our Legacy; oversized tailoring mixed with streetwear staples",
    vibe: "cool kid in an old European hotel",
    cameraLook: hints.film
      ? "35mm film camera, slight softness, natural imperfections"
      : "editorial camera look with subtle softness and natural texture",
    lighting: hints.warm
      ? "available indoor light, warm and dim, practical sconces"
      : "available indoor light with low-key editorial warmth",
    colorPalette: ["warm browns", "dark wood", "cream", "black"],
    textures: ["visible film grain", "knit texture", "walnut panels", "soft plaster"],
    postProcessing: "Kodak Portra-like warmth with muted earth palette",
    suggestedLocations:
      suggestedLocations.length > 0
        ? suggestedLocations
        : ["editorial interiors", "architectural transitional spaces", "textured natural-light environments"],
    summary:
      "Brand: high-end contemporary menswear with late-90s / early-2000s edge. The style lands between Martine Rose and Our Legacy, with oversized tailoring and streetwear staples. Photography should feel filmic, warm, dim, textured, and slightly imperfect, with locations and shot concepts inferred from the reference images."
  };

  return {
    ...base,
    ...input.overrides,
    colorPalette: input.overrides?.colorPalette ?? base.colorPalette,
    textures: input.overrides?.textures ?? base.textures,
    suggestedLocations: input.overrides?.suggestedLocations ?? base.suggestedLocations
  };
}

export function getModelOptions(setName: "initial" | "characterful"): ModelOption[] {
  if (setName === "characterful") {
    return [
      {
        id: "model_a",
        label: "Model A",
        description:
          "late 20s, dark curly hair falling over the forehead, olive skin, visible skin texture and freckles, slightly asymmetrical features, prominent nose, just-rolled-out-of-bed-but-still-cool energy",
        identityFingerprint: [
          "late 20s",
          "dark curly hair over forehead",
          "olive skin",
          "visible freckles and skin texture",
          "prominent nose",
          "slightly asymmetrical features"
        ]
      },
      {
        id: "model_b",
        label: "Model B",
        description:
          "early 30s, messy dark hair, patchy stubble, warm eyes with slight crow's feet, subtle scar on the forehead, more lived-in vibe",
        identityFingerprint: [
          "early 30s",
          "messy dark hair",
          "patchy stubble",
          "warm eyes with slight crow's feet",
          "subtle forehead scar"
        ]
      },
      {
        id: "model_c",
        label: "Model C",
        description:
          "late 20s / early 30s, dark disheveled hair, heavy under-eye circles, angular nose, lean face, visible pores and uneven skin tone, quiet intensity",
        identityFingerprint: [
          "late 20s to early 30s",
          "dark disheveled hair",
          "heavy under-eye circles",
          "angular nose",
          "lean face",
          "visible pores and uneven skin tone"
        ]
      },
      {
        id: "none_generate_new_options",
        label: "None of these",
        description: "Generate new options"
      },
      {
        id: "other",
        label: "Other",
        description: "Use a custom model direction"
      }
    ];
  }

  return [
    {
      id: "model_a",
      label: "Model A",
      description: "classic, strong jaw",
      identityFingerprint: ["classic face shape", "strong jaw", "clean casting portrait"]
    },
    {
      id: "model_b",
      label: "Model B",
      description: "wavy hair, relaxed angular",
      identityFingerprint: ["wavy hair", "relaxed angular features", "clean casting portrait"]
    },
    {
      id: "model_c",
      label: "Model C",
      description: "dark, brooding intensity",
      identityFingerprint: ["dark hair", "brooding intensity", "clean casting portrait"]
    },
    {
      id: "none_generate_new_options",
      label: "None of these",
      description: "Generate new options"
    },
    {
      id: "other",
      label: "Other",
      description: "Use a custom model direction"
    }
  ];
}

export function formatModelOptions(options: ModelOption[]): string[] {
  return options.map((option) => {
    return `- ${option.label} — ${option.description} [${option.id}]`;
  });
}

export function normalizeClothingSource(value: string): ClothingSource {
  if (
    value === "upload_product_images_now" ||
    value === "pull_product_images_from_store_data" ||
    value === "describe_the_outfit_no_product_images" ||
    value === "other"
  ) {
    return value;
  }
  if (value === "pull_product_images_from_local_catalog") {
    return "pull_product_images_from_store_data";
  }
  throw new Error(`Unsupported clothing source: ${value}`);
}

export function enrichProductInput(product: ProductInput): ProductInput {
  return {
    ...product,
    fidelityNotes: deriveAutoFidelityNotes({
      name: product.name,
      category: product.category,
      summary: product.summary,
      fidelityNotes: product.fidelityNotes,
      sourceRefs: product.sourceRefs
    })
  };
}

export function enrichOutfitItem(item: OutfitItem): OutfitItem {
  return {
    ...item,
    fidelityNotes: deriveAutoFidelityNotes({
      name: item.name,
      category: item.category,
      summary: item.summary,
      fidelityNotes: item.fidelityNotes,
      sourceRefs: item.sourceRefs
    })
  };
}

export function formatOutfit(outfit: Outfit): string {
  return [
    `Wardrobe summary: ${outfit.summary}`,
    outfit.items.length
      ? `Items: ${outfit.items
          .map((item) =>
            item.category ? `${item.name} (${item.category})` : item.name
          )
          .join("; ")}`
      : undefined,
    outfit.items.length
      ? `Fidelity notes: ${outfit.items
          .flatMap((item) => item.fidelityNotes ?? [])
          .join("; ")}`
      : undefined,
    outfit.notes ? `Notes: ${outfit.notes}` : undefined
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildOutfitFromProducts(products: ProductInput[]): Outfit {
  const selected = products.filter((product) => product.selectedForShoot);
  const items: OutfitItem[] = selected.map((product) => ({
    name: product.name,
    category: product.category,
    summary: product.summary,
    fidelityNotes: product.fidelityNotes,
    sourceRef: product.sourceRef,
    sourceRefs: product.sourceRefs
  }));
  const summary = selected
    .map((product) =>
      product.category ? `${product.name} (${product.category})` : product.name
    )
    .join("; ");

  return {
    summary: summary || "No selected products yet.",
    items,
    notes:
      selected.length > 0
        ? `Selected products for shoot: ${selected
            .map((product) =>
              product.category ? `${product.name} (${product.category})` : product.name
            )
            .join("; ")}`
        : undefined
  };
}

export function formatSelectedProducts(products: ProductInput[]): string[] {
  return products.map((product) => {
    const flag = product.selectedForShoot ? "selected" : "not selected";
    const category = product.category ? ` (${product.category})` : "";
    const fidelityNotes = product.fidelityNotes ?? [];
    const fidelity =
      fidelityNotes.length > 0
        ? ` | fidelity=${fidelityNotes.slice(0, 4).join(", ")}${fidelityNotes.length > 4 ? ` (+${fidelityNotes.length - 4} more)` : ""}`
        : "";
    const sources =
      product.sourceRefs && product.sourceRefs.length > 0
        ? ` | sources=${product.sourceRefs.join(", ")}`
        : product.sourceRef
          ? ` | source=${product.sourceRef}`
          : "";
    return `- ${product.name}${category} [${product.id}] — ${flag}${sources}${fidelity}`;
  });
}

export function formatShotConcepts(concepts: ShotConcept[]): string[] {
  return concepts.flatMap((concept) => [
    `${concept.title} [${concept.id}]`,
    concept.summary,
    `Scene: ${concept.scene}`,
    `Pose: ${concept.pose}`,
    `Framing: ${concept.framing}`,
    `Lighting: ${concept.lighting}`
  ]);
}

export function formatVisualDNAForChat(visualDNA: VisualDNA): string {
  return [
    "Visual DNA",
    `Brand: ${visualDNA.brandPositioning}`,
    `Brand reference line: ${visualDNA.brandReferenceLine}`,
    `Vibe: ${visualDNA.vibe}`,
    `Camera: ${visualDNA.cameraLook}`,
    `Lighting: ${visualDNA.lighting}`,
    `Color: ${visualDNA.colorPalette.join(", ")}`,
    `Texture: ${visualDNA.textures.join(", ")}`,
    `Post: ${visualDNA.postProcessing}`,
    `Locations: ${visualDNA.suggestedLocations.join(", ")}`
  ].join("\n");
}

export function buildClothingAnalysis(input: {
  outfit: Outfit;
  selectedModel?: SessionState["selectedModel"];
  products?: ProductInput[];
}): string {
  const selectedProducts = (input.products ?? []).filter((product) => product.selectedForShoot);
  const outfitItemSourceRefs = input.outfit.items.flatMap((item) => item.sourceRefs ?? (item.sourceRef ? [item.sourceRef] : []));
  const chosenGarments = input.outfit.items.length
    ? input.outfit.items
        .map((item) => (item.category ? `${item.name} (${item.category})` : item.name))
        .join("; ")
    : input.outfit.summary;
  const modelLine = input.selectedModel
    ? `${input.selectedModel.label}: ${input.selectedModel.description}`
    : "Model not locked yet.";
  const productFitLine =
    selectedProducts.length > 0
      ? `Selected products for the shoot: ${selectedProducts
          .map((product) => (product.category ? `${product.name} (${product.category})` : product.name))
          .join("; ")}.`
      : outfitItemSourceRefs.length > 0
        ? "Wardrobe item reference images were provided for the described outfit."
      : "No explicit product images were selected, so the wardrobe direction is being driven by the described outfit.";
  const fidelityLine =
    selectedProducts.length > 0
      ? `Non-negotiable garment fidelity details: ${selectedProducts
          .flatMap((product) => product.fidelityNotes ?? [])
          .join("; ") || "Preserve silhouette, closures, hems, logos, hardware, folds, and trim exactly as shown in the selected product images."}`
      : input.outfit.items.length > 0
        ? `Non-negotiable garment fidelity details: ${input.outfit.items.flatMap((item) => item.fidelityNotes ?? []).join("; ") || "Preserve the described silhouette, closures, hems, folds, and trim."}`
        : undefined;

  return [
    `Chosen garments: ${chosenGarments}.`,
    `Model look: ${modelLine}.`,
    `${productFitLine} This keeps the styling aligned with the campaign mood while making the outfit read clearly on the body.`,
    fidelityLine
  ].join("\n");
}

export function getShotConfirmOptions(concepts: ShotConcept[]): DecisionOption[] {
  const [first, second] = concepts;
  return [
    {
      value: "approve_both",
      label: concepts.length > 1 ? "Yes, shoot both" : `Yes, shoot ${first?.title ?? "this concept"}`
    },
    ...(first
      ? [
          {
            value: `approve_${first.id}`,
            label: `Just Shot 1 (${first.title})`
          }
        ]
      : []),
    ...(second
      ? [
          {
            value: `approve_${second.id}`,
            label: `Just Shot 2 (${second.title})`
          }
        ]
      : []),
    { value: "adjust_concepts", label: "Adjust the concepts" },
    { value: "other", label: "Other" }
  ];
}

export function buildVariantReview(concept: ShotConcept, variationIndex: number): string {
  const scene = concept.scene.toLowerCase();
  const pose = concept.pose.toLowerCase();
  const lighting = concept.lighting.toLowerCase();

  const reviewTemplates = [
    `Variation 1 gives the cleanest full read of ${scene}, so the wardrobe and location breathe at the same time while the ${pose} still reads clearly.`,
    `Variation 2 feels moodier and more atmospheric, pulling more out of the ${lighting} and putting tighter emphasis on the face, silhouette, and garment texture.`,
    `Variation 3 has the strongest editorial energy, with the ${pose} reading most dynamically and the frame feeling most campaign-ready.`
  ];

  return reviewTemplates[variationIndex - 1] ?? `Variation ${variationIndex} offers another read on ${concept.title} with the same wardrobe and concept intact.`;
}

export function getNextActionOptions(session: SessionState, reviewedShotId?: string): DecisionOption[] {
  const remainingApproved = session.approvedShotIds.filter(
    (shotId) => !session.generations.some((generation) => generation.shotId === shotId)
  );
  const remainingShot = remainingApproved
    .map((shotId) => session.shotConcepts.find((concept) => concept.id === shotId))
    .find(Boolean);

  return NEXT_ACTION_OPTIONS.map((option) => {
    if (option.value === "generate_more_shots" && remainingShot) {
      return {
        ...option,
        label: `Now generate ${remainingShot.title} too`
      };
    }
    if (option.value === "regenerate" && reviewedShotId) {
      return {
        ...option,
        label: "Regenerate — I want different variations"
      };
    }
    return option;
  });
}
