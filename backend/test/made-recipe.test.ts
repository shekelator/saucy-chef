import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/lambdas/made-recipe.js";
import { RECIPE_ID, bodyOf, makeEvent } from "./helpers.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

describe("POST /recipes/{recipeId}/made", () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
  });

  it("appends a timestamp and sets lastMade with a same-day guard", async () => {
    const res = await handler(makeEvent({ pathParameters: { recipeId: RECIPE_ID } }));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res).recipeId).toBe(RECIPE_ID);
    expect(bodyOf(res).lastMade).toBeTruthy();

    const update = ddbMock.calls()[0]?.args[0].input as {
      UpdateExpression?: string;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Record<string, unknown>;
    };
    expect(update.UpdateExpression).toContain("list_append");
    // list_append operands must be lists (:tList = [now]); lastMade (:t) stays
    // a scalar instant — sharing the list here once stored lastMade as a LIST.
    expect(Array.isArray(update.ExpressionAttributeValues?.[":tList"])).toBe(true);
    expect(update.ExpressionAttributeValues?.[":tList"]).toHaveLength(1);
    expect(typeof update.ExpressionAttributeValues?.[":t"]).toBe("string");
    expect(update.ConditionExpression).toContain("attribute_exists");
    // same calendar day marks are refused via date-prefix comparison (lastMade
    // is a full ISO instant, so "<>" against the date alone never triggers)
    expect(update.ConditionExpression).toContain("NOT begins_with(#lm, :today)");
    expect(update.ConditionExpression).toContain("#st <> :deleted");
  });

  it("already-marked-today stays 200 with the existing state (no double count)", async () => {
    ddbMock.on(UpdateCommand).rejects({ name: "ConditionalCheckFailedException" });
    ddbMock.on(GetCommand).resolves({
      Item: { PK: "USER#x", SK: `RECIPE#${RECIPE_ID}`, status: "ready",
              madeDates: ["2026-12-27T10:00:00.000Z"], lastMade: "2026-12-27T10:00:00.000Z" },
    });
    const res = await handler(makeEvent({ pathParameters: { recipeId: RECIPE_ID } }));
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body.madeDates).toHaveLength(1); // not re-appended
  });

  it("404s a same-day guard failure when the recipe does not exist", async () => {
    ddbMock.on(UpdateCommand).rejects({ name: "ConditionalCheckFailedException" });
    ddbMock.on(GetCommand).resolves({});
    const res = await handler(makeEvent({ pathParameters: { recipeId: RECIPE_ID } }));
    expect(res.statusCode).toBe(404);
  });

  it("404s immediately for a malformed id (no DynamoDB call)", async () => {
    const res = await handler(makeEvent({ pathParameters: { recipeId: "junk" } }));
    expect(res.statusCode).toBe(404);
    expect(ddbMock.calls()).toHaveLength(0);
  });
});
