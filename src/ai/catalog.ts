// Catalog order is the automatic chat priority. Keep optional services independent.
export const DEEPSEEK_FLASH = "deepseek-flash";
export const DEFAULT_GEMINI_CHAT_MODEL = "gemini-3.6-flash";
export const DEFAULT_OPENAI_CHAT_MODEL = "gpt-6.2-sol";

export interface ProviderOption<Name extends string> {
	name: Name;
	label: string;
	requiredEnv: readonly string[];
	modelEnv?: string;
	defaultModel?: string;
	description: string;
}

export const CHAT_PROVIDERS = [
	{
		name: "openai",
		label: "OpenAI",
		requiredEnv: ["OPENAI_API_KEY"],
		modelEnv: "OPENAI_MODEL",
		defaultModel: DEFAULT_OPENAI_CHAT_MODEL,
		description:
			"Chat through OpenAI. With only OPENAI_API_KEY, the same key can also cover embeddings, STT, TTS, images, PDFs, and background work.",
	},
	{
		name: "gemini",
		label: "Gemini",
		requiredEnv: ["GOOGLE_API_KEY"],
		modelEnv: "GEMINI_MODEL",
		defaultModel: DEFAULT_GEMINI_CHAT_MODEL,
		description: "Main Google chat provider with native inline image support.",
	},
	{
		name: "deepseek",
		label: "DeepSeek",
		requiredEnv: ["DEEPSEEK_API_KEY"],
		modelEnv: "DEEPSEEK_MODEL",
		defaultModel: DEEPSEEK_FLASH,
		description:
			"Chat through DeepSeek's OpenAI-compatible chat completions API.",
	},
	{
		name: "fal",
		label: "fal.ai",
		requiredEnv: ["FAL_API_KEY"],
		modelEnv: "FAL_MODEL",
		defaultModel: "google/gemini-3.6-flash",
		description: "Chat through fal.ai's OpenRouter proxy.",
	},
	{
		name: "openrouter",
		label: "OpenRouter",
		requiredEnv: ["OPENROUTER_API_KEY"],
		modelEnv: "OPENROUTER_MODEL",
		defaultModel: "anthropic/claude-sonnet-4.6",
		description: "Chat through OpenRouter.",
	},
	{
		name: "anthropic",
		label: "Anthropic",
		requiredEnv: ["ANTHROPIC_API_KEY"],
		modelEnv: "ANTHROPIC_MODEL",
		defaultModel: "claude-sonnet-4-6",
		description: "Chat through Anthropic.",
	},
	{
		name: "azure",
		label: "Azure OpenAI",
		requiredEnv: ["AZURE_API_KEY", "AZURE_ENDPOINT"],
		modelEnv: "AZURE_MODEL",
		defaultModel: "Kimi-K2.5",
		description: "Chat through an Azure OpenAI-compatible deployment.",
	},
	{
		name: "alibaba",
		label: "Alibaba DashScope",
		requiredEnv: ["DASHSCOPE_API_KEY"],
		modelEnv: "DASHSCOPE_MODEL",
		defaultModel: "qwen3.5-plus",
		description: "Chat through Alibaba DashScope.",
	},
	{
		name: "fireworks",
		label: "Fireworks AI",
		requiredEnv: ["FIREWORKS_API_KEY"],
		modelEnv: "FIREWORKS_MODEL",
		defaultModel: "accounts/fireworks/models/glm-5p3-flash",
		description: "Chat through Fireworks AI.",
	},
] as const satisfies readonly ProviderOption<string>[];

export type ChatProviderName = (typeof CHAT_PROVIDERS)[number]["name"];
export const AI_PLATFORMS = CHAT_PROVIDERS.map(({ name }) => name);

export function resolveChatModel(
	name: ChatProviderName,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const option = CHAT_PROVIDERS.find((provider) => provider.name === name);
	if (!option) throw new Error(`Unknown chat provider: ${name}`);
	return env[option.modelEnv]?.trim() || option.defaultModel;
}

export const DEFAULT_OPENAI_IMAGE_MODEL = "gpt-image-2.6-sunburst";
export const IMAGE_PROVIDERS = [
	{
		name: "openai",
		label: "OpenAI",
		requiredEnv: ["OPENAI_API_KEY"],
		modelEnv: "OPENAI_IMAGE_MODEL",
		defaultModel: DEFAULT_OPENAI_IMAGE_MODEL,
		description: "OpenAI Images API for image generation and editing.",
	},
	{
		name: "gemini",
		label: "Gemini",
		requiredEnv: ["GOOGLE_API_KEY"],
		description: "Gemini character image generation and editing.",
	},
	{
		name: "fal",
		label: "fal.ai",
		requiredEnv: ["FAL_API_KEY"],
		modelEnv: "FAL_IMAGE_MODEL",
		defaultModel: "nano-banana-pro",
		description: "Alternative image provider using Nano Banana Pro by default.",
	},
] as const satisfies readonly ProviderOption<string>[];
