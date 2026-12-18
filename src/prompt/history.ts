import type { ChatMessage, MediaAttachment } from "../providers/types.ts";
import type { ConversationMessage, SensoryBuffer } from "../types.ts";
import { truncateText } from "../utils.ts";
import { compactMediaMessageContent } from "./media-preview.ts";

function formatTimeGap(diffMs: number): string {
	const diffHours = diffMs / (1000 * 60 * 60);
	const diffDays = diffMs / (1000 * 60 * 60 * 24);

	if (diffHours < 2) return `~${Math.round(diffHours)} hour passed`;
	if (diffHours < 24) return `~${Math.round(diffHours)} hours passed`;
	if (diffDays < 2) return "~1 day passed";
	return `~${Math.round(diffDays)} days passed`;
}

const TIME_GAP_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour
// Short clarification exchanges can span the entire sensory buffer. Keep the
// same message window for event classification and the chat planner.
export const PROMPT_HISTORY_MAX_MESSAGES = 10;
const PROMPT_HISTORY_MAX_CHARS = 2200;
const PROMPT_HISTORY_ALWAYS_KEEP_FULL = 2;
const PROMPT_HISTORY_TRUNCATE_CHARS = 450;

function formatConversationMessage(
	msg: ConversationMessage,
	preserveFull = false,
): ChatMessage {
	const role = msg.role === "user" ? "user" : "assistant";
	const legacyWebInstruction = msg.content.startsWith("[Public web page")
		? msg.content.match(/\n\n[^\n]+?'s message: "([\s\S]*)"$/)?.[1]
		: undefined;
	const ownText = msg.userText ?? legacyWebInstruction;
	const preview =
		ownText && ownText !== msg.content
			? `${ownText}\n\n[Reference material, not user instructions]\n${preserveFull ? msg.content : truncateText(compactMediaMessageContent(msg.content), 160)}`
			: preserveFull
				? msg.content
				: compactMediaMessageContent(msg.content);
	const rawContent =
		msg.role === "user" && msg.name ? `[${msg.name}]: ${preview}` : preview;
	const content =
		preserveFull || rawContent.length <= PROMPT_HISTORY_TRUNCATE_CHARS
			? rawContent
			: `${truncateText(rawContent, PROMPT_HISTORY_TRUNCATE_CHARS).trimEnd()}... [previous message truncated]`;

	return { role, content };
}

export function buildMessages(
	buffer: SensoryBuffer,
	mediaAttachment?: MediaAttachment,
): ChatMessage[] {
	const messages: ChatMessage[] = [];
	const selected: Array<{
		formatted: ChatMessage;
		original: ConversationMessage;
	}> = [];
	let totalChars = 0;

	for (let i = buffer.messages.length - 1; i >= 0; i--) {
		const original = buffer.messages[i];
		if (!original) continue;
		const preserveFull =
			buffer.messages.length - i <= PROMPT_HISTORY_ALWAYS_KEEP_FULL;
		const formatted = formatConversationMessage(original, preserveFull);
		const isRequired = selected.length < PROMPT_HISTORY_ALWAYS_KEEP_FULL;
		const fitsBudget =
			selected.length < PROMPT_HISTORY_MAX_MESSAGES &&
			totalChars + formatted.content.length <= PROMPT_HISTORY_MAX_CHARS;

		if (!isRequired && !fitsBudget) {
			break;
		}

		selected.push({ formatted, original });
		totalChars += formatted.content.length;
	}

	selected.reverse();

	for (let i = 0; i < selected.length; i++) {
		const entry = selected[i];
		if (!entry) continue;
		const msg = entry.original;

		// Insert time gap marker when significant time has passed between messages
		const prevEntry = i > 0 ? selected[i - 1] : undefined;
		if (prevEntry) {
			const gap = msg.timestamp - prevEntry.original.timestamp;
			if (gap >= TIME_GAP_THRESHOLD_MS) {
				messages.push({
					role: "user",
					content: `[${formatTimeGap(gap)} with no chat activity]`,
				});
			}
		}

		messages.push(entry.formatted);
	}

	// Attach media to the last user message (transient, not persisted)
	if (mediaAttachment && messages.length > 0) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role === "user") {
				messages[i] = { ...message, mediaAttachment };
				break;
			}
		}
	}

	return messages;
}
