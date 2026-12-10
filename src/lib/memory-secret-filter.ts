const SENSITIVE_FIELD = String.raw`(?:[A-Za-z0-9]+[_-])*(?:api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|token|auth(?:orization)?|password|passwd|aws[\s_-]*secret[\s_-]*access[\s_-]*key|secret[\s_-]*access[\s_-]*key|secret[\s_-]*key|service[\s_-]*role[\s_-]*key|session[\s_-]*key|database[\s_-]*url|secret|private[\s_-]*key|client[\s_-]*secret|credential|connection[\s_-]*string)`

const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/gi
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`\b(${SENSITIVE_FIELD})\b\s*(?:(?:is)\s+|[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\x60]+)`,
  'gi',
)
const EXPLICIT_SECRET_ASSIGNMENT = new RegExp(
  String.raw`\b${SENSITIVE_FIELD}\b\s*(?:(?:is)\s+|[:=]\s*)`,
  'i',
)
const SENSITIVE_MEMORY_KEY = /(?:^|_)(?:api_key|access_token|refresh_token|token|auth|authorization|password|passwd|aws_secret_access_key|secret_access_key|secret_key|service_role_key|session_key|database_url|secret|private_key|client_secret|credential|connection_string)(?:_|$)/i

const CREDENTIAL_VALUE_PATTERNS = [
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
]

/** Redact recognizable credential values while preserving surrounding chat text. */
export function redactCredentialLikeText(text: string): string {
  let redacted = text.replace(PRIVATE_KEY_BLOCK, '[REDACTED CREDENTIAL]')
  redacted = redacted.replace(SECRET_ASSIGNMENT, (match) => {
    const separatorIndex = match.search(/\s*(?:(?:is)\s+|[:=]\s*)/i)
    return `${match.slice(0, separatorIndex)} [REDACTED CREDENTIAL]`
  })
  for (const pattern of CREDENTIAL_VALUE_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED CREDENTIAL]')
  }
  redacted = redacted.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED CREDENTIAL]')
  return redacted
}

/** True when an extracted fact contains a sensitive field or recognizable credential value. */
export function isCredentialLikeMemory(key: string, value: string): boolean {
  if (SENSITIVE_MEMORY_KEY.test(key)) return true
  if (EXPLICIT_SECRET_ASSIGNMENT.test(value)) return true
  if (PRIVATE_KEY_BLOCK.test(value)) {
    PRIVATE_KEY_BLOCK.lastIndex = 0
    return true
  }
  PRIVATE_KEY_BLOCK.lastIndex = 0
  return CREDENTIAL_VALUE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0
    const found = pattern.test(value)
    pattern.lastIndex = 0
    return found
  }) || /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i.test(value)
}
