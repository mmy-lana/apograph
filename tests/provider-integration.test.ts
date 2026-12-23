/**
 * Provider-integration regression tests (AI SDK 6 + Zod 4 migration).
 *
 * Exercises the real @ai-sdk/openai and @ai-sdk/anthropic provider packages
 * through apograph's own `getModel` resolution, with a fake fetch so no
 * network, credentials, or live model is needed. Covers all four supported
 * provider routes — gateway (OpenAI-compatible), OpenAI, Anthropic and the
 * local Ollama fallback — including structured-output and vision probes,
 * plus provider error propagation into the transient-retry/ProviderAuthError
 * paths.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateText } from 'ai';
import { getModel } from '../dist/config/models.js';
import { probeModelCapabilities } from '../dist/config/validate.js';
import { generateStructuredFilesFromParts, ProviderAuthError } from '../dist/synthesizer/llm.js';

function openAiCompletion(text) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
}

function anthropicMessage(text) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 },
  };
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function recordingFetch(bodyForCall) {
  const calls = [];
  const fetchImpl = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, method: init?.method, headers: init?.headers, body });
    const { status = 200, payload } = bodyForCall(calls.length, { url, body, headers: init?.headers });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

const GATEWAY_ENV = {
  APOGRAPH_BASE_URL: 'http://gateway.test/v1',
  APOGRAPH_API_KEY: 'gw-key',
  APOGRAPH_MODEL: 'gw-model',
};
const OPENAI_ENV = { OPENAI_API_KEY: 'oa-key', APOGRAPH_MODEL: 'gpt-test' };
const ANTHROPIC_ENV = { ANTHROPIC_API_KEY: 'an-key', APOGRAPH_MODEL: 'claude-test' };
const LOCAL_ENV = {};

describe('provider integrations — plain text generation', () => {
  test('gateway uses Chat Completions with Bearer auth and configured baseURL', async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: openAiCompletion('pong-gw') }));
    const model = getModel({ env: GATEWAY_ENV, config: null, fetch: fetchImpl });
    const result = await generateText({ model, prompt: 'ping', maxOutputTokens: 16, maxRetries: 0 });

    assert.equal(result.text, 'pong-gw');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://gateway.test/v1/chat/completions');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers.authorization, 'Bearer gw-key');
    const body = JSON.parse(calls[0].body);
    assert.equal(body.model, 'gw-model');
    assert.equal(body.max_tokens, 16);
    assert.equal(body.messages[0].content, 'ping');
  });

  test('openai uses Chat Completions with Bearer auth at api.openai.com', async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: openAiCompletion('pong-oa') }));
    const model = getModel({ env: OPENAI_ENV, config: null, fetch: fetchImpl });
    const result = await generateText({ model, prompt: 'ping', maxOutputTokens: 16, maxRetries: 0 });

    assert.equal(result.text, 'pong-oa');
    assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(calls[0].headers.authorization, 'Bearer oa-key');
    assert.equal(JSON.parse(calls[0].body).model, 'gpt-test');
  });

  test('anthropic uses the Messages API with x-api-key auth', async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: anthropicMessage('pong-an') }));
    const model = getModel({ env: ANTHROPIC_ENV, config: null, fetch: fetchImpl });
    const result = await generateText({ model, prompt: 'ping', maxOutputTokens: 16, maxRetries: 0 });

    assert.equal(result.text, 'pong-an');
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(calls[0].headers['x-api-key'], 'an-key');
    assert.equal(calls[0].headers['anthropic-version'], '2023-06-01');
    const body = JSON.parse(calls[0].body);
    assert.equal(body.model, 'claude-test');
    assert.equal(body.max_tokens, 16);
  });

  test('local fallback targets Ollama on localhost:11434 with the configured fallback model', async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: openAiCompletion('pong-local') }));
    const model = getModel({ env: LOCAL_ENV, config: null, fetch: fetchImpl });
    const result = await generateText({ model, prompt: 'ping', maxOutputTokens: 16, maxRetries: 0 });

    assert.equal(result.text, 'pong-local');
    assert.equal(calls[0].url, 'http://localhost:11434/v1/chat/completions');
    assert.equal(calls[0].headers.authorization, 'Bearer ollama');
    const body = JSON.parse(calls[0].body);
    assert.equal(body.model, 'apograph-qwen35:9b-8k');
  });
});

describe('provider integrations — structured-output and vision probes', () => {
  const openAiLike = [
    ['gateway', GATEWAY_ENV, 'http://gateway.test/v1/chat/completions', 'gw-model'],
    ['openai', OPENAI_ENV, 'https://api.openai.com/v1/chat/completions', 'gpt-test'],
    ['local', LOCAL_ENV, 'http://localhost:11434/v1/chat/completions', 'apograph-qwen35:9b-8k'],
  ];

  for (const [name, env, expectedUrl, expectedModel] of openAiLike) {
    test(`${name}: JSON-schema probe and image part use Chat Completions`, async () => {
      const { fetchImpl, calls } = recordingFetch((callIndex) => ({
        payload: openAiCompletion(callIndex === 1 ? '{"ok": true}' : 'OK'),
      }));
      const model = getModel({ env, config: null, fetch: fetchImpl });
      const capabilities = await probeModelCapabilities(model, { timeoutMs: 5_000 });

      assert.equal(capabilities.structuredOutput, true);
      assert.equal(capabilities.vision, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, expectedUrl);

      const structured = JSON.parse(calls[0].body);
      assert.equal(structured.model, expectedModel);
      assert.equal(structured.response_format.type, 'json_schema');

      const vision = JSON.parse(calls[1].body);
      assert.equal(vision.model, expectedModel);
      const imagePart = vision.messages[0].content.find((part) => part.type === 'image_url');
      assert.ok(imagePart, 'vision request carries an image_url part');
      assert.match(imagePart.image_url.url, /^data:image\/png;base64,/);
      assert.ok(imagePart.image_url.url.includes(TINY_PNG_BASE64));
    });
  }

  test('anthropic: structured output uses output_config and vision uses base64 image source', async () => {
    const { fetchImpl, calls } = recordingFetch((callIndex) => ({
      payload: anthropicMessage(callIndex === 1 ? '{"ok": true}' : 'OK'),
    }));
    const model = getModel({ env: ANTHROPIC_ENV, config: null, fetch: fetchImpl });
    const capabilities = await probeModelCapabilities(model, { timeoutMs: 5_000 });

    assert.equal(capabilities.structuredOutput, true);
    assert.equal(capabilities.vision, true);
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');

    const structured = JSON.parse(calls[0].body);
    assert.equal(structured.output_config.format.type, 'json_schema');

    const vision = JSON.parse(calls[1].body);
    const imagePart = vision.messages[0].content.find((part) => part.type === 'image');
    assert.equal(imagePart.source.type, 'base64');
    assert.equal(imagePart.source.media_type, 'image/png');
    assert.equal(imagePart.source.data, TINY_PNG_BASE64);
  });
});

describe('provider integrations — error propagation through the retry policy', () => {
  test('HTTP 401 from the provider becomes ProviderAuthError without retrying', async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 401,
      payload: { error: { message: 'bad key', type: 'invalid_request_error', code: 'invalid_api_key' } },
    }));
    const model = getModel({ env: GATEWAY_ENV, config: null, fetch: fetchImpl });
    let sleeps = 0;

    await assert.rejects(
      generateStructuredFilesFromParts([{ type: 'text', text: 'x' }], undefined, {
        model,
        sleep: async () => {
          sleeps += 1;
        },
        random: () => 0.5,
      }),
      (error) => error instanceof ProviderAuthError && /bad key/.test(error.message),
    );
    assert.equal(calls.length, 1);
    assert.equal(sleeps, 0);
  });

  test('transient 503 twice then success retries boundedly and returns files', async () => {
    let successes = 0;
    const { fetchImpl, calls } = recordingFetch(() => {
      if (calls.length <= 2) {
        return { status: 503, payload: { error: { message: 'service unavailable', type: 'server_error' } } };
      }
      successes += 1;
      return {
        payload: openAiCompletion('### File: src/pages/Home.tsx\n```tsx\nexport function Home() {}\n```'),
      };
    });
    const model = getModel({ env: GATEWAY_ENV, config: null, fetch: fetchImpl });
    const sleeps = [];

    const files = await generateStructuredFilesFromParts([{ type: 'text', text: 'build' }], undefined, {
      model,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    });

    assert.equal(successes, 1);
    assert.equal(calls.length, 3);
    assert.deepEqual(sleeps, [3000, 7000]);
    assert.equal(files[0].path, 'src/pages/Home.tsx');
  });
});
