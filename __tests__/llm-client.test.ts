import * as core from '@actions/core';
import {
  createLLMClient,
  healDiff,
  logApiWarnings,
  MAX_API_WARNINGS,
  MAX_ERROR_JSON,
  MAX_HEAL_DIFF,
  resetApiWarnings,
} from '../src/llm-client';
import { ActionConfig, ChangeContext } from '../src/types';

jest.mock('@actions/core');

const mockConfig: ActionConfig = {
  apiKey: 'mock-key-12345',
  llmProvider: 'greenci',
  llmModel: '',
  awsRegion: 'us-east-1',
  testDir: 'e2e',
  baseUrl: 'http://localhost:3000',
  maxRetries: 2,
  autoCommit: true,
  sendPageSnapshot: true,
  greenCIApiUrl: 'https://api.greenci.ai',
  mode: 'generate',
  cypressDir: 'cypress/e2e',
  journeys: '',
};

const mockContext: ChangeContext = {
  routes: [{ path: '/dashboard', file: 'src/pages/Dashboard.tsx', isNew: true }],
  components: [{ name: 'Button', file: 'src/Button.tsx', isNew: false }],
  apiEndpoints: [{ path: '/api/users', method: 'GET', file: 'src/api.ts', isNew: true }],
  modifiedFiles: [
    { filename: 'src/app.ts', status: 'modified', additions: 5, deletions: 2, patch: '+line' },
  ],
  summary: 'test',
};

describe('createLLMClient', () => {
  it('should create a client for greenci provider', () => {
    const client = createLLMClient(mockConfig);
    expect(client).toBeDefined();
    expect(client.generateTests).toBeDefined();
    expect(client.healTest).toBeDefined();
  });

  it('should throw for unimplemented providers instead of silently using the hosted API', () => {
    for (const p of ['bedrock', 'azure-openai', 'ollama'] as const) {
      expect(() => createLLMClient({ ...mockConfig, llmProvider: p })).toThrow('not supported yet');
    }
  });

  it('should create BYO clients when env keys are present', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    process.env.OPENAI_API_KEY = 'sk-test';
    expect(createLLMClient({ ...mockConfig, llmProvider: 'anthropic' })).toBeDefined();
    expect(createLLMClient({ ...mockConfig, llmProvider: 'openai' })).toBeDefined();
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });

  it('should throw a clear error when a BYO env key is missing', () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    expect(() => createLLMClient({ ...mockConfig, llmProvider: 'anthropic' })).toThrow(
      'ANTHROPIC_API_KEY'
    );
    expect(() => createLLMClient({ ...mockConfig, llmProvider: 'openai' })).toThrow(
      'OPENAI_API_KEY'
    );
  });

  it('should throw for unknown provider', () => {
    expect(() =>
      createLLMClient({
        ...mockConfig,
        llmProvider: 'unknown' as unknown as ActionConfig['llmProvider'],
      })
    ).toThrow('Unknown LLM provider');
  });
});

