import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  balancedObjectEnd,
  parseRecipeDoc,
  parseRecipeJson,
  stripControlsInStrings,
} from "../src/lib/ocr.js";
import { MixedRecipesError, ParseError } from "../src/lib/ocr.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), "utf8");

/** What every well-behaved fixture must normalize to (contract doc shape). */
const pancakeDoc = {
  schemaVersion: 1,
  title: "Blueberry Pancakes",
  servings: "makes about 12 thin pancakes",
  sourceUrl: "https://example.com/blueberry-pancakes",
  ingredients: [
    {
      quantity: "1 1/2",
      unit: "cups",
      item: "all-purpose flour",
      note: "plus extra if the batter is thin",
    },
    { quantity: "2", unit: "teaspoons", item: "baking powder", note: null },
    { quantity: "1", unit: "cup", item: "blueberries", note: "rinsed and dried" },
  ],
  steps: [
    "Whisk the flour and baking powder together in a large bowl.",
    "Gently fold in the blueberries so they do not burst.",
    "Cook 1/4-cup portions on a greased griddle until bubbles form.",
  ],
  notes: ["Keeps 3 days covered in the fridge."],
  annotations: [{ target: null, text: "the handwriting on the servings line" }],
};

describe("parseRecipeDoc fixture ladder", () => {
  it("parses a clean reply", () => {
    expect(parseRecipeDoc(fixture("clean"))).toEqual(pancakeDoc);
  });

  it("parses a ```json fenced reply with prose", () => {
    expect(parseRecipeDoc(fixture("fenced"))).toEqual(pancakeDoc);
  });

  it("parses prose around the JSON", () => {
    expect(parseRecipeDoc(fixture("prose"))).toEqual(pancakeDoc);
  });

  it("takes the real object from a reply with multiple JSON-ish fragments", () => {
    expect(parseRecipeDoc(fixture("fragments"))).toEqual(pancakeDoc);
  });

  it("repairs broken output: missing closing quote, missing comma, raw newline in a string", () => {
    const doc = parseRecipeDoc(fixture("broken-quotes"));
    expect(doc.schemaVersion).toBe(1);
    expect(doc.title).toBe("Banana Bread");
    expect(doc.servings).toBe("1 loaf");
    expect(doc.sourceUrl).toBeNull();
    expect(doc.ingredients).toHaveLength(2);
    expect(doc.ingredients[0]!.item).toContain("banana");
    expect(doc.ingredients[0]!.quantity).toBe("3");
    expect(doc.ingredients[0]!.unit).toBe("medium");
    expect(doc.ingredients[1]!.item).toBe("all-purpose flour");
    // The raw newline inside the step string survives as an escaped newline.
    expect(doc.steps).toEqual([
      "Mash the bananas until smooth and stir in the melted butter\nso the loaf stays moist.",
    ]);
    expect(doc.annotations).toEqual([
      { target: null, text: "oven temperature, partially covered by a finger" },
    ]);
  });

  it("throws when there is no JSON at all", () => {
    expect(() => parseRecipeJson(fixture("no-json"))).toThrow(ParseError);
  });

  it("throws for a reply that only contains an empty brace pair", () => {
    expect(() => parseRecipeJson("the recipe, I think: {} sorry")).toThrow(ParseError);
  });
});

describe("ladder building blocks", () => {
  it("stripControlsInStrings removes raw control characters inside string literals only", () => {
    expect(stripControlsInStrings('{"a": "line1\nline2", "b": 1}')).toBe(
      '{"a": "line1 line2", "b": 1}',
    );
    expect(stripControlsInStrings('{"a": "tab\tstop"}')).toBe('{"a": "tabstop"}');
    expect(stripControlsInStrings('{"a": "esc\n\\\\n"}')).toBe('{"a": "esc \\\\n"}');
    // Control characters outside string literals are left untouched.
    expect(stripControlsInStrings('{"a": 1}\n\n{"b": 2}')).toBe('{"a": 1}\n\n{"b": 2}');
  });

  it("balancedObjectEnd finds the end of a string-safe object", () => {
    const text = 'x {"a": {"b": "c}d"}} tail';
    const end = balancedObjectEnd(text, 2);
    expect(end).toBe(text.indexOf("}}") + 1);
  });

  it("balancedObjectEnd returns null for an unterminated object", () => {
    expect(balancedObjectEnd('{"a": 1', 0)).toBeNull();
  });

  it("prefers the last recipe-like object when fragments abound", () => {
    const reply = `{"note": "draft", "title": "", "ingredients": []}

Final:
{"title": "Chicken Soup", "servings": "4", "ingredients": [{"item": "chicken", "quantity": "1", "unit": "lb", "note": null}], "steps": ["simmer"], "notes": [], "uncertain": []}`;
    expect((parseRecipeJson(reply) as Record<string, unknown>)["title"]).toBe("Chicken Soup");
  });

  it("returns null-safe normalized doc from a prompt-shaped object", () => {
    const doc = parseRecipeDoc(
      JSON.stringify({ title: "Soup", ingredients: [{ item: "water", quantity: "1" }] }),
    );
    expect(doc).toEqual({
      schemaVersion: 1,
      title: "Soup",
      servings: null,
      sourceUrl: null,
      ingredients: [{ quantity: "1", unit: null, item: "water", note: null }],
      steps: [],
      notes: [],
      annotations: [],
    });
  });
});

describe("mixed-recipe detection", () => {
  it("throws MixedRecipesError with the model's detail", () => {
    expect(() => parseRecipeDoc(fixture("mixed-recipes"))).toThrowError(
      "the photos do not look like pages of one recipe",
    );
  });

  it("carries the detail through the error object", () => {
    try {
      parseRecipeDoc(fixture("mixed-recipes"));
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as { name?: string }).name).toBe("MixedRecipesError");
      expect((err as { detail?: string }).detail).toMatch(/slow-cooker chili/);
    }
  });
});
