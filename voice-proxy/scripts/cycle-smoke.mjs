// Repro harness for the "Second content must have SYSTEM role" loop:
// session 1 feeds audio, hangs up (like the SPA's Done), reconnects, feeds
// again — twice — and reports per-session server-side errors via notices.
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { WebSocket } from "ws";

const WS_URL = process.env.VOICE_WS_URL;
const outputs = JSON.parse(readFileSync(new URL("../../infra/outputs.json", import.meta.url), "utf8"));
const POOL = outputs.userPoolId;
const CLIENT = outputs.userPoolWebClientId;
const USER = `cyclesmoke-${Date.now()}@saucychef.invalid`;
const PASSWORD = `Cyc-${Date.now()}-x!`;

execSync(`aws cognito-idp admin-create-user --user-pool-id ${POOL} --username ${USER} --user-attributes Name=email_verified,Value=true --message-action SUPPRESS`, { stdio: "ignore" });
execSync(`aws cognito-idp admin-set-user-password --user-pool-id ${POOL} --username ${USER} --password '${PASSWORD}' --permanent`, { stdio: "ignore" });
const auth = JSON.parse(execSync(`aws cognito-idp admin-initiate-auth --user-pool-id ${POOL} --client-id ${CLIENT} --auth-flow ADMIN_NO_SRP_AUTH --auth-parameters USERNAME=${USER},PASSWORD='${PASSWORD}' --output json`).toString());
const TOKEN = auth.AuthenticationResult.AccessToken;
execSync(`aws cognito-idp admin-delete-user --user-pool-id ${POOL} --username ${USER}`, { stdio: "ignore" });

const pcm = readFileSync(process.env.WAV ?? "/tmp/probe-tts.wav").subarray(44);
const CHUNK = 3200;

function open() {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    ws.addEventListener("open", () => resolve(ws));
  });
}
function waitReady(ws) {
  return new Promise((resolve) => {
    const on = (e) => {
      try {
        if (JSON.parse(String(e.data)).type === "ready") {
          ws.removeEventListener("message", on);
          resolve();
        }
      } catch {}
    };
    ws.addEventListener("message", on);
  });
}
const feedFor = async (ws, seconds) => {
  const n = Math.min(pcm.length, seconds * 16000 * 2);
  for (let off = 0; off < n; off += CHUNK) {
    ws.send(JSON.stringify({ type: "speech", audio: pcm.subarray(off, off + CHUNK).toString("base64") }));
    await new Promise((r) => setTimeout(r, 100));
  }
};

for (const round of [1, 2, 3]) {
  const ws = await open();
  ws.send(JSON.stringify({ type: "auth", token: TOKEN }));
  await waitReady(ws);
  ws.send(JSON.stringify({ type: "start" }));
  await waitReady(ws);
  const onNotice = (e) => {
    try {
      const m = JSON.parse(String(e.data));
      if (m.type === "notice") console.log(`round ${round} notice:`, m.message);
      if (m.type === "transcript" && String(m.text).trim()) console.log(`round ${round} transcript:`, m.text.slice(0, 60));
    } catch {}
  };
  ws.addEventListener("message", onNotice);
  console.log(`round ${round}: feeding 3s`);
  await feedFor(ws, 3);
  await new Promise((r) => setTimeout(r, 2000));
  console.log(`round ${round}: hanging up`);
  ws.close(1000, "bye");
  await new Promise((r) => setTimeout(r, 1500));
}
console.log("cycle done");
process.exit(0);
