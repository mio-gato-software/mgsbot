import { legacyAccess } from "../channel-settings.ts";
export interface AccessPolicy {
	ownerId?: number;
	directChatId?: number;
	groupId?: number;
	isGroup(chatId: number): boolean;
}

let active: AccessPolicy | undefined;
export function configureAccess(policy: AccessPolicy) {
	if (active) throw new Error("A channel is already active in this process");
	active = policy;
	return () => {
		if (active === policy) active = undefined;
	};
}

export function access(): AccessPolicy {
	return active ?? legacyAccess();
}
export function isGroupId(chatId: number) {
	return access().isGroup(chatId);
}
