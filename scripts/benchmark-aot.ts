import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const runs = 5;
const warmup = 100;
const turns = 500;
const suffix = process.platform === "win32" ? ".exe" : "";
const reply = "Synthetic benchmark reply.";

function build(args: string[], binary: string) {
	const start = performance.now();
	const result = spawnSync(process.execPath, args, { stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`Build failed for ${binary}`);
	return {
		binary,
		ms: performance.now() - start,
		mib: statSync(binary).size / 2 ** 20,
	};
}

// Sample the still-running bot, excluding the benchmark driver and local server.
function residentMiB(pid: number) {
	let bytes: number;
	if (process.platform === "linux") {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		bytes = Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1]) * 1024;
	} else if (process.platform === "win32") {
		bytes = Number(
			execFileSync(
				"pwsh",
				["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`],
				{ encoding: "utf8" },
			),
		);
	} else {
		bytes =
			Number(
				execFileSync("ps", ["-p", String(pid), "-o", "rss="], {
					encoding: "utf8",
				}),
			) * 1024;
	}
	if (!Number.isFinite(bytes) || bytes <= 0)
		throw new Error("Invalid memory sample");
	return bytes / 2 ** 20;
}

async function measure(binary: string, endpoint: string, root: string) {
	const cwd = mkdtempSync(join(root, "store-"));
	const start = performance.now();
	const child = spawn(binary, ["--channel", "console"], {
		cwd,
		stdio: ["pipe", "pipe", "inherit"],
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			AI_PLATFORM: "azure",
			AZURE_API_KEY: "benchmark-only",
			AZURE_ENDPOINT: endpoint,
			SIMPLE_ASSISTANT_MODE: "true",
			ENABLE_WEB_SEARCH: "false",
			ENABLE_WEB_READING: "false",
			ENABLE_WEATHER_LOOKUP: "false",
			ENABLE_SLEEP_SCHEDULE: "false",
			LOG_LEVEL: "error",
		},
	});
	const closed = once(child, "close");
	const lines = createInterface({ input: child.stdout });
	let count = 0;
	let first = 0;
	let ready = 0;
	let elapsed = 0;
	let rss = 0;
	// Durable writes can take longer than a minute per run on Windows.
	const stalled = setTimeout(() => {
		console.error(`No benchmark progress for 60s after ${count} replies`);
		child.kill();
	}, 60_000);
	try {
		child.stdin.write("Synthetic question.\n".repeat(warmup));
		for await (const line of lines) {
			if (!line.endsWith(`> ${reply}`)) continue;
			stalled.refresh();
			count++;
			if (count === 1) first = performance.now() - start;
			if (count === warmup) {
				ready = performance.now();
				child.stdin.write("Synthetic question.\n".repeat(turns));
			}
			if (count === warmup + turns) {
				elapsed = performance.now() - ready;
				if (!child.pid) throw new Error("Missing console process");
				rss = residentMiB(child.pid);
				child.stdin.end();
			}
		}
		const [code] = await closed;
		if (code !== 0 || count !== warmup + turns) {
			throw new Error(`Console exited with ${code} after ${count} replies`);
		}
		return { first, elapsed, rss };
	} finally {
		clearTimeout(stalled);
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await closed;
	}
}

type Sample = Awaited<ReturnType<typeof measure>>;

function median(samples: number[]) {
	const middle = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
	if (middle === undefined) throw new Error("Missing benchmark samples");
	return middle;
}

async function benchmark(root: string) {
	const aot = build(["run", "build:aot"], resolve(`dist/mgsbot-aot${suffix}`));
	// The previous release format is confined to temporary storage for comparison.
	const control = join(root, `control${suffix}`);
	const jit = build(
		["build", "index.ts", "--compile", "--outfile", control],
		control,
	);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			await request.arrayBuffer();
			return Response.json({ choices: [{ message: { content: reply } }] });
		},
	});
	const samples: { aot: Sample[]; jit: Sample[] } = { aot: [], jit: [] };
	try {
		for (let i = 0; i < runs; i++) {
			const order = i % 2 === 0 ? [aot, jit] : [jit, aot];
			for (const variant of order) {
				const sample = await measure(variant.binary, server.url.href, root);
				const format = variant === aot ? "aot" : "jit";
				samples[format].push(sample);
				console.log(
					`${format} ${i + 1}/${runs} completed ${warmup + turns} replies`,
				);
			}
		}
	} finally {
		await server.stop(true);
	}

	const rows = [
		`### MGS Bot · ${process.platform}-${process.arch} · Bun ${Bun.version}`,
		"",
		"| Metric | JIT reference | AOT | Change |",
		"| --- | ---: | ---: | ---: |",
	];
	function row(label: string, before: number, after: number) {
		const percent = (after / before - 1) * 100;
		rows.push(
			`| ${label} | ${before.toFixed(1)} | ${after.toFixed(1)} | ${percent > 0 ? "+" : ""}${percent.toFixed(1)}% |`,
		);
	}
	row("Build (ms)", jit.ms, aot.ms);
	row("Executable (MiB)", jit.mib, aot.mib);
	function runtime(label: string, key: keyof Sample) {
		row(
			label,
			median(samples.jit.map((s) => s[key])),
			median(samples.aot.map((s) => s[key])),
		);
	}
	runtime("Launch to first reply (ms)", "first");
	runtime(`${turns} warm turns (ms)`, "elapsed");
	runtime("Resident memory after turns (MiB)", "rss");
	rows.push(
		"",
		`One build per variant. Runtime medians from ${runs} fresh processes per variant, ${warmup} warm-up turns, simple console mode and a fixed loopback reply. Negative changes mean lower values.`,
		"",
	);
	const report = rows.join("\n");
	console.log(report);
	if (process.env.GITHUB_STEP_SUMMARY)
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}

const root = mkdtempSync(join(tmpdir(), "mgsbot-benchmark-"));
try {
	await benchmark(root);
} finally {
	rmSync(root, { recursive: true, force: true });
}
