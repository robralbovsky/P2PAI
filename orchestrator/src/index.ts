import { config } from "./config";
import { startOrchestrator } from "./app";
import { log } from "./log";

process.on("unhandledRejection", (err) => log.error("unhandled rejection", { err: err instanceof Error ? err.stack : String(err) }));

const app = await startOrchestrator(config);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    log.info(`received ${sig}, shutting down`);
    setTimeout(() => process.exit(1), 10_000).unref();
    await app.stop();
    process.exit(0);
  });
}
