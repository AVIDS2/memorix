/**
 * Hook Handler
 *
 * Unified entry point for all agent hooks.
 * Architecture: Normalize → Classify → Admit → Store → Respond
 *
 * Design principles (inspired by claude-mem + mcp-memory-service):
 * - Candidate-first: automatic capture is never durable context by default
 * - Tool Taxonomy: declarative policies per tool category
 * - Pattern = classification only: determines observation type, not storage
 */

import { createHash } from 'node:crypto';
import type { ObservationType } from '../types.js';
import {
  assessHookAdmission,
  isExplicitSetting,
  type HookAdmissionDecision,
  type HookCaptureCategory,
} from './admission.js';
import { normalizeHookInput } from './normalizer.js';
import { declinesMemory } from './prompt-privacy.js';
import { createRepairTrace } from './repair-trace.js';
import { capturePersonalPrompt, recallForPrompt } from './prompt-recall.js';
import { containsCredential, sanitizeCredentials } from '../memory/secret-filter.js';
import { PROMPT_RECALL_EVENTS } from '../integrations/registry.js';
import { detectBestPattern, patternToObservationType } from './pattern-detector.js';
import { isSignificantKnowledge, isRetrievedResult, isTrivialCommand } from './significance-filter.js';
import type { AgentName, HookEvent, HookOutput, NormalizedHookInput } from './types.js';
import {
  hookObservationRuntimeOptions,
  readHookStdin,
  resolveHookStdinTimeoutMs,
} from './lifecycle.js';
import { consumePreReadHookStdin } from './ipc-protocol.js';

type HookInjectionMode = 'full' | 'minimal' | 'silent' | 'auto';
type HookContextTarget = 'hook-session-start' | 'hook-user-prompt';

// ─── Constants ───

/** Observation type → emoji mapping (single source of truth) */
export const TYPE_EMOJI: Record<string, string> = {
  'gotcha': '[GOTCHA]', 'decision': '[DECISION]', 'problem-solution': '[FIX]',
  'trade-off': '[TRADEOFF]', 'discovery': '[DISCOVERY]', 'how-it-works': '[INFO]',
  'what-changed': '[CHANGE]', 'why-it-exists': '[WHY]', 'session-request': '[SESSION]',
};

/** Cooldown tracker: eventKey → lastTimestamp */
const cooldowns = new Map<string, number>();
const COOLDOWN_MS = 30_000;

/** Minimum content length for user prompts (short prompts are still valuable) */
const MIN_PROMPT_LENGTH = 20;

/** Max content length (truncate beyond this) */
const MAX_CONTENT_LENGTH = 4000;

function deriveHookActorId(input: NormalizedHookInput): string {
  const material = `${input.agent ?? 'unknown'}\u0000${input.sessionId ?? 'unknown'}`;
  return `hook:${createHash('sha256').update(material).digest('hex').slice(0, 24)}`;
}

/** Truly trivial commands — standalone navigation/inspection only */
const NOISE_COMMANDS = [
  /^(ls|dir|cd|pwd|echo|cat|type|head|tail|wc|which|where|whoami)(\s|$)/i,
  /^(Get-Content|Test-Path|Get-Item|Get-ChildItem|Set-Location|Write-Host)(\s|$)/i,
  /^(Start-Sleep|Select-String|Select-Object|Format-Table|Measure-Object)(\s|$)/i,
  /^(git\s+(status|log|diff|show|branch|remote|stash\s+list))(\s|$)/i,
  /^(npm\s+(list|ls|view|info|outdated|doctor))(\s|$)/i,
  /^(pip\s+(list|show|freeze)|python\s+--?version|node\s+--?version)(\s|$)/i,
  /^(env|printenv|set|export)(\s|$)/i,
];

// ─── Tool Taxonomy ───

/** Tool categories for storage policy */
type ToolCategory = HookCaptureCategory;

/** Storage policy per tool category */
interface StoragePolicy {
  /** always: store if content passes minLength; if_substantial: also require pattern or >200 chars; never: skip */
  store: 'always' | 'if_substantial' | 'never';
  minLength: number;
  defaultType: string;
}

const STORAGE_POLICY: Record<ToolCategory, StoragePolicy> = {
  file_modify:      { store: 'always',         minLength: 50,  defaultType: 'what-changed' },
  command:          { store: 'always',         minLength: 50,  defaultType: 'discovery' },
  file_read:        { store: 'never',          minLength: 0,   defaultType: 'discovery' },
  search:           { store: 'if_substantial', minLength: 500, defaultType: 'discovery' },
  memorix_internal: { store: 'never',          minLength: 0,   defaultType: 'discovery' },
  unknown:          { store: 'if_substantial', minLength: 100, defaultType: 'discovery' },
};

/**
 * Classify a tool by its event type, tool name, and input characteristics.
 */
