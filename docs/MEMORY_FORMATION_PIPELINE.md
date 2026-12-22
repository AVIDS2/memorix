# Memory Formation Pipeline

## Current behavior

A reference to a function establishes which code a conversation concerns.
It cannot establish that a proposed change was made or that a test passed.
Memorix checks the source of the statement separately from its relevance.

| Input | Stored evidence | Automatic use |
| --- | --- | --- |
| Technical question, user decision or assistant summary from a hook | Private candidate with an admission reason when significant | A scan alone cannot publish the conversation |
| Failed or ambiguous edit, failed check or pipeline summary | Private candidate or short-lived trace | Kept out of automatic project context |
| Completed edit with a reported path | Private change record | A fresh scan must bind the edited file. An unrelated symbol in the diff cannot qualify it. The record documents an edit, with no claim that behavior passed tests |
| Orchestrator fix after its gate passed | Private problem-solution candidate | A current code reference is also required |
| Tentative `memorix_store` request without progress metadata | Separate observation candidate in the requested scope | No topic replacement or durable promotion. Submit the confirmed decision explicitly |
| Confirmed explicit write | Ordinary observation, with optional durable promotion | Existing scope, feedback and validity checks still apply |
| Tentative manual long-term entry | Long-term candidate | Requires deliberate qualification and cannot supersede an active procedure while pending |

[Hook admission](../src/hooks/admission.ts) uses event metadata before
looking at keywords. The [maintenance worker](../src/runtime/project-maintenance.ts)
uses the persisted admission reason, capture type and source. It compares
the scan time with the latest record revision and rechecks the source row
inside the SQLite write transaction. Existing edit and verified-fix reason
strings are retained for compatibility. Older ambiguous edit events may
lack a tool outcome. Previous qualifications are unchanged.

### Fact extraction and correction

The [evidence rules](../src/memory/formation/evidence.ts) select statements
for rule-based extraction and the optional model. They exclude recognizable
questions, proposals, failed attempts and rejected alternatives. A bare
greater-than comparison has no migration meaning. The model path rejects
new numeric literals missing from the selected source. Caller-supplied
facts remain caller assertions. A high-similarity correction about the
same entity takes precedence over duplicate suppression. The replacement
uses its own facts. Without a clear correction, conflicting numeric values
can justify separate records.

These are English and Chinese heuristics. Ambiguous sentences can be
withheld, and unmarked speculation can pass. A mentioned value alone
does not establish a fact. The model can still misattribute values or
invent nonnumeric details. Short progress reports and direct SDK writes
have their own contracts. The checks do not retrospectively reclassify
existing data or validate the behavior of arbitrary code.

### Design references and verification

