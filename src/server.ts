import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { checkRobots, inspectPage, traceRedirects, type Net } from "./tools.ts";

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Run a check and turn its result, or its failure, into something the model can read. */
async function answer(work: () => Promise<unknown>): Promise<Result> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await work(), null, 2) }] };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `Could not complete the check: ${reason}` }], isError: true };
  }
}

const readOnly = { readOnlyHint: true, openWorldHint: true };
const url = z.string().describe("A full URL, including https://");

export function createServer(net: Net): McpServer {
  const server = new McpServer({ name: "seo-mcp", version: "0.1.0" });

  server.registerTool(
    "inspect_page",
    {
      title: "Inspect a page's SEO tags",
      description: "Fetch one web page and report its title, meta description, canonical link, robots meta tag, language, h1 headings, Open Graph tags and word count, with a list of problems found. Follows redirects.",
      inputSchema: { url },
      annotations: readOnly,
    },
    ({ url }) => answer(() => inspectPage(url, net)),
  );

  server.registerTool(
    "trace_redirects",
    {
      title: "Trace a URL's redirects",
      description: "Follow a URL hop by hop and report every redirect, its status code and the final destination. Flags chains, temporary redirects, https-to-http downgrades and loops.",
      inputSchema: { url },
      annotations: readOnly,
    },
    ({ url }) => answer(() => traceRedirects(url, net)),
  );

  server.registerTool(
    "check_robots",
    {
      title: "Check robots.txt for a URL",
      description: "Fetch the site's robots.txt and report whether each crawler may fetch the URL, and which line decided it. Follows RFC 9309. With no agents given, checks the main search and AI crawlers.",
      inputSchema: { url, agents: z.array(z.string()).optional().describe('Crawler names, such as "Googlebot" or "GPTBot"') },
      annotations: readOnly,
    },
    ({ url, agents }) => answer(() => checkRobots(url, agents ?? [], net)),
  );

  return server;
}
