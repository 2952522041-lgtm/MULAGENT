import { startSimFlowDaemon } from "@simflow/daemon";

async function main(): Promise<void> {
  const daemon = await startSimFlowDaemon({ dataDir: process.env.SIMFLOW_DATA_DIR });
  const stop = () => {
    void daemon.close().finally(() => process.exit(0));
  };
  process.on("message", (message) => { if (message === "shutdown") stop(); });
  process.once("disconnect", stop);
  process.once("SIGTERM", stop);
  if (process.connected) process.send?.({ port: daemon.port, authToken: daemon.authToken });
  else stop();
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (process.connected) process.send?.({ error: message }, () => process.exit(1));
  else {
    console.error(message);
    process.exit(1);
  }
});