describe('GreenCIClient', () => {
  let client: ReturnType<typeof createLLMClient>;

  beforeEach(() => {
    client = createLLMClient(mockConfig);
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('generateTests', () => {
    it('should call API and return tests on success', async () => {
      const mockTests = [
        { filename: 'e2e/test.spec.ts', code: 'test code', description: 'desc', confidence: 0.9 },
      ];
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ tests: mockTests }),
      });

      const result = await client.generateTests(mockContext, mockConfig);
      expect(result).toEqual({ tests: mockTests });
      expect(global.fetch).toHaveBeenCalledWith(
        'https://api.greenci.ai/v1/generate',
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('sends requirements, repository and project id (GC-246, GC-252)', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ tests: [] }),
      });
      await client.generateTests(
        { ...mockContext, requirements: 'rules' },
        { ...mockConfig, repository: 'acme/shop', projectId: 'p1' }
      );
      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect(body.context.requirements).toBe('rules');
      expect(body.config).toEqual(
        expect.objectContaining({ repository: 'acme/shop', projectId: 'p1' })
      );
    });

    it('leaves requirements and project id out when there are none', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ tests: [] }),
      });
      await client.generateTests(mockContext, mockConfig);
      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect('requirements' in body.context).toBe(false);
      expect('projectId' in body.config).toBe(false);
    });

    it('logs the warnings the API returns', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          tests: [],
          warnings: ['generate: project-id is not on this account'],
        }),
      });
      await client.generateTests(mockContext, mockConfig);
      expect(core.warning).toHaveBeenCalledWith(
        'GreenCI API: generate: project-id is not on this account'
      );
    });

    it('should throw on API error instead of committing mock tests', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => 'boom',
      });
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow(
        'GreenCI test generation failed (HTTP 500)'
      );
    });

    it('returns the decline reason when the API says the diff has nothing to test', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ tests: [], skipped: { reason: 'Only PostHog config changed.' } }),
      });
      await expect(client.generateTests(mockContext, mockConfig)).resolves.toEqual({
        tests: [],
        skippedReason: 'Only PostHog config changed.',
      });
    });

    const noTests502 = () => ({
      ok: false,
      status: 502,
      text: async () =>
        JSON.stringify({
          error: {
            code: 'NO_TESTS_GENERATED',
            message: 'The model did not return usable test code. Please retry.',
          },
        }),
    });

    it('retries once after a 502 NO_TESTS_GENERATED and uses the retry', async () => {
      const mockTests = [{ filename: 'a.spec.ts', code: 'c', description: 'd', confidence: 0.9 }];
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(noTests502())
        .mockResolvedValueOnce({ ok: true, json: async () => ({ tests: mockTests }) });
      await expect(client.generateTests(mockContext, mockConfig)).resolves.toEqual({
        tests: mockTests,
      });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('reports a generation error instead of failing CI when the retry also returns NO_TESTS_GENERATED', async () => {
      (global.fetch as jest.Mock).mockResolvedValue(noTests502());
      const result = await client.generateTests(mockContext, mockConfig);
      expect(result.tests).toEqual([]);
      expect(result.generationError).toContain('no usable test code');
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('still throws on other 502s, without retrying', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => 'Bad Gateway',
      });
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow(
        'GreenCI test generation failed (HTTP 502)'
      );
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('throws when the retry fails with a different error', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(noTests502())
        .mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'quota' });
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow(
        'GreenCI test generation failed (HTTP 429)'
      );
    });

    it('should throw on fetch failure, keeping the original error as cause', async () => {
      const networkError = new Error('Network error');
      (global.fetch as jest.Mock).mockRejectedValue(networkError);
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toMatchObject({
        message: expect.stringContaining('Network error'),
        cause: networkError,
      });
    });
  });

  describe('bootstrapTests', () => {
    it('sends repository and project id, and logs API warnings', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ tests: [], warnings: ['bootstrap: unknown project'] }),
      });
      await client.bootstrapTests!(['Sign in'], [], {
        ...mockConfig,
        repository: 'acme/shop',
        projectId: 'p1',
      });
      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect(body.config).toEqual(
        expect.objectContaining({ repository: 'acme/shop', projectId: 'p1' })
      );
      expect(core.warning).toHaveBeenCalledWith('GreenCI API: bootstrap: unknown project');
    });

    it('keeps the original network error as cause', async () => {
      const networkError = new Error('socket hang up');
      (global.fetch as jest.Mock).mockRejectedValue(networkError);
      await expect(
        client.bootstrapTests!(['Sign up'], [{ url: '/', html: '<h1>Hi</h1>' }], mockConfig)
      ).rejects.toMatchObject({
        message: expect.stringContaining('socket hang up'),
        cause: networkError,
      });
    });
  });

  describe('healTest', () => {
    it('keeps a non-Error rejection as cause', async () => {
      const rejection = { code: 'ECONNRESET' };
      (global.fetch as jest.Mock).mockRejectedValue(rejection);
      await expect(
        client.healTest(
          {
            test: { filename: 'e2e/a.spec.ts', code: 'x', description: 'd', confidence: 1 },
            error: 'boom',
            attempt: 1,
            context: mockContext,
          },
          mockConfig
        )
      ).rejects.toMatchObject({ cause: rejection });
    });

    it('should return healed test on success', async () => {
      const healedTest = {
        filename: 'e2e/healed.spec.ts',
        code: 'healed',
        description: 'healed',
        confidence: 0.9,
      };
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ test: healedTest }),
      });

      const request = {
        test: {
          filename: 'e2e/test.spec.ts',
          code: 'broken',
          description: 'test',
          confidence: 0.5,
        },
        error: 'timeout',
        attempt: 1,
        context: mockContext,
      };
      const result = await client.healTest(request, mockConfig);
      expect(result).toEqual(healedTest);
    });

    /**
     * Regression: the heal payload passed context.routes/components/apiEndpoints
     * through as the objects they are in ChangeContext, while the API declares
     * them as string arrays. Every heal request 400'd with
     * "Expected string, received object" — self-healing, the product's headline
     * feature, was broken on any PR whose diff produced routes or components.
     *
     * It survived because the existing tests here mock fetch and assert only on
     * the RESPONSE. Nothing looked at what was actually sent.
     */
    it('sends the page snapshot as its own field, not inside the error (GC-092)', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          test: { filename: 'e2e/a.spec.ts', code: 'x', description: '', confidence: 1 },
        }),
      });

      await client.healTest(
        {
          test: { filename: 'e2e/a.spec.ts', code: 'broken', description: '', confidence: 0.5 },
          error: 'timeout',
          pageSnapshot: '- textbox "Vendor"',
          attempt: 1,
          context: mockContext,
        },
        mockConfig
      );

      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect(body.error).toBe('timeout');
      expect(body.pageSnapshot).toBe('- textbox "Vendor"');
    });

    it('sends the PR diff so the hosted healer can judge whether the change broke the app', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          test: { filename: 'e2e/a.spec.ts', code: 'x', description: '', confidence: 1 },
        }),
      });

      await client.healTest(
        {
          test: { filename: 'e2e/a.spec.ts', code: 'broken', description: '', confidence: 0.5 },
          error: 'timeout',
          attempt: 1,
          context: {
            ...mockContext,
            modifiedFiles: [
              { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: '+a' },
              { filename: 'src/b.png', status: 'added', additions: 0, deletions: 0 },
              { filename: 'src/c.ts', status: 'modified', additions: 0, deletions: 1, patch: '-c' },
            ],
          },
        },
        mockConfig
      );

      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect(body.context.diff).toBe('+a\n-c');
    });

    it('leaves the diff out when the run has none (bootstrap heals)', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          test: { filename: 'e2e/a.spec.ts', code: 'x', description: '', confidence: 1 },
        }),
      });

      await client.healTest(
        {
          test: { filename: 'e2e/a.spec.ts', code: 'broken', description: '', confidence: 0.5 },
          error: 'timeout',
          attempt: 1,
          context: { routes: [], components: [], apiEndpoints: [], modifiedFiles: [], summary: '' },
        },
        mockConfig
      );

      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect('diff' in body.context).toBe(false);
    });

    it('sends context arrays as strings, matching the API schema', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          test: { filename: 'e2e/a.spec.ts', code: 'x', description: '', confidence: 1 },
        }),
      });

      await client.healTest(
        {
          test: {
            filename: 'e2e/test.spec.ts',
            code: 'broken',
            description: 'test',
            confidence: 0.5,
          },
          error: 'timeout',
          attempt: 1,
          context: mockContext,
        },
        mockConfig
      );

      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      for (const field of ['routes', 'components', 'apiEndpoints', 'changedFiles']) {
        expect(Array.isArray(body.context[field])).toBe(true);
        for (const entry of body.context[field]) {
          expect(typeof entry).toBe('string');
        }
      }
      // Flattened the same way the generate call does it.
      expect(body.context.routes).toEqual(['/dashboard']);
      expect(body.context.components).toEqual(['Button']);
      expect(body.context.apiEndpoints).toEqual(['GET /api/users']);
      // The fields the schema requires as strings must still be strings.
      expect(typeof body.error).toBe('string');
      expect(typeof body.test.code).toBe('string');
    });

    it('sends requirements and attribution, and no model, with the heal (GC-246, GC-252)', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({
          test: { filename: 'e2e/a.spec.ts', code: 'x', description: '', confidence: 1 },
        }),
      });
      await client.healTest(
        {
          test: { filename: 'e2e/a.spec.ts', code: 'broken', description: '', confidence: 0.5 },
          error: 'timeout',
          attempt: 1,
          context: { ...mockContext, requirements: '### Journeys (from the workflow)\nx' },
        },
        { ...mockConfig, llmModel: 'some-model', repository: 'acme/shop', projectId: 'p1' }
      );
      const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
      expect(body.context.requirements).toBe('### Journeys (from the workflow)\nx');
      expect(body.config).toEqual({ repository: 'acme/shop', projectId: 'p1' });
    });

    it('should throw on API failure so the heal attempt is not silently wasted', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => '',
      });
      const originalTest = {
        filename: 'e2e/test.spec.ts',
        code: 'original',
        description: 'test',
        confidence: 0.5,
      };
      await expect(
        client.healTest(
          { test: originalTest, error: 'err', attempt: 1, context: mockContext },
          mockConfig
        )
      ).rejects.toThrow('GreenCI heal API returned 500');
    });

    it('should throw on network error', async () => {
      (global.fetch as jest.Mock).mockRejectedValue(new Error('fail'));
      const originalTest = {
        filename: 'e2e/test.spec.ts',
        code: 'original',
        description: 'test',
        confidence: 0.5,
      };
      await expect(
        client.healTest(
          { test: originalTest, error: 'err', attempt: 1, context: mockContext },
          mockConfig
        )
      ).rejects.toThrow('fail');
    });
  });

  describe('migrateTest', () => {
    it('should return refined code on success', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ code: 'refined code' }),
      });
      const result = await client.migrateTest!('cy source', 'static code', mockConfig);
      expect(result).toBe('refined code');
    });

    it('throws on an API error, so the caller does not take it for a refinement', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 429 });
      await expect(client.migrateTest!('cy source', 'static code', mockConfig)).rejects.toThrow(
        'returned 429'
      );
    });

    it('logs the warnings the API returns', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ code: 'refined code', warnings: ['migrate: model ignored'] }),
      });
      await client.migrateTest!('cy source', 'static code', mockConfig);
      expect(core.warning).toHaveBeenCalledWith('GreenCI API: migrate: model ignored');
    });
  });

  it('logs the warnings of a successful heal', async () => {
    resetApiWarnings();
    const test = { filename: 'e2e/a.spec.ts', code: 'x', description: 'd', confidence: 1 };
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ test, warnings: ['heal: unknown project'] }),
    });
    await client.healTest({ test, error: 'boom', attempt: 1, context: mockContext }, mockConfig);
    expect(core.warning).toHaveBeenCalledWith('GreenCI API: heal: unknown project');
  });

  describe('error answers', () => {
    const calls: [string, string, () => Promise<unknown>][] = [
      ['generate', 'test generation failed', () => client.generateTests(mockContext, mockConfig)],
      ['bootstrap', 'bootstrap failed', () => client.bootstrapTests!(['Sign in'], [], mockConfig)],
      [
        'heal',
        'heal API returned 500',
        () =>
          client.healTest(
            {
              test: { filename: 'e2e/a.spec.ts', code: 'x', description: 'd', confidence: 1 },
              error: 'boom',
              attempt: 1,
              context: mockContext,
            },
            mockConfig
          ),
      ],
      ['migrate', 'migrate API returned 500', () => client.migrateTest!('cy', 'pw', mockConfig)],
    ];
    const answer = (status: number, body: string) =>
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status, text: async () => body });
    const errorBody = (code: string, message = 'm') =>
      JSON.stringify({ error: { code, message }, warnings: ['model ignored'] });

    beforeEach(() => resetApiWarnings());

    it.each(calls)('%s logs the warnings and still throws', async (_name, message, call) => {
      answer(500, errorBody('LLM_ERROR', 'x'.repeat(400)));
      await expect(call()).rejects.toThrow(message);
      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.warning).toHaveBeenCalledWith('GreenCI API: model ignored');
    });

    it.each(calls)('%s keeps its own error for a non-JSON body', async (_name, message, call) => {
      answer(500, '<html>Bad Gateway</html>');
      await expect(call()).rejects.toThrow(message);
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('logs nothing for an empty body', async () => {
      answer(500, '');
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow(
        'test generation failed (HTTP 500)'
      );
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('keeps the status in the error when the body cannot be read', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => {
          throw new Error('terminated');
        },
      });
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow(
        'test generation failed (HTTP 500). '
      );
    });

    it('puts at most 300 characters of the body in the error', async () => {
      const body = errorBody('LLM_ERROR', 'x'.repeat(400));
      answer(500, body);
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow(
        `(HTTP 500): ${body.slice(0, 300)}. Check that`
      );
    });

    it('reads the warnings of a body at the size limit', async () => {
      const rest = errorBody('LLM_ERROR', '').length;
      answer(500, errorBody('LLM_ERROR', 'x'.repeat(MAX_ERROR_JSON - rest)));
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow('HTTP 500');
      expect(core.warning).toHaveBeenCalledWith('GreenCI API: model ignored');
    });

    it('does not parse a very large body', async () => {
      answer(500, errorBody('LLM_ERROR', 'x'.repeat(MAX_ERROR_JSON)));
      await expect(client.generateTests(mockContext, mockConfig)).rejects.toThrow('HTTP 500');
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('logs a warning once when the retry returns it again', async () => {
      answer(502, errorBody('NO_TESTS_GENERATED'));
      const result = await client.generateTests(mockContext, mockConfig);
      expect(result.generationError).toContain('no usable test code');
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(core.warning).toHaveBeenCalledTimes(1);
    });
  });
});

