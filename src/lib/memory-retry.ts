export type MemoryRetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; errorType: string; attempts: number }

type RetryOptions = {
  maxAttempts?: number
  baseDelayMs?: number
  wait?: (milliseconds: number) => Promise<void>
  isRetryable?: (error: unknown) => boolean
}

function errorField(error: unknown, field: string): unknown {
  return error && typeof error === 'object' ? (error as Record<string, unknown>)[field] : undefined
}

export function isRetryableMemoryError(error: unknown): boolean {
  const statusCode = errorField(error, 'statusCode')
  if (typeof statusCode === 'number') return statusCode === 408 || statusCode === 429 || statusCode >= 500
  const code = errorField(error, 'code')
  if (typeof code === 'string') {
    if (['P1001', 'P1002', 'P1017', 'P2024', 'P2034', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(code)) return true
    if (/^P\d{4}$/.test(code)) return false
  }
  const name = errorField(error, 'name')
  return name === 'TimeoutError' || name === 'AbortError' || name === 'TypeError'
}

/** Bounded retries with exponential delay; return only a safe error type, never its message. */
export async function retryMemoryOperation<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<MemoryRetryResult<T>> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 200)
  const wait = options.wait ?? ((milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds)))
  const isRetryable = options.isRetryable ?? isRetryableMemoryError

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return { ok: true, value: await operation(), attempts: attempt }
    } catch (error) {
      const errorType = error instanceof Error ? error.name : 'UnknownError'
      if (!isRetryable(error) || attempt === maxAttempts) return { ok: false, errorType, attempts: attempt }
      await wait(baseDelayMs * 2 ** (attempt - 1))
    }
  }

  return { ok: false, errorType: 'UnknownError', attempts: maxAttempts }
}
