#!/usr/bin/env node
import { GoogleAuthProvider } from "./auth.mjs";
import { GscClient } from "./client.mjs";
import { createMcpServer } from "./mcp.mjs";
import { callTool, getToolList } from "./tools.mjs";

const authProvider = new GoogleAuthProvider();
const client = new GscClient({ authProvider });

const server = createMcpServer({
  name: "google-search-console",
  version: "1.0.0",
  tools: getToolList(),
  onCallTool: (name, args) => callTool(name, args, client),
});

const handle = server.start(process.stdin, process.stdout);

const shutdown = () => {
  handle.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
