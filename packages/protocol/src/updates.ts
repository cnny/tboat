import { z } from 'zod';
import { compareSemver } from './server-url.js';

export const DEFAULT_UPDATE_MANIFEST_URL =
  'https://updates.tboat.work/manifest.json';

const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: 'URL must use http:// or https://',
  });

export const UpdateTargetSchema = z.enum(['desktop', 'server', 'connector']);
export type UpdateTarget = z.infer<typeof UpdateTargetSchema>;

export const DesktopUpdateInfoSchema = z
  .object({
    latestVersion: z.string().min(1),
    minSupportedVersion: z.string().min(1).optional(),
    releaseNotesUrl: HttpUrlSchema.optional(),
    downloads: z.record(z.string().min(1), HttpUrlSchema).optional(),
    securityAdvisory: z.boolean().optional(),
  })
  .passthrough();
export type DesktopUpdateInfo = z.infer<typeof DesktopUpdateInfoSchema>;

export const ServerUpdateInfoSchema = z
  .object({
    latestVersion: z.string().min(1),
    minClientVersion: z.string().min(1).optional(),
    protocolVersion: z.number().int().positive().optional(),
    releaseNotesUrl: HttpUrlSchema.optional(),
    securityAdvisory: z.boolean().optional(),
  })
  .passthrough();
export type ServerUpdateInfo = z.infer<typeof ServerUpdateInfoSchema>;

export const ConnectorUpdateInfoSchema = z
  .object({
    latestVersion: z.string().min(1),
    releaseNotesUrl: HttpUrlSchema.optional(),
    securityAdvisory: z.boolean().optional(),
  })
  .passthrough();
export type ConnectorUpdateInfo = z.infer<typeof ConnectorUpdateInfoSchema>;

export const UpdateManifestSchema = z
  .object({
    schemaVersion: z.number().int().positive(),
    publishedAt: z.string().min(1),
    desktop: DesktopUpdateInfoSchema,
    server: ServerUpdateInfoSchema,
    connector: ConnectorUpdateInfoSchema.optional(),
  })
  .passthrough();
export type UpdateManifest = z.infer<typeof UpdateManifestSchema>;

export interface EvaluateUpdateAvailabilityOptions {
  /** Optional platform key to select a download URL from `manifest.desktop.downloads` (e.g. `darwin-arm64`, `win32-x64`). */
  platformKey?: string;
}

export interface UpdateAvailabilityResult {
  target: UpdateTarget;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  securityAdvisory: boolean;
  releaseNotesUrl: string | null;
  downloadUrl: string | null;
}

function resolveDesktopDownloadUrl(
  downloads: Record<string, string> | undefined,
  platformKey?: string,
): string | null {
  if (!downloads) return null;
  if (platformKey) {
    return (
      downloads[platformKey] ??
      downloads.default ??
      downloads.universal ??
      null
    );
  }
  if (downloads.default) return downloads.default;
  if (downloads.universal) return downloads.universal;
  const entries = Object.values(downloads);
  return entries.length === 1 ? (entries[0] ?? null) : null;
}

export function evaluateUpdateAvailability(
  target: UpdateTarget,
  currentVersion: string,
  manifest: UpdateManifest,
  options?: EvaluateUpdateAvailabilityOptions,
): UpdateAvailabilityResult {
  const entry = manifest[target];
  if (!entry) {
    return {
      target,
      updateAvailable: false,
      currentVersion,
      latestVersion: null,
      securityAdvisory: false,
      releaseNotesUrl: null,
      downloadUrl: null,
    };
  }

  const updateAvailable = compareSemver(currentVersion, entry.latestVersion) < 0;
  const downloadUrl =
    target === 'desktop'
      ? resolveDesktopDownloadUrl(manifest.desktop.downloads, options?.platformKey)
      : null;

  return {
    target,
    updateAvailable,
    currentVersion,
    latestVersion: entry.latestVersion,
    securityAdvisory: updateAvailable && Boolean(entry.securityAdvisory),
    releaseNotesUrl: entry.releaseNotesUrl ?? null,
    downloadUrl,
  };
}
