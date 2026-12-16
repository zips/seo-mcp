# seo-mcp

[![CI](https://github.com/zips/seo-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/zips/seo-mcp/actions/workflows/ci.yml)

An MCP server that lets AI agents check a web page the way an SEO would: read its tags, follow its redirects and test its robots.txt.

Ask an assistant "why isn't this page showing up in search?" and it will guess from the HTML it happens to see. With this server connected it can look: it gets the real status codes, the redirect chain, the canonical link, the `noindex` flag and the robots.txt line that blocks a crawler, as structured data with a plain list of problems.

Works with any client that speaks the [Model Context Protocol](https://modelcontextprotocol.io): Claude Code, Claude Desktop, Cursor, VS Code and others.

## Tools

| Tool | What it returns |
| --- | --- |
| `inspect_page` | Title, meta description, canonical link, robots meta tag, language, `h1` headings, Open Graph tags and word count for one URL, plus a list of issues (missing or overlong tags, `noindex`, canonical pointing elsewhere, error status) |
| `trace_redirects` | Every hop from a URL to its final destination with status codes. Flags chains, temporary redirects, https-to-http downgrades and loops |
| `check_robots` | Whether each crawler may fetch a URL under the site's robots.txt, and which line decided it. Defaults to the main search and AI crawlers (Googlebot, Bingbot, GPTBot, ClaudeBot and others); follows [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309) |

All three only read. None of them changes anything.

## What the agent gets back

`inspect_page` on a pricing page that someone left out of search by mistake:

```json
{
  "requestedUrl": "http://example.com/pricing",
  "finalUrl": "https://example.com/pricing",
  "status": 200,
  "redirects": 1,
  "title": "Pricing",
  "description": null,
  "canonical": "https://example.com/plans",
  "robotsMeta": "noindex",
  "h1": ["Pricing"],
  "issues": [
    "no meta description",
    "the page is marked noindex, so search engines will leave it out",
    "the canonical link points to a different URL: https://example.com/plans",
    "the <html> tag has no lang attribute",
    "og:title or og:image is missing, so shared links will have a poor preview"
  ]
}
```

(Shortened: the full result also has the lengths, language, Open Graph tags and word count.)

## Install

Needs Node.js 22.18 or newer.

Claude Code:

```bash
claude mcp add --transport stdio seo -- npx -y github:zips/seo-mcp
```

Any client that uses a JSON config file (Claude Desktop, Cursor and others):

```json
{
  "mcpServers": {
    "seo": {
      "command": "npx",
      "args": ["-y", "github:zips/seo-mcp"]
    }
  }
}
```

Then ask things like:

- "Inspect https://example.com/pricing and tell me what to fix first."
- "Where does http://example.com/old-page end up, and is the chain clean?"
- "Can GPTBot and Googlebot crawl https://example.com/blog/?"

## Safety

An agent can be steered by text it reads on a web page, so a tool that fetches URLs must not become a way into your own network. This server:

- fetches only `http` and `https` URLs;
- refuses localhost and private, link-local and cloud-metadata addresses, checking the DNS answer and every redirect hop, not only the URL it was given;
- never follows redirects automatically: each hop is checked first;
- stops after 10 redirects, 10 seconds per request and 2 MB of page.

To test a site on your own machine, set `SEO_MCP_ALLOW_PRIVATE=1` in the server's environment. Leave it off otherwise.

## Limits

- It reads the HTML the server sends. Pages that build their content with JavaScript will look empty.
- One page per call. It is not a crawler; for a whole-site audit see [sitecheck](https://github.com/zips/sitecheck).
- Tags are read with pattern matching, not a full HTML parser, so very unusual markup can be misread.
- The length limits for titles and descriptions are rules of thumb, not something search engines publish.
- It identifies itself as `seo-mcp`. Sites that block unknown clients will answer 403.
- Built on the official TypeScript SDK, which speaks protocol version 2025-11-25.

## Develop

```bash
npm install
npm run typecheck
npm test
```

The checks live in `src/tools.ts` and take their network access as an argument, so the tests run against a pretend internet and need no connection. One test drives the server through a real MCP client.

MIT licensed.
