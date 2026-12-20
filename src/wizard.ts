import { CHAT_PROVIDERS } from "./ai/catalog.ts";
import { type BotLanguage, loadConfig, saveBotLanguage } from "./config.ts";
import { log } from "./logger.ts";
import {
	PROVIDER_CHOICES,
	STT_PROVIDERS,
	TTS_PROVIDERS,
	validateProviderConfiguration,
} from "./provider-options.ts";
import { atomicWriteFileSync, parseEnvFile } from "./utils.ts";

const providerFields = CHAT_PROVIDERS.map((provider) => ({
	...provider,
	keyField:
		provider.name === "gemini" ? "googleApiKey" : `${provider.name}ApiKey`,
	modelField: `${provider.name}Model`,
}));
const settings: Array<[string, string]> = [];
for (const p of providerFields) {
	settings.push([p.keyField, p.requiredEnv[0]], [p.modelField, p.modelEnv]);
}
settings.push(["azureEndpoint", "AZURE_ENDPOINT"]);

const chatCredentials = new Set<string>(
	CHAT_PROVIDERS.flatMap((p) => p.requiredEnv),
);
const extraCredentials = [
	...new Set([
		...TTS_PROVIDERS.flatMap((p) => p.requiredEnv),
		...STT_PROVIDERS.flatMap((p) => p.requiredEnv),
		"TYPESAFE_API_KEY",
	]),
].filter((name) => !chatCredentials.has(name));
for (const name of extraCredentials) settings.push([name, name]);

const featureLabels = {
	AI_PLATFORM: ["Default platform", "Plataforma predeterminada"],
	CHAT_PROVIDER: ["Conversation", "Conversación"],
	BACKGROUND_PROVIDER: ["Background work", "Segundo plano"],
	CLASSIFIER_PROVIDER: ["Decisions", "Decisiones"],
	VISION_PROVIDER: ["Read images", "Leer imágenes"],
	DOCUMENT_PROVIDER: ["Read PDFs", "Leer PDF"],
	VIDEO_PROVIDER: ["Read Telegram videos", "Leer videos de Telegram"],
	IMAGE_PROVIDER: ["Generate images", "Generar imágenes"],
	EMBEDDING_PROVIDER: ["Vector search", "Búsqueda vectorial"],
	STT_PROVIDER: ["Transcription", "Transcripción"],
	TTS_PROVIDER: ["Voice replies", "Respuestas de voz"],
} satisfies Record<keyof typeof PROVIDER_CHOICES, [string, string]>;
const features = Object.keys(
	PROVIDER_CHOICES,
) as (keyof typeof PROVIDER_CHOICES)[];

interface WizardData {
	botToken: string;
	[field: string]: string | undefined;
	ownerUserId: string;
	allowedGroupId?: string;
	language: BotLanguage;
}

interface ValidationResult {
	valid: boolean;
	errors: Record<string, string>;
}

function fieldsWithControlCharacters(data: WizardData): string[] {
	return Object.entries(data).flatMap(([key, value]) =>
		typeof value === "string" &&
		Array.from(value).some((char) => {
			const code = char.charCodeAt(0);
			return code < 32 || code === 127;
		})
			? [key]
			: [],
	);
}

function validateInputs(
	data: WizardData,
	current: Record<string, string>,
): ValidationResult {
	const errors: Record<string, string> = {};
	const isEs = data.language === "es";

	if (!data.botToken || !/^\d+:.+$/.test(data.botToken.trim())) {
		errors.botToken = isEs
			? "Formato de token inv\u00e1lido. Debe verse as\u00ed: 123456789:ABCdefGHI..."
			: "Invalid bot token format. It should look like: 123456789:ABCdefGHI...";
	}

	if (!data.ownerUserId || !/^\d+$/.test(data.ownerUserId.trim())) {
		errors.ownerUserId = isEs
			? "ID de usuario inv\u00e1lido. Debe ser un n\u00famero como: 123456789"
			: "Invalid user ID. It should be a number like: 123456789";
	}

	if (
		data.allowedGroupId &&
		data.allowedGroupId.trim() !== "" &&
		(!/^-\d+$/.test(data.allowedGroupId.trim()) ||
			!Number.isSafeInteger(Number(data.allowedGroupId)) ||
			Number(data.allowedGroupId) >= 0)
	) {
		errors.allowedGroupId = isEs
			? "ID de grupo inv\u00e1lido. Debe ser un n\u00famero (generalmente negativo, como -1001234567890)."
			: "Invalid group ID. It should be a number (usually negative, like -1001234567890).";
	}

	for (const field of fieldsWithControlCharacters(data)) {
		errors[field] = isEs
			? "Usa una sola línea de texto."
			: "Use one line of text.";
	}
	if (!Object.keys(errors).length) {
		const { errors: issues } = validateProviderConfiguration(
			mergeWizardSettings(data, current),
		);
		if (issues.length) errors.providers = issues.join(" ");
	}
	return { valid: Object.keys(errors).length === 0, errors };
}

