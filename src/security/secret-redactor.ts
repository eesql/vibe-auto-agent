const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /(\bFEISHU_APP_SECRET\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]",
  ],
  [
    /(\bapi_key\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
    "$1[REDACTED]",
  ],
  [
    /(\bBearer\s+)\S+/gi,
    "$1[REDACTED]",
  ],
  [
    /(?<![A-Za-z0-9_-])[ut]-[A-Za-z0-9._-]{8,}/g,
    "[REDACTED]",
  ],
];

/**
 * Redacts Feishu app secrets, API keys, Bearer tokens, and u-/t- access tokens from text.
 */
export function redactSecrets(text: string): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
