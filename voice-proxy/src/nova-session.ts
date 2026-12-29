/**
 * One bidirectional Nova 2 Sonic session (voice step 5, full track).
 *
 * Protocol learned live by the feasibility probe (backend/scripts/sonic-probe.mjs):
 * - The SDK blocks on the body's FIRST chunk: `sessionStart` must be queued
 *   before `client.send()` or the request deadlocks.
 * - Audio configs need `sampleSizeBits` + `encoding: "base64"` +
 *   `audioType: "SPEECH"` (the v1-style `sampleSizeInBits` is silently dropped).
 * - `promptEnd` must precede `sessionEnd`; feed audio at realtime pace — a
 *   silent gap > ~55 s ends the session; hard connection cap is 8 minutes.
 * - Tool calling: `contentEnd` (type TOOL) completes the model's call; the
 *   proxy answers with the contentStart(toolResultInputConfiguration) →
 *   toolResult → contentEnd sequence.
 *
 * The proxy's WS connection outlives Nova connections (8 min cap): renewal
 * opens a fresh session with a short context replay (see renew()).
 */

import {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { randomUUID } from "node:crypto";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: unknown; // JSON schema, passed through verbatim
}

export interface NovaCallbacks {
  /** every raw output event (debug/inspection; may be undefined) */
  onRawEvent?: (event: Record<string, unknown>) => void;
  /** user speech transcript (as the ASR heard it) */
  onUserTranscript: (text: string) => void;
  /** assistant text, possibly partial (generationStage SPECULATIVE) */
  onAssistantText?: (text: string, final: boolean) => void;
  /** assistant audio, base64 PCM 24 kHz mono 16-bit */
  onAssistantAudio: (base64Pcm24k: string) => void;
  /** user interrupted (barge-in); the proxy should stop playback */
  onInterrupted: () => void;
  /** the model finished one completion turn */
  onCompletionEnd: () => void;
  /** an error from the Nova stream; sessions will be renewed after */
  onError: (err: string) => void;
  onClose: () => void;
}

const AUDIO_IN = { mediaType: "audio/lpcm", sampleRateHertz: 16000, sampleSizeBits: 16, channelCount: 1, audioType: "SPEECH", encoding: "base64" };
/** voiceId is per-session; the rest is the Nova 2 documented output config. */
const AUDIO_OUT_BASE = { mediaType: "audio/lpcm", sampleRateHertz: 24000, sampleSizeBits: 16, channelCount: 1, audioType: "SPEECH", encoding: "base64" };

export class NovaSession {
  private readonly region: string;
  private readonly modelId: string;
  private readonly voiceId: string;
  private readonly systemPrompt: string;
  private readonly toolSpecs: ToolSpec[];
  private readonly cb: NovaCallbacks;
  private readonly queue: Array<Record<string, unknown>> = [];
  private upstreamClosed = false;
  private wake: (() => void) | null = null;
  private ended = false;
  private readonly client: BedrockRuntimeClient;
  private readonly promptName = randomUUID();
  private audioContentStarted = false;
  private lastAudioAt = Date.now();
  private finished = false;

  constructor(opts: {
    region: string;
    modelId: string;
    voiceId: string;
    systemPrompt: string;
    toolSpecs: ToolSpec[];
    cb: NovaCallbacks;
  }) {
    this.region = opts.region;
    this.modelId = opts.modelId;
    this.voiceId = opts.voiceId;
    this.systemPrompt = opts.systemPrompt;
    this.toolSpecs = opts.toolSpecs;
    this.cb = opts.cb;
    this.client = new BedrockRuntimeClient({
      region: this.region,
      requestHandler: new NodeHttp2Handler({ requestTimeout: 300_000, sessionTimeout: 300_000, disableConcurrentStreams: false }),
    });
  }

