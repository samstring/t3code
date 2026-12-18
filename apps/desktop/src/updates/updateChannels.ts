// Preview builds share nightly branding but ship without an update feed.
const PRERELEASE_VERSION_PATTERN = /^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/;
const CUSTOM_VERSION_PATTERN = /^[^-+]+-custom\.\d+$/;

export function isNightlyDesktopVersion(version: string): boolean {
  return PRERELEASE_VERSION_PATTERN.test(version);
}

export function isCustomDesktopVersion(version: string): boolean {
  return CUSTOM_VERSION_PATTERN.test(version);
}
