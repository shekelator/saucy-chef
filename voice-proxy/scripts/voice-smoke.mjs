#!/usr/bin/env node
/**
 * Deploy-gate for the full-voice track (voice step 5). Runs against the
 * deployed voice-proxy:
 *
 *  1. bad token → the proxy must close with 1008 (unauthorized),
 *  2. real token (Cognito admin auth on a fresh throwaway user) → auth
 *     frame accepted, `ready`, then a real Nova session opens and speech
 *     (optional --wav 16k pcm16 mono path, e.g. backend `say` output) is
 *     answered with transcript / reply(audio) events.
 *
 * Usage (from voice-proxy/):
 *   node scripts/voice-smoke.mjs [--wav /tmp/probe-tts.wav] [--skip-audio]
 * Reads infra/outputs.json (voiceWsUrl) + AWS CLI for Cognito admin auth.
 * Cost: no-Bedrock for the auth check; one ~6-10 s Nova session with --wav.
 */
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const wavIdx = args.indexOf("--wav");
const WAV = wavIdx >= 0 ? args[wavIdx + 1] : undefined;
const SKIP_AUDIO = flag("skip-audio") || !WAV;

const outputs = JSON.parse(readFileSync(join(repoRoot, "infra", "outputs.json"), "utf8"));
const WS_URL = process.env.VOICE_WS_URL || outputs.voiceWsUrl;
if (!WS_URL) {
  console.error(JSON.stringify({ msg: "voice-smoke FAIL", reason: "no voiceWsUrl in infra/outputs.json (voice stack piece not deployed)" }));
  process.exit(1);
}
const POOL = outputs.userPoolId;
const CLIENT = outputs.userPoolWebClientId;

const USER = `voicesmoke-${Date.now()}@saucychef.invalid`;
const PASSWORD = `Vsm-${Date.now()}-x!`;
const cleanups = [];
process.on("exit", () => {
  for (const fn of cleanups) {
    try {
      fn();
    } catch {
      /* best effort */
    }
  }
});

console.log(JSON.stringify({ msg: "creating throwaway voice-smoke user", user: USER }));
execSync(`aws cognito-idp admin-create-user --user-pool-id ${POOL} --username ${USER} --user-attributes Name=email_verified,Value=true --message-action SUPPRESS`, { stdio: "ignore" });
execSync(`aws cognito-idp admin-set-user-password --user-pool-id ${POOL} --username ${USER} --password '${PASSWORD}' --permanent`, { stdio: "ignore" });
cleanups.push(() => execSync(`aws cognito-idp admin-delete-user --user-pool-id ${POOL} --username ${USER}`, { stdio: "ignore" }));
const auth = JSON.parse(execSync(`aws cognito-idp admin-initiate-auth --user-pool-id ${POOL} --client-id ${CLIENT} --auth-flow ADMIN_NO_SRP_AUTH --auth-parameters USERNAME=${USER},PASSWORD='${PASSWORD}' --output json`).toString());
const TOKEN = auth.AuthenticationResult.AccessToken;
const BAD = TOKEN.slice(0, 24) + "tampered";

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener("open", () => resolve(ws));
    ws.addEventListener("error", (e) => reject(new Error("websocket error")));
  });
}

function waitFor(ws, types, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMsg);
      reject(new Error(`timeout waiting for ${types.join("|")}`));
    }, timeoutMs);
    function onMsg(event) {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (types.includes(msg.type) || types.includes("*")) {
        clearTimeout(timer);
        ws.removeEventListener("message", onMsg);
        resolve(msg);
      }
    }
    ws.addEventListener("message", onMsg);
  });
}

