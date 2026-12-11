import type { PromptContext, PromptSection } from "../types.ts";

export const mentionGroupName: PromptSection = {
	id: "mention.groupName",
	render(ctx: PromptContext) {
		if (ctx.mentionType !== "name") return null;
		const speaker = ctx.currentSpeaker?.name
			? ` (${ctx.currentSpeaker.name})`
			: "";
		return `## Group addressee
The latest speaker${speaker} is addressing you directly. Respond to what they said in your usual voice, even if they continued without repeating your name. If they just called your name, answer the clear, still-open question in the recent exchange, even if another member asked it. If there is no clear pending question, acknowledge the call briefly.`;
	},
};
