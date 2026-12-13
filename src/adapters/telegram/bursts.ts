import type { Context } from "grammy";
import type { MessageEntity, Update } from "grammy/types";
import type { BurstKey } from "../../chat-update-queue.ts";
import { isBotConfigured } from "../../config.ts";
import { capabilities } from "../../prompt/modes.ts";
import { extractPublicWebUrl } from "../../web-content.ts";
import {
	detectMentionType,
	shouldTranscribePassiveGroupVoice,
} from "./routing.ts";

// A single grammY context owns delivery. Keep the original files available
// only for the lifetime of that context, outside the durable transport payload.
const audioParts = new WeakMap<Update, Update[]>();

export function telegramBurstKey(ctx: Context): BurstKey | undefined {
	const m = ctx.message;
	if (
		!m?.from ||
		m.from.is_bot ||
		m.sender_chat ||
		m.forward_origin ||
		!isBotConfigured()
	)
		return;
	const target = m.reply_to_message;
	if (
		target?.photo ||
		target?.audio ||
		target?.voice ||
		target?.document ||
		m.external_reply
	)
		return;
	const group = m.chat.type !== "private";
	const mention = detectMentionType(ctx, ctx.me.id);
	const direct = !group || mention !== "none";
	// Only a DM or a shared bot reply target unambiguously addresses every
	// part. Keep passive group voice routing and audio-file authorship intact.
	const mixVoice = !group || mention === "reply";
	let kind: string;
	if (m.text) {
		if (
			m.entities?.some((e) => e.type === "bot_command") ||
			extractPublicWebUrl({ message: m })
		)
			return;
		kind = "text";
	} else if (capabilities.media && m.voice) {
		if (
			!direct &&
			(m.caption || !shouldTranscribePassiveGroupVoice(m.voice.duration))
		)
			return;
		kind = mixVoice && !m.caption ? "text" : "voice";
	} else if (capabilities.media && m.audio && direct) {
		kind = "audio";
	} else return;
	return {
		key: JSON.stringify([
			m.from.id,
			m.message_thread_id,
			target?.message_id,
			kind,
		]),
		timestamp: m.date * 1000,
	};
}

export function combineTelegramUpdates(batch: Update[]): Update {
	const last = batch.at(-1);
	if (!last) throw new Error("Missing Telegram update");
	if (batch.length === 1 || !last.message) return last;
	const message = { ...last.message };
	const combined = { ...last, message };
	// Use the voice handler for mixed turns so dictated links still require
	// written confirmation. Each download uses its original message and file.
	const voice = batch.findLast((item) => item.message?.voice)?.message?.voice;
	if (voice && batch.some((item) => item.message?.text)) {
		delete message.text;
		delete message.entities;
		message.voice = voice;
		audioParts.set(combined, batch);
		return combined;
	}
	const text = !!message.text;
	let content = "";
	const entities: MessageEntity[] = [];
	for (const { message: part } of batch) {
		const fragment = text ? part?.text : part?.caption;
		if (!fragment) continue;
		if (content) content += "\n";
		for (const entity of (text ? part?.entities : part?.caption_entities) ?? [])
			entities.push({ ...entity, offset: content.length + entity.offset });
		content += fragment;
	}
	if (text) {
		message.text = content;
		message.entities = entities;
	} else {
		message.caption = content || undefined;
		message.caption_entities = entities;
		audioParts.set(combined, batch);
	}
	return combined;
}

export function telegramAudioParts(ctx: Context) {
	return audioParts.get(ctx.update);
}
