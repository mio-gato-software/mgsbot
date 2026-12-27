import { z } from "zod";
import { isPublicLookupUrl } from "./web-privacy.ts";

const fileId = z.string().min(1).max(512);
const messageId = z.number().int().positive();
const videoId = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const publicUrl = z.string().max(2048).refine(isPublicLookupUrl);

export const groupFavorEvidenceSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("image"),
		image: z.object({
			fileId,
			messageId,
			mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]).optional(),
			dimensions: z
				.object({
					width: z.number().int().positive(),
					height: z.number().int().positive(),
				})
				.optional(),
		}),
	}),
	z.object({ kind: z.literal("pdf"), fileId, messageId }),
	z.object({
		kind: z.literal("video"),
		fileId,
		duration: z.number().int().nonnegative(),
		fileSize: z.number().int().nonnegative().optional(),
	}),
	z.object({
		kind: z.literal("text"),
		fileId,
		fileSize: z.number().int().nonnegative().optional(),
	}),
	z.object({
		kind: z.literal("audio"),
		fileId,
		messageId,
		mimeType: z.string().min(1).max(128),
	}),
	z.object({ kind: z.literal("youtube"), videoId }),
	z.object({ kind: z.literal("web"), url: publicUrl }),
]);

export type GroupFavorEvidence = z.infer<typeof groupFavorEvidenceSchema>;
