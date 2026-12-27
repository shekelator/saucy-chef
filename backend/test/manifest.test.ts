import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { handler, loadManifest } from "../src/lambdas/manifest.js";
import { RECIPE_ID, TEST_SUB, bodyOf, makeEvent } from "./helpers.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

const item = (recipeId: string, overrides: Record<string, unknown> = {}) => ({
  PK: `USER#${TEST_SUB}`,
  SK: `RECIPE#${recipeId}`,
  version: 1,
  status: "ready",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

describe("GET /recipes/manifest", () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
  });

  it("returns a flat list for the caller's user in one page", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [item(RECIPE_ID), item("cccccccc-0000-4111-8000-000000000009", { deleted: true })],
    });
    const res = await handler(makeEvent({ body: undefined }));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res).recipes).toEqual([
      {
        recipeId: RECIPE_ID,
        name: null,
        lastMade: null,
        version: 1,
        status: "ready",
        deleted: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        recipeId: "cccccccc-0000-4111-8000-000000000009",
        name: null,
        lastMade: null,
        version: 1,
        status: "ready",
        deleted: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
  });

  it("paginates internally and returns one flat list", async () => {
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [item(RECIPE_ID)],
        LastEvaluatedKey: { PK: `USER#${TEST_SUB}`, SK: `RECIPE#${RECIPE_ID}` },
      })
      .resolvesOnce({
        Items: [item("dddddddd-0000-4111-8000-000000000004", { version: 0, status: "pending" })],
      });

    const recipes = await loadManifest(`USER#${TEST_SUB}`);
    expect(recipes).toHaveLength(2);
    expect(recipes[1]).toMatchObject({
      recipeId: "dddddddd-0000-4111-8000-000000000004",
      version: 0,
      status: "pending",
      deleted: false,
    });

    const calls = ddbMock.commandCalls(QueryCommand);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args[0].input.ExclusiveStartKey).toEqual({
      PK: `USER#${TEST_SUB}`,
      SK: `RECIPE#${RECIPE_ID}`,
    });
  });

  it("queries by the caller's user prefix, not by anything in the request", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    await handler(makeEvent({ body: { userId: "attacker" } }));
    const input = ddbMock.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(input.KeyConditionExpression).toContain("begins_with(SK, :prefix)");
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":pk": `USER#${TEST_SUB}`,
      ":prefix": "RECIPE#",
    });
  });
});
