#!/usr/bin/env node
/**
 * One-off backfill: assign `displayName` to every ready recipe (they existed
 * before the processor started assigning unique display names, so duplicates
 * in the current data get disambiguated by this run). Idempotent: rows that
 * already carry a displayName are skipped.
 */
import { execSync } from "node:child_process";

const REGION = "us-east-1";
const table = process.argv[2] ?? (() => {
  const out = JSON.parse(execSync(
    "aws cloudformation describe-stacks --stack-name saucy-chef-mvp --region us-east-1" +
      " --query 'Stacks[0].Outputs' --output json", { encoding: "utf8" }));
  for (const o of out) if (o.OutputKey === "tableName") return o.OutputValue;
})();

const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const res = JSON.parse(run(
  `aws dynamodb scan --table-name ${table} --region ${REGION}` +
  ` --filter-expression "begins_with(SK , :p) AND #st = :ready AND attribute_not_exists(deleted)"` +
  ` --projection-expression "PK,SK,#st,doc"` +
  ` --expression-attribute-names '{"#st":"status"}'` +
  ` --expression-attribute-values '{":p":{"S":"RECIPE#"},":ready":{"S":"ready"}}'`,
));

const users = new Map(); // PK -> list of {sk, title}
for (const item of res.Items ?? []) {
  if (item.status?.S !== "ready") continue;
  const pk = item.PK.S;
  const sk = item.SK.S;
  const title = item.doc?.M?.title?.S;
  if (typeof title !== "string" || title.trim() === "") continue;
  users.set(pk, [...(users.get(pk) ?? []), { sk, title }]);
}

let updated = 0;
for (const [pk, recipes] of users) {
  const used = new Set(); // names already assigned across this user's items
  for (const { sk, title } of recipes) {
    const existingCheck = run(`aws dynamodb get-item --table-name ${table} --region ${REGION}` +
      ` --key '{"PK":{"S":"${pk}"},"SK":{"S":"${sk}"}}' --query 'Item.displayName.S' --output text`);
    const existing = existingCheck.trim();
    if (existing !== "None" && existing !== "") {
      console.log(`skip (already named): ${sk} = ${existing}`);
      used.add(existing.toLowerCase());
      continue;
    }
    let name = title;
    if ([...used, title.toLowerCase()].filter((x) => x === title.toLowerCase()).length > 1 ||
        [...used].includes(title.toLowerCase())) {
      let n = 2;
      while (used.has(`${title} (${n})`.toLowerCase())) n++;
      name = `${title} (${n})`;
    }
    run(`aws dynamodb update-item --table-name ${table} --region ${REGION} --key '{"PK":{"S":"${pk}"},"SK":{"S":"${sk}"}}'` +
      ` --update-expression "SET #dn = :name" --expression-attribute-names '{"#dn":"displayName"}'` +
      ` --expression-attribute-values '{":name":{"S":"${name.replace(/'/g, "''").replace(/"/g, '\\"')}"}}'`);
    used.add(name.toLowerCase());
    updated++;
    console.log(`named: ${sk} -> "${name}"`);
  }
}
console.log(`\ndone: ${updated} recipe(s) named`);
