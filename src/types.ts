/**
 * Memorix Core Types
 *
 * Data model sources:
 * - Entity/Relation/KnowledgeGraph: MCP Official Memory Server (v0.6.3)
 * - Observation/ObservationType: claude-mem Progressive Disclosure
 * - UnifiedRule/RuleSource: Memorix original (rules sync)
 *
 * Designed for extensibility: new agent formats (Kiro, Copilot, Antigravity)
 * can be added by extending RuleSource and adding format adapters.
 */

// ============================================================
// Knowledge Graph (adopted from MCP Official Memory Server)
// ============================================================

/** A node in the knowledge graph representing a concept, component, or config */
export interface Entity {
  name: string;
  entityType: string;
  observations: string[];
}

/** A directed edge between two entities */
export interface Relation {
  from: string;
  to: string;
  relationType: string;
}

/** The complete knowledge graph */
export interface KnowledgeGraph {
  entities: Entity[];
  relations: Relation[];
}

// ============================================================
// Observation (adopted from claude-mem Progressive Disclosure)
// ============================================================

/**
 * Observation type classification using claude-mem's icon-based legend system.
 *
 * Icon mapping:
 * [SESSION] session-request   — User's original goal
 * [GOTCHA] gotcha            — Critical pitfall / trap
 * [FIX] problem-solution  — Bug fix or workaround
 * [INFO] how-it-works      — Technical explanation
 * [CHANGE] what-changed      — Code/architecture change
 * [DISCOVERY] discovery         — New learning or insight
 * [WHY] why-it-exists     — Design rationale
 * [DECISION] decision          — Architecture decision
 * [TRADEOFF] trade-off         — Deliberate compromise
 * [REASONING] reasoning         — Why this approach was chosen (System 2 reasoning trace)
 * [PROBE] probe                — Operational heartbeat / connectivity check (short-lived, excluded from default search)
 */
export type ObservationType =
  | 'session-request'
  | 'gotcha'
  | 'problem-solution'
  | 'how-it-works'
  | 'what-changed'
  | 'discovery'
  | 'why-it-exists'
  | 'decision'
  | 'trade-off'
  | 'reasoning'
  | 'probe';

/** Map from ObservationType to display icon */
export const OBSERVATION_ICONS: Record<ObservationType, string> = {
  'session-request': '[SESSION]',
  'gotcha': '[GOTCHA]',
  'problem-solution': '[FIX]',
  'how-it-works': '[INFO]',
  'what-changed': '[CHANGE]',
  'discovery': '[DISCOVERY]',
  'why-it-exists': '[WHY]',
  'decision': '[DECISION]',
  'trade-off': '[TRADEOFF]',
  'reasoning': '[REASONING]',
  'probe': '[PROBE]',
};

/** Observation lifecycle status */
export type ObservationStatus = 'active' | 'resolved' | 'archived';

/**
 * Control-plane admission state for automatically captured observations.
 * Candidate and ephemeral records remain inspectable, but only qualified
 * records are eligible for automatic context delivery. Missing state preserves
 * legacy behavior for observations written before this policy existed.
 */
export type ObservationAdmissionState = 'ephemeral' | 'candidate' | 'qualified';

/**
 * Who may retrieve an observation through agent-facing memory surfaces.
 * Missing visibility is a legacy record and resolves to `project`.
 */
export type ObservationVisibility = 'personal' | 'project' | 'team';

/**
 * Identity available to an agent-facing retrieval call. Internal maintenance
 * deliberately omits this and may inspect all project records for lifecycle work.
 */
export interface ObservationReader {
  /** Bound project for a normal project-scoped call. Omit only for explicit global search. */
  projectId?: string;
  /** Stable coordination identity, available after an explicit team join. */
  agentId?: string;
  /** True only when agentId is an active member of the bound project team. */
  isTeamMember?: boolean;
}

/** Progress tracking for task/feature observations */
export interface ProgressInfo {
  feature: string;
  status: 'in-progress' | 'completed' | 'blocked';
  completion?: number;
}

/**
 * Optional physical/spatial metadata for embodied robotics and edge hardware.
 * Ignored by ordinary coding-agent workflows when absent.
 */
