import { beforeEach, describe, expect, it } from "vitest";
import { handler } from "../src/lambdas/upload-url.js";
import { TEST_SUB, bodyOf, makeEvent } from "./helpers.js";

const decodePolicy = (policy: string): { conditions: unknown[] } =>
  JSON.parse(Buffer.from(policy, "base64").toString("utf8")) as { conditions: unknown[] };

describe("POST /images/upload-url", () => {
  beforeEach(() => {
    process.env["BUCKET_NAME"] = "test-bucket";
  });

  it("returns a presigned POST scoped to the caller's prefix with size + content-type conditions", async () => {
    const res = await handler(makeEvent({ body: { contentType: "image/jpeg", size: 3 * 1024 * 1024 } }));
    expect(res.statusCode).toBe(200);
    const body = bodyOf(res);
    expect(body.imageId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(body.upload.url).toContain("https://");
    expect(body.upload.fields["bucket"]).toBe("test-bucket");
    expect(body.upload.fields["key"]).toBe(`users/${TEST_SUB}/images/${body.imageId}`);
    // the response must carry the canonical key so the client never computes it
    expect(body.key).toBe(`users/${TEST_SUB}/images/${body.imageId}`);
    const policy = decodePolicy(body.upload.fields["Policy"]);
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ["content-length-range", 1, 10 * 1024 * 1024],
        { "Content-Type": "image/jpeg" },
      ]),
    );
  });

  it("accepts application/octet-stream (iOS picker) verbatim", async () => {
    const res = await handler(makeEvent({ body: { contentType: "application/octet-stream", size: 1024 } }));
    expect(res.statusCode).toBe(200);
    const policy = decodePolicy(bodyOf(res).upload.fields["Policy"]);
    expect(policy.conditions).toEqual(
      expect.arrayContaining([{ "Content-Type": "application/octet-stream" }]),
    );
  });

  it.each(["image/gif", "text/plain", "", "image/jpeg; charset=binary"])(
    "rejects unsupported contentType %j",
    async (contentType) => {
      const res = await handler(makeEvent({ body: { contentType, size: 1024 } }));
      expect(res.statusCode).toBe(400);
    },
  );

  it.each([
    { size: 0 },
    { size: -5 },
    { size: 1.5 },
    { size: 10 * 1024 * 1024 + 1 },
    { size: "1024" },
  ])("rejects invalid or oversize size %j", async ({ size }) => {
    const res = await handler(makeEvent({ body: { contentType: "image/jpeg", size: size as number } }));
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res).message).toContain("size");
  });

  it("rejects a missing or non-object body", async () => {
    expect((await handler(makeEvent())).statusCode).toBe(400);
    expect((await handler(makeEvent({ body: [1, 2] }))).statusCode).toBe(400);
  });

  it("never trusts a user id from the body", async () => {
    const res = await handler(
      makeEvent({
        body: {
          contentType: "image/jpeg",
          size: 1024,
          sub: "evil-00000000-0000-4000-8000-000000000000",
        },
        sub: TEST_SUB,
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res).upload.fields["key"]).toMatch(
      new RegExp(`^users/${TEST_SUB}/images/`),
    );
  });

  it("rejects requests without a JWT sub claim", async () => {
    const res = await handler(makeEvent({ sub: null, body: { contentType: "image/jpeg", size: 1 } }));
    expect(res.statusCode).toBe(401);
  });
});
