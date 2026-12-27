import { beforeEach, describe, expect, test } from "bun:test";
import {
	canAutoReplyInGroup,
	canEvaluateSpontaneousReplyInGroup,
	registerGroupAutoReply,
	registerSpontaneousReplyEvaluation,
	resetGroupState,
} from "../src/group-state.ts";

const CHAT = -100123;
const HOUR = 60 * 60 * 1000;
const T0 = 1_750_000_000_000;

beforeEach(() => {
	resetGroupState();
});

describe("spontaneous auto-replies", () => {
	test("allowed when no previous reply exists", () => {
		expect(canAutoReplyInGroup(CHAT, T0)).toBe(true);
	});

	test("blocked during the 4-hour cooldown after a reply", () => {
		registerGroupAutoReply(CHAT, T0);
		expect(canAutoReplyInGroup(CHAT, T0 + 1 * HOUR)).toBe(false);
		expect(canAutoReplyInGroup(CHAT, T0 + 3.9 * HOUR)).toBe(false);
	});

	test("allowed again after the cooldown expires", () => {
		registerGroupAutoReply(CHAT, T0);
		expect(canAutoReplyInGroup(CHAT, T0 + 4 * HOUR + 1)).toBe(true);
	});

	test("chats are tracked independently", () => {
		registerGroupAutoReply(CHAT, T0);
		expect(canAutoReplyInGroup(-200456, T0 + 1)).toBe(true);
	});
});

describe("spontaneous evaluation cooldown", () => {
	test("allowed initially, blocked for 10 minutes after evaluating", () => {
		expect(canEvaluateSpontaneousReplyInGroup(CHAT, T0)).toBe(true);
		registerSpontaneousReplyEvaluation(CHAT, T0);
		expect(canEvaluateSpontaneousReplyInGroup(CHAT, T0 + 5 * 60 * 1000)).toBe(
			false,
		);
		expect(canEvaluateSpontaneousReplyInGroup(CHAT, T0 + 10 * 60 * 1000)).toBe(
			true,
		);
	});
});

test("group personality uses a one-hour cooldown unless a valid override is set", () => {
	const previous = { ...process.env };
	try {
		process.env.ENABLE_GROUP_PERSONALITY = "true";
		registerGroupAutoReply(CHAT, T0);
		for (const value of ["", "-1", "0.25", "invalid"]) {
			process.env.GROUP_SPONTANEOUS_COOLDOWN_MINUTES = value;
			expect(canAutoReplyInGroup(CHAT, T0 + HOUR - 1)).toBe(false);
			expect(canAutoReplyInGroup(CHAT, T0 + HOUR)).toBe(true);
		}
		process.env.GROUP_SPONTANEOUS_COOLDOWN_MINUTES = "90";
		expect(canAutoReplyInGroup(CHAT, T0 + HOUR)).toBe(false);
		expect(canAutoReplyInGroup(CHAT, T0 + 1.5 * HOUR)).toBe(true);
		process.env.SIMPLE_ASSISTANT_MODE = "true";
		expect(canAutoReplyInGroup(CHAT, T0 + 1.5 * HOUR)).toBe(false);
	} finally {
		process.env = previous;
	}
});
