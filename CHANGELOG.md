# Changelog

## Unreleased

- Added persistent security remediation records and adversarial regression coverage.
- Added initial filesystem containment and outbound network destination checks.
- Made residual TypeScript errors fail the build verification status.
- Removed shell interpolation from the evidence-directory opener.
- Hardened provider configuration writes with atomic restrictive permissions.
- Added security, contribution, and release-readiness documentation.

## 0.6.0 — 2026-12-23

### Security
- Migrated the LLM stack to AI SDK 6 (`ai@^6.0.352`, `@ai-sdk/openai@^3.0.150`, `@ai-sdk/anthropic@^3.0.150`) and Zod 4 (`zod@^4.6.7`) to clear the production dependency advisories reported against `apograph-agents@0.5.x` (AI SDK 4 / Zod 3 chain).
- Added pnpm overrides for remaining MCP-SDK transitive advisories inside existing semver ranges: `fast-uri >=3.1.9 <4`, `qs >=6.16.1 <7`, `@hono/node-server >=2.1.6 <3`, `hono >=4.13.26 <5`. `pnpm audit --prod --audit-level high` and a clean consumer install report no known vulnerabilities at release time; an audit is point-in-time and does not prove absence of vulnerabilities.

### Changed
- OpenAI-compatible provider paths (gateway, OpenAI, local Ollama) now use the providers' Chat Completions model (`.chat(modelId)`), preserving `/chat/completions` request/response behaviour instead of AI SDK 6's default Responses API. Anthropic keeps the Messages API.
- `maxTokens` renamed to `maxOutputTokens`; the structured-output capability probe uses `generateText` + `Output.object({ schema })` and reads `result.output` (same schema, error capture, and JSON-extraction fallback behaviour).
- Zod 4 schema APIs: two-argument `z.record`, top-level `z.url()`, `z.looseObject()` for evidence records.

### Added
- Provider-integration regression tests (10) covering gateway/OpenAI/Anthropic/local request and response contracts, structured-output and image/vision probes, HTTP 401 → `ProviderAuthError`, and bounded 503 retry/backoff. Test-suite total: 388 tests across 26 suites.
- Migration notes: `docs/ai-sdk-6-zod-4-migration.md`.

### Compatibility
- Node.js >= 20 retained (all 388 tests and the packaged CLI verified on Node 20.20.2 and Node 24).
- No CLI flags, MCP tools, plan schema fields, or public exports removed. `getModel()` gains an optional additive parameter for dependency injection in tests.

## 0.4.0

See `ROADMAP.md` and repository history for prior changes.
