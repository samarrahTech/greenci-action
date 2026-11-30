import { createLLMClient, healDiff, MAX_HEAL_DIFF } from '../src/llm-client';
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

    it('should return static conversion on API error', async () => {
      (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 400 });
      const result = await client.migrateTest!('cy source', 'static code', mockConfig);
      expect(result).toBe('static code');
    });

    it('should return static conversion on fetch error', async () => {
      (global.fetch as jest.Mock).mockRejectedValue(new Error('fail'));
      const result = await client.migrateTest!('cy source', 'static code', mockConfig);
      expect(result).toBe('static code');
    });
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
