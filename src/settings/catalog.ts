import {
	CHAT_PROVIDERS,
	FAL_IMAGE_MODELS,
	PROVIDER_CHOICES,
	STT_PROVIDERS,
	TTS_PROVIDERS,
} from "../provider-options.ts";

export const sections = {
	keys: "🔑 Claves",
	routes: "🔀 Proveedores",
	chat: "💬 Modelos de chat",
	models: "🧠 Otros modelos",
	voices: "🎙 Voces",
	features: "⚙️ Funciones",
};
export type Section = keyof typeof sections;
export interface Field {
	section: Section;
	label: string;
	choices?: readonly string[];
	defaultOn?: boolean;
}
export const fields = new Map<string, Field>();
const providers = [...CHAT_PROVIDERS, ...TTS_PROVIDERS, ...STT_PROVIDERS];
for (const p of providers)
	fields.set(p.requiredEnv[0], { section: "keys", label: p.label });
for (const [key, label] of Object.entries({
	TYPESAFE_API_KEY: "TypeSafe",
	BRAVE_API_KEY: "Brave Search",
	BROWSERBASE_API_KEY: "Browserbase",
}))
	fields.set(key, { section: "keys", label });

const routes: Record<keyof typeof PROVIDER_CHOICES, string> = {
	AI_PLATFORM: "Plataforma principal",
	CHAT_PROVIDER: "Conversación",
	BACKGROUND_PROVIDER: "Memoria y tareas internas",
	CLASSIFIER_PROVIDER: "Decisiones",
	VISION_PROVIDER: "Lectura de fotos",
	DOCUMENT_PROVIDER: "Lectura de PDF",
	VIDEO_PROVIDER: "Videos de Telegram",
	IMAGE_PROVIDER: "Generación de imágenes",
	EMBEDDING_PROVIDER: "Búsqueda vectorial",
	STT_PROVIDER: "Transcribir audio",
	TTS_PROVIDER: "Responder con voz",
};
for (const [key, choices] of Object.entries(PROVIDER_CHOICES))
	fields.set(key, {
		section: "routes",
		label: routes[key as keyof typeof routes],
		choices,
	});
fields.set("OPENROUTER_TRANSPORT", {
	section: "routes",
	label: "Conexión a OpenRouter",
	choices: ["direct", "fal"],
});
fields.set("YOUTUBE_PROVIDER", {
	section: "routes",
	label: "YouTube",
	choices: ["gemini"],
});
for (const p of CHAT_PROVIDERS)
	fields.set(p.modelEnv, {
		section: "chat",
		label: p.label,
		choices: p.name === "deepseek" ? [p.defaultModel] : undefined,
	});
for (const [key, label] of Object.entries({
	BACKGROUND_MODEL: "Memoria y tareas internas",
	CLASSIFIER_MODEL: "Clasificador de texto",
	TYPESAFE_MODEL: "TypeSafe",
	VISION_MODEL: "Lectura de fotos",
	DOCUMENT_MODEL: "Lectura de PDF",
	VIDEO_MODEL: "Videos de Telegram",
	EMBEDDING_MODEL: "Búsqueda vectorial",
	OPENAI_IMAGE_MODEL: "Imágenes · OpenAI",
	GEMINI_IMAGE_MODEL: "Imágenes · Gemini",
	FAL_IMAGE_MODEL: "Imágenes · fal",
	OPENAI_STT_MODEL: "Transcripción · OpenAI",
	GEMINI_STT_MODEL: "Transcripción · Gemini",
	OPENAI_TTS_MODEL: "Voz · OpenAI",
	CARTESIA_MODEL: "Voz · Cartesia",
	ELEVENLABS_MODEL: "Voz · ElevenLabs",
	INWORLD_MODEL: "Voz · Inworld",
}))
	fields.set(key, {
		section: "models",
		label,
		choices:
			key === "FAL_IMAGE_MODEL"
				? FAL_IMAGE_MODELS.map((m) => m.name)
				: undefined,
	});
for (const [key, label] of Object.entries({
	OPENAI_TTS_VOICE: "Voz de OpenAI",
	ELEVENLABS_VOICE_ID: "ID de ElevenLabs",
	CARTESIA_VOICE_ID: "ID de Cartesia",
	INWORLD_VOICE_ID: "ID de Inworld",
	CARTESIA_LANGUAGE: "Idioma de Cartesia",
}))
	fields.set(key, { section: "voices", label });
for (const [key, [label, defaultOn]] of Object.entries({
	SIMPLE_ASSISTANT_MODE: ["Modo simple", false],
	FULL_ACCESS_MODE: ["Imágenes bajo demanda", false],
	ENABLE_TUTOR_MODE: ["Tutor de inglés", false],
	ENABLE_COMMITMENTS: ["Agenda", true],
	ENABLE_FOLLOW_UPS: ["Seguimientos", false],
	ENABLE_CHECK_INS: ["Saludos espontáneos", false],
	ENABLE_SLEEP_SCHEDULE: ["Horario de descanso", true],
	ENABLE_GROUP_VOICE_CONTEXT: ["Audio de grupo", true],
	SHOW_TRANSCRIPTION: ["Mostrar transcripción", false],
	ENABLE_WEB_SEARCH: ["Buscar en internet", true],
	ENABLE_WEB_READING: ["Leer páginas", true],
	ENABLE_NEWS_CONTEXT: ["Noticias de contexto", true],
	ENABLE_GROUP_NEWS: ["Noticias en grupo", true],
	ENABLE_WEATHER_LOOKUP: ["Clima", true],
	ENABLE_MEMORY_JANITOR: ["Mantenimiento de memoria", true],
	AUTO_REEMBED: ["Actualizar vectores", true],
	ENABLE_ADAPTIVE_PERSONALITY: ["Personalidad adaptable", true],
	ENABLE_CHARACTER_PREFERENCES: ["Preferencias del personaje", true],
} as const))
	fields.set(key, {
		section: "features",
		label,
		defaultOn,
		choices: ["true", "false"],
	});
fields.set("BOT_TIMEZONE", {
	section: "features",
	label: "Zona horaria (IANA)",
});
fields.set("CHECK_INS_PER_WEEK", {
	section: "features",
	label: "Saludos por semana",
	choices: ["1", "2", "3", "4", "5", "6", "7"],
});

// Only these settings may cross the chat boundary. A blank masks an inherited value.
export function validValue(key: string, value: unknown): value is string {
	const field = fields.get(key);
	if (!field || typeof value !== "string") return false;
	if (value === "") return true;
	if (field.choices) return field.choices.includes(value);
	if (field.section === "keys") return /^[!-~]{8,1024}$/.test(value);
	if (
		!/^[a-zA-Z0-9][a-zA-Z0-9._:+/@-]{0,119}$/.test(value) ||
		value.includes("..")
	)
		return false;
	if (key === "BOT_TIMEZONE") {
		try {
			new Intl.DateTimeFormat("en", { timeZone: value });
		} catch {
			return false;
		}
	}
	return true;
}

export function displayValue(key: string, value: string | undefined) {
	const field = fields.get(key);
	if (!field) return "";
	if (field.section === "keys")
		return value?.trim() ? "configurada" : "sin clave";
	if (field.defaultOn !== undefined)
		return (value ? value === "true" : field.defaultOn) ? "sí" : "no";
	return value && validValue(key, value) ? value : "automático";
}
