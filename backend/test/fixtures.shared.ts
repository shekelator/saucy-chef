/** Raw OCR (prompt-shaped) doc + expected normalized contract doc, shared. */
export const fixtureDoc = {
  raw: {
    title: "Avocado Toast",
    servings: "1 slice",
    source_url: null,
    ingredients: [
      { quantity: "2", unit: "slices", item: "sourdough bread", note: null },
      { quantity: "1/2", unit: null, item: "avocado", note: "ripe" },
    ],
    steps: ["Toast the bread.", "Mash and spread the avocado."],
    notes: ["Add chili flakes if you like."],
    uncertain: ["the butter quantity in the margins"],
  },
  normalized: {
    schemaVersion: 1,
    title: "Avocado Toast",
    servings: "1 slice",
    sourceUrl: null,
    ingredients: [
      { quantity: "2", unit: "slices", item: "sourdough bread", note: null },
      { quantity: "1/2", unit: null, item: "avocado", note: "ripe" },
    ],
    steps: ["Toast the bread.", "Mash and spread the avocado."],
    notes: ["Add chili flakes if you like."],
    annotations: [{ target: null, text: "the butter quantity in the margins" }],
  },
};
