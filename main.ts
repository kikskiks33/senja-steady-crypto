// Sandbox entrypoint: the live bot runs on my own machine (node/bot.mjs),
// this part only hands make.fun the bind receipt. No network, no secrets.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
