import { randomUUID } from "node:crypto";
import type { Context } from "grammy";
import type { Animation, Document } from "grammy/types";
import { readBoundedDownload } from "../../bounded-download.ts";
import {
	currentOperationSignal,
	requestSignal,
} from "../../operation-deadline.ts";
import {
	cleanupFile,
	downloadImageByFileId,
	downloadTelegramMedia,
} from "./media-handlers.ts";

// Only decode a short, bounded local stream. No remote URLs or file references.
export async function animationSheet(
	binary: string,
	bytes: Buffer,
	seconds: number,
) {
	const format = bytes.toString("ascii", 0, 3) === "GIF" ? "gif" : "mov";
	const duration = Math.min(6, Math.max(1, seconds));
	const signal = requestSignal(5000);
	signal.throwIfAborted();
	const process = Bun.spawn(
		[
			binary,
			"-nostdin",
			"-loglevel",
			"error",
			"-max_alloc",
			"67108864",
			"-protocol_whitelist",
			"pipe",
			"-threads",
			"1",
			"-f",
			format,
			"-i",
			"pipe:0",
			"-an",
			"-sn",
			"-dn",
			"-vf",
			`fps=6/${duration}:round=up,scale=320:320:force_original_aspect_ratio=decrease,pad=320:320:(ow-iw)/2:(oh-ih)/2,tile=3x2`,
			"-frames:v",
			"1",
			"-c:v",
			"mjpeg",
			"-f",
			"image2pipe",
			"pipe:1",
		],
		{
			stdin: bytes,
			stdout: "pipe",
			stderr: "ignore",
			env: {},
		},
	);
	const stop = () => process.kill("SIGKILL");
	signal.addEventListener("abort", stop, { once: true });
	try {
		const sheet = await readBoundedDownload(
			new Response(process.stdout),
			2 * 1024 * 1024,
			"animation sheet",
		);
		if ((await process.exited) !== 0 || !sheet.length)
			throw new Error("Animation preview unavailable");
		return sheet;
	} finally {
		signal.removeEventListener("abort", stop);
		if (process.exitCode === null) stop();
	}
}

export async function downloadAnimationPreview(
	ctx: Context,
	token: string,
	animation: Animation | Document,
) {
	const binary = Bun.which("ffmpeg");
	const document = !("duration" in animation);
	if (
		(binary || document) &&
		(animation.file_size ?? 0) <= 20 * 1024 * 1024 &&
		(document || animation.width * animation.height <= 4096 * 4096)
	) {
		const filePath = `./audios/preview_${randomUUID()}.jpg`;
		try {
			const { buffer } = await downloadTelegramMedia(
				() =>
					ctx.api.getFile(
						animation.file_id,
						currentOperationSignal() as Parameters<
							Context["api"]["getFile"]
						>[1],
					),
				token,
				"animation",
			);
			const sheet = binary
				? await animationSheet(
						binary,
						buffer,
						document ? 3 : animation.duration,
					).catch(() => undefined)
				: undefined;
			currentOperationSignal()?.throwIfAborted();
			if (sheet) {
				await Bun.write(filePath, sheet);
				return { filePath, mimeType: "image/jpeg", sequence: true };
			}
			if (buffer.toString("ascii", 0, 3) === "GIF") {
				const frame = await new Bun.Image(buffer)
					.resize(640, 640, { fit: "inside" })
					.jpeg()
					.buffer();
				await Bun.write(filePath, frame);
				return { filePath, mimeType: "image/jpeg", sequence: false };
			}
		} catch {
			await cleanupFile(filePath);
			currentOperationSignal()?.throwIfAborted();
		}
	}
	if (!animation.thumbnail) return;
	const preview = await downloadImageByFileId(
		ctx.api,
		token,
		animation.thumbnail.file_id,
		"image/jpeg",
	);
	return { ...preview, sequence: false };
}
