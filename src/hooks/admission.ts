import { isTentative } from '../memory/formation/evidence.js';
import { EDIT_EVIDENCE } from '../memory/admission.js';
import type { ObservationAdmissionState, ObservationType } from '../types.js';
import { isSignificantKnowledge } from './significance-filter.js';
import type { NormalizedHookInput } from './types.js';

export type HookCaptureCategory =
  | 'file_modify'
  | 'file_read'
  | 'command'
  | 'search'
  | 'memorix_internal'
  | 'unknown';

export type HookAdmissionDecision =
  | { action: 'drop'; reason: string }
  | {
    action: 'store';
    admissionState: ObservationAdmissionState;
    admissionReason: string;
    valueCategory: 'core' | 'contextual' | 'ephemeral';
  };

const FAILURE_PATTERN = /\b(fail(?:ed|ure)?|error|exception|assert(?:ion)?|exit code [1-9]|TypeError|ReferenceError|SyntaxError|ENOENT|ECONNREFUSED|panic)\b/i;
const DECISION_PATTERN = /\b(decision|decided|choose|chosen|because|trade-?off|invariant|root cause|workaround|must|should not)\b/i;
const TASK_PATTERN = /\b(add|implement|fix|refactor|migrate|upgrade|debug|investigate|test|release|deploy|remove)\b/i;
const VALIDATION_PATTERN = /\b(test|tests|vitest|jest|pytest|playwright|cypress|typecheck|lint|build|cargo test|go test)\b/i;
const FOCUSED_VALIDATION_PATTERN = /(?:--run|--filter|--grep|\s-t\s|\.test\.|\.spec\.|::[\w-]+)/i;
const ROUTINE_SUCCESS_PATTERN = /\b(added \d+ packages|up to date|passed|all tests pass|tests? passed|0 failures|success(?:fully)?)\b/i;

// A short project preference can be more useful than a long command trace.
// Retain an explicit setting as a private candidate, never as an approved fact.
export function isExplicitSetting(text: string): boolean {
  return /^(?:remember|we use|always use|记住|本项目用|以后用)[\s,:，：]*(?:[A-Z][A-Z0-9_]{2,})\s*=\s*[^\s?？]+[。.]?$/iu.test(text.trim());
}

function isCandidateType(type: ObservationType): boolean {
  return type === 'decision' ||
    type === 'gotcha' ||
    type === 'problem-solution' ||
    type === 'trade-off' ||
    type === 'why-it-exists';
}

function candidate(
  admissionReason: string,
  valueCategory: 'core' | 'contextual' = 'contextual',
): HookAdmissionDecision {
  return { action: 'store', admissionState: 'candidate', admissionReason, valueCategory };
}

function ephemeral(admissionReason: string): HookAdmissionDecision {
  return { action: 'store', admissionState: 'ephemeral', admissionReason, valueCategory: 'ephemeral' };
}

/**
 * Cheap, deterministic first-pass admission for cross-agent hooks. It never
 * promotes an automatic record directly to durable context: background
 * qualification must still prove a current Code Memory reference.
 */
export function assessHookAdmission(input: {
  hook: NormalizedHookInput;
  category: HookCaptureCategory;
  content: string;
  observationType: ObservationType;
}): HookAdmissionDecision {
  const { hook, category, content, observationType } = input;
  const command = hook.command ?? '';
  const hasFailure = FAILURE_PATTERN.test(content);
  const hasDecision = DECISION_PATTERN.test(content) || isCandidateType(observationType);
  const isValidation = VALIDATION_PATTERN.test(command) || VALIDATION_PATTERN.test(content);
  const isFocusedValidation = FOCUSED_VALIDATION_PATTERN.test(command);
  const isRoutineSuccess = ROUTINE_SUCCESS_PATTERN.test(content);

  // Preserve event provenance before keyword matching. Source code, questions and
  // assistant text may all contain words like "decided", "failed" or "fixed".
  if (category === 'file_modify' && (hook.event === 'post_edit' || hook.event === 'post_tool')) {
    const failed = hook.raw?.isError === true || hook.raw?.is_error === true || hook.raw?.success === false
      || /\b(?:failed|error|denied|not found|could not|did not match)\b|失败|未找到/i.test(hook.toolResult ?? '');
    const completed = hook.event === 'post_edit' || hook.raw?.isError === false || hook.raw?.success === true
      || /\b(?:successfully|written|edited|updated|applied)\b|已修改|成功/i.test(hook.toolResult ?? '');
    return candidate(!failed && completed && hook.filePath ? EDIT_EVIDENCE : 'file edit outcome is unverified');
  }
  if (hook.event === 'user_prompt') {
    if (isExplicitSetting(content)) return candidate('explicit user setting awaits project review', 'core');
    const technical = hasDecision || hasFailure || TASK_PATTERN.test(content) || /修改|修复|实现|测试|部署|升级|配置/.test(content);
    if (isTentative(content)) {
      return technical ? candidate('user proposal or question awaits confirmation')
        : { action: 'drop', reason: 'prompt has no durable technical task signal' };
    }
    if (/\b(?:we decided|decision|we chose)\b|决定|确定采用|最终选择/iu.test(content)) {
      return candidate('user-stated decision awaits explicit project review', 'core');
    }
    return technical ? candidate('user task contains a concrete technical action')
      : { action: 'drop', reason: 'prompt has no durable technical task signal' };
  }
  if (hasFailure) return candidate('automatic capture records an unverified failure signal');

  if (hook.event === 'post_response') {
    return hasDecision || isSignificantKnowledge(content).isSignificant
      ? candidate('assistant-reported outcome awaits independent verification')
      : { action: 'drop', reason: 'response has no durable technical outcome' };
  }

  if (hook.event === 'session_end') {
    // The handler already applies a minimum-content gate for session end.
    // Preserve a compact handoff trace, but keep it out of automatic context
    // until later qualification.
    return candidate('session summary retained for private review');
  }

  if (category === 'command') {
    if (isValidation && isFocusedValidation && !isRoutineSuccess) {
      return candidate('focused validation result retained for private review');
    }
    if (isValidation || isRoutineSuccess) {
      return ephemeral('routine command result retained only as a short-lived trace');
    }
    return ephemeral('command activity retained only as a short-lived trace');
  }

  if (hasDecision) return candidate('possible rationale from tool output awaits review');

  if (category === 'search' || category === 'unknown') {
    return content.length >= 300
      ? ephemeral('unverified automatic activity retained only as a short-lived trace')
      : { action: 'drop', reason: 'automatic activity has insufficient evidence' };
  }

  return { action: 'drop', reason: 'capture category is not eligible for automatic storage' };
}
