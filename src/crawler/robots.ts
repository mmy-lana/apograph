/**
 * apograph — robots.txt provenance & crawl politeness (Layer 1b: Crawl).
 *
 * Every crawl starts here, before Chromium launches: the origin's
 * `robots.txt` is retrieved with an explicit, contactable User-Agent, parsed
 * per RFC 9309 (groups, `Allow`/`Disallow`, `*` and `$` wildcards,
 * `Crawl-delay`), and evaluated for the requested URL. Nothing is navigated
 * until the policy allows it:
 *
 * - a disallowed root aborts the crawl with {@link RobotsDisallowedError}
 *   naming the violated rule — no page request is ever made;
 * - a disallowed discovered link is recorded as a skip diagnostic;
 * - a `Crawl-delay` is honoured between page navigations (bounded by
 *   {@link MAX_CRAWL_DELAY_MS});
 * - an unreachable `robots.txt` (5xx, access-restricted, timeout) is treated
 *   as a full disallow per RFC 9309 §2.3.1.4 rather than silently ignored.
 *
 * The retrieval is deliberately transport-only: network-policy validation of
 * the destination stays in the crawl engine, which validates the target
 * before this module is asked for a policy.
 */

import { getVersion } from '../version.js';
import type { RobotsRecord, RobotsStatus } from '../types.js';

/**
 * The crawler's declared identity. It is sent on every `robots.txt` request
 * and on page navigation, so an operator can identify and contact the client
 * that asked — no impersonation of a browser brand.
 */
export const USER_AGENT = `ApographBot/${getVersion()} (+https://github.com/mmy-lana/apograph; cleanroom scaffolding)`;

/** Per-request timeout for the robots.txt retrieval. */
export const ROBOTS_TIMEOUT_MS = 10_000;

/** Hard cap on the robots.txt body read (guards against unbounded bodies). */
export const ROBOTS_MAX_BYTES = 512 * 1024;

/** Maximum redirect hops followed while retrieving robots.txt. */
export const ROBOTS_MAX_REDIRECTS = 3;

/** Politeness ceiling: a declared Crawl-delay never stalls a run beyond this. */
export const MAX_CRAWL_DELAY_MS = 10_000;

/** HTTP statuses treated as redirects (Location is followed, bounded). */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** One `Allow` / `Disallow` directive. */
export interface RobotsRule {
  /** True for an `Allow` rule, false for a `Disallow` rule. */
  readonly allow: boolean;
  /** The path pattern as written in robots.txt (may contain `*` / trailing `$`). */
  readonly pattern: string;
}

/** One `User-agent` group with its rules and optional crawl delay. */
export interface RobotsGroup {
  /** Lower-cased user-agent tokens that select this group. */
  readonly agents: string[];
  readonly rules: RobotsRule[];
  /** Declared `Crawl-delay` in milliseconds, or null when absent/invalid. */
  crawlDelayMs: number | null;
}

/** The parsed content of one robots.txt document. */
export interface RobotsRules {
  readonly groups: RobotsGroup[];
}

/** The outcome of evaluating one URL against a robots.txt policy. */
export interface RobotsDecision {
  /** True when the URL may be fetched. */
  readonly allowed: boolean;
  /** The matching directive as written (`Disallow: /private`), or null. */
  readonly rule: string | null;
}

/** The result of retrieving one origin's robots.txt. */
export interface RobotsFetchResult {
  readonly status: RobotsStatus;
  readonly httpStatus: number | null;
  /** Body text (empty unless `status` is `fetched`). */
  readonly text: string;
  /** Failure detail for `unreachable` (null otherwise). */
  readonly reason: string | null;
}

/** Options for {@link fetchRobotsTxt} and {@link createRobotsPolicyResolver}. */
export interface RobotsFetchOptions {
  /** Transport override (defaults to the global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Declared User-Agent (defaults to {@link USER_AGENT}). */
  userAgent?: string;
  /** Per-request timeout in milliseconds (defaults to {@link ROBOTS_TIMEOUT_MS}). */
  timeoutMs?: number;
}

