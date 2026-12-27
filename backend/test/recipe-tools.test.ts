import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient, SearchVectorsCommand } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { InvokeModelCommand, BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { handler, type ToolEnvelopeResponse } from "../src/lambdas/recipe-tools.js";
import { fixtureDoc } from "./fixtures.shared.js";
import { RECIPE_ID, TEST_SUB } from "./helpers.js";

const rawMock = mockClient(DynamoDBClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const bedrockMock = mockClient(BedrockRuntimeClient);

const OTHER_RECIPE_ID = "aabbccdd-1234-4999-8abc-000000000002";
const CALL_ID = "call-1";
const VECTOR = Array.from({ length: 512 }, (_, i) => i / 1000);

function embedReply() {
  return {
    body: Buffer.from(JSON.stringify({ embedding: VECTOR, inputTextTokenCount: 3 }), "utf8"),
  };
}

function storedItem(overrides: Record<string, unknown> = {}) {
  return {
    PK: `USER#${TEST_SUB}`,
    SK: `RECIPE#${RECIPE_ID}`,
    version: 2,
    status: "ready",
    doc: JSON.parse(JSON.stringify(fixtureDoc.normalized)),
    displayName: "Avocado Toast",
    imageKeys: [`users/${TEST_SUB}/images/img1`],
    ...overrides,
  };
}

function call(tool: string, args: unknown, overrides: Partial<Record<string, unknown>> = {}) {
  return handler({ sub: TEST_SUB, callId: CALL_ID, tool, args, ...overrides }) as unknown as Promise<
    ToolEnvelopeResponse
  >;
}

beforeEach(() => {
  rawMock.reset();
  ddbMock.reset();
  bedrockMock.reset();
  rawMock.onAnyCommand().resolves({});
  ddbMock.onAnyCommand().resolves({});
  bedrockMock.on(InvokeModelCommand).resolves(embedReply());
});

describe("recipe-tools envelope + validation", () => {
  it("rejects an invalid envelope without touching data", async () => {
    expect((await call("get_recipe", {}, { sub: undefined })).ok).toBe(false);
    expect((await call("get_recipe", {}, { sub: "  " })).ok).toBe(false);
    expect((await call("get_recipe", {}, { sub: "a b" })).ok).toBe(false); // no whitespace in a PK component
    expect((await call("get_recipe", {}, { sub: `USER#${TEST_SUB}` })).ok).toBe(false); // never a PK, only a sub
    expect((await call("get_recipe", {}, { callId: "" })).ok).toBe(false);
    expect((await call("no_such_tool", {})).ok).toBe(false);
    expect((await call("get_recipe", { recipeId: RECIPE_ID }, { args: [] })).ok).toBe(false);
    expect((await call("delete_recipe", { recipeId: RECIPE_ID })).ok).toBe(false); // deliberately absent
    expect((await call("restore_recipe", { recipeId: RECIPE_ID })).ok).toBe(false); // deliberately absent
    expect((await call("list_all_users", {})).ok).toBe(false); // deliberately absent
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("validates per-tool args strictly", async () => {
    expect((await call("search_recipes", {})).message).toMatch(/query/);
    expect((await call("search_recipes", { query: "soup", limit: 99 })).ok).toBe(false);
    expect((await call("get_recipe", { recipeId: "garbage" })).ok).toBe(false);
    expect((await call("add_note", { recipeId: RECIPE_ID })).ok).toBe(false); // no text
    expect((await call("add_note", { recipeId: RECIPE_ID, text: "x" })).code).toBe(404); // args valid, then 404 (no item in this suite)
    expect((await call("add_annotation", { recipeId: RECIPE_ID, text: "x", target: "step:7x" })).ok).toBe(false);
    expect((await call("mark_made", {})).ok).toBe(false);
  });
});

describe("recipe-tools data access is scoped by the verified sub", () => {
  it("get_recipe only reads the caller's own PK and refuses foreign recipes", async () => {
    ddbMock.onAnyCommand().resolves({}); // Get → {} → Item undefined, like a foreign id
    const res = await call("get_recipe", { recipeId: OTHER_RECIPE_ID });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(404);
    const input = ddbMock.commandCalls(GetCommand)[0]!.args[0].input;
    expect(input.Key).toEqual({ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${OTHER_RECIPE_ID}` });
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1); // exactly one scoped read, no scan
  });

  it("get_recipe returns name/version/doc/mades for a ready, owned recipe", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem({ lastMade: "2026-06-01T10:00:00.000Z" }) });
    const res = await call("get_recipe", { recipeId: RECIPE_ID });
    expect(res.ok).toBe(true);
    const result = res.result as Record<string, unknown>;
    expect(result.name).toBe("Avocado Toast");
    expect(result.version).toBe(2);
    expect((result.doc as { title: string }).title).toBe("Avocado Toast");
    expect(result.lastMade).toBe("2026-06-01T10:00:00.000Z");
  });

  it("get_recipe refuses deleted and non-ready recipes", async () => {
    for (const overrides of [{ status: "deleted", deleted: true }, { status: "pending", doc: null }]) {
      ddbMock.on(GetCommand).resolves({ Item: storedItem(overrides) });
      expect((await call("get_recipe", { recipeId: RECIPE_ID })).code).toBe(404);
    }
  });

  it("search pins the vecOwner condition to the caller's sub on SearchVectors", async () => {
    rawMock.on(SearchVectorsCommand).resolves({
      SearchResults: [
        { Item: { PK: { S: `USER#${TEST_SUB}` }, SK: { S: `RECIPE#${RECIPE_ID}` } }, Score: 0.05 },
      ],
    });
    ddbMock.on(BatchGetCommand).resolves({
      Responses: { "test-table": [{ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}`, displayName: "Avocado Toast", status: "ready" }] },
    });
    const res = await call("search_recipes", { query: "toast" });
    const input = rawMock.call(0).args[0].input;
    expect(input.ExpressionAttributeValues?.[":owner"]).toEqual({ S: TEST_SUB });
    expect(input.TopK).toBe(5);
    expect(res.ok).toBe(true);
    expect((res.result as { mode: string }).mode).toBe("semantic");
  });

  it("falls back to keyword matches over the caller's manifest names when the index is not ready", async () => {
    rawMock.on(SearchVectorsCommand).rejects({ name: "ValidationException", message: "index not active" });
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}`, displayName: "Avocado Toast", status: "ready", deleted: false, version: 2 },
        { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${OTHER_RECIPE_ID}`, displayName: "Pasta e Fagioli", status: "ready", version: 1 },
      ],
    });
    const res = await call("search_recipes", { query: "toast" });
    expect(res.ok).toBe(true);
    const result = res.result as { mode: string; recipes: { recipeId: string; name: string }[] };
    expect(result.mode).toBe("keyword");
    expect(result.recipes).toEqual([{ recipeId: RECIPE_ID, name: "Avocado Toast", score: null }]);
  });

  it("list_recipes exposes only the caller's ready recipes", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { SK: `RECIPE#${RECIPE_ID}`, displayName: "Avocado Toast", status: "ready", lastMade: "2026-06-01T10:00:00.000Z", version: 2 },
        { SK: `RECIPE#${OTHER_RECIPE_ID}`, displayName: "Deleted One", status: "deleted", deleted: true, version: 4 },
      ],
    });
    const res = await call("list_recipes", {});
    const result = res.result as { total: number; recipes: { recipeId: string }[] };
    expect(result.total).toBe(1);
    expect(result.recipes[0]?.recipeId).toBe(RECIPE_ID);
    expect(result.recipes[0]?.lastMade).toBe("2026-06-01T10:00:00.000Z");
  });
});

describe("recipe-tools writes", () => {
  it("add_note self-versions, writes the patch through the shared mutation core, stamps callId as mutationId", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem() });
    const res = await call("add_note", { recipeId: RECIPE_ID, text: "tastes better cold" });
    expect(res.ok).toBe(true);
    const result = res.result as { version: number; added: boolean; retried: boolean };
    expect(result.version).toBe(3);
    expect(result.added).toBe(true);
    expect(result.retried).toBe(false);

    const tx = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems;
    const update = tx[0]!.Update!;
    expect(update.ConditionExpression).toBe("#v = :ev AND #st = :ready");
    expect(update.ExpressionAttributeValues?.[":mid"]).toBe(CALL_ID); // idempotent retries
    expect(update.ExpressionAttributeValues?.[":ev"]).toBe(2);
    const doc = update.ExpressionAttributeValues?.[":doc"] as { notes: string[] };
    expect(doc.notes.at(-1)).toBe("tastes better cold");
  });

  it("add_note retries after a lost race and succeeds on the fresh version", async () => {
    ddbMock.on(GetCommand)
      .resolvesOnce({ Item: storedItem() }) // attempt 1 pre-read (v2)
      .resolvesOnce({ Item: storedItem() }) // applyRecipePatch read (v2)
      .resolves({ Item: storedItem({ version: 3, mutationId: "other" }) }); // race check + attempt 2 reads (v3)
    ddbMock.on(TransactWriteCommand).rejectsOnce({ name: "TransactionCanceledException" }).resolves({});
    const res = await call("add_note", { recipeId: RECIPE_ID, text: "tastes better cold" });
    expect(res.ok).toBe(true);
    expect((res.result as { version: number }).version).toBe(4);
    expect((res.result as { retried: boolean }).retried).toBe(false);
  });

  it("add_note refuses a foreign or missing recipe with 404", async () => {
    ddbMock.onAnyCommand().resolves({});
    const res = await call("add_note", { recipeId: OTHER_RECIPE_ID, text: "x" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(404);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("a retried add_note with the same callId is idempotent (no second write)", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { ...storedItem(), mutationId: CALL_ID, doc: { ...fixtureDoc.normalized, notes: ["tastes better cold"] } },
    });
    const res = await call("add_note", { recipeId: RECIPE_ID, text: "tastes better cold" });
    expect(res.ok).toBe(true);
    expect((res.result as { retried: boolean }).retried).toBe(true);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("add_annotation validates the target shape and applies a valid one", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem() });
    expect((await call("add_annotation", { recipeId: RECIPE_ID, text: "x", target: "step:9x" })).ok).toBe(false);
    const good = await call("add_annotation", { recipeId: RECIPE_ID, text: "watch the heat", target: "step:1" });
    expect(good.ok).toBe(true);
    const tx = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems;
    const doc = tx[0]!.Update!.ExpressionAttributeValues?.[":doc"] as { annotations: { target: string | null; text: string }[] };
    expect(doc.annotations.at(-1)).toEqual({ target: "step:1", text: "watch the heat" });
  });

  it("mark_made surfaces the idempotent same-day result", async () => {
    ddbMock.on(UpdateCommand).rejects({ name: "ConditionalCheckFailedException" });
    ddbMock.on(GetCommand).resolves({
      Item: { madeDates: ["2026-06-01T10:00:00.000Z"], lastMade: "2026-06-01T10:00:00.000Z" },
    });
    const res = await call("mark_made", { recipeId: RECIPE_ID });
    const result = res.result as { alreadyMadeToday: boolean; lastMade: string };
    expect(result.alreadyMadeToday).toBe(true);
    expect(result.lastMade).toBe("2026-06-01T10:00:00.000Z");
  });
});
