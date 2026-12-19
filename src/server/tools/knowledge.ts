import { z } from 'zod/v4';
import type { ServerContext, ToolRegistrar } from '../server-context.js';

export function registerKnowledgeTools(registrar: ToolRegistrar, ctx: ServerContext): void {
  const {
    requireResolvedProject,
  } = ctx;

  registrar.registerTool(
    'memorix_knowledge',
    {
      title: 'Knowledge Workspace',
      description:
        'Manage the reviewable project Knowledge Workspace. Use it only for deliberate knowledge operations: initialize a local or versioned workspace, review source-backed claims, compile proposals, lint, apply a reviewed proposal, or manage canonical workflows. It is intentionally absent from the default micro/lite profiles.',
      inputSchema: {
        action: z.enum([
          'workspace_init',
          'status',
          'claim_list',
          'claim_review',
          'compile',
          'lint',
          'proposal_apply',
          'workflow_import',
          'workflow_list',
          'workflow_select',
          'workflow_preview',
          'workflow_apply',
          'workflow_run',
        ]).describe('Knowledge operation to perform'),
        mode: z.enum(['local', 'versioned']).optional().default('local').describe('Workspace mode; versioned writes require an explicit project path during workspace_init'),
        path: z.string().optional().describe('Explicit versioned workspace path, used only by workspace_init'),
        proposalId: z.string().optional().describe('Pending proposal id for proposal_apply'),
        allowManualOverwrite: z.boolean().optional().default(false).describe('Explicitly allow proposal_apply to replace a manually edited page'),
        claimId: z.string().optional().describe('Source-backed claim id for claim_review'),
        claimReviewState: z.enum(['approved', 'rejected']).optional().describe('Deliberate review verdict for claim_review'),
        reviewDetail: z.string().max(2_000).optional().describe('Evidence check performed before approving or rejecting a claim'),
        workflowId: z.string().optional().describe('Canonical workflow id for workflow preview, apply, or run'),
        agent: z.string().optional().describe('Target agent for a workflow adapter'),
        task: z.string().optional().describe('Task text for workflow selection or a workflow run'),
        outcome: z.enum(['passed', 'failed', 'cancelled', 'in-progress']).optional().describe('Workflow run outcome'),
        verificationVerdict: z.enum(['passed', 'failed', 'not-run']).optional().describe('Workflow run verification verdict'),
        failureReason: z.string().optional().describe('Sanitized workflow failure reason'),
        conditions: z.string().trim().min(1).max(200).optional().describe('Environment label for workflow_run and workflow_select'),
        startingSnapshotId: z.string().optional().describe('Code snapshot id present when a workflow run began'),
        evidenceIds: z.array(z.string()).max(24).optional().describe('Selected evidence ids for a workflow run'),
      },
    },
    async ({
      action,
      mode,
      path: workspacePath,
      proposalId,
      allowManualOverwrite,
      claimId,
      claimReviewState,
      reviewDetail,
      workflowId,
      agent,
      task,
      outcome,
      verificationVerdict,
      failureReason,
      conditions,
      startingSnapshotId,
      evidenceIds,
    }) => {
      const unresolved = requireResolvedProject('manage the Knowledge Workspace for the current project');
      if (unresolved) return unresolved;

      const text = (value: unknown, isError = false) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
        ...(isError ? { isError: true as const } : {}),
      });
      const modeValue = mode ?? 'local';
      const requireText = (value: string | undefined, field: string): string | undefined => {
        const normalized = value?.trim();
        return normalized ? normalized : undefined;
      };

      const [
        { ClaimStore },
        { hasCurrentClaimEvidence, reviewClaim },
        { CodeGraphStore },
        { initializeKnowledgeWorkspace, loadKnowledgeWorkspace },
        { KnowledgeWorkspaceStore },
        { applyKnowledgeProposal, compileKnowledgeWorkspace, currentKnowledgeIndex, lintKnowledgeWorkspace },
        { WorkflowStore },
        {
          applyWorkflowAdapter,
          importWindsurfWorkflows,
          previewWorkflowAdapter,
          recordWorkflowRun,
          selectWorkspaceWorkflows,
          syncCanonicalWorkflows,
        },
      ] = await Promise.all([
        import('../../knowledge/claim-store.js'),
        import('../../knowledge/claims.js'),
        import('../../codegraph/store.js'),
        import('../../knowledge/workspace.js'),
        import('../../knowledge/workspace-store.js'),
        import('../../knowledge/wiki.js'),
        import('../../knowledge/workflow-store.js'),
        import('../../knowledge/workflows.js'),
      ]);

      if (action === 'workspace_init') {
        if (modeValue === 'versioned' && !requireText(workspacePath, 'path')) {
          return text({ error: 'path is required to initialize a versioned Knowledge Workspace.' }, true);
        }
        const workspace = await initializeKnowledgeWorkspace({
          projectId: ctx.project.id,
          dataDir: ctx.projectDir,
          mode: modeValue,
          ...(modeValue === 'versioned'
            ? { projectRoot: ctx.project.rootPath, rootPath: requireText(workspacePath, 'path')! }
            : {}),
        });
        return text({
          workspace: {
            id: workspace.id,
            mode: workspace.mode,
            rootPath: workspace.rootPath,
            status: workspace.status,
          },
          next: 'Compile creates reviewable proposals; it does not silently publish pages.',
        });
      }

      const workspace = await loadKnowledgeWorkspace({ projectId: ctx.project.id, dataDir: ctx.projectDir, mode: modeValue });
      if (!workspace) {
        return text({ error: 'Knowledge Workspace is not initialized. Run workspace_init first.' }, true);
      }
      const claims = new ClaimStore();
      const workspaceStore = new KnowledgeWorkspaceStore();
      await Promise.all([claims.init(ctx.projectDir), workspaceStore.init(ctx.projectDir)]);

      if (action === 'status') {
        const { pages, pending } = currentKnowledgeIndex(workspace, workspaceStore, claims, ctx.project.rootPath);
        return text({
          workspace: {
            id: workspace.id,
            mode: workspace.mode,
            rootPath: workspace.rootPath,
            status: workspace.status,
            publishedPages: pages.filter(page => page.status === 'active').length,
            pendingProposals: pending.map(proposal => ({
              id: proposal.id,
              targetPath: proposal.targetPath,
              reason: proposal.reason,
              createdAt: proposal.createdAt,
            })),
            reviewableClaims: claims.listClaims(ctx.project.id, { limit: 100 })
              .filter(claim => claim.reviewState === 'needs-review' && hasCurrentClaimEvidence(claims, claim, ctx.project.rootPath))
              .map(claim => ({ id: claim.id, subject: claim.subject, predicate: claim.predicate, objectValue: claim.objectValue })),
          },
        });
      }

      if (action === 'claim_list') {
        return text({
          claims: claims.listClaims(ctx.project.id, { limit: 100 })
            .filter(claim => hasCurrentClaimEvidence(claims, claim, ctx.project.rootPath))
            .map(claim => ({
              id: claim.id,
              subject: claim.subject,
              predicate: claim.predicate,
              objectValue: claim.objectValue,
              status: claim.status,
              reviewState: claim.reviewState,
              origin: claim.origin,
              confidence: claim.confidence,
              evidenceCount: claims.listEvidence(claim.id).length,
            })),
          next: 'Approve only after checking the linked evidence. Rejected claims stay out of retrieval and publication.',
        });
      }

      if (action === 'claim_review') {
        const requestedClaimId = requireText(claimId, 'claimId');
        const detail = requireText(reviewDetail, 'reviewDetail');
        if (!requestedClaimId || !claimReviewState || !detail) {
          return text({ error: 'claimId, claimReviewState, and reviewDetail are required for claim_review.' }, true);
        }
        const existing = claims.getClaim(requestedClaimId);
        if (!existing || existing.projectId !== ctx.project.id || !hasCurrentClaimEvidence(claims, existing, ctx.project.rootPath)) {
          return text({ error: 'Claim was not found for the current project.' }, true);
        }
        const claim = reviewClaim(claims, {
          projectRoot: ctx.project.rootPath,
          claimId: requestedClaimId,
          reviewState: claimReviewState,
          detail,
        });
        return text({
          claim: {
            id: claim.id,
            status: claim.status,
            reviewState: claim.reviewState,
            updatedAt: claim.updatedAt,
          },
          next: claim.reviewState === 'approved'
            ? 'This approved source-backed claim can now be considered by knowledge compilation.'
            : 'This rejected claim is excluded from retrieval and knowledge compilation.',
        });
      }

      if (action === 'compile') {
        const result = await compileKnowledgeWorkspace({ workspace, projectRoot: ctx.project.rootPath, claims });
        return text({
          proposals: result.proposals.map(proposal => ({
            id: proposal.id,
            targetPath: proposal.targetPath,
            proposalPath: proposal.proposalPath,
            reason: proposal.reason,
          })),
          unchangedPublishedPages: result.published.map(page => page.relativePath),
          next: result.proposals.length ? 'Review a proposal, then use proposal_apply deliberately.' : undefined,
        });
      }

      if (action === 'lint') {
        const codeStore = new CodeGraphStore();
        await codeStore.init(ctx.projectDir);
        const result = await lintKnowledgeWorkspace({ workspace, projectRoot: ctx.project.rootPath, claims, codeStore });
        return text(result);
      }

      if (action === 'proposal_apply') {
        const proposal = requireText(proposalId, 'proposalId');
        if (!proposal) return text({ error: 'proposalId is required for proposal_apply.' }, true);
        const result = await applyKnowledgeProposal({
          projectRoot: ctx.project.rootPath,
          workspace,
          proposalId: proposal,
          allowManualOverwrite: !!allowManualOverwrite,
        });
        return text({
          proposal: { id: result.proposal.id, status: result.proposal.status },
          targetPath: result.targetPath,
        });
      }

      const workflowStore = new WorkflowStore();
      await workflowStore.init(ctx.projectDir);
      const projectRoot = workspace.projectRoot ?? ctx.project.rootPath;

      if (action === 'workflow_import') {
        const result = await importWindsurfWorkflows({ workspace, projectRoot });
        return text({
          imported: result.imported.map(workflow => ({
            id: workflow.id,
            title: workflow.title,
            sourcePath: workflow.sourcePath,
            importedFrom: workflow.importedFrom,
            verificationGates: workflow.verificationGates,
          })),
          skipped: result.skipped,
        });
      }

      const synced = await syncCanonicalWorkflows(workspace);
      if (action === 'workflow_list') {
        return text({
          workflows: workflowStore.listWorkflows(workspace.id).map(workflow => ({
            id: workflow.id,
            title: workflow.title,
            status: workflow.status,
            taskLenses: workflow.taskLenses,
            sourcePath: workflow.sourcePath,
            importedFrom: workflow.importedFrom,
            verificationGates: workflow.verificationGates,
          })),
          parseErrors: synced.errors,
        });
      }

      if (action === 'workflow_select') {
        const selectedTask = requireText(task, 'task');
        if (!selectedTask) return text({ error: 'task is required for workflow_select.' }, true);
        const result = await selectWorkspaceWorkflows({ workspace, task: selectedTask, conditions, startingSnapshotId });
        return text({
          selections: result.selections.map(selection => ({
            id: selection.workflow.id,
            title: selection.workflow.title,
            reasons: selection.reasons,
            firstPhase: selection.firstPhase.title,
            cautions: selection.cautions,
          })),
          parseErrors: result.errors,
        });
      }

      const requestedWorkflowId = requireText(workflowId, 'workflowId');
      if (!requestedWorkflowId) return text({ error: 'workflowId is required for this workflow action.' }, true);
      const workflow = workflowStore.getWorkflow(requestedWorkflowId);
      if (!workflow || workflow.workspaceId !== workspace.id) {
        return text({ error: 'Workflow was not found for this Knowledge Workspace.' }, true);
      }

      if (action === 'workflow_preview' || action === 'workflow_apply') {
        const targetAgent = requireText(agent, 'agent');
        if (!targetAgent) return text({ error: 'agent is required for a workflow adapter action.' }, true);
        const result = action === 'workflow_preview'
          ? await previewWorkflowAdapter({ workflow, projectRoot, agent: targetAgent as any })
          : await applyWorkflowAdapter({ workflow, projectRoot, agent: targetAgent as any });
        return text({
          workflowId: workflow.id,
          agent: targetAgent,
          status: result.status,
          targetPath: result.targetPath,
          reason: result.reason,
          ...(action === 'workflow_preview' ? { review: workflowStore.review(ctx.project.id, workflow) } : {}),
          ...(action === 'workflow_preview' && result.content ? { content: result.content } : {}),
        });
      }

      if (action === 'workflow_run') {
        const runTask = requireText(task, 'task');
        if (!runTask) return text({ error: 'task is required for workflow_run.' }, true);
        if (!outcome) return text({ error: 'outcome is required for workflow_run.' }, true);
        const result = await recordWorkflowRun({
          workspace,
          run: {
            workflowId: workflow.id,
            projectId: ctx.project.id,
            task: runTask,
            outcome,
            ...(verificationVerdict ? { verificationVerdict } : {}),
            ...(requireText(failureReason, 'failureReason') ? { failureReason: requireText(failureReason, 'failureReason') } : {}),
            conditions,
            ...(requireText(startingSnapshotId, 'startingSnapshotId') ? { startingSnapshotId: requireText(startingSnapshotId, 'startingSnapshotId') } : {}),
            selectedEvidence: [...new Set((evidenceIds ?? []).map(item => item.trim()).filter(Boolean))],
          },
        });
        return text({
          id: result.id,
          workflowId: result.workflowId,
          outcome: result.outcome,
          verificationVerdict: result.verificationVerdict,
        });
      }

      return text({ error: 'Unsupported knowledge action.' }, true);
    },
  );
}
