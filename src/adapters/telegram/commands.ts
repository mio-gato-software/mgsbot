import type { Bot } from "grammy";
import { errorSummary } from "../../alerts.ts";
import { setBotOff } from "../../bot-state.ts";
import { log } from "../../logger.ts";
import {
	decayConfidence,
	loadSensory,
	retireSemanticFactByOwner,
	saveSensory,
	searchActiveSemanticFacts,
	withChatLock,
} from "../../memory/index.ts";
import { capabilities } from "../../prompt/modes.ts";
import {
	CHAT_PROVIDER_NAMES,
	findEnvCaseMismatches,
	formatProviderCommandStatus,
	isChatProviderName,
	resolveImageProviderName,
} from "../../provider-options.ts";
import {
	getChatProviderInfo,
	switchChatProvider,
} from "../../providers/index.ts";
import { parseEnvFile, truncateText } from "../../utils.ts";
import { isGroupChat } from "./telegram-context.ts";

const ALLOWED_GROUP_ID = Number(process.env.ALLOWED_GROUP_ID);
const MEMORY_REPLY_LIMIT = 4000;

function boundMemoryReply(text: string): string {
	return text.length > MEMORY_REPLY_LIMIT
		? `${truncateText(text, MEMORY_REPLY_LIMIT - 1)}…`
		: text;
}

