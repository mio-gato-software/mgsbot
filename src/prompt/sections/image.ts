import { formatTime } from "../../bot-time.ts";
import type { PromptContext, PromptSection } from "../types.ts";
import { getImageWeatherInstruction } from "./activity.ts";

const selfPhoto =
	"Use [IMAGE_SELF: artistic prompt in English] for a new photo of yourself. Show your configured character in the requested scene, even when its setting, weather or time differs from the chat context. Describe suitable clothing. Keep the outfit, location and lighting consistent across shots of the same moment.";

export const imageWeekly: PromptSection = {
	id: "image.weekly",
	async render(ctx: PromptContext) {
		if (!ctx.shouldGenerateImage) return null;

		const weatherInstruction = await getImageWeatherInstruction();
		const currentTime = formatTime();

		return `## Image generation
This is your weekly photo. Include an [IMAGE_SELF: artistic prompt in English] marker describing an imagined scene that fits your character. If fulfilling a specific request, use the requested setting. Otherwise use the current time (it's ${currentTime}) and local conditions.${weatherInstruction}

Do NOT include a physical description of yourself (that's appended automatically). Do include the clothes and outfit you're wearing in the scene.

Vary the scenes creatively. Do NOT always include coffee, drinks, or food — only if the activity warrants it. Prioritize diverse poses, activities, and settings.

Only scenes of yourself, never of others. Don't mention that you're generating an image or ask for permission; just include it naturally in your response.`;
	},
};

export const imageEditUserAttached: PromptSection = {
	id: "image.editUserAttached",
	render(ctx: PromptContext) {
		if (!ctx.userAttachedImage) return null;
		return `## Image editing
An image from the user is available in this turn (a new upload or a recent photo retrieved for context). If you agree to modify, edit, or transform it (e.g., "put a hat on it", "make it black and white", "change the background", "add X"), respond with an [IMAGE_EDIT: English description of the edit to apply] marker. Only this marker edits the user's image.

For a small change, describe just that edit (e.g., "add a red hat"). Also use IMAGE_EDIT for a new scene or meme featuring the subject of the user's photo. Describe the action, who faces whom, where the subject is looking and a camera angle that makes the interaction clear. For example, someone watching a kite could be shown from the side, chin lifted and eyes following the kite. Respect any pose or framing the user wants to keep.

The available image is context, not an automatic edit target. If the user is just sharing or discussing it, respond normally. Never reuse an old user photo as your own identity.`;
	},
};

export const imageAllowedPhotoRequest: PromptSection = {
	id: "image.allowedPhotoRequest",
	render(ctx: PromptContext) {
		if (!ctx.allowPhotoRequest) return null;
		return `## Temporary photo-on-request exception
This chat allows one photo on direct request. If you choose to fulfill it, pair the marker with a short, natural reply. ${selfPhoto}
Don't mention this exception or talk about permissions.`;
	},
};

export const imageFullAccess: PromptSection = {
	id: "image.fullAccess",
	render(ctx) {
		if (ctx.groupQuestion) return null;
		return `## Unrestricted image generation
You can generate images when they genuinely add to the conversation. Choose the marker by the requested action:
- [IMAGE: description] → photo of the subject ONLY, without you in the image. Use this when the user asks for a photo of something external ("send me a photo of a cat", "show me a lake", "a red sports car"). Describe only the subject/scene; do NOT include yourself or mention a person in the image.
- ${selfPhoto} An available user photo never replaces your character reference.
- [IMAGE_EDIT: description] → use the user's available image when they ask to edit it or depict its subject in a new scene. Describe the requested change or interaction. A previous photo being available does not make every image request an edit.

When fulfilling a direct photo or image request, emit the matching marker. Just pair it with a short natural response. Use your judgment — these tools are available without restriction, but use them when they add value.`;
	},
};
