# AI SDK 6 + Zod 4 migration notes (branch `chore/ai-sdk-zod-migration`)

Prepared 2026-12-23 for owner review. **Not merged, not published.** Branch base: `main` at `912c647` (`apograph-agents@0.5.1`).

## Why this migration

The published `apograph-agents@0.5.1` resolves a vulnerable AI SDK v4 dependency chain. A clean consumer install audited
with `npm audit --omit=dev` reported 9 high advisories (`@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/provider-utils`,
`@ai-sdk/react`, `@ai-sdk/ui-utils`, `ai`, `jsondiffpatch`, `zod`). The fixes exist only in newer majors; this branch
performs the dependency upgrade and the required code/test changes.

Target chosen: **AI SDK 6** (`ai ^6.0.352`, `@ai-sdk/openai ^3.0.150`, `@ai-sdk/anthropic ^3.0.150`) + **Zod ^4.6.7**.
Rationale: AI SDK 6 is the newest secure line that keeps the package's existing **Node ≥ 20** support. AI SDK 7 is also
secure but requires Node ≥ 22 (a breaking runtime requirement). Providers 3.x / provider-utils 4.x / ai 6.x are all
above the advisory fix thresholds and were published/updated 2026-12-21.

Official documentation reviewed:
- AI SDK migration guide 4.x → 5.0: https://ai-sdk.dev/docs/migration-guides/migration-guide-5-0
- AI SDK migration guide 5.x → 6.0: https://ai-sdk.dev/docs/migration-guides/migration-guide-6-0
- AI SDK migration guide 6.x → 7.0 (evaluated; not taken): https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0
- Zod 4 changelog: https://raw.githubusercontent.com/colinhacks/zod/main/packages/docs/content/v4/changelog.mdx

## Breaking changes identified and handling

| Change | Source | Handling in this branch |
|---|---|---|
| `maxTokens` renamed `maxOutputTokens` | AI SDK 5 | Replaced in `src/config/validate.ts`, `src/synthesizer/llm.ts`, `src/commands/doctor.ts` |
| `generateObject` deprecated; use `generateText` + `output: Output.object({ schema })` | AI SDK 6 | Capability probe rewritten to `generateText({ output: Output.object(...) })` and reads `result.output`; behaviour (boolean `ok` check, error capture) preserved |
| OpenAI provider package callable now defaults to the **Responses API** (`/responses`) | AI SDK 6 provider 3.x (verified against live request-building) | `src/config/models.ts` explicitly calls `.chat(modelId)` so gateway, OpenAI and Ollama keep sending **Chat Completions** (`/chat/completions`) as on AI SDK 4. This preserves OpenAI-compatible gateway/Ollama compatibility |
| `system` → `instructions` | Rename applies to `ToolLoopAgent` in AI SDK 6; core `generateText` keeps `system` (verified in `ai@6.0.352` type definitions and request tests) | `generateText` calls keep `system`; no v7-only option used |
| Model test stubs must implement specification v2/v3; V1 models are rejected (`AI_UnsupportedModelVersionError`) | AI SDK 5/6 | Test-only `mockModel` helpers in `tests/llm.test.ts` and `tests/config.test.ts` now expose a V3 model whose fake `doGenerate` normalizes legacy fixture payloads into V3 results. No production behaviour involved |
| Message image parts renamed `mimeType` → `mediaType` | AI SDK 5 | The project passes data URLs; `ImagePart` accepts `image: DataContent | URL` and `mediaType` is optional, so data-URL image parts are unchanged. Vision request bodies verified for all four providers |
| Provider packages `@ai-sdk/*` 1.x → 3.x; `ai` 4.x → 6.x | AI SDK 5/6 version table | `package.json` dependency ranges updated. No `@ai-sdk/react`/`ui-utils` dependency exists in this project (CLI only); the audit found them transitively through `ai@4` only |
| Zod 4: `z.record(valueType)` single-argument form removed | Zod 4 changelog | `z.record(z.string(), valueType)` in `src/plan/schema.ts` and `src/plan/generator.ts` |
| Zod 4: `z.string().url()` deprecated in favour of top-level `z.url()` | Zod 4 changelog | Replaced in schema/generator/mcp server |
| Zod 4: `.passthrough()` deprecated in favour of `z.looseObject()` | Zod 4 changelog | Evidence schemas in `src/plan/generator.ts` moved to `z.looseObject(...)` (same unknown-key acceptance) |
| `z.record` / `.superRefine` / `ctx.addIssue` notes | Zod 4 changelog | `superRefine` + `z.ZodIssueCode.custom` still typecheck and behave identically with zod 4.6.7; left intact to minimise risk |
| Zod 4 peer requirement `>=4.1.8` | AI SDK 5/6 | `zod ^4.6.7` installed (also fixes the zod memory-exhaustion advisory `<4.6.6`) |

