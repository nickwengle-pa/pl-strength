// The season engine (src/lib/season.ts) is TypeScript that imports only
// firebase/firestore. Strip the types and put the result next to the tests, so
// it loads the same Firebase copy the tests use. Uses the TypeScript compiler
// from the app's own node_modules (plain JavaScript, works on any machine).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export async function loadSeasonEngine() {
  const ts = createRequire(resolve(here, "../package.json"))("typescript");
  const source = readFileSync(resolve(here, "../src/lib/season.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const outDir = resolve(here, ".build");
  mkdirSync(outDir, { recursive: true });
  const outFile = resolve(outDir, "season.mjs");
  writeFileSync(outFile, outputText);
  return import(pathToFileURL(outFile).href);
}
