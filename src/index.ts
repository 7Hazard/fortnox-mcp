#!/usr/bin/env node
/**
 * Fortnox MCP Server
 *
 * An MCP server for integrating with the Fortnox Swedish accounting system.
 * Provides tools for managing invoices, customers, suppliers, accounts, and vouchers.
 *
 * Supports two modes:
 *
 * LOCAL MODE (default):
 *   Run with npx, users provide client credentials
 *   - FORTNOX_CLIENT_ID: Fortnox app client ID (can be embedded)
 *   - FORTNOX_CLIENT_SECRET: Fortnox app client secret (can be embedded)
 *   - FORTNOX_REFRESH_TOKEN: Optional OAuth2 refresh token seed
 *     (if missing, server performs one-time local browser OAuth bootstrap)
 *   - TRANSPORT: 'stdio' (default) or 'http'
 *   - PORT: HTTP server port (default: 3000)
 *
 * REMOTE MODE (AUTH_MODE=remote):
 *   Hosted server with OAuth flow
 *   - AUTH_MODE: Set to 'remote'
 *   - SERVER_URL: Public URL of the server
 *   - JWT_SECRET: Secret for signing JWT tokens
 *   - UPSTASH_REDIS_REST_URL: Redis URL for token storage
 *   - UPSTASH_REDIS_REST_TOKEN: Redis token
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";

import { loadConfig, validateEnvironment, logConfig } from "./config.js";
import { getStorageFromEnv } from "./auth/storage/index.js";
import { runRemoteServer } from "./server/remote.js";
import { ensureLocalAuth } from "./services/auth.js";
import { enableToolPolicy } from "./server/toolPolicy.js";
import { registerFortnoxTools } from "./server/tools.js";
import {
  enableLocalCompanyRouting,
  registerLocalCompanyTools,
} from "./tools/localCompanies.js";
import { listPersistedAccounts } from "./auth/fileTokenStore.js";

function createMcpServer(allowLocalFileUploads = false): McpServer {
  const server = new McpServer({
    name: "fortnox-mcp-server",
    version: "1.0.0",
  });

  const { canListLocalCompany } = enableToolPolicy(server);
  registerLocalCompanyTools(server, canListLocalCompany);
  enableLocalCompanyRouting(server);
  registerFortnoxTools(server, allowLocalFileUploads);

  return server;
}

async function runStdio(): Promise<void> {
  const server = createMcpServer(true);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function runLocalHTTP(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: Number.MAX_SAFE_INTEGER }));

  // Health check endpoint
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      server: "fortnox-mcp-server",
      mode: "local-http",
    });
  });

  // MCP endpoint
  app.post("/mcp", async (req, res) => {
    const server = createMcpServer();
    // Create new transport for each request (stateless)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => transport.close());

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  const port = parseInt(process.env.PORT || "3000", 10);
  app.listen(port, () => {
    console.error(`[FortnoxMCP] http://localhost:${port}/mcp`);
  });
}

async function main(): Promise<void> {
  try {
    const config = loadConfig();
    validateEnvironment(config);
    logConfig(config);

    if (config.authMode === "remote") {
      // Remote mode: OAuth with token storage
      const tokenStorage = getStorageFromEnv();
      await runRemoteServer({
        serverUrl: config.serverUrl!,
        jwtSecret: config.jwtSecret!,
        tokenStorage,
        port: config.port,
      });
    } else {
      if (config.transport === "http") {
        await runLocalHTTP();
      } else {
        await runStdio();
      }

      if (listPersistedAccounts().length === 0) {
        void ensureLocalAuth().catch((error) => {
          console.error("[FortnoxMCP] Authorization failed:", error);
        });
      }
    }
  } catch (error) {
    console.error("Server error:", error);
    process.exit(1);
  }
}

main();
