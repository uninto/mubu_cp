#!/usr/bin/env node
/**
 * mubu_cp - MCP server for Mubu (幕布) outline notes
 *
 * Uses Mubu's internal API (api2.mubu.com) with JWT token auth.
 * Token comes from env MUBU_JWT_TOKEN (browser localStorage `Jwt-Token` on mubu.com).
 * Runs directly on Node's native TypeScript support, no build step.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { INSTRUCTIONS, registerTools } from "./src/tools.ts";

serveStdio(() => {
  const server = new McpServer({ name: "mubu_cp", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  registerTools(server);
  return server;
});