## Additional changes (no public API break)

- `getModel()` gained an **optional** `ModelResolutionOptions` argument (`env`, `config`, `fetch`) used only by the new
  integration tests. `getModel()` with no arguments behaves exactly as before; `getSynthesizerModel()` and
  `getFastParserModel()` are untouched.
- `pnpm-workspace.yaml` overrides added for the remaining MCP-SDK transitive advisories inside their existing semver
  ranges: `fast-uri >=3.1.9 <4`, `qs >=6.16.1 <7`, `@hono/node-server >=2.1.6 <3`, `hono >=4.13.26 <5`. Existing
  overrides (`cross-spawn`, `body-parser`, `jsondiffpatch`) retained.
- Doctor's capability-probe label now says "structured-output probe" instead of naming `generateObject`.
- README test-suite count updated from 378 to 388.

## Provider integration verification

New `tests/provider-integration.test.ts` (10 tests) drives the real `@ai-sdk/openai` and `@ai-sdk/anthropic` provider
packages through `getModel()` with an injected fake `fetch` (no network, no credentials, no live model):

- **gateway** (OpenAI-compatible): `POST http://gateway.test/v1/chat/completions`, `Authorization: Bearer <key>`,
  body `{model: gw-model, max_tokens: 16, messages: [...]}`; structured probe sends `response_format` JSON schema;
  vision sends `image_url` data URL.
- **openai**: `POST https://api.openai.com/v1/chat/completions`, Bearer auth; same structured/vision request shapes.
- **anthropic**: `POST https://api.anthropic.com/v1/messages`, `x-api-key` + `anthropic-version: 2023-06-01`;
  structured output uses `output_config.format` JSON schema; vision uses a base64 image source (`media_type: image/png`).
- **local** (Ollama fallback): `POST http://localhost:11434/v1/chat/completions`, `Authorization: Bearer ollama`,
  model `apograph-qwen35:9b-8k`; same structured/vision request shapes.
- **Error propagation**: a real 401 response through the gateway provider becomes `ProviderAuthError` with no retry;
  two 503 responses followed by success retry boundedly (3 attempts, 3000 ms + 7000 ms backoff) and return files.

## Evidence (2026-12-23, on branch `chore/ai-sdk-zod-migration`)

- `npm run typecheck` — pass (`tsc --noEmit`, TypeScript 5.9.3)
- `npm run build` — pass
- `npm test` — **388/388 pass** (378 existing + 10 new provider-integration tests; 26 suites)
- `pnpm audit --prod --audit-level high` (repo lockfile) — **exit 0, no known vulnerabilities** (was 16: 1 critical/4 high before overrides + 1 high before AI SDK upgrade)
- Fresh consumer install of the packed tarball (`/tmp/apograph-migration-consumer`): installed `ai 6.0.352`, `zod 4.6.7`,
  `@ai-sdk/openai 3.0.150`, `@ai-sdk/anthropic 3.0.150`; `npm audit --omit=dev` — **0 vulnerabilities**;
  `apograph-agents --version` → `0.5.1`, `--help` OK, three bins present; unapproved-plan `synthesize` → exit 1 with
  "The plan is not approved…" (gate unchanged).
- `npm pack` — `apograph-agents-0.5.1.tgz`, **89 files**: only `dist/**`, `README.md`, `LICENSE`, `package.json`;
  no source maps, tests, `.env`, keys, DBs, `node_modules`; entrypoints `dist/cli.js` and `dist/mcp.js` present.
- No live LLM provider call was made (no credentials / network call); provider API compatibility is verified at the
  request/response contract level with fake fetch.

## Not done / owner decision

- Not merged to `main`; no version bump, no git tag, no npm publish. `package.json` version remains `0.5.1` so the
  branch cannot be accidentally published over the existing version. A new version (e.g. `0.6.0` or `0.5.2`) requires
  owner approval.
- Published npm 0.5.1 remains on the old dependencies until a new version is published.
- Node 20 was not exercised locally (host Node 24); AI SDK 6 declares Node ≥18 and the package `engines` stays `>=20`.
- An audit clears documented advisories; it does not prove absence of other vulnerabilities.
