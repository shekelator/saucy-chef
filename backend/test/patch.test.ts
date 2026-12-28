import { describe, expect, it } from "vitest";
import { applyPatchOps, parsePatchOps, PatchError } from "../src/lib/patch.js";
import { validateDoc } from "../src/lib/doc.js";
import { fixtureDoc } from "./fixtures.shared.js";

// A stored doc with pre-existing notes and annotations for edit/remove tests.
function storedDoc() {
  return {
    ...fixtureDoc.normalized,
    notes: ["Add chili flakes if you like.", "Use sourdough."],
    annotations: [{ target: null, text: "verify salt" }, { target: "step:1", text: "watch the heat" }],
  } as ReturnType<typeof validateDoc>;
}

describe("parsePatchOps", () => {
  it("rejects malformed payloads", () => {
    const bad = [
      undefined, // not an array
      [], // empty
      ["x"], // not objects
      [{ op: "replace", kind: "notes", text: "x" }], // bad op
      [{ op: "add", kind: "ingredients", text: "x" }], // kind out of phase-1 scope
      [{ op: "add", kind: "notes" }], // add without text
      [{ op: "add", kind: "notes", text: "" }],
      [{ op: "add", kind: "notes", text: "   " }],
      [{ op: "add", kind: "notes", text: "x".repeat(2001) }], // over cap
      [{ op: "remove", kind: "notes" }], // remove without index
      [{ op: "edit", kind: "notes", index: -1 }], // negative index
      [{ op: "edit", kind: "annotations", index: 0, target: "step:7x" }], // bad target shape
      [{ op: "add", kind: "annotations", text: "x", target: 3 }], // target wrong type
    ];
    for (const ops of bad) {
      expect(() => parsePatchOps(ops)).toThrow(PatchError);
    }
  });

  it("accepts and normalizes the good shapes, null target defaults to doc-level null", () => {
    const ops = parsePatchOps([
      { op: "add", kind: "notes", text: "tastes better cold", target: null },
      { op: "add", kind: "annotations", text: "recheck butter", target: "ingredient:1" },
      { op: "add", kind: "annotations", text: "whole recipe note" }, // no target → null at apply
      { op: "edit", kind: "annotations", index: 1, text: "recheck the butter" },
      { op: "edit", kind: "annotations", index: 1, text: undefined as never }, // target-only edit below
    ]);
    expect(ops).toHaveLength(5);
    expect(ops[0]?.target).toBeNull();
    expect(ops[1]?.target).toBe("ingredient:1");
    expect(ops[4]?.text).toBeUndefined();
  });

  it("caps the number of ops", () => {
    const ops = Array.from({ length: 21 }, () => ({ op: "add", kind: "notes", text: "x" }));
    expect(() => parsePatchOps(ops)).toThrow(/max 20/);
  });
});

describe("applyPatchOps", () => {
  it("adds notes and whole-recipe annotations with null target", () => {
    const out = applyPatchOps(storedDoc(), parsePatchOps([
      { op: "add", kind: "notes", text: "tastes better cold" },
      { op: "add", kind: "annotations", text: "recheck butter" },
    ]));
    expect(out.notes.at(-1)).toBe("tastes better cold");
    expect(out.annotations.at(-1)).toEqual({ target: null, text: "recheck butter" });
    expect(() => validateDoc(out)).not.toThrow(); // still schema-valid
  });

  it("edits notes and annotations in place, preserving other entries", () => {
    const out = applyPatchOps(storedDoc(), parsePatchOps([
      { op: "edit", kind: "notes", index: 1, text: "Use rustic bread" },
      { op: "edit", kind: "annotations", index: 1, target: "step:2" },
    ]));
    expect(out.notes[1]).toBe("Use rustic bread");
    expect(out.annotations[1]).toEqual({ target: "step:2", text: "watch the heat" });
  });

  it("removes by index", () => {
    const out = applyPatchOps(storedDoc(), parsePatchOps([
      { op: "remove", kind: "notes", index: 0 },
      { op: "remove", kind: "annotations", index: 0 },
    ]));
    expect(out.notes).toEqual(["Use sourdough."]);
    expect(out.annotations).toEqual([{ target: "step:1", text: "watch the heat" }]);
  });

  it("sequential operations see each other's effects", () => {
    const out = applyPatchOps(storedDoc(), parsePatchOps([
      { op: "add", kind: "notes", text: "one" },
      { op: "edit", kind: "notes", index: 2, text: "two" }, // index of just-added
      { op: "remove", kind: "notes", index: 2 },
    ]));
    expect(out.notes).toEqual(storedDoc().notes);
  });

  it("409s on out-of-range indexes against the doc it was given", () => {
    expect(() =>
      applyPatchOps(storedDoc(), parsePatchOps([{ op: "remove", kind: "notes", index: 99 }])),
    ).toThrow(/out of range/);
  });

  it("never mutates the input doc", () => {
    const doc = storedDoc();
    const snapshot = JSON.stringify(doc);
    applyPatchOps(doc, parsePatchOps([
      { op: "add", kind: "notes", text: "side effect check" },
      { op: "remove", kind: "annotations", index: 0 },
    ]));
    expect(JSON.stringify(doc)).toBe(snapshot);
  });
});
