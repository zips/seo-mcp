import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createServer } from "../src/server.ts";
import { checkRobots, inspectPage, isPrivateAddress, judgeRobots, readTags, traceRedirects, type Net } from "../src/tools.ts";

type Page = { status?: number; headers?: Record<string, string>; body?: string };

/** A pretend internet: a table of URLs and what they answer. */
function net(pages: Record<string, Page>, addresses: Record<string, string> = {}): Net & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url) => {
      asked.push(url);
      const page = pages[url];
      if (!page) return new Response("not found", { status: 404 });
      return new Response(page.body ?? "", { status: page.status ?? 200, headers: page.headers ?? { "content-type": "text/html" } });
    },
    lookup: async (host) => [addresses[host] ?? "93.184.216.34"],
  };
}

const GOOD = `<!doctype html><html lang="en"><head>
<title>Oak &amp; Ash  Furniture</title>
<meta name="description" content="Handmade tables.">
<meta property="og:title" content="Oak & Ash"><meta property="og:image" content="https://shop.test/a.jpg">
<link rel="canonical" href="/tables">
<script>var x = "<h1>not a heading</h1>";</script>
</head><body><h1>Tables <em>made</em> by hand</h1><p>Solid oak, built to last.</p></body></html>`;

test("reads the tags search engines use", () => {
  const tags = readTags(GOOD, "https://shop.test/tables");
  assert.equal(tags.title, "Oak & Ash Furniture");
  assert.equal(tags.description, "Handmade tables.");
  assert.equal(tags.canonical, "https://shop.test/tables");
  assert.equal(tags.lang, "en");
  assert.deepEqual(tags.h1, ["Tables made by hand"]);
  assert.equal(tags.openGraph["og:image"], "https://shop.test/a.jpg");
  assert.equal(tags.words, 9);
});

test("a healthy page has no issues", async () => {
  const report = await inspectPage("https://shop.test/tables", net({ "https://shop.test/tables": { body: GOOD } }));
  assert.deepEqual(report.issues, []);
  assert.equal(report.status, 200);
});

test("a thin page gets a list of what is missing", async () => {
  const body = `<html><head><title>${"x".repeat(70)}</title><meta name="robots" content="noindex"></head><body><h1>a</h1><h1>b</h1></body></html>`;
  const { issues } = await inspectPage("https://shop.test/", net({ "https://shop.test/": { body } }));
  const all = issues.join("\n");
  for (const expected of ["title is 70 characters", "no meta description", "2 <h1> headings", "noindex", "no canonical link", "no lang attribute", "og:title or og:image"]) {
    assert.ok(all.includes(expected), `missing "${expected}" in:\n${all}`);
  }
});

test("redirects are followed hop by hop and judged", async () => {
  const trace = await traceRedirects(
    "http://shop.test/old",
    net({
      "http://shop.test/old": { status: 301, headers: { location: "https://shop.test/old" } },
      "https://shop.test/old": { status: 302, headers: { location: "/new" } },
      "https://shop.test/new": { body: "ok" },
    }),
  );
  assert.deepEqual(trace.hops.map((h) => [h.status, h.url]), [[301, "http://shop.test/old"], [302, "https://shop.test/old"], [200, "https://shop.test/new"]]);
  assert.equal(trace.finalUrl, "https://shop.test/new");
  assert.equal(trace.redirects, 2);
  assert.equal(trace.issues.length, 2);
});

test("loops and https downgrades are caught", async () => {
  const loop = net({ "https://a.test/": { status: 301, headers: { location: "/b" } }, "https://a.test/b": { status: 301, headers: { location: "/" } } });
  await assert.rejects(traceRedirects("https://a.test/", loop), /redirect loop/);
  const down = net({ "https://a.test/": { status: 301, headers: { location: "http://a.test/x" } }, "http://a.test/x": {} });
  assert.match((await traceRedirects("https://a.test/", down)).issues.join(), /https to plain http/);
});