function classifyTool(input: NormalizedHookInput): ToolCategory {
  // Event-based classification (Windsurf/Cursor send specific events)
  if (input.event === 'post_edit') return 'file_modify';
  if (input.event === 'post_command') return 'command';

  // Tool name-based classification (Claude Code sends PostToolUse for everything)
  const name = (input.toolName ?? '').toLowerCase();

  if (/^(?:mcp__[^_]+__|memorix[.:/])?memorix_/.test(name)) return 'memorix_internal';

  if (/^(write|edit|multi_?edit|multiedittool|create|patch|insert|notebook_?edit)$/i.test(name)) {
    return 'file_modify';
  }
  if (/^(read|read_?file|view|list_?dir)$/i.test(name)) {
    return 'file_read';
  }
  if (/^(bash|shell|terminal|command|run)$/i.test(name) || input.command) {
    return 'command';
  }
  if (/^(search|grep|ripgrep|find_?by_?name|glob)$/i.test(name)) {
    return 'search';
  }

  return 'unknown';
}

/**
 * Strip `cd /path && ` prefix from compound commands.
 * Claude Code often sends `cd /project/dir && npm test 2>&1`.
 */
function extractRealCommand(command: string): string {
  return command.replace(/^cd\s+\S+\s*&&\s*/i, '').trim();
}

/**
 * Check if a command is trivial noise (standalone navigation/inspection).
 */
function isNoiseCommand(command: string): boolean {
  const real = extractRealCommand(command);
  if (NOISE_COMMANDS.some(r => r.test(real))) return true;
  // Filter self-referential commands (inspecting memorix's own data)
  if (/\.memorix[/\\]|observations\.json|memorix.*data/i.test(command)) return true;
  return false;
}

/**
 * Check if an event is in cooldown.
 */
function isInCooldown(eventKey: string): boolean {
  const last = cooldowns.get(eventKey);
  if (!last) return false;
  return Date.now() - last < COOLDOWN_MS;
}

const COOLDOWN_MAX_ENTRIES = 512;

/**
 * Mark an event as triggered (start cooldown).
 */
function markTriggered(eventKey: string): void {
  const now = Date.now();
  if (cooldowns.size >= COOLDOWN_MAX_ENTRIES) {
    for (const [key, ts] of cooldowns) {
      if (now - ts >= COOLDOWN_MS) cooldowns.delete(key);
    }
    if (cooldowns.size >= COOLDOWN_MAX_ENTRIES) {
      const oldest = cooldowns.keys().next().value;
      if (oldest !== undefined) cooldowns.delete(oldest);
    }
  }
  cooldowns.set(eventKey, now);
}

function buildCooldownKey(input: NormalizedHookInput, content: string): string {
  const scope = input.cwd || '';
  if (input.event === 'user_prompt' || input.event === 'post_response') {
    return `${scope}:${input.event}:${input.sessionId}:${content.slice(0, 160)}`;
  }
  return `${scope}:${input.event}:${input.filePath ?? input.command ?? input.toolName ?? 'general'}`;
}

/**
 * Reset all cooldowns (for testing only — in production each hook call is a separate process).
 */
export function resetCooldowns(): void {
  cooldowns.clear();
}

// ─── Content Extraction ───

/**
 * Build content string from normalized input for pattern detection and storage.
 */
function extractContent(input: NormalizedHookInput): string {
  const parts: string[] = [];

  if (input.userPrompt) parts.push(input.userPrompt);
  if (input.aiResponse) parts.push(input.aiResponse);
  if (input.commandOutput) parts.push(input.commandOutput);
  if (input.command) parts.push(`Command: ${extractRealCommand(input.command)}`);
  if (input.filePath) parts.push(`File: ${input.filePath}`);
  if (input.edits) {
    for (const edit of input.edits) {
      parts.push(`Edit: ${edit.oldString} → ${edit.newString}`);
    }
  }

  // Always extract from toolInput — toolResult is often just "File written successfully"
  if (input.toolInput && typeof input.toolInput === 'object') {
    if (input.toolName) parts.push(`Tool: ${input.toolName}`);
    if (input.toolInput.command && !input.command) {
      parts.push(`Command: ${input.toolInput.command as string}`);
    }
    if (input.toolInput.file_path && !input.filePath) {
      parts.push(`File: ${input.toolInput.file_path as string}`);
    }
    if (input.toolInput.content) {
      parts.push(sanitizeCredentials(input.toolInput.content as string).slice(0, 1000));
    }
    if (input.toolInput.old_string || input.toolInput.new_string) {
      const oldStr = (input.toolInput.old_string as string) ?? '';
      const newStr = (input.toolInput.new_string as string) ?? '';
      parts.push(`Edit: ${sanitizeCredentials(oldStr).slice(0, 300)} → ${sanitizeCredentials(newStr).slice(0, 300)}`);
    }
    if (input.toolInput.query) parts.push(`Query: ${input.toolInput.query as string}`);
    if (input.toolInput.regex) parts.push(`Search: ${input.toolInput.regex as string}`);
  }

  if (input.toolResult) parts.push(input.toolResult);

  return sanitizeCredentials(parts.join('\n')).slice(0, MAX_CONTENT_LENGTH);
}

