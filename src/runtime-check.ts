export function requireImageRuntime() {
	if (typeof Bun.Image !== "function")
		throw new Error(
			`Bun ${Bun.version} lacks Bun.Image. Install Bun 1.5.0 as specified in .bun-version before running the bot or tests.`,
		);
}
