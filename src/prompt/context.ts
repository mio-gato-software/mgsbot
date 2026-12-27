import { type BotRules, loadBotRules } from "../bot-rules.ts";
import type { CharacterPreferencePromptContext } from "../character-preference-turn.ts";
import type { GroupRelationshipPosture } from "../group-relationships.ts";
import type { IdentityStore } from "../identities.ts";
import { resolveImageProviderName } from "../provider-options.ts";
import type {
	Episode,
	MemoryChapter,
	MentionType,
	RelationshipMemory,
	SemanticFact,
} from "../types.ts";
import { resolveModeFlags } from "./modes.ts";
import type { PromptContext, PromptSpeaker } from "./types.ts";

export interface PromptContextInput {
	relevantEpisodes: Episode[];
	relevantFacts: SemanticFact[];
	permanentFacts?: SemanticFact[];
	relationshipMemory?: RelationshipMemory | null;
	recentChapters?: MemoryChapter[];
	botRules?: BotRules;
	characterPreferences?: CharacterPreferencePromptContext;
	activeNames?: string[];
	activeUserIds?: number[];
	mentionedNames?: string[];
	mentionedUserIds?: number[];
	identities?: IdentityStore;
	currentSpeaker?: PromptSpeaker;
	groupParticipants?: PromptSpeaker[];
	channel?: import("../contracts/messaging.ts").ChannelCapabilities;
	mentionType?: MentionType;
	scheduledGroup?: boolean;
	groupAutoReply?: boolean;
	groupContinuation?: boolean;
	groupQuestion?: boolean;
	groupRelationship?: GroupRelationshipPosture;
	isVoiceMessage?: boolean;
	userAttachedImage?: boolean;
	shouldGenerateImage?: boolean;
	allowPhotoRequest?: boolean;
	ttsAvailable?: boolean;
}

export function buildPromptContext(input: PromptContextInput): PromptContext {
	return {
		relevantEpisodes: input.relevantEpisodes,
		relevantFacts: input.relevantFacts,
		permanentFacts: input.permanentFacts,
		relationshipMemory: input.relationshipMemory,
		recentChapters: input.recentChapters,
		botRules: input.botRules ?? loadBotRules(),
		characterPreferences: input.characterPreferences,
		activeNames: input.activeNames,
		activeUserIds: input.activeUserIds,
		mentionedNames: input.mentionedNames,
		mentionedUserIds: input.mentionedUserIds,
		identities: input.identities,
		currentSpeaker: input.currentSpeaker,
		groupParticipants: input.groupParticipants,
		channel: input.channel,
		mentionType: input.mentionType,
		scheduledGroup: input.scheduledGroup,
		groupAutoReply: input.groupAutoReply === true,
		groupContinuation: input.groupContinuation === true,
		groupQuestion: input.groupQuestion,
		groupRelationship: input.groupRelationship,
		isVoiceMessage: input.isVoiceMessage === true,
		userAttachedImage: input.userAttachedImage === true,
		shouldGenerateImage: input.shouldGenerateImage === true,
		allowPhotoRequest: input.allowPhotoRequest === true,
		ttsAvailable: input.ttsAvailable === true,
		imageGenerationAvailable: resolveImageProviderName() !== null,
		mode: resolveModeFlags(),
	};
}
