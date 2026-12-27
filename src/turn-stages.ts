import type { ScheduledMessage } from "./commitments/delivery.ts";
import type {
	handleCommitmentRequest,
	ReviewReportDraft,
} from "./commitments/requests.ts";
import type { ScheduledTask } from "./commitments/schema.ts";
import type { RequestIdentity } from "./commitments/store.ts";
import type { MessageId } from "./contracts/messaging.ts";
import type { ConversationMessage } from "./types.ts";

export interface TurnInput {
	name: string;
	userId?: number;
	username?: string;
	messageId?: MessageId;
	source: "authored" | "transcript" | "forwarded" | "reference";
	directUserText?: string;
	storedUserContent: string;
	replyContext?: RequestIdentity["replyContext"];
}
export type InputRoute =
	| { kind: "observe"; timestamp?: number }
	| {
			kind: "respond";
			group: boolean;
			proactive?: boolean;
			images?: boolean;
			alreadyRecorded?: boolean;
			groupQuestion?: boolean;
	  };
type ResponseRoute =
	| { kind: "conversation" }
	| { kind: "agenda"; userId: number; messageId: MessageId };

// This only bounds authorization. The model interprets the full eligible turn.
export function routeTurn(
	turn: TurnInput,
	options: { groupQuestion?: boolean; groupAutoReply?: boolean },
	agenda: boolean,
): ResponseRoute {
	if (
		agenda &&
		!options.groupAutoReply &&
		!options.groupQuestion &&
		(turn.source === "authored" || turn.source === "transcript") &&
		turn.userId &&
		turn.messageId !== undefined
	)
		return { kind: "agenda", userId: turn.userId, messageId: turn.messageId };
	return { kind: "conversation" };
}

export async function finishTurn(
	result: {
		sent: boolean;
		cleanedText: string;
		messageId?: MessageId;
	} | null,
	reportTaskId: string | undefined,
	record: (message: ConversationMessage) => Promise<void>,
) {
	if (!result?.sent) return false;
	if (result.cleanedText.trim())
		await record({
			role: "model",
			messageId: result.messageId,
			content: result.cleanedText,
			reportTaskId,
			timestamp: Date.now(),
		});
	return true;
}

interface AgendaResult {
	context: string;
	taskResponse?: string;
	taskDelivery?: ScheduledMessage;
	executedTask?: ScheduledTask;
	reviewDraft?: ReviewReportDraft;
	recordReportPhoto?: (messageId: MessageId) => Promise<void>;
}

// A draft review may populate the delivery after the main model proposes a lookup.
export async function prepareAgenda(
	input: {
		turn: TurnInput;
		options: {
			groupQuestion?: boolean;
			groupAutoReply?: boolean;
			isVoiceMessage?: boolean;
		};
		chatId: number;
		messages: ConversationMessage[];
		agenda: boolean;
		supportsImages?: boolean;
		reconsidered?: RequestIdentity["reconsidered"];
		referenceImage?: RequestIdentity["referenceImage"];
		describeLayout?: () => Promise<string>;
		reportFailure: (error: unknown) => Promise<string>;
	},
	dependencies: {
		commitments: typeof handleCommitmentRequest;
		scheduled: (
			task: ScheduledTask,
			correction?: string,
		) => Promise<ScheduledMessage | string>;
	},
) {
	const { turn, options, chatId, messages } = input;
	const route = routeTurn(turn, options, input.agenda);
	const result: AgendaResult = { context: "" };
	result.context =
		route.kind === "agenda"
			? await dependencies.commitments(
					{
						chatId,
						userId: route.userId,
						...(input.supportsImages === false && { supportsImages: false }),
						userName: turn.name,
						messageId: route.messageId,
						text: turn.directUserText ?? "",
						reconsidered: input.reconsidered,
						replyContext: turn.replyContext,
						referenceImage: input.referenceImage,
						recentConversation: messages.slice(-7, -1).map((m) => ({
							role: m.role,
							name: m.name,
							userId: m.userId,
							reportTaskId: m.role === "model" ? m.reportTaskId : undefined,
							text: (m.role === "user" ? (m.userText ?? "") : m.content).slice(
								0,
								600,
							),
						})),
						voice:
							turn.source === "transcript" && options.isVoiceMessage === true,
					},
					undefined,
					{
						onReportReview: (review) => {
							result.reviewDraft = review;
						},
						describeReference: input.describeLayout,
						reply: (text) => {
							result.taskResponse = text;
						},
						run: async (task, recordPhoto, correction) => {
							try {
								const delivery = await dependencies.scheduled(task, correction);
								result.taskDelivery =
									typeof delivery === "string" ? { text: delivery } : delivery;
								result.taskResponse = result.taskDelivery.text;
								if (result.taskDelivery.explanation) return;
								result.executedTask = task;
								result.recordReportPhoto = recordPhoto;
							} catch (error) {
								result.taskResponse = await input.reportFailure(error);
							}
						},
					},
				)
			: "";
	return result;
}