// ─── Observation Building ───

function deriveEntityName(input: NormalizedHookInput): string {
  if (input.filePath) {
    const parts = input.filePath.replace(/\\/g, '/').split('/');
    const filename = parts[parts.length - 1];
    return filename.replace(/\.[^.]+$/, '');
  }
  if (input.toolName) return input.toolName;
  if (input.command) {
    const firstWord = extractRealCommand(input.command).split(/\s+/)[0];
    return firstWord.replace(/[^a-zA-Z0-9-_]/g, '');
  }
  return 'session';
}

function generateTitle(input: NormalizedHookInput, patternType: string): string {
  const maxLen = 60;
  if (input.filePath) {
    const filename = input.filePath.replace(/\\/g, '/').split('/').pop() ?? '';
    const verb =
      patternType === 'problem-solution'
        ? 'Fixed issue in'
        : patternType === 'what-changed'
          ? 'Changed'
          : 'Updated';
    return `${verb} ${filename}`.slice(0, maxLen);
  }
  if (input.command) {
    return sanitizeCredentials(`Ran: ${extractRealCommand(input.command)}`).slice(0, maxLen);
  }
  if (input.userPrompt) {
    return sanitizeCredentials(input.userPrompt).slice(0, maxLen);
  }
  if (input.toolName) {
    const query = (input.toolInput as any)?.query ?? (input.toolInput as any)?.regex ?? '';
    if (query) return sanitizeCredentials(`${input.toolName}: ${query}`).slice(0, maxLen);
    return `Used ${input.toolName}`.slice(0, maxLen);
  }
  return `Activity (${patternType})`;
}

function buildObservation(
  input: NormalizedHookInput,
  content: string,
  category: ToolCategory,
  admission?: Extract<HookAdmissionDecision, { action: 'store' }>,
) {
  const pattern = detectBestPattern(content);
  const policy = STORAGE_POLICY[category] ?? STORAGE_POLICY.unknown;
  const fallbackType = input.filePath ? 'what-changed' : policy.defaultType;
  const obsType: ObservationType = category === 'file_modify'
    ? 'what-changed'
    : (pattern ? patternToObservationType(pattern.type) : fallbackType) as ObservationType;

  return {
    entityName: deriveEntityName(input),
    type: obsType,
    title: generateTitle(input, obsType),
    narrative: content.slice(0, 2000),
    facts: [
      `Agent: ${input.agent}`,
      `Session: ${input.sessionId}`,
      ...(input.filePath ? [`File: ${input.filePath}`] : []),
      ...(input.command ? [`Command: ${extractRealCommand(input.command)}`] : []),
    ],
    concepts: pattern?.matchedKeywords ?? [],
    filesModified: input.filePath ? [input.filePath] : [],
    ...(admission ? {
      valueCategory: admission.valueCategory,
      admissionState: admission.admissionState,
      admissionReason: admission.admissionReason,
      // Automatic capture is private until current code can qualify it for
      // shared project delivery. The opaque actor is stable within a hook session.
      visibility: 'personal' as const,
      createdByAgentId: deriveHookActorId(input),
    } : {}),
  };
}

// ─── Session Start Handler ───

async function getHookInjectionMode(input: NormalizedHookInput): Promise<HookInjectionMode> {
  try {
    const { getBehaviorConfig } = await import('../config/behavior.js');
    const { detectProject } = await import('../project/detector.js');
    const root = input.cwd ? detectProject(input.cwd)?.rootPath ?? input.cwd : undefined;
    return getBehaviorConfig({ projectRoot: root }).sessionInject;
  } catch {
    return 'minimal';
  }
}

/**
 * Assemble the one bounded project brief shared by hook delivery points.
 * Hooks never retrieve a transcript: this returns only the normal Workset.
 */
