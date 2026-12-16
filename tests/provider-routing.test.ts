import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	resolveAiPlatform,
	resolveBackgroundModel,
	resolveBackgroundProvider,
	resolveClassifierModel,
	resolveClassifierProvider,
	resolveDocumentModel,
	resolveDocumentProvider,
	resolveEmbeddingProvider,
	resolveGeminiVisionModel,
	resolveVisionModel,
	resolveVisionProvider,
	useChatVision,
} from "../src/ai/platform.ts";
import {
	CHAT_PROVIDERS,
	resolveChatModel,
	resolveChatProviderName,
	resolveImageProviderName,
	resolveSttProviderOrder,
	resolveTtsProviderName,
	validateProviderConfiguration,
} from "../src/provider-options.ts";
import { memoryPath } from "../src/runtime-paths.ts";
import { buildWizardEnv } from "../src/wizard.ts";

for (const provider of CHAT_PROVIDERS) {
	test(`${provider.name} can run by itself without inheriting another provider's requirements`, () => {
		const name = provider.name;
		const env = {
			[provider.requiredEnv[0]]: "example",
			...(name === "azure"
				? { AZURE_ENDPOINT: "https://example.test/chat/completions" }
				: {}),
		};
		expect(validateProviderConfiguration(env).errors).toEqual([]);
		expect(resolveAiPlatform(env)).toBe(name);
		expect(resolveChatProviderName(env)).toBe(name);
		expect(resolveChatModel(name, env)).toBe(provider.defaultModel);
		expect(resolveBackgroundProvider(env)).toBe(name);
		expect(resolveBackgroundModel(env)).toBeTruthy();
		expect(resolveClassifierProvider(env)).toBe(
			name === "openai" ? "openai-decisions" : name,
		);
		expect(resolveClassifierModel(env)).toBeTruthy();
		expect(resolveVisionProvider(env)).toBe(name);
		expect(useChatVision({ name, model: provider.defaultModel }, env)).toBe(
			true,
		);
		expect(resolveDocumentProvider(env)).toBe(
			["alibaba", "azure", "fireworks"].includes(name) ? "none" : name,
		);
		expect<string | null>(resolveImageProviderName(env)).toBe(
			["gemini", "openai", "fal"].includes(name) ? name : null,
		);
		expect(resolveEmbeddingProvider(env)).toBe(
			["gemini", "openai"].includes(name) ? name : "none",
		);
		expect<string[]>(resolveSttProviderOrder(env)).toEqual(
			["gemini", "openai", "deepseek", "fal"].includes(name) ? [name] : [],
		);
		expect<string | null>(resolveTtsProviderName(env)).toBe(
			["openai", "fal"].includes(name) ? name : null,
		);
		const wizard = buildWizardEnv(
			{
				botToken: "123:example",
				ownerUserId: "123",
				language: "es",
				[name === "gemini" ? "googleApiKey" : `${name}ApiKey`]: "example",
				azureEndpoint: env.AZURE_ENDPOINT,
			},
			{},
		);
		expect(wizard).toContain(`${provider.requiredEnv[0]}=example`);
		expect(wizard).not.toContain("_PROVIDER=");
		expect(wizard).not.toContain("_MODEL=");
	});
}

test("incomplete credentials cannot silently override a usable platform", () => {
	const azure = { AZURE_API_KEY: "example" };
	expect(validateProviderConfiguration(azure).errors.join()).toContain(
		"AZURE_ENDPOINT",
	);
	expect(
		validateProviderConfiguration({
			LEMON_FOX_API_KEY: "example",
		}).errors.join(),
	).toContain("chat credential");
	const env = { ...azure, FIREWORKS_API_KEY: "example" };
	expect(resolveAiPlatform(env)).toBe("fireworks");
	expect(
		validateProviderConfiguration({
			...env,
			VISION_PROVIDER: "azure",
		}).errors.join(),
	).toContain("AZURE_ENDPOINT");
	expect(
		validateProviderConfiguration({
			...env,
			DOCUMENT_PROVIDER: "fireworks",
		}).errors.join(),
	).toContain("DOCUMENT_PROVIDER");
	expect(
		validateProviderConfiguration({
			...env,
			CLASSIFIER_PROVIDER: "openrouter",
			OPENROUTER_TRANSPORT: "fal",
		}).errors.join(),
	).toContain("FAL_API_KEY");
});

test("the platform fills compatible gaps while chat, vision and model overrides stay independent", () => {
	const env = {
		AI_PLATFORM: "deepseek",
		DEEPSEEK_API_KEY: "example",
		FAL_API_KEY: "example",
		ANTHROPIC_API_KEY: "example",
		CHAT_PROVIDER: "anthropic",
	};
	const chat = { name: "anthropic", model: "chat-only" };
	expect(useChatVision(chat, env)).toBe(false);
	expect<string | null>(resolveImageProviderName(env)).toBe("fal");
	expect<string | null>(resolveTtsProviderName(env)).toBe("fal");
	expect<string[]>(resolveSttProviderOrder(env)).toEqual(["deepseek", "fal"]);
	expect(resolveClassifierProvider(env)).toBe("deepseek");
	const vision = {
		...env,
		VISION_PROVIDER: "anthropic",
		VISION_MODEL: "photo-only",
	};
	expect(resolveVisionModel(vision)).toBe("photo-only");
	expect(resolveGeminiVisionModel(vision)).not.toBe("photo-only");
	expect(
		resolveDocumentModel({
			...vision,
			DOCUMENT_PROVIDER: "fal",
			DOCUMENT_MODEL: "pdf-only",
		}),
	).toBe("pdf-only");
	expect(useChatVision(chat, vision)).toBe(false);
	expect(useChatVision({ ...chat, model: "photo-only" }, vision)).toBe(true);
	expect(resolveChatModel("anthropic", vision)).not.toBe("photo-only");
	expect(
		resolveTtsProviderName({
			CARTESIA_API_KEY: "example",
			CARTESIA_VOICE_ID: "voice",
		}),
	).toBe("cartesia");
});

