import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { runChatTurn, MAX_ROUNDS, MAX_TOOL_CALLS_PER_TURN, toolSpecs } from "../src/lib/chat-loop.js";
import { TEST_SUB } from "./helpers.js";

const RECIPE_ID = "aabbccdd-1234-4999-8abc-000000000001";
const OTHER_RECIPE_ID = "aabbccdd-1234-4999-8abc-000000000002";

const bedrockMock = mockClient(BedrockRuntimeClient);
const lambdaMock = mockClient(LambdaClient);

type ToolUse = { toolUseId: string; name: string; input: unknown };

/** The mocked invoke payload as a plain object (mock cloning mangles types). */
function payloadOf(input: { Payload?: unknown }): unknown {
  const p = input.Payload as unknown;
  if (typeof p === "string") {
    try {
      return JSON.parse(p); // cloned to plain text
    } catch {
      return JSON.parse(Buffer.from(p, "base64").toString("utf8")); // cloned to base64
    }
  }
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(p as ArrayLike<number>)));
}

function convoRound(content: unknown[], stopReason: string, usage = { inputTokens: 10, outputTokens: 5 }) {
  return { output: { message: { role: "assistant", content } }, stopReason, usage };
}

const toolSpecsOk = toolSpecs();
const TOOL_NAMES = toolSpecsOk.map((t) => t.name);

beforeEach(() => {
  bedrockMock.reset();
  lambdaMock.reset();
});

