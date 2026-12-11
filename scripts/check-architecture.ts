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
	if (
		!(await Bun.file(file).text())
			.split("\n")
			.some((line) => line.trim().replace(/,$/, "") === pin)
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
