import { z } from 'zod/v4';
import { sanitizeCredentials } from '../../memory/secret-filter.js';
import type { ServerContext, ToolRegistrar } from '../server-context.js';

export function registerMediaTools(registrar: ToolRegistrar, ctx: ServerContext): void {
  const {
    requireResolvedProject,
    getRequestContext,
    getObservationReader,
  } = ctx;

  function matchesImagePrefix(bytes: Uint8Array, prefix: number[]): boolean {
    return prefix.every((byte, index) => bytes[index] === byte);
  }

  function detectReferenceImageMimeType(bytes: Uint8Array): string | undefined {
    if (bytes.length >= 8 && matchesImagePrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
    if (bytes.length >= 3 && matchesImagePrefix(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
    if (bytes.length >= 6 && (Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF87a' || Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF89a')) return 'image/gif';
    if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp';
    return undefined;
  }

  // The advertised schema matches what the operator actually enabled: a
  // closed gate means the action does not exist for the agent, not that it
  // exists and throws. The handler keeps its own runtime checks as well.
  const mediaGenerationEnabled = process.env.MEMORIX_MCP_MEDIA_GENERATION === '1';
  const mediaTranscriptionEnabled = process.env.MEMORIX_MCP_MEDIA_TRANSCRIPTION === '1';
  const mediaGenerationOrTranscription = mediaGenerationEnabled || mediaTranscriptionEnabled;

  registrar.registerTool(
    'memorix_media',
    {
      title: 'Manage Controlled Media',
      description:
        'Use the controlled local media library for an explicit import, attachment, inspection, or MiniMax generation request. ' +
        'Assets stay outside the Git worktree and enter normal memory only when attach is explicitly true. ' +
        'Use the CLI for destructive removal, quota cleanup, and direct generation. ' +
        'MCP generation is disabled by default and requires MEMORIX_MCP_MEDIA_GENERATION=1 after the operator reviews provider billing.',
      inputSchema: {
        action: z.enum([
          'import', 'attach', 'list', 'show', 'derive-pdf', 'status', 'cancel',
          ...(mediaTranscriptionEnabled ? ['derive-audio'] : []),
          ...(mediaGenerationEnabled ? ['generate-image', 'generate-video'] : []),
        ] as [string, ...string[]]),
        path: z.string().optional().describe('Explicit local image/audio/video/PDF path for import.'),
        assetId: z.string().optional().describe('Controlled MediaAsset ID for attach/show.'),
        jobId: z.string().optional().describe('Durable media job ID for status.'),
        kind: z.enum(['image', 'audio', 'video', 'document']).optional().describe('Optional asset list filter.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum assets to list.'),
        title: z.string().optional().describe('Observation title when attaching generated/imported output.'),
        narrative: z.string().optional().describe('Short retrieval text when attaching an asset.'),
        maxPages: z.number().int().min(1).max(100).optional().describe('Bounded PDF extraction page limit.'),
        maxChars: z.number().int().min(1).max(60_000).optional().describe('Bounded PDF extraction character limit.'),
        attach: z.boolean().optional().describe('Attach generated/imported output to normal project memory explicitly.'),
        ...(mediaGenerationOrTranscription ? {
          model: z.string().max(160).optional().describe('Provider model for the selected media action.'),
          prompt: z.string().optional().describe('Explicit prompt for generation or transcription.'),
        } : {}),
        ...(mediaTranscriptionEnabled ? {
          provider: z.enum(['openai', 'groq']).optional().describe('Explicit audio transcription provider.'),
          language: z.string().max(32).optional().describe('Optional ISO-639-1 hint for audio transcription.'),
        } : {}),
        ...(mediaGenerationEnabled ? {
          image: z.string().optional().describe('Base64-encoded reference image for image-to-image generation.'),
          firstFrameImageUrl: z.string().optional().describe('Public HTTPS first-frame image URL for MiniMax video generation; stored with the queued job.'),
          region: z.enum(['global', 'cn']).optional().describe('MiniMax deployment region.'),
          n: z.number().int().min(1).max(4).optional().describe('Image output count.'),
          ratio: z.enum(['adaptive', '1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9']).optional().describe('Image or video aspect ratio.'),
          width: z.number().int().min(1).max(8192).optional().describe('Requested image width.'),
          height: z.number().int().min(1).max(8192).optional().describe('Requested image height.'),
          duration: z.union([z.literal(5), z.literal(10)]).optional().describe('MiniMax video duration in seconds.'),
        } : {}),
      },
    },
    async (rawArgs) => {
      const {
        action, path: assetPath, assetId, jobId, kind, limit, title, narrative,
        prompt, image, firstFrameImageUrl, model, provider, language, region,
        n, ratio, width, height, duration, maxPages, maxChars, attach,
      } = rawArgs as {
        action: string;
        path?: string;
        assetId?: string;
        jobId?: string;
        kind?: 'image' | 'document' | 'audio' | 'video';
        limit?: number;
        title?: string;
        narrative?: string;
        prompt?: string;
        image?: string;
        firstFrameImageUrl?: string;
        model?: string;
        provider?: 'openai' | 'groq';
        language?: string;
        region?: 'global' | 'cn';
        n?: number;
        ratio?: 'adaptive' | '1:1' | '16:9' | '4:3' | '3:2' | '2:3' | '3:4' | '9:16' | '21:9';
        width?: number;
        height?: number;
        duration?: 5 | 10;
        maxPages?: number;
        maxChars?: number;
        attach?: boolean;
      };
      const unresolved = requireResolvedProject('manage controlled media');
      if (unresolved) return unresolved;
      const safeError = (error: unknown) => sanitizeCredentials(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 1_000);
      const attachAsset = async (asset: import('../../media/types.js').MediaAsset, attachmentTitle?: string, attachmentNarrative?: string) => {
        const { attachMediaAssetToObservation } = await import('../../media/attachment.js');
        const requestContext = getRequestContext();
        return attachMediaAssetToObservation({
          dataDir: ctx.projectDir,
          projectId: ctx.project.id,
          asset,
          title: attachmentTitle?.trim() || `Media asset: ${asset.sourceLabel ?? asset.id}`,
          narrative: attachmentNarrative,
          concepts: ['mcp-media'],
          visibility: 'project',
          visibilityReader: getObservationReader(),
          ...(requestContext.actorId ? { createdByAgentId: requestContext.actorId } : {}),
        });
      };
      const result = (value: Record<string, unknown>) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
      });
      const mcpGenerationEnabled = process.env.MEMORIX_MCP_MEDIA_GENERATION === '1';
      const mcpTranscriptionEnabled = process.env.MEMORIX_MCP_MEDIA_TRANSCRIPTION === '1';

      try {
        const { MediaStore } = await import('../../media/media-store.js');
        const store = new MediaStore(ctx.projectDir);
        if (action === 'list') {
          return result({
            action,
            projectId: ctx.project.id,
            assets: store.listAssets(ctx.project.id, { kind, limit: limit ?? 50 }),
          });
        }
        if (action === 'show') {
          if (!assetId?.trim()) throw new Error('assetId is required for media show');
          const asset = store.getAsset(ctx.project.id, assetId);
          if (!asset) throw new Error(`Media asset not found: ${assetId}`);
          return result({
            action,
            projectId: ctx.project.id,
            asset,
            links: store.listLinks(ctx.project.id, asset.id),
            derivations: store.listDerivations(ctx.project.id, asset.id),
          });
        }
        if (action === 'status') {
          if (!jobId?.trim()) throw new Error('jobId is required for media status');
          const job = store.getJob(ctx.project.id, jobId);
          if (!job) throw new Error(`Media job not found: ${jobId}`);
          return result({ action, projectId: ctx.project.id, job });
        }
        if (action === 'cancel') {
          if (!jobId?.trim()) throw new Error('jobId is required for media cancel');
          return result({ action, projectId: ctx.project.id, job: store.cancelJob(ctx.project.id, jobId) });
        }
        if (action === 'attach') {
          if (!assetId?.trim()) throw new Error('assetId is required for media attach');
          const asset = store.getAsset(ctx.project.id, assetId);
          if (!asset) throw new Error(`Media asset not found: ${assetId}`);
          const description = store.listDerivations(ctx.project.id, asset.id)
            .find((item) => item.kind === 'description' && item.status === 'ready')?.content;
          const observation = await attachAsset(asset, title, narrative ?? description);
          return result({ action, projectId: ctx.project.id, asset, observation });
        }
        if (action === 'import') {
          if (!assetPath?.trim()) throw new Error('path is required for media import');
          const { importMediaFile } = await import('../../media/asset-store.js');
          const imported = await importMediaFile({
            dataDir: ctx.projectDir,
            projectId: ctx.project.id,
            filePath: assetPath,
          });
          const observation = attach === true
            ? await attachAsset(imported.asset, title, narrative)
            : undefined;
          return result({ action, projectId: ctx.project.id, ...imported, ...(observation ? { observation } : {}) });
        }
        if (action === 'derive-pdf') {
          if (!assetId?.trim()) throw new Error('assetId is required for PDF text derivation');
          const { derivePdfText } = await import('../../media/pdf.js');
          const boundedChars = maxChars ?? 60_000;
          const derived = await derivePdfText({
            dataDir: ctx.projectDir,
            projectId: ctx.project.id,
            assetId,
            maxPages: maxPages ?? 50,
            maxChars: boundedChars,
            chunkChars: Math.min(6_000, boundedChars),
          });
          const observations = [];
          if (attach === true) {
            for (const chunk of derived.chunks) {
              observations.push(await attachAsset(
                derived.asset,
                `${title?.trim() || `PDF: ${derived.asset.sourceLabel ?? derived.asset.id}`} (pages ${chunk.pageStart}-${chunk.pageEnd})`,
                chunk.text,
              ));
            }
          }
          return result({ action, projectId: ctx.project.id, ...derived, observations });
        }
        if (action === 'derive-audio') {
          if (!mcpTranscriptionEnabled) {
            throw new Error('MCP audio transcription is disabled. Use the CLI, or set MEMORIX_MCP_MEDIA_TRANSCRIPTION=1 after reviewing provider billing.');
          }
          if (!assetId?.trim()) throw new Error('assetId is required for audio transcription');
          const { queueAudioTranscription } = await import('../../media/audio-jobs.js');
          const queued = queueAudioTranscription({
            dataDir: ctx.projectDir,
            projectId: ctx.project.id,
            assetId,
            ...(provider ? { provider } : {}),
            ...(model?.trim() ? { model } : {}),
            ...(language?.trim() ? { language } : {}),
            ...(prompt?.trim() ? { prompt } : {}),
            attachOnComplete: attach === true,
            observationTitle: title,
          });
          return result({ action, projectId: ctx.project.id, ...queued });
        }
        if (action === 'generate-image') {
          if (!mcpGenerationEnabled) {
            throw new Error('MCP media generation is disabled. Use the CLI, or set MEMORIX_MCP_MEDIA_GENERATION=1 after reviewing provider billing.');
          }
          if (!prompt?.trim()) throw new Error('prompt is required for image generation');
          const imageRatio: '1:1' | '16:9' | '4:3' | '3:2' | '2:3' | '3:4' | '9:16' | '21:9' | undefined =
            ratio === '1:1' || ratio === '16:9' || ratio === '4:3' || ratio === '3:2' || ratio === '2:3'
              || ratio === '3:4' || ratio === '9:16' || ratio === '21:9'
              ? ratio
              : undefined;
          if (ratio && !imageRatio) throw new Error('generate-image received an unsupported aspect ratio');
          let subjectImages: Array<{ data: string; mimeType: string }> | undefined;
          if (image?.trim()) {
            const { decodeBase64ImagePayload } = await import('../../multimodal/image-payload.js');
            const bytes = decodeBase64ImagePayload(image);
            const mimeType = detectReferenceImageMimeType(bytes);
            if (!mimeType) throw new Error('Reference image must be a PNG, JPEG, GIF, or WebP image');
            subjectImages = [{ data: bytes.toString('base64'), mimeType }];
          }
          const { generateMiniMaxImages, resolveImageModel } = await import('../../media/minimax.js');
          const generated = await generateMiniMaxImages({
            dataDir: ctx.projectDir,
            projectId: ctx.project.id,
            prompt,
            model: resolveImageModel(model),
            region,
            n,
            aspectRatio: imageRatio,
            width,
            height,
            subjectImages,
          });
          const observations = attach === true
            ? await Promise.all(generated.assets.map(({ asset }) => attachAsset(
              asset,
              title ?? `MiniMax image: ${asset.sourceLabel ?? asset.id}`,
              narrative ?? `Generated with ${generated.provider}/${generated.model}. Prompt: ${prompt}`,
            )))
            : [];
          return result({ action, projectId: ctx.project.id, ...generated, observations });
        }
        if (action === 'generate-video') {
          if (!mcpGenerationEnabled) {
            throw new Error('MCP media generation is disabled. Use the CLI, or set MEMORIX_MCP_MEDIA_GENERATION=1 after reviewing provider billing.');
          }
          if (!prompt?.trim()) throw new Error('prompt is required for video generation');
          if (model && model !== 'MiniMax-H3') throw new Error('generate-video accepts MiniMax-H3');
          const videoRatio: 'adaptive' | '1:1' | '16:9' | '9:16' | undefined =
            ratio === 'adaptive' || ratio === '1:1' || ratio === '16:9' || ratio === '9:16'
              ? ratio
              : undefined;
          if (ratio && !videoRatio) throw new Error('generate-video received an unsupported aspect ratio');
          const { queueMiniMaxVideoGeneration } = await import('../../media/video-jobs.js');
          const queued = queueMiniMaxVideoGeneration({
            dataDir: ctx.projectDir,
            projectId: ctx.project.id,
            prompt,
            firstFrameImageUrl,
            ...(model === 'MiniMax-H3' ? { model } : {}),
            ...(region ? { region } : {}),
            ...(videoRatio ? { ratio: videoRatio } : {}),
            ...(duration ? { duration } : {}),
            attachOnComplete: attach === true,
            observationTitle: title,
          });
          return result({ action, projectId: ctx.project.id, ...queued });
        }
        throw new Error(`Unsupported media action: ${action}`);
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Media operation failed: ${safeError(error)}` }],
          isError: true as const,
        };
      }
    },
  );

  registrar.registerTool(
    'memorix_ingest_image',
    {
      title: 'Ingest Image',
      description:
        'Legacy compatibility path: import caller-provided image bytes into the controlled local asset library, then store a text retrieval projection. ' +
        'For durable media operations, prefer memorix_media or the media CLI.',
      inputSchema: {
        base64: z.string().describe('Base64-encoded image data'),
        mimeType: z.string().optional().describe('Deprecated compatibility hint. Memorix detects the actual MIME type from the image bytes.'),
        filename: z.string().optional().describe('Original filename'),
        prompt: z.string().optional().describe('Custom analysis prompt'),
      },
    },
    async (args) => {
      try {
        const { decodeBase64ImagePayload } = await import('../../multimodal/image-payload.js');
        const bytes = decodeBase64ImagePayload(args.base64);
        const filename = args.filename?.trim() || `image-${Date.now()}.png`;
        const { importMediaBuffer, readMediaAsset } = await import('../../media/asset-store.js');
        const imported = await importMediaBuffer({
          dataDir: ctx.projectDir,
          projectId: ctx.project.id,
          bytes,
          filename,
          sourceKind: 'import',
        });
        if (imported.asset.kind !== 'image') {
          throw new Error(`Expected an image payload, detected ${imported.asset.mimeType}`);
        }

        let analysis: { description: string; tags: string[]; entities: string[] };
        let analysisWarning: string | undefined;
        try {
          const { analyzeImage } = await import('../../multimodal/image-loader.js');
          const controlledBytes = await readMediaAsset(ctx.projectDir, imported.asset);
          analysis = await analyzeImage({
            base64: controlledBytes.toString('base64'),
            mimeType: imported.asset.mimeType,
            filename,
            prompt: args.prompt,
          });
        } catch (analysisError) {
          analysis = {
            description: `Imported image asset ${filename}. Visual analysis is unavailable; use the controlled asset reference for high-fidelity inspection.`,
            tags: ['image', imported.asset.mimeType],
            entities: [],
          };
          analysisWarning = sanitizeCredentials(
            analysisError instanceof Error ? analysisError.message : String(analysisError),
          ).slice(0, 500);
        }

        const { MediaStore } = await import('../../media/media-store.js');
        new MediaStore(ctx.projectDir).addDerivation({
          projectId: ctx.project.id,
          assetId: imported.asset.id,
          kind: 'description',
          content: analysis.description,
          status: 'ready',
        });
        const { attachMediaAssetToObservation } = await import('../../media/attachment.js');
        const requestContext = getRequestContext();
        const observation = await attachMediaAssetToObservation({
          dataDir: ctx.projectDir,
          projectId: ctx.project.id,
          asset: imported.asset,
          entityName: filename.replace(/\.[^.]+$/, '') || `image-${Date.now()}`,
          title: `Image analysis: ${filename}`,
          narrative: analysis.description,
          concepts: analysis.tags,
          facts: analysis.entities,
          visibility: 'project',
          visibilityReader: getObservationReader(),
          ...(requestContext.actorId ? { createdByAgentId: requestContext.actorId } : {}),
        });
        return {
          content: [{
            type: 'text' as const,
            text: `\uD83D\uDDBC\uFE0F Image imported and analyzed\n` +
              `Asset: ${imported.asset.id}\n` +
              `Observation #${observation.id}\n` +
              `Tags: ${analysis.tags.join(', ') || 'none'}\n` +
              `Preview: ${analysis.description.slice(0, 300)}${analysis.description.length > 300 ? '\u2026' : ''}` +
              (analysisWarning ? '\nVisual analysis fallback was used.' : ''),
          }],
        };
      } catch (err: unknown) {
        return {
          content: [{
            type: 'text' as const,
            text: `[ERROR] Image ingestion failed: ${sanitizeCredentials(err instanceof Error ? err.message : String(err))}`,
          }],
          isError: true,
        };
      }
    },
  );
}
