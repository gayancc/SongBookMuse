// Google Play needs a strictly higher versionCode for every upload. Tauri's default
// (major * 1000000 + minor * 1000 + patch) ignores the pre-release part, so every alpha of
// one version would share a code. This derives one that also orders the pre-release:
//
//   major * 10_000_000 + minor * 100_000 + patch * 1_000 + stage
//   stage: alpha N -> N (1..299), beta N -> 300 + N, rc N -> 600 + N, final release -> 999
//
// Usage: node scripts/android-version.mjs [version] [out.json]
// Writes a Tauri config fragment ({ bundle: { android: { versionCode } } }) for `--config`.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const stages = { alpha: 0, beta: 300, rc: 600 };

/** @param {string} version e.g. "0.2.0-alpha.5" @returns {number} */
export function androidVersionCode(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(?:\.(\d+))?)?$/.exec(version.trim());
  if (!match) throw new Error(`Unsupported version "${version}": expected 1.2.3 or 1.2.3-alpha|beta|rc[.N]`);
  const [, major, minor, patch, stage, number] = match;
  const [ma, mi, pa, n] = [major, minor, patch, number ?? "0"].map(Number);
  if (mi > 99 || pa > 99) throw new Error(`Minor and patch must be at most 99 (got ${version})`);
  if (stage && n > 299) throw new Error(`Pre-release number must be at most 299 (got ${version})`);
  const code = ma * 10_000_000 + mi * 100_000 + pa * 1_000 + (stage ? stages[stage] + n : 999);
  // Play's ceiling for versionCode.
  if (code > 2_100_000_000) throw new Error(`versionCode ${code} exceeds Google Play's limit`);
  return code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const conf = new URL("../src-tauri/tauri.conf.json", import.meta.url);
  const version = process.argv[2] || JSON.parse(readFileSync(conf, "utf8")).version;
  const out = process.argv[3] || "android.conf.json";
  const versionCode = androidVersionCode(version);
  writeFileSync(out, JSON.stringify({ version, bundle: { android: { versionCode } } }, null, 2) + "\n");
  console.log(`${version} -> versionCode ${versionCode} (${out})`);
}