function mergeWizardSettings(
	data: WizardData,
	current: Record<string, string>,
) {
	const existing = { ...current };
	existing.BOT_TOKEN = data.botToken.trim();
	for (const [field, name] of settings) {
		const value = data[field]?.trim();
		if (value) existing[name] = value;
	}
	for (const name of features) {
		if (data[name] === undefined) continue;
		const selection = data[name]?.trim();
		if (selection) existing[name] = selection;
		else delete existing[name];
	}
	existing.OWNER_USER_ID = data.ownerUserId.trim();

	// An explicit blank also overrides a group inherited from the environment.
	existing.ALLOWED_GROUP_ID = data.allowedGroupId?.trim() ?? "";

	// Provider defaults are resolved at startup. Persist only explicit choices.
	return existing;
}
export function buildWizardEnv(
	data: WizardData,
	current: Record<string, string>,
): string {
	if (fieldsWithControlCharacters(data).length)
		throw new Error("Setup values must be single-line text");
	const existing = mergeWizardSettings(data, current);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(existing)) {
		lines.push(`${key}=${value}`);
	}

	return `${lines.join("\n")}\n`;
}

function writeEnvFile(data: WizardData): void {
	const env = buildWizardEnv(data, parseEnvFile());
	saveBotLanguage(data.language);
	atomicWriteFileSync("./.env", env, 0o600);
}

function parseFormBody(body: string): Record<string, string> {
	const params = new URLSearchParams(body);
	const result: Record<string, string> = {};
	for (const [key, value] of params.entries()) {
		result[key] = value;
	}
	return result;
}

