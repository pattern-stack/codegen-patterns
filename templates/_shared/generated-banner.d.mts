/** Types of `generated-banner.mjs`, for the CLI, which reads the banner back. */
export declare const GENERATED_BANNER_MARKER: string;
export declare function renderGeneratedBanner(opts?: { source?: string; generator?: string; seam?: string; comment?: string }): string;
export declare function generatedBannerSource(line: string): string | null;
