import { expect, test } from "bun:test";

const webp =
	"UklGRkAAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAAFZQOCAYAAAAMAEAnQEqAQABAAFAJiWkAANwAP79NmgA";
const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

test("reference requests carry the original image and composition guidance for the requested operation", async () => {
	const script = `
		import { mkdtemp, writeFile, rm } from 'node:fs/promises';
		import { join } from 'node:path';
		import { tmpdir } from 'node:os';
		import { OpenAIImageProvider } from './src/image/openai.ts';
		import { GeminiImageProvider } from './src/image/gemini.ts';
		import { FalImageProvider } from './src/image/fal.ts';
		import { readImageReference } from './src/image/reference.ts';
		const dir = await mkdtemp(join(tmpdir(), 'mgs-character-ref-'));
		const reference = join(dir, 'reference.jpg');
		const gifPath = join(dir, 'frame.jpg');
		await writeFile(gifPath, Buffer.from('${gif}', 'base64'));
		const frame = await readImageReference(gifPath);
		if (frame.type !== 'image/png') throw new Error('GIF was not converted to PNG');
		await writeFile(reference, Buffer.from('${webp}', 'base64'));
		const requests = [];
		globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			if (request.url.includes('api.openai.com')) {
				const form = await request.formData();
				const image = form.get('image');
				requests.push({ provider: 'openai', endpoint: new URL(request.url).pathname, model: form.get('model'), prompt: form.get('prompt'), size: form.get('size'), mimeType: image.type, bytes: Buffer.from(await image.arrayBuffer()).toString('base64') });
				return Response.json({ data: [{ b64_json: 'cGl4ZWxz' }] });
			}
			if (request.url === 'https://fal.media/files/example/result.png') return new Response('pixels');
			const body = await request.json();
			if (new URL(request.url).hostname === 'fal.run') {
				requests.push({ provider: 'fal', prompt: body.prompt, mimeType: body.image_urls[0].split(';')[0].slice(5), bytes: body.image_urls[0].split(',')[1] });
				return Response.json({ images: [{ url: 'https://fal.media/files/example/result.png' }] });
			}
			const parts = body.contents[0].parts;
			requests.push({ provider: 'gemini', prompt: parts.find(p => p.text).text, mimeType: parts.find(p => p.inlineData).inlineData.mimeType, bytes: parts.find(p => p.inlineData).inlineData.data });
			const chunk = { candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'cGl4ZWxz' } }] } }] };
			return new Response('data: ' + JSON.stringify(chunk) + '\\n\\n', { headers: { 'content-type': 'text/event-stream' } });
		};
		try {
			for (const Provider of [OpenAIImageProvider, GeminiImageProvider, FalImageProvider]) {
				const provider = new Provider();
				await provider.generateImage('wearing a camel coat in a snowy street', reference, {
					allowText: true,
					dimensions: { width: 800, height: 1200 }
				});
				await provider.editImage('show the person watching a kite overhead', reference);
				await provider.editImage('add a hat', reference);
			}
			console.log('RESULT:' + JSON.stringify(requests));
		} finally { await rm(dir, { recursive: true, force: true }); }
	`;
	const proc = Bun.spawn([process.execPath, "--eval", script], {
		cwd: `${import.meta.dir}/..`,
		env: {
			...process.env,
			OPENAI_API_KEY: "test-no-network",
			OPENAI_BASE_URL: "https://api.openai.com/v1",
			OPENAI_IMAGE_MODEL: "",
			GOOGLE_API_KEY: "test-no-network",
			FAL_API_KEY: "test-no-network",
			NODE_ENV: "production",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
	const requests = JSON.parse(stdout.split("RESULT:")[1] ?? "[]");
	expect(requests).toHaveLength(9);
	for (const request of requests) {
		expect(request.bytes).toBe(webp);
		expect(request.mimeType).toBe("image/webp");
		expect(request.prompt).toContain("camera viewpoint");
		expect(request.prompt).toContain("body, head and gaze");
	}
	for (const i of [0, 3, 6]) {
		expect(requests[i].prompt).toContain("SAME subject");
		expect(requests[i].prompt).toContain(
			"facial identity and body proportions",
		);
		expect(requests[i].prompt).toContain("over conflicting scene descriptions");
		expect(requests[i].prompt).toContain("Vary clothing, pose and setting");
		expect(requests[i].prompt).toContain(
			"photographic reference should remain photographic",
		);
		expect(requests[i].prompt).toContain("snowy street");
		expect(requests[i].prompt).not.toContain("in cartoon illustration style");
		expect(requests[i + 1].prompt).toContain("watching a kite overhead");
		expect(requests[i + 1].prompt).toContain("new scene or action");
		expect(requests[i + 2].prompt).toContain("add a hat");
		expect(requests[i + 2].prompt).toContain("preserve the original pose");
		expect(requests[i + 2].prompt).not.toContain("Create a new image");
	}
	expect(requests[0].prompt).toContain("Render the requested text");
	expect(requests[3].prompt).toContain("Render the requested text");
	expect(requests[0]).toMatchObject({
		endpoint: "/v1/images/edits",
		size: "1024x1536",
		model: "gpt-image-2.6-sunburst",
	});
});
