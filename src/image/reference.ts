export async function readImageReference(path: string): Promise<File> {
	const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
	if (
		bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
	) {
		return new File([bytes], "reference.png", { type: "image/png" });
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return new File([bytes], "reference.jpg", { type: "image/jpeg" });
	}
	if (
		bytes.toString("ascii", 0, 4) === "RIFF" &&
		bytes.toString("ascii", 8, 12) === "WEBP"
	) {
		return new File([bytes], "reference.webp", { type: "image/webp" });
	}
	const signature = bytes.toString("ascii", 0, 6);
	if (signature === "GIF87a" || signature === "GIF89a") {
		const frame = await new Bun.Image(bytes).png().buffer();
		return new File([frame], "reference.png", { type: "image/png" });
	}
	throw new Error("Unsupported image reference format");
}
