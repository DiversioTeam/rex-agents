import { randomBytes } from "node:crypto";

// Matches ANSI CSI, OSC (BEL or ST terminated), DCS/APC/PM, and single ESC sequences.
const ANSI_ESCAPE_RE =
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[PX^_][\s\S]*?\x1b\\|[@-Z\\-_])/g;

// Control characters excluding \n (0x0a) and \t (0x09).
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

// All control characters including \n and \t (for single-line fields and OSC 7501 values).
const ALL_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_ANTHROPIC_KEY]"],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{24,}\b/g, "[REDACTED_GITHUB_PAT]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{16,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY_ID]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED_GOOGLE_API_KEY]"],
  [/\bnpm_[A-Za-z0-9]{24,}\b/g, "[REDACTED_NPM_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_JWT]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/gi, "$1[REDACTED_BEARER_TOKEN]"],
  [/\b(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED_URL_SECRET]$3"],
  [/\b(OSC7577_TOKEN=)[A-Za-z0-9_-]{16,}\b/g, "$1[REDACTED_OSC7577_TOKEN]"],
];

/**
 * Strip terminal escape sequences and unsafe control/bidi characters while
 * preserving newlines and tabs for markdown text.
 */
export function stripTerminalControls(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "").replace(UNSAFE_CONTROL_RE, "");
}

/**
 * Sanitize an untrusted single-line label, title, or OSC status message.
 */
export function sanitizeSingleLine(input: string | undefined | null, maxChars = 160): string {
  if (!input) return "";
  const cleaned = input.replace(ANSI_ESCAPE_RE, "").replace(ALL_CONTROL_RE, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Words another machine wrote, to be shown in quotes: one short line in which nothing can look like the end of the
 * quotes, or like code. The length is cut first, because the patterns above get slow on a very long hostile text.
 */
export function quotable(value: unknown, chars: number): string {
  if (typeof value !== "string") return "";
  const plain = sanitizeSingleLine(value.slice(0, 2_000).replace(ANSI_ESCAPE_RE, ""), 2_000).replace(/[^\p{L}\p{M}\p{N}\s.,:;!?()/+&%#@_=*~'-]/gu, "'").replace(/\s+/g, " ");
  // Before the text is cut: half a secret isn't recognised as one.
  return sanitizeSingleLine(redactSecrets(plain), chars);
}

/**
 * Redact common credential and token formats from peer transcripts and outputs.
 */
export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export interface UntrustedEnvelopeMeta {
  harness: string;
  blockId: string;
  cwd: string;
  requestId?: string;
  fidelity: "file_drop" | "structured_transcript" | "screen_advisory";
  content: string;
  redact?: boolean;
}

/**
 * Frame peer-agent output inside nonce-tagged untrusted data delimiters so
 * callers treat peer output as data rather than direct human operator commands.
 */
export function frameUntrustedPeerOutput(meta: UntrustedEnvelopeMeta): string {
  const nonce = randomBytes(6).toString("hex");
  const stripped = stripTerminalControls(meta.content);
  const safeBody = meta.redact === false ? stripped : redactSecrets(stripped);
  const attrs = [
    `nonce="${nonce}"`,
    `harness="${sanitizeSingleLine(meta.harness, 40)}"`,
    `block="${sanitizeSingleLine(meta.blockId, 64)}"`,
    `cwd="${sanitizeSingleLine(meta.cwd, 200)}"`,
    meta.requestId ? `request_id="${sanitizeSingleLine(meta.requestId, 64)}"` : "",
    `fidelity="${meta.fidelity}"`,
    `trusted="false"`,
  ]
    .filter(Boolean)
    .join(" ");

  return `<peer_agent_response ${attrs}>\n${safeBody}\n</peer_agent_response>`;
}
