// //// Neoffice — added file (no upstream equivalent)
// Live captions: where the two engines answer, read once from the environment.
// These are addresses and credentials, not a switch: without them the SFU has
// nothing to listen with, says `captions_unavailable`, and the client hides the
// menu instead of showing a button that does nothing.

export interface CaptionsConfig {
	/** OpenAI-style base URL of the speech-to-text service (without /v1). */
	sttUrl: string;
	sttKey: string;
	/** OpenAI-style base URL of the language model that translates. */
	llmUrl: string;
	llmKey: string;
	llmModel: string;
	/** WebSocket address of the voice (speech.ts). Without it, captions are read and not heard. */
	speakUrl: string | null;
}

/** Returns null when an address is missing or is not http(s). */
export function loadCaptionsConfig(
	env: NodeJS.ProcessEnv = process.env,
): CaptionsConfig | null {
	const base = (value: string | undefined): string | null => {
		const url = (value ?? '').trim().replace(/\/+$/, '');
		return /^https?:\/\//.test(url) ? url : null;
	};
	const sttUrl = base(env.CAPTIONS_STT_URL);
	const llmUrl = base(env.CAPTIONS_LLM_URL);
	if (!sttUrl || !llmUrl) return null;
	return {
		sttUrl,
		sttKey: env.CAPTIONS_STT_KEY ?? '',
		llmUrl,
		llmKey: env.CAPTIONS_LLM_KEY ?? '',
		llmModel: env.CAPTIONS_LLM_MODEL || 'nora',
		speakUrl: /^wss?:\/\//.test((env.CAPTIONS_SPEAK_URL ?? '').trim())
			? (env.CAPTIONS_SPEAK_URL ?? '').trim()
			: null,
	};
}
