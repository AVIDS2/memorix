export const MINIMAX_H3_IMAGE_MODELS = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"] as const;
export const MINIMAX_H3_IMAGE_TIMEOUT_MS = 600_000;

export function isMiniMaxH3ImageModel(id: string): boolean {
	return MINIMAX_H3_IMAGE_MODELS.some(modelId => modelId === id);
}
