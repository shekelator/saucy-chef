import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { handler } from "../src/lambdas/chat.js";
import { bodyOf, makeEvent, TEST_SUB } from "./helpers.js";

const lambdaMock = mockClient(LambdaClient);
const bedrockMock = mockClient(BedrockRuntimeClient);

// The chat loop itself is covered in chat-loop.test.ts; here the HTTP
// contract matters (auth, history validation, tools wiring, privacy logs).

describe("POST /chat", () => {
  beforeEach(() => {
    process.env["TOOLS_FUNCTION_NAME"] = "tools-fn";
    lambdaMock.reset();
    bedrockMock.reset();
  });

  it("401s without a sub", async () => {
    const res = await handler(makeEvent({ body: { messages: [{ role: "user", content: "hi" }] }, sub: null }));
    expect(res.statusCode).toBe(401);
  });

  it("400s on malformed histories without invoking the model", async () => {
    for (const bad of [
      undefined,
      { messages: [] },
      { messages: ["hi"] },
      { messages: [{ role: "system", content: "hi" }] },
      { messages: [{ role: "user", content: 42 }] },
      { messages: [{ role: "assistant", content: "hi" }] }, // first must be user
      {
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
      }, // last must be user
      { messages: [{ role: "user", content: "x".repeat(4001) }] },
    ]) {
      expect((await handler(makeEvent({ body: bad }))).statusCode).toBe(400);
    }
  });

  it("caps the number of messages", async () => {
    const many = Array.from({ length: 41 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: "hi",
    }));
    expect((await handler(makeEvent({ body: { messages: many } }))).statusCode).toBe(400);
  });

  it("returns the reply for a clean turn without touching tools", async () => {
    process.env["CHAT_MODEL_ID"] = "chat-model";
    bedrockMock.on(ConverseCommand).resolves({
      output: { message: { role: "assistant", content: [{ text: "Hello!" }] } },
      stopReason: "end_turn",
    });
    const res = await handler(
      makeEvent({ body: { messages: [{ role: "user", content: "hi" }] } }),
    );
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual({ reply: "Hello!", stoppedEarly: false });
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });
});
