import type { BotRules } from "../bot-rules.ts";
import type { CharacterPreferencePromptContext } from "../character-preference-turn.ts";
import type { GroupRelationshipPosture } from "../group-relationships.ts";
import type { IdentityStore } from "../identities.ts";
import type {
	Episode,
	MemoryChapter,
	MentionType,
	RelationshipMemory,
	SemanticFact,
} from "../types.ts";

export interface PromptSpeaker {
	name: string;
	displayName?: string;
	userId?: number;
	username?: string;
}

export interface PromptModeFlags {
	simpleAssistant: boolean;
	fullAccess: boolean;
	tutor: boolean;
}

export interface PromptContext {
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
	imageGenerationAvailable?: boolean;
	channel?: import("../contracts/messaging.ts").ChannelCapabilities;
	mentionType?: MentionType;
	scheduledGroup?: boolean;
	groupAutoReply: boolean;
	groupContinuation: boolean;
	groupQuestion?: boolean;
	groupRelationship?: GroupRelationshipPosture;
	isVoiceMessage: boolean;
	userAttachedImage: boolean;
	shouldGenerateImage: boolean;
	allowPhotoRequest: boolean;
	ttsAvailable: boolean;
	mode: PromptModeFlags;
}

export interface PromptSection {
	id: string;
	render(
		ctx: PromptContext,
		recordFactEnd?: (id: string, end: number) => void,
	): Promise<string | null> | string | null;
}
