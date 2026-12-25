import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/lambdas/get-recipe.js";
import { RECIPE_ID, TEST_SUB, bodyOf, imageKey, makeEvent } from "./helpers.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

const storedRecipe = () => ({
  PK: `USER#${TEST_SUB}`,
  SK: `RECIPE#${RECIPE_ID}`,
  version: 1,
  status: "ready",
  statusMessage: null,
  doc: { schemaVersion: 1, title: "Soup", servings: null, sourceUrl: null, ingredients: [], steps: [], notes: [], annotations: [] },
  imageKeys: [imageKey("k1"), imageKey("k2")],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  mutationId: "m-1",
});

describe("GET /recipes/{recipeId}", () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    process.env["BUCKET_NAME"] = "test-bucket";
  });

  it("returns status/version/doc plus fresh presigned imageUrls for its own images", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedRecipe() });
    const res = await handler(
      makeEvent({ pathParameters: { recipeId: RECIPE_ID }, body: undefined }),
    );
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body.recipeId).toBe(RECIPE_ID);
    expect(body.status).toBe("ready");
    expect(body.version).toBe(1);
    expect(body.doc).toEqual(storedRecipe().doc);
    expect(body.imageKeys).toEqual([imageKey("k1"), imageKey("k2")]);
    for (const key of body.imageKeys) {
      expect(body.imageUrls[key]).toContain("X-Amz-Signature=");
    }
    // Only this recipe's own keys were presigned.
    expect(Object.keys(body.imageUrls).sort()).toEqual([imageKey("k1"), imageKey("k2")].sort());
  });

  it("looks up by the JWT sub's partition, not by a request field", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedRecipe() });
    await handler(makeEvent({ pathParameters: { recipeId: RECIPE_ID }, body: undefined }));
    const input = ddbMock.commandCalls(GetCommand)[0]!.args[0].input;
    expect(input.Key).toEqual({ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}` });
  });

  it("returns 404 for another (nonexistent) recipeId", async () => {
    ddbMock.on(GetCommand).resolves({});
    const res = await handler(
      makeEvent({ pathParameters: { recipeId: "bbbbbbbb-0000-4111-8000-000000000002" } }),
    );
    expect(res.statusCode).toBe(404);
  });

  it("returns 404 without a DynamoDB call for a malformed recipeId", async () => {
    const res = await handler(makeEvent({ pathParameters: { recipeId: "garbage" } }));
    expect(res.statusCode).toBe(404);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});