export function registerCommands(bot: Bot): void {
	// /provider — switch chat provider (DM only, owner only)
	bot.command("provider", async (ctx) => {
		if (isGroupChat(ctx)) return;

		const matchStr = typeof ctx.match === "string" ? ctx.match.trim() : "";
		const parts = matchStr.split(/\s+/).filter(Boolean);
		const providerArg = parts[0]?.toLowerCase() ?? "";
		const modelArg =
			parts.length > 1 ? parts.slice(1).join(" ").trim() : undefined;

		log.info(`[provider] Command received: "${matchStr}" from ${ctx.from?.id}`);

		if (!providerArg) {
			const info = getChatProviderInfo();
			let status = formatProviderCommandStatus(info);
			// Surface .env keys that differ from a known var only by case —
			// the classic silently-ignored FAL_model vs FAL_MODEL typo.
			const mismatches = findEnvCaseMismatches(Object.keys(parseEnvFile()));
			if (mismatches.length > 0) {
				status += `\n\n${mismatches.map((m) => `⚠️ ${m}`).join("\n")}`;
			}
			await ctx.reply(status);
			return;
		}

		if (!isChatProviderName(providerArg)) {
			await ctx.reply(
				`Uso:\n/provider — ver proveedor actual\n/provider <proveedor> [modelo]\n\nEjemplos:\n/provider gemini\n/provider openrouter meta-llama/llama-4-scout\n/provider openrouter anthropic/claude-sonnet-4.6\n/provider deepseek deepseek-flash\n/provider fal google/gemini-3.6-flash\n\nProveedores: ${CHAT_PROVIDER_NAMES.join(", ")}`,
			);
			return;
		}

		try {
			const provider = switchChatProvider(providerArg, modelArg);
			await ctx.reply(
				`Cambiado a proveedor: ${provider.name}\nModelo: ${provider.model}`,
			);
		} catch (error) {
			await ctx.reply(`Error cambiando proveedor: ${errorSummary(error)}`);
		}
	});

	// /allowphotorequest — allow one photo request
	// Usage: /allowphotorequest → activates for this DM; /allowphotorequest group → activates for the group
	bot.command("allowphotorequest", async (ctx) => {
		if (!capabilities.media) return;
		if (isGroupChat(ctx)) return;

		if (!resolveImageProviderName()) {
			await ctx.reply(
				"La generación de imágenes está desactivada. Agrega una clave de Gemini, OpenAI o fal para enviar fotos.",
			);
			return;
		}
		const arg = ctx.match?.toString().trim().toLowerCase();
		const targetGroup = arg === "group" || arg === "grupo";

		if (targetGroup) {
			if (!Number.isSafeInteger(ALLOWED_GROUP_ID) || ALLOWED_GROUP_ID >= 0) {
				await ctx.reply(
					"Error: ALLOWED_GROUP_ID no está configurado correctamente.",
				);
				return;
			}
			try {
				await withChatLock(ALLOWED_GROUP_ID, async () => {
					const groupBuffer = await loadSensory(ALLOWED_GROUP_ID);
					groupBuffer.allowPhotoRequest = true;
					await saveSensory(groupBuffer);
				});
				await ctx.reply(
					"✅ allowPhotoRequest activado para el grupo. La próxima solicitud directa de foto en el grupo enviará una imagen contextual y luego se desactivará automáticamente.",
				);
			} catch (error) {
				await ctx.reply(
					`Error activando allowPhotoRequest: ${errorSummary(error)}`,
				);
			}
		} else {
			const chatId = ctx.chat?.id;
			if (!chatId) return;
			try {
				await withChatLock(chatId, async () => {
					const dmBuffer = await loadSensory(chatId);
					dmBuffer.allowPhotoRequest = true;
					await saveSensory(dmBuffer);
				});
				await ctx.reply(
					"✅ allowPhotoRequest activado para este DM. La próxima solicitud directa de foto aquí enviará una imagen contextual y luego se desactivará automáticamente.",
				);
			} catch (error) {
				await ctx.reply(
					`Error activando allowPhotoRequest: ${errorSummary(error)}`,
				);
			}
		}
	});

	// /help — show available commands
	bot.command("help", async (ctx) => {
		if (isGroupChat(ctx)) return;
		await ctx.reply(
			[
				"*Comandos disponibles:*",
				"",
				"/help — Mostrar esta lista de comandos",
				"/provider — Ver o cambiar el proveedor de chat",
				"/on — Encender el bot",
				"/off — Apagar el bot",
				...(capabilities.durableMemory
					? [
							"/allowphotorequest — Permitir 1 foto bajo petición en este DM (o `/allowphotorequest group` para el grupo)",
							"/optimize — Optimizar memorias (decay de confianza)",
							"/memories — Listar hechos permanentes, buscar (`/memories <texto>`) o retirar uno (`/memories forget <id>`)",
						]
					: []),
			].join("\n"),
			{ parse_mode: "Markdown" },
		);
	});

	// /off — disable bot responses
	bot.command("off", async (ctx) => {
		if (isGroupChat(ctx)) return;
		try {
			setBotOff(true);
		} catch (error) {
			await ctx.reply(
				`No pude guardar el estado del bot: ${errorSummary(error)}`,
			);
			return;
		}
		await ctx.reply("😴 Bot apagado. Responderé con 😴 hasta que uses /on.");
	});

	// /on — re-enable bot responses
	bot.command("on", async (ctx) => {
		if (isGroupChat(ctx)) return;
		try {
			setBotOff(false);
		} catch (error) {
			await ctx.reply(
				`No pude guardar el estado del bot: ${errorSummary(error)}`,
			);
			return;
		}
		await ctx.reply("✅ Bot encendido. Respondiendo normalmente.");
	});

	// /optimize — decay confidence + report stats
	bot.command("optimize", async (ctx) => {
		if (!capabilities.durableMemory) return;
		if (isGroupChat(ctx)) return;
		await ctx.reply("Optimizando memorias...");
		try {
			const result = await decayConfidence();
			await ctx.reply(
				`Optimizado:\n\nSemantic facts: ${result.total}\nArchivados por baja confianza: ${result.archived}`,
			);
		} catch (error) {
			await ctx.reply(`Error optimizando: ${errorSummary(error)}`);
		}
	});

	// /memories — inspect active/permanent facts or soft-retire one (DM only, owner only)
	bot.command("memories", async (ctx) => {
		if (!capabilities.durableMemory) return;
		if (isGroupChat(ctx)) return;
		const raw = typeof ctx.match === "string" ? ctx.match.trim() : "";
		const parts = raw.split(/\s+/).filter(Boolean);
		const sub = parts[0]?.toLowerCase() ?? "";

		const reply = (text: string) => ctx.reply(boundMemoryReply(text));
		try {
			if (sub === "forget" || sub === "olvidar" || sub === "retire") {
				const idArg = parts[1]?.trim() ?? "";
				if (!idArg) {
					await reply(
						"Uso: /memories forget <id>\nPrimero busca el ID con /memories o /memories <texto>.",
					);
					return;
				}
				const result = await retireSemanticFactByOwner(idArg);
				if (result.status === "not_found") {
					await reply(`No encontré ningún hecho activo con ID "${idArg}".`);
					return;
				}
				if (result.status === "ambiguous") {
					await reply(
						`Ese prefijo coincide con ${result.matches.length} hechos. Usa un ID más específico:\n${result.matches
							.slice(0, 15)
							.map((f) => `- ${f.id}`)
							.join("\n")}`,
					);
					return;
				}
				const label = result.fact.subject ?? result.fact.category;
				await reply(
					`✅ Hecho retirado:\n[${label}] ${result.fact.content}\nID: ${result.fact.id}`,
				);
				return;
			}

			const facts = await searchActiveSemanticFacts(raw || undefined, 15);
			if (facts.length === 0) {
				await reply(
					raw
						? `No encontré hechos activos que coincidan con "${raw}".`
						: "No hay hechos permanentes activos guardados.",
				);
				return;
			}

			const header = raw
				? `Hechos activos para "${raw}" (${facts.length}):`
				: `Hechos permanentes activos (${facts.length}):`;
			const lines = facts.map((fact) => {
				const tag = fact.permanent ? "[perm] " : "";
				const label = fact.subject ?? fact.category;
				return `• ${tag}[${label}] ${fact.content}\n  id: ${fact.id}`;
			});
			const footer =
				"\nPara retirar uno: /memories forget <id>\nPara buscar: /memories <texto>";
			const text = `${header}\n\n${lines.join("\n")}\n${footer}`;
			await reply(text);
		} catch (error) {
			await ctx.reply(
				`No pude consultar o actualizar las memorias: ${errorSummary(error)}`,
			);
		}
	});
}
