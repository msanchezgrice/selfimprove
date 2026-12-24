import Anthropic from '@anthropic-ai/sdk'

/**
 * Total wall-clock budget for one `callClaude` invocation, SDK retries
 * included. Every caller runs inside a Vercel function capped at 300s; the
 * SDK default (10 minutes per attempt, 2 retries) lets a single slow call
 * consume the whole invocation, so the function is killed mid-batch with
 * nothing recorded. 200s leaves the caller ~100s to record the failure and
 * move on. Override per call with `timeoutMs`.
 */
export const DEFAULT_TIMEOUT_MS = 200_000

/**
 * Retries are for fast failures (429 / 5xx / connection resets). They share
 * the `timeoutMs` budget: a deadline signal aborts the attempt in flight and
 * any backoff sleep, so retrying can never extend a call past the budget.
 */
export const DEFAULT_MAX_RETRIES = 2

let _client: Anthropic | null = null

function getClient() {
  if (!_client) {
    // Uses ANTHROPIC_API_KEY env var automatically
    _client = new Anthropic({
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: DEFAULT_MAX_RETRIES,
    })
  }
  return _client
}

export type ClaudeErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'overloaded'
  | 'timeout'
  | 'bad_request'
  | 'refusal'
  | 'max_tokens'
  | 'no_tool_use'
  | 'unknown'

/**
 * Typed failure for a Claude call. `message` is built only from the kind,
 * schema name, HTTP status and request id — never the prompt, the upstream
 * response body or credentials — so it is safe to log or return. The original
 * SDK error is preserved as `cause` for server-side debugging.
 */
export class ClaudeCallError extends Error {
  readonly kind: ClaudeErrorKind
  /** Whether trying the same call again later can reasonably succeed. */
  readonly retryable: boolean
  readonly schemaName: string
  readonly status?: number
  readonly requestId?: string

  constructor(args: {
    kind: ClaudeErrorKind
    retryable: boolean
    schemaName: string
    message: string
    status?: number
    requestId?: string
    cause?: unknown
  }) {
    super(args.message, args.cause === undefined ? undefined : { cause: args.cause })
    this.name = 'ClaudeCallError'
    this.kind = args.kind
    this.retryable = args.retryable
    this.schemaName = args.schemaName
    this.status = args.status
    this.requestId = args.requestId
  }
}

function classifyApiError(err: unknown): { kind: ClaudeErrorKind; retryable: boolean } {
  // Most specific first: the timeout class extends the connection class, and
  // every class below extends APIError.
  if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: 'timeout', retryable: true }
  if (err instanceof Anthropic.APIUserAbortError) return { kind: 'unknown', retryable: false }
  if (err instanceof Anthropic.APIConnectionError) return { kind: 'unknown', retryable: true }
  if (err instanceof Anthropic.AuthenticationError) return { kind: 'auth', retryable: false }
  if (err instanceof Anthropic.PermissionDeniedError) return { kind: 'auth', retryable: false }
  if (err instanceof Anthropic.RateLimitError) return { kind: 'rate_limit', retryable: true }
  if (err instanceof Anthropic.BadRequestError) return { kind: 'bad_request', retryable: false }
  if (err instanceof Anthropic.NotFoundError) return { kind: 'bad_request', retryable: false }
  if (err instanceof Anthropic.UnprocessableEntityError) return { kind: 'bad_request', retryable: false }
  if (err instanceof Anthropic.APIError) {
    const status = err.status
    if (status === 413) return { kind: 'bad_request', retryable: false }
    if (status === 529 || status === 503) return { kind: 'overloaded', retryable: true }
    if (typeof status === 'number' && status >= 500) return { kind: 'unknown', retryable: true }
  }
  return { kind: 'unknown', retryable: false }
}

