import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildClothingAnalysis,
  buildOutfitFromProducts,
  buildVisualDNA,
  enrichProductInput,
  getModelOptions,
  getNextActionOptions,
  getNextToolForStep,
  normalizeClothingSource,
  summarizeSession
} from "../src/workflow.js";
import type { SessionState } from "../src/types.js";

describe("workflow logic", () => {
  it("builds visual DNA from reference summaries", () => {
    const dna = buildVisualDNA({
      brandName: "NordPeak",
      referenceSummaries: [
        "35mm film editorial in a warm wood-paneled hotel corridor with subtle grain"
      ]
    });
    assert.equal(dna.brandPositioning, "NordPeak");
    assert.ok(dna.cameraLook.includes("35mm"));
    assert.ok(dna.suggestedLocations.includes("wood-paneled interiors"));
    assert.ok(dna.colorPalette.length > 0);
  });

  it("returns distinct casting descriptions for initial and characterful sets", () => {
    const initial = getModelOptions("initial");
    const characterful = getModelOptions("characterful");
    assert.ok(initial.length >= 3);
    assert.ok(characterful.length >= 3);
    assert.notEqual(initial[0].description, characterful[0].description);
  });

  it("normalizes clothing source strings and rejects unsupported values", () => {
    assert.equal(normalizeClothingSource("upload_product_images_now"), "upload_product_images_now");
    assert.equal(
      normalizeClothingSource("pull_product_images_from_local_catalog"),
      "pull_product_images_from_store_data"
    );
    assert.throws(() => normalizeClothingSource("something custom"), /Unsupported clothing source/);
  });

  it("enriches product fidelity notes for logos, hardware, and color", () => {
    const enriched = enrichProductInput({
      id: "prod-1",
      type: "image",
      name: "Shell Jacket",
      category: "Outerwear",
      summary: 'Matte black waterproof shell with matte zipper and chest logo "NORD"',
      selectedForShoot: true
    });
    assert.ok(enriched.fidelityNotes && enriched.fidelityNotes.length >= 2);
    assert.ok(
      enriched.fidelityNotes.some((n) => n.includes('"NORD"')),
      "expected quoted logo fidelity note"
    );
  });

  it("builds outfit and clothing analysis from selected products", () => {
    const products = [
      enrichProductInput({
        id: "p1",
        type: "image",
        name: "Parka",
        summary: "Olive technical parka with oversized hood",
        selectedForShoot: true
      }),
      enrichProductInput({
        id: "p2",
        type: "image",
        name: "Unused Vest",
        summary: "Gray vest",
        selectedForShoot: false
      })
    ];
    const outfit = buildOutfitFromProducts(products);
    assert.equal(outfit.items.length, 1);
    assert.equal(outfit.items[0].name, "Parka");

    const analysis = buildClothingAnalysis({
      clothingSource: "upload_product_images_now",
      products,
      outfit
    });
    assert.ok(analysis.includes("Parka"));
  });

  it("maps workflow steps to recommended next tools and summarizes sessions", () => {
    assert.equal(getNextToolForStep("collect_reference_images"), "creative_add_reference_inputs");
    assert.equal(getNextToolForStep("choose_model_gender"), "creative_set_model_gender");
    assert.equal(getNextToolForStep("generate_images"), "creative_generate_images");
    assert.equal(getNextToolForStep("done"), undefined);

    const session: SessionState = {
      sessionId: "sess-1",
      createdAt: "2026-03-08T00:00:00.000Z",
      updatedAt: "2026-03-08T00:00:00.000Z",
      goal: "Editorial lookbook",
      step: "review_results",
      references: [],
      shotConcepts: [],
      approvedShotIds: [],
      generations: []
    };
    const summary = summarizeSession(session);
    assert.ok(summary.includes("sess-1"));
    const actions = getNextActionOptions(session);
    assert.ok(actions.length > 0);
  });
});
