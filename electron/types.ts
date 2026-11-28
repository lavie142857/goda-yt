// 'generic' = another yt-dlp-supported site on the tested allow-list (see
// platform.ts). It gets conservative defaults instead of per-site tuning.
export type DownloadPlatform = 'youtube' | 'tiktok' | 'facebook' | 'instagram' | 'generic'

export type DownloadPreset =
  | 'smart1080'
  | 'best'
  | 'audioMp3'
  | 'audioM4a'
  // A still image (e.g. a Pinterest photo pin), saved as-is without yt-dlp.
  | 'image'

export type QualityOption = string

export type OutputFormat = 'mp4' | 'webm' | 'mkv' | 'avi' | 'mov'

export type YtDlpAutoUpdateMode = 'weekly' | 'on-start'

export type AppLanguage = 'vi' | 'en'

// Which encoder to use when re-encoding >1080p video to H.264. 'auto' picks the
// GPU (NVENC/QSV/AMF) when available and falls back to the CPU (libx264).
export type RecodeEncoder = 'auto' | 'gpu' | 'cpu'

export type AuthMode = 'public' | 'auto' | 'cookies'

export type CookiesBrowser = 'none' | 'chrome' | 'edge' | 'firefox' | 'brave'

export interface UpdateStatus {
  state: 'downloading' | 'ready' | 'error'
  version?: string
  percent?: number
}

export interface NetworkStatus {
  ok: boolean
  latencyMs: number
}

export type ErrorCategory = 'permanent' | 'temporary' | 'system'

export type DownloadStatus =
  | 'pending'
  | 'active'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface VideoQualityOption {
  id: string
  label: string
  height: number | null
  ext: string | null
  selector: string | null
}

export interface DownloadRequest {
  url: string
  title?: string | null
  thumbnail?: string | null
  preset: DownloadPreset
  quality?: QualityOption
  format?: OutputFormat
  outputDir?: string
  variantId?: string | null
  variantSelector?: string | null
  duration?: number | null
  // Optional clip range (HH:MM:SS or MM:SS). When set, only this section is
  // downloaded via yt-dlp --download-sections.
  trimStart?: string | null
  trimEnd?: string | null
  imageUrl?: string | null
}

export interface DownloadProgress {
  percent: number
  speed: string
  eta: string
  stage: string
}

export interface DownloadTask {
  id: string
  platform: DownloadPlatform
  queueIndex: number
  request: DownloadRequest
  status: DownloadStatus
  retryCount: number
  error?: string
  outputFile?: string
  reused?: boolean
  actualQuality?: string
  actualWidth?: number
  actualHeight?: number
  actualDuration?: number
  actualHasAudio?: boolean
  actualVideoCodec?: string
  qualityFallbackUsed?: boolean
  validationWarning?: 'unverified' | 'duration-mismatch' | 'missing-audio'
  createdAt: number
  updatedAt: number
  progress: DownloadProgress
}

export interface AppSettings {
  maxConcurrent: number
  maxRetries: number
  outputDir: string
  defaultFormat: OutputFormat
  showSettingsPanel: boolean
  autoUpdateYtDlp: boolean
  ytDlpAutoUpdateMode: YtDlpAutoUpdateMode
  lastYtDlpAutoUpdateAt: number | null
  language: AppLanguage
  telemetryEnabled: boolean
  telemetryInstallId: string
  telemetrySent: boolean
  authMode: AuthMode
  cookiesBrowser: CookiesBrowser
  userName: string
  userEmail: string
  lastVersion: string
  forceH264: boolean
  recodeEncoder: RecodeEncoder
  embedMetadata: boolean
  reuseDownloadedFiles: boolean
}

export interface QueueControlState {
  paused: boolean
}

export interface DownloadURLWithPreset {
  url: string
  title?: string | null
  thumbnail?: string | null
  preset: DownloadPreset
  quality?: QualityOption
  format?: OutputFormat
  variantId?: string | null
  variantSelector?: string | null
  duration?: number | null
  trimStart?: string | null
  trimEnd?: string | null
  imageUrl?: string | null
}

export interface VideoMetadata {
  url: string
  title: string | null
  duration: number | null
  thumbnail: string | null
  platform: DownloadPlatform | null
  availableQualities: VideoQualityOption[]
  probeLimited?: boolean
  // The source has no video stream at all (e.g. SoundCloud): audio presets only.
  audioOnly?: boolean
  // Set when the link is a still image rather than a video: its direct URL.
  imageUrl?: string
  error?: VideoError
  warning?: VideoWarning
}

export interface StartDownloadInput {
  downloads: DownloadURLWithPreset[]
}

export interface DownloadResult {
  accepted: DownloadTask[]
  rejected: Array<{ url: string; reason: string }>
}

export interface YtDlpProbe {
  available: boolean
  version: string | null
  executable: string
  error?: string
}

export interface YtDlpUpdateResult {
  ok: boolean
  version: string | null
  executable: string
  message: string
}

export interface DiagnosticsCheck {
  ok: boolean
  message: string
}

export interface DiagnosticsReport {
  generatedAt: number
  ytDlp: DiagnosticsCheck & { version: string | null }
  ffmpeg: DiagnosticsCheck
  node: DiagnosticsCheck
  network: DiagnosticsCheck
}

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error'

export interface SystemNotification {
  id: string
  level: NotificationLevel
  source: 'download' | 'system' | 'diagnostics' | 'yt-dlp'
  message: string
  timestamp: number
}

export interface VideoError {
  message: string
  category: ErrorCategory
}

export interface VideoWarning {
  message: string
}
