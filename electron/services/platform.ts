import type { DownloadPlatform } from '../types.js'

const YOUTUBE_PATTERNS = [
  /(^|\.)youtube\.com$/i,
  /(^|\.)youtu\.be$/i,
]

const TIKTOK_PATTERNS = [/(^|\.)tiktok\.com$/i]

const FACEBOOK_PATTERNS = [
  /(^|\.)facebook\.com$/i,
  /(^|\.)fb\.watch$/i,
]

const INSTAGRAM_PATTERNS = [
  /(^|\.)instagram\.com$/i,
  /(^|\.)instagr\.am$/i,
]

// Other sites verified to work with the bundled yt-dlp without per-site tuning.
// Keep in sync with GENERIC_HOST_MATCHERS in src/lib/url-import.ts.
const GENERIC_PATTERNS = [
  /(^|\.)x\.com$/i,
  /(^|\.)twitter\.com$/i,
  /(^|\.)dailymotion\.com$/i,
  /(^|\.)dai\.ly$/i,
  /(^|\.)bilibili\.com$/i,
  /(^|\.)b23\.tv$/i,
  /(^|\.)twitch\.tv$/i,
  /(^|\.)soundcloud\.com$/i,
  /(^|\.)streamable\.com$/i,
  /(^|\.)archive\.org$/i,
  /(^|\.)vimeo\.com$/i,
  // Pinterest uses country domains (pinterest.co.uk, pinterest.fr, ...).
  /(^|\.)pinterest\.[a-z]{2,3}(\.[a-z]{2})?$/i,
  /(^|\.)pin\.it$/i,
]

function matchesHost(hostname: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(hostname))
}

export function detectPlatform(url: string): DownloadPlatform | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }

  const host = parsed.hostname.toLowerCase()

  if (matchesHost(host, YOUTUBE_PATTERNS)) {
    return 'youtube'
  }

  if (matchesHost(host, TIKTOK_PATTERNS)) {
    return 'tiktok'
  }

  if (matchesHost(host, FACEBOOK_PATTERNS)) {
    return 'facebook'
  }

  if (matchesHost(host, INSTAGRAM_PATTERNS)) {
    return 'instagram'
  }

  if (matchesHost(host, GENERIC_PATTERNS)) {
    return 'generic'
  }

  return null
}
