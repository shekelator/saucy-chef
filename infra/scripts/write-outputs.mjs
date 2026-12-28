// Flattens the single-stack cdk-outputs.json (written by `cdk deploy
// --outputs-file`) into infra/outputs.json with the exact keys the SPA
// config generator expects.
import { readFileSync, writeFileSync, mkdirSync, writeFileSync as ws } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const STACK = "saucy-chef-mvp";
const here = dirname(fileURLToPath(import.meta.url));
const infraDir = join(here, "..");

const outputs = JSON.parse(readFileSync(join(infraDir, "cdk-outputs.json"), "utf8"))[STACK];
const flat = {
  apiUrl: outputs.apiUrl,
  userPoolId: outputs.userPoolId,
  userPoolWebClientId: outputs.userPoolWebClientId,
  webOrigin: outputs.webOrigin,
  bucket: outputs.bucket,
  tableName: outputs.tableName,
  voiceWsUrl: outputs.voiceWsUrl,
};
writeFileSync(join(infraDir, "outputs.json"), JSON.stringify(flat, null, 2) + "\n");

// Side file for the frontend deploy script (Amplify app id, not part of the
// outputs contract) alongside build artifacts.
mkdirSync(join(infraDir, "build"), { recursive: true });
ws(join(infraDir, "build", "amplify.json"), JSON.stringify({ appId: outputs.amplifyAppId }, null, 2) + "\n");
console.log("wrote infra/outputs.json + infra/build/amplify.json");
