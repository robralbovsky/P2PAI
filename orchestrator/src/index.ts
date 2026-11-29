import { config } from "./config";
import { startOrchestrator } from "./app";
import { log } from "./log";

process.on("unhandledRejection", (err) => log.error("unhandled rejection", { err: err instanceof Error ? err.stack : String(err) }));

const app = await startOrchestrator(config);

// systemd sends SIGTERM on stop/restart (Ctrl-C sends SIGINT). A second signal forces exit.
let signals = 0;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (++signals > 1) {
      log.warn(`received ${sig} again, exiting immediately`);
      process.exit(1);
    }
    log.info(`received ${sig}, shutting down gracefully`);
    setTimeout(() => {
      log.error("shutdown timed out, forcing exit");
      process.exit(1);
    }, config.shutdownGraceMs + 5_000).unref();
    app.stop().then(
      () => process.exit(0),
      (err) => {
        log.error("shutdown failed", { err: err instanceof Error ? err.stack : String(err) });
        process.exit(1);
      },
    );
  });
}