/** An evaluated robots.txt policy for one origin. */
export interface RobotsPolicy {
  /** The declared User-Agent the policy was evaluated against. */
  readonly userAgent: string;
  readonly status: RobotsStatus;
  readonly httpStatus: number | null;
  /** Failure detail when `status` is `unreachable`. */
  readonly reason: string | null;
  /** Declared `Crawl-delay` to honour between navigations, in milliseconds. */
  readonly crawlDelayMs: number;
  /** Evaluates a URL (or path) against the policy. */
  isAllowed(target: string | URL): RobotsDecision;
  /** Human-readable explanation of a denial, for errors and diagnostics. */
  describeDenial(target: string | URL): string;
  /** The provenance record persisted in the evidence manifest diagnostics. */
  record(): RobotsRecord;
}

/**
 * The robots.txt URL for a target: every origin serves it at the root
 * (RFC 9309 §2.1). Malformed input yields the string `/robots.txt`.
 */
export function robotsTxtUrl(target: string | URL): string {
  try {
    return new URL('/robots.txt', typeof target === 'string' ? target : target.href).href;
  } catch {
    return '/robots.txt';
  }
}

/** Normalizes a directive path so matching always starts at the URL path. */
function normalizePattern(value: string): string {
  return value.startsWith('/') ? value : `/${value}`;
}

/**
 * Parses a robots.txt document into groups (RFC 9309 §2.2):
 *
 * - `User-agent` lines open a group; consecutive agent lines share it;
 * - `Allow` / `Disallow` lines add rules to the current group; an empty
 *   `Disallow:` imposes no restriction;
 * - `Crawl-delay` records a politeness delay in milliseconds, clamped to
 *   {@link MAX_CRAWL_DELAY_MS};
 * - `#` starts a comment, CRLF is accepted, directive names are
 *   case-insensitive;
 * - unknown directives are ignored, as are rules that precede any agent.
 */
export function parseRobotsTxt(text: string): RobotsRules {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let insideAgentList = false;

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const withoutComment = rawLine.split('#')[0] ?? '';
    const line = withoutComment.trim();
    if (line.length === 0) continue;

    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === 'user-agent') {
      if (!insideAgentList || current === null) {
        current = { agents: [], rules: [], crawlDelayMs: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      insideAgentList = true;
      continue;
    }

    insideAgentList = false;
    if (current === null) continue;

    if (field === 'disallow' || field === 'allow') {
      if (value.length === 0) continue;
      current.rules.push({ allow: field === 'allow', pattern: normalizePattern(value) });
      continue;
    }

    if (field === 'crawl-delay') {
      const seconds = Number.parseFloat(value);
      if (!Number.isFinite(seconds) || seconds < 0) continue;
      const milliseconds = Math.min(Math.round(seconds * 1000), MAX_CRAWL_DELAY_MS);
      const previous = current.crawlDelayMs;
      current.crawlDelayMs = previous === null ? milliseconds : Math.max(previous, milliseconds);
    }
  }

  return { groups };
}

/**
 * Selects the group that governs a User-Agent: the group with the longest
 * agent token contained in the UA string (`ApographBot` beats `*`), falling
 * back to the wildcard group. Returns null when no group applies, which means
 * everything is allowed.
 */
export function selectGroup(rules: RobotsRules, userAgent: string): RobotsGroup | null {
  const agent = userAgent.toLowerCase();
  let selected: RobotsGroup | null = null;
  let selectedTokenLength = 0;

  for (const group of rules.groups) {
    for (const name of group.agents) {
      const token = name.trim();
      if (token.length === 0 || token === '*') continue;
      if (!agent.includes(token)) continue;
      if (token.length > selectedTokenLength) {
        selected = group;
        selectedTokenLength = token.length;
      }
    }
  }

  if (selected !== null) return selected;
  return rules.groups.find((group) => group.agents.some((name) => name.trim() === '*')) ?? null;
}

/** The path (plus query) a robots.txt rule is matched against. */
export function pathForRobotsMatch(target: string | URL): string {
  try {
    const url = typeof target === 'string' ? new URL(target) : target;
    return `${url.pathname}${url.search}`;
  } catch {
    return typeof target === 'string' ? target : target.href;
  }
}