// ---- 1. bad token must be rejected ----------------------------------------
{
  const ws = await connect(WS_URL);
  ws.send(JSON.stringify({ type: "auth", token: BAD }));
  const closed = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    ws.addEventListener("close", (event) => {
      clearTimeout(timer);
      resolve(event.code === 1008);
    });
    ws.addEventListener("message", (event) => {
      const m = JSON.parse(String(event.data));
      if (m.type === "notice" && /expired/i.test(m.message)) {
        clearTimeout(timer);
        resolve(true); // server may notice before close races this gate
      }
    });
  });
  if (!closed) {
    console.error(JSON.stringify({ msg: "voice-smoke FAIL", step: "bad-token", reason: "expected 1008 close" }));
    process.exit(1);
  }
  console.log(JSON.stringify({ msg: "bad-token rejected (1008) OK" }));
}

// ---- 2. real session ------------------------------------------------------
{
  const ws = await connect(WS_URL);
  ws.send(JSON.stringify({ type: "auth", token: TOKEN }));
  const ready = await waitFor(ws, ["ready"], 10_000);
  console.log(JSON.stringify({ msg: "auth OK", ready }));

  ws.send(JSON.stringify({ type: "start" }));
  await waitFor(ws, ["ready"], 10_000); // start echoes ready again
  console.log(JSON.stringify({ msg: "seeded connection state OK" }));

  if (SKIP_AUDIO) {
    ws.close(1000, "done");
    console.log(JSON.stringify({ msg: "VOICE SMOKE PASS (auth-only; pass --wav /path/to/16k.wav for the audio round trip)" }));
    process.exit(0);
  }

  const pcm = readFileSync(WAV).subarray(44);
  const CHUNK = 16000 * 2 * 0.1; // 100 ms
  let transcripts = 0;
  let audioChunks = 0;
  let seenAny = 0;
  // ws-package listener: .addEventListener gives (event.data, like DOM);
  // .on("message", (data, isBinary)) does NOT — mixing the two cost a
  // whole debugging cycle (frames looked like "undefined" client-side).
  ws.addEventListener("message", (event) => {
    let m;
    try {
      m = JSON.parse(String(event.data));
    } catch {
      if (seenAny < 3) { console.log(JSON.stringify({ msg: "non-json frame", preview: String(event.data).slice(0, 80) })); seenAny++; }
      return;
    }
    if (seenAny < 8) { console.log(JSON.stringify({ msg: "frame", type: m.type, keys: Object.keys(m).join(",") })); seenAny++; }
    if (m.type === "transcript" && String(m.text ?? "").trim() !== "") {
      transcripts += 1;
      console.log(JSON.stringify({ msg: "transcript seen", text: String(m.text).slice(0, 120) }));
    }
    if (m.type === "reply" && typeof m.audio === "string") {
      audioChunks += 1;
    }
    if (m.type === "notice") {
      console.log(JSON.stringify({ msg: "proxy notice", message: String(m.message).slice(0, 120) }));
    }
  });

  // Feed speech at realtime pace, then keep idle silence flowing like a live
  // mic (the 55 s silent-gap cap); exit on the first assistant audio.
  void (async () => {
    for (let off = 0; off < pcm.length; off += CHUNK) {
      ws.send(JSON.stringify({ type: "speech", audio: pcm.subarray(off, off + CHUNK).toString("base64") }));
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(JSON.stringify({ msg: "speech fed" }));
    const silence = Buffer.alloc(CHUNK);
    while (true) {
      ws.send(JSON.stringify({ type: "speech", audio: silence.toString("base64") }));
      await new Promise((r) => setTimeout(r, 100));
    }
  })();

  const deadline = Date.now() + 50_000;
  for (;;) {
    if (audioChunks > 0) {
      console.log(JSON.stringify({ msg: "VOICE SMOKE PASS (full audio round trip)", transcripts, audioChunks }));
      ws.close(1000, "done");
      process.exit(0);
    }
    if (Date.now() > deadline) {
      console.error(JSON.stringify({ msg: "voice-smoke FAIL", step: "audio", transcripts, audioChunks }));
      ws.close(1013, "timeout");
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
