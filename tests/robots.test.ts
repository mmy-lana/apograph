/**
 * Unit tests for the robots.txt provenance & politeness policy.
 *
 * Coverage:
 * - parsing: groups, Allow/Disallow, `*` and `$` wildcards, comments, CRLF,
 *   directive case, empty directives, Crawl-delay parsing and clamping;
 * - matching: longest-match precedence, Allow winning an equal-length tie,
 *   agent-group specificity (`ApographBot` beats `*`);
 * - transport: retrieval status mapping (200 / 404 / 410 / 5xx / 403),
 *   the declared User-Agent header, body capping, redirect bounds, and
 *   per-origin memoisation;
 * - the crawl gate: {@link assertRobotsAllowed} throwing an actionable,
 *   attributable error, and the explicit `--ignore-robots` bypass.
 *
 * Every transport test talks to a loopback HTTP server created in this
 * process. No external network calls are made.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  MAX_CRAWL_DELAY_MS,
  ROBOTS_MAX_BYTES,
  ROBOTS_MAX_REDIRECTS,
  RobotsDisallowedError,
  USER_AGENT,
  assertRobotsAllowed,
  createBypassPolicy,
  createRobotsPolicy,
  createRobotsPolicyResolver,
  evaluateRules,
  fetchRobotsTxt,
  parseRobotsTxt,
  pathForRobotsMatch,
  robotsTxtUrl,
} from '../dist/crawler/robots.js';
import type { RobotsFetchResult, RobotsPolicy } from '../dist/crawler/robots.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The User-Agent token used when evaluating fixture rules. */
const AGENT = USER_AGENT;

/** Builds a fetched-result fixture from a robots.txt body. */
function fetched(body: string): RobotsFetchResult {
  return { status: 'fetched', httpStatus: 200, text: body, reason: null };
}

/** Builds a policy from a robots.txt body. */
function policyFor(body: string): RobotsPolicy {
  return createRobotsPolicy(fetched(body), AGENT);
}

/** One request recorded by the loopback server. */
interface RecordedRequest {
  url: string;
  headers: IncomingMessage['headers'];
}