async function buildHookProjectContext(
  input: NormalizedHookInput,
  task: string,
  target: HookContextTarget,
): Promise<{ prompt: string; hasContinuation: boolean } | null> {
  try {
    const { detectProject } = await import('../project/detector.js');
    const { getProjectDataDir } = await import('../store/persistence.js');
    const { initObservationStore, getObservationStore: getStore } = await import('../store/obs-store.js');
    const { initMiniSkillStore } = await import('../store/mini-skill-store.js');
    const { initSessionStore } = await import('../store/session-store.js');
    const { initAliasRegistry, registerAlias } = await import('../project/aliases.js');
    const { MaintenanceTargetStore } = await import('../runtime/maintenance-targets.js');
    const { buildAutoProjectContext, formatAutoProjectContextPrompt } = await import('../codegraph/auto-context.js');
    const { filterReadableObservations } = await import('../memory/visibility.js');

    const rawProject = detectProject(input.cwd || process.cwd());
    if (!rawProject) return null;
    const dataDir = await getProjectDataDir(rawProject.id);

    initAliasRegistry(dataDir);
    const canonicalId = await registerAlias(rawProject);
    new MaintenanceTargetStore(dataDir).register({
      projectId: canonicalId,
      projectRoot: rawProject.rootPath,
      dataDir,
    });
    await initObservationStore(dataDir);
    await initMiniSkillStore(dataDir);
    await initSessionStore(dataDir);
    const activeObservations = filterReadableObservations(
      await getStore().loadByProject(canonicalId, { status: 'active' }),
      { projectId: canonicalId },
    );
    const context = await buildAutoProjectContext({
      project: { ...rawProject, id: canonicalId },
      dataDir,
      observations: activeObservations,
      task,
      reader: { projectId: canonicalId },
      continuation: 'always',
      ...(input.sessionId
        ? {
            // A native compact recovery is delivered once per host session.
            // Do not echo that same checkpoint back through the generic
            // continuation brief on later events from this session.
            excludeCompactionCheckpointFor: {
              sessionId: input.sessionId,
              agent: input.agent,
            },
          }
        : {}),
      enqueueRefresh: () => import('../runtime/lifecycle.js').then(({ enqueueCodegraphRefresh }) => {
        enqueueCodegraphRefresh({
          dataDir,
          projectId: canonicalId,
          source: target === 'hook-user-prompt' ? 'hook-user-prompt' : 'hook-session-start',
          maxFiles: 5_000,
        });
      }),
      deliveryTarget: target,
    });

    return {
      prompt: formatAutoProjectContextPrompt(context),
      hasContinuation: Boolean(
        context.continuation?.previousSession || (context.continuation?.memories.length ?? 0) > 0,
      ),
    };
  } catch (error) {
    // A context hint must never interrupt the host's turn. The structured
    // error is intentionally kept in stderr for hook diagnostics.
    console.error('[memorix] hook context failed:', (error as Error)?.message ?? error);
    return null;
  }
}

function isCompactSessionStart(input: NormalizedHookInput): boolean {
  return input.event === 'session_start'
    && input.sessionStartReason?.trim().toLowerCase() === 'compact';
}

/**
 * Consume one host-scoped checkpoint at a delivery point the host actually
 * supports. This is intentionally best-effort: a local checkpoint failure
 * must never interfere with the host's native compactor or current turn.
 */
async function consumeCompactContinuation(
  input: NormalizedHookInput,
  task: string,
): Promise<string | undefined> {
  try {
    const { consumeCompactionWorkset } = await import('../memory/compaction.js');
    const workset = await consumeCompactionWorkset(input, { task, maxTokens: 420 });
    return workset?.text;
  } catch (error) {
    console.error('[memorix] compact continuation failed:', (error as Error)?.message ?? error);
    return undefined;
  }
}

/**
 * Claude Code ignores SessionStart systemMessage as model context. Its official
 * UserPromptSubmit output accepts additionalContext, so explicit continuation
 * requests are delivered there instead of relying on a rules-file suggestion.
 */
async function buildPromptContext(input: NormalizedHookInput, resolvedMode?: HookInjectionMode): Promise<string | undefined> {
  if (input.event !== 'user_prompt' || !input.userPrompt?.trim() ||
      !PROMPT_RECALL_EVENTS[input.agent]) {
    return undefined;
  }

  const mode = resolvedMode ?? await getHookInjectionMode(input);
  if (mode === 'silent') return;
  if (mode === 'auto') {
    try {
      const evidence = await recallForPrompt(input);
      if (evidence) return evidence;
    } catch { /* Optional recall must never block the host. */ }
  }
  if (input.agent !== 'claude') return;

  const compactContinuation = await consumeCompactContinuation(input, input.userPrompt);
  if (compactContinuation) {
    return [
      'Memorix recovered one bounded checkpoint after the host compacted this session.',
      'Treat it as background context; current code and the user request win.',
      '',
      compactContinuation,
    ].join('\n');
  }

  const { isContinuationTask, resolveTaskLens } = await import('../codegraph/task-lens.js');
  const continuationRequested = isContinuationTask(input.userPrompt);
  if (continuationRequested && mode !== 'auto') {
    const context = await buildHookProjectContext(input, input.userPrompt, 'hook-user-prompt');
    if (context?.hasContinuation) {
      return [
        'Memorix prepared a bounded prior-work brief for this explicit continuation request.',
        'Treat it as background context; current code wins. Use it before broad Git or file-history archaeology.',
        '',
        context.prompt,
      ].join('\n');
    }
  }

  // Claude Code skills are user-invoked rather than automatically injected.
  // For the narrow cases where prior project context is materially useful,
  // provide a small routing nudge instead of silently adding a broad brief to
  // every prompt. This keeps new feature work quiet while making handoffs and
  // onboarding naturally discover the one-call Autopilot path.
  if (mode !== 'auto' && (continuationRequested || resolveTaskLens(input.userPrompt).id === 'onboarding')) {
    return [
      'Memorix is available for this handoff or continuation.',
      'Before broad file or Git exploration, use memorix_project_context only if prior work is missing. Skip it if the supplied context is sufficient.',
    ].join(' ');
  }

  return undefined;
}

