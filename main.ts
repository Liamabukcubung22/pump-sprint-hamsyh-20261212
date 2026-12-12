// Pump.fun 6h paper sprint — entry point (Node 22, no dependencies).
// The harness runs `node /bot/main.ts`; the shim owns the wire.

import { runBot } from './vendor/makefun-bot.ts';
import { createPumpBot } from './strategy.ts';

const bot = createPumpBot();

await runBot({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
