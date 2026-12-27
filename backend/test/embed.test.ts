import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { buildIndexText, embedText, MAX_INDEX_CHARS } from "../src/lib/embed.js";
import { handler } from "../src/lambdas/embed-recipe.js";
import { fixtureDoc } from "./fixtures.shared.js";
import { RECIPE_ID, TEST_SUB } from "./helpers.js";

const ddbMock = mockClient(DynamoDBDocumentClient);
const bedrockMock = mockClient(BedrockRuntimeClient);

const EMBEDDING = Array.from({ length: 512 }, (_, i) => i / 1000);

function embedReply() {
  return {
    body: Buffer.from(JSON.stringify({ embedding: EMBEDDING, inputTextTokenCount: 7 }), "utf8"),
  };
}

/** Typed attribute values ({"S": ...}) as DynamoDB Streams deliver them. */
function record(
  eventName: "INSERT" | "MODIFY" | "REMOVE",
  attrs: Record<string, unknown>,
  seq = "1",
) {
  const NewImage: Record<string, { S?: string; N?: string; BOOL?: boolean; M?: unknown }> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "string") NewImage[k] = { S: v };
    else if (typeof v === "number") NewImage[k] = { N: String(v) };
    else if (typeof v === "boolean") NewImage[k] = { BOOL: v };
    else NewImage[k] = { M: v };
  }
  return { eventName, dynamodb: { NewImage, SequenceNumber: seq, StreamViewType: "NEW_AND_OLD_IMAGES" } };
}

const readyRecipeImage = () => ({
  PK: `USER#${TEST_SUB}`,
  SK: `RECIPE#${RECIPE_ID}`,
  version: 1,
  status: "ready",
  doc: fixtureDoc.normalized,
  displayName: "Test Recipe",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

describe("buildIndexText", () => {
  it("renders title, servings, ingredients, steps, notes and annotations", () => {
    const doc = {
      title: "Tortilla Soup",
      servings: "4 bowls",
      ingredients: [
        { quantity: "1", unit: "tbsp", item: "oil", note: null },
        { quantity: null, unit: null, item: "salt", note: "to taste" },
      ],
      steps: ["Heat the oil.", "Add the broth."],
      notes: ["Great with avocado"],
      annotations: [{ target: "step:1", text: "don't burn it" }, { target: null, text: "verify salt" }],
      sourceUrl: null,
      schemaVersion: 1,
    };
    expect(buildIndexText(doc)).toBe(
      [
        "Tortilla Soup",
        "serves 4 bowls",
        "- 1 tbsp oil",
        "- salt (to taste)",
        "1. Heat the oil.",
        "2. Add the broth.",
        "note: Great with avocado",
        "annotation: step:1: don't burn it",
        "annotation: verify salt",
      ].join("\n"),
    );
  });

  it("skips non-string steps and empty sections", () => {
    expect(buildIndexText({ title: "x", ingredients: [null, {}], steps: [42, "ok "], notes: [null] })).toBe(
      "x\n1. ok",
    );
  });

  it("truncates long docs to MAX_INDEX_CHARS", () => {
    const doc = { title: "T", steps: ["x".repeat(MAX_INDEX_CHARS + 100)] };
    expect(buildIndexText(doc)).toHaveLength(MAX_INDEX_CHARS);
  });
});

describe("embedText", () => {
  beforeEach(() => {
    bedrockMock.reset();
  });

  it("calls Titan with inputText/dimensions/normalize and returns the vector", async () => {
    bedrockMock.on(InvokeModelCommand).resolves(embedReply());
    await expect(embedText("saturday soup")).resolves.toEqual(EMBEDDING);
    const input = bedrockMock.call(0).args[0].input;
    expect(input.modelId).toBe("embed-model");
    expect(input.contentType).toBe("application/json");
    expect(JSON.parse(input.body as string)).toEqual({
      inputText: "saturday soup",
      dimensions: 512,
      normalize: true,
    });
  });

  it("rejects a wrong-length embedding", async () => {
    bedrockMock.on(InvokeModelCommand).resolves({
      body: Buffer.from(JSON.stringify({ embedding: [0.1], inputTextTokenCount: 1 }), "utf8"),
    });
    await expect(embedText("x")).rejects.toThrow(/expected 512 finite floats/);
  });

  it("rejects an empty text", async () => {
    await expect(embedText("")).rejects.toThrow(/empty text/);
  });
});

describe("embed-recipe stream handler", () => {
  beforeEach(() => {
    ddbMock.reset();
    bedrockMock.reset();
    ddbMock.onAnyCommand().resolves({});
    bedrockMock.on(InvokeModelCommand).resolves(embedReply());
  });

  it("embeds a ready current-recipe change and stores the vector + version", async () => {
    const res = await handler({ Records: [record("MODIFY", readyRecipeImage(), "101")] });
    expect(res.batchItemFailures).toEqual([]);
    const calls = ddbMock.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]!.args[0].input;
    expect(input.Key).toEqual({ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}` });
    expect(input.ConditionExpression).toBe("#v = :ver AND #st = :ready");
    expect(input.ExpressionAttributeValues?.[":ver"]).toBe(1);
    expect(input.ExpressionAttributeValues?.[":emb"]).toEqual(EMBEDDING);
    expect(input.ExpressionAttributeNames?.["#vo"]).toBe("vecOwner");
    expect(input.ExpressionAttributeValues?.[":vo"]).toBe(TEST_SUB);
    expect(input.ExpressionAttributeValues?.[":model"]).toBe("embed-model");
  });

  it("unmarshalled images (plain JSON values) also work", async () => {
    // Some runtimes deliver the image in document format.
    const res = await handler({
      Records: [
        {
          eventName: "MODIFY",
          dynamodb: {
            NewImage: readyRecipeImage() as unknown as Record<string, any>,
            SequenceNumber: "102",
          },
        },
      ],
    });
    expect(res.batchItemFailures).toEqual([]);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("is a no-op when the record is its own update (loop guard)", async () => {
    await handler({
      Records: [record("MODIFY", { ...readyRecipeImage(), embeddedVersion: 1 }, "103")],
    });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("removes embedding fields when a recipe is soft-deleted", async () => {
    const res = await handler({
      Records: [record("MODIFY", { ...readyRecipeImage(), status: "deleted" }, "104")],
    });
    expect(res.batchItemFailures).toEqual([]);
    const input = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input.UpdateExpression).toContain("REMOVE");
    expect(input.UpdateExpression).toContain("#vo");
  });

  it("ignores pending snapshots, VER# snapshots and REMOVE records", async () => {
    await handler({
      Records: [
        record("MODIFY", { ...readyRecipeImage(), status: "pending", doc: null }, "105"),
        record("MODIFY", { ...readyRecipeImage(), PK: `USER#${TEST_SUB}`, SK: `VER#${RECIPE_ID}#000001` }, "106"),
        { eventName: "REMOVE", dynamodb: { SequenceNumber: "107" } },
        record("MODIFY", { PK: `USER#${TEST_SUB}`, SK: "OTHER#x" }, "108"),
      ],
    });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("reports a persistent failure instead of throwing for the batch", async () => {
    bedrockMock.on(InvokeModelCommand).rejects(new Error("boom"));
    const res = await handler({ Records: [record("MODIFY", readyRecipeImage(), "109")] });
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: "109" }]);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("survives a failed condition (recipe moved on meanwhile)", async () => {
    ddbMock.on(UpdateCommand).rejects({ name: "ConditionalCheckFailedException" });
    const res = await handler({ Records: [record("MODIFY", readyRecipeImage(), "110")] });
    expect(res.batchItemFailures).toEqual([]);
  });
});
