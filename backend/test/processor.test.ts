import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import sharp from "sharp";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { PROMPT, PROMPT_FROM_WEB } from "../src/lib/ocr.js";
import { resetKeyCacheForTests } from "../src/lib/scrape.js";
import { assignDisplayName, handler } from "../src/lambdas/processor.js";
import { fixtureDoc } from "./fixtures.shared.js";
import { RECIPE_ID, TEST_SUB, imageKey } from "./helpers.js";

const s3Mock = mockClient(S3Client);
const ddbMock = mockClient(DynamoDBDocumentClient);
const bedrockMock = mockClient(BedrockRuntimeClient);
const ssmMock = mockClient(SSMClient);

// Real (tiny) JPEG so sharp actually processes bytes in the test run.
const jpegBytes: Uint8Array = await sharp({
  create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 120, b: 10 } },
})
  .jpeg({ quality: 90 })
  .toBuffer();

const event = () => ({ userId: TEST_SUB, recipeId: RECIPE_ID, imageKeys: [imageKey("img1")] });

function converseText(text: string, stopReason = "end_turn") {
  return {
    output: { message: { role: "assistant", content: [{ text }] } },
    stopReason,
    usage: { inputTokens: 10, outputTokens: 20 },
  };
}

function failMessage(input: UpdateCommand["input"]): string {
  return String(input.ExpressionAttributeValues?.[":msg"]);
}

