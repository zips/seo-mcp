/**
 * The checks behind the MCP tools. Network access is passed in, so every
 * function here can be tested without touching the internet.
 */

export type Fetch = (url: string, init: { redirect: "manual"; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;
export type Lookup = (host: string) => Promise<string[]>;

export interface Net {
  fetch: Fetch;
  lookup: Lookup;
  /** Allow localhost and private network addresses. Off by default. */
  allowPrivate?: boolean;
}

const USER_AGENT = "seo-mcp/0.1 (+https://github.com/zips/seo-mcp)";
const TIMEOUT_MS = 10_000;
const MAX_BODY = 2_000_000;
const MAX_HOPS = 10;

/** Is this IP address on a loopback, link-local or private network? */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const v4 = mapped ? mapped[1] : ip;
  const parts = v4?.split(".").map(Number) ?? [];
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a = 0, b = 0] = parts;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ip.toLowerCase();
  return v6 === "::1" || v6 === "::" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

/**
 * An agent may be steered by text it reads on a web page, so this server must
 * not become a way to reach machines on the user's own network.
 */
async function assertAllowed(url: URL, net: Net): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`only http and https URLs are supported, not ${url.protocol}`);
  if (net.allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const local = /(^|\.)localhost$/i.test(host);
  const addresses = local ? [] : /^[\d.]+$|:/.test(host) ? [host] : await net.lookup(host);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new Error(`${url.hostname} is a private or local address, which this server does not fetch`);
}

async function get(url: URL, net: Net): Promise<Response> {
  await assertAllowed(url, net);
  return net.fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "user-agent": USER_AGENT, accept: "text/html,*/*;q=0.8" } });
}

function parseUrl(input: string): URL {
  try {
    return new URL(input);
  } catch {
    throw new Error(`"${input}" is not a full URL; include https://`);
  }
}

async function body(response: Response): Promise<string> {
  const text = await response.text();
  return text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text;
}

// Redirects

export interface Hop {
  url: string;
  status: number;
  location?: string;
}

export interface Trace {
  hops: Hop[];
  finalUrl: string;
  finalStatus: number;
  redirects: number;
  issues: string[];
}

interface Followed extends Trace {
  response: Response;
}

async function follow(input: string, net: Net): Promise<Followed> {
  const hops: Hop[] = [];
  const issues: string[] = [];
  const seen = new Set<string>();
  let url = parseUrl(input);
  for (;;) {
    seen.add(url.href);
    const response = await get(url, net);
    const location = response.headers.get("location");
    const redirecting = response.status >= 300 && response.status < 400 && location !== null;
    hops.push({ url: url.href, status: response.status, ...(redirecting ? { location } : {}) });
    if (!redirecting) {
      const redirects = hops.length - 1;
      if (redirects > 1) issues.push(`${redirects} redirects in a row; link straight to the final URL`);
      if (hops.slice(0, -1).some((h) => h.status === 302 || h.status === 307)) issues.push("a temporary redirect (302 or 307) is used; use 301 or 308 if the move is permanent");
      if (response.status >= 400) issues.push(`the final page answers ${response.status}`);
      return { hops, finalUrl: url.href, finalStatus: response.status, redirects, issues, response };
    }
    await response.body?.cancel();
    const next = new URL(location, url);
    if (url.protocol === "https:" && next.protocol === "http:") issues.push(`${url.href} redirects from https to plain http`);
    if (seen.has(next.href)) throw new Error(`redirect loop: ${next.href} was already visited`);
    if (hops.length >= MAX_HOPS) throw new Error(`gave up after ${MAX_HOPS} redirects`);
    url = next;
  }
}

export async function traceRedirects(input: string, net: Net): Promise<Trace> {
  const { response, ...trace } = await follow(input, net);
  await response.body?.cancel();
  return trace;
}

// Page tags

export interface PageReport {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  redirects: number;
  title: string | null;
  titleLength: number;
  description: string | null;
  descriptionLength: number;
  canonical: string | null;
  robotsMeta: string | null;
  lang: string | null;
  h1: string[];
  openGraph: Record<string, string>;
  words: number;
  issues: string[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole);
}

