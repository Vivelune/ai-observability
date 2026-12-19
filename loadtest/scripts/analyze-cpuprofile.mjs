// Summarizes where a Node CPU profile spent its time.
//   node --cpu-prof --cpu-prof-dir=/tmp/prof apps/ingest/dist/main.js     (run it, load it, stop it with Ctrl+C)
//   node loadtest/scripts/analyze-cpuprofile.mjs /tmp/prof
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const target = process.argv[2];
if (!target) {
  console.error("Usage: node loadtest/scripts/analyze-cpuprofile.mjs <profile file or folder>");
  process.exit(1);
}
const file = statSync(target).isDirectory()
  ? join(
      target,
      readdirSync(target)
        .filter((name) => name.endsWith(".cpuprofile"))
        .sort()
        .pop(),
    )
  : target;

const profile = JSON.parse(readFileSync(file, "utf8"));
const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
const self = new Map();
for (let i = 0; i < profile.samples.length; i++) {
  const { callFrame } = nodes.get(profile.samples[i]);
  const place = callFrame.url
    .replace(/^.*\.pnpm\//, "")
    .replace(/^.*node_modules\//, "")
    .replace(/^file:\/\/.*?(apps|packages)\//, "$1/");
  const key = `${callFrame.functionName || "(anonymous)"}  [${place.split("/").slice(-3).join("/")}:${callFrame.lineNumber + 1}]`;
  self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[i] ?? 0));
}

const total = [...self.values()].reduce((a, b) => a + b, 0);
const areaOf = (key) =>
  /\(idle\)/.test(key)
    ? "idle"
    : /\(garbage collector\)/.test(key)
      ? "garbage collection"
      : /zod/.test(key)
        ? "zod validation"
        : /body-parser|raw-body|iconv|express|router|qs\/|http-errors|type-is/.test(key)
          ? "http and body parsing"
          : /apps\/ingest\/|dist\//.test(key)
            ? "our code"
            : /@nestjs/.test(key)
              ? "nestjs"
              : /\(program\)/.test(key)
                ? "native (program)"
                : "node internals and other";

const areas = new Map();
for (const [key, value] of self) areas.set(areaOf(key), (areas.get(areaOf(key)) ?? 0) + value);
const busy = total - (areas.get("idle") ?? 0);

console.log(`profile: ${file}`);
console.log(
  `sampled ${(total / 1000).toFixed(0)} ms, of which ${(busy / 1000).toFixed(0)} ms busy (${((100 * busy) / total).toFixed(0)}%)`,
);
console.log("\nshare of BUSY time by area");
for (const [area, value] of [...areas].filter(([a]) => a !== "idle").sort((a, b) => b[1] - a[1])) {
  console.log(`${((100 * value) / busy).toFixed(1).padStart(6)}%  ${area}`);
}
console.log("\ntop 12 functions by self time (share of busy time)");
for (const [key, value] of [...self]
  .filter(([k]) => !/\(idle\)/.test(k))
  .sort((a, b) => b[1] - a[1])
  .slice(0, 12)) {
  console.log(`${((100 * value) / busy).toFixed(1).padStart(6)}%  ${key}`);
}