export interface SpatialContext {
  /** Calibration revision for event-time device state lookup. */
  calibrationId?: string;
  /** Explicit loss of visibility supersedes older locations. */
  visible?: boolean;
  /** Optional fixture compatibility constraint. */
  fixtureId?: string;
  /** Coordinate frame identifier (e.g. 'map', 'odom', 'base_link', 'floor-2') */
  frameId?: string;
  /** Semantic zone or room name (e.g. 'kitchen', 'charging-dock', 'aisle-3') */
  zone?: string;
  /** Fine-grained location description (e.g. 'countertop-left', 'shelf-b2') */
  location?: string;
  /** Optional 3D pose in the specified frame */
  pose?: {
    x: number;
    y: number;
    z: number;
    yaw?: number;
  };
  /** Physical anchor entity or landmark associated with this observation */
  anchorEntity?: string;
}

/** Execution outcome status for RL / embodied feedback loops (Memory-R1 paradigm). */
export type ExecutionOutcomeStatus = 'success' | 'failure' | 'partial' | 'human_corrected';

/**
 * Optional task execution outcome attached to an observation so Sleep-Time
 * reflection can prioritize failure / human-corrected trajectories into
 * reusable procedural skills.
 */
export interface ExecutionOutcome {
  status: ExecutionOutcomeStatus;
  /** Local reviewer alias for a human-corrected device observation. */
  correctedBy?: string;
  /** Optional scalar reward/score signal (e.g. -1.0 .. 1.0) */
  rewardSignal?: number;
  /** Optional external task/episode identifier */
  taskId?: string;
  /** Short diagnostic or human correction note */
  note?: string;
}

/** Safe media reference for an observation. Raw inline media is never persisted. */
export interface ObservationAttachment {
  modality: 'image' | 'audio' | 'video' | 'document';
  /** Public HTTPS reference. Local paths, private hosts, and credentials are rejected. */
  url: string;
  mimeType?: string;
  name?: string;
}

/** A rich observation record attached to an entity */
export interface Observation {
  id: number;
  entityName: string;
  type: ObservationType;
  title: string;
  narrative: string;
  facts: string[];
  filesModified: string[];
  concepts: string[];
  tokens: number;
  createdAt: string;
  updatedAt?: string;
  projectId: string;
  /** Whether the observation contains causal language (because, due to, etc.) */
  hasCausalLanguage?: boolean;
  /** Optional topic key for upsert — same project+topicKey updates existing observation */
  topicKey?: string;
  /** How many times this observation was revised via topic key upsert (starts at 1) */
  revisionCount?: number;
  /** Session ID this observation belongs to */
  sessionId?: string;
  /** Lifecycle status: active (default) → resolved → archived */
  status?: ObservationStatus;
  /** ID of the observation that superseded this one (set when auto-resolved by topicKey upsert or explicit supersede) */
  supersededBy?: number;
  /** Bi-temporal validity start timestamp (ISO-8601; defaults to createdAt when omitted). */
  validFrom?: string;
  /** Bi-temporal validity end timestamp (ISO-8601; set when resolved, archived, superseded, or expired). */
  validUntil?: string;
  /** Progress tracking for task/feature observations */
  progress?: ProgressInfo;
  /** Origin of this observation: agent (IDE hooks/MCP), git (commit ingest), manual (CLI) */
  source?: 'agent' | 'git' | 'manual';
  /** Git commit hash if source is 'git' */
  commitHash?: string;
  /** Related commit hashes — links reasoning memories to the commits they explain */
  relatedCommits?: string[];
  /** Related entity names — explicit cross-references to other memory entities */
  relatedEntities?: string[];
  /** Safe media references and metadata; never contains inline payloads or credentials. */
  attachments?: ObservationAttachment[];
  /** Provenance detail: how this observation entered the system */
  sourceDetail?: 'explicit' | 'hook' | 'git-ingest';
  /** Value category from formation pipeline evaluation */
  valueCategory?: 'core' | 'contextual' | 'ephemeral';
  /** Control-plane admission state for automatic capture and delivery. */
  admissionState?: ObservationAdmissionState;
  /** Short, sanitized explanation for the latest admission decision. */
  admissionReason?: string;
  /** Retrieval scope. Legacy records without a value remain project-visible. */
  visibility?: ObservationVisibility;
  /** Explicit additional readers for a personal record, used by targeted handoffs. */
  sharedWithAgentIds?: string[];
  /** Phase 4a: Agent ID that created this observation (team attribution) */
  createdByAgentId?: string;
  /** Phase 4a: Monotonic write generation — snapshot of storage_generation at write time (watermark coherence) */
  writeGeneration?: number;
  /** Optional spatial/physical context for embodied robotics & edge devices */
  spatialContext?: SpatialContext;
  /** Optional task execution outcome & feedback signal for procedural skill consolidation */
  executionOutcome?: ExecutionOutcome;
}