/** Starts a loopback server, runs `run`, and always closes the server. */
async function withRobotsServer(
  handler: (request: RecordedRequest, response: ServerResponse) => void,
  run: (origin: string, requests: RecordedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((request, response) => {
    const record: RecordedRequest = { url: request.url ?? '/', headers: request.headers };
    requests.push(record);
    handler(record, response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined && error !== null) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

test('robots > parses Disallow and Allow directives for the wildcard group', () => {
  const rules = parseRobotsTxt('User-agent: *\nDisallow: /private\nAllow: /public\n');

  assert.equal(evaluateRules(rules, 'https://example.com/', AGENT).allowed, true);
  assert.equal(evaluateRules(rules, 'https://example.com/private/x', AGENT).allowed, false);
  assert.equal(evaluateRules(rules, 'https://example.com/public/page', AGENT).allowed, true);

  const denial = evaluateRules(rules, 'https://example.com/private/x', AGENT);
  assert.equal(denial.rule, 'Disallow: /private');
});

test('robots > an empty Disallow directive imposes no restriction', () => {
  const rules = parseRobotsTxt('User-agent: *\nDisallow:\n');
  assert.equal(rules.groups[0]?.rules.length, 0);
  assert.equal(evaluateRules(rules, 'https://example.com/anything', AGENT).allowed, true);
});

test('robots > a bare Disallow of / denies every path', () => {
  const rules = parseRobotsTxt('User-agent: *\nDisallow: /\n');
  for (const url of ['https://example.com/', 'https://example.com/a/b', 'https://example.com/a?b=1']) {
    assert.equal(evaluateRules(rules, url, AGENT).allowed, false, url);
  }
});

test('robots > comments, CRLF line endings, and directive case are handled', () => {
  const rules = parseRobotsTxt(
    '# leading comment\r\nUSER-AGENT: *\r\nDISALLOW: /secret  # trailing comment\r\n\r\n',
  );
  assert.equal(evaluateRules(rules, 'https://example.com/secret/file', AGENT).allowed, false);
  assert.equal(evaluateRules(rules, 'https://example.com/open', AGENT).allowed, true);
});

test('robots > rules that precede any User-agent are ignored', () => {
  const rules = parseRobotsTxt('Disallow: /ignored\nUser-agent: *\nDisallow: /kept\n');
  assert.equal(evaluateRules(rules, 'https://example.com/ignored', AGENT).allowed, true);
  assert.equal(evaluateRules(rules, 'https://example.com/kept', AGENT).allowed, false);
});

test('robots > consecutive User-agent lines share one group', () => {
  const rules = parseRobotsTxt(
    'User-agent: AlphaBot\nUser-agent: ApographBot\nDisallow: /shared\n',
  );
  assert.equal(rules.groups.length, 1);
  assert.equal(evaluateRules(rules, 'https://example.com/shared', AGENT).allowed, false);
  assert.equal(
    evaluateRules(rules, 'https://example.com/shared', 'AlphaBot/1.0').allowed,
    false,
  );
  assert.equal(evaluateRules(rules, 'https://example.com/shared', 'OtherBot/1.0').allowed, true);
});

test('robots > a specific agent group overrides the wildcard group', () => {
  const rules = parseRobotsTxt(
    'User-agent: *\nDisallow: /\n\nUser-agent: ApographBot\nDisallow: /admin\n',
  );

  assert.equal(evaluateRules(rules, 'https://example.com/about', AGENT).allowed, true);
  assert.equal(evaluateRules(rules, 'https://example.com/admin', AGENT).allowed, false);
  // A crawler that is neither named nor wildcard-covered takes the `*` group.
  assert.equal(evaluateRules(rules, 'https://example.com/about', 'OtherBot/2.0').allowed, false);
});

test('robots > no matching group at all means everything is allowed', () => {
  const rules = parseRobotsTxt('User-agent: SomeOtherBot\nDisallow: /\n');
  assert.equal(evaluateRules(rules, 'https://example.com/anything', AGENT).allowed, true);
});

test('robots > * and $ wildcards match as specified', () => {
  const rules = parseRobotsTxt('User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp-*\n');

  assert.equal(evaluateRules(rules, 'https://example.com/handbook.pdf', AGENT).allowed, false);
  // `$` anchors the pattern to the end of the path, so a query string escapes it.
  assert.equal(evaluateRules(rules, 'https://example.com/handbook.pdf?v=2', AGENT).allowed, true);
  assert.equal(evaluateRules(rules, 'https://example.com/tmp-a/b', AGENT).allowed, false);
  assert.equal(evaluateRules(rules, 'https://example.com/tirma', AGENT).allowed, true);
});

test('robots > the longest matching pattern wins', () => {
  const rules = parseRobotsTxt('User-agent: *\nDisallow: /docs\nAllow: /docs/public\n');

  assert.equal(evaluateRules(rules, 'https://example.com/docs/private', AGENT).allowed, false);
  assert.equal(evaluateRules(rules, 'https://example.com/docs/public/a', AGENT).allowed, true);
});

test('robots > Allow wins an equal-length tie', () => {
  const rules = parseRobotsTxt('User-agent: *\nDisallow: /same\nAllow: /same\n');
  assert.equal(evaluateRules(rules, 'https://example.com/same', AGENT).allowed, true);
});

test('robots > Crawl-delay is parsed in milliseconds and clamped', () => {
  assert.equal(policyFor('User-agent: *\nCrawl-delay: 1.5\n').crawlDelayMs, 1500);
  assert.equal(policyFor('User-agent: *\nCrawl-delay: 60\n').crawlDelayMs, MAX_CRAWL_DELAY_MS);
  assert.equal(policyFor('User-agent: *\nCrawl-delay: nonsense\n').crawlDelayMs, 0);
  assert.equal(policyFor('User-agent: *\nDisallow: /x\n').crawlDelayMs, 0);
});

test('robots > Crawl-delay applies only to the selected group', () => {
  const body = 'User-agent: *\nCrawl-delay: 5\n\nUser-agent: ApographBot\nDisallow: /x\n';
  // The specific group declares no delay, so none is invented for it.
  assert.equal(policyFor(body).crawlDelayMs, 0);
});

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

test('robots > robots.txt always resolves at the origin root', () => {
  assert.equal(robotsTxtUrl('https://example.com/a/b?c=1'), 'https://example.com/robots.txt');
  assert.equal(robotsTxtUrl('https://example.com'), 'https://example.com/robots.txt');
});

test('robots > rules match against the path plus query string', () => {
  assert.equal(pathForRobotsMatch('https://example.com/a/b?x=1'), '/a/b?x=1');
  assert.equal(pathForRobotsMatch('https://example.com/'), '/');
});

// ---------------------------------------------------------------------------
// Retrieval status mapping (loopback only)
// ---------------------------------------------------------------------------

test('robots > retrieval sends the declared User-Agent header', async () => {
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('User-agent: *\nDisallow: /hidden\n');
    },
    async (origin, requests) => {
      const result = await fetchRobotsTxt(origin);

      assert.equal(result.status, 'fetched');
      assert.equal(result.httpStatus, 200);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.url, '/robots.txt');
      assert.equal(requests[0]?.headers['user-agent'], USER_AGENT);

      const policy = createRobotsPolicy(result, USER_AGENT);
      assert.equal(policy.isAllowed(`${origin}/hidden/page`).allowed, false);
      assert.equal(policy.isAllowed(`${origin}/visible`).allowed, true);
      assert.equal(policy.record().status, 'fetched');
      assert.equal(policy.record().userAgent, USER_AGENT);
    },
  );
});

test('robots > a missing robots.txt (404) permits everything', async () => {
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(404);
      response.end('not found');
    },
    async (origin) => {
      const result = await fetchRobotsTxt(origin);
      assert.equal(result.status, 'absent');
      assert.equal(result.httpStatus, 404);

      const policy = createRobotsPolicy(result, USER_AGENT);
      assert.equal(policy.isAllowed(`${origin}/anything`).allowed, true);
      assert.equal(policy.crawlDelayMs, 0);
    },
  );
});