[Mem0's extraction prompts](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L485-L492)
distinguish who supplied the information.
[LangMem](https://github.com/langchain-ai/langmem/blob/fe6d15e70d8bb0747683be4ac251f7841d8fafad/src/langmem/knowledge/extraction.py#L187-L198)
calls for preserving uncertainty when updating memories.
[Graphiti](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/prompts/extract_edges.py#L191-L228)
limits extracted attributes to stated evidence.
Memorix uses existing SQLite states and the optional Pi extension.
The rules require no model, extra service or change to the Pi core.

Run `npm run gate:memory-quality` for the offline cases. After building,
run `node scripts/memcode-memory-smoke.mjs --formation`. A loopback model
exercises the built Memcode fork in a disposable repository. The check
requires a current code reference for every captured question and decision,
then verifies the scan kept those conversations private. This measures
capture and qualification behavior. It does not measure general model
accuracy or coding success.

### Cross-process acceptance check

In a disposable repository, start a fresh MCP server for each of these
`memorix_store` calls with the same entity, title and topic key. First
confirm port 8000. Then ask whether to try 7000 and include an unrelated
passing test in the text. Finally confirm 9000. Inspect the stored rows
after each process closes. The original topic must stay on 8000 until the
last call updates the same ID to revision two. The 7000 question must stay
a separate candidate without the topic key. This check passed with the
packaged server, Chinese messages, embeddings off and no model.

## Original design and roadmap

The following sections preserve the original proposal and targets.
The [current behavior](#current-behavior) above supersedes earlier
assumptions about shared hook processing and automatic qualification.

## 1. Problem Statement

Memorix currently has two write paths:

- **Explicit** (`memorix_store`): Agent structures data manually → quality depends on agent prompt
- **Implicit** (hooks): Auto-captures tool use → `buildObservation()` does template-based title/entity generation, no semantic understanding

Both paths share the same **Compact on Write** step, which only does deduplication (ADD/UPDATE/NONE), not **memory formation** — it doesn't extract facts, resolve entities, assess knowledge value, or form stable long-term representations.

**Result**: Memory quality is capped by the weakest link (usually the caller), and the system accumulates process noise alongside reusable knowledge.

## 2. Design Goals

1. **System-level quality floor**: Even without LLM, every memory should be structurally sound
2. **Dual-mode**: Rules-based baseline (free) + LLM-powered premium (with API key)
3. **No new tools**: Formation is internal processing, not a new MCP tool
4. **Non-breaking**: Existing `memorix_store` schema unchanged; Formation is a middleware layer
5. **Measurable**: Each stage produces metrics that feed into future eval

## 3. Architecture Overview

```
                    ┌─────────────────────────────────────────────┐
                    │            Memory Formation Pipeline         │
                    │                                             │
  memorix_store ──► │  ┌──────────┐  ┌──────────┐  ┌──────────┐  │
                    │  │  Stage 1  │  │  Stage 2  │  │  Stage 3  │  │ ──► storeObservation()
  hooks ──────────► │  │  Extract  ├─►│  Resolve  ├─►│ Evaluate  │  │
                    │  │          │  │          │  │          │  │
                    │  └──────────┘  └──────────┘  └──────────┘  │
                    │                                             │
                    │  Runs BEFORE compact-on-write               │
                    └─────────────────────────────────────────────┘
```

## 4. Stage Definitions

### Stage 1: Extract (Fact Extraction + Normalization)

**Input**: Raw `{ title, narrative, facts, entityName, type }` from caller  
**Output**: Enriched `{ title, narrative, facts, entityName, type }` with system-extracted data

#### Rules-based mode (no LLM):
- **Fact extraction**: Parse narrative for key-value patterns (`X: Y`, `X = Y`, `X → Y`), error messages, version numbers, file paths, URLs
- **Title normalization**: If title is generic ("Updated file.ts", "Session activity"), generate a more descriptive title from first meaningful sentence of narrative
- **Entity resolution**: If entityName is a raw filename ("file-lock"), try to resolve to a more meaningful entity by checking existing entity names in the Knowledge Graph
- **Type inference**: If type seems wrong (e.g., agent says "discovery" but content contains error stack trace), suggest correction

#### LLM mode:
- Single LLM call: "Extract the 3-5 most important atomic facts from this content. Suggest a canonical entity name. Verify the observation type."
- Merge LLM-extracted facts with caller-provided facts (dedup by semantic overlap)

### Stage 2: Resolve (Entity Resolution + Memory Consolidation)

**Input**: Enriched observation from Stage 1  
**Output**: Resolution decision: `{ action: 'new' | 'merge' | 'evolve', targetId?: number }`

This replaces the current "Compact on Write" step with a richer model:

#### Resolution types:
- **new**: Truly new knowledge, no related existing memory → proceed to store
- **merge**: Same topic as existing memory, combine → UPDATE existing
- **evolve**: Existing memory is outdated, new one supersedes → UPDATE with rewrite
- **discard**: Process noise, not reusable knowledge → skip storage

#### Rules-based mode:
- Search existing memories (same as current compact search)
- Compare entity names (exact match, substring match, shared file paths)
- Score: similarity × entity_overlap × recency_weight
- Decision thresholds: merge (>0.75), evolve (>0.60 + contradiction detected), discard (duplicate >0.85)

#### LLM mode:
- Enhanced version of current `compactOnWrite()` prompt, but with explicit instructions for entity resolution and evolution detection

### Stage 3: Evaluate (Knowledge Value Assessment)

**Input**: Observation + resolution decision  
**Output**: `{ valueScore: 0-1, valueCategory: 'core' | 'contextual' | 'ephemeral', reason: string }`

This is the **new layer** that doesn't exist today. It answers: "Is this worth storing as long-term memory?"

#### Rules-based scoring:
```
score = base_type_weight
      + fact_density_bonus        (facts.length / narrative.length)
      + specificity_bonus         (has file paths, version numbers, error codes)
      + causal_bonus              (has "because", "therefore", "due to")
      - generic_penalty           (title matches LOW_QUALITY_PATTERNS)
      - noise_penalty             (narrative is mostly tool output, not knowledge)
```

#### Value categories:
- **core** (score >= 0.7): Architecture decisions, gotchas, problem-solutions with root cause → store with high importance
- **contextual** (0.4 <= score < 0.7): File changes, command results with context → store with normal importance
- **ephemeral** (score < 0.4): Process logs, trivial changes → discard or store with auto-decay flag

#### LLM mode:
- Ask LLM: "Rate this memory's long-term value (0-1) and classify as core/contextual/ephemeral. Explain why."

## 5. Object Model

```typescript
/** The intermediate representation produced by the Formation Pipeline */
interface FormedMemory {
  // Original input (may be enriched)
  entityName: string;
  type: ObservationType;
  title: string;
  narrative: string;
  facts: string[];
  
  // Formation metadata
  formation: {
    /** Facts extracted by the system (not provided by caller) */
    extractedFacts: string[];
    /** Entity resolved from Knowledge Graph, or null */
    resolvedEntity: string | null;
    /** Whether title was auto-improved */
    titleImproved: boolean;
    /** Whether type was auto-corrected */
    typeCorrected: boolean;
  };
  
  // Resolution decision
  resolution: {
    action: 'new' | 'merge' | 'evolve' | 'discard';
    targetId?: number;
    reason: string;
  };
  
  // Value assessment
  value: {
    score: number;        // 0-1
    category: 'core' | 'contextual' | 'ephemeral';
    reason: string;
  };
  
  // Pipeline metadata
  pipeline: {
    mode: 'rules' | 'llm';
    durationMs: number;
    stagesCompleted: number;
  };
}
```

## 6. Integration Points

### Where it plugs in:

**Current flow** (memorix_store in server.ts):
```
Input → Compact on Write → LLM Compression → storeObservation() → Graph
```

**New flow**:
```
Input → Formation Pipeline (Extract → Resolve → Evaluate) → storeObservation() → Graph
```

- Formation Pipeline **replaces** Compact on Write (absorbs its functionality into Stage 2)
- Formation Pipeline **replaces** LLM Narrative Compression (moves it into Stage 1)
- `storeObservation()` remains unchanged

**For hooks** (handler.ts):
```
Current: normalizeHookInput → classifyTool → buildObservation → storeObservation
New:     normalizeHookInput → classifyTool → buildObservation → Formation Pipeline → storeObservation
```

### New file structure:
```
src/memory/
  formation/
    index.ts          # Pipeline orchestrator: runFormation(input) → FormedMemory
    extract.ts        # Stage 1: Fact extraction + normalization
    resolve.ts        # Stage 2: Entity resolution + consolidation (absorbs compact)
    evaluate.ts       # Stage 3: Knowledge value assessment
    types.ts          # FormedMemory, stage interfaces
```

## 7. Migration Strategy

1. **Phase A**: Build Formation Pipeline as a standalone module with unit tests
2. **Phase B**: Wire into `memorix_store` (server.ts), replacing compact-on-write
3. **Phase C**: Wire into hooks (handler.ts), replacing `buildObservation()`'s template logic
4. **Phase D**: Add pipeline metrics to dashboard

Each phase is independently shippable and testable.

## 8. Rules-based Quality Guarantees (No LLM)

Even without LLM, the pipeline should:

| Aspect | Current | After Formation |
|--------|---------|----------------|
| Fact extraction | None (caller-provided only) | Regex-based key-value, error, path extraction |
| Entity resolution | Caller-provided entityName | Match against existing KG entities |
| Title quality | "Updated file.ts" from hooks | First meaningful sentence extraction |
| Noise filtering | `significanceFilter` (pattern matching) | Value score with multi-factor assessment |
| Dedup | Similarity threshold only | Similarity + entity overlap + contradiction detection |

## 9. LLM Quality Uplift

With LLM, each stage gets a single-call enhancement:

| Stage | LLM Enhancement |
|-------|----------------|
| Extract | 3-5 atomic facts + entity suggestion + type verification |
| Resolve | Semantic similarity + contradiction detection + rewrite |
| Evaluate | Value assessment with explanation |

**Key design choice**: Each stage makes **at most 1 LLM call**. Total pipeline = max 3 LLM calls per store operation. In practice, Stage 2 and 3 can share a call, so typical = 2 calls.

## 10. Success Metrics (for future Eval)

- **Fact density**: avg facts per observation (before vs after)
- **Title quality**: % of non-generic titles
- **Entity coherence**: % of observations linked to existing KG entities
- **Noise rejection rate**: % of ephemeral content discarded
- **Duplicate reduction**: observation count growth rate (lower = better)
- **LLM uplift delta**: quality scores with vs without LLM
