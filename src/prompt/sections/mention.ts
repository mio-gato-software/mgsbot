import type { PromptContext, PromptSection } from "../types.ts";

export const mentionGroupName: PromptSection = {
	id: "mention.groupName",
	render(ctx: PromptContext) {
		if (ctx.mentionType !== "name") return null;
		const speaker = ctx.currentSpeaker?.name
			? ` (${ctx.currentSpeaker.name})`
			: "";
		return `## Group addressee
The latest speaker${speaker} is addressing you directly. A call by itself can point back to a still-open question, even one another member asked. Check the recent exchange before deciding whether to answer. A call alone needs no acknowledgment.`;
	},
};
