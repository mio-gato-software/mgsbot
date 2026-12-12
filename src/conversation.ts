// Compatibility entry point for existing integrations. New clients use core/engine.ts.
export * from "./adapters/telegram/conversation.ts";
export {
	drainPromotionSpool,
	promoteToMemoryReliably,
	retrySpooledPromotions,
} from "./memory/promotion.ts";
