import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockCreate = vi.fn()

const mockConstructor = vi.fn()

vi.mock('@anthropic-ai/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sdk')>()
  const Real = actual.default
  const MockAnthropic = vi.fn().mockImplementation(function (options?: unknown) {
    mockConstructor(options)
    return { messages: { create: mockCreate } }
  })
  // Keep the SDK's real typed error classes so `instanceof` checks in the
  // wrapper run against what the SDK actually throws.
  Object.assign(MockAnthropic, {
    APIError: Real.APIError,
    APIConnectionError: Real.APIConnectionError,
    APIConnectionTimeoutError: Real.APIConnectionTimeoutError,
    APIUserAbortError: Real.APIUserAbortError,
    AuthenticationError: Real.AuthenticationError,
    PermissionDeniedError: Real.PermissionDeniedError,
    RateLimitError: Real.RateLimitError,
    BadRequestError: Real.BadRequestError,
    NotFoundError: Real.NotFoundError,
    UnprocessableEntityError: Real.UnprocessableEntityError,
    InternalServerError: Real.InternalServerError,
  })
  return { default: MockAnthropic }
})

describe('callClaude', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Reset the cached _client singleton between tests
    vi.resetModules()
  })

  const schema = {
    type: 'object' as const,
    properties: { answer: { type: 'string' } },
    required: ['answer'],
  }

  it('returns the tool_use block input when present', async () => {
    mockCreate.mockResolvedValue({
      content: [
        { type: 'tool_use', id: 'tu_1', name: 'test_tool', input: { answer: 'hello' } },
      ],
    })

    const { callClaude } = await import('./call-claude')
    const result = await callClaude<{ answer: string }>({
      prompt: 'Say hello',
      schema,
      schemaName: 'test_tool',
    })

    expect(result).toEqual({ answer: 'hello' })
  })

  it('throws when no tool_use block in response', async () => {
    mockCreate.mockResolvedValue({
      content: [
        { type: 'text', text: 'I cannot use the tool' },
      ],
    })

    const { callClaude } = await import('./call-claude')
    await expect(
      callClaude({ prompt: 'Say hello', schema, schemaName: 'test_tool' })
    ).rejects.toThrow('No tool_use block in Claude response for test_tool')
  })

  it('passes correct parameters to Anthropic', async () => {
    mockCreate.mockResolvedValue({
      content: [
        { type: 'tool_use', id: 'tu_1', name: 'my_schema', input: { answer: 'ok' } },
      ],
    })

    const { callClaude } = await import('./call-claude')
    await callClaude({
      prompt: 'Test prompt',
      system: 'You are helpful',
      schema,
      schemaName: 'my_schema',
      schemaDescription: 'A test schema',
      model: 'claude-sonnet-4-6',
      maxTokens: 2048,
      temperature: 0.5,
    })

    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][0]).toEqual({
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      temperature: 0.5,
      system: 'You are helpful',
      messages: [{ role: 'user', content: 'Test prompt' }],
      tools: [
        {
          name: 'my_schema',
          description: 'A test schema',
          input_schema: schema,
        },
      ],
      tool_choice: { type: 'tool', name: 'my_schema' },
    })
  })

  it('throws when response stops due to max_tokens truncation', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'max_tokens',
      content: [{ type: 'tool_use', id: 'tu_1', name: 'test_tool', input: {} }],
    })

    const { callClaude } = await import('./call-claude')
    await expect(
      callClaude({ prompt: 'Say hello', schema, schemaName: 'test_tool', maxTokens: 100 })
    ).rejects.toThrow('Claude response hit max_tokens (100) for test_tool')
  })

  describe('timeouts', () => {
    const ok = {
      content: [{ type: 'tool_use', id: 'tu_1', name: 'test_tool', input: { answer: 'ok' } }],
    }

    it('constructs the client with an explicit timeout and retry cap that fit a 300s function', async () => {
      mockCreate.mockResolvedValue(ok)
      const { callClaude, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_RETRIES } = await import('./call-claude')
      await callClaude({ prompt: 'p', schema, schemaName: 'test_tool' })

      expect(mockConstructor).toHaveBeenCalledWith({
        timeout: DEFAULT_TIMEOUT_MS,
        maxRetries: DEFAULT_MAX_RETRIES,
      })
      // Vercel kills the function at 300s; leave real headroom for the caller.
      expect(DEFAULT_TIMEOUT_MS).toBeLessThanOrEqual(240_000)
      expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(0)
    })

    it('bounds every call (retries included) with a total deadline signal', async () => {
      mockCreate.mockResolvedValue(ok)
      const { callClaude, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_RETRIES } = await import('./call-claude')
      await callClaude({ prompt: 'p', schema, schemaName: 'test_tool' })

      const requestOptions = mockCreate.mock.calls[0][1]
      expect(requestOptions.timeout).toBe(DEFAULT_TIMEOUT_MS)
      expect(requestOptions.maxRetries).toBe(DEFAULT_MAX_RETRIES)
      expect(requestOptions.signal).toBeInstanceOf(AbortSignal)
      expect(requestOptions.signal.aborted).toBe(false)
    })

    it('honours a per-call timeout and retry override', async () => {
      mockCreate.mockResolvedValue(ok)
      const { callClaude } = await import('./call-claude')
      await callClaude({
        prompt: 'p',
        schema,
        schemaName: 'test_tool',
        timeoutMs: 15_000,
        maxRetries: 0,
      })

      const requestOptions = mockCreate.mock.calls[0][1]
      expect(requestOptions.timeout).toBe(15_000)
      expect(requestOptions.maxRetries).toBe(0)
    })

    it('aborts at the deadline and reports a timeout', async () => {
      const { callClaude, ClaudeCallError } = await import('./call-claude')
      const Anthropic = (await import('@anthropic-ai/sdk')).default
      mockCreate.mockImplementation(
        (_body: unknown, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Anthropic.APIUserAbortError()))
          }),
      )

      const err = await callClaude({
        prompt: 'p',
        schema,
        schemaName: 'test_tool',
        timeoutMs: 20,
      }).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(ClaudeCallError)
      expect(err).toMatchObject({ kind: 'timeout', retryable: true, schemaName: 'test_tool' })
    })
  })

  describe('error classification', () => {
    const headers = new Headers({ 'request-id': 'req_123' })

    async function classify(
      makeError: (sdk: typeof import('@anthropic-ai/sdk').default) => unknown,
    ) {
      const { callClaude, ClaudeCallError } = await import('./call-claude')
      const Anthropic = (await import('@anthropic-ai/sdk')).default
      const original = makeError(Anthropic)
      mockCreate.mockRejectedValue(original)
      const err = await callClaude({
        prompt: 'SECRET PROMPT BODY',
        schema,
        schemaName: 'test_tool',
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ClaudeCallError)
      return { err: err as InstanceType<typeof ClaudeCallError>, original }
    }

    it.each([
      [401, 'auth', false],
      [403, 'auth', false],
      [429, 'rate_limit', true],
      [400, 'bad_request', false],
      [404, 'bad_request', false],
      [413, 'bad_request', false],
      [422, 'bad_request', false],
      [529, 'overloaded', true],
      [503, 'overloaded', true],
      [500, 'unknown', true],
    ] as const)('maps HTTP %i to kind %s (retryable=%s)', async (status, kind, retryable) => {
      const { err, original } = await classify((sdk) =>
        sdk.APIError.generate(
          status,
          { type: 'error', error: { type: 'some_error', message: 'upstream detail' } },
          undefined,
          headers,
        ),
      )
      expect(err.kind).toBe(kind)
      expect(err.retryable).toBe(retryable)
      expect(err.status).toBe(status)
      expect(err.schemaName).toBe('test_tool')
      expect(err.cause).toBe(original)
    })

    it('maps an SDK request timeout to kind timeout', async () => {
      const { err } = await classify((sdk) => new sdk.APIConnectionTimeoutError())
      expect(err).toMatchObject({ kind: 'timeout', retryable: true })
    })

    it('maps a connection failure to a retryable unknown error', async () => {
      const { err } = await classify(
        (sdk) => new sdk.APIConnectionError({ message: 'socket hang up' }),
      )
      expect(err).toMatchObject({ kind: 'unknown', retryable: true })
    })

    it('maps a non-SDK error to a non-retryable unknown error', async () => {
      const { err, original } = await classify(() => new TypeError('boom'))
      expect(err).toMatchObject({ kind: 'unknown', retryable: false })
      expect(err.cause).toBe(original)
    })

    it('never puts the prompt, the upstream body or the API key in the message', async () => {
      const prev = process.env.ANTHROPIC_API_KEY
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key-value'
      try {
        const { err } = await classify((sdk) =>
          sdk.APIError.generate(
            400,
            {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'echo SECRET PROMPT BODY sk-ant-test-key-value',
              },
            },
            undefined,
            headers,
          ),
        )
        expect(err.message).not.toContain('SECRET PROMPT BODY')
        expect(err.message).not.toContain('sk-ant-test-key-value')
        expect(err.message).toContain('test_tool')
        expect(err.message).toContain('400')
      } finally {
        if (prev === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = prev
      }
    })
  })

  describe('response validation', () => {
    it('reports a refusal explicitly instead of a missing tool_use block', async () => {
      mockCreate.mockResolvedValue({
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cyber', explanation: 'policy' },
        content: [],
      })

      const { callClaude, ClaudeCallError } = await import('./call-claude')
      const err = await callClaude({ prompt: 'p', schema, schemaName: 'test_tool' }).catch(
        (e: unknown) => e,
      )

      expect(err).toBeInstanceOf(ClaudeCallError)
      expect(err).toMatchObject({ kind: 'refusal', retryable: false, schemaName: 'test_tool' })
      expect((err as Error).message).toContain('refus')
      expect((err as Error).message).not.toContain('No tool_use block')
    })

    it('reports a refusal even when a partial tool_use block is present', async () => {
      mockCreate.mockResolvedValue({
        stop_reason: 'refusal',
        stop_details: null,
        content: [{ type: 'tool_use', id: 'tu_1', name: 'test_tool', input: {} }],
      })

      const { callClaude } = await import('./call-claude')
      await expect(
        callClaude({ prompt: 'p', schema, schemaName: 'test_tool' }),
      ).rejects.toMatchObject({ kind: 'refusal' })
    })

    it('types the max_tokens and missing tool_use failures', async () => {
      const { callClaude } = await import('./call-claude')

      mockCreate.mockResolvedValue({
        stop_reason: 'max_tokens',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'test_tool', input: {} }],
      })
      await expect(
        callClaude({ prompt: 'p', schema, schemaName: 'test_tool' }),
      ).rejects.toMatchObject({ kind: 'max_tokens', retryable: false })

      mockCreate.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'x' }] })
      await expect(
        callClaude({ prompt: 'p', schema, schemaName: 'test_tool' }),
      ).rejects.toMatchObject({ kind: 'no_tool_use', retryable: false })
    })
  })

  it('callClaudeBatch runs calls in parallel', async () => {
    mockCreate
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'tu_1', name: 'a', input: { answer: 'first' } }],
      })
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'tu_2', name: 'b', input: { answer: 'second' } }],
      })

    const { callClaudeBatch } = await import('./call-claude')
    const results = await callClaudeBatch<{ answer: string }>([
      { prompt: 'First', schema, schemaName: 'a' },
      { prompt: 'Second', schema, schemaName: 'b' },
    ])

    expect(results).toEqual([{ answer: 'first' }, { answer: 'second' }])
    expect(mockCreate).toHaveBeenCalledTimes(2)
  })
})