// ============================================================
// Session Lifecycle (inspired by Engram's session management)
// ============================================================

/** A coding session tracked by Memorix */
export interface Session {
  id: string;
  projectId: string;
  startedAt: string;
  endedAt?: string;
  summary?: string;
  status: 'active' | 'completed';
  /** Agent/IDE that started this session */
  agent?: string;
}

// ============================================================
// Cross-Agent Compaction Continuity
// ============================================================

/** Whether a checkpoint is still waiting for host compaction or has completed. */
export type CompactionCheckpointPhase = 'pre' | 'complete';

/** Native compaction reason when the host exposes it. */
export type CompactionReason = 'manual' | 'auto' | 'unknown';

/** How much first-party compaction evidence the host actually exposed. */
export type CompactionCaptureKind = 'preflight' | 'lifecycle' | 'native-summary';

/** Lifecycle state for a persisted compaction checkpoint. */
export type CompactionCheckpointStatus = 'active' | 'archived';

/**
 * A source-aware record of one host-native context compaction.
 *
 * This is intentionally not an Observation: a host summary is evidence for
 * continuation, not automatically durable project truth.
 */
export interface CompactionCheckpoint {
  id: string;
  projectId: string;
  sessionId: string;
  agent: string;
  phase: CompactionCheckpointPhase;
  captureKind: CompactionCaptureKind;
  reason: CompactionReason;
  sourceEvent: string;
  sourceKey: string;
  summary?: string;
  tokensBefore?: number;
  firstKeptEntryId?: string;
  details?: Record<string, unknown>;
  transcriptAvailable: boolean;
  status: CompactionCheckpointStatus;
  preCapturedAt: string;
  completedAt?: string;
  deliveredAt?: string;
  deliveryCount: number;
  createdAt: string;
  updatedAt: string;
}

// ============================================================
// Compact Engine (adopted from claude-mem 3-layer workflow)
// ============================================================

/** L1 index entry — lightweight, ~50-100 tokens per result */
export interface IndexEntry {
  id: number;
  time: string;
  type: ObservationType;
  icon: string;
  title: string;
  tokens: number;
  /** Relevance score from search (time-decayed). Used by compact engine. */
  score?: number;
  /** Project that owns this observation. Needed to disambiguate global results. */
  projectId?: string;
  /** Origin of the memory for source-aware retrieval and display. */
  source?: 'agent' | 'git' | 'manual';
  /** Provenance detail for source-aware display */
  sourceDetail?: 'explicit' | 'hook' | 'git-ingest';
  /** Value category for source-aware ranking */
  valueCategory?: 'core' | 'contextual' | 'ephemeral';
  /** Control-plane admission state when known. */
  admissionState?: ObservationAdmissionState;
  /** Retrieval scope when known. */
  visibility?: ObservationVisibility;
  /** Explainable recall: why this result matched. */
  matchedFields?: string[];
  /** Scored candidate sources for persistent hybrid results, independent of literal field matches. */
  retrievalSources?: Array<'fts' | 'vector'>;
  /** Entity name — used for entity-affinity scoring and workstream deduplication. */
  entityName?: string;
  /** Document type: observation or mini-skill (Phase 3a) */
  documentType?: DocumentType;
  /** Knowledge layer for layer-aware ranking (Phase 3a) */
  knowledgeLayer?: KnowledgeLayer;
  /** Feedback materialized weight used by the context-control plane. */
  feedbackWeight?: number;
  /** Feedback lifecycle projection used to avoid recalling conflicted records. */
  feedbackStatus?: ObservationStatus;
  /** Bi-temporal validity start timestamp (ISO-8601). */
  validFrom?: string;
  /** Bi-temporal validity end timestamp (ISO-8601). */
  validUntil?: string;
  /** ID of the observation that superseded this one, if known. */
  supersededBy?: number;
}

/** Explicit reference to an observation, optionally scoped to a project. */
export interface ObservationRef {
  id: number;
  projectId?: string;
}

/** L2 timeline context — observations around an anchor */
export interface TimelineContext {
  anchorId: number;
  anchorEntry: IndexEntry | null;
  before: IndexEntry[];
  after: IndexEntry[];
}