/** Escapes one literal character for a regular expression. */
function escapeRegExpChar(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

/**
 * True when a robots.txt path pattern matches a path. `*` matches any
 * sequence; a trailing `$` anchors the match to the end of the path.
 */
export function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  let source = '^';
  for (const char of body) {
    source += char === '*' ? '.*' : escapeRegExpChar(char);
  }
  if (anchored) source += '$';
  try {
    return new RegExp(source).test(path);
  } catch {
    return false;
  }
}

/**
 * The rule that governs a path inside one group (RFC 9309 §2.2.2): the
 * longest matching pattern wins, and `Allow` wins an equal-length tie.
 */
function matchRule(group: RobotsGroup, path: string): RobotsRule | null {
  let best: RobotsRule | null = null;
  for (const rule of group.rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    if (best === null) {
      best = rule;
      continue;
    }
    const longer = rule.pattern.length > best.pattern.length;
    const tieToAllow =
      rule.pattern.length === best.pattern.length && rule.allow && !best.allow;
    if (longer || tieToAllow) best = rule;
  }
  return best;
}

/** The declared crawl delay for a User-Agent, in milliseconds (0 when none). */
export function crawlDelayFor(rules: RobotsRules, userAgent: string): number {
  return selectGroup(rules, userAgent)?.crawlDelayMs ?? 0;
}

/**
 * Evaluates a URL against parsed rules for a User-Agent. Unmatched paths are
 * allowed; a matched path follows its rule (longest match, `Allow` wins ties).
 */
export function evaluateRules(
  rules: RobotsRules,
  target: string | URL,
  userAgent: string,
): RobotsDecision {
  const group = selectGroup(rules, userAgent);
  if (group === null) return { allowed: true, rule: null };
  const match = matchRule(group, pathForRobotsMatch(target));
  if (match === null) return { allowed: true, rule: null };
  return {
    allowed: match.allow,
    rule: `${match.allow ? 'Allow' : 'Disallow'}: ${match.pattern}`,
  };
}

/** Reads a response body as UTF-8 text, reading at most `maxBytes`. */
async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } catch {
    // Truncated read (peer closed early): keep the bytes received so far.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Already closed: nothing to release.
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Releases a response body without consuming it. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Body already consumed or closed.
  }
}

/** Formats an unknown thrown value for a diagnostic reason. */
function errorMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.length > 0 ? message : 'unknown error';
}

/**
 * Retrieves `robots.txt` for an origin with the declared User-Agent.
 *
 * Status mapping:
 * - `200` → `fetched` with the (size-capped) body;
 * - `404` / `410` → `absent`, meaning nothing is disallowed;
 * - any other status, a transport failure, or too many redirects →
 *   `unreachable`, which callers treat as a full disallow.
 */
