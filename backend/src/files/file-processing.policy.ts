/** Default number of receives before a failing message is declared dead; the SQS redrive limit must be one higher. */
export const DEFAULT_PROCESSING_ATTEMPTS = 5;
const MAX_CONFIGURABLE_ATTEMPTS = 20;
const BASE_RETRY_SECONDS = 30;
const MAX_RETRY_SECONDS = 600;

export type FailureDecision =
  | { action: 'retry'; delaySeconds: number }
  | { action: 'fail'; reason: 'permanent' | 'attempts-exhausted' };

/** Reads FILE_PROCESSING_MAX_ATTEMPTS; invalid values fall back to the default instead of disabling retries. */
export function processingAttempts(value: string | undefined = process.env.FILE_PROCESSING_MAX_ATTEMPTS): number {
  if (value === undefined || !/^\d+$/u.test(value.trim())) return DEFAULT_PROCESSING_ATTEMPTS;
  const attempts = Number(value);
  return attempts >= 1 && attempts <= MAX_CONFIGURABLE_ATTEMPTS ? attempts : DEFAULT_PROCESSING_ATTEMPTS;
}

/** SQS reports ApproximateReceiveCount as text; a missing or malformed value counts as the first attempt. */
export function receiveCount(value: string | undefined): number {
  const count = value !== undefined && /^\d+$/u.test(value) ? Number(value) : 1;
  return Math.max(count, 1);
}

/** Exponential backoff: 30 s, 60 s, 120 s... capped at 10 minutes. */
export function retryDelaySeconds(attempt: number): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 10);
  return Math.min(BASE_RETRY_SECONDS * 2 ** exponent, MAX_RETRY_SECONDS);
}

/** A missing object will not appear by retrying, so it fails at once. */
export function isPermanentFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, $metadata } = error as { name?: unknown; $metadata?: { httpStatusCode?: number } };
  return name === 'NoSuchKey' || name === 'NotFound' || $metadata?.httpStatusCode === 404;
}

export function decideFailure(error: unknown, attempt: number, maxAttempts: number = processingAttempts()): FailureDecision {
  if (isPermanentFailure(error)) return { action: 'fail', reason: 'permanent' };
  if (attempt >= maxAttempts) return { action: 'fail', reason: 'attempts-exhausted' };
  return { action: 'retry', delaySeconds: retryDelaySeconds(attempt) };
}
