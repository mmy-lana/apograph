/**
 * apograph — Modular LLM provider resolution (Layer 5).
 *
 * Resolution order (each slot: environment first, then persisted config):
 *   1. Custom gateway/proxy: APOGRAPH_BASE_URL + APOGRAPH_API_KEY,
 *      or `apograph config` provider `gateway` (baseUrl + apiKey).
 *   2. Anthropic cloud:      ANTHROPIC_API_KEY,
 *      or config provider `anthropic`.
 *   3. OpenAI cloud:         OPENAI_API_KEY,
 *      or config provider `openai`.
 *   4. Local fallback:       Ollama at http://localhost:11434/v1,
 *      or config provider `ollama` (configurable model name).
 *
 * Environment variables always take precedence over `~/.apograph/config.json`.
 */

import { env } from 'node:process';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import type { LanguageModel } from 'ai';
import { loadApographConfig } from '../commands/config.js';
import type { ApographConfig } from '../commands/config.js';

const LOCAL_OLLAMA_BASE_URL = 'http://localhost:11434/v1';
/** Default local vision model (tuned for 16 GB Apple Silicon / Mac). */
const LOCAL_FALLBACK_MODEL = 'apograph-qwen35:9b-8k';

/** Default cloud model ids per provider. */
const PROVIDER_MODELS = {
  gateway: 'gpt-4o',
  anthropic: 'claude-3-7-sonnet-latest',
  openai: 'gpt-4o',
} as const;

/** The persisted config, read once per process (null when absent). */
const persistedConfig = loadApographConfig();

/** Resolves which provider/alias is active. Pure and injectable for tests. */
export function resolveProvider(
  env: Record<string, string | undefined>,
  config: ApographConfig | null,
): 'gateway' | 'anthropic' | 'openai' | 'local' {
  if (env.APOGRAPH_BASE_URL && env.APOGRAPH_API_KEY) return 'gateway';
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.OPENAI_API_KEY) return 'openai';

  // Environment unset — fall back to the persisted config, if any.
  // `z-ai` is a first-class alias of the OpenAI-compatible gateway (spec s6.2).
  if (config !== null) {
    if (config.provider === 'gateway' || config.provider === 'z-ai') return 'gateway';
    if (config.provider === 'anthropic') return 'anthropic';
    if (config.provider === 'openai') return 'openai';
  }

  return 'local';
}

/** Resolves which provider/alias is active, given the live env and config. */
export function resolveProviderName(): 'gateway' | 'anthropic' | 'openai' | 'local' {
  return resolveProvider(env, persistedConfig);
}

/**
 * Resolves the model id for a provider. Precedence: a non-empty `cliOverride`
 * (the `--model` CLI flag) > `APOGRAPH_MODEL` env > config > default. Pure.
 * An empty override is ignored, preserving the env/config resolution below.
 */
export function resolveModelId(
  provider: 'gateway' | 'anthropic' | 'openai' | 'local',
  env: Record<string, string | undefined> = process.env,
  config: ApographConfig | null = persistedConfig,
  cliOverride?: string,
): string {
  if (cliOverride !== undefined && cliOverride.length > 0) {
    return cliOverride;
  }
  if (env.APOGRAPH_MODEL !== undefined && env.APOGRAPH_MODEL.length > 0) {
    return env.APOGRAPH_MODEL;
  }
  if (config?.model !== undefined && config.model.length > 0) {
    return config.model;
  }
  if (provider === 'local') return LOCAL_FALLBACK_MODEL;
  return PROVIDER_MODELS[provider];
}

/**
 * Optional collaborators for {@link getModel}. All fields default to the live
 * process environment / persisted config, so production callers pass nothing;
 * tests inject a deterministic env/config and a fake fetch implementation.
 */
export interface ModelResolutionOptions {
  env?: Record<string, string | undefined>;
  config?: ApographConfig | null;
  fetch?: typeof fetch;
}

/**
 * Resolves the primary LanguageModel for a role, following the precedence
 * order documented at the top of this module.
 */
export function getModel(options: ModelResolutionOptions = {}): LanguageModel {
  const activeEnv = options.env ?? env;
  const activeConfig = options.config !== undefined ? options.config : persistedConfig;
  const provider = resolveProvider(activeEnv, activeConfig);
  const fetchOption = options.fetch !== undefined ? { fetch: options.fetch } : {};

  if (provider === 'gateway') {
    const baseURL = activeEnv.APOGRAPH_BASE_URL ?? activeConfig?.baseUrl;
    const apiKey = activeEnv.APOGRAPH_API_KEY ?? activeConfig?.apiKey;

    if (baseURL === undefined || apiKey === undefined) {
      throw new Error(
        'Gateway provider is configured incompletely: both a base URL and an ' +
          'API key are required. Run `apograph config` or export ' +
          'APOGRAPH_BASE_URL / APOGRAPH_API_KEY.',
      );
    }

    const gateway = createOpenAI({ baseURL, apiKey, ...fetchOption });
    // Chat Completions keeps compatibility with OpenAI-compatible gateways/Ollama.
    return gateway.chat(resolveModelId('gateway', activeEnv, activeConfig));
  }

  if (provider === 'anthropic') {
    const apiKey = activeEnv.ANTHROPIC_API_KEY ?? activeConfig?.apiKey;
    if (apiKey === undefined) {
      throw new Error(
        'Anthropic provider selected but no API key found. Run `apograph config` ' +
          'or export ANTHROPIC_API_KEY.',
      );
    }

    const anthropic = createAnthropic({ apiKey, ...fetchOption });
    return anthropic(resolveModelId('anthropic', activeEnv, activeConfig));
  }

  if (provider === 'openai') {
    const apiKey = activeEnv.OPENAI_API_KEY ?? activeConfig?.apiKey;
    if (apiKey === undefined) {
      throw new Error(
        'OpenAI provider selected but no API key found. Run `apograph config` ' +
          'or export OPENAI_API_KEY.',
      );
    }

    const openai = createOpenAI({ apiKey, ...fetchOption });
    return openai.chat(resolveModelId('openai', activeEnv, activeConfig));
  }

  // Local dev fallback: Ollama exposes an OpenAI-compatible endpoint.
  const local = createOpenAI({
    baseURL: LOCAL_OLLAMA_BASE_URL,
    apiKey: activeEnv.OLLAMA_API_KEY ?? activeConfig?.apiKey ?? 'ollama',
    ...fetchOption,
  });
  return local.chat(resolveModelId('local', activeEnv, activeConfig));
}

/** High-capability model used for final code synthesis (Layer 5). */
export function getSynthesizerModel(): LanguageModel {
  return getModel();
}

/** Cheap/fast model used for bulk parsing and classification tasks. */
export function getFastParserModel(): LanguageModel {
  return getModel();
}
