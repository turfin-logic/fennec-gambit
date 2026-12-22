import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const packageBin = resolve("node_modules/stockfish/bin");
const output = resolve("public/engine");
const engineFiles = [
  "stockfish-19-lite-single.js",
  "stockfish-19-lite-single.wasm"
];

mkdirSync(output, { recursive: true });
for (const file of engineFiles) {
  const source = resolve(packageBin, file);
  if (!existsSync(source)) {
    throw new Error(`Stockfish asset missing: ${source}. Reinstall dependencies.`);
  }
  cpSync(source, resolve(output, file));
}
console.log("Stockfish lite single-threaded WASM assets copied to public/engine.");