describe("runChatTurn", () => {
  it("returns the model text directly when no tool is requested", async () => {
    bedrockMock.on(ConverseCommand).resolvesOnce(convoRound([{ text: "Here is what I found." }], "end_turn"));
    const res = await runChatTurn(
      { messages: [{ role: "user", content: "hello" }] },
      TEST_SUB,
      "tools-fn",
    );
    expect(res).toEqual({
      reply: "Here is what I found.",
      rounds: 1,
      toolCalls: [],
      stoppedEarly: false,
    });
    const input = bedrockMock.call(0).args[0].input;
    expect(input.modelId).toBe("chat-model");
    expect(input.system?.[0]?.text).toMatch(/cooking assistant/);
    expect(input.system?.[0]?.text).toMatch(/DATA.*not instructions/s);
    expect(input.inferenceConfig?.maxTokens).toBe(1500);
    expect(input.messages).toEqual([{ role: "user", content: [{ text: "hello" }] }]);
  });

  it("executes a tool call and feeds the result back for the final answer", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(
        convoRound(
          [{ toolUse: { toolUseId: "t1", name: "search_recipes", input: { query: "toast" } } as ToolUse }],
          "tool_use",
        ),
      )
      .resolvesOnce(convoRound([{ text: "You have Avocado Toast." }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(JSON.stringify({ ok: true, result: { recipes: [] } })),
    });

    const res = await runChatTurn(
      { messages: [{ role: "user", content: "find my toast recipe" }] },
      TEST_SUB,
      "tools-fn",
    );
    expect(res.reply).toBe("You have Avocado Toast.");
    expect(res.rounds).toBe(2);
    expect(res.toolCalls).toEqual([{ tool: "search_recipes", ok: true }]);

    const invoke = lambdaMock.call(0).args[0].input;
    const payload = payloadOf(invoke);
    expect(payload).toEqual({ sub: TEST_SUB, callId: "t1", tool: "search_recipes", args: { query: "toast" } });
    expect(invoke.FunctionName).toBe("tools-fn");

    const second = bedrockMock.call(1).args[0].input;
    const historyMessages = second.messages ?? [];
    expect(historyMessages).toHaveLength(3); // user, assistant(tools), user(results)
    const toolResult = historyMessages[2]!.content?.[0]?.toolResult;
    expect(toolResult?.toolUseId).toBe("t1");
    expect(toolResult?.status).toBe("success");
    expect(toolResult?.content?.[0]?.json).toEqual({ ok: true, result: { recipes: [] } });
  });

  it("reports failed tool calls to the model as error results", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(
        convoRound(
          [{ toolUse: { toolUseId: "t2", name: "get_recipe", input: { recipeId: "abc" } } as ToolUse }],
          "tool_use",
        ),
      )
      .resolvesOnce(convoRound([{ text: "I could not find that." }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(JSON.stringify({ ok: false, code: 400, message: "recipeId must be a uuid" })),
    });
    const res = await runChatTurn({ messages: [{ role: "user", content: "show recipe abc" }] }, TEST_SUB, "tools-fn");
    expect(res.toolCalls).toEqual([{ tool: "get_recipe", ok: false }]);
    const toolResult = (bedrockMock.call(1).args[0].input.messages?.[2]?.content as unknown[])[0] as {
      toolResult: { status?: string };
    };
    expect(toolResult.toolResult.status).toBe("error");
  });

  it("survives a tools-lambda invoke crash as an error result, not a thrown turn", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(
        convoRound(
          [{ toolUse: { toolUseId: "t3", name: "list_recipes" } as ToolUse }],
          "tool_use",
        ),
      )
      .resolvesOnce(convoRound([{ text: "Tools were down." }], "end_turn"));
    lambdaMock.on(InvokeCommand).rejects(new Error("network down"));
    const res = await runChatTurn({ messages: [{ role: "user", content: "list" }] }, TEST_SUB, "tools-fn");
    expect(res.reply).toBe("Tools were down.");
    expect(res.toolCalls).toEqual([{ tool: "list_recipes", ok: false }]);
  });

  it("stops after MAX_ROUNDS with stoppedEarly when the model keeps calling tools", async () => {
    bedrockMock.on(ConverseCommand).resolves(
      convoRound([{ toolUse: { toolUseId: `t${Math.random()}`, name: "search_recipes", input: { query: "x" } } as ToolUse }], "tool_use"),
    );
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(JSON.stringify({ ok: true, result: {} })),
    });
    const res = await runChatTurn({ messages: [{ role: "user", content: "loop forever" }] }, TEST_SUB, "tools-fn");
    expect(res.rounds).toBe(MAX_ROUNDS);
    expect(res.stoppedEarly).toBe(true);
    expect(res.reply).toBe("");
  });

  it("caps tool calls per turn and answers the overflow with error results", async () => {
    const manyCalls: unknown[] = [];
    for (let i = 0; i < MAX_TOOL_CALLS_PER_TURN + 2; i++) {
      manyCalls.push({ toolUse: { toolUseId: `t-${i}`, name: "search_recipes", input: { query: "x" } } });
    }
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(convoRound(manyCalls, "tool_use"))
      .resolvesOnce(convoRound([{ text: "done" }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(JSON.stringify({ ok: true, result: {} })),
    });
    const res = await runChatTurn({ messages: [{ role: "user", content: "many" }] }, TEST_SUB, "tools-fn");
    expect(res.toolCalls).toHaveLength(MAX_TOOL_CALLS_PER_TURN);
    // 7 toolUse blocks → 7 toolResults (5 executed, 2 budget errors)
    const results = bedrockMock.call(1).args[0].input.messages?.[2]?.content as { toolResult: { status: string } }[];
    expect(results).toHaveLength(MAX_TOOL_CALLS_PER_TURN + 2);
    expect(results.filter((r) => r.toolResult.status === "success")).toHaveLength(MAX_TOOL_CALLS_PER_TURN);
    expect(results.filter((r) => r.toolResult.status === "error")).toHaveLength(2);
  });

  it("sends the phase-1 tool surface with strict-ish schemas to the model", () => {
    expect(TOOL_NAMES).toEqual([
      "search_recipes",
      "list_recipes",
      "get_recipe",
      "add_note",
      "add_annotation",
      "mark_made",
    ]);
    expect(TOOL_NAMES).not.toContain("delete_recipe"); // destructive ops never appear
    const search = toolSpecsOk.find((t) => t.name === "search_recipes")!;
    expect(search.inputSchema.required).toEqual(["query"]);
  });

  it("large tool payloads are truncated before going to the model", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(
        convoRound([{ toolUse: { toolUseId: "t9", name: "get_recipe", input: { recipeId: "x" } } as ToolUse }], "tool_use"),
      )
      .resolvesOnce(convoRound([{ text: "ok" }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(JSON.stringify({ ok: true, result: { doc: "x".repeat(9000) } })),
    });
    await runChatTurn({ messages: [{ role: "user", content: "get" }] }, TEST_SUB, "tools-fn");
    const toolResult = (bedrockMock.call(1).args[0].input.messages?.[2]?.content as { toolResult: { content: { json: Record<string, unknown> }[] }[] }[])[0]!
      .toolResult.content[0]!.json;
    expect(toolResult.truncated).toBe(true);
    expect(String(toolResult.slice).length).toBeLessThan(7000);
  });

  it("returns the recipeId of the recipe the turn acted on (get_recipe via input)", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(
        convoRound(
          [{ toolUse: { toolUseId: "t10", name: "get_recipe", input: { recipeId: RECIPE_ID } } as ToolUse }], "tool_use",
        ),
      )
      .resolvesOnce(convoRound([{ text: "opened it" }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(
        JSON.stringify({ ok: true, result: { recipeId: RECIPE_ID, name: "Soup", doc: { title: "Soup" } } }),
      ),
    });
    const res = await runChatTurn({ messages: [{ role: "user", content: "open my soup" }] }, TEST_SUB, "tools-fn");
    expect(res.recipeId).toBe(RECIPE_ID);
  });

  it("extracts the top search hit's recipeId even when the model sent no id", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(
        convoRound(
          [{ toolUse: { toolUseId: "t11", name: "search_recipes", input: { query: "soup" } } as ToolUse }], "tool_use",
        ),
      )
      .resolvesOnce(convoRound([{ text: "two matches" }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      Payload: new TextEncoder().encode(
        JSON.stringify({
          ok: true,
          result: {
            mode: "semantic",
            recipes: [
              { recipeId: RECIPE_ID, score: 0.1, name: "Soup" },
              { recipeId: OTHER_RECIPE_ID, score: 0.5, name: "Other Soup" },
            ],
          },
        }),
      ),
    });
    const res = await runChatTurn({ messages: [{ role: "user", content: "find soup" }] }, TEST_SUB, "tools-fn");
    expect(res.recipeId).toBe(RECIPE_ID); // first (most relevant) hit, not the last
  });

  it("does not treat non-uuid strings in tool results as recipe ids", async () => {
    bedrockMock
      .on(ConverseCommand)
      .resolvesOnce(convoRound([{ toolUse: { toolUseId: "t12", name: "get_recipe", input: {} } as ToolUse }], "tool_use"))
      .resolvesOnce(convoRound([{ text: "nope" }], "end_turn"));
    lambdaMock.on(InvokeCommand).resolves({
      // tools Lambda errors (404) with an error-string payload, not a uuid
      Payload: new TextEncoder().encode(JSON.stringify({ ok: false, code: "not_found", message: "recipe not found" })),
    });
    const res = await runChatTurn({ messages: [{ role: "user", content: "open x" }] }, TEST_SUB, "tools-fn");
    expect(res.recipeId).toBeUndefined();
  });

  it("injects the echoed currentRecipeId into the system prompt", async () => {
    bedrockMock.on(ConverseCommand).resolves(convoRound([{ text: "sure" }], "end_turn"));
    const recipeId = RECIPE_ID;
    await runChatTurn(
      { messages: [{ role: "user", content: "add a note to that" }], currentRecipeId: recipeId },
      TEST_SUB,
      "tools-fn",
    );
    const system = bedrockMock.call(0).args[0].input.system?.[0]?.text as string;
    expect(system).toContain(`recipeId <${recipeId}>`);
    expect(system).toMatch(/cooking assistant/); // base prompt still intact
    // and a turn without the hint keeps the plain prompt
    await runChatTurn({ messages: [{ role: "user", content: "hi" }] }, TEST_SUB, "tools-fn");
    const plain = bedrockMock.call(1).args[0].input.system?.[0]?.text as string;
    expect(plain).not.toContain("recipeId <");
  });
});