/** Retrieval work allowed for a search request. */
export type RetrievalQuality = 'fast' | 'balanced' | 'thorough';

/** Search options for the compact engine */
export interface SearchOptions {
  /** Restrict the search to the supplied project ID without local alias expansion. */
  exactProject?: boolean;
  query: string;
  limit?: number;
  type?: ObservationType;
  projectId?: string;
  since?: string;
  until?: string;
  /** Token budget — trim results to fit within this many tokens (0 = unlimited) */
  maxTokens?: number;
  /** Filter by observation status. Default: 'active' (only show active memories) */
  status?: ObservationStatus | 'all';
  /** Filter by observation source: 'agent', 'git', 'manual', or undefined for all */
  source?: 'agent' | 'git' | 'manual';
  /** Internal observability probes can disable access tracking without affecting normal search behavior. */
  trackAccess?: boolean;
  /** Opt in to stricter evidence checks before unattended context injection. */
  automaticRecall?: boolean;
  /** HTTP reader with an open store but no project to hydrate the index. */
  unboundRead?: boolean;
  recallRoot?: string;
  /** Internal reader context for agent-facing visibility filtering. */
  reader?: ObservationReader;
  /**
   * Observation ids already surfaced earlier in the same session. Surfaced
   * entries are demoted (never removed) so unseen evidence can rise into the
   * result limit; a strong match still answers a new question.
   */
  surfacedIds?: number[];
  /**
   * `fast` stays fully local, `balanced` (default) permits embeddings, and
   * `thorough` explicitly permits optional LLM query rewrite and reranking.
   */
  quality?: RetrievalQuality;
  /** Abort provider-backed retrieval when the owning request is cancelled. */
  signal?: AbortSignal;
  /** Bi-temporal point-in-time query timestamp (ISO-8601). Evaluates [validFrom, validUntil) at this instant. */
  asOf?: string;
  /** Include observations whose validUntil has already elapsed (default: false unless status === 'all'). */
  includeExpired?: boolean;
}

/** Topic key family heuristics for suggesting stable topic keys */
export const TOPIC_KEY_FAMILIES: Record<string, string[]> = {
  'architecture': ['architecture', 'design', 'adr', 'structure', 'pattern'],
  'bug': ['bugfix', 'fix', 'error', 'regression', 'crash', 'problem-solution'],
  'decision': ['decision', 'trade-off', 'choice', 'strategy'],
  'config': ['config', 'setup', 'env', 'environment', 'deployment'],
  'discovery': ['discovery', 'learning', 'insight', 'gotcha'],
  'pattern': ['pattern', 'convention', 'standard', 'best-practice'],
};

// ============================================================
// Orama Document Schema
// ============================================================

/** The document shape stored in Orama */
export interface MemorixDocument {
  id: string;
  observationId: number;
  entityName: string;
  type: string;
  title: string;
  narrative: string;
  facts: string;
  filesModified: string;
  concepts: string;
  /** Topic key is searchable metadata, but remains optional for older callers. */
  topicKey?: string;
  /** Searchable, display-safe attachment provenance (one entry per line). */
  attachments?: string;
  tokens: number;
  createdAt: string;
  projectId: string;
  /** Number of times this observation was returned in search results */
  accessCount: number;
  /** ISO timestamp of last access via search/detail */
  lastAccessedAt: string;
  /** Lifecycle status: active, resolved, archived */
  status: string;
  /** Origin: agent, git, manual */
  source: string;
  /** Provenance detail: explicit, hook, or git-ingest */
  sourceDetail?: string;
  /** Value category from formation evaluation */
  valueCategory?: string;
  /** Control-plane admission state for automatic capture and delivery. */
  admissionState?: string;
  /** Short, sanitized explanation for the latest admission decision. */
  admissionReason?: string;
  /** Retrieval scope for agent-facing filtering. */
  visibility?: string;
  /** Agent that owns a personal record, or authored a shared record. */
  createdByAgentId?: string;
  /** Explicit readers for a targeted personal record. */
  sharedWithAgentIds?: string;
  /** Optional vector embedding for semantic/hybrid retrieval */
  embedding?: number[];
  /** Document type: observation or mini-skill (Phase 3a) */
  documentType?: DocumentType;
  /** Knowledge layer for layer-aware ranking (Phase 3a) */
  knowledgeLayer?: KnowledgeLayer;
  /** Feedback materialized weight used by context-control retrieval. */
  feedbackWeight?: number;
  /** Feedback lifecycle projection used by retention and retrieval. */
  feedbackStatus?: ObservationStatus;
  /** Bi-temporal validity start timestamp (ISO-8601). */
  validFrom?: string;
  /** Bi-temporal validity end timestamp (ISO-8601). */
  validUntil?: string;
  /** ID of the superseding observation (0 when not superseded). */
  supersededBy?: number;
}

