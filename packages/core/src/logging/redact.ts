/**
 * Defence in depth: tokens should never reach logs in the first place,
 * but every log line and run step passes through here anyway.
 */
const PATTERNS: [RegExp, string][] = [
  [/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_***'],
  [/(authorization\s*[:=]\s*)(bearer\s+|basic\s+|token\s+)?[^\s"',}]+/gi, '$1$2***'],
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***:***@'],
  [/(x-access-token:)[^@\s]+/gi, '$1***'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

const SENSITIVE_KEYS = /^(token|password|secret|authorization|cookie|newpassword|currentpassword|tokenciphertext)$/i;

/** Recursively redacts values of sensitive keys and token-looking strings. */
export function redactObject<T>(value: T, depth = 0): T {
  if (depth > 8) return '[depth limit]' as T;
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactObject(v, depth + 1)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEYS.test(k) ? '***' : redactObject(v, depth + 1);
    return out as T;
  }
  return value;
}