test('robots > a gone robots.txt (410) permits everything', async () => {
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(410);
      response.end('gone');
    },
    async (origin) => {
      assert.equal((await fetchRobotsTxt(origin)).status, 'absent');
    },
  );
});

test('robots > a server error (503) is treated as a full disallow', async () => {
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(503);
      response.end('unavailable');
    },
    async (origin) => {
      const result = await fetchRobotsTxt(origin);
      assert.equal(result.status, 'unreachable');
      assert.equal(result.httpStatus, 503);

      const policy = createRobotsPolicy(result, USER_AGENT);
      assert.equal(policy.isAllowed(`${origin}/anything`).allowed, false);
      assert.equal(policy.record().status, 'unreachable');
      assert.match(policy.describeDenial(`${origin}/anything`), /RFC 9309/);
    },
  );
});

test('robots > an access-restricted robots.txt (403) is treated as a full disallow', async () => {
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(403);
      response.end('forbidden');
    },
    async (origin) => {
      const result = await fetchRobotsTxt(origin);
      assert.equal(result.status, 'unreachable');
      assert.equal(result.httpStatus, 403);
    },
  );
});

test('robots > a transport failure is reported as unreachable, never thrown', async () => {
  const result = await fetchRobotsTxt('https://example.com', {
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });

  assert.equal(result.status, 'unreachable');
  assert.equal(result.httpStatus, null);
  assert.match(result.reason ?? '', /ECONNREFUSED/);
});

