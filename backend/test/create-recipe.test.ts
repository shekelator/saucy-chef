import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DynamoDBDocumentClient, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { handler } from "../src/lambdas/create-recipe.js";
import { IMAGE_ID, RECIPE_ID, TEST_SUB, bodyOf, imageKey, makeEvent } from "./helpers.js";

const s3Mock = mockClient(S3Client);
const ddbMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);

const validBody = () => ({
  recipeId: RECIPE_ID,
  imageKeys: [imageKey(IMAGE_ID)],
});

function transactionCanceled(): Error {
  const err = new Error("transaction canceled");
  err.name = "TransactionCanceledException";
  return err;
}

describe("POST /recipes", () => {
  beforeEach(() => {
    s3Mock.reset();
    ddbMock.reset();
    lambdaMock.reset();
    ddbMock.onAnyCommand().resolves({});
    s3Mock.on(HeadObjectCommand).resolves({});
    lambdaMock.onAnyCommand().resolves({});
  });

  it("creates a pending item with not-exists conditions and async-invokes the processor", async () => {
    const res = await handler(makeEvent({ body: validBody() }));
    expect(res.statusCode).toBe(201);
    expect(bodyOf(res)).toEqual({ recipeId: RECIPE_ID, status: "pending" });

    expect(s3Mock.commandCalls(HeadObjectCommand, { Key: imageKey(IMAGE_ID) })).toHaveLength(1);

    const transactCalls = ddbMock.commandCalls(TransactWriteCommand);
    expect(transactCalls).toHaveLength(1);
    const put = transactCalls[0]!.args[0].input.TransactItems?.[0]?.Put;
    expect(put?.TableName).toBe("test-table");
    expect(put?.ConditionExpression).toContain("attribute_not_exists(PK)");
    expect(put?.ConditionExpression).toContain("attribute_not_exists(SK)");
    const item = put?.Item as Record<string, unknown>;
    expect(item["PK"]).toBe(`USER#${TEST_SUB}`);
    expect(item["SK"]).toBe(`RECIPE#${RECIPE_ID}`);
    expect(item).toMatchObject({
      version: 0,
      status: "pending",
      doc: null,
      imageKeys: [imageKey(IMAGE_ID)],
      statusMessage: null,
    });
    expect(typeof item["mutationId"]).toBe("string");
    expect(item["mutationId"]).not.toBe(item["createdAt"]);

    const invoke = lambdaMock.commandCalls(InvokeCommand);
    expect(invoke).toHaveLength(1);
    const input = invoke[0]!.args[0].input;
    expect(input.FunctionName).toBe("processor-fn");
    expect(input.InvocationType).toBe("Event");
    expect(JSON.parse(String(input.Payload))).toEqual({
      userId: TEST_SUB,
      recipeId: RECIPE_ID,
      imageKeys: [imageKey(IMAGE_ID)],
    });
  });

  it("checks every image with HeadObject", async () => {
    const body = {
      recipeId: RECIPE_ID,
      imageKeys: [imageKey(IMAGE_ID), imageKey("bbbbbbbb-2222-4111-9fff-000000000003")],
    };
    await handler(makeEvent({ body }));
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(2);
  });

  it("returns 409 when the recipe already exists", async () => {
    ddbMock.on(TransactWriteCommand).rejects(transactionCanceled());
    const res = await handler(makeEvent({ body: validBody() }));
    expect(res.statusCode).toBe(409);
    expect(bodyOf(res).message).toContain("already exists");
  });

  it("returns 400 when an uploaded image does not exist in S3", async () => {
    s3Mock.on(HeadObjectCommand).rejects(Object.assign(new Error("nope"), { name: "NotFound" }));
    const res = await handler(makeEvent({ body: validBody() }));
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res).message).toContain("not found");
  });

  it("rejects a non-uuid recipeId without touching DynamoDB", async () => {
    const res = await handler(
      makeEvent({ body: { recipeId: "not-a-uuid", imageKeys: [imageKey(IMAGE_ID)] } }),
    );
    expect(res.statusCode).toBe(400);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it("rejects imageKeys outside 1..5", async () => {
    const six = [1, 2, 3, 4, 5, 6].map((i) => imageKey(String(i).repeat(36)));
    expect((await handler(makeEvent({ body: { recipeId: RECIPE_ID, imageKeys: [] } }))).statusCode).toBe(400);
    expect((await handler(makeEvent({ body: { recipeId: RECIPE_ID, imageKeys: six } }))).statusCode).toBe(400);
    expect((await handler(makeEvent({ body: { recipeId: RECIPE_ID, imageKeys: "one" } }))).statusCode).toBe(400);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it("rejects another user's image keys without touching DynamoDB", async () => {
    const res = await handler(
      makeEvent({ body: { recipeId: RECIPE_ID, imageKeys: ["users/someone-else/images/xyz"] } }),
    );
    expect(res.statusCode).toBe(400);
    expect(ddbMock.calls()).toHaveLength(0);
    expect(lambdaMock.calls()).toHaveLength(0);
  });

  it("uses the user's own JWT sub, never the body's", async () => {
    const res = await handler(
      makeEvent({
        body: { ...validBody(), userId: "attacker" },
      }),
    );
    expect(res.statusCode).toBe(201);
    const put = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems?.[0]
      ?.Put;
    expect((put?.Item as Record<string, unknown>)["PK"]).toBe(`USER#${TEST_SUB}`);
  });
});

describe("POST /recipes (url import)", () => {
  const urlBody = () => ({ recipeId: RECIPE_ID, url: "https://example.com/recipes/soup" });

  beforeEach(() => {
    s3Mock.reset();
    ddbMock.reset();
    lambdaMock.reset();
    ddbMock.onAnyCommand().resolves({});
    s3Mock.on(HeadObjectCommand).resolves({});
    lambdaMock.onAnyCommand().resolves({});
  });

  it("creates a pending recipe without image checks and invokes the processor with the url", async () => {
    const res = await handler(makeEvent({ body: urlBody() }));
    expect(res.statusCode).toBe(201);
    expect(bodyOf(res)).toMatchObject({ recipeId: RECIPE_ID, status: "pending", sourceUrl: "https://example.com/recipes/soup" });

    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    const item = ddbMock.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems?.[0]
      ?.Put?.Item as Record<string, unknown>;
    expect(item).toMatchObject({ version: 0, status: "pending", imageKeys: [] });

    const invoke = lambdaMock.commandCalls(InvokeCommand);
    expect(invoke).toHaveLength(1);
    expect(JSON.parse(String(invoke[0]!.args[0].input.Payload))).toEqual({
      userId: TEST_SUB,
      recipeId: RECIPE_ID,
      url: "https://example.com/recipes/soup",
    });
  });

  it("normalizes http(s) URLs (lowercased host, whitespace trimmed)", async () => {
    await handler(makeEvent({ body: { recipeId: RECIPE_ID, url: " https://EXAMPLE.com/r/soup " } }));
    const payload = JSON.parse(
      String(lambdaMock.commandCalls(InvokeCommand)[0]!.args[0].input.Payload),
    );
    expect(payload.url).toBe("https://example.com/r/soup");
  });

  it("rejects unusable urls with 400 and no writes", async () => {
    for (const url of ["not a url", "ftp://example.com/r", "https://u:p@example.com/r", "", "   ", 42]) {
      const res = await handler(makeEvent({ body: { recipeId: RECIPE_ID, url } }));
      expect(res.statusCode).toBe(400);
      expect(bodyOf(res).message).toContain("url must be an http(s)");
    }
    expect(ddbMock.calls()).toHaveLength(0);
    expect(lambdaMock.calls()).toHaveLength(0);
  });

  it("rejects imageKeys + url together", async () => {
    const res = await handler(makeEvent({ body: { ...urlBody(), imageKeys: [imageKey(IMAGE_ID)] } }));
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res).message).toMatch(/either imageKeys or url/);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it("still answers 409 on an existing recipe id", async () => {
    ddbMock.on(TransactWriteCommand).rejects(transactionCanceled());
    const res = await handler(makeEvent({ body: urlBody() }));
    expect(res.statusCode).toBe(409);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });
});
