export interface SttProvider {
	readonly name: string;
	accepts?(mimeType: string, size: number): boolean;
	transcribe(filePath: string, mimeType?: string): Promise<string>;
}
