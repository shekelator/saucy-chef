import { afterEach, describe, expect, it } from "vitest";
import { DocError, normalizeOcrDoc, validateDoc } from "../src/lib/doc.js";

const validDoc = {
  schemaVersion: 1,
  title: "Chicken Soup",
  servings: "4 bowls",
  sourceUrl: null,
  ingredients: [
    { quantity: "1 1/2", unit: "lbs", item: "chicken thighs", note: "bone-in is fine" },
    { quantity: null, unit: null, item: "salt", note: null },
  ],
  steps: ["Boil.", "Simmer for 40 minutes."],
  notes: [],
  annotations: [],
};

describe("validateDoc", () => {
  it("accepts a valid doc, keeping fractional quantities as strings", () => {
    expect(validateDoc(validDoc)).toEqual(validDoc);
  });

  it("accepts the prompt's raw shape (source_url, uncertain) and maps it", () => {
    const doc = normalizeOcrDoc({
      title: "Soup",
      servings: "2",
      source_url: "https://example.com/soup",
      ingredients: [{ quantity: "1", unit: "tbsp", item: "oil", note: null }],
      steps: ["heat"],
      notes: ["nice"],
      uncertain: ["the note under the title"],
    });
    expect(doc.schemaVersion).toBe(1);
    expect(doc.sourceUrl).toBe("https://example.com/soup");
    expect(doc.annotations).toEqual([{ target: null, text: "the note under the title" }]);
    expect(doc.ingredients[0]!.unit).toBe("tbsp");
  });

  it("rejects missing top-level fields", () => {
    for (const key of ["title", "servings", "ingredients", "steps", "notes", "annotations"]) {
      const bad = { ...validDoc } as Record<string, unknown>;
      delete bad[key];
      expect(() => validateDoc(bad), `missing ${key}`).toThrow(DocError);
    }
  });

  it("rejects unknown or malformed fields", () => {
    expect(() => validateDoc({ ...validDoc, surprise: 1 })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, title: 42 })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, schemaVersion: 2 })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, servings: 4 })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, steps: ["ok", 1] })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, ingredients: "not an array" })).toThrow(DocError);
    expect(() => validateDoc("just a string")).toThrow(DocError);
    expect(() => validateDoc(null)).toThrow(DocError);
  });

  it("requires ingredient.item and rejects unknown ingredient fields", () => {
    const bad = {
      ...validDoc,
      ingredients: [{ quantity: "1", unit: "cup", note: null }],
    };
    expect(() => validateDoc(bad)).toThrow(DocError);

    const extra = {
      ...validDoc,
      ingredients: [{ quantity: "1", unit: "cup", item: "rice", note: null, brand: "x" }],
    };
    expect(() => validateDoc(extra)).toThrow(DocError);

    const empty = { ...validDoc, ingredients: [{ item: "  " }] };
    expect(() => validateDoc(empty)).toThrow(DocError);
  });

  it("validates annotations shape", () => {
    expect(
      validateDoc({ ...validDoc, annotations: [{ target: "step 2", text: "unclear" }] }).annotations,
    ).toEqual([{ target: "step 2", text: "unclear" }]);
    expect(() => validateDoc({ ...validDoc, annotations: [{ target: "step 2" }] })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, annotations: [{ text: "" }] })).toThrow(DocError);
    expect(() => validateDoc({ ...validDoc, annotations: [42] })).toThrow(DocError);
  });
});

describe("doc size limit", () => {
  const prev = process.env["MAX_DOC_BYTES"];
  afterEach(() => {
    if (prev === undefined) delete process.env["MAX_DOC_BYTES"];
    else process.env["MAX_DOC_BYTES"] = prev;
  });

  it("rejects a doc over MAX_DOC_BYTES (also honors the env var)", () => {
    const big = { ...validDoc, notes: ["x".repeat(101 * 1024)] };
    expect(() => validateDoc(big)).toThrow(/too large/);

    process.env["MAX_DOC_BYTES"] = "16";
    expect(() => validateDoc(validDoc)).toThrow(/too large/);
  });

  it("accepts a doc just under the limit", () => {
    const big = { ...validDoc, notes: ["x".repeat(99 * 1024)] };
    expect(validateDoc(big)).toBeTruthy();
  });
});
