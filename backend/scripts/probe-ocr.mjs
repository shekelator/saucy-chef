#!/usr/bin/env node
/**
 * Turns a production failure (or any stored recipe) into a raw OCR reply:
 * reads the recipe's imageKeys from DynamoDB, downloads the images from S3,
 * applies the same sharp pipeline, calls Bedrock with the exact prompt, and
 * prints/saves the raw model reply — the text you fixture-test the parser
 * with (test/fixtures/*.txt). Run from backend/ after `npm run build`:
 *
 *   node scripts/probe-ocr.mjs <recipeId> <userId> [outPath]
 */
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PROMPT } from "../dist/lib/ocr.js";

const [recipeId, userId, outPath] = process.argv.slice(2);
if (!recipeId || !userId) {
  console.error("usage: probe-ocr.mjs <recipeId> <userId> [outPath]");
  process.exit(1);
}
const REGION = process.env.AWS_REGION || "us-east-1";
const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const table = process.env.TABLE_NAME;
if (!table) { console.error("set TABLE_NAME"); process.exit(1); }
const bucket = process.env.BUCKET_NAME;
if (!bucket) { console.error("set BUCKET_NAME"); process.exit(1); }

const item = JSON.parse(run(
  `aws dynamodb get-item --table-name ${table} --region ${REGION}` +
  ` --key '{"PK":{"S":"USER#${userId}"},"SK":{"S":"RECIPE#${recipeId}"}}' --output json`,
)).Item;
// undecorated CLI output is typed: lists look like {"L":[{"S": "..."}]}
const plainAttr = (v) =>
  Array.isArray(v) ? v.map(plainAttr)
  : v && typeof v === "object"
    ? (typeof v.S === "string" ? v.S
      : typeof v.N === "string" ? Number(v.N)
      : typeof v.M === "object" ? Object.fromEntries(Object.entries(v.M).map(([k, x]) => [k, plainAttr(x)]))
      : typeof v.L === "object" ? v.L.map(plainAttr)
      : typeof v.NULL === "object" ? null
      : v)
    : v;
const imageKeys = [].concat(plainAttr(item?.imageKeys ?? [])).map((v) =>
  typeof v === "string" ? v : v?.S ?? "");
console.log(`images (${imageKeys.length}):`, imageKeys.join(", "), `status=${item?.status?.S}`);


const s3 = new S3Client({ region: REGION });
const images = [];
for (let i = 0; i < imageKeys.length; i++) {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: imageKeys[i] }));
  const bytes = Buffer.from(await res.Body.transformToByteArray());
  const jpeg = await sharp(bytes, { failOn: "none" })
    .rotate()
    .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 88 })
    .toBuffer();
  images.push(jpeg);
  console.log(`  image ${i}: source ${bytes.length}B -> jpeg ${jpeg.length}B`);
}

const bedrock = new BedrockRuntimeClient({ region: REGION, retryMode: "adaptive" });
const res = await bedrock.send(new ConverseCommand({
  modelId: process.env.OCR_MODEL_ID || "qwen.qwen3-vl-235b-a22b",
  messages: [{
    role: "user",
    content: [
      ...images.map((bytes) => ({ image: { format: "jpeg", source: { bytes } } })),
      { text: PROMPT },
    ],
  }],
  inferenceConfig: { maxTokens: 8000 },
}));
const blocks = res.output?.message?.content ?? [];
const text = blocks.map((b) => b.text ?? "").join("");
console.log(`\nreply (${text.length} chars, stopReason=${res.stopReason}, tokens in=${res.usage?.inputTokens} out=${res.usage?.outputTokens}):\n`);
console.log(text);
if (outPath) {
  writeFileSync(outPath, text);
  console.log(`\nwritten to ${outPath}`);
}