test('robots > the body read is capped at ROBOTS_MAX_BYTES', async () => {
  const head = 'User-agent: *\nDisallow: /cap\n';
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(head + '#'.repeat(ROBOTS_MAX_BYTES + 4096));
    },
    async (origin) => {
      const result = await fetchRobotsTxt(origin);
      assert.equal(result.status, 'fetched');
      assert.ok(result.text.length <= ROBOTS_MAX_BYTES, 'body must be capped');
      // The cap keeps the leading directives, so the policy still applies.
      assert.equal(
        createRobotsPolicy(result, USER_AGENT).isAllowed(`${origin}/cap`).allowed,
        false,
      );
    },
  );
});

test('robots > redirects are followed within bounds', async () => {
  let hops = 0;
  await withRobotsServer(
    (_request, response) => {
      hops += 1;
      if (hops <= ROBOTS_MAX_REDIRECTS) {
        response.writeHead(302, { location: `/robots-${hops}.txt` });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('User-agent: *\nDisallow: /redirected\n');
    },
    async (origin) => {
      const result = await fetchRobotsTxt(origin);
      assert.equal(result.status, 'fetched');
      assert.equal(
        createRobotsPolicy(result, USER_AGENT).isAllowed(`${origin}/redirected`).allowed,
        false,
      );
    },
  );
});

test('robots > an endless redirect chain is reported as unreachable', async () => {
  await withRobotsServer(
    (request, response) => {
      response.writeHead(302, { location: request.url ?? '/robots.txt' });
      response.end();
    },
    async (origin) => {
      const result = await fetchRobotsTxt(origin);
      assert.equal(result.status, 'unreachable');
      assert.match(result.reason ?? '', /redirect/);
    },
  );
});

test('robots > the resolver retrieves once per origin', async () => {
  await withRobotsServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('User-agent: *\nDisallow: /private\n');
    },
    async (origin, requests) => {
      const resolve = createRobotsPolicyResolver({ userAgent: USER_AGENT });
      const first = await resolve(`${origin}/one`);
      const second = await resolve(`${origin}/two/deeper`);

      assert.equal(requests.length, 1, 'one retrieval per origin');
      assert.equal(first, second, 'the cached policy instance is reused');
      assert.equal(second.isAllowed(`${origin}/private/three`).allowed, false);
    },
  );
});

// ---------------------------------------------------------------------------
// Crawl gate
// ---------------------------------------------------------------------------

test('robots > the crawl gate refuses a disallowed URL with an actionable error', () => {
  const policy = policyFor('User-agent: *\nDisallow: /private\n');
  const target = 'https://example.com/private/checkout';

  assert.throws(
    () => {
      assertRobotsAllowed(policy, target);
    },
    (error: unknown) => {
      assert.ok(error instanceof RobotsDisallowedError);
      assert.equal(error.url, target);
      assert.equal(error.rule, 'Disallow: /private');
      assert.equal(error.status, 'fetched');
      assert.equal(error.robotsUrl, 'https://example.com/robots.txt');
      assert.equal(error.userAgent, USER_AGENT);
      // The refusal must name the rule, the identity, and the explicit opt-out.
      assert.match(error.message, /Disallow: \/private/);
      assert.match(error.message, /ApographBot/);
      assert.match(error.message, /--ignore-robots/);
      return true;
    },
  );
});

test('robots > the crawl gate allows an allowed URL and a bypass policy', () => {
  const policy = policyFor('User-agent: *\nDisallow: /private\n');
  assert.doesNotThrow(() => {
    assertRobotsAllowed(policy, 'https://example.com/public');
  });

  const bypass = createBypassPolicy(USER_AGENT);
  assert.doesNotThrow(() => {
    assertRobotsAllowed(bypass, 'https://example.com/private');
  });
  assert.equal(bypass.record().status, 'ignored');
  assert.equal(bypass.crawlDelayMs, 0);
});
