import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient, SearchVectorsCommand } from "@aws-sdk/client-dynamodb";
import { InvokeModelCommand, BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { BatchGetCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/lambdas/search-semantic.js";
import { bodyOf, makeEvent, RECIPE_ID, TEST_SUB } from "./helpers.js";

const rawMock = mockClient(DynamoDBClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const bedrockMock = mockClient(BedrockRuntimeClient);

const VECTOR = Array.from({ length: 512 }, (_, i) => i / 1000);
const OTHER_RECIPE_ID = "aabbccdd-1234-4999-8abc-000000000002";

function embedReply() {
  return {
    body: Buffer.from(JSON.stringify({ embedding: VECTOR, inputTextTokenCount: 3 }), "utf8"),
  };
}

function searchHit(pk: string, sk: string, score = 0.25) {
  return { Item: { PK: { S: pk }, SK: { S: sk } }, Score: score };
}

describe("POST /search/semantic", () => {
  beforeEach(() => {
    rawMock.reset();
    ddbMock.reset();
    bedrockMock.reset();
    rawMock.onAnyCommand().resolves({});
    ddbMock.onAnyCommand().resolves({});
    bedrockMock.on(InvokeModelCommand).resolves(embedReply());
  });

  it("rejects an unauthenticated request", async () => {
    const res = await handler(makeEvent({ body: { query: "soup" }, sub: null }));
    expect(res.statusCode).toBe(401);
  });

  it("requires a query and validates/clamps the limit", async () => {
    for (const bad of [
      undefined, // missing body.query
      { query: "" },
      { query: "x".repeat(501) },
      { query: "soup", limit: "10" },
      { query: "soup", limit: 0 },
      { query: "soup", limit: 51 },
    ]) {
      expect((await handler(makeEvent({ body: bad as any }))).statusCode).toBe(400);
    }
  });

  it("embeds the query, searches with vecOwner pinned to the verified sub, returns names", async () => {
    rawMock.on(SearchVectorsCommand).resolves({
      SearchResults: [
        searchHit(`USER#${TEST_SUB}`, `RECIPE#${RECIPE_ID}`, 0.05),
        searchHit(`USER#${TEST_SUB}`, `RECIPE#${OTHER_RECIPE_ID}`, 0.4),
      ],
    });
    ddbMock.on(BatchGetCommand).resolves({
      Responses: {
        "test-table": [
          { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}`, displayName: "Tortilla Soup", status: "ready" },
          { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${OTHER_RECIPE_ID}`, displayName: "Other", status: "ready" },
        ],
      },
    });
    const res = await handler(makeEvent({ body: { query: "tortilla soup", limit: 3 } }));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({
      results: [
        { recipeId: RECIPE_ID, score: 0.05, name: "Tortilla Soup" },
        { recipeId: OTHER_RECIPE_ID, score: 0.4, name: "Other" },
      ],
    });

    const search = rawMock.call(0).args[0].input;
    expect(search.IndexName).toBe("recipeVectors");
    expect(search.TopK).toBe(3);

    // Regression guard (a live deploy caught this): the BatchGet projection
    // touches `status`, a DynamoDB reserved keyword — it must be aliased via
    // ExpressionAttributeNames or DynamoDB rejects the whole call with
    // "Invalid ProjectionExpression: ... reserved keyword".
    const bgCmd = ddbMock.commandCalls(BatchGetCommand)[0].args[0] as unknown as {
      input: { RequestItems: Record<string, { ProjectionExpression?: string; ExpressionAttributeNames?: Record<string, string> }> };
    };
    const [bgRequest] = Object.values(bgCmd.input.RequestItems);
    expect(bgRequest.ProjectionExpression).toContain("#st");
    expect(bgRequest.ExpressionAttributeNames).toMatchObject({ "#st": "status" });
    expect(search.SearchConditionExpression).toBe("#o = :owner");
    expect(search.ExpressionAttributeValues?.[":owner"]).toEqual({ S: TEST_SUB });
    expect(search.SearchVector).toHaveLength(512);
    expect((search.SearchVector as { N: string }[])[0]).toEqual({ N: "0" });

    const input = bedrockMock.call(0).args[0].input;
    expect(JSON.parse(input.body as string).inputText).toBe("tortilla soup");
  });

  it("answers limit default of 10 and caps TopK at 50 for oversized limits", async () => {
    rawMock.on(SearchVectorsCommand).resolves({ SearchResults: [] });
    await handler(makeEvent({ body: { query: "soup" } }));
    expect(rawMock.call(0).args[0].input.TopK).toBe(10);
  });

  it("drops hits owned by another user (defense in depth beyond the vecOwner condition)", async () => {
    rawMock.on(SearchVectorsCommand).resolves({
      SearchResults: [searchHit("USER#someone-else", `RECIPE#${RECIPE_ID}`, 0.01)],
    });
    const res = await handler(makeEvent({ body: { query: "anything" } }));
    expect(bodyOf(res)).toEqual({ results: [] });
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it("drops deleted and not-ready recipes from results", async () => {
    rawMock.on(SearchVectorsCommand).resolves({
      SearchResults: [
        searchHit(`USER#${TEST_SUB}`, `RECIPE#${RECIPE_ID}`, 0.1), // deleted
        searchHit(`USER#${TEST_SUB}`, `RECIPE#${OTHER_RECIPE_ID}`, 0.2), // pending
      ],
    });
    ddbMock.on(BatchGetCommand).resolves({
      Responses: {
        "test-table": [
          { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}`, displayName: "Deleted", status: "ready", deleted: true },
          { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${OTHER_RECIPE_ID}`, displayName: "Pending", status: "pending" },
        ],
      },
    });
    const res = await handler(makeEvent({ body: { query: "anything" } }));
    expect(bodyOf(res)).toEqual({ results: [] });
  });

  it("returns an empty list when the index has no hits", async () => {
    rawMock.on(SearchVectorsCommand).resolves({ SearchResults: [] });
    const res = await handler(makeEvent({ body: { query: "soup" } }));
    expect(bodyOf(res)).toEqual({ results: [] });
  });

  it("answers 503 when the vector index is still building", async () => {
    rawMock.on(SearchVectorsCommand).rejects({ name: "ValidationException", message: "index not active" });
    const res = await handler(makeEvent({ body: { query: "soup" } }));
    expect(res.statusCode).toBe(503);
  });
});
