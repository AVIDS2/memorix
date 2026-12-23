import { loadTomlConfig } from './toml-loader.js';

// Media jobs may run without a checkout. A project cannot opt the user into
// network tools, or redirect the media endpoints through project TOML.
export function getMediaConfig(homeDir?: string) {
  const config = loadTomlConfig({ homeDir, projectRoot: null });
  const media = config.media;
  const val = (env: string | undefined, saved?: string) =>
    env?.trim() || (typeof saved === 'string' ? saved.trim() || undefined : undefined);
  const flag = (env: string | undefined, saved?: boolean) =>
    env === undefined ? saved === true : env === '1';
  return {
    generation: flag(process.env.MEMORIX_MCP_MEDIA_GENERATION, config.server?.mcp_media_generation),
    transcription: flag(process.env.MEMORIX_MCP_MEDIA_TRANSCRIPTION, config.server?.mcp_media_transcription),
    region: val(process.env.MINIMAX_REGION, media?.minimax?.region),
    globalKey: val(process.env.MINIMAX_API_KEY, media?.minimax?.api_key),
    cnKey: val(process.env.MINIMAX_CN_API_KEY, media?.minimax?.cn_api_key),
    imageModel: val(process.env.MINIMAX_IMAGE_MODEL, media?.minimax?.image_model),
    videoModel: val(process.env.MINIMAX_VIDEO_MODEL, media?.minimax?.video_model),
    imageUrl: val(process.env.MINIMAX_IMAGE_BASE_URL, media?.minimax?.image_base_url),
    videoUrl: val(process.env.MINIMAX_VIDEO_BASE_URL, media?.minimax?.video_base_url),
    audioProvider: val(process.env.MEMORIX_TRANSCRIPTION_PROVIDER, media?.transcription?.provider),
    audioModel: val(process.env.MEMORIX_TRANSCRIPTION_MODEL, media?.transcription?.model),
    openaiKey: val(process.env.OPENAI_API_KEY, media?.transcription?.openai_api_key),
    groqKey: val(process.env.GROQ_API_KEY, media?.transcription?.groq_api_key),
  };
}
