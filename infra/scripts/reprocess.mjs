#!/usr/bin/env node
/**
 * Re-run OCR for a failed (or stuck pending) recipe: resets the row to
 * version 0 / status pending, async-invokes the processor Lambda, polls to
 * done, prints the outcome. Safe to re-run.
 *
 *   node scripts/reprocess.mjs <recipeId> <userId>
 *
 * userId is the Cognito sub owning the recipe (see the row's PK).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const [recipeIdArg, userIdArg] = process.argv.slice(2);
if (!recipeIdArg || !userIdArg) {
  console.error("usage: reprocess.mjs <recipeId> <userId>");
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, "..", "outputs.json"), "utf8"));
const REGION = "us-east-1";
const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const fnName = JSON.parse(run(
  `aws lambda list-functions --query 'Functions[].FunctionName' --output json`,
)).filter((n) => n.startsWith("saucy-chef-mvp-Processor"))[0];

const keyJson = JSON.stringify({
  PK: { S: `USER#${userIdArg}` },
  SK: { S: `RECIPE#${recipeIdArg}` },
});
// fetch the recipe's own imageKeys — the processor event needs them whole
const row = JSON.parse(run(
  `aws dynamodb get-item --table-name ${cfg.tableName} --region ${REGION} --key '${keyJson}' --output json`,
)).Item;
const imageKeys = [row?.imageKeys?.L ?? []]
  .flat()
  .map((v) => v?.S ?? "")
  .filter(Boolean);
if (imageKeys.length === 0) {
  console.error("recipe row has no imageKeys — cannot reprocess");
  process.exit(1);
}
run(`aws dynamodb update-item --table-name ${cfg.tableName} --region ${REGION} --key '${keyJson}'` +
  ` --update-expression "SET #st = :pend, #ua = :now REMOVE #sm" --condition-expression "attribute_exists(PK)"` +
  ` --expression-attribute-names '{"#st":"status","#ua":"updatedAt","#sm":"statusMessage"}'` +
  ` --expression-attribute-values '{":pend":{"S":"pending"},":now":{"S":"${new Date().toISOString()}"}}'`);
console.log(`reset ${recipeIdArg} -> pending`);

const payloadPath = join(here, "..", "build", "reprocess-payload.json");
writeFileSync(payloadPath, JSON.stringify({ userId: userIdArg, recipeId: recipeIdArg, imageKeys }));
run(`aws lambda invoke --function-name ${fnName} --region ${REGION} --invocation-type Event` +
  ` --cli-binary-format raw-in-base64-out --payload fileb://${payloadPath} /dev/null`);
console.log(`processor invoked (${fnName} event invoke); polling...`);

const deadline = Date.now() + 300_000;
for (;;) {
  await new Promise((r) => setTimeout(r, 5000));
  const item = JSON.parse(run(
    `aws dynamodb get-item --table-name ${cfg.tableName} --region ${REGION} --key '${keyJson}' --output json`,
  )).Item;
  const status = item?.status?.S;
  if (status === "ready" || status === "failed") {
    const title = item?.doc?.M?.title?.S ?? "(no doc)";
    const ings = item?.doc?.M?.ingredients?.L?.length ?? 0;
    console.log(`RESULT: status=${status}${status === "ready" ? ` title="${title}" ingredients=${ings}` : ` message=${item?.statusMessage?.S}`}`);
    process.exit(status === "ready" ? 0 : 1);
  }
  if (Date.now() > deadline) {
    console.error(`timeout: still ${status}`);
    process.exit(2);
  }
}
