import {
  detectHighRiskSkillContent,
  redactSecretsInText,
  sanitizeKnowledgeText as protocolSanitizeKnowledgeText,
  scanForSecrets,
  scanKnowledgeSecrets,
  type SanitizeKnowledgeOptions,
  type SecretFinding,
} from '@tboat/protocol';

export { detectHighRiskSkillContent, scanKnowledgeSecrets };

export interface RedactionResult {
  text: string;
  redactedCount: number;
  matchedRules: string[];
}

export type MemorySensitivityCategory =
  | 'secret'
  | 'private_key'
  | 'db_credential'
  | 'pii'
  | 'prompt_injection'
  | 'invisible_unicode';

export type MemorySensitivitySeverity = 'high' | 'medium';

export interface MemorySensitivityFinding {
  ruleId: string;
  category: MemorySensitivityCategory;
  severity: MemorySensitivitySeverity;
  label: string;
  snippet: string;
}

export interface MemorySensitivityEvaluation {
  blocked: boolean;
  findings: MemorySensitivityFinding[];
  matchedRules: string[];
  reason: string | null;
}

export type SanitizeKnowledgeTextOptions = SanitizeKnowledgeOptions;

export interface SanitizeKnowledgeTextResult {
  text: string;
  blocked: boolean;
  reason: string | null;
  secretFindings: MemorySensitivityFinding[];
  generalizedCount: number;
  generalizedRules: string[];
  generalizedTypes: string[];
}

const GENERALIZED_PII_META: Record<
  string,
  { ruleId: string; label: string; placeholder: string }
> = {
  id_card: {
    ruleId: 'pii_cn_resident_id',
    label: 'Chinese Resident ID number',
    placeholder: '<ID_CARD>',
  },
  ssn: {
    ruleId: 'pii_us_ssn',
    label: 'US Social Security Number',
    placeholder: '<SSN>',
  },
  bank_card: {
    ruleId: 'pii_credit_card',
    label: 'Payment card number',
    placeholder: '<BANK_CARD>',
  },
};

function inferFindingCategory(ruleId: string): MemorySensitivityCategory {
  const lower = ruleId.toLowerCase();
  if (lower.includes('private_key')) return 'private_key';
  if (
    lower.includes('db') ||
    lower.includes('database') ||
    lower.includes('basic_auth')
  ) {
    return 'db_credential';
  }
  if (lower.includes('prompt_injection') || lower.includes('injection')) {
    return 'prompt_injection';
  }
  if (lower.includes('invisible_unicode') || lower.includes('unicode')) {
    return 'invisible_unicode';
  }
  return 'secret';
}

function mapSecretFinding(finding: SecretFinding): MemorySensitivityFinding {
  return {
    ruleId: finding.ruleId,
    category: inferFindingCategory(finding.ruleId),
    severity: 'high',
    label: finding.label,
    snippet: finding.snippet,
  };
}

/**
 * Redacts hardcoded secrets/credentials using `@tboat/protocol`'s unified secret scanner
 * and redactor (preserving benign code/prose and non-secret text).
 *
 * @deprecated Prefer `redactSecretsInText` / `sanitizeKnowledgeText` from `@tboat/protocol` directly.
 */
export function redactSecrets(input: string): RedactionResult {
  if (!input) {
    return {
      text: input,
      redactedCount: 0,
      matchedRules: [],
    };
  }

  const findings = scanForSecrets(input);
  if (findings.length === 0) {
    return {
      text: input,
      redactedCount: 0,
      matchedRules: [],
    };
  }

  return {
    text: redactSecretsInText(input),
    redactedCount: findings.length,
    matchedRules: Array.from(new Set(findings.map((f) => f.ruleId))),
  };
}

/**
 * Backwards-compatible sensitivity evaluator strictly aligned with `@tboat/protocol`'s
 * `sanitizeKnowledgeText`:
 * - Only L0 hard secrets, prompt injections, and dangerous invisible Unicode set `blocked: true` (`severity: 'high'`).
 * - L1 PII types (`id_card`, `ssn`, `bank_card`) are reported as `severity: 'medium'` (auto-generalized, never hard-blocked).
 *
 * @deprecated Prefer `sanitizeKnowledgeText` / `scanKnowledgeSecrets` from `@tboat/protocol` directly.
 */
export function evaluateMemorySensitivity(
  text: string,
): MemorySensitivityEvaluation {
  if (!text || !text.trim()) {
    return { blocked: false, findings: [], matchedRules: [], reason: null };
  }

  const result = protocolSanitizeKnowledgeText(text);
  const findings: MemorySensitivityFinding[] = [];
  const seenRuleIds = new Set<string>();

  for (const finding of result.secretFindings) {
    if (!seenRuleIds.has(finding.ruleId)) {
      seenRuleIds.add(finding.ruleId);
      findings.push(mapSecretFinding(finding));
    }
    if (findings.length >= 10) break;
  }

  if (!result.blocked) {
    for (const type of result.generalizedTypes) {
      const pii = GENERALIZED_PII_META[type];
      if (!pii || seenRuleIds.has(pii.ruleId)) continue;
      seenRuleIds.add(pii.ruleId);
      findings.push({
        ruleId: pii.ruleId,
        category: 'pii',
        severity: 'medium',
        label: pii.label,
        snippet: pii.placeholder,
      });
      if (findings.length >= 10) break;
    }
  }

  const matchedRules = Array.from(seenRuleIds);

  return {
    blocked: result.blocked,
    findings,
    matchedRules,
    reason: result.reason,
  };
}

/**
 * Sanitizes enterprise knowledge text (memories and skills) by delegating directly
 * to `@tboat/protocol`'s unified L0/L1/L2 sanitizer so connector and server share
 * a single source of truth with zero divergent regex logic.
 *
 * @deprecated Prefer `sanitizeKnowledgeText` from `@tboat/protocol` directly.
 */
export function sanitizeKnowledgeText(
  text: string,
  options?: SanitizeKnowledgeTextOptions,
): SanitizeKnowledgeTextResult {
  const result = protocolSanitizeKnowledgeText(text, options);
  const secretFindings = result.secretFindings.map(mapSecretFinding);

  return {
    text: result.text,
    blocked: result.blocked,
    reason: result.reason,
    secretFindings,
    generalizedCount: result.generalizedCount,
    generalizedTypes: [...result.generalizedTypes],
    generalizedRules: [...result.generalizedTypes],
  };
}
