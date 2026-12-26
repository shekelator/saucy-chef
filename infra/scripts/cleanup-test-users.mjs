#!/usr/bin/env node
/**
 * Lists (and with --delete removes) the throwaway Cognito users created by
 * the test/smoke scripts. They are identifiable by their email domain —
 * every scripted user signs up as <prefix>@saucychef.invalid, real users
 * use their own addresses.
 *
 *   node scripts/cleanup-test-users.mjs            # list
 *   node scripts/cleanup-test-users.mjs --delete   # delete them
 */
import { execSync } from "node:child_process";
import { join, dirname } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cfg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "outputs.json"), "utf8"));
const REGION = "us-east-1";
const DELETE = process.argv.includes("--delete");
const TEST_DOMAIN = "@saucychef.invalid";

const raw = execSync(
  `aws cognito-idp list-users --user-pool-id ${cfg.userPoolId} --region ${REGION}` +
    ` --output json --query "Users[].{u:Username, e: Attributes[?Name=='email'].Value|join('', @)}"`,
  { encoding: "utf8" },
);
const users = JSON.parse(raw).filter((u) => (u.e ?? "").endsWith(TEST_DOMAIN));

console.log(`${users.length} test user(s) (@saucychef.invalid):`);
for (const u of users.sort((a, b) => a.e.localeCompare(b.e))) console.log(" ", u.e, u.u);

if (DELETE) {
  for (const u of users) {
    execSync(`aws cognito-idp admin-delete-user --user-pool-id ${cfg.userPoolId}` +
      ` --region ${REGION} --username ${u.u}`);
    console.log("deleted", u.u);
  }
  console.log(`\n${users.length} test user(s) deleted.`);
} else {
  console.log("\n(dry run — pass --delete to remove them)");
}
