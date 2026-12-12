import {
	loadMemoryUsage,
	summarizeMemoryUsage,
} from "../src/memory/usage-metrics.ts";

const since = process.argv.find((arg) => arg.startsWith("--since="))?.slice(8);
const start = since === undefined ? 0 : Date.parse(since);
if (!Number.isFinite(start))
	throw new Error("Use --since=YYYY-MM-DD or an ISO timestamp");
const records = (await loadMemoryUsage()).filter(
	(record) => record.ts >= start,
);
const summary = summarizeMemoryUsage(records);
if (process.argv.includes("--json"))
	console.log(JSON.stringify(summary, null, 2));
else {
	console.log(`Memory usage: ${records.length} records`);
	const entries = Object.entries(summary.groups);
	console.table(
		Object.fromEntries(
			entries.map(([name, g]) => [
				name,
				{
					calls: g.calls,
					errors: g.errors,
					retries: g.retries,
					fallbacks: g.fallbacks,
					known: g.knownTokenCalls,
					input: g.knownTokenCalls ? g.inputTokens : "—",
					output: g.knownOutputCalls ? g.outputTokens : "—",
					reasoning: g.knownReasoningCalls ? g.reasoningTokens : "—",
					meanMs: g.timedCalls ? Math.round(g.durationMs / g.timedCalls) : "—",
				},
			]),
		),
	);
	console.log("Prompt cache and reported costs (— means unavailable)");
	console.table(
		Object.fromEntries(
			entries.map(([name, g]) => [
				name,
				{
					reads: g.knownReadCalls ? g.cachedInputTokens : "—",
					writes: g.knownWriteCalls ? g.cacheWriteTokens : "—",
					readCalls: g.knownReadCalls,
					writeCalls: g.knownWriteCalls,
					coveredInput: g.readCoveredInputTokens,
					cachedShare: g.readCoveredInputTokens
						? `${((100 * g.coveredReads) / g.readCoveredInputTokens).toFixed(1)}%`
						: "—",
					reportedCost: g.knownCostCalls ? g.reportedCost : "—",
					costCalls: g.knownCostCalls,
				},
			]),
		),
	);
	console.log(
		`Embedding requests joined in flight: ${summary.coalescedEmbeddings}`,
	);
	const { lookups, hits } = summary.embeddingCache;
	console.log(
		`Embedding cache: ${hits}/${lookups} hits (${lookups ? ((100 * hits) / lookups).toFixed(1) : 0}%)`,
	);
	console.log(
		`Memory prompt characters: average ${Math.round(summary.prompts.averageMemoryChars)}, maximum ${summary.prompts.maxMemoryChars}`,
	);
	console.log(
		"Token totals include only reported usage. Fallback chat providers and failed calls may have unknown usage; calls with known tokens are shown separately. Cached/reasoning counts are provider-reported subsets/components, not additional totals. SDK-internal retries may not be observable. Dollar cost depends on your provider rates.",
	);
}