describe('logApiWarnings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetApiWarnings();
  });

  it('logs at most MAX_API_WARNINGS per run, across calls', () => {
    logApiWarnings({ warnings: ['w1', 'w2', 'w3'] });
    logApiWarnings({ warnings: ['w4', 'w5', 'w6', 'w7'] });
    expect(core.warning).toHaveBeenCalledTimes(MAX_API_WARNINGS);
  });

  it('logs each warning once per run, capped', () => {
    logApiWarnings({ warnings: ['once-only warning', 'once-only warning', 42, 'x'.repeat(900)] });
    logApiWarnings({ warnings: ['once-only warning'] });
    const calls = (core.warning as jest.Mock).mock.calls.map((c) => c[0] as string);
    expect(calls.filter((c) => c.includes('once-only warning'))).toHaveLength(1);
    expect(calls.every((c) => c.length <= 'GreenCI API: '.length + 500)).toBe(true);
  });

  it('drops junk and duplicates before the cap, so a real warning still gets through', () => {
    logApiWarnings({
      warnings: [1, 2, 3, 4, 5, 'dup', 'dup', 'dup', 'dup', 'dup', '', 'real warning'],
    });
    expect(core.warning).toHaveBeenCalledWith('GreenCI API: real warning');
  });

  it('ignores a body without warnings', () => {
    logApiWarnings({ tests: [] });
    logApiWarnings(null);
    logApiWarnings({ warnings: 'not an array' });
    expect(core.warning).not.toHaveBeenCalled();
  });
});

