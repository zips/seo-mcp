#!/usr/bin/env node
// Starts the server on standard input and output, which is how MCP clients launch local servers.
import { lookup } from "node:dns/promises";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer } from "./server.ts";

const server = createServer({
  fetch: (url, init) => fetch(url, init),
  lookup: async (host) => (await lookup(host, { all: true })).map((entry) => entry.address),
  allowPrivate: process.env.SEO_MCP_ALLOW_PRIVATE === "1",
});

await server.connect(new StdioServerTransport());
