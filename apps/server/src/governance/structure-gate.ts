import {
  DEFAULT_LOCALE,
  SKILL_SLUG_REGEX,
  scanKnowledgeSecrets,
  type DeterministicGateReport,
  type GateCheckItem,
  type Locale,
  type SecretFinding,
} from '@tboat/protocol';
import { tServer } from '../lib/i18n.js';

export interface SkillGateInput {
  slug: string;
  name: string;
  description: string;
  content: string;
}

const MIN_CONTENT_LENGTH = 60;

export function runStructureGate(
  input: SkillGateInput,
  locale: Locale = DEFAULT_LOCALE,
): GateCheckItem[] {
  const checks: GateCheckItem[] = [];
  const trimmedContent = input.content.trim();
  const trimmedName = input.name.trim();
  const trimmedDesc = input.description.trim();

  const slugValid = SKILL_SLUG_REGEX.test(input.slug);
  checks.push({
    checkId: 'valid_slug',
    passed: slugValid,
    message: slugValid
      ? tServer(locale, 'gate.valid_slug_passed', { slug: input.slug })
      : tServer(locale, 'gate.valid_slug_failed', { slug: input.slug }),
  });

  const hasMetadata = trimmedName.length >= 2 && trimmedDesc.length >= 5;
  checks.push({
    checkId: 'title_and_description',
    passed: hasMetadata,
    message: hasMetadata
      ? tServer(locale, 'gate.title_and_description_passed')
      : tServer(locale, 'gate.title_and_description_failed'),
  });

  const hasMinLength = trimmedContent.length >= MIN_CONTENT_LENGTH;
  checks.push({
    checkId: 'min_length',
    passed: hasMinLength,
    message: hasMinLength
      ? tServer(locale, 'gate.min_length_passed', {
          length: trimmedContent.length,
        })
      : tServer(locale, 'gate.min_length_failed', {
          length: trimmedContent.length,
          min: MIN_CONTENT_LENGTH,
        }),
  });

  const hasMarkdownHeading =
    /^#\s+\S+/m.test(trimmedContent) ||
    /^---\r?\n[\s\S]+?\r?\n---/m.test(trimmedContent);
  checks.push({
    checkId: 'markdown_heading',
    passed: hasMarkdownHeading,
    message: hasMarkdownHeading
      ? tServer(locale, 'gate.markdown_heading_passed')
      : tServer(locale, 'gate.markdown_heading_failed'),
  });

  const hasActionableSection =
    /^#{2,3}\s+\S+/m.test(trimmedContent) ||
    /^(?:[-*]|\d+\.)\s+\S+/m.test(trimmedContent) ||
    /```[\s\S]*?```/m.test(trimmedContent);
  checks.push({
    checkId: 'actionable_sections',
    passed: hasActionableSection,
    message: hasActionableSection
      ? tServer(locale, 'gate.actionable_sections_passed')
      : tServer(locale, 'gate.actionable_sections_failed'),
  });

  return checks;
}

export interface DeterministicGateOptions {
  /**
   * Precomputed L0 secret/injection findings from an upstream `sanitizeKnowledgeText`
   * pass so callers avoid scanning the same Skill body multiple times.
   */
  precomputedSecretFindings?: ReadonlyArray<SecretFinding>;
}

export function runDeterministicGate(
  input: SkillGateInput,
  locale: Locale = DEFAULT_LOCALE,
  options?: DeterministicGateOptions,
): DeterministicGateReport {
  const secretFindings =
    options?.precomputedSecretFindings !== undefined
      ? [...options.precomputedSecretFindings]
      : scanKnowledgeSecrets(`${input.name}\n${input.description}\n${input.content}`);
  const structureChecks = runStructureGate(input, locale);

  const secretScanPassed = secretFindings.length === 0;
  const structureGatePassed = structureChecks.every((c) => c.passed);

  return {
    passed: secretScanPassed && structureGatePassed,
    secretScanPassed,
    structureGatePassed,
    secretFindings,
    structureChecks,
    checkedAt: new Date().toISOString(),
  };
}