// ============================================================
// Rules System (Memorix original — extensible for new agents)
// ============================================================

/**
 * Supported agent/IDE rule sources.
 * All 7 major AI IDEs are supported.
 */
export type RuleSource =
  | 'cursor'
  | 'claude-code'
  | 'codex'
  | 'windsurf'
  | 'antigravity'
  | 'gemini-cli'
  | 'copilot'
  | 'kiro'
  | 'trae'
  | 'memorix';

/** A parsed rule in the unified intermediate representation */
export interface UnifiedRule {
  id: string;
  content: string;
  description?: string;
  source: RuleSource;
  scope: 'global' | 'project' | 'path-specific';
  paths?: string[];
  alwaysApply?: boolean;
  priority: number;
  hash: string;
}

/**
 * Format adapter interface — implement this for each agent/IDE.
 * Adding a new agent (e.g., Kiro) only requires implementing this interface.
 */
export interface RuleFormatAdapter {
  /** Unique identifier for this agent format */
  readonly source: RuleSource;

  /** File paths/globs this adapter can parse */
  readonly filePatterns: string[];

  /** Parse rule files into unified representation */
  parse(filePath: string, content: string): UnifiedRule[];

  /** Generate rule file content from unified representation */
  generate(rules: UnifiedRule[]): { filePath: string; content: string }[];
}

// ============================================================
// Project Identity
// ============================================================

export interface ProjectInfo {
  id: string;
  name: string;
  gitRemote?: string;
  rootPath: string;
}

/**
 * Diagnostic failure info from project detection.
 * Tells callers exactly WHY detection failed so they can report actionable errors.
 */
export type DetectionFailureReason =
  | 'path_not_found'
  | 'not_a_directory'
  | 'no_git'
  | 'git_worktree_error'
  | 'git_safe_directory'
  | 'remote_resolve_failed';

export interface DetectionFailure {
  reason: DetectionFailureReason;
  path: string;
  detail: string;
}

export interface DetectionResult {
  project: ProjectInfo | null;
  failure: DetectionFailure | null;
}

// ============================================================
// Memorix Server Configuration
// ============================================================

export interface MemorixConfig {
  dataDir: string;
  projectId: string;
  projectName: string;
  enableEmbeddings: boolean;
  enableRulesSync: boolean;
  watchRuleFiles: boolean;
}

export const DEFAULT_CONFIG: Partial<MemorixConfig> = {
  enableEmbeddings: false,
  enableRulesSync: false,
  watchRuleFiles: false,
};

// ============================================================
// Workspace Sync — Cross-Agent workspace migration
// ============================================================

/** Supported agent targets for workspace sync */
export type AgentTarget =
  | 'windsurf'
  | 'cursor'
  | 'claude-code'
  | 'codex'
  | 'copilot'
  | 'antigravity'
  | 'gemini-cli'
  | 'openclaw'
  | 'hermes'
  | 'omp'
  | 'kiro'
  | 'opencode'
  | 'trae'
  | 'workbuddy'
  | 'qwen'
  | 'devin';

/** A unified MCP server entry across all agent config formats */
export interface MCPServerEntry {
  name: string;
  /** Command for stdio transport */
  command: string;
  /** Args for stdio transport */
  args: string[];
  /** Environment variables */
  env?: Record<string, string> | null;
  /** URL for HTTP/SSE transport (Codex uses `url`, Windsurf uses `serverUrl`) */
  url?: string;
  /** HTTP headers (Windsurf uses `headers` for HTTP transport) */
  headers?: Record<string, string>;
  /** Whether this server is disabled */
  disabled?: boolean;
  /** Claude Code: force small core tool sets to load before the first prompt */
  alwaysLoad?: boolean;
}

/** Unified workflow entry */
export interface WorkflowEntry {
  name: string;
  description: string;
  content: string;
  source: AgentTarget;
  filePath: string;
}