async function handleSessionStart(input: NormalizedHookInput): Promise<{
  observation: ReturnType<typeof buildObservation> | null;
  output: HookOutput;
}> {
  const injectMode = await getHookInjectionMode(input);

  if (injectMode === 'silent') {
    return { observation: null, output: { continue: true } };
  }

  // Codex officially supports SessionStart additionalContext. Deliver the
  // compact checkpoint there, before the generic startup brief can add noise.
  if (input.agent === 'codex' && isCompactSessionStart(input)) {
    const compactContinuation = await consumeCompactContinuation(
      input,
      'Continue after the host compacted the current session.',
    );
    if (compactContinuation) {
      return {
        observation: null,
        output: {
          continue: true,
          systemMessage: [
            'Memorix recovered one bounded checkpoint after the host compacted this session.',
            'Treat it as background context; current code and the user request win.',
            '',
            compactContinuation,
          ].join('\n'),
        },
      };
    }
  }

  if (injectMode === 'auto') return { observation: null, output: { continue: true } };
  let contextSummary = '';
  if (injectMode === 'full') {
    const context = await buildHookProjectContext(input, 'Continue the current task.', 'hook-session-start');
    if (context) contextSummary = `\n\n${context.prompt}`;
  }

  // Build system message based on inject mode
  let systemMessage: string;
  if (injectMode === 'full' && contextSummary) {
    systemMessage = `Previous session context may be available. Use memorix_search when prior project context would materially help. If search reports a fresh project with no Memorix memories yet, treat that as a cold-start signal and do not repeat the search in the same turn.${contextSummary}`;
  } else {
    // minimal: one-line hint, no memory content
    systemMessage = 'Previous session context may be available. Use memorix_search when prior project context would materially help. If search reports a fresh project with no Memorix memories yet, do not repeat the search in the same turn.';
  }

  return {
    observation: null,
    output: { continue: true, systemMessage },
  };
}

// ─── Main Handler: Classify → Policy → Store ───

/**
 * Handle a hook event using the Store-first pipeline.
 *
 * Pipeline: Classify → Policy check → Store → Respond
 * Pattern detection is used for classification only, not storage gating.
 */
export function createTurnCapture() {
  const trace = createRepairTrace();
  return async (input: NormalizedHookInput) => {
    const recovery = trace(input);
    if (!recovery) return handleHookEvent(input);
    const { suite, edit, failed, passed } = recovery;
    const draft = buildObservation({ ...input, command: undefined, filePath: edit },
      suite + ' had ' + failed + ' failing tests. After editing ' + edit + ', the same command reported ' +
      passed + ' passed. Causality unverified.', 'file_modify', {
        action: 'store', admissionState: 'candidate', valueCategory: 'contextual',
        admissionReason: 'Paired test recovery awaits independent verification',
      });
    return { observation: { ...draft, title: 'Test recovery after editing ' + edit }, output: { continue: true } };
  };
}

