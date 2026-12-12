export function timeoutReply(language?: string): string {
	return language === "en"
		? "That took too long. Please try again in a moment."
		: "Eso tardó demasiado. Inténtalo de nuevo en un momento.";
}
