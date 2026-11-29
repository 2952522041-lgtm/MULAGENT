import { startSimFlowDaemon } from "./server.js";
import { agentCliConfigPath } from "./agent-registry.js";
import { discoverAgentClis } from "@simflow/adapters";
import { homedir } from "node:os";
import { join } from "node:path";

const dataDir = process.env.SIMFLOW_DATA_DIR || join(homedir(), ".simflow");
if (process.argv.includes("--list-agent-clis")) {
  const { agents, ...scan } = discoverAgentClis(agentCliConfigPath(dataDir));
  console.log(JSON.stringify({ ...scan, agents: agents.map(({ invocation: _, acp: _acp, ...agent }) => agent) }, null, 2));
} else {
  const port = process.env.SIMFLOW_PORT ? Number(process.env.SIMFLOW_PORT) : 47890;
  const handle = await startSimFlowDaemon({ port, dataDir });
  console.log(JSON.stringify({ ready: true, port: handle.port }));

  process.on("SIGINT", async () => {
    await handle.close();
    process.exit(0);
  });
}