function toClaudeCallError(
  err: unknown,
  schemaName: string,
  deadline: AbortSignal,
  timeoutMs: number,
): ClaudeCallError {
  if (err instanceof ClaudeCallError) return err

  let { kind, retryable } = classifyApiError(err)
  // Our own deadline firing surfaces as an abort (or as a plain connection
  // error if the transport races it) rather than the SDK's timeout class.
  if (deadline.aborted && !(err instanceof Anthropic.APIError && typeof err.status === 'number')) {
    kind = 'timeout'
    retryable = true
  }

  const status =
    err instanceof Anthropic.APIError && typeof err.status === 'number' ? err.status : undefined
  const requestId = (err instanceof Anthropic.APIError && err.requestID) || undefined

  const detail = [
    kind === 'timeout' ? `no response within ${timeoutMs}ms` : null,
    status !== undefined ? `HTTP ${status}` : null,
    requestId ? `request ${requestId}` : null,
  ]
    .filter(Boolean)
    .join(', ')

  return new ClaudeCallError({
    kind,
    retryable,
    schemaName,
    status,
    requestId,
    message: `Claude call failed for ${schemaName}: ${kind}${detail ? ` (${detail})` : ''}`,
    cause: err,
  })
}

type JsonSchema = {
  type: string
  properties?: Record<string, unknown>
  required?: string[]
  items?: unknown
  [key: string]: unknown
}

interface CallClaudeOptions<T> {
  prompt: string
  system?: string
  schema: JsonSchema
  schemaName: string
  schemaDescription?: string
  model?: string
  maxTokens?: number
  temperature?: number
  /** Total wall-clock budget in ms for this call, retries included. */
  timeoutMs?: number
  /** Max SDK retries for this call (they share `timeoutMs`). */
  maxRetries?: number
}

export async function callClaude<T>({
  prompt,
  system,
  schema,
  schemaName,
  schemaDescription,
  model = 'claude-sonnet-4-6',
  maxTokens = 4096,
  temperature = 0,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
}: CallClaudeOptions<T>): Promise<T> {
  const client = getClient()
  const deadline = AbortSignal.timeout(timeoutMs)

  let response: Anthropic.Messages.Message
  try {
    response = await client.messages.create(
      {
        model,
        max_tokens: maxTokens,
        temperature,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
        tools: [
          {
            name: schemaName,
            description: schemaDescription || `Structured output for ${schemaName}`,
            input_schema: schema as Anthropic.Messages.Tool.InputSchema,
          },
        ],
        tool_choice: { type: 'tool', name: schemaName },
      },
      { timeout: timeoutMs, maxRetries, signal: deadline },
    )
  } catch (err) {
    throw toClaudeCallError(err, schemaName, deadline, timeoutMs)
  }

  // Check stop_reason before reading content: a refusal or truncation can
  // still carry a (partial) tool_use block that must not be trusted.
  if (response.stop_reason === 'refusal') {
    const category = response.stop_details?.category
    throw new ClaudeCallError({
      kind: 'refusal',
      retryable: false,
      schemaName,
      message: `Claude refused the request for ${schemaName}${category ? ` (category: ${category})` : ''}`,
    })
  }

  if (response.stop_reason === 'max_tokens') {
    throw new ClaudeCallError({
      kind: 'max_tokens',
      retryable: false,
      schemaName,
      message: `Claude response hit max_tokens (${maxTokens}) for ${schemaName}`,
    })
  }

  const toolUseBlock = response.content.find(
    (block): block is Anthropic.Messages.ToolUseBlock =>
      block.type === 'tool_use'
  )

  if (!toolUseBlock) {
    throw new ClaudeCallError({
      kind: 'no_tool_use',
      retryable: false,
      schemaName,
      message: `No tool_use block in Claude response for ${schemaName}`,
    })
  }

  return toolUseBlock.input as T
}

export async function callClaudeBatch<T>(
  calls: CallClaudeOptions<T>[]
): Promise<T[]> {
  return Promise.all(calls.map((call) => callClaude(call)))
}