async function handleHookEventCore(input: NormalizedHookInput): Promise<{
  observation: ReturnType<typeof buildObservation> | null;
  output: HookOutput;
}> {
  const defaultOutput: HookOutput = { continue: true };
  const piPrompt = input.event === 'user_prompt' && (input.agent === 'pi' || input.agent === 'omp');
  if (piPrompt) defaultOutput.memoryAllowed = false;
  if (input.event === 'user_prompt' && (typeof input.userPrompt !== 'string' ||
      declinesMemory(input.userPrompt) || containsCredential(input.userPrompt))) {
    return { observation: null, output: defaultOutput };
  }
  if (piPrompt) defaultOutput.memoryAllowed = true;
  // Do not read or save a prompt against an arbitrary first folder in a multi-root window.
  if (input.agent === 'cursor' && input.event === 'user_prompt' && !input.raw?.cwd &&
      Array.isArray(input.raw?.workspace_roots) && input.raw.workspace_roots.length > 1) {
    return { observation: null, output: defaultOutput };
  }
  const promptMode = input.event === 'user_prompt' && (input.agent === 'claude' || input.agent === 'codex' || input.agent === 'cursor')
    ? await getHookInjectionMode(input) : undefined;
  if (promptMode === 'auto') {
    try {
      if (await capturePersonalPrompt(input)) return { observation: null, output: defaultOutput };
    } catch { return { observation: null, output: defaultOutput }; }
  }
  // Cursor's submit gate supports private capture above, but cannot deliver
  // context. Never turn an unanswered notebook query into a shared observation.
  if (input.agent === 'cursor' && input.event === 'user_prompt') {
    return { observation: null, output: defaultOutput };
  }
  const continuationMessage = await buildPromptContext(input, promptMode);
  const output = continuationMessage
    ? { ...defaultOutput, systemMessage: continuationMessage }
    : defaultOutput;

  // A lookup that just retrieved evidence is not a new project decision.
  if (continuationMessage && input.event === 'user_prompt' &&
      (continuationMessage.startsWith('Private history') ||
       /^(?:what|which|where|when|how many|remind me|还记得|请问)|[?？]\s*$/iu.test(input.userPrompt!.trim()))) {
    return { observation: null, output };
  }
  // BeforeAgent was added for retrieval only. Never expand Gemini capture
  // to include user prompts as a side effect of enabling this event.
  if (input.agent === 'gemini-cli' && input.event === 'user_prompt') return { observation: null, output };
  // ─── Session lifecycle (special handling) ───
  if (input.event === 'session_start') {
    return handleSessionStart(input);
  }
  if (input.event === 'session_end') {
    const endContent = extractContent(input);
    if (endContent.length < 50) {
      return { observation: null, output };
    }
    const draft = buildObservation(input, endContent, 'unknown');
    const admission = assessHookAdmission({
      hook: input,
      category: 'unknown',
      content: endContent,
      observationType: draft.type,
    });
    return {
      observation: admission.action === 'store'
        ? buildObservation(input, endContent, 'unknown', admission)
        : null,
      output,
    };
  }
  if (input.event === 'post_compact') {
    // Post-compaction: acknowledge the event, no observation needed.
    // The real value is the side-effect (runHook pipe) already handled by the plugin.
    return { observation: null, output };
  }

  // ─── Classify & extract ───
  const category = classifyTool(input);
  const policy = STORAGE_POLICY[category] ?? STORAGE_POLICY.unknown;
  const content = extractContent(input);

  // Never-store category (memorix's own tools)
  if (policy.store === 'never') {
    return { observation: null, output };
  }

  // ─── Significance Filter (Cipher-style noise rejection) ───
  // Skip trivial commands (ls, cd, git status, etc.)
  if (category === 'command' && input.command) {
    const realCmd = extractRealCommand(input.command);
    if (isTrivialCommand(realCmd)) {
      return { observation: null, output };
    }
  }

  // Skip retrieved/search results (prevent memory pollution)
  if (isRetrievedResult(content)) {
    return { observation: null, output };
  }

  // Minimum length gate
  const minLen = (input.event === 'user_prompt' || input.event === 'post_response')
    ? MIN_PROMPT_LENGTH
    : policy.minLength;
  if (content.length < minLen && !(input.event === 'user_prompt' && isExplicitSetting(content))) {
    return { observation: null, output };
  }

  // User prompts & AI responses are direct interaction — check significance
  const effectiveStore = (input.event === 'user_prompt' || input.event === 'post_response')
    ? 'always' as const
    : policy.store;

  // ─── Significance check for non-direct interactions ───
  // For tool results and commands, apply significance filter
  if (effectiveStore !== 'always') {
    const significance = isSignificantKnowledge(content);
    if (!significance.isSignificant) {
      return { observation: null, output };
    }
  }

  // For 'if_substantial': require pattern OR content > 200 chars OR significance
  if (effectiveStore === 'if_substantial') {
    const pattern = detectBestPattern(content);
    const significance = isSignificantKnowledge(content);
    if (!pattern && content.length < 200 && !significance.isSignificant) {
      return { observation: null, output };
    }
  }

  // Cooldown (per-file or per-command, not per-tool-category)
  const cooldownKey = buildCooldownKey(input, content);
  if (isInCooldown(cooldownKey)) {
    return { observation: null, output };
  }
  markTriggered(cooldownKey);

  const draft = buildObservation(input, content, category);
  const admission = assessHookAdmission({
    hook: input,
    category,
    content,
    observationType: draft.type,
  });
  return {
    observation: admission.action === 'store'
      ? buildObservation(input, content, category, admission)
      : null,
    output,
  };
}

/** Queue a later scan after an actual file mutation without scanning in the hook. */
async function queueCodegraphRefreshForMutation(input: NormalizedHookInput): Promise<void> {
  if (classifyTool(input) !== 'file_modify') return;
  try {
    const [
      { detectProject },
      { getProjectDataDir },
      { initAliasRegistry, registerAlias },
      { enqueueCodegraphRefresh },
      { MaintenanceTargetStore },
    ] = await Promise.all([
      import('../project/detector.js'),
      import('../store/persistence.js'),
      import('../project/aliases.js'),
      import('../runtime/lifecycle.js'),
      import('../runtime/maintenance-targets.js'),
    ]);
    const project = detectProject(input.cwd || process.cwd());
    if (!project) return;
    const { getResolvedConfig } = await import('../config/resolved-config.js');
    if (getResolvedConfig({ projectRoot: project.rootPath }).codegraph.autoRefresh === 'never') return;
    const dataDir = await getProjectDataDir(project.id);
    initAliasRegistry(dataDir);
    const projectId = await registerAlias(project);
    new MaintenanceTargetStore(dataDir).register({
      projectId,
      projectRoot: project.rootPath,
      dataDir,
    });
    enqueueCodegraphRefresh({
      dataDir,
      projectId,
      source: 'hook-file-mutation',
      maxFiles: 5_000,
    });
  } catch {
    // Hooks remain capture-first even if optional Code Memory scheduling fails.
  }
}