const clean = (text: string): string => decode(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    out[(m[1] ?? "").toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

/** Read the tags search engines and link previews use. Works on text, so it is forgiving of broken HTML. */
export function readTags(html: string, pageUrl: string): Omit<PageReport, "requestedUrl" | "finalUrl" | "status" | "redirects" | "issues"> {
  const visible = html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? clean(titleMatch[1] ?? "") : null;
  const meta: Record<string, string> = {};
  const openGraph: Record<string, string> = {};
  for (const m of visible.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(m[0]);
    const key = (a.name ?? a.property ?? "").toLowerCase();
    if (!key || a.content === undefined) continue;
    if (key.startsWith("og:")) openGraph[key] ??= a.content;
    else meta[key] ??= a.content;
  }
  let canonical: string | null = null;
  for (const m of visible.matchAll(/<link\b[^>]*>/gi)) {
    const a = attributes(m[0]);
    if (a.rel?.toLowerCase().split(/\s+/).includes("canonical") && a.href) {
      canonical = URL.canParse(a.href, pageUrl) ? new URL(a.href, pageUrl).href : a.href;
      break;
    }
  }
  const htmlTag = /<html\b[^>]*>/i.exec(html);
  const description = meta.description?.trim() || null;
  const text = clean(visible.replace(/<head\b[\s\S]*?<\/head>/i, " "));
  return {
    title: title || null,
    titleLength: title?.length ?? 0,
    description,
    descriptionLength: description?.length ?? 0,
    canonical,
    robotsMeta: meta.robots ?? null,
    lang: (htmlTag && attributes(htmlTag[0]).lang) || null,
    h1: [...visible.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => clean(m[1] ?? "")),
    openGraph,
    words: text ? text.split(" ").length : 0,
  };
}

export async function inspectPage(input: string, net: Net): Promise<PageReport> {
  const { response, ...trace } = await follow(input, net);
  const tags = readTags(await body(response), trace.finalUrl);
  const issues = [...trace.issues];
  // An error page has nothing worth checking beyond the error itself.
  if (trace.finalStatus >= 400) return { requestedUrl: input, finalUrl: trace.finalUrl, status: trace.finalStatus, redirects: trace.redirects, ...tags, issues };
  const type = response.headers.get("content-type") ?? "";
  if (type && !/html/i.test(type)) issues.push(`the page is served as ${type}, not HTML`);
  if (!tags.title) issues.push("no <title>");
  else if (tags.titleLength > 60) issues.push(`the title is ${tags.titleLength} characters; search results usually cut it at about 60`);
  if (!tags.description) issues.push("no meta description");
  else if (tags.descriptionLength > 160) issues.push(`the meta description is ${tags.descriptionLength} characters; search results usually cut it at about 160`);
  if (tags.h1.length === 0) issues.push("no <h1> heading");
  if (tags.h1.length > 1) issues.push(`${tags.h1.length} <h1> headings; one is usual`);
  if (/noindex/i.test(tags.robotsMeta ?? "") || /noindex/i.test(response.headers.get("x-robots-tag") ?? "")) issues.push("the page is marked noindex, so search engines will leave it out");
  if (!tags.canonical) issues.push("no canonical link");
  else if (tags.canonical !== trace.finalUrl) issues.push(`the canonical link points to a different URL: ${tags.canonical}`);
  if (!tags.lang) issues.push("the <html> tag has no lang attribute");
  if (!tags.openGraph["og:title"] || !tags.openGraph["og:image"]) issues.push("og:title or og:image is missing, so shared links will have a poor preview");
  return { requestedUrl: input, finalUrl: trace.finalUrl, status: trace.finalStatus, redirects: trace.redirects, ...tags, issues };
}

// robots.txt, following RFC 9309

interface Rule {
  allow: boolean;
  pattern: string;
  line: number;
}

interface Group {
  agents: string[];
  rules: Rule[];
}

const token = (agent: string): string => (agent.trim() === "*" ? "*" : (/^[a-z0-9_-]*/i.exec(agent.trim())?.[0] ?? "").toLowerCase());

function parseRobots(text: string): Group[] {
  const groups: Group[] = [];
  let opening = false;
  (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n?|\n/).forEach((raw, index) => {
    const line = raw.split("#")[0] ?? "";
    const colon = line.indexOf(":");
    if (colon < 0) return;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!opening) groups.push({ agents: [], rules: [] });
      opening = true;
      groups.at(-1)?.agents.push(token(value));
    } else if (key === "allow" || key === "disallow") {
      opening = false;
      if (value) groups.at(-1)?.rules.push({ allow: key === "allow", pattern: value, line: index + 1 });
    }
  });
  return groups;
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const source = (anchored ? pattern.slice(0, -1) : pattern).split("*").map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`, "s").test(path);
}

export interface RobotsVerdict {
  agent: string;
  allowed: boolean;
  /** The robots.txt line that decided it, or null when no rule matched. */
  rule: string | null;
  line: number | null;
}

export function judgeRobots(robotsTxt: string, path: string, agent: string): RobotsVerdict {
  const groups = parseRobots(robotsTxt);
  const wanted = token(agent);
  const key = groups.some((g) => g.agents.includes(wanted)) ? wanted : "*";
  let best: Rule | null = null;
  for (const rule of groups.filter((g) => g.agents.includes(key)).flatMap((g) => g.rules)) {
    if (!matches(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)) best = rule;
  }
  return { agent, allowed: best?.allow ?? true, rule: best ? `${best.allow ? "Allow" : "Disallow"}: ${best.pattern}` : null, line: best?.line ?? null };
}

export const DEFAULT_AGENTS = ["Googlebot", "Bingbot", "GPTBot", "ClaudeBot", "PerplexityBot", "CCBot", "Google-Extended"];

export interface RobotsReport {
  url: string;
  robotsUrl: string;
  robotsStatus: number;
  verdicts: RobotsVerdict[];
  note?: string;
}

export async function checkRobots(input: string, agents: string[], net: Net): Promise<RobotsReport> {
  const url = parseUrl(input);
  const robotsUrl = new URL("/robots.txt", url).href;
  const { response, finalStatus } = await follow(robotsUrl, net);
  const names = agents.length ? agents : DEFAULT_AGENTS;
  const base = { url: url.href, robotsUrl, robotsStatus: finalStatus };
  // RFC 9309: a missing file means no restrictions; a server error means assume everything is blocked.
  if (finalStatus >= 500) {
    await response.body?.cancel();
    return { ...base, verdicts: names.map((agent) => ({ agent, allowed: false, rule: null, line: null })), note: "robots.txt answered with a server error, which crawlers treat as a full block" };
  }
  if (finalStatus >= 400) {
    await response.body?.cancel();
    return { ...base, verdicts: names.map((agent) => ({ agent, allowed: true, rule: null, line: null })), note: `robots.txt answered ${finalStatus}; crawlers treat a missing or refused robots.txt as no restrictions` };
  }
  const text = await body(response);
  return { ...base, verdicts: names.map((agent) => judgeRobots(text, url.pathname + url.search, agent)) };
}
