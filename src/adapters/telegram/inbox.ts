import type { Update } from "grammy/types";
import { UpdateInbox as Inbox } from "../../update-inbox.ts";
export class UpdateInbox extends Inbox<Update> {
	constructor(bot: number, path?: string) {
		super(
			bot,
			(update) => update.update_id,
			(raw) => raw as Update,
			path,
		);
	}
}
