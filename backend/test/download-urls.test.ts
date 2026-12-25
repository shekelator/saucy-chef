import { beforeEach, describe, expect, it } from "vitest";
import { handler } from "../src/lambdas/download-urls.js";
import { IMAGE_ID, RECIPE_ID, TEST_SUB, bodyOf, imageKey, makeEvent } from "./helpers.js";

describe("POST /images/download-urls", () => {
  beforeEach(() => {
    process.env["BUCKET_NAME"] = "test-bucket";
  });

  it("returns presigned GETs, keyed by the exact S3 key", async () => {
    const k1 = imageKey(IMAGE_ID);
    const k2 = imageKey(RECIPE_ID);
    const res = await handler(makeEvent({ body: { keys: [k1, k2] } }));
    expect(res.statusCode).toBe(200);
    const urls = bodyOf(res);
    expect(Object.keys(urls).sort()).toEqual([k1, k2].sort());
    for (const url of Object.values<string>(urls)) {
      expect(url).toContain("https://");
      expect(url).toContain("X-Amz-Signature=");
    }
  });

  it.each([
    "users/other-user/images/abc", // different user's prefix
    `users/${TEST_SUB}/other/abc`, // outside images
    `users/${TEST_SUB}/images/`, // empty id
    `users/${TEST_SUB}/images/a/b`, // subdirectory
    "images/abc", // no user prefix at all
    `users/${TEST_SUB}/images/${IMAGE_ID}/../traversal`, // traversal attempt
  ])("rejects key escaping the caller's prefix: %s", async (badKey) => {
    const res = await handler(makeEvent({ body: { keys: [badKey] } }));
    expect(res.statusCode).toBe(400);
    expect(bodyOf(res).message).toContain("prefix");
  });

  it("rejects malformed bodies", async () => {
    expect((await handler(makeEvent({ body: {} }))).statusCode).toBe(400);
    expect((await handler(makeEvent({ body: { keys: "not-an-array" } }))).statusCode).toBe(400);
    expect((await handler(makeEvent({ body: { keys: [] } }))).statusCode).toBe(400);
  });

  it("rejects a non-string key inside the array", async () => {
    const res = await handler(makeEvent({ body: { keys: [42] } }));
    expect(res.statusCode).toBe(400);
  });
});
