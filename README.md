# Apograph — evidence-driven cleanroom scaffolding pipeline

[![npm version](https://img.shields.io/npm/v/apograph-agents.svg)](https://www.npmjs.com/package/apograph-agents)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

> **Crawl → plan (approval gate) → synthesize → verify. A starter scaffold, not a clone.**

Apograph is a TypeScript CLI and MCP server that turns a public web page into a runnable
**React 19.3 + Tailwind CSS v4 + React Router v7** starter project. It crawls the target with
its `robots.txt` honoured, captures structural evidence (layout geometry, a11y tree, design
tokens, text corpus, mirrored assets), derives a schema-validated plan that **you approve
before anything is generated**, synthesizes one component per route, repairs its own
compiler errors, and then verifies the result in three tiers: build → route smoke → visual diff.

The engineering is the pipeline, not the crawler: an approval gate (`src/plan/gate.ts`), a
closed-loop compiler repair stage (`src/compiler/repair.ts`, `src/synthesizer/compileHeal.ts`),
an emission-hygiene layer (`src/emitter/sanitize.ts` — a TypeScript/JSX lexer that escapes
apostrophes inside single-quoted literals so emitted code compiles), path containment
(`src/utils/fs-safe.ts` — `resolveContainedPath`, symlink rejection), and a verifier that
re-checks what the synthesizer produced (`src/verifier/engine.ts`).

## Scope — what this is, and what it is not

Apograph exists to remove repetitive boilerplate and avoid burning model tokens on a page's
first draft. It is a **starting point you take from scaffold to production by hand**.

| This is | This is not |
|---|---|
| A structural scaffold for **simple, mostly-static pages** — sections, headings, palette, type scale, navigation shell | A pixel-perfect clone of a complex web app |
| Evidence-driven: every generated component is grounded in captured geometry, tokens, and text | A screenshot-to-code guesser with no measurement |
| Approval-gated: nothing is synthesized until you accept the plan | An autonomous crawler that scrapes whatever it can reach |
| Verification-aware: it reports where the scaffold passed and where it needs work | A guarantee of visual fidelity, responsiveness, or behaviour |

Dense, animated, canvas/WebGL-heavy, or authenticated interfaces reconstruct less faithfully
and need substantially more manual work. Authenticated flows are out of scope entirely. This
README deliberately claims **no fidelity percentage and no wall-clock figure**: the reproducible
evidence is the test suite and the verification tiers, both of which you can run locally
(see [Reproducibility](#reproducibility)).

## The pipeline

```
1 · CRAWL          src/crawler/
   Headless Chromium captures same-origin pages (depth/page caps apply).
   robots.txt is fetched and enforced before the first page request.
   Per route: dual-viewport screenshots (1280×800, 390×844), a11y tree,
   CSSTree design tokens, text corpus, SEO/OG metadata, mirrored assets.
   Pre-flight bot/WAF detection aborts a challenge interstitial early.

2 · PLAN           src/plan/gate.ts · src/plan/generator.ts · src/plan/schema.ts
   Evidence review (Gate 1) prunes blank frames and aliases dead redirects.
   A schema-validated multi-route plan is generated, then you approve it —
   interactively, or with --yes / --no-review for automated runs.

3 · SYNTHESIZE     src/synthesizer/ · src/emitter/ · src/compiler/repair.ts
   One component per approved route, grounded in that route's evidence.
   Deterministic scaffold + palette snapping + type-scale replay.
   Compiler repair loop; emission hygiene (`src/emitter/sanitize.ts`) and path
   containment (`src/utils/fs-safe.ts`).

4 · VERIFY         src/verifier/engine.ts · src/verifier/report.ts
   Tier 1: TypeScript build.  Tier 2: headless route smoke.
   Tier 3: visual diff against the captured screenshots.
   A report records what passed and what still needs work.
```

## CLI and MCP surface

The published npm package is **`apograph-agents`**. It installs three binaries:

> **Version note.** The npm registry currently serves **0.5.0**; this repository is **0.5.1**
> (tagged `v0.5.1`). The 0.5.1 build is verified locally — 378 tests, `tsc` build, and
> `npm pack` (89 files, `apograph-agents-0.5.1.tgz`) — but it is **not yet published**, so
> `npx apograph-agents@latest` resolves to 0.5.0. Everything described in this README applies
> to both; treat the 0.5.1 difference as a patch-level delta.


```bash
npx apograph-agents clone https://example.com   # one-off
npm i -g apograph-agents                        # then use `apograph`
```

| Binary | Entry point | Purpose |
|---|---|---|
| `apograph` | `dist/cli.js` | The CLI |
| `apograph-agents` | `dist/cli.js` | Unscoped alias for the CLI |
| `apograph-mcp` | `dist/mcp.js` | MCP server over stdio for coding agents |

`npx apograph` fails with **E404** — `apograph` is a bin name, not the package name. The same
MCP server is also reachable as `apograph mcp` (or `apograph serve`), and `apograph setup`
installs it into a supported coding agent.

```bash
npx apograph-agents clone https://example.com
cd output/example-com && pnpm install && pnpm dev
```

## Provenance & non-republication policy

Apograph is built for **cleanroom starter scaffolding**: it learns structure — layout, spacing,
type scale, palette, content flow — and gives you a fresh implementation to build on. It is not
a redistribution tool.

**What Apograph does**

- Declares an honest, contactable identity on every request: the `ApographBot` User-Agent
  (`src/crawler/robots.ts`), also recorded in the evidence bundle.
- Retrieves and **enforces** the target's `robots.txt` before the first page request, and
  respects a declared `Crawl-delay`.
- Writes provenance into `.apograph/evidence/manifest.json` (`diagnostics.robots`): which
  agent asked, whether robots.txt was fetched, absent, or unreachable, and any delay honoured.
- Refuses a target explicitly when it is disallowed, is access-restricted, or serves a bot/WAF
  challenge — with an error naming the reason instead of a silent partial crawl.

**What Apograph does not do**

- It does not republish third-party pages, articles, or media as content.
- It does not redistribute assets as a substitute for licensing them.
- It does not attempt to defeat access controls, authentication, paywalls, or bot protection.
- It is not affiliated with, or endorsed by, any site it is pointed at.

**Operator responsibilities.** You are responsible for the target you choose and for what you
publish. Point Apograph at sites you own, at sites whose terms permit crawling, or at simple
sites for structural inspiration — and treat the output as scaffolding, not as a substitute for
the original. `--ignore-robots` exists only for testing against sites you control; using it
does not make a disallowed crawl permissible.

## robots.txt behaviour

| Situation | Behaviour |
|---|---|
| `robots.txt` allows the root | Crawl proceeds |
| `robots.txt` disallows the root | `RobotsDisallowedError` before Chromium launches — no page request, no browser |
| `robots.txt` disallows a discovered link | Recorded as a skip diagnostic (`blocked by robots.txt (Disallow: /path)`) |
| `robots.txt` is absent (404/410) | Treated as "nothing disallowed" |
| `robots.txt` is unreachable (5xx, 401/403, timeout) | Treated as a full disallow (RFC 9309 §2.3.1.4), with the reason in the error |
| `robots.txt` declares `Crawl-delay` | Honoured between page navigations, capped at 10 s |
| `--ignore-robots` | Explicit opt-out for sites you own; recorded as `ignored` in the manifest |

Rules are evaluated per RFC 9309: longest matching pattern wins, `Allow` wins an equal-length
tie, `*` and trailing `$` wildcards are supported, and an agent-specific group overrides `*`.
Selective re-crawl after the evidence gate goes through the same gate.

## Pre-flight inspection (`--dry-run`)

Both `clone` and `crawl` accept `--dry-run`: it runs the crawl — dual-viewport screenshots,
text spans, design tokens, mirrored assets — prints a summary table including the bot-check and
robots verdicts, and exits **without invoking LLM synthesis**. Use it to confirm a target is
reachable, permitted, and clean before spending model tokens.

```bash
npx apograph-agents crawl https://example.com --dry-run
npx apograph-agents clone https://example.com --dry-run
```

## Recommended models

Synthesis is model-bound, so model choice dominates wall-clock time:

| Model type | Examples | Practical guidance |
|---|---|---|
| Fast, high-throughput vision | Anthropic Claude 3.5 Haiku, MiniMax M3.1 Flash | Use for iteration: seconds-per-page behaviour |
| Slower gateway / large models | general-purpose gateway endpoints | Reserve for final fidelity passes; minutes per file |

Override the active model per run with `--model <id>`, or set a default via `apograph config`.

## CLI reference

| Command | Description |
|---|---|
| `apograph crawl <url>` | Crawl evidence only (screenshots, a11y trees, tokens, assets). `--dry-run` inspects without synthesis |
| `apograph plan [dir]` | Generate and review/approve the plan from an evidence bundle |
| `apograph clone <url>` | Full pipeline: crawl → plan → synthesize → verify |
| `apograph resume [dir]` | Resume an interrupted clone from its checkpoint |
| `apograph synthesize <dir>` | Synthesize a project from an approved plan |
| `apograph verify <dir>` | 3-tier verification: build → route smoke → visual diff |
| `apograph clone-verify <url> <dir>` | Compare a clone side-by-side against the live original |
| `apograph status` | Show generated projects under `./output/` |
| `apograph config` | Configure the LLM provider (gateway, Anthropic, OpenAI, Ollama) |
| `apograph doctor` | Environment health check (Node, Chromium, LLM, Ollama) |
| `apograph mcp` \| `serve` | Start the MCP server over stdio for coding agents |
| `apograph setup` | Install the MCP server into your coding agent |

### Critical flags

| Flag | Commands | Description |
|---|---|---|
| `--dry-run` | `clone`, `crawl` | Pre-flight inspection: crawl + mirror assets + extract evidence, print the summary table, exit **without synthesis** |
| `--ignore-robots` | `clone`, `crawl` | Skip the `robots.txt` check — **sites you own only**; recorded as `ignored` |
| `--user-agent <string>` | `clone`, `crawl` | Override the declared User-Agent sent to the target |
| `--force` | `clone`, `synthesize` | Overwrite the output directory completely instead of merging |
| `--viewport <mode>` | `clone`, `crawl`, `verify`, `synthesize`, `clone-verify` | Viewports to capture/compare: `both`, `desktop`, or `mobile` |
| `--scope <mode>` | `clone`, `crawl` | Crawl scope for subpath URLs: `single`, `subtree`, or `site` |
| `--yes` | `clone`, `plan` | Auto-approve the plan without interactive prompts |
| `--no-review` | `clone`, `plan` | Skip the Gate 1 evidence review (automated filtering only) |
| `--model <id>` | `clone`, `synthesize`, `doctor` | Override the active model ID for the run |
| `--allow-degraded` | `clone`, `synthesize` | Exit 0 even when synthesis used fallback templates |
| `--threshold <number>` | `verify` | Visual mismatch threshold in percent |
| `--max-repair-turns <number>` | `verify` | Maximum repair turns per route |

## LLM configuration

Apograph works with any OpenAI-compatible endpoint, Anthropic, OpenAI, or local Ollama.
Provider resolution order:

| Priority | Condition | Default model |
|---|---|---|
| 1 | `APOGRAPH_BASE_URL` + `APOGRAPH_API_KEY` | Custom gateway |
| 2 | `ANTHROPIC_API_KEY` | claude-3-7-sonnet-latest |
| 3 | `OPENAI_API_KEY` | gpt-4o |
| 4 | Nothing set | Local Ollama (`http://localhost:11434/v1`) |

Optional: `APOGRAPH_MODEL` sets the active model; `APOGRAPH_LLM_TIMEOUT_MS` tunes the per-call timeout.

## Reproducibility

Every claim you can check is a command:

```bash
pnpm install --frozen-lockfile     # dependency graph is pinned by pnpm-lock.yaml
pnpm typecheck                     # tsc --noEmit over src/
pnpm build                         # tsc → dist/
pnpm test                          # tsc + node --test over the full suite
npm pack --dry-run                 # inspect the published tarball contents
node dist/cli.js --help            # the real CLI surface
```

The suite is plain `node:test` (no network): crawler policy, sanitisation, emission hygiene,
compiler repair, evidence-path handling, verification report assembly, and the `robots.txt`
policy — parsing, matching, status mapping, response caps, and the refusal path. Crawl behaviour
against a live site is additionally exercised with `--dry-run`.

## Requirements

- Node.js ≥ 20
- Playwright Chromium: `pnpm exec playwright install chromium`
- An LLM (cloud API key or local Ollama)

## License

MIT
