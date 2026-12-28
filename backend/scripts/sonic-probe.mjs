#!/usr/bin/env node
/**
 * Feasibility probe for Nova 2 Sonic (voice step 5). Opens ONE real
 * bidirectional stream against Bedrock, performs the documented
 * sessionStart → promptStart → system prompt → audio handshake, and feeds
 * either real speech (--wav <16k pcm16 mono wav>) or silence for --seconds,
 * then keeps the mic open (silence, like an idle user) while logging every
 * output event until completionEnd / the overall deadline aborts the stream.
 *
 * Verifies, before any infra is built:
 * - the account can invoke amazon.nova-2-sonic-v1:0 (IAM + model access),
 * - the live event protocol matches the docs (event names/shapes),
 * - ASR + model reply + audio output round-trip on one connection.
 *
 * Usage:
 *   node scripts/sonic-probe.mjs [--wav /tmp/probe.wav] [--seconds N] [--model <id>] [--region <r>]
 *
 * Generate a probe wav on macOS:
 *   say -o /tmp/probe-tts.aiff "..." && afconvert -f WAVE -d LEI16@16000 -c 1 /tmp/probe-tts.aiff /tmp/probe-tts.wav
 *
 * Protocol notes (learned live):
 * - The SDK blocks on the body's first chunk, so sessionStart is queued
 *   BEFORE send() (otherwise the request deadlocks).
 * - Nova closes with "Timed out waiting for audio bytes... less than 55
 *   seconds" if the mic goes fully silent without any speech — keep feeding
 *   audio at realtime pace, like a real microphone would.
 * Cost: one streamed session of ~6-40 s audio — pennies.
 */
