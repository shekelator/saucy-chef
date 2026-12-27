import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/lambdas/delete-recipe.js";
import { RECIPE_ID, TEST_SUB, bodyOf, makeEvent } from "./helpers.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

describe("DELETE /recipes/{recipeId}", () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
  });

  it("soft-deletes with an exists condition and removes doc/statusMessage", async () => {
    const res = await handler(
      makeEvent({ pathParameters: { recipeId: RECIPE_ID }, body: undefined }),
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({
      recipeId: RECIPE_ID,
      deleted: true,
      deletedAt: expect.any(String),
    });

    const update = ddbMock.calls()[0]?.args[0].input as {
      Key: Record<string, string>;
      ConditionExpression?: string;
      UpdateExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
      ExpressionAttributeValues?: Record<string, unknown>;
    };
    expect(update.Key).toEqual({ PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}` });
    // A missing item must 404 (attribute_exists), not silently create one.
    expect(update.ConditionExpression).toContain("attribute_exists");
    expect(update.UpdateExpression).toContain("#doc");
    expect(update.UpdateExpression).toContain("REMOVE");
    expect(update.ExpressionAttributeValues?.[":st"]).toBe("deleted");
  });

  it("maps ConditionalCheckFailedException to 404", async () => {
    ddbMock.on(UpdateCommand).rejects({ name: "ConditionalCheckFailedException" });
    const res = await handler(
      makeEvent({ pathParameters: { recipeId: RECIPE_ID }, body: undefined }),
    );
    expect(res.statusCode).toBe(404);
    expect(bodyOf(res).message).toBe("recipe not found");
  });

  it("404s immediately for a malformed id (no DynamoDB call)", async () => {
    const res = await handler(
      makeEvent({ pathParameters: { recipeId: "not-a-uuid" }, body: undefined }),
    );
    expect(res.statusCode).toBe(404);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it("is key-scoped to the caller (never touches another user's item)", async () => {
    await handler(
      makeEvent({ pathParameters: { recipeId: RECIPE_ID }, body: undefined }),
    );
    const input = ddbMock.calls()[0]?.args[0].input as { Key: Record<string, string> };
    expect(Object.values(input.Key).join(" ")).toContain(`USER#${TEST_SUB}`);
  });
});
