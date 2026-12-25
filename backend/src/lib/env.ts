/** Env helpers, read lazily so tests can set process.env per test. */

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env var ${name}`);
  return v;
}

export function optionalEnv(name: string): string | undefined {
  return process.env[name];
}