import { readFileSync } from "node:fs";
import { BedrockRuntimeClient, InvokeModelWithBidirectionalStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const WAV = flag("wav", "");
const SPEAK_SECONDS = Number(flag("seconds", WAV ? "0" : "4"));
const MODEL = flag("model", "amazon.nova-2-sonic-v1:0");
const REGION = flag("region", "us-east-1");

// Field names VERBATIM from the Nova 2 Sonic guide: sampleSizeBits (NOT
// sampleSizeInBits) + audioType + encoding are required in both configs.
const AUDIO_IN = { mediaType: "audio/lpcm", sampleRateHertz: 16000, sampleSizeBits: 16, channelCount: 1, audioType: "SPEECH", encoding: "base64" };
const AUDIO_OUT = { ...AUDIO_IN, sampleRateHertz: 24000, voiceId: "matthew" };

const promptName = randomUUID();
const textPromptId = randomUUID();
const audioContentId = randomUUID();

const client = new BedrockRuntimeClient({
  region: REGION,
  requestHandler: new NodeHttp2Handler({ requestTimeout: 300000, sessionTimeout: 300000, disableConcurrentStreams: false }),
});

// Wav (44-byte canonical header) → raw PCM16 payload chunks of 100 ms.
const speechPcm = WAV ? readFileSync(WAV).subarray(44) : Buffer.alloc(0);
const CHUNK_MS = 100;
const CHUNK_BYTES = 16000 * 2 * (CHUNK_MS / 1000);

// --- upstream event queue (see header note: first chunk must pre-exist) -----
const queue = [{ event: { sessionStart: { inferenceConfiguration: { maxTokens: 1024, topP: 0.9, temperature: 0.7 }, turnDetectionConfiguration: { endpointingSensitivity: "HIGH" } } } }];
let upstreamClosed = false;
let wake = null;
const push = (ev) => {
  queue.push(ev);
  wake?.();
};
const iterable = {
  [Symbol.asyncIterator]() { return this; },
  async next() {
    for (;;) {
      if (queue.length > 0) {
        const nextEvent = queue.shift();
        return { value: { chunk: { bytes: new TextEncoder().encode(JSON.stringify(nextEvent)) } }, done: false };
      }
      if (upstreamClosed) return { done: true };
      await new Promise((resolve) => { wake = resolve; });
    }
  },
  return() { upstreamClosed = wake = null; return Promise.resolve({ done: true }); },
  throw(err) { upstreamClosed = null; return Promise.reject(err); },
  close() { upstreamClosed = true; wake?.(); },
};

// Independent feeder: system prompt, then speech (if any) at realtime pace,
// then keep the mic open with silence until the session closes.
const feeder = (async () => {
  push({ event: { promptStart: { promptName, textOutputConfiguration: { mediaType: "text/plain" }, audioOutputConfiguration: AUDIO_OUT } } });
  push({ event: { contentStart: { promptName, contentName: textPromptId, role: "SYSTEM", type: "TEXT", interactive: true, textInputConfiguration: { mediaType: "text/plain" } } } });
  push({ event: { textInput: { promptName, contentName: textPromptId, content: "You are a health-check probe assistant. Keep every answer to one short sentence." } } });
  push({ event: { contentEnd: { promptName, contentName: textPromptId } } });
  push({ event: { contentStart: { promptName, contentName: audioContentId, role: "USER", type: "AUDIO", interactive: true, audioInputConfiguration: AUDIO_IN } } });
  const sendPcm = (buf) => push({ event: { audioInput: { promptName, contentName: audioContentId, content: buf.toString("base64") } } });
  for (let off = 0; off < speechPcm.length; off += CHUNK_BYTES) {
    sendPcm(speechPcm.subarray(off, off + CHUNK_BYTES));
    await new Promise((r) => setTimeout(r, CHUNK_MS)); // realtime, like a live mic
  }
  console.error(JSON.stringify({ msg: "speech fed", ms: Date.now() - started }));
  const silence = Buffer.alloc(CHUNK_BYTES);
  while (!upstreamClosed) {
    sendPcm(silence);
    await new Promise((r) => setTimeout(r, CHUNK_MS));
  }
})();

const started = Date.now();

const controller = new AbortController();
// Overall session budget well inside the 8-minute connection cap.
const abortTimer = setTimeout(() => {
  console.error(JSON.stringify({ msg: "session deadline, aborting", ms: Date.now() - started }));
  controller.abort();
}, 40_000);

const seen = new Map();
let audioOutBytes = 0;
let firstEventMs = null;

try {
  const res = await client.send(
    new InvokeModelWithBidirectionalStreamCommand({ modelId: MODEL, body: iterable }),
    { abortSignal: controller.signal },
  );
  console.error(JSON.stringify({ msg: "stream opened", model: MODEL, contentType: res.contentType, ms: Date.now() - started }));

  for await (const out of res.body) {
    const bytes = out?.chunk?.bytes;
    if (!bytes) continue;
    firstEventMs ??= Date.now() - started;
    const ev = JSON.parse(new TextDecoder().decode(bytes));
    const kind = Object.keys(ev.event ?? {})[0] ?? "unknown";
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
    if (kind === "textOutput") console.error("  text:", (ev.event.textOutput?.content ?? "").slice(0, 300));
    if (kind === "audioOutput") audioOutBytes += (ev.event.audioOutput?.content ?? "").length;
    if (kind === "completionEnd") {
      console.error(JSON.stringify({ msg: "completion complete", ms: Date.now() - started }));
      break;
    }
  }
} catch (err) {
  const aborted = controller.signal.aborted;
  console.log(JSON.stringify({
    msg: aborted ? "PROBE DEADLINE (stream ran to budget)" : "PROBE FAILED",
    error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    firstEventMs,
  }));
  if (!aborted) iterable.close();
  clearTimeout(abortTimer);
  process.exit(1);
}
iterable.close(); // promptEnd/sessionEnd already queued; stop the feeder loop
clearTimeout(abortTimer);

console.log(JSON.stringify({
  msg: "PROBE OK",
  model: MODEL,
  firstEventMs,
  totalMs: Date.now() - started,
  events: Object.fromEntries(seen),
  audioOutBytesBase64: audioOutBytes,
}));
// Graceful close per the guide: promptEnd then sessionEnd.
push({ event: { promptEnd: { promptName } } });
push({ event: { sessionEnd: {} } });
await new Promise((r) => setTimeout(r, 400));
iterable.close();
process.exit(0);

process.on("unhandledRejection", (e) => {
  console.error(JSON.stringify({ msg: "unhandled rejection (feed/abort teardown)", error: String(e) }));
});