test("setup preserves explicit choices and refuses multiline credentials", () => {
	const data = {
		botToken: "123:example",
		ownerUserId: "123",
		language: "es" as const,
		anthropicApiKey: "",
		falApiKey: "new",
		falModel: "custom",
	};
	const old = {
		ANTHROPIC_API_KEY: "saved",
		CHAT_PROVIDER: "anthropic",
		IMAGE_PROVIDER: "fal",
	};
	const saved = buildWizardEnv(data, old);
	for (const line of [
		"ANTHROPIC_API_KEY=saved",
		"CHAT_PROVIDER=anthropic",
		"IMAGE_PROVIDER=fal",
		"FAL_API_KEY=new",
		"FAL_MODEL=custom",
	])
		expect(saved).toContain(line);
	const reset = buildWizardEnv(
		{
			...data,
			CHAT_PROVIDER: "",
			AI_PLATFORM: "deepseek",
			deepseekApiKey: "example",
			TTS_PROVIDER: "lemonfox",
			LEMON_FOX_API_KEY: "example",
		},
		old,
	);
	expect(reset).not.toContain("CHAT_PROVIDER=");
	expect(reset).toContain("AI_PLATFORM=deepseek");
	expect(reset).toContain("TTS_PROVIDER=lemonfox");
	expect(reset).toContain("LEMON_FOX_API_KEY=example");
	expect(() =>
		buildWizardEnv({ ...data, falApiKey: "example\nCHAT_PROVIDER=fal" }, old),
	).toThrow("single-line");
});

test("offline CLI shows the selected routes without exposing credentials or needing a channel", () => {
	const cwd = memoryPath("offline-settings");
	mkdirSync(cwd, { recursive: true });
	const run = (env: Record<string, string>) =>
		Bun.spawnSync(
			[
				process.execPath,
				"--no-env-file",
				join(import.meta.dir, "../index.ts"),
				"--show-providers",
			],
			{ cwd, env },
		);
	const key = "secret-offline-test";
	const result = run({ DEEPSEEK_API_KEY: key });
	expect(result.exitCode).toBe(0);
	const output = result.stdout.toString() + result.stderr.toString();
	expect(output).toContain("Chat model: deepseek-flash");
	expect(output).toContain("Classifiers: deepseek (deepseek-flash)");
	expect(output).toContain("Image provider: none");
	expect(output).not.toContain(key);
	const invalid = run({ DEEPSEEK_API_KEY: key, IMAGE_PROVIDER: "openai" });
	expect(invalid.exitCode).toBe(1);
	expect(invalid.stderr.toString()).toContain("OPENAI_API_KEY");
});

test("OpenAI is the default with all three keys, and explicit routes still win", () => {
	const keys = {
		GOOGLE_API_KEY: "google",
		DEEPSEEK_API_KEY: "deepseek",
		OPENAI_API_KEY: "openai",
	};
	expect(validateProviderConfiguration(keys).errors).toEqual([]);
	expect(resolveAiPlatform(keys)).toBe("openai");
	expect(resolveChatProviderName(keys)).toBe("openai");
	expect(resolveBackgroundProvider(keys)).toBe("openai");
	expect(resolveClassifierProvider(keys)).toBe("openai-decisions");
	expect(resolveVisionProvider(keys)).toBe("openai");
	expect(resolveDocumentProvider(keys)).toBe("openai");
	expect(resolveImageProviderName(keys)).toBe("openai");
	expect(resolveEmbeddingProvider(keys)).toBe("openai");
	expect(resolveSttProviderOrder(keys)).toEqual([
		"openai",
		"gemini",
		"deepseek",
	]);
	const voice = { ...keys, ELEVENLABS_API_KEY: "voice" };
	expect(resolveTtsProviderName(voice)).toBe("openai");
	expect(resolveTtsProviderName({ ...voice, TTS_PROVIDER: "elevenlabs" })).toBe(
		"elevenlabs",
	);
	const flash = { ...keys, AI_PLATFORM: "deepseek" };
	expect(resolveChatProviderName(flash)).toBe("deepseek");
	expect(resolveClassifierProvider(flash)).toBe("deepseek");
	expect(resolveImageProviderName(flash)).toBe("openai");
	expect(resolveEmbeddingProvider(flash)).toBe("openai");
	expect(
		resolveEmbeddingProvider({ ...keys, EMBEDDING_PROVIDER: "gemini" }),
	).toBe("gemini");
	expect(resolveChatProviderName({ ...keys, OPENAI_API_KEY: "  " })).toBe(
		"gemini",
	);
	expect(resolveChatProviderName({ ...keys, AI_PLATFORM: "gemini" })).toBe(
		"gemini",
	);
});