function buildWizardHtml(
	port: number,
	csrfToken: string,
	errors?: Record<string, string>,
	prefilled?: Record<string, string>,
	configuredSecrets?: Record<string, boolean>,
): string {
	const v = (key: string) => escapeHtml(prefilled?.[key] ?? "");
	const e = (key: string) =>
		errors?.[key] ? `<div class="error">${escapeHtml(errors[key])}</div>` : "";
	const initLang = prefilled?.language ?? "es";
	// Secret fields are never prefilled with stored values; show a hint instead
	const sp = (key: string, fallback: string) =>
		configuredSecrets?.[key]
			? initLang === "es"
				? "(configurado — dejar en blanco para mantener)"
				: "(configured — leave blank to keep)"
			: fallback;

	return `<!DOCTYPE html>
<html lang="${initLang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title data-i18n="title">Bot Setup Wizard</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #f0f2f5;
    color: #1a1a2e;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .card {
    background: #fff;
    border-radius: 16px;
    box-shadow: 0 4px 24px rgba(0,0,0,0.08);
    max-width: 600px;
    width: 100%;
    padding: 40px;
  }
  h1 { font-size: 24px; margin-bottom: 8px; }
  .subtitle { color: #666; margin-bottom: 32px; font-size: 14px; }
  .steps {
    display: flex;
    justify-content: center;
    gap: 8px;
    margin-bottom: 32px;
  }
  .dot {
    width: 10px; height: 10px;
    border-radius: 50%;
    background: #ddd;
    transition: background 0.3s;
  }
  .dot.active { background: #2563eb; }
  .dot.done { background: #22c55e; }
  .step { display: none; }
  .step.active { display: block; }
  label {
    display: block;
    font-weight: 600;
    margin-bottom: 6px;
    font-size: 14px;
  }
  .hint {
    color: #666;
    font-size: 13px;
    margin-bottom: 12px;
    line-height: 1.5;
  }
  .providers details { border-bottom: 1px solid #e5e7eb; }
  .providers summary { cursor:pointer; padding:10px 0; font-weight:600; }
  .providers input, .providers select { margin-bottom:12px; }
  .providers details { margin-top:0; }
  .providers label { font-size:12px; color:#4b5563; }
  .hint a { color: #2563eb; text-decoration: none; }
  .hint a:hover { text-decoration: underline; }
  .providers select, input:is([type="text"], [type="password"]) {
    width: 100%;
    padding: 10px 14px;
    border: 2px solid #e2e8f0;
    border-radius: 8px;
    font-size: 15px;
    font-family: inherit;
    transition: border-color 0.2s;
    outline: none;
  }
  input:is([type="text"], [type="password"]):focus { border-color: #2563eb; }
  input:is([type="text"], [type="password"]).has-error { border-color: #ef4444; }
  .error { color: #ef4444; font-size: 13px; margin-top: 6px; }
  .btn-row {
    display: flex;
    justify-content: space-between;
    margin-top: 28px;
    gap: 12px;
  }
  button {
    padding: 10px 24px;
    border-radius: 8px;
    border: none;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.2s, opacity 0.2s;
  }
  .btn-primary { background: #2563eb; color: #fff; }
  .btn-primary:hover { background: #1d4ed8; }
  .btn-secondary { background: #e2e8f0; color: #1a1a2e; }
  .btn-secondary:hover { background: #cbd5e1; }
  .btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
  details { margin-top: 20px; }
  summary {
    cursor: pointer;
    color: #2563eb;
    font-size: 14px;
    font-weight: 600;
  }
  details[open] summary { margin-bottom: 12px; }
  .format-hint {
    font-size: 12px;
    color: #94a3b8;
    margin-top: 4px;
    font-family: monospace;
  }
  .welcome-list {
    list-style: none;
    margin: 16px 0 24px;
  }
  .welcome-list li {
    padding: 6px 0;
    font-size: 14px;
    color: #444;
  }
  .welcome-list li::before {
    content: "\\2713";
    color: #22c55e;
    font-weight: bold;
    margin-right: 8px;
  }
  .global-error {
    background: #fef2f2;
    border: 1px solid #fecaca;
    border-radius: 8px;
    padding: 12px 16px;
    margin-bottom: 20px;
    color: #dc2626;
    font-size: 14px;
  }
  .model-options {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 8px;
    margin-bottom: 4px;
  }
  .model-option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border: 2px solid #e2e8f0;
    border-radius: 8px;
    cursor: pointer;
    transition: border-color 0.2s, background 0.2s;
  }
  .model-option:hover { border-color: #93c5fd; background: #f8fafc; }
  .model-option.selected { border-color: #2563eb; background: #eff6ff; }
  .model-option input[type="radio"] { margin-top: 3px; accent-color: #2563eb; }
  .model-option .model-info { flex: 1; }
  .model-option .model-name { font-weight: 600; font-size: 14px; }
  .model-option .model-desc { font-size: 13px; color: #666; margin-top: 2px; }
</style>
</head>
<body>
<div class="card">
  <div class="steps">
    <div class="dot active" data-step="0"></div>
    <div class="dot" data-step="1"></div>
    <div class="dot" data-step="2"></div>
    <div class="dot" data-step="3"></div>
  </div>

  ${errors && Object.keys(errors).length > 0 ? '<div class="global-error" data-i18n="globalError">Please fix the errors below and try again.</div>' : ""}

  <form method="POST" action="http://127.0.0.1:${port}/" id="wizardForm">
    <input type="hidden" name="csrfToken" value="${escapeHtml(csrfToken)}">

    <!-- Step 0: Welcome + Language -->
    <div class="step active" data-step="0">
      <h1 data-i18n="welcomeTitle">Welcome to Bot Setup</h1>
      <p class="subtitle" data-i18n="welcomeSubtitle">Let's get your Telegram bot configured in a few easy steps.</p>
      <label data-i18n="langLabel">Bot Language</label>
      <p class="hint" data-i18n="langHint">Choose the language for your bot's personality and responses.</p>
      <div class="model-options">
        <label class="model-option${initLang === "es" ? " selected" : ""}" id="opt-lang-es">
          <input type="radio" name="language" value="es" ${initLang === "es" ? "checked" : ""}>
          <div class="model-info">
            <div class="model-name">Espa\u00f1ol</div>
            <div class="model-desc">El bot conversar\u00e1 en espa\u00f1ol por defecto.</div>
          </div>
        </label>
        <label class="model-option${initLang === "en" ? " selected" : ""}" id="opt-lang-en">
          <input type="radio" name="language" value="en" ${initLang === "en" ? "checked" : ""}>
          <div class="model-info">
            <div class="model-name">English</div>
            <div class="model-desc">The bot will converse in English by default.</div>
          </div>
        </label>
      </div>
      <p class="hint" style="margin-top: 16px;" data-i18n="needList">You'll need the following:</p>
      <ul class="welcome-list">
        <li data-i18n="needToken">A Telegram Bot Token (from @BotFather)</li>
        <li data-i18n="needApiKey">One chat provider API key</li>
        <li data-i18n="needUserId">Your Telegram User ID (from @userinfobot)</li>
      </ul>
      <div class="btn-row" style="justify-content:flex-end;">
        <button type="button" class="btn-primary" onclick="goStep(1)" data-i18n="getStarted">Get Started</button>
      </div>
    </div>

    <!-- Step 1: Bot Token -->
    <div class="step" data-step="1">
      <h1 data-i18n="tokenTitle">Telegram Bot Token</h1>
      <p class="hint" data-i18n-html="tokenHint">
        Open <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> in Telegram, send <strong>/newbot</strong>, follow the prompts, then copy the token it gives you.
      </p>
      <label for="botToken" data-i18n="tokenLabel">Bot Token</label>
      <input type="text" id="botToken" name="botToken" placeholder="${sp("botToken", "123456789:ABCdef...")}" value="${v("botToken")}" class="${errors?.botToken ? "has-error" : ""}" autocomplete="off" spellcheck="false">
      <div class="format-hint" data-i18n="tokenFormat">Format: 123456789:ABCdefGHIjklMNO...</div>
      ${e("botToken")}
      <div class="btn-row">
        <button type="button" class="btn-secondary" onclick="goStep(0)" data-i18n="back">Back</button>
        <button type="button" class="btn-primary" onclick="goStep(2)" data-i18n="next">Next</button>
      </div>
    </div>

    <!-- Step 2: API keys -->
    <div class="step" data-step="2">
      <h1 data-i18n="apiKeyTitle">AI API Keys</h1>
      <p class="hint" data-i18n="apiKeyHint">Add one chat key. The bot selects compatible features automatically.</p>
      ${e("providers")}
      <div class="providers">
      ${providerFields
				.map(
					(
						p,
					) => `<details ${errors?.[p.keyField] || errors?.[p.modelField] || (p.name === "azure" && errors?.azureEndpoint) ? "open" : ""}>
        <summary>${p.label}${configuredSecrets?.[p.keyField] ? " ✓" : ""}</summary>
        <label for="${p.keyField}">${p.requiredEnv[0]}</label>
        <input type="password" id="${p.keyField}" name="${p.keyField}" placeholder="${sp(p.keyField, "")}" value="${v(p.keyField)}" autocomplete="off" spellcheck="false">
        ${e(p.keyField)}
        ${p.name === "azure" ? `<label for="azureEndpoint">AZURE_ENDPOINT</label><input id="azureEndpoint" name="azureEndpoint" type="text" placeholder="${sp("azureEndpoint", "https://…")}" value="${v("azureEndpoint")}">${e("azureEndpoint")}` : ""}
        <label for="${p.modelField}">${p.modelEnv}</label>
        <input type="text" id="${p.modelField}" name="${p.modelField}" placeholder="${p.defaultModel}" value="${v(p.modelField)}" autocomplete="off" spellcheck="false">
        ${e(p.modelField)}
      </details>`,
				)
				.join("")}
        <details ${extraCredentials.some((name) => errors?.[name]) ? "open" : ""}>
          <summary data-i18n="extraKeys">Voice and decision keys</summary>
          ${extraCredentials
						.map(
							(name) => `<label for="${name}">${name}</label>
            <input type="password" name="${name}" id="${name}" placeholder="${sp(name, "")}" value="${v(name)}" autocomplete="off" spellcheck="false">${e(name)}`,
						)
						.join("")}
        </details>
        <details ${errors?.providers ? "open" : ""}>
          <summary data-i18n="routing">Optional provider choices</summary>
          ${features
						.map(
							(
								name,
							) => `<label for="${name}" data-i18n="${name}">${featureLabels[name][0]}</label>
            <select name="${name}" id="${name}">
              <option value="" data-i18n="automatic">Automatic</option>
              ${PROVIDER_CHOICES[name].map((option) => `<option value="${option}" ${prefilled?.[name]?.toLowerCase() === option ? "selected" : ""}>${option}</option>`).join("")}
            </select>`,
						)
						.join("")}
        </details>
      </div>
      <div class="btn-row">
        <button type="button" class="btn-secondary" onclick="goStep(1)" data-i18n="back">Back</button>
        <button type="button" class="btn-primary" onclick="goStep(3)" data-i18n="next">Next</button>
      </div>
    </div>

    <!-- Step 3: User ID + Submit -->
    <div class="step" data-step="3">
      <h1 data-i18n="userIdTitle">Telegram User ID</h1>
      <p class="hint" data-i18n-html="userIdHint">
        Open <a href="https://t.me/userinfobot" target="_blank" rel="noopener">@userinfobot</a> in Telegram, send <strong>/start</strong>, and copy the numeric ID it replies with.
      </p>
      <label for="ownerUserId" data-i18n="userIdLabel">Your User ID</label>
      <input type="text" id="ownerUserId" name="ownerUserId" placeholder="123456789" value="${v("ownerUserId")}" class="${errors?.ownerUserId ? "has-error" : ""}" autocomplete="off" spellcheck="false">
      <div class="format-hint" data-i18n="userIdFormat">A numeric ID like 123456789</div>
      ${e("ownerUserId")}

      <details>
        <summary data-i18n="groupAdvanced">Advanced: Group Chat ID (optional)</summary>
        <label for="allowedGroupId" data-i18n="groupLabel">Allowed Group ID</label>
        <p class="hint" data-i18n-html="groupHint">If you want the bot to work in a group chat, enter the group's ID here. You can get it by adding <a href="https://t.me/userinfobot" target="_blank" rel="noopener">@userinfobot</a> to the group.</p>
        <input type="text" id="allowedGroupId" name="allowedGroupId" placeholder="-1001234567890" value="${v("allowedGroupId")}" class="${errors?.allowedGroupId ? "has-error" : ""}" autocomplete="off" spellcheck="false">
        <div class="format-hint" data-i18n="groupFormat">Usually a negative number like -1001234567890</div>
        ${e("allowedGroupId")}
      </details>

      <div class="btn-row">
        <button type="button" class="btn-secondary" onclick="goStep(2)" data-i18n="back">Back</button>
        <button type="submit" class="btn-primary" id="submitBtn" data-i18n="submit">Save &amp; Start Bot</button>
      </div>
    </div>

  </form>
</div>

<script>
  var i18n = {
    en: {
      title: "Bot Setup Wizard",
      globalError: "Please fix the errors below and try again.",
      welcomeTitle: "Welcome to Bot Setup",
      welcomeSubtitle: "Let's get your Telegram bot configured in a few easy steps.",
      langLabel: "Bot Language",
      langHint: "Choose the language for your bot's personality and responses.",
      needList: "You'll need the following:",
      needToken: "A Telegram Bot Token (from @BotFather)",
      needApiKey: "One chat provider API key",
      needUserId: "Your Telegram User ID (from @userinfobot)",
      getStarted: "Get Started",
      tokenTitle: "Telegram Bot Token",
      tokenHint: 'Open <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> in Telegram, send <strong>/newbot</strong>, follow the prompts, then copy the token it gives you.',
      tokenLabel: "Bot Token",
      tokenFormat: "Format: 123456789:ABCdefGHIjklMNO...",
      back: "Back",
      next: "Next",
      apiKeyTitle: "AI API Keys",
      ...${JSON.stringify(Object.fromEntries(features.map((name) => [name, featureLabels[name][0]])))},
      extraKeys: "Voice and decision keys",
      routing: "Optional provider choices",
      automatic: "Automatic",
      apiKeyHint: "Add one chat key. The bot selects compatible features automatically. Model names are optional. Blank fields keep saved values.",
      userIdTitle: "Telegram User ID",
      userIdHint: 'Open <a href="https://t.me/userinfobot" target="_blank" rel="noopener">@userinfobot</a> in Telegram, send <strong>/start</strong>, and copy the numeric ID it replies with.',
      userIdLabel: "Your User ID",
      userIdFormat: "A numeric ID like 123456789",
      groupAdvanced: "Advanced: Group Chat ID (optional)",
      groupLabel: "Allowed Group ID",
      groupHint: 'If you want the bot to work in a group chat, enter the group\\'s ID here. You can get it by adding <a href="https://t.me/userinfobot" target="_blank" rel="noopener">@userinfobot</a> to the group.',
      groupFormat: "Usually a negative number like -1001234567890",
      submit: "Save & Start Bot"
    },
    es: {
      title: "Asistente de Configuraci\\u00f3n",
      globalError: "Por favor corrige los errores e int\\u00e9ntalo de nuevo.",
      welcomeTitle: "Configuraci\\u00f3n del Bot",
      welcomeSubtitle: "Configuremos tu bot de Telegram en unos sencillos pasos.",
      langLabel: "Idioma del Bot",
      langHint: "Elige el idioma para la personalidad y respuestas de tu bot.",
      needList: "Necesitar\\u00e1s lo siguiente:",
      needToken: "Un Token de Bot de Telegram (de @BotFather)",
      needApiKey: "Una clave API de un proveedor de chat",
      needUserId: "Tu ID de Usuario de Telegram (de @userinfobot)",
      getStarted: "Comenzar",
      tokenTitle: "Token del Bot de Telegram",
      tokenHint: 'Abre <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> en Telegram, env\\u00eda <strong>/newbot</strong>, sigue las instrucciones y copia el token que te da.',
      tokenLabel: "Token del Bot",
      tokenFormat: "Formato: 123456789:ABCdefGHIjklMNO...",
      back: "Volver",
      next: "Siguiente",
      apiKeyTitle: "Claves API de IA",
      ...${JSON.stringify(Object.fromEntries(features.map((name) => [name, featureLabels[name][1]])))},
      extraKeys: "Claves de voz y decisiones",
      routing: "Elegir por función (opcional)",
      automatic: "Automático",
      apiKeyHint: "Agrega una clave de chat. El bot activa las funciones compatibles automáticamente. Los modelos son opcionales. Deja un campo vacío para conservar su valor.",
      userIdTitle: "ID de Usuario de Telegram",
      userIdHint: 'Abre <a href="https://t.me/userinfobot" target="_blank" rel="noopener">@userinfobot</a> en Telegram, env\\u00eda <strong>/start</strong> y copia el ID num\\u00e9rico que te responde.',
      userIdLabel: "Tu ID de Usuario",
      userIdFormat: "Un ID num\\u00e9rico como 123456789",
      groupAdvanced: "Avanzado: ID del grupo (opcional)",
      groupLabel: "ID del Grupo Permitido",
      groupHint: 'Si quieres que el bot funcione en un grupo, ingresa el ID del grupo aqu\\u00ed. Puedes obtenerlo agregando <a href="https://t.me/userinfobot" target="_blank" rel="noopener">@userinfobot</a> al grupo.',
      groupFormat: "Generalmente un n\\u00famero negativo como -1001234567890",
      submit: "Guardar e Iniciar Bot"
    }
  };

  var currentLang = "${initLang}";

  function applyLang(lang) {
    currentLang = lang;
    var strings = i18n[lang];
    if (!strings) return;
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-i18n]').forEach(function(el) {
      var key = el.getAttribute('data-i18n');
      if (strings[key] != null) el.textContent = strings[key];
    });
    document.querySelectorAll('[data-i18n-html]').forEach(function(el) {
      var key = el.getAttribute('data-i18n-html');
      if (strings[key] != null) el.innerHTML = strings[key];
    });
  }

  var currentStep = ${errors && Object.keys(errors).length > 0 ? findFirstErrorStep(errors) : 0};
  function goStep(n) {
    document.querySelectorAll('.step').forEach(function(el) { el.classList.remove('active'); });
    document.querySelectorAll('.dot').forEach(function(el, i) {
      el.classList.remove('active');
      el.classList.remove('done');
      if (i < n) el.classList.add('done');
      if (i === n) el.classList.add('active');
    });
    document.querySelector('.step[data-step="' + n + '"]').classList.add('active');
    currentStep = n;
  }
  // If there are errors, jump to the right step
  if (currentStep > 0) goStep(currentStep);
  // Toggle selected class on radio button groups
  ['language'].forEach(function(name) {
    document.querySelectorAll('input[name="' + name + '"]').forEach(function(radio) {
      radio.addEventListener('change', function() {
        this.closest('.model-options').querySelectorAll('.model-option').forEach(function(el) { el.classList.remove('selected'); });
        this.closest('.model-option').classList.add('selected');
      });
    });
  });
  // Switch wizard language when language radio changes
  document.querySelectorAll('input[name="language"]').forEach(function(radio) {
    radio.addEventListener('change', function() { applyLang(this.value); });
  });
  // Apply initial language
  applyLang(currentLang);
</script>
</body>
</html>`;
}

