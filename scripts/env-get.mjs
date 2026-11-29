// Prints one value from .env (for shell substitution): npm run -s env:get P2P_DEV_API_KEY
import { readFileSync } from "node:fs";
const key = process.argv[2];
if (!key) { console.error("usage: npm run -s env:get <KEY>"); process.exit(2); }
let text;
try { text = readFileSync(new URL("../.env", import.meta.url), "utf8"); }
catch { console.error(".env not found - run `npm run setup` first"); process.exit(1); }
const line = text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
if (!line) { console.error(`${key} not set in .env`); process.exit(1); }
process.stdout.write(line.slice(key.length + 1).trim());