/** A skill folder discovered from an agent's skills directory */
export interface SkillEntry {
  name: string;
  description: string;
  sourcePath: string;
  sourceAgent: AgentTarget;
}

/** Conflict when two agents have a skill with the same folder name */
export interface SkillConflict {
  name: string;
  kept: SkillEntry;
  skipped: SkillEntry;
}

/** Result of a workspace sync operation */
export interface WorkspaceSyncResult {
  mcpServers: {
    scanned: MCPServerEntry[];
    generated: { filePath: string; content: string }[];
  };
  workflows: {
    scanned: WorkflowEntry[];
    generated: { filePath: string; content: string }[];
  };
  rules: {
    scanned: number;
    generated: number;
  };
  skills: {
    scanned: SkillEntry[];
    conflicts: SkillConflict[];
    copied: string[];
    skipped: string[];
  };
}

// ============================================================
// Mini-Skills — Promoted memories that never decay
// ============================================================

/** A mini-skill promoted from one or more observations */
export interface MiniSkill {
  id: number;
  /** Observation IDs this mini-skill was derived from (live refs, best-effort) */
  sourceObservationIds: number[];
  /** Entity the source observations belong to */
  sourceEntity: string;
  /** Short title for the skill */
  title: string;
  /** What the agent should do (imperative instruction) */
  instruction: string;
  /** When this skill should be applied (scenario description) */
  trigger: string;
  /** Key facts extracted from source observations */
  facts: string[];
  /** Project this skill belongs to */
  projectId: string;
  /** ISO timestamp */
  createdAt: string;
  /** How many times this skill was injected in session_start */
  usedCount: number;
  /** Classification tags */
  tags: string[];
  /** Frozen source observation content at promote time (JSON, immutable provenance proof) */
  sourceSnapshot?: string;
  /** ISO timestamp of last modification (Phase 3a: set once at creation) */
  updatedAt?: string;
}

// ============================================================
// Source Snapshot — immutable provenance proof for promoted knowledge
// ============================================================

/** A single observation entry within a source snapshot */
export interface SnapshotObservation {
  id: number;
  title: string;
  type: string;
  narrative: string;
  facts: string[];
  entityName: string;
  projectId: string;
  createdAt: string;
  /** Frozen source detail for provenance (explicit / hook / git-ingest) */
  sourceDetail?: string;
}

/** Frozen source content captured at promote time */
export interface SourceSnapshot {
  observations: SnapshotObservation[];
  promotedAt: string;
}

// ============================================================
// Knowledge Layer — Phase 3a retrieval classification
// ============================================================

/** Classification of knowledge for layer-aware ranking */
export type KnowledgeLayer = 'project-truth' | 'promoted' | 'evidence';

/** Document type discriminator for Orama index */
export type DocumentType = 'observation' | 'mini-skill';

// ============================================================
// Typed Memory Reference — Phase 3a reference protocol
// ============================================================

/** A typed reference to a memory object (observation or mini-skill) */
export interface MemoryRef {
  kind: 'obs' | 'skill';
  id: number;
  projectId?: string;
}

/** MCP config format adapter interface */
export interface MCPConfigAdapter {
  /** Setup-only adapters may support a host that does not participate in workspace sync. */
  readonly source: AgentTarget | 'codebuddy' | 'dsh' | 'cline' | 'grok' | 'pi';
  /** Parse MCP server entries from a config file */
  parse(content: string): MCPServerEntry[];
  /** Generate config file content from MCP server entries */
  generate(servers: MCPServerEntry[]): string;
  /** Get the default config file path for this agent */
  getConfigPath(projectRoot?: string): string;
}

// Durable cognitive memory is intentionally kept in its own module so the
// legacy Observation contract remains source/provenance focused.
export type {
  CreateLongTermMemoryInput,
  LongTermMemory,
  LongTermMemoryEvidence,
  LongTermMemoryEvidenceInput,
  LongTermMemoryEvidenceKind,
  LongTermMemoryEvidenceRelation,
  LongTermMemoryEvent,
  LongTermMemoryEventKind,
  LongTermMemoryKind,
  LongTermMemoryOrigin,
  LongTermMemoryPortability,
  LongTermMemoryReader,
  LongTermMemoryScope,
  LongTermMemorySelection,
  LongTermMemoryState,
} from './memory/long-term-types.js';
