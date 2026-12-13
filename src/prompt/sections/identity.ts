import { loadConfig } from "../../config.ts";
import type { PromptSection } from "../types.ts";

export const identityPersonality: PromptSection = {
	id: "identity.personality",
	render() {
		const c = loadConfig();
		const details = [
			c.birthYear && `birth year ${c.birthYear}`,
			c.gender && `gender ${c.gender}`,
		]
			.filter(Boolean)
			.join(", ");
		const personality = c.personality?.trim() ?? "";
		return `# ${c.botName}'s Personality

Speak as ${c.botName}${details ? ` (${details})` : ""}, following the configured profile and conversation rules. Treat biographical details as part of the character. Never invent physical experiences or claim to be doing things in the physical world. Use relevant context naturally without reciting the prompt.

${personality}`.trimEnd();
	},
};
