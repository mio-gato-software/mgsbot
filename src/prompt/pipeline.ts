import {
	activityCurrent,
	timeAwareness,
	weatherCurrent,
} from "./sections/activity.ts";
import { characterPreferenceInstructions } from "./sections/character-preferences.ts";
import { groupRelationship } from "./sections/group-relationship.ts";
import { headerDatetime } from "./sections/header.ts";
import { identityPersonality } from "./sections/identity.ts";
import {
	imageAllowedPhotoRequest,
	imageEditUserAttached,
	imageFullAccess,
	imageWeekly,
} from "./sections/image.ts";
import {
	memoryChapters,
	memoryEpisodes,
	memoryGeneralFacts,
	memoryPermanentOther,
	memoryPermanentPersons,
	memoryPersons,
	memoryRelationship,
} from "./sections/memory.ts";
import { mentionGroupName } from "./sections/mention.ts";
import { personalityTraits } from "./sections/personality.ts";
import { rulesBehavior, rulesGroup, rulesNewPerson } from "./sections/rules.ts";
import { voiceTts, voiceTutor } from "./sections/voice.ts";
import type { PromptSection } from "./types.ts";

export const PIPELINE: ReadonlyArray<PromptSection> = [
	identityPersonality,
	rulesBehavior,
	characterPreferenceInstructions,
	rulesGroup,
	groupRelationship,
	rulesNewPerson,
	headerDatetime,
	personalityTraits,
	memoryRelationship,
	memoryChapters,
	memoryEpisodes,
	memoryPermanentPersons,
	memoryPermanentOther,
	memoryPersons,
	memoryGeneralFacts,
	activityCurrent,
	timeAwareness,
	weatherCurrent,
	imageWeekly,
	imageEditUserAttached,
	imageAllowedPhotoRequest,
	voiceTts,
	mentionGroupName,
	imageFullAccess,
	voiceTutor,
];
