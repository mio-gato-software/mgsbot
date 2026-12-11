/** Parse a JSON document, allowing a single Markdown code fence around it. */
export function parseModelJson(output: string): unknown {
	const text = output.trim();
	const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
	return JSON.parse(fenced?.[1] ?? text);
}
