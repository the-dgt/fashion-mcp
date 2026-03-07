export type SessionStep =
  | "collect_reference_images"
  | "analyze_visual_dna"
  | "confirm_visual_dna"
  | "choose_model_gender"
  | "set_model_direction"
  | "choose_model"
  | "choose_clothing_source"
  | "collect_product_images"
  | "review_clothing_analysis"
  | "set_outfit"
  | "set_shot_concepts"
  | "confirm_shot_concepts"
  | "generate_images"
  | "review_results"
  | "expand_campaign"
  | "video_ad_follow_up"
  | "done";

export type DecisionOption = {
  value: string;
  label: string;
};

export type ReferenceInput = {
  id: string;
  type: "image" | "text";
  label: string;
  summary: string;
  sourceRef?: string;
};

export type VisualDNA = {
  brandPositioning: string;
  brandReferenceLine: string;
  vibe: string;
  cameraLook: string;
  lighting: string;
  colorPalette: string[];
  textures: string[];
  postProcessing: string;
  suggestedLocations: string[];
  summary: string;
};

export type ModelOption = {
  id: string;
  label: string;
  description: string;
  identityFingerprint?: string[];
  thumbnailPath?: string;
  previewPath?: string;
  promptPath?: string;
};

export type SelectedModel = {
  id: string;
  label: string;
  description: string;
  identityFingerprint?: string[];
  setName: "initial" | "characterful" | "custom";
  thumbnailPath?: string;
  previewPath?: string;
  promptPath?: string;
};

export type ClothingSource =
  | "upload_product_images_now"
  | "pull_product_images_from_store_data"
  | "describe_the_outfit_no_product_images"
  | "other";

export type ProductInput = {
  id: string;
  type: "image" | "text";
  name: string;
  category?: string;
  summary: string;
  fidelityNotes?: string[];
  sourceRef?: string;
  sourceRefs?: string[];
  selectedForShoot: boolean;
};

export type OutfitItem = {
  name: string;
  category?: string;
  summary?: string;
  fidelityNotes?: string[];
  sourceRef?: string;
  sourceRefs?: string[];
};

export type Outfit = {
  summary: string;
  items: OutfitItem[];
  notes?: string;
};

export type ShotConcept = {
  id: string;
  title: string;
  summary: string;
  scene: string;
  pose: string;
  framing: string;
  lighting: string;
  promptSeed: string;
};

export type GeneratedVariant = {
  index: number;
  promptPath: string;
  thumbnailPath?: string;
  previewPath: string;
  shotId: string;
  title: string;
};

export type ShotGeneration = {
  shotId: string;
  generatedAt: string;
  variants: GeneratedVariant[];
};

export type SessionState = {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  goal: string;
  brandName?: string;
  notes?: string;
  step: SessionStep;
  references: ReferenceInput[];
  visualDNA?: VisualDNA;
  visualDNADecision?: string;
  modelGender?: "Male" | "Female";
  modelDirection?: string;
  modelOptionsSet?: "initial" | "characterful";
  modelOptions?: ModelOption[];
  selectedModel?: SelectedModel;
  clothingSource?: ClothingSource;
  products?: ProductInput[];
  selectedProductIds?: string[];
  clothingAnalysis?: string;
  outfit?: Outfit;
  shotConcepts: ShotConcept[];
  approvedShotIds: string[];
  generations: ShotGeneration[];
  templatePath?: string;
  reusableSkillDir?: string;
  videoAdBriefPath?: string;
};
