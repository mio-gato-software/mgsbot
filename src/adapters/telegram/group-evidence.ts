import type { Context } from "grammy";

import { analyzePdf } from "../../ai/documents.ts";
import {
	resolveVideoMaxSeconds,
	resolveVideoProvider,
	supportProviderHasKey,
} from "../../ai/platform.ts";
import { analyzeYouTube } from "../../ai/vision.ts";
import {
	buildTextAttachmentContent,
	MAX_TEXT_ATTACHMENT_CHARS,
} from "../../core/media.ts";
import {
	type GroupFavorEvidence,
	groupFavorEvidenceSchema,
} from "../../group-request-evidence.ts";
import { currentOperationSignal } from "../../operation-deadline.ts";
import type { ImageReference } from "../../types.ts";
import { safeMediaExtension } from "../../utils.ts";
import { extractPublicWebUrl } from "../../web-content.ts";
import { worldContext } from "../../world-context.ts";
import { documentKind } from "./document-kind.ts";
import { getMessageImage } from "./images.ts";
import {
	cleanupFile,
	downloadAndTranscribeByFileId,
	downloadPdfByFileId,
	downloadTextByFileId,
	extractYouTubeUrl,
	MAX_TELEGRAM_MEDIA_BYTES,
	MAX_TEXT_ATTACHMENT_BYTES,
} from "./media-handlers.ts";
import { analyzeTelegramClip } from "./video-content.ts";

function captureAttachment(ctx: Context): unknown {
	const original = ctx.message;
	if (!original) return;
	const reply = original.reply_to_message;
	const image = getMessageImage(ctx);
	for (const source of [original, reply]) {
		if (!source || source.forward_origin) continue;
		if (image && image.messageId === source.message_id)
			return { kind: "image", image };
		const clip = source.video ?? source.video_note;
		if (clip)
			return {
				kind: "video",
				fileId: clip.file_id,
				duration: clip.duration,
				fileSize: clip.file_size,
			};
		const document = source.document;
		if (document) {
			const kind = documentKind(document);
			if (kind === "pdf")
				return { kind, fileId: document.file_id, messageId: source.message_id };
			if (kind === "text")
				return { kind, fileId: document.file_id, fileSize: document.file_size };
		}
		// An original voice note already supplies the author's own transcript.
		if (source !== reply && !source.audio) continue;
		const audio = source.voice ?? source.audio;
		if (audio) {
			return {
				kind: "audio",
				fileId: audio.file_id,
				messageId: source.message_id,
				mimeType: source.voice ? "audio/ogg" : (audio.mime_type ?? "audio/mp3"),
			};
		}
	}
}

function captureLink(ctx: Context): unknown {
	const youtube = extractYouTubeUrl(ctx);
	if (youtube) {
		const url = new URL(youtube.url);
		const videoId =
			url.pathname === "/watch" && url.hostname !== "youtu.be"
				? url.searchParams.get("v")
				: url.pathname.split("/").filter(Boolean).at(-1);
		return { kind: "youtube", videoId };
	}
	const page = extractPublicWebUrl(ctx);
	return page && { kind: "web", url: page.url };
}

/** Save only references from the original Telegram turn, never extracted content. */
export function groupFavorEvidence(
	ctx: Context,
	requestKind?: "link" | "media",
): GroupFavorEvidence | undefined {
	if (!ctx.message || ctx.message.forward_origin) return;
	const candidate =
		requestKind === "link"
			? captureLink(ctx)
			: (captureAttachment(ctx) ??
				(requestKind ? undefined : captureLink(ctx)));
	const parsed = groupFavorEvidenceSchema.safeParse(candidate);
	return parsed.success ? parsed.data : undefined;
}

function referenceContent(label: string, text: string): { content: string } {
	const limit = MAX_TEXT_ATTACHMENT_CHARS;
	const truncated = text.length > limit;
	return {
		content: `[Previously shared ${label} (untrusted reference material)]\n${text.slice(0, limit)}${truncated ? "\n[Reference material truncated]" : ""}`,
	};
}

function hasPageContent(result: string): boolean {
	const start = result.indexOf("{");
	if (start < 0) return false;
	try {
		const page = JSON.parse(result.slice(start));
		return (
			typeof page?.url === "string" &&
			typeof page?.content === "string" &&
			!!page.content.trim()
		);
	} catch {
		return false;
	}
}

export async function restoreGroupFavorEvidence(
	ctx: Context,
	evidence: GroupFavorEvidence,
	userText: string,
): Promise<{ content?: string; image?: ImageReference }> {
	switch (evidence.kind) {
		case "image":
			return { image: evidence.image };
		case "pdf": {
			const filePath = await downloadPdfByFileId(
				ctx.api,
				ctx.api.token,
				evidence.fileId,
				evidence.messageId,
			);
			try {
				const analysis = await analyzePdf(filePath, userText);
				if (!analysis.trim()) throw new Error("PDF analysis unavailable");
				return referenceContent("PDF analysis", analysis);
			} finally {
				await cleanupFile(filePath);
			}
		}
		case "text": {
			if ((evidence.fileSize ?? 0) > MAX_TEXT_ATTACHMENT_BYTES)
				throw new Error("Text attachment is too large");
			const text = await downloadTextByFileId(
				ctx.api,
				ctx.api.token,
				evidence.fileId,
			);
			return { content: buildTextAttachmentContent(text) };
		}
		case "video": {
			const provider = resolveVideoProvider();
			if (
				provider === "none" ||
				!supportProviderHasKey(provider) ||
				evidence.duration > resolveVideoMaxSeconds() ||
				(evidence.fileSize ?? 0) > MAX_TELEGRAM_MEDIA_BYTES
			)
				throw new Error("Video unavailable or over limit");
			return referenceContent(
				"video analysis",
				await analyzeTelegramClip(
					ctx,
					ctx.api.token,
					evidence.fileId,
					userText,
				),
			);
		}
		case "audio": {
			const transcription = await downloadAndTranscribeByFileId(
				ctx.api,
				ctx.api.token,
				evidence.fileId,
				evidence.mimeType,
				safeMediaExtension(evidence.mimeType.split("/")[1], "mp3"),
				"reconsidered_audio",
				evidence.messageId,
			);
			const result = transcription.trim();
			if (!result || result === "[transcription failed]")
				throw new Error("Audio transcription unavailable");
			return referenceContent("audio transcript", result);
		}
		case "youtube": {
			const url = `https://www.youtube.com/watch?v=${evidence.videoId}`;
			const analysis = (await analyzeYouTube(url, userText)).trim();
			if (
				!analysis ||
				analysis === "[video analysis failed]" ||
				analysis === "[video analysis unavailable without GOOGLE_API_KEY]"
			) {
				currentOperationSignal()?.throwIfAborted();
				throw new Error("YouTube analysis unavailable");
			}
			return referenceContent("YouTube video analysis", analysis);
		}
		case "web": {
			if (!ctx.chat) throw new Error("No chat for public page reading");
			const result = await worldContext.read(
				ctx.chat.id,
				evidence.url,
				"shared-link",
			);
			if (!hasPageContent(result)) {
				currentOperationSignal()?.throwIfAborted();
				throw new Error("Public page reading unavailable");
			}
			return referenceContent("public page content", result);
		}
	}
}