export async function fetchRobotsTxt(
  origin: string | URL,
  options: RobotsFetchOptions = {},
): Promise<RobotsFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const userAgent = options.userAgent ?? USER_AGENT;
  const timeoutMs = options.timeoutMs ?? ROBOTS_TIMEOUT_MS;

  let target: URL;
  try {
    target = new URL('/robots.txt', typeof origin === 'string' ? origin : origin.href);
  } catch {
    return {
      status: 'unreachable',
      httpStatus: null,
      text: '',
      reason: `invalid origin: ${String(origin)}`,
    };
  }

  for (let hop = 0; hop <= ROBOTS_MAX_REDIRECTS; hop += 1) {
    let response: Response;
    try {
      response = await fetchImpl(target.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': userAgent, accept: 'text/plain, */*;q=0.1' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      return {
        status: 'unreachable',
        httpStatus: null,
        text: '',
        reason: `request failed (${errorMessage(cause)})`,
      };
    }

    if (REDIRECT_STATUS.has(response.status)) {
      const location = response.headers.get('location');
      await discardBody(response);
      if (location === null) {
        return {
          status: 'unreachable',
          httpStatus: response.status,
          text: '',
          reason: `HTTP ${response.status} without a Location header`,
        };
      }
      let next: URL;
      try {
        next = new URL(location, target);
      } catch {
        return {
          status: 'unreachable',
          httpStatus: response.status,
          text: '',
          reason: `malformed redirect Location: ${location}`,
        };
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        return {
          status: 'unreachable',
          httpStatus: response.status,
          text: '',
          reason: `redirected to unsupported scheme ${next.protocol}`,
        };
      }
      target = next;
      continue;
    }

    if (response.status === 200) {
      return {
        status: 'fetched',
        httpStatus: 200,
        text: await readCappedText(response, ROBOTS_MAX_BYTES),
        reason: null,
      };
    }

    await discardBody(response);
    if (response.status === 404 || response.status === 410) {
      return { status: 'absent', httpStatus: response.status, text: '', reason: null };
    }
    return {
      status: 'unreachable',
      httpStatus: response.status,
      text: '',
      reason: `HTTP ${response.status}`,
    };
  }

  return {
    status: 'unreachable',
    httpStatus: null,
    text: '',
    reason: `more than ${ROBOTS_MAX_REDIRECTS} redirect(s)`,
  };
}

/** Internal state shared by every policy constructor. */
interface PolicyState {
  userAgent: string;
  status: RobotsStatus;
  httpStatus: number | null;
  reason: string | null;
  rules: RobotsRules;
  crawlDelayMs: number;
}

/** Builds a {@link RobotsPolicy} from evaluated state. */
function buildPolicy(state: PolicyState): RobotsPolicy {
  const policy: RobotsPolicy = {
    userAgent: state.userAgent,
    status: state.status,
    httpStatus: state.httpStatus,
    reason: state.reason,
    crawlDelayMs: state.crawlDelayMs,
    isAllowed(target: string | URL): RobotsDecision {
      if (state.status === 'fetched') {
        return evaluateRules(state.rules, target, state.userAgent);
      }
      if (state.status === 'unreachable') {
        return { allowed: false, rule: null };
      }
      // `absent` and `ignored` impose no restriction.
      return { allowed: true, rule: null };
    },
    describeDenial(target: string | URL): string {
      if (state.status === 'unreachable') {
        return (
          `robots.txt at ${robotsTxtUrl(target)} could not be retrieved ` +
          `(${state.reason ?? 'unavailable'}), so this crawl is treated as disallowed ` +
          'per RFC 9309 §2.3.1.4.'
        );
      }
      const decision = policy.isAllowed(target);
      return (
        `robots.txt at ${robotsTxtUrl(target)} disallows ${pathForRobotsMatch(target)} ` +
        `for User-Agent "${state.userAgent}" (${decision.rule ?? 'disallowed'}).`
      );
    },
    record(): RobotsRecord {
      return {
        userAgent: state.userAgent,
        status: state.status,
        httpStatus: state.httpStatus,
        crawlDelayMs: state.crawlDelayMs,
      };
    },
  };
  return policy;
}

/** Builds a policy from one robots.txt retrieval result. */
export function createRobotsPolicy(
  result: RobotsFetchResult,
  userAgent: string = USER_AGENT,
): RobotsPolicy {
  const rules: RobotsRules =
    result.status === 'fetched' ? parseRobotsTxt(result.text) : { groups: [] };
  return buildPolicy({
    userAgent,
    status: result.status,
    httpStatus: result.httpStatus,
    reason: result.reason,
    rules,
    crawlDelayMs: result.status === 'fetched' ? crawlDelayFor(rules, userAgent) : 0,
  });
}

/**
 * Builds an allow-everything policy, used only when the operator explicitly
 * opted out with `--ignore-robots` (sites you own). It records `ignored` so
 * the evidence bundle still states that no robots.txt check was honoured.
 */
export function createBypassPolicy(userAgent: string = USER_AGENT): RobotsPolicy {
  return buildPolicy({
    userAgent,
    status: 'ignored',
    httpStatus: null,
    reason: null,
    rules: { groups: [] },
    crawlDelayMs: 0,
  });
}

/**
 * Builds a memoised per-origin policy resolver: one robots.txt retrieval per
 * origin per run, however many URLs are evaluated. A URL that cannot be
 * parsed yields a bypass policy (the crawl engine validates targets first).
 */
export function createRobotsPolicyResolver(
  options: RobotsFetchOptions = {},
): (target: string | URL) => Promise<RobotsPolicy> {
  const userAgent = options.userAgent ?? USER_AGENT;
  const cache = new Map<string, Promise<RobotsPolicy>>();

  return (target: string | URL): Promise<RobotsPolicy> => {
    let origin: string;
    try {
      origin = new URL(typeof target === 'string' ? target : target.href).origin;
    } catch {
      return Promise.resolve(createBypassPolicy(userAgent));
    }

    const cached = cache.get(origin);
    if (cached !== undefined) return cached;

    const pending = fetchRobotsTxt(origin, { ...options, userAgent }).then((result) =>
      createRobotsPolicy(result, userAgent),
    );
    cache.set(origin, pending);
    return pending;
  };
}

/** Convenience: the policy for one URL's origin, without a shared cache. */
export async function loadRobotsPolicy(
  target: string | URL,
  options: RobotsFetchOptions = {},
): Promise<RobotsPolicy> {
  return createRobotsPolicyResolver(options)(target);
}

/** Options for {@link RobotsDisallowedError}. */
export interface RobotsDisallowedDetails {
  /** The URL that may not be fetched. */
  url: string;
  /** The declared User-Agent the policy was evaluated against. */
  userAgent: string;
  /** robots.txt URL for the target's origin. */
  robotsUrl: string;
  /** Retrieval outcome that produced the denial. */
  status: RobotsStatus;
  /** HTTP status of the robots.txt response, when one was received. */
  httpStatus: number | null;
  /** Failure detail when robots.txt was unreachable. */
  reason: string | null;
  /** The matching directive (`Disallow: /path`), null for a global denial. */
  rule: string | null;
}

/**
 * Raised when robots.txt forbids a requested URL. The message names the
 * violated rule, the declared User-Agent, and the explicit opt-out, so a
 * refusal is always actionable rather than a silent no-op.
 */
export class RobotsDisallowedError extends Error {
  /** The URL that may not be fetched. */
  readonly url: string;
  /** The declared User-Agent the policy was evaluated against. */
  readonly userAgent: string;
  /** robots.txt URL for the target's origin. */
  readonly robotsUrl: string;
  /** Retrieval outcome that produced the denial. */
  readonly status: RobotsStatus;
  /** HTTP status of the robots.txt response, when one was received. */
  readonly httpStatus: number | null;
  /** The matching directive, null for an unreachable robots.txt. */
  readonly rule: string | null;

  constructor(details: RobotsDisallowedDetails) {
    const cause =
      details.status === 'unreachable'
        ? `robots.txt at ${details.robotsUrl} could not be retrieved ` +
          `(${details.reason ?? 'unavailable'}); the crawl is treated as disallowed ` +
          'per RFC 9309 §2.3.1.4'
        : `robots.txt at ${details.robotsUrl} disallows this URL ` +
          `(${details.rule ?? 'disallowed'})`;
    super(
      `${cause}.\n` +
        `  URL:   ${details.url}\n` +
        `  Agent: ${details.userAgent}\n` +
        'Nothing was crawled. If you own this site and intend to crawl it anyway, ' +
        're-run with --ignore-robots.',
    );
    this.name = 'RobotsDisallowedError';
    this.url = details.url;
    this.userAgent = details.userAgent;
    this.robotsUrl = details.robotsUrl;
    this.status = details.status;
    this.httpStatus = details.httpStatus;
    this.rule = details.rule;
  }
}

/**
 * Throws {@link RobotsDisallowedError} unless the policy allows the target.
 * The crawl engine and the single-route re-crawl share this gate so no path
 * can navigate a disallowed URL.
 */
export function assertRobotsAllowed(policy: RobotsPolicy, target: string | URL): void {
  const decision = policy.isAllowed(target);
  if (decision.allowed) return;
  throw new RobotsDisallowedError({
    url: String(target),
    userAgent: policy.userAgent,
    robotsUrl: robotsTxtUrl(target),
    status: policy.status,
    httpStatus: policy.httpStatus,
    reason: policy.reason,
    rule: decision.rule,
  });
}
