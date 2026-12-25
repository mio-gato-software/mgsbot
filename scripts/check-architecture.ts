import { dirname, join, normalize } from "node:path";
import { requireImageRuntime } from "../src/runtime-check.ts";

requireImageRuntime();
const version = (await Bun.file(".bun-version").text()).trim();
for (const [file, pin] of [
	["package.json", `"packageManager": "bun@${version}"`],
	["Dockerfile", `FROM oven/bun:${version} AS base`],
	[".github/workflows/ci.yml", `bun-version: ${version}`],
	[".github/workflows/release.yml", `bun-version: ${version}`],
] as const) {
	const lines = (await Bun.file(file).text())
		.split("\n")
		.map((line) => line.trim().replace(/,$/, ""));
	if (
		!lines.includes(pin) ||
		(file.endsWith(".yml") &&
			lines.some((line) => line.startsWith("bun-version:") && line !== pin))
	)
		throw new Error(`Check Bun pin in ${file}`);
}

const loader = new Bun.Transpiler({ loader: "ts" });
const graph = new Map<string, string[]>();
for (const path of new Bun.Glob("src/**/*.ts").scanSync(".")) {
	const { imports } = loader.scan(await Bun.file(path).text());
	graph.set(
		normalize(path),
		imports
			.filter((i) => i.kind === "import-statement" && i.path.startsWith("."))
			.map((i) => join(dirname(path), i.path)),
	);
}
const visited = new Set<string>();
function visit(file: string, path: string[]) {
	if (path.includes(file))
		throw new Error(
			`Runtime import cycle: ${[...path.slice(path.indexOf(file)), file].join(" -> ")}`,
		);
	if (visited.has(file)) return;
	visited.add(file);
	for (const dependency of graph.get(file) ?? [])
		visit(dependency, [...path, file]);
}
for (const file of graph.keys()) visit(file, []);

// TypeScript follows type-only imports, re-exports and literal dynamic imports
// that the runtime transpiler can erase. Excluded files can only re-enter
// this compilation through a forbidden dependency.
const closure = Bun.spawnSync(
	["bun", "run", "tsc", "--project", "tsconfig.core.json", "--listFilesOnly"],
	{ stdout: "pipe", stderr: "pipe" },
);
if (closure.exitCode !== 0)
	throw new Error("Could not inspect the core dependency graph");
const dependencies = closure.stdout
	.toString()
	.replaceAll("\\", "/")
	.split(/\r?\n/);
if (!dependencies.some((path) => path.endsWith("/src/core/engine.ts")))
	throw new Error("Missing core entry point in dependency graph");
for (const path of dependencies) {
	if (
		path.includes("/src/adapters/") ||
		path.endsWith("/src/conversation.ts") ||
		path.includes("/node_modules/grammy/") ||
		path.includes("/node_modules/@grammyjs/")
	)
		throw new Error(`Core depends on a messaging adapter or SDK: ${path}`);
}