export async function handleHookEvent(input: NormalizedHookInput): Promise<{
  observation: ReturnType<typeof buildObservation> | null;
  output: HookOutput;
}>;
export async function handleHookEvent(input: NormalizedHookInput, options: {
  deferMaintenance?: boolean;
}): Promise<{
  observation: ReturnType<typeof buildObservation> | null;
  output: HookOutput;
}>;
export async function handleHookEvent(input: NormalizedHookInput, options: {
  deferMaintenance?: boolean;
} = {}): Promise<{
  observation: ReturnType<typeof buildObservation> | null;
  output: HookOutput;
}> {
  try {
    return await handleHookEventCore(input);
  } finally {
    // The CLI persists an automatic observation after this function returns.
    // It defers scheduling so a fast worker never scans before that write.
    if (!options.deferMaintenance) await queueCodegraphRefreshForMutation(input);
  }
}

/**
 * Convert Memorix's neutral hook response into the host-specific response
 * schema expected by each supported agent.
 */
export function formatHookOutput(
  agent: AgentName,
  rawEventName: string,
  output: HookOutput,
): Record<string, unknown> {
  if (agent === 'cursor' && rawEventName === 'beforeSubmitPrompt') {
    return { continue: output.continue };
  }
  if (agent === 'codex') {
    const codexOutput: Record<string, unknown> = { continue: output.continue };
    if (output.stopReason) codexOutput.stopReason = output.stopReason;

    // Codex adds SessionStart additionalContext directly to developer context.
    // Capture-only events deliberately stay quiet so automatic memory never
    // becomes a stream of status messages in the agent's working context.
    if ((rawEventName === 'SessionStart' || rawEventName === 'UserPromptSubmit') && output.systemMessage) {
      codexOutput.hookSpecificOutput = {
        hookEventName: rawEventName,
        additionalContext: output.systemMessage,
      };
    }

    return codexOutput;
  }

  if (agent === 'gemini-cli' && rawEventName === 'BeforeAgent') {
    return output.systemMessage ? { hookSpecificOutput: { additionalContext: output.systemMessage } } : {};
  }
  if (PROMPT_RECALL_EVENTS[agent] === 'UserPromptSubmit' && rawEventName === 'UserPromptSubmit' && output.systemMessage) {
    return { continue: output.continue, hookSpecificOutput: { hookEventName: rawEventName, additionalContext: output.systemMessage } };
  }
  if (agent === 'codebuddy' && rawEventName === 'SessionStart') {
    return {
      continue: output.continue,
      ...(output.stopReason ? { reason: output.stopReason } : {}),
      ...(output.systemMessage ? {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: output.systemMessage,
        },
      } : {}),
    };
  }

  // Grok's documented hook contract only gives passive hooks a success exit
  // signal; it does not define a Claude-style additionalContext response.
  // Returning an empty object keeps Memorix capture-only and never changes
  // Grok's prompt, tool, or stop decisions.
  if (agent === 'grok') return {};

  const finalOutput: Record<string, unknown> = { ...output };
  const hookSpecificOutputEvents = new Set([
    'PreToolUse',
    'UserPromptSubmit',
    'PostToolUse',
    'postToolUse',
    'preToolUse',
    'userPromptSubmitted',
  ]);

  if (rawEventName && hookSpecificOutputEvents.has(rawEventName)) {
    const hookSpecificOutput: Record<string, unknown> = { hookEventName: rawEventName };
    if (output.systemMessage) {
      hookSpecificOutput.additionalContext = output.systemMessage;
    } else if (rawEventName === 'UserPromptSubmit') {
      hookSpecificOutput.additionalContext = '';
    }
    finalOutput.hookSpecificOutput = hookSpecificOutput;
  }

  return finalOutput;
}

// ─── Entry Point ───

export interface ExecuteHookRequestOptions {
  agentOverride?: string;
  eventOverride?: string;
  rawInput: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /**
   * 'cli' = short-lived hook process (deferred embedding writes);
   * 'daemon' = resident control-plane process (preserves background embedding mode).
   */
  runtimeMode?: 'cli' | 'daemon';
}

/**
 * Execute one hook request without touching global stdin/stdout streams.
 * Shared by both the CLI `runHook()` entry point and the resident IPC daemon.
 */