test("private and local addresses are refused, including through a redirect or a DNS name", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.ok(!isPrivateAddress(ip), ip);

  const direct = net({});
  await assert.rejects(traceRedirects("http://127.0.0.1:8080/admin", direct), /private or local/);
  await assert.rejects(traceRedirects("http://[::1]/", direct), /private or local/);
  await assert.rejects(traceRedirects("http://intranet.test/", net({}, { "intranet.test": "10.0.0.5" })), /private or local/);
  await assert.rejects(traceRedirects("file:///etc/passwd", direct), /only http and https/);
  assert.deepEqual(direct.asked, []);

  const hop = net({ "https://a.test/": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } } });
  await assert.rejects(traceRedirects("https://a.test/", hop), /private or local/);
  assert.deepEqual(hop.asked, ["https://a.test/"]);

  const allowed = { ...net({ "http://127.0.0.1/": { body: "dev" } }), allowPrivate: true };
  assert.equal((await traceRedirects("http://127.0.0.1/", allowed)).finalStatus, 200);
});

const ROBOTS = "User-agent: *\nDisallow: /private/\nAllow: /private/press/\nDisallow: /*.pdf$\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: Googlebot\nDisallow:\n";

test("robots.txt rules follow RFC 9309", () => {
  assert.deepEqual(judgeRobots(ROBOTS, "/private/notes", "Bingbot"), { agent: "Bingbot", allowed: false, rule: "Disallow: /private/", line: 2 });
  assert.equal(judgeRobots(ROBOTS, "/private/press/2026", "Bingbot").allowed, true);
  assert.equal(judgeRobots(ROBOTS, "/a/report.pdf", "Bingbot").allowed, false);
  assert.equal(judgeRobots(ROBOTS, "/a/report.pdf?x=1", "Bingbot").allowed, true);
  assert.equal(judgeRobots(ROBOTS, "/blog", "GPTBot").allowed, false);
  assert.equal(judgeRobots(ROBOTS, "/private/notes", "Googlebot/2.1").allowed, true);
  assert.equal(judgeRobots("User-agent: *\nDisallow: /p\nAllow: /p\n", "/p", "x").allowed, true);
  assert.equal(judgeRobots("User-agent: *\nDisallow: /a.b\n", "/aXb", "x").allowed, true);
});

test("check_robots fetches the site's robots.txt and handles a missing or broken one", async () => {
  const found = await checkRobots("https://shop.test/blog?page=2", ["GPTBot", "Bingbot"], net({ "https://shop.test/robots.txt": { body: ROBOTS } }));
  assert.equal(found.robotsUrl, "https://shop.test/robots.txt");
  assert.deepEqual(found.verdicts.map((v) => v.allowed), [false, true]);
  const missing = await checkRobots("https://shop.test/blog", [], net({}));
  assert.ok(missing.verdicts.length > 3 && missing.verdicts.every((v) => v.allowed));
  assert.match(missing.note ?? "", /answered 404/);
  assert.deepEqual((await inspectPage("https://shop.test/gone", net({}))).issues, ["the final page answers 404"]);
  const broken = await checkRobots("https://shop.test/blog", ["Googlebot"], net({ "https://shop.test/robots.txt": { status: 503 } }));
  assert.equal(broken.verdicts[0]?.allowed, false);
});

test("an MCP client can list the tools and call them", async () => {
  const pages = { "https://shop.test/tables": { body: GOOD } };
  const server = createServer(net(pages));
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["check_robots", "inspect_page", "trace_redirects"]);
  assert.ok(tools.every((t) => t.description && t.annotations?.readOnlyHint));

  const ok = (await client.callTool({ name: "inspect_page", arguments: { url: "https://shop.test/tables" } })) as { content: { text: string }[]; isError?: boolean };
  assert.equal(JSON.parse(ok.content[0]?.text ?? "{}").title, "Oak & Ash Furniture");

  const refused = (await client.callTool({ name: "trace_redirects", arguments: { url: "http://localhost:3000/" } })) as { content: { text: string }[]; isError?: boolean };
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]?.text ?? "", /private or local/);
  await client.close();
});