  /** Opens the stream. Resolves once the first output event arrives (SDK semantic). */
  async start(): Promise<void> {
    // Header note: the FIRST chunk must exist before send() (else deadlock).
    this.queueSessionStart();
    const iterable = this.createIterable();
    const res = await this.client.send(
      new InvokeModelWithBidirectionalStreamCommand({ modelId: this.modelId, body: iterable }),
    );
    const body = res.body;
    if (!body) throw new Error("Nova returned no event stream body");
    void (async () => {
      try {
        for await (const out of body) {
          const bytes = (out as { chunk?: { bytes?: Uint8Array } })?.chunk?.bytes;
          if (!bytes) continue;
          this.handleOutput(JSON.parse(new TextDecoder().decode(bytes)));
        }
      } catch (err) {
        if (!this.ended) this.cb.onError(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
      } finally {
        this.finished = true;
        this.cb.onClose();
      }
    })();
  }

  /** User audio (16 kHz PCM16). Starts the audio content on first feed. */
  feedSpeech(pcm16k: Buffer): void {
    if (this.ended) return;
    // ORDERING BY CONSTRUCTION: Nova requires the first content block to be
    // SYSTEM role, and a race was observed live (server's .then could lose
    // to the stream-error path between session start and the system push).
    // The system prompt is therefore guaranteed here, synchronously, before
    // any audio content is queued; sendSystemPrompt() is idempotent.
    if (!this.systemSent) this.sendSystemPrompt();
    this.lastAudioAt = Date.now();
    if (!this.audioContentStarted) {
      this.audioContentStarted = true;
      const contentName = randomUUID();
      this.push({
        event: {
          contentStart: {
            promptName: this.promptName,
            contentName,
            role: "USER",
            type: "AUDIO",
            interactive: true,
            audioInputConfiguration: AUDIO_IN,
          },
        },
      });
      this.audioContentName = contentName;
    }
    this.push({ event: { audioInput: { promptName: this.promptName, contentName: this.audioContentName, content: pcm16k.toString("base64") } } });
  }

  /** The tool result the proxy computed for a model toolUse (string form). */
  sendToolResult(toolUseId: string, resultJson: string): void {
    if (this.ended) return;
    const contentName = randomUUID();
    this.push({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName,
          type: "TOOL",
          role: "TOOL",
          interactive: false,
          toolResultInputConfiguration: {
            toolUseId,
            type: "TEXT",
            textInputConfiguration: { mediaType: "text/plain" },
          },
        },
      },
    });
    this.push({ event: { toolResult: { promptName: this.promptName, contentName, content: resultJson } } });
    this.push({ event: { contentEnd: { promptName: this.promptName, contentName } } });
  }

  /** Graceful close (promptEnd → sessionEnd), then stops the feeder. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.audioContentStarted) {
      this.push({ event: { contentEnd: { promptName: this.promptName, contentName: this.audioContentName } } });
    }
    this.push({ event: { promptEnd: { promptName: this.promptName } } });
    this.push({ event: { sessionEnd: {} } });
    setTimeout(() => this.close(), 400);
  }

  /** Abrupt close (error path / replaced session). */
  close(): void {
    this.upstreamClosed = true;
    this.wake?.();
  }

  isFinished(): boolean {
    return this.finished;
  }

  private push(ev: Record<string, unknown>): void {
    this.queue.push(ev);
    this.wake?.();
  }

  private audioContentName = "";

  private queueSessionStart(): void {
    const prompt: Record<string, unknown> = {
      promptName: this.promptName,
      textOutputConfiguration: { mediaType: "text/plain" },
      // Exact Nova 2 config (probe): sampleSizeBits + encoding + audioType.
      audioOutputConfiguration: { ...AUDIO_OUT_BASE, voiceId: this.voiceId },
    };
    if (this.toolSpecs.length > 0) {
      // VERIFIED live (2026-12-29 shape bisect): Nova 2 Sonic rejects the
      // Converse-style shape (tools[].toolSpec.inputSchema.json and
      // toolUseOutputConfiguration) with "Unable to parse input chunk". The
      // accepted shape is plain objects with a bare JSON schema.
      prompt["toolConfiguration"] = {
        tools: this.toolSpecs.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      };
    }
    this.queue.push(...[
      { event: { sessionStart: { inferenceConfiguration: { maxTokens: 1024, topP: 0.9, temperature: 0.7 }, turnDetectionConfiguration: { endpointingSensitivity: "HIGH" } } } },
      { event: { promptStart: prompt } },
    ]);
  }

  /**
   * Declares the system prompt. MUST be called (with audio buffered) before
   * any audio content is fed: Nova requires the first content block to be
   * SYSTEM role, and with toolConfiguration in promptStart this ordering is
   * strict (parse errors otherwise — bisected live 2026-12-29).
   */
  sendSystemPrompt(): void {
    if (this.ended || this.systemSent) return;
    this.systemSent = true;
    const contentName = randomUUID();
    this.push({ event: { contentStart: { promptName: this.promptName, contentName, role: "SYSTEM", type: "TEXT", interactive: true, textInputConfiguration: { mediaType: "text/plain" } } } });
    this.push({ event: { textInput: { promptName: this.promptName, contentName, content: this.systemPrompt } } });
    this.push({ event: { contentEnd: { promptName: this.promptName, contentName } } });
  }

  private handleOutput(json: unknown): void {
    const ev = (json as { event?: Record<string, unknown> })?.event;
    if (!ev || typeof ev !== "object") return;
    this.cb.onRawEvent?.(ev);
    if (typeof ev["contentStart"] === "object" && ev["contentStart"] !== null) {
      const cs = ev["contentStart"] as { role?: string; additionalModelFields?: string };
      let final = true;
      try {
        const extra = cs.additionalModelFields ? (JSON.parse(cs.additionalModelFields) as { generationStage?: string }) : undefined;
        if (extra?.generationStage === "SPECULATIVE") final = false;
      } catch {
        /* additionalModelFields is advisory only */
      }
      void cs.role; // role handled per-event below
      this.assistantRole = cs.role === "ASSISTANT";
    } else if (typeof ev["textOutput"] === "object" && ev["textOutput"] !== null) {
      const to = ev["textOutput"] as { content?: string; role?: string };
      if (this.assistantRole) this.cb.onAssistantText?.(to.content ?? "", false);
      else if (to.role === "USER") this.cb.onUserTranscript(to.content ?? "");
    } else if (typeof ev["audioOutput"] === "object" && ev["audioOutput"] !== null) {
      const ao = ev["audioOutput"] as { content?: string };
      if (ao.content) this.cb.onAssistantAudio(ao.content);
    } else if (typeof ev["contentEnd"] === "object" && ev["contentEnd"] !== null) {
      const ce = ev["contentEnd"] as { type?: string; stopReason?: string };
      if (ce.type === "TOOL") this.onToolContentEnd(ce);
    } else if (typeof ev["toolUse"] === "object" && ev["toolUse"] !== null) {
      const tu = ev["toolUse"] as { toolUseId?: string; toolName?: string; content?: string };
      this.pendingTool = { toolUseId: tu.toolUseId ?? "", toolName: tu.toolName ?? "", argsJson: tu.content ?? "{}" };
    } else if (typeof ev["interrupted"] === "object") {
      this.cb.onInterrupted();
    } else if (typeof ev["completionEnd"] === "object") {
      this.assistantRole = false;
      this.cb.onCompletionEnd();
    }
  }

  private systemSent = false;
  private assistantRole = false;
  private pendingTool: { toolUseId: string; toolName: string; argsJson: string } | null = null;
  private onToolContentEndResult: ((args: { toolUseId: string; toolName: string; argsJson: string }) => void) | null = null;

  /** Registers where completed tool calls are delivered (set by the proxy). */
  onToolUse(handler: (call: { toolUseId: string; toolName: string; argsJson: string }) => void): void {
    this.onToolContentEndResult = handler;
  }

  private onToolContentEnd(_ce: { type?: string; stopReason?: string }): void {
    const pending = this.pendingTool;
    this.pendingTool = null;
    if (pending && this.onToolContentEndResult) this.onToolContentEndResult(pending);
  }

  private inputCount = 0;

  private createIterable(): AsyncIterable<{ chunk: { bytes: Uint8Array } }> {
    const session = this;
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            for (;;) {
              if (session.queue.length > 0) {
                const nextEvent = session.queue.shift()!;
                session.inputCount += 1;
                if (session.inputCount <= 10 || session.inputCount % 40 === 0) {
                  const kind = Object.keys(nextEvent.event ?? {})[0] ?? "?";
                  console.log(JSON.stringify({ msg: "input chunk consumed", kind, n: session.inputCount }));
                }
                return { value: { chunk: { bytes: new TextEncoder().encode(JSON.stringify(nextEvent)) } }, done: false };
              }
              if (session.upstreamClosed) return { value: undefined, done: true };
              await new Promise<void>((resolve) => { session.wake = resolve; });
            }
          },
          return() {
            session.upstreamClosed = true;
            session.wake?.();
            return Promise.resolve({ value: undefined, done: true });
          },
          throw(err: unknown) {
            session.upstreamClosed = true;
            return Promise.reject(err);
          },
        };
      },
    };
  }

  secondsSinceLastAudio(): number {
    return (Date.now() - this.lastAudioAt) / 1000;
  }
}