describe('healDiff', () => {
  const ctx = (patches: string[]): ChangeContext => ({
    routes: [],
    components: [],
    apiEndpoints: [],
    modifiedFiles: patches.map((patch, i) => ({
      filename: `f${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch,
    })),
    summary: '',
  });

  it('returns a short diff unchanged', () => {
    expect(healDiff(ctx(['+one', '+two']))).toBe('+one\n+two');
  });

  it('cuts a long diff at a line break and marks it', () => {
    const line = '+' + 'x'.repeat(99);
    const diff = healDiff(ctx([Array(400).fill(line).join('\n')]))!;
    expect(diff.endsWith('\n… (diff truncated)')).toBe(true);
    const kept = diff.slice(0, -'\n… (diff truncated)'.length);
    expect(kept.length).toBeLessThanOrEqual(MAX_HEAL_DIFF);
    expect(kept.split('\n').every((l) => l === line)).toBe(true);
  });

  it('never splits a surrogate pair when one line is longer than the cap', () => {
    const diff = healDiff(ctx(['+' + 'a'.repeat(MAX_HEAL_DIFF - 2) + '😀' + 'b'.repeat(10)]))!;
    const kept = diff.slice(0, -'\n… (diff truncated)'.length);
    expect(kept.length).toBe(MAX_HEAL_DIFF - 1);
    expect(/[\uD800-\uDBFF]$/.test(kept)).toBe(false);
  });
});
