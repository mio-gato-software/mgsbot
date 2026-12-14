import { z } from "zod";
import {
	legacyMessageIdSchema,
	messageIdSchema,
} from "../contracts/messaging.ts";

const timestamp = z.number().finite().nonnegative();
const strings = z.array(z.string());
const embedding = z.array(z.number().finite());
const importance = z.number().min(1).max(5);
export const messageSchema = z
	.object({
		role: z.enum(["user", "model"]),
		content: z.string(),
		userText: z.string().optional(),
		userTextVerified: z.literal(true).optional(),
		reportTaskId: z.string().min(1).max(100).optional(),
		messageId: messageIdSchema.optional(),
		telegramMessageId: z.number().int().positive().optional(),
		timestamp,
		name: z.string().optional(),
		userId: z.number().optional(),
		id: z.string().optional(),
		image: z
			.object({
				fileId: z.string().min(1),
				messageId: legacyMessageIdSchema,
				dimensions: z
					.object({
						width: z.number().int().positive(),
						height: z.number().int().positive(),
					})
					.optional(),
				mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]).optional(),
			})
			.optional(),
	})
	.passthrough();
export const sensorySchema = z
	.object({
		chatId: z.number(),
		messages: z.array(messageSchema),
		lastPromotedTail: z.array(messageSchema).optional(),
		lastActivity: timestamp,
		lastUserMessageAt: timestamp.optional(),
		messageCountSincePromotion: z.number().int().nonnegative(),
		allowPhotoRequest: z.boolean().optional(),
		lastImageReactionAt: timestamp.optional(),
		lastSelfie: z
			.object({
				fileId: z.string().min(1),
				messageId: messageIdSchema,
				requestMessageId: messageIdSchema,
				requesterId: z.number().int().optional(),
				requestText: z.string().max(1000),
				sentAt: timestamp,
			})
			.optional(),
		lastImageDate: z.string().optional(),
		imageTargetTime: z.string().optional(),
		imageTargetDate: z.string().optional(),
		schemaVersion: z.number().optional(),
	})
	.passthrough();
export const factSchema = z
	.object({
		appliedFactIds: strings.optional(),
		id: z.string(),
		content: z.string(),
		category: z.enum(["person", "group", "rule", "event"]),
		subject: z.string().optional(),
		subjectUserId: z.number().int().optional(),
		context: z.string().optional(),
		embedding,
		embeddingModel: z.string().optional(),
		embeddingDim: z.number().int().nonnegative().optional(),
		importance,
		confidence: z.number().min(0).max(1),
		createdAt: timestamp,
		lastConfirmed: timestamp,
		lastRecalledAt: timestamp.optional(),
		lastDecayedAt: timestamp.optional(),
		archivedAt: timestamp.optional(),
		scope: z.enum(["global", "chat", "person"]).optional(),
		sourceChatId: z.number().optional(),
		validUntil: timestamp.optional(),
		supersedes: strings.optional(),
		supersededBy: z.string().optional(),
		permanent: z.boolean().optional(),
	})
	.passthrough();
export const factsSchema = z.array(factSchema);
export const episodeSchema = z
	.object({
		id: z.string(),
		summary: z.string(),
		participants: strings,
		participantIds: z.array(z.number().int()).optional(),
		timestamp,
		importance,
		embedding,
		embeddingModel: z.string().optional(),
		embeddingDim: z.number().int().nonnegative().optional(),
	})
	.passthrough();
export const episodesSchema = z
	.object({
		chatId: z.number(),
		episodes: z.array(episodeSchema),
		schemaVersion: z.number().optional(),
	})
	.passthrough();
export const relationshipSchema = z
	.object({
		appliedEpisodeIds: strings.optional(),
		chatId: z.number(),
		summary: z.string(),
		tone: z.string(),
		notableDynamics: strings,
		openThreads: strings,
		updatedAt: timestamp,
		interactionCount: z.number().int().nonnegative(),
		schemaVersion: z.number().optional(),
	})
	.passthrough();
export const chapterSchema = z
	.object({
		id: z.string(),
		chatId: z.number(),
		month: z.string(),
		title: z.string(),
		summary: z.string(),
		participants: strings,
		participantIds: z.array(z.number().int()).optional(),
		importance,
		episodeIds: strings,
		updatedAt: timestamp,
	})
	.passthrough();
export const chaptersSchema = z
	.object({
		chatId: z.number(),
		chapters: z.array(chapterSchema),
		schemaVersion: z.number().optional(),
	})
	.passthrough();
export const identitiesSchema = z.record(
	z.string(),
	z
		.object({
			userId: z.number(),
			canonicalName: z.string(),
			aliases: strings,
			username: z.string().optional(),
			lastSeen: timestamp,
		})
		.passthrough(),
);
export const followUpsSchema = z.array(
	z
		.object({
			id: z.string(),
			chatId: z.number(),
			event: z.string(),
			followUpQuestion: z.string(),
			detectedAt: timestamp,
			sourceMessageAt: timestamp.optional(),
			deliveryUnconfirmedAt: timestamp.optional(),
			scheduledFor: timestamp,
			nextAttemptAt: timestamp.optional(),
			sentAt: timestamp.optional(),
			status: z.enum(["pending", "sent", "cancelled", "expired"]),
			attempts: z.number().int().nonnegative(),
		})
		.passthrough(),
);
export const checkInsSchema = z.array(
	z
		.object({
			chatId: z.number(),
			weekStart: z.string(),
			slots: z.array(
				z
					.object({
						scheduledFor: timestamp,
						status: z.enum(["pending", "sending", "sent", "skipped"]),
					})
					.passthrough(),
			),
			lastSentTimestamp: timestamp,
			recentStrategies: strings,
			recentMessages: z
				.array(z.object({ text: z.string(), sentAt: timestamp }))
				.optional(),
			unansweredStreak: z.number().int().nonnegative().optional(),
		})
		.passthrough(),
);