function findFirstErrorStep(errors: Record<string, string>): number {
	if (errors.botToken) return 1;
	if (
		errors.providers ||
		features.some((name) => errors[name]) ||
		settings.some(([field]) => errors[field])
	)
		return 2;
	if (errors.ownerUserId || errors.allowedGroupId) return 3;
	return 0;
}

function buildSuccessHtml(lang: BotLanguage, startAfterSave: boolean): string {
	const isEs = lang === "es";
	const title = isEs ? "Configuraci\u00f3n Guardada" : "Configuration Saved!";
	const subtitle = !startAfterSave
		? isEs
			? "Configuración guardada. Inicia el bot en la terminal."
			: "Configuration saved. Start the bot from the terminal."
		: isEs
			? "Tu bot se est\u00e1 iniciando. Puedes cerrar esta pesta\u00f1a.<br>Ve a Telegram para completar la configuraci\u00f3n de personalidad."
			: "Your bot is now starting. You can close this tab.<br>Head over to Telegram to complete the personality setup.";

	return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #f0f2f5;
    color: #1a1a2e;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .card {
    background: #fff;
    border-radius: 16px;
    box-shadow: 0 4px 24px rgba(0,0,0,0.08);
    max-width: 600px;
    width: 100%;
    padding: 40px;
    text-align: center;
  }
  .checkmark {
    width: 64px; height: 64px;
    margin: 0 auto 20px;
    background: #22c55e;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 32px;
    color: #fff;
  }
  h1 { font-size: 24px; margin-bottom: 12px; }
  p { color: #666; font-size: 15px; line-height: 1.6; }
</style>
</head>
<body>
<div class="card">
  <div class="checkmark">&#10003;</div>
  <h1>${title}</h1>
  <p>${subtitle}</p>
</div>
</body>
</html>`;
}

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function openBrowser(url: string): void {
	const platform = process.platform;
	try {
		if (platform === "win32") {
			Bun.spawn(["cmd", "/c", "start", url], {
				stdio: ["ignore", "ignore", "ignore"],
			});
		} else if (platform === "darwin") {
			Bun.spawn(["open", url], { stdio: ["ignore", "ignore", "ignore"] });
		} else {
			Bun.spawn(["xdg-open", url], { stdio: ["ignore", "ignore", "ignore"] });
		}
	} catch {
		// Browser open failed — user can copy URL from terminal
	}
}

export async function runSetupWizard({
	startAfterSave = true,
}: {
	startAfterSave?: boolean;
} = {}): Promise<void> {
	// Load existing values for pre-filling (--setup re-run).
	// Secret values are never sent to the browser; blank submissions keep them.
	const existing = parseEnvFile();
	const existingConfig = loadConfig();
	const prefilled: Record<string, string> = {
		botToken: "",
		ownerUserId: existing.OWNER_USER_ID ?? "",
		allowedGroupId: existing.ALLOWED_GROUP_ID ?? "",
		language: existingConfig.language ?? "es",
	};
	const configuredSecrets: Record<string, boolean> = {
		botToken: Boolean(existing.BOT_TOKEN),
	};
	for (const p of providerFields) {
		configuredSecrets[p.keyField] = Boolean(existing[p.requiredEnv[0]]);
		prefilled[p.modelField] = existing[p.modelEnv] ?? "";
	}
	for (const name of extraCredentials)
		configuredSecrets[name] = Boolean(existing[name]);
	for (const name of features) prefilled[name] = existing[name] ?? "";
	configuredSecrets.azureEndpoint = Boolean(existing.AZURE_ENDPOINT);

	// Per-run CSRF token; also validate Host/Origin against loopback origins
	const csrfToken = crypto.randomUUID();

	return new Promise<void>((resolve) => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req, listener) {
				const serverPort = listener.port;
				if (!serverPort) return new Response("Unavailable", { status: 503 });
				const host = req.headers.get("host");
				if (
					host !== `127.0.0.1:${serverPort}` &&
					host !== `localhost:${serverPort}`
				) {
					return new Response("Forbidden", { status: 403 });
				}

				const reqUrl = new URL(req.url);
				if (reqUrl.pathname !== "/") {
					return new Response("Not found", { status: 404 });
				}

				if (req.method === "GET") {
					return new Response(
						buildWizardHtml(
							serverPort,
							csrfToken,
							undefined,
							prefilled,
							configuredSecrets,
						),
						{
							headers: { "Content-Type": "text/html; charset=utf-8" },
						},
					);
				}

				if (req.method === "POST") {
					const origin = req.headers.get("origin");
					if (
						origin !== null &&
						origin !== `http://127.0.0.1:${serverPort}` &&
						origin !== `http://localhost:${serverPort}`
					) {
						return new Response("Forbidden", { status: 403 });
					}

					const body = await req.text();
					const fields = parseFormBody(body);

					if (fields.csrfToken !== csrfToken) {
						return new Response("Forbidden", { status: 403 });
					}

					// Blank secret fields keep the previously configured values
					const submittedBotToken = fields.botToken ?? "";
					const submitted = Object.fromEntries(
						settings.map(([field]) => [field, fields[field] ?? ""]),
					);
					for (const name of features)
						if (fields[name] !== undefined) submitted[name] = fields[name];
					const data: WizardData = {
						...submitted,
						botToken: submittedBotToken || (existing.BOT_TOKEN ?? ""),
						ownerUserId: fields.ownerUserId ?? "",
						allowedGroupId: fields.allowedGroupId ?? "",
						language: (fields.language === "en" ? "en" : "es") as BotLanguage,
					};

					const result = validateInputs(data, existing);

					if (!result.valid) {
						// Re-render form with errors and entered values
						// (secrets echo only what the user typed, never stored values)
						const filled: Record<string, string> = {
							botToken: submittedBotToken,
							...submitted,
							ownerUserId: data.ownerUserId,
							allowedGroupId: data.allowedGroupId ?? "",
							language: data.language,
						};
						return new Response(
							buildWizardHtml(
								serverPort,
								csrfToken,
								result.errors,
								filled,
								configuredSecrets,
							),
							{
								headers: {
									"Content-Type": "text/html; charset=utf-8",
								},
							},
						);
					}

					try {
						writeEnvFile(data);
						// Bun may have already loaded empty or outdated values from .env.
						if (startAfterSave) {
							const updated = mergeWizardSettings(data, existing);
							for (const key of [...Object.keys(updated), ...features]) {
								if (updated[key] === existing[key]) continue;
								if (updated[key] === undefined) delete process.env[key];
								else process.env[key] = updated[key];
							}
						}
					} catch (error) {
						log.error("[wizard] Could not save configuration", error);
						return new Response(
							data.language === "es"
								? "No se pudo guardar la configuración. Revisa bot_config.json y los permisos de escritura."
								: "Could not save configuration. Check bot_config.json and file permissions.",
							{ status: 500 },
						);
					}

					// Schedule server shutdown after response is sent
					setTimeout(() => {
						server.stop(true);
						resolve();
					}, 500);

					return new Response(buildSuccessHtml(data.language, startAfterSave), {
						headers: { "Content-Type": "text/html; charset=utf-8" },
					});
				}

				return new Response("Method not allowed", { status: 405 });
			},
		});

		const actualUrl = `http://127.0.0.1:${server.port}/`;

		console.log("");
		console.log(
			"\u2554\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2557",
		);
		console.log("\u2551           Bot Setup Wizard                   \u2551");
		console.log(
			"\u2560\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2563",
		);
		console.log(`\u2551  Open in your browser: ${actualUrl.padEnd(20)} \u2551`);
		console.log("\u2551                                              \u2551");
		console.log("\u2551  Waiting for configuration...                \u2551");
		console.log("\u2551  (Press Ctrl+C to cancel)                    \u2551");
		console.log(
			"\u255A\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u255D",
		);
		console.log("");

		openBrowser(actualUrl);
	});
}
