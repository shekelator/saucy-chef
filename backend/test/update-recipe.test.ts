import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetCommand, TransactWriteCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/lambdas/update-recipe.js";
import { bodyOf, makeEvent, RECIPE_ID, TEST_SUB } from "./helpers.js";
import { fixtureDoc } from "./fixtures.shared.js";

const ddbMock = mockClient(DynamoDBDocumentClient);

function storedItem(overrides: Record<string, unknown> = {}) {
  return {
    PK: `USER#${TEST_SUB}`,
    SK: `RECIPE#${RECIPE_ID}`,
    version: 2,
    status: "ready",
    doc: JSON.parse(JSON.stringify(fixtureDoc.normalized)), // deep copy
    imageKeys: [`users/${TEST_SUB}/images/img1`],
    displayName: "Avocado Toast",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function call(body?: unknown, recipeId = RECIPE_ID) {
  return handler(
    makeEvent({
      body,
      pathParameters: { recipeId },
    }),
  );
}

beforeEach(() => {
  ddbMock.reset();
  ddbMock.onAnyCommand().resolves({});
});

describe("PUT /recipes/{recipeId}", () => {
  it("rejects unauthenticated requests", async () => {
    const res = await handler(makeEvent({ sub: null, body: {}, pathParameters: { recipeId: RECIPE_ID } }));
    expect(res.statusCode).toBe(401);
  });

  it("404s for a garbage recipe id without touching the table", async () => {
    const res = await call({}, "not-a-uuid");
    expect(res.statusCode).toBe(404);
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("validates the request shape before reading", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem() });
    for (const bad of [
      {}, // missing everything
      { expectedVersion: 0, mutationId: "m", ops: [{ op: "add", kind: "notes", text: "x" }] },
      { expectedVersion: 1.5, mutationId: "m", ops: [{ op: "add", kind: "notes", text: "x" }] },
      { expectedVersion: 1, ops: [{ op: "add", kind: "notes", text: "x" }] }, // no mutationId
      { expectedVersion: 1, mutationId: "m" }, // no ops
      { expectedVersion: 1, mutationId: "m", ops: "nope" },
    ]) {
      expect((await call(bad)).statusCode).toBe(400);
    }
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("404s missing, deleted, pending or foreign recipes", async () => {
    expect((await call(validBody())).statusCode).toBe(404); // no item (default resolve {} → Item undefined)
    for (const overrides of [
      { status: "deleted" },
      { status: "pending", doc: undefined },
      { status: "failed" },
    ]) {
      ddbMock.on(GetCommand).resolves({ Item: storedItem(overrides) });
      const res = await call(validBody());
      expect(res.statusCode).toBe(404);
    }
  });

  it("applies ops, bumps version, stamps mutationId, and writes the snapshot (transaction)", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem() });
    const res = await call({
      expectedVersion: 2,
      mutationId: "mut-1",
      ops: [{ op: "add", kind: "notes", text: "tastes better cold" }],
    });
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body.version).toBe(3);
    expect(body.doc.notes).toContain("tastes better cold");
    expect(body.doc.title).toBe(fixtureDoc.normalized.title);
    expect(body.doc.annotations).toEqual(fixtureDoc.normalized.annotations);

    const tx = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems;
    const update = tx[0]!.Update!;
    expect(update.ConditionExpression).toBe("#v = :ev AND #st = :ready");
    expect(update.ExpressionAttributeValues?.[":ev"]).toBe(2);
    expect(update.ExpressionAttributeValues?.[":nv"]).toBe(3);
    expect(update.ExpressionAttributeValues?.[":mid"]).toBe("mut-1");
    const snapshot = tx[1]!.Put!.Item;
    expect(snapshot.SK).toBe(`VER#${RECIPE_ID}#000003`);
    expect(snapshot.version).toBe(3);
    expect(snapshot.imageKeys).toEqual([`users/${TEST_SUB}/images/img1`]);
    expect(snapshot.createdAt).toBeTruthy();
  });

  it("answers an idempotent retry with the stored state (no write)", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem({ mutationId: "mut-1" }) });
    const res = await call(validBody("mut-1"));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res).retried).toBe(true);
    expect(bodyOf(res).version).toBe(2);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("409s with the current version on a version mismatch", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem({ version: 5 }) });
    const res = await call(validBody());
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res).currentVersion).toBe(5);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("409s after a lost race and reports the fresh version", async () => {
    ddbMock.on(GetCommand).resolvesOnce({ Item: storedItem() }).resolves({
      Item: storedItem({ version: 3, mutationId: "other-mut" }),
    });
    ddbMock.on(TransactWriteCommand).rejects({ name: "TransactionCanceledException" });
    const res = await call(validBody());
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res).currentVersion).toBe(3);
  });

  it("overtook-retry: matching mutationId after a lost race is treated as success", async () => {
    ddbMock.on(GetCommand).resolvesOnce({ Item: storedItem() }).resolves({
      Item: storedItem({ version: 3, mutationId: "mut-1", doc: { ...fixtureDoc.normalized, notes: ["one"] } }),
    });
    ddbMock.on(TransactWriteCommand).rejects({ name: "TransactionCanceledException" });
    const res = await call(validBody("mut-1"));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res).retried).toBe(true);
    expect(bodyOf(res).version).toBe(3);
    expect(bodyOf(res).doc.notes).toEqual(["one"]);
  });

  it("rejects patch ops that break schema on apply (out-of-range → 409)", async () => {
    ddbMock.on(GetCommand).resolves({ Item: storedItem() });
    const res = await call({
      expectedVersion: 2,
      mutationId: "mut-2",
      ops: [{ op: "remove", kind: "notes", index: 99 }],
    });
    expect(res.statusCode).toBe(409);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("rejects requests for another user's recipe (same 404 as missing)", async () => {
    // The handler scopes every lookup by PK = USER#<sub>; a recipe owned by
    // someone else simply is not under the caller's PK.
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    const res = await call(validBody());
    expect(res.statusCode).toBe(404);
  });
});

function validBody(mutationId = "mut-1") {
  return {
    expectedVersion: 2,
    mutationId,
    ops: [{ op: "add", kind: "notes", text: "tastes better cold" }],
  };
}