describe("processor lambda", () => {
  beforeEach(() => {
    s3Mock.reset();
    ddbMock.reset();
    bedrockMock.reset();
    ddbMock.onAnyCommand().resolves({});
    bedrockMock.onAnyCommand().resolves({});
    s3Mock.on(GetObjectCommand).resolves({ Body: new Uint8Array(jpegBytes) });
  });

  it("loads, resizes, transcribes, validates, then writes update + snapshot", async () => {
    bedrockMock.on(ConverseCommand).resolves(converseText(JSON.stringify(fixtureDoc.raw)));

    await handler(event());

    const converse = bedrockMock.commandCalls(ConverseCommand);
    expect(converse).toHaveLength(1);
    const input = converse[0]!.args[0].input;
    expect(input.modelId).toBe("test-model");
    expect(input.inferenceConfig).toEqual({ maxTokens: 8000 });
    expect(input.messages).toHaveLength(1);
    expect(input.messages?.[0]?.role).toBe("user");
    const content = input.messages?.[0]?.content ?? [];
    expect(content).toHaveLength(2); // 1 image + the prompt
    expect((content[0] as { image?: { format?: string } }).image?.format).toBe("jpeg");
    expect(
      (content[0] as { image?: { source?: { bytes?: Uint8Array } } }).image?.source?.bytes?.length,
    ).toBeGreaterThan(0);
    expect(content[1]).toEqual({ text: PROMPT });

    const transact = ddbMock.commandCalls(TransactWriteCommand);
    expect(transact).toHaveLength(1);
    const [update, snapshot] = transact[0]!.args[0].input.TransactItems ?? [];
    expect(update?.Update?.Key).toEqual({ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}` });
    expect(update?.Update?.ConditionExpression).toBe("#v = :zero AND #st = :pending");
    expect(update?.Update?.ExpressionAttributeValues).toMatchObject({
      ":one": 1,
      ":zero": 0,
      ":pending": "pending",
      ":ready": "ready",
    });
    expect(update?.Update?.ExpressionAttributeValues?.[":doc"]).toEqual(fixtureDoc.normalized);

    expect(snapshot?.Put?.Item).toMatchObject({
      PK: `USER#${TEST_SUB}`,
      SK: `VER#${RECIPE_ID}#000001`,
      version: 1,
      doc: fixtureDoc.normalized,
      imageKeys: [imageKey("img1")],
    });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("keeps the recipe pending (does not touch anything) if the item is already done", async () => {
    bedrockMock.on(ConverseCommand).resolves(converseText(JSON.stringify(fixtureDoc.raw)));
    ddbMock.on(TransactWriteCommand).rejects(
      Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" }),
    );
    await expect(handler(event())).resolves.toBeUndefined();
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("retries transient bedrock errors and still succeeds", async () => {
    const throttled = Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    bedrockMock
      .on(ConverseCommand)
      .rejectsOnce(throttled)
      .rejectsOnce(throttled)
      .resolves(converseText("```json\n" + JSON.stringify(fixtureDoc.raw) + "\n```"));
    await handler(event());
    expect(bedrockMock.commandCalls(ConverseCommand)).toHaveLength(3);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("gives up after 3 attempts and marks the recipe failed with a truncated message", async () => {
    bedrockMock
      .on(ConverseCommand)
      .rejects(Object.assign(new Error("service down"), { name: "ServiceUnavailableException" }));
    await handler(event());
    expect(bedrockMock.commandCalls(ConverseCommand)).toHaveLength(3);
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(update.Key).toEqual({ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}` });
    expect(update.ConditionExpression).toBeUndefined(); // failure write is unconditional
    expect(update.ExpressionAttributeValues).toMatchObject({ ":failed": "failed" });
    expect(failMessage(update)).toContain("OCR model call failed after retries");
    expect(failMessage(update)).toContain("service down");
  });

  it("does not retry a cut-off reply and marks it failed", async () => {
    bedrockMock.on(ConverseCommand).resolves(converseText('{"title":', "max_tokens"));
    await handler(event());
    expect(bedrockMock.commandCalls(ConverseCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(failMessage(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input)).toContain(
      "maxTokens",
    );
  });

  it("marks the recipe failed when the reply has no JSON", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolves(converseText("Sorry, that photo shows a menu, not a recipe."));
    await handler(event());
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(
      failMessage(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input),
    ).toContain("no JSON in reply");
  });

  it("marks the recipe failed when the doc is too large", async () => {
    const tooBig = { ...fixtureDoc.raw, notes: ["y".repeat(101 * 1024)] };
    bedrockMock.on(ConverseCommand).resolves(converseText(JSON.stringify(tooBig)));
    await handler(event());
    expect(
      failMessage(ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input),
    ).toContain("doc too large");
  });

  it("swallows errors while marking failed (best effort failure write)", async () => {
    bedrockMock.on(ConverseCommand).resolves(converseText(JSON.stringify(fixtureDoc.raw)));
    ddbMock.on(TransactWriteCommand).rejects(
      Object.assign(new Error("table down"), { name: "InternalServerError" }),
    );
    ddbMock.on(UpdateCommand).rejects(new Error("also down"));
    await expect(handler(event())).resolves.toBeUndefined();
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it("rejects a malformed event outright", async () => {
    await expect(handler({ userId: "", recipeId: "nope", imageKeys: [] })).rejects.toThrow(
      /bad processor event/,
    );
  });
});

describe("processor lambda: recipe URL imports", () => {
  const urlEvent = () => ({
    userId: TEST_SUB,
    recipeId: RECIPE_ID,
    url: "https://example.com/recipes/soup",
  });

  beforeEach(() => {
    s3Mock.reset();
    ddbMock.reset();
    bedrockMock.reset();
    ssmMock.reset();
    ddbMock.onAnyCommand().resolves({});
    bedrockMock.onAnyCommand().resolves({});
    vi.stubEnv("FIRECRAWL_PARAM_NAME", "/saucy-chef/firecrawl-api-key");
    ssmMock
      .on(GetParameterCommand)
      .resolves({
        Parameter: {
          Name: "/saucy-chef/firecrawl-api-key",
          Type: "SecureString",
          Value: "test-firecrawl-key",
        },
      });
    resetKeyCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function mockScrape(markdown: string, finalUrl?: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: { markdown, metadata: finalUrl ? { sourceURL: finalUrl } : {} },
          }),
          { status: 200 },
        ),
      ),
    );
  }

  it("scrapes the page, transcribes text-only, and stamps sourceUrl from the fetched URL", async () => {
    mockScrape("# Soup\n\n4 servings.", "https://example.com/recipes/soup-redirect");
    bedrockMock.on(ConverseCommand).resolves(converseText(JSON.stringify(fixtureDoc.raw)));

    await handler(urlEvent());

    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0); // photos are not read

    const converse = bedrockMock.commandCalls(ConverseCommand);
    expect(converse).toHaveLength(1);
    const content = converse[0]!.args[0].input.messages?.[0]?.content ?? [];
    expect(content).toHaveLength(1); // one text block, no image
    const prompt = (content[0] as { text: string }).text;
    expect(prompt.startsWith(PROMPT_FROM_WEB)).toBe(true);
    expect(prompt).toContain("# Soup\n\n4 servings.");
    expect((content[0] as { text: string }).text).not.toBe(PROMPT);

    const transact = ddbMock.commandCalls(TransactWriteCommand);
    expect(transact).toHaveLength(1);
    const [update, snapshot] = transact[0]!.args[0].input.TransactItems ?? [];
    // The fetched (redirected) URL wins over anything the model echoed.
    expect((update?.Update?.ExpressionAttributeValues?.[":doc"] as { sourceUrl: string }).sourceUrl)
      .toBe("https://example.com/recipes/soup-redirect");
    expect(snapshot?.Put?.Item).toMatchObject({
      SK: `VER#${RECIPE_ID}#000001`,
      imageKeys: [],
    });
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("uses the requested URL as sourceUrl when Firecrawl reports none", async () => {
    mockScrape("# Soup\n\n4 servings.");
    bedrockMock.on(ConverseCommand).resolves(converseText(JSON.stringify(fixtureDoc.raw)));
    await handler(urlEvent());
    const doc = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems?.[0]
      ?.Update?.ExpressionAttributeValues?.[":doc"] as { sourceUrl: string };
    expect(doc.sourceUrl).toBe("https://example.com/recipes/soup");
  });

  it("marks the recipe failed with the scraper's friendly message; no model call", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "gone" }), { status: 404 })),
    );
    await handler(urlEvent());
    expect(bedrockMock.commandCalls(ConverseCommand)).toHaveLength(0);
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(update.ExpressionAttributeValues).toMatchObject({ ":failed": "failed" });
    expect(failMessage(update)).toContain("could not be found");
  });

  it("translates a not-a-recipe reply into a URL-specific failed status", async () => {
    mockScrape("a blog post, not a recipe");
    bedrockMock.on(ConverseCommand).resolves(
      converseText(JSON.stringify({ mixed_recipes: true, detail: "two different dishes" })),
    );
    await handler(urlEvent());
    const update = ddbMock.commandCalls(UpdateCommand)[0]!.args[0].input;
    const message = failMessage(update);
    expect(message).toContain("That page doesn't look like a single recipe — two different dishes");
    expect(message).not.toContain("photos");
  });

  it("rejects url events and both-sources events outright", async () => {
    await expect(handler({ userId: TEST_SUB, recipeId: RECIPE_ID, url: "ftp://nope" })).rejects.toThrow(
      /bad processor event/,
    );
    await expect(
      handler({
        userId: TEST_SUB,
        recipeId: RECIPE_ID,
        imageKeys: [imageKey("img1")],
        url: "https://example.com/recipes/soup",
      }),
    ).rejects.toThrow(/bad processor event/);
    await expect(handler({ userId: TEST_SUB, recipeId: RECIPE_ID })).rejects.toThrow(
      /bad processor event/,
    );
  });
});

describe("assignDisplayName", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  it("returns the plain title when it is unused", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    expect(await assignDisplayName("u1", { title: "Chili" })).toBe("Chili");
  });

  it("suffixes duplicates case-insensitively, picking the next free number", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { displayName: "chili" },
        { displayName: "Chili (2)" },
        { displayName: "other dish (3)" },
      ],
    });
    // case-insensitive match, but the recipe's own casing is preserved
    expect(await assignDisplayName("u1", { title: "  CHILI " })).toBe("CHILI (3)");
  });
});
