import Anthropic from '@anthropic-ai/sdk';
import { AnthropicClient } from '../src/providers/anthropic';
import { OpenAIClient } from '../src/providers/openai';
import type { ActionConfig, ChangeContext } from '../src/types';

jest.mock('@actions/core');
jest.mock('@anthropic-ai/sdk');

const config = { llmModel: '', baseUrl: 'http://localhost:3000' } as ActionConfig;
const context: ChangeContext = {
  routes: [],
  components: [],
  apiEndpoints: [],
  modifiedFiles: [],
  summary: '',
};
const fenced = (code: string) => '```tsx\n' + code + '\n```';
const GIVEN = "import { test } from '@playwright/test';\ntest('opens', given);";
const FIXED = GIVEN.replace('given', 'fixed');

const anthropic = (text: string, cutOff: boolean) => {
  const message = {
    content: [{ type: 'text', text }],
    stop_reason: cutOff ? 'max_tokens' : 'end_turn',
  };
  (Anthropic as unknown as jest.Mock).mockImplementation(() => ({
    messages: { stream: () => ({ finalMessage: async () => message }) },
  }));
  return new AnthropicClient('key');
};

const openai = (content: string, cutOff: boolean) => {
  const choice = { message: { content }, finish_reason: cutOff ? 'length' : 'stop' };
  global.fetch = jest
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ choices: [choice] }) });
  return new OpenAIClient('key');
};

describe.each([
  ['anthropic', anthropic],
  ['openai', openai],
])('answers of %s', (_name, answering) => {
  const heal = (content: string, cutOff = false) =>
    answering(content, cutOff).healTest(
      {
        test: { filename: 'a.spec.ts', code: GIVEN, description: '', confidence: 1 },
        error: 'e',
        attempt: 1,
        context,
      },
      config
    );
  const migrate = (content: string, cutOff = false) =>
    answering(content, cutOff).migrateTest('cy', GIVEN, config);
  const both = `It was:\n${fenced(GIVEN)}\nNow:\n${fenced(FIXED)}`;

  it('takes the new spec, not the one it was given', async () => {
    expect((await heal(both)).code).toBe(FIXED);
    expect(await migrate(both)).toBe(FIXED);
  });

  it('fails when the answer has no spec or was cut off', async () => {
    const error = 'the model returned no usable test code';
    await expect(heal('I need the page.')).rejects.toThrow(error);
    await expect(heal(FIXED, true)).rejects.toThrow(error);
    await expect(migrate('I cannot convert it.')).rejects.toThrow(error);
    await expect(migrate(FIXED, true)).rejects.toThrow(error);
  });

  it('keeps the test for a suspected app bug, also when the answer was cut off', async () => {
    const bug =
      '**VERDICT:** {"classification":"app-bug-suspected","confidence":0.8,"reasoning":"500"}';
    const healed = await heal(`${bug}\n${fenced(FIXED)}`, true);
    expect(healed.code).toBe(GIVEN);
    expect(healed.verdict?.classification).toBe('app-bug-suspected');
  });
});
