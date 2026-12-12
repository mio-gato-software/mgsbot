import { createHash } from "node:crypto";
import { join } from "node:path";

/** The default transport retains the original on-disk layout. */
export function channelRoot(root: string) {
	const channel = process.env.MESSAGING_CHANNEL || "telegram";
	switch (channel) {
		case "telegram":
			return root;
		case "console":
			return join(root, ".channels", "console");
		case "whatsapp": {
			const account = process.env.WHATSAPP_PHONE_NUMBER_ID;
			const owner = process.env.WHATSAPP_OWNER_USER_ID;
			if (!account || !owner)
				throw new Error(
					"Set WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_OWNER_USER_ID",
				);
			const scope = createHash("sha256")
				.update(JSON.stringify([account, owner]))
				.digest("hex");
			return join(root, ".channels", "whatsapp", scope);
		}
		default:
			// Programmatic clients can define a channel without editing this module.
			return join(
				root,
				".channels",
				"custom",
				createHash("sha256").update(channel).digest("hex"),
			);
	}
}

// Numeric keys and chat signs belong to the original on-disk layout.
// Standalone maintenance tools can read these stores without an active runner.
export function legacyAccess() {
	if ((process.env.MESSAGING_CHANNEL || "telegram") !== "telegram")
		return { isGroup: () => false };
	const ownerId = Number(process.env.OWNER_USER_ID);
	const groupId = Number(process.env.ALLOWED_GROUP_ID);
	return {
		ownerId,
		directChatId: ownerId,
		groupId,
		isGroup: (id: number) => id < 0,
	};
}