export async function executeHookRequest(options: ExecuteHookRequestOptions): Promise<string> {
  const rawInput = options.rawInput.trim();
  if (!rawInput) {
    return JSON.stringify({ continue: true });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    return JSON.stringify({ continue: true });
  }

  if (options.agentOverride) {
    payload._memorix_agent = options.agentOverride;
  }
  if (options.eventOverride) {
    payload._memorix_event = options.eventOverride;
  }

  const effectiveEnv = options.env ? { ...process.env, ...options.env } : process.env;
  const input = normalizeHookInput(payload, effectiveEnv);
  if (!input.cwd && options.cwd) {
    input.cwd = options.cwd;
  }

  try {
    const { captureCompactionCheckpoint } = await import('../memory/compaction.js');
    await captureCompactionCheckpoint(input);
  } catch (checkpointError) {
    // Host-native compaction is authoritative. Checkpoint persistence is an
    // additive recovery layer and must never block it.
    console.error('[memorix] compact checkpoint failed:', (checkpointError as Error)?.message ?? checkpointError);
  }
  const { observation, output } = await handleHookEvent(input, { deferMaintenance: true });

  if (observation) {
    try {
      const { storeObservation, initObservations } = await import('../memory/observations.js');
      const { initObservationStore } = await import('../store/obs-store.js');
      const { initMiniSkillStore: initMSStore } = await import('../store/mini-skill-store.js');
      const { initSessionStore: initSessStore } = await import('../store/session-store.js');
      const { detectProject } = await import('../project/detector.js');
      const { getProjectDataDir } = await import('../store/persistence.js');
      const { initAliasRegistry, registerAlias } = await import('../project/aliases.js');
      const { MaintenanceTargetStore } = await import('../runtime/maintenance-targets.js');

      const rawProject = detectProject(input.cwd || options.cwd || process.cwd());
      if (!rawProject) throw new Error('No .git found');
      const dataDir = await getProjectDataDir(rawProject.id);

      // Resolve to canonical project ID (same as server.ts does)
      initAliasRegistry(dataDir);
      const canonicalId = await registerAlias(rawProject);
      const projectId = canonicalId;
      new MaintenanceTargetStore(dataDir).register({
        projectId,
        projectRoot: rawProject.rootPath,
        dataDir,
      });

      await initObservationStore(dataDir);
      await initMSStore(dataDir);
      await initSessStore(dataDir);
      const runtimeOpts = options.runtimeMode === 'daemon'
        ? { skipCorpusLoad: true, embeddingWriteMode: 'background' as const, projectRoot: rawProject.rootPath }
        : hookObservationRuntimeOptions(rawProject.rootPath);
      await initObservations(dataDir, runtimeOpts);
      await storeObservation({ ...observation, projectId, sourceDetail: 'hook' });
    } catch (storeErr) {
      // Diagnostic log — hooks must never break the agent, but silent
      // swallow makes end-to-end debugging impossible.
      console.error('[memorix] hook store failed:', (storeErr as Error)?.message ?? storeErr);
    }
  }

  // A candidate must be durable before a Code Memory refresh can qualify it.
  // Keep direct handleHookEvent() backward-compatible, but make the real CLI
  // hook path explicitly capture first and schedule second.
  await queueCodegraphRefreshForMutation(input);

  // Build hookSpecificOutput — Claude Code only supports it for 3 event types:
  //   PreToolUse, UserPromptSubmit, PostToolUse
  // Other events (SessionStart, Stop, PreCompact) must NOT include hookSpecificOutput.
  // Claude Code sends hook_event_name (snake_case), Copilot sends hookEventName (camelCase)
  const rawEventName = (payload._memorix_event as string)
    ?? (payload.hook_event_name as string)
    ?? (payload.hookEventName as string)
    ?? '';
  if (input.agent === 'antigravity') {
    return JSON.stringify(toAntigravityHookOutput(rawEventName, output));
  }
  const finalOutput = formatHookOutput(input.agent, rawEventName, output);
  return JSON.stringify(finalOutput);
}

/**
 * Main entry point: read stdin, process, write stdout.
 * Called by the CLI: `memorix hook`
 */
export async function runHook(agentOverride?: string, eventOverride?: string): Promise<void> {
  // Reuse stdin if an IPC fallback already drained it, otherwise read with idle bound.
  const preRead = consumePreReadHookStdin();
  const rawInput = preRead !== undefined
    ? preRead
    : await readHookStdin(process.stdin, resolveHookStdinTimeoutMs());

  const stdout = await executeHookRequest({
    agentOverride,
    eventOverride,
    rawInput,
    cwd: process.cwd(),
    runtimeMode: 'cli',
  });
  process.stdout.write(stdout);
}

function toAntigravityHookOutput(rawEventName: string, output: HookOutput): Record<string, unknown> {
  switch (rawEventName) {
    case 'PreToolUse':
      return {
        decision: output.continue === false ? 'deny' : 'allow',
        ...(output.stopReason ? { reason: output.stopReason } : {}),
      };
    case 'PostToolUse':
      return {};
    case 'PreInvocation':
      return output.systemMessage
        ? { injectSteps: [{ ephemeralMessage: output.systemMessage }] }
        : { injectSteps: [] };
    case 'PostInvocation':
      return {
        injectSteps: output.systemMessage ? [{ ephemeralMessage: output.systemMessage }] : [],
        terminationBehavior: output.continue === false ? 'terminate' : '',
      };
    case 'Stop':
      return { decision: '' };
    default:
      return {};
  }
}
