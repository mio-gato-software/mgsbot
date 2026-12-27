export interface TelegramDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

export function isPdfDocument(document?: TelegramDocument): boolean {
	if (!document) return false;
	return (
		document.mime_type?.toLowerCase() === "application/pdf" ||
		document.file_name?.toLowerCase().endsWith(".pdf") === true
	);
}

export function isTextDocument(document?: TelegramDocument): boolean {
	if (!document) return false;
	const mimeType = document.mime_type?.split(";", 1)[0]?.trim().toLowerCase();
	return (
		mimeType === "text/plain" ||
		document.file_name?.toLowerCase().endsWith(".txt") === true
	);
}

type DocumentKind = "pdf" | "text";

export function documentKind(document?: TelegramDocument): DocumentKind | null {
	if (isPdfDocument(document)) return "pdf";
	if (isTextDocument(document)) return "text";
	return null;
}
