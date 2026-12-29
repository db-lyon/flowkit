import { performance } from 'node:perf_hooks';
import type { LLMCompletionRequest, LLMCompletionResponse, LLMProvider } from '../task/llm-provider.js';
import { combineSignals, LLMAbortError } from '../task/llm-runner.js';

export interface ModelProviderOptions {
  adapter: 'openai' | 'anthropic' | 'openai-compatible';
  model: string;
  endpoint?: string;
  apiKey?: string;
  maxRequests: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

const maxBytes = 1024 * 1024;

function destination({ adapter, endpoint, apiKey }: ModelProviderOptions): string {
  if (apiKey !== undefined && (typeof apiKey !== 'string' || !/^[!-~]+$/.test(apiKey))) {
    throw new Error('Invalid model API key.');
  }
  if (adapter === 'openai' || adapter === 'anthropic') {
    if (endpoint !== undefined) throw new Error('Hosted model endpoints cannot be overridden.');
    if (!apiKey) throw new Error('Hosted models require an API key.');
    return adapter === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.anthropic.com/v1/messages';
  }
  if (adapter !== 'openai-compatible') throw new Error('Unsupported model adapter.');
  let url: URL;
  try {
    url = new URL(endpoint ?? '');
  } catch {
    throw new Error('A compatible model requires a base URL.');
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new Error('Use an HTTPS or loopback model URL without credentials, query or fragment.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  return url.href;
}

function payload(adapter: ModelProviderOptions['adapter'], model: string, req: LLMCompletionRequest) {
  if (req.model !== undefined && req.model !== model) throw new Error('The configured model cannot be overridden.');
  if (req.tools?.length || (req.toolChoice && req.toolChoice !== 'none')) {
    throw new Error('This text adapter does not support tools.');
  }
  const maxTokens = req.maxTokens ?? 800;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new Error('Invalid output token limit.');
  const instructions = req.system ? [req.system] : [];
  const messages = [];
  for (const message of req.messages ?? (req.prompt !== undefined ? [{ role: 'user' as const, content: req.prompt }] : [])) {
    const { role, content } = message;
    if (typeof content !== 'string' || message.toolCalls?.length || message.toolCallId) {
      throw new Error('This adapter requires text messages.');
    }
    if (role === 'system' && !messages.length) instructions.push(content);
    else if (role === 'user' || role === 'assistant') messages.push({ role, content });
    else throw new Error('Unsupported message role or system message position.');
  }
  if (!messages.length) throw new Error('A model prompt is required.');
  if (req.schema) instructions.push('Return only JSON matching this schema.\n' + JSON.stringify(req.schema));
  const system = instructions.join('\n\n');
  const common = { model, temperature: req.temperature };
  if (adapter === 'anthropic') {
    return { ...common, system: system || undefined, messages, max_tokens: maxTokens, stop_sequences: req.stop };
  }
  return {
    ...common, messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
    [adapter === 'openai' ? 'max_completion_tokens' : 'max_tokens']: maxTokens, stop: req.stop,
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function decode(raw: unknown, anthropic: boolean): LLMCompletionResponse {
  const invalid = new Error('Invalid text completion response.');
  if (!object(raw)) throw invalid;
  let text: string;
  let finish: unknown;
  if (anthropic) {
    if (!Array.isArray(raw.content) || !raw.content.length) throw invalid;
    text = raw.content.map(block => {
      if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') throw invalid;
      return block.text;
    }).join('');
    finish = raw.stop_reason;
  } else {
    const choice = Array.isArray(raw.choices) && raw.choices[0];
    if (!object(choice) || !object(choice.message) || typeof choice.message.content !== 'string' ||
        choice.message.tool_calls || choice.message.function_call || choice.message.refusal) throw invalid;
    text = choice.message.content;
    finish = choice.finish_reason;
  }
  const result: LLMCompletionResponse = { text };
  if (typeof finish === 'string') {
    result.finishReason = finish === 'end_turn' || finish === 'stop_sequence' ? 'stop' :
      finish === 'max_tokens' ? 'length' : finish;
  }
  if (typeof raw.model === 'string') result.model = raw.model;
  if (object(raw.usage)) {
    const input = raw.usage[anthropic ? 'input_tokens' : 'prompt_tokens'];
    const output = raw.usage[anthropic ? 'output_tokens' : 'completion_tokens'];
    if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) result.usage = { inputTokens: input };
    if (typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) (result.usage ??= {}).outputTokens = output;
  }
  return result;
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Model request failed with HTTP ' + response.status + '.');
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read().catch(() => {
        throw new Error('Could not read the model response.');
      });
      if (done) break;
      if (size + value.byteLength > maxBytes) throw new Error('Model response exceeds 1 MiB.');
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
  } catch {
    throw new Error('Model response is not valid JSON.');
  }
}

/** One request allowance and one deadline for every task sharing this provider. */
export function createModelProvider(options: ModelProviderOptions): LLMProvider & { readonly requests: number } {
  const { adapter, model, apiKey, maxRequests, timeoutMs, signal } = options;
  const url = destination(options);
  if (typeof model !== 'string' || !model.trim()) throw new Error('A model name is required.');
  if (!Number.isSafeInteger(maxRequests) || maxRequests <= 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error('Invalid model request or time limit.');
  }
  const anthropic = adapter === 'anthropic';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (anthropic) {
    headers['anthropic-version'] = '2023-06-01';
    headers['x-api-key'] = apiKey!;
  } else if (apiKey) headers.authorization = 'Bearer ' + apiKey;
  const expires = performance.now() + timeoutMs;
  const deadline = AbortSignal.timeout(timeoutMs);
  const lifetime = signal ? combineSignals([signal, deadline]).signal : deadline;
  let requests = 0;
  return {
    signal: lifetime,
    get requests() { return requests; },
    async complete(req) {
      const body = JSON.stringify(payload(adapter, model, req));
      if (Buffer.byteLength(body) > maxBytes) throw new Error('Model request exceeds 1 MiB.');
      const combined = combineSignals([lifetime, req.signal]);
      function check() {
        if (deadline.aborted || performance.now() >= expires) throw new LLMAbortError('Model deadline exceeded.');
        if (combined.signal.aborted) throw new LLMAbortError();
      }
      try {
        check();
        if (requests >= maxRequests) throw new LLMAbortError('Model request limit reached.');
        requests++;
        const response = await fetch(url, {
          method: 'POST', headers, body, signal: combined.signal, redirect: 'error', credentials: 'omit',
        }).catch(() => { throw new Error('Model request failed.'); });
        const result = decode(await readResponse(response), anthropic);
        check();
        return result;
      } catch (error) {
        check();
        throw error;
      } finally {
        combined.cleanup();
      }
    },
  };
}
