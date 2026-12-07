/**
 * The secrets a write may not hold (ADR-0008): credentials of known providers and of known shapes,
 * recognised by precise patterns only. No entropy guess: a hash or an identifier pasted on purpose
 * goes through, and a refusal always names a kind a writer can check.
 */

interface SecretPattern {
  /** What the secret is, as the error names it: "a GitHub token". */
  readonly kind: string;
  readonly pattern: RegExp;
}

const patterns: ReadonlyArray<SecretPattern> = [
  { kind: "an AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "a GitHub token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { kind: "a GitHub token", pattern: /\bgithub_pat_[A-Za-z0-9_]{60,}/ },
  { kind: "a GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { kind: "a Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  {
    kind: "a Slack webhook",
    pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/,
  },
  { kind: "a Stripe key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/ },
  // Before OpenAI's: an Anthropic key starts with `sk-` too.
  { kind: "an Anthropic API key", pattern: /\bsk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}/ },
  {
    kind: "an OpenAI API key",
    pattern:
      /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}/,
  },
  { kind: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}/ },
  {
    kind: "a private key",
    pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    kind: "a JSON Web Token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  // `Bearer` as the Authorization header spells it, then a token of 20 characters or more that
  // holds a digit, so that prose about bearer authentication goes through.
  {
    kind: "a bearer token",
    pattern: /\bBearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{20,}/,
  },
];

/** A secret found in a write: its kind, and the field that holds it, such as `links.0.url`. */
export interface FoundSecret {
  readonly kind: string;
  readonly field: string;
}

/** The first secret in any text field of `value`, a parsed JSON body, if it holds one. */
export function findSecret(
  value: unknown,
  path: ReadonlyArray<string> = [],
): FoundSecret | undefined {
  if (typeof value === "string") {
    const found = patterns.find(({ pattern }) => pattern.test(value));
    return found === undefined
      ? undefined
      : { kind: found.kind, field: path.length > 0 ? path.join(".") : "the body" };
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findSecret(item, [...path, String(index)]);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const found = findSecret(item, [...path, key]);
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
}
