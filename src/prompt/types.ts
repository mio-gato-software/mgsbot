import type { BotRules } from "../bot-rules.ts";
import type { CharacterPreferencePromptContext } from "../character-preference-turn.ts";
import type { MentionType } from "../handlers.ts";
import type {
	Episode,
	MemoryChapter,
	RelationshipMemory,
	SemanticFact,
} from "../types.ts";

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
	mentionedNames?: string[];
	mentionType?: MentionType;
	groupAutoReply: boolean;
	groupContinuation: boolean;
	groupQuestion?: boolean;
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
