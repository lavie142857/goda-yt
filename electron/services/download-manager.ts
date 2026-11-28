import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { detectPlatform } from './platform.js'
import { HistoryStore } from './history-store.js'
import { probeMediaFile } from './media-probe.js'
import type { MediaProbeResult } from './media-probe.js'
import { isH264Codec, recodeMediaToH264 } from './h264-recoder.js'
import { SettingsStore } from './settings-store.js'
import { canonicalizeVideoKey } from './video-key.js'
import { YtDlpDownloadError, YtDlpService } from './yt-dlp-service.js'
import type { DownloadRequest, DownloadResult, DownloadTask, QueueControlState } from '../types.js'

export class DownloadManager {
  private readonly tasks = new Map<string, DownloadTask>()

  private readonly activeControllers = new Map<string, AbortController>()

  private readonly pausedTaskIds = new Set<string>()

  private readonly retryNotBefore = new Map<string, number>()

  private paused = false

  private emitTimer: ReturnType<typeof setTimeout> | null = null

  private emitPending = false

  private static readonly EMIT_THROTTLE_MS = 250

  private static readonly MAX_TERMINAL_TASKS = 200

  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly ytDlpService: YtDlpService,
    private readonly historyStore: HistoryStore,
    private readonly onQueueChanged: (tasks: DownloadTask[]) => void,
    private readonly inspectMedia: typeof probeMediaFile = probeMediaFile,
    private readonly ensureH264: typeof recodeMediaToH264 = recodeMediaToH264,
  ) {}

  // History key: same video + same preset/quality/format -> same produced file.
  // Only YouTube exposes a real quality ladder; on TikTok/Facebook/Instagram the
  // quality label is unstable across probes (e.g. "Auto" vs "1080p" for the very
  // same file), so we ignore it there and key by video + preset + format only.
  private reuseKey(request: DownloadRequest): string {
    const videoKey = canonicalizeVideoKey(request.url)
    const platform = detectPlatform(request.url)
    const quality = platform === 'youtube' || platform === 'generic' ? (request.quality ?? '') : ''
    const format = request.format ?? ''

    // Editor mode guarantees H.264 for every MP4 resolution. Keep its cache
    // separate from native-codec MP4 downloads so toggling the setting can never
    // reuse a VP9/AV1 file that only happens to have an .mp4 extension.
    const requestedFormat = request.format ?? this.settingsStore.get().defaultFormat
    const codecTag =
      requestedFormat === 'mp4' && !this.isAudioOnly(request)
        ? (this.settingsStore.get().forceH264 ? '|h264' : '|native')
        : ''

    // Only append the trim segment when trimming, so full-video downloads keep the
    // exact same key as before (existing reuse history stays valid).
    const trim = this.trimKey(request)
    return `${videoKey}|${request.preset}|${quality}|${format}${codecTag}${trim ? `|${trim}` : ''}`
  }

  private queueKey(request: DownloadRequest): string {
    const videoKey = canonicalizeVideoKey(request.url)
    const platform = detectPlatform(request.url)
    const quality = platform === 'youtube' || platform === 'generic' ? (request.quality ?? '') : ''
    const variantSelector = platform === 'youtube' ? (request.variantSelector ?? '') : ''

    return [
      videoKey,
      request.preset,
      quality,
      request.format ?? '',
      variantSelector,
      this.trimKey(request),
    ].join('|')
  }

  // A trimmed clip is a different file from the full video (and from a different
  // clip of the same video), so the trim range is part of both the reuse and the
  // dedup identity — otherwise a clip could reuse/collide with the wrong file.
  private trimKey(request: DownloadRequest): string {
    const start = request.trimStart?.trim() ?? ''
    const end = request.trimEnd?.trim() ?? ''
    return start || end ? `${start}-${end}` : ''
  }

  // If this exact (video, quality) was downloaded before and the file still
  // exists, copy it into the current output folder instead of re-downloading.
  // Returns true when the file was reused. Honors the abort signal (a cancel/pause
  // during the copy throws DOWNLOAD_ABORTED, handled like any aborted download).
  // Any unexpected failure returns false so we fall back to a normal download
  // rather than leaving the task stuck.
  private async tryReuseExisting(task: DownloadTask, signal: AbortSignal): Promise<boolean> {
    if (!this.settingsStore.get().reuseDownloadedFiles) {
      return false
    }

    try {
      const key = this.reuseKey(task.request)
      const entry = this.historyStore.find(key)
      if (!entry) {
        return false
      }

      // Old file is gone (deleted/moved): drop the stale entry and download fresh.
      if (!existsSync(entry.outputFile)) {
        this.historyStore.remove(key)
        return false
      }

      const probe = await this.inspectMedia(entry.outputFile)
      const requestedHeight = this.resolveRequestedHeight(task.request.quality)
      if (
        !probe
        || !this.hasRequiredStreams(task.request, probe)
        || !this.hasAcceptableDuration(task.request, probe.duration)
        || (this.shouldEnsureH264(task.request) && !isH264Codec(probe.videoCodec))
        || (
          task.platform === 'youtube'
          && requestedHeight
          && probe.qualityHeight !== requestedHeight
        )
      ) {
        // Reject damaged/unverifiable cache entries and old lower-quality files
        // written under an exact YouTube quality key.
        this.historyStore.remove(key)
        return false
      }

      if (signal.aborted) {
        throw new Error('DOWNLOAD_ABORTED')
      }

      const targetDir = task.request.outputDir?.trim() || this.settingsStore.get().outputDir
      const targetPath = path.join(targetDir, path.basename(entry.outputFile))

      if (entry.outputFile !== targetPath && existsSync(targetPath)) {
        // A same-named file is only our earlier copy if the size matches;
        // anything else is unrelated, so download normally instead.
        if ((await stat(targetPath)).size !== (await stat(entry.outputFile)).size) {
          return false
        }
      } else if (entry.outputFile !== targetPath) {
        await mkdir(targetDir, { recursive: true })
        // Copy under a .part name (ignored by output-name checks) and rename, so
        // a failed copy never leaves a truncated file under the real name.
        const temporary = `${targetPath}.${randomUUID()}.part`
        try {
          await copyFile(entry.outputFile, temporary)
          await rename(temporary, targetPath)
        } catch (error) {
          await unlink(temporary).catch(() => undefined)
          throw error
        }
      }

      // The copy can't be interrupted mid-flight, so re-check after it finishes.
      if (signal.aborted) {
        throw new Error('DOWNLOAD_ABORTED')
      }

      task.outputFile = existsSync(targetPath) ? targetPath : entry.outputFile
      this.applyActualProbe(task, probe)
      task.reused = true
      task.status = 'completed'
      task.progress = { percent: 100, speed: '-', eta: '00:00', stage: 'sao-chep' }
      task.updatedAt = Date.now()
      this.historyStore.record(key, task.outputFile)
      return true
    } catch (error) {
      if ((error as Error).message === 'DOWNLOAD_ABORTED') {
        throw error // let runTask treat it as a cancel/pause
      }
      return false // copy/lookup failed -> fall back to a normal download
    }
  }

  getQueue(): DownloadTask[] {
    return [...this.tasks.values()].sort((a, b) => {
      if (a.queueIndex !== b.queueIndex) {
        return a.queueIndex - b.queueIndex
      }

      return a.createdAt - b.createdAt
    })
  }

  getControlState(): QueueControlState {
    return { paused: this.paused }
  }

  pause(): QueueControlState {
    this.paused = true

    // Stop running downloads now; they revert to pending and resume from the
    // partial .part files when the queue is resumed.
    for (const [id, controller] of this.activeControllers) {
      this.pausedTaskIds.add(id)
      controller.abort()
    }

    return this.getControlState()
  }

  resume(): QueueControlState {
    this.paused = false
    this.schedule()
    return this.getControlState()
  }

  reorder(sourceId: string, targetId: string): boolean {
    if (sourceId === targetId) {
      return true
    }

    const queue = this.getQueue()
    const sourceIndex = queue.findIndex((task) => task.id === sourceId)
    const targetIndex = queue.findIndex((task) => task.id === targetId)

    if (sourceIndex < 0 || targetIndex < 0) {
      return false
    }

    const [moved] = queue.splice(sourceIndex, 1)
    queue.splice(targetIndex, 0, moved)

    queue.forEach((task, index) => {
      task.queueIndex = index
      task.updatedAt = Date.now()
    })

    this.emitQueueImmediate()
    this.schedule()
    return true
  }

  enqueueMany(downloads: DownloadRequest[]): DownloadResult {
    const accepted: DownloadTask[] = []
    const rejected: Array<{ url: string; reason: string }> = []
    const knownItems = new Set(
      [...this.tasks.values()]
        .filter((task) => task.status === 'pending' || task.status === 'active')
        .map((task) => this.queueKey(task.request))
        .filter(Boolean) as string[],
    )

    for (const item of downloads) {
      const url = item.url.trim()
      if (!url) {
        continue
      }

      const itemKey = this.queueKey({ ...item, url })
      if (itemKey && knownItems.has(itemKey)) {
        rejected.push({
          url,
          reason: 'Bien the tai nay da ton tai trong queue.',
        })
        continue
      }

      const platform = detectPlatform(url)
      if (!platform) {
        rejected.push({
          url,
          reason: 'Link khong thuoc trang duoc ho tro.',
        })
        continue
      }

      if (this.hasInvalidTrim(item)) {
        rejected.push({
          url,
          reason: 'Khoang cat khong hop le (sai dinh dang hoac bat dau khong nho hon ket thuc).',
        })
        continue
      }

      const now = Date.now()
      const task: DownloadTask = {
        id: randomUUID(),
        platform,
        queueIndex: this.nextQueueIndex(),
        request: {
          url,
          title: item.title,
          thumbnail: item.thumbnail,
          preset: item.preset,
          quality: item.quality,
          format: item.format,
          variantId: item.variantId,
          variantSelector: item.variantSelector,
          outputDir: item.outputDir,
          duration: item.duration,
          trimStart: item.trimStart,
          trimEnd: item.trimEnd,
          imageUrl: item.imageUrl,
        },
        status: 'pending',
        retryCount: 0,
        createdAt: now,
        updatedAt: now,
        progress: {
          percent: 0,
          speed: '-',
          eta: '--:--',
          stage: 'cho-xep-hang',
        },
      }

      this.tasks.set(task.id, task)
      accepted.push(task)
      if (itemKey) {
        knownItems.add(itemKey)
      }
    }

    this.emitQueueImmediate()
    this.schedule()

    return { accepted, rejected }
  }

  cancel(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task) {
      return false
    }

    // A cancel overrides an earlier pause of the same task.
    this.pausedTaskIds.delete(id)
    const activeController = this.activeControllers.get(id)
    if (activeController) {
      activeController.abort()
    }

    if (task.status === 'pending') {
      this.retryNotBefore.delete(id)
      task.status = 'cancelled'
      task.updatedAt = Date.now()
      task.progress.stage = 'da-huy'
      this.emitQueueImmediate()
    }

    return true
  }

  retry(id: string): boolean {
    const task = this.tasks.get(id)
    if (!task || task.status !== 'failed') {
      return false
    }

    const taskKey = this.queueKey(task.request)
    const hasActiveDuplicate = [...this.tasks.values()].some(
      (item) =>
        item.id !== id
        && (item.status === 'pending' || item.status === 'active')
        && this.queueKey(item.request) === taskKey,
    )
    if (hasActiveDuplicate) {
      return false
    }

    task.status = 'pending'
    this.retryNotBefore.delete(id)
    task.retryCount = 0
    task.error = undefined
    task.outputFile = undefined
    task.reused = false
    task.actualQuality = undefined
    task.actualWidth = undefined
    task.actualHeight = undefined
    task.actualDuration = undefined
    task.actualHasAudio = undefined
    task.actualVideoCodec = undefined
    task.qualityFallbackUsed = false
    task.validationWarning = undefined
    task.queueIndex = this.nextQueueIndex()
    task.progress = {
      percent: 0,
      speed: '-',
      eta: '--:--',
      stage: 'cho-xep-hang',
    }
    task.updatedAt = Date.now()

    this.emitQueueImmediate()
    this.schedule()
    return true
  }

  clearCompleted(): boolean {
    let removed = false
    for (const [id, task] of this.tasks) {
      if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
        this.tasks.delete(id)
        this.retryNotBefore.delete(id)
        removed = true
      }
    }

    if (removed) {
      this.emitQueueImmediate()
    }

    return removed
  }

  private schedule(): void {
    if (this.paused) {
      return
    }

    const settings = this.settingsStore.get()

    while (this.activeControllers.size < settings.maxConcurrent) {
      const now = Date.now()
      const nextTask = this.getQueue().find(
        (task) => task.status === 'pending' && (this.retryNotBefore.get(task.id) ?? 0) <= now,
      )

      if (!nextTask) {
        return
      }

      this.runTask(nextTask).catch(() => {
        // Errors are reflected in task state and queue event.
      })
    }
  }

  private async runTask(task: DownloadTask): Promise<void> {
    // Mark active synchronously so the scheduler won't re-pick this task while
    // the (async) reuse check runs. Clear any error from a previous attempt so a
    // task that later completes (e.g. succeeds on retry) doesn't keep showing it.
    task.status = 'active'
    this.retryNotBefore.delete(task.id)
    task.error = undefined
    task.updatedAt = Date.now()
    task.progress.stage = 'dang-ket-noi'
    task.progress.speed = '-'
    task.progress.eta = '--:--'

    // Reserve the concurrency slot synchronously (before any await) so the
    // scheduler's maxConcurrent check stays correct while the async reuse check runs.
    const controller = new AbortController()
    this.activeControllers.set(task.id, controller)
    this.emitQueueImmediate()

    try {
      // Reuse a previously-downloaded file if possible (handled inside the try so
      // the finally always frees the slot and the catch handles a cancel/pause).
      if (task.request.preset === 'image') {
        task.outputFile = await this.downloadImage(task.request, controller.signal)
        task.status = 'completed'
        task.progress = { percent: 100, speed: '-', eta: '00:00', stage: 'hoan-tat' }
        task.updatedAt = Date.now()
        return
      }

      if (await this.tryReuseExisting(task, controller.signal)) {
        return
      }

      await this.ytDlpService.download(task.request, {
        settings: this.settingsStore.get(),
        signal: controller.signal,
        onProgress: (patch: {
          percent?: number
          speed?: string
          eta?: string
          stage?: string
        }) => {
          const nextStage = patch.stage ?? task.progress.stage
          const startsRecode = nextStage === 'dang-chuyen-ma'
            && task.progress.stage !== 'dang-chuyen-ma'
          const startsFallback = nextStage === 'dang-ha-chat-luong'
            && task.progress.stage !== 'dang-ha-chat-luong'
          const startsSourceRetry = nextStage === 'dang-thu-nguon-khac'
            && task.progress.stage !== 'dang-thu-nguon-khac'
          const requestedPercent = patch.percent ?? task.progress.percent
          // Download retries/fallbacks may restart their raw counter. Keep the UI
          // monotonic except when recode intentionally starts its own real 0-100%.
          const nextPercent = startsRecode || startsFallback || startsSourceRetry
            ? requestedPercent
            : Math.max(task.progress.percent, requestedPercent)

          task.progress = {
            ...task.progress,
            ...patch,
            percent: nextPercent,
            speed: patch.speed ?? task.progress.speed,
            eta: patch.eta ?? task.progress.eta,
            stage: nextStage,
          }
          task.updatedAt = Date.now()
          this.emitQueue()
        },
        onOutputFile: (outputFile: string, dimensions?: { width: number; height: number }) => {
          task.outputFile = outputFile
          if (dimensions && !this.isAudioOnly(task.request)) {
            task.actualWidth = dimensions.width
            task.actualHeight = Math.min(dimensions.width, dimensions.height)
            task.actualQuality = `${task.actualHeight}p`
          }
          task.updatedAt = Date.now()
          this.emitQueue()
        },
      })

      // A cancel/pause between stages has no child process to kill; honour it here.
      if (controller.signal.aborted) {
        throw new Error('DOWNLOAD_ABORTED')
      }

      if (!task.outputFile) {
        throw new YtDlpDownloadError('Download completed but no output file was found.', true)
      }

      // yt-dlp is done; the file is now inspected (and maybe re-encoded).
      task.progress = { ...task.progress, percent: 100, speed: '-', eta: '--:--', stage: 'dang-kiem-tra' }
      task.updatedAt = Date.now()
      this.emitQueue()

      let probe = await this.inspectMedia(task.outputFile)
      if (controller.signal.aborted) {
        throw new Error('DOWNLOAD_ABORTED')
      }
      if (this.shouldEnsureH264(task.request) && !isH264Codec(probe?.videoCodec)) {
        try {
          await this.ensureH264(task.outputFile, {
            encoder: this.settingsStore.get().recodeEncoder,
            duration: probe?.duration ?? this.expectedDuration(task.request),
            signal: controller.signal,
            onProgress: (patch) => {
              task.progress = {
                ...task.progress,
                percent: patch.percent ?? task.progress.percent,
                speed: patch.speed ?? task.progress.speed,
                eta: patch.eta ?? task.progress.eta,
                stage: patch.stage,
              }
              task.updatedAt = Date.now()
              this.emitQueue()
            },
          })
        } catch (error) {
          const details = (error as Error).message
          if (details === 'DOWNLOAD_ABORTED') throw error
          // Downloading again cannot fix a failed conversion, so do not retry.
          // Keep only the end of ffmpeg's stderr, minus its progress lines.
          const tail = details
            .split(/\r?\n|\r/)
            .map((line) => line.trim())
            .filter((line) => line && !/^[a-z0-9_]+=/i.test(line))
            .slice(-3)
            .join('\n')
            .slice(-600)
          throw new YtDlpDownloadError(`H.264 conversion failed: ${tail || 'ffmpeg error'}`, true)
        }
        probe = await this.inspectMedia(task.outputFile)
        if (!probe || !isH264Codec(probe.videoCodec)) {
          throw new YtDlpDownloadError('H.264 conversion completed but the output codec could not be verified.', true)
        }
      }
      const cacheable = this.validateDownloadedOutput(task, probe)
      this.applyActualProbe(task, probe)
      task.outputFile = await this.relabelOutputFile(task)

      task.status = 'completed'
      task.progress.stage = 'hoan-tat'
      task.progress.percent = 100
      task.updatedAt = Date.now()

      if (cacheable) {
        const historyRequest = task.actualQuality
          && this.resolveRequestedHeight(task.request.quality) !== task.actualHeight
          ? { ...task.request, quality: task.actualQuality, variantSelector: null }
          : task.request
        this.historyStore.record(this.reuseKey(historyRequest), task.outputFile)
      }
    } catch (error) {
      const isAborted = (error as Error).message === 'DOWNLOAD_ABORTED'
      if (isAborted) {
        if (this.pausedTaskIds.has(task.id)) {
          this.pausedTaskIds.delete(task.id)
          task.status = 'pending'
          task.progress.stage = 'tam-dung'
          task.updatedAt = Date.now()
        } else {
          task.status = 'cancelled'
          task.progress.stage = 'da-huy'
          task.updatedAt = Date.now()
        }
      } else {
        const currentSettings = this.settingsStore.get()
        const normalizedError = error as Error
        const isPermanent = normalizedError instanceof YtDlpDownloadError && normalizedError.permanent

        if (!isPermanent && task.retryCount < currentSettings.maxRetries) {
          task.retryCount += 1
          task.status = 'pending'
          task.progress.stage = `thu-lai-${task.retryCount}`
          // The next attempt reports its own progress (a resumed .part included);
          // keeping the failed attempt's percent froze the bar until it was passed.
          task.progress.percent = 0
          task.error = normalizedError.message
          task.updatedAt = Date.now()

          const backoffMs = Math.min(30000, 4000 * 2 ** (task.retryCount - 1))
          const retryAt = Date.now() + backoffMs
          this.retryNotBefore.set(task.id, retryAt)
          this.emitQueue()
          setTimeout(() => {
            if (this.retryNotBefore.get(task.id) === retryAt) {
              this.retryNotBefore.delete(task.id)
              this.schedule()
            }
          }, backoffMs)
          return
        }

        task.status = 'failed'
        task.error = normalizedError.message
        task.progress.stage = 'that-bai'
        task.updatedAt = Date.now()
        console.error('[DownloadManager] task failed', {
          id: task.id,
          platform: task.platform,
          title: task.request.title ?? null,
          url: task.request.url,
          error: normalizedError.message,
        })
      }
    } finally {
      this.activeControllers.delete(task.id)
      // A pause that landed as the run was already finishing must not linger.
      this.pausedTaskIds.delete(task.id)
      this.emitQueueImmediate()
      this.schedule()
    }
  }

  // A still image is one small HTTPS file, so it is fetched directly instead of
  // going through yt-dlp (which only handles video/audio) and media probing.
  private async downloadImage(request: DownloadRequest, signal: AbortSignal): Promise<string> {
    const source = request.imageUrl?.trim()
    if (!source || !/^https:\/\//i.test(source)) {
      throw new YtDlpDownloadError('Image link is missing.', true)
    }

    let data: Buffer
    let contentType: string
    try {
      const response = await fetch(source, { signal })
      contentType = response.headers.get('content-type') ?? ''
      if (!response.ok || !contentType.startsWith('image/')) {
        // 4xx will not change on retry; anything else may be a network blip.
        throw new YtDlpDownloadError(
          `Image download failed (HTTP ${response.status}).`,
          response.ok || (response.status >= 400 && response.status < 500),
        )
      }
      data = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (signal.aborted) throw new Error('DOWNLOAD_ABORTED')
      throw error
    }

    const subtype = contentType.slice('image/'.length).split(/[;+]/)[0].trim().toLowerCase()
    const extension = subtype === 'jpeg' ? 'jpg' : /^[a-z0-9]{2,5}$/.test(subtype) ? subtype : 'jpg'
    const stem = (request.title ?? '')
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
      .replace(/[. ]+$/, '') || 'image'

    const targetDir = request.outputDir?.trim() || this.settingsStore.get().outputDir
    await mkdir(targetDir, { recursive: true })
    let targetPath = path.join(targetDir, `${stem}.${extension}`)
    for (let suffix = 2; existsSync(targetPath); suffix++) {
      targetPath = path.join(targetDir, `${stem} (${suffix}).${extension}`)
    }

    const temporary = `${targetPath}.${randomUUID()}.part`
    try {
      await writeFile(temporary, data)
      await rename(temporary, targetPath)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
    return targetPath
  }

  private resolveRequestedHeight(quality: string | undefined): number | null {
    const match = quality?.match(/(\d{3,4})/)
    return match ? Number(match[1]) : null
  }

  private isAudioOnly(request: DownloadRequest): boolean {
    return request.preset === 'audioMp3' || request.preset === 'audioM4a'
  }

  private shouldEnsureH264(request: DownloadRequest): boolean {
    const settings = this.settingsStore.get()
    const format = request.format ?? settings.defaultFormat
    return settings.forceH264 && format === 'mp4' && !this.isAudioOnly(request)
  }

  private applyActualProbe(
    task: DownloadTask,
    probe: MediaProbeResult | null,
  ): void {
    if (!probe) return
    // An audio file's "video" stream is only its embedded cover art.
    const audioOnly = this.isAudioOnly(task.request)
    if (probe.width && !audioOnly) task.actualWidth = probe.width
    task.actualVideoCodec = audioOnly ? undefined : probe.videoCodec ?? undefined
    if (probe.qualityHeight && !audioOnly) {
      task.actualHeight = probe.qualityHeight
      task.actualQuality = `${probe.qualityHeight}p`
      const requestedHeight = this.resolveRequestedHeight(task.request.quality)
      task.qualityFallbackUsed = Boolean(requestedHeight && probe.qualityHeight < requestedHeight)
    }
    if (probe.duration !== null) task.actualDuration = probe.duration
    task.actualHasAudio = probe.hasAudio
  }

  private validateDownloadedOutput(task: DownloadTask, probe: MediaProbeResult | null): boolean {
    if (!probe) {
      task.validationWarning = 'unverified'
      return false
    }
    if (!this.hasRequiredStreams(task.request, probe)) {
      const missing = this.isAudioOnly(task.request) ? 'audio' : 'video'
      throw new YtDlpDownloadError(`Downloaded file does not contain a ${missing} stream.`, true)
    }
    if (!this.isAudioOnly(task.request) && !probe.hasAudio) {
      task.validationWarning = 'missing-audio'
      return false
    }
    if (!this.hasAcceptableDuration(task.request, probe.duration)) {
      task.validationWarning = 'duration-mismatch'
      return false
    }
    task.validationWarning = undefined
    return true
  }

  private hasRequiredStreams(request: DownloadRequest, probe: MediaProbeResult): boolean {
    return this.isAudioOnly(request) ? probe.hasAudio : probe.hasVideo
  }

  private hasAcceptableDuration(request: DownloadRequest, actualDuration: number | null): boolean {
    const expected = this.expectedDuration(request)
    if (!expected || actualDuration === null) return true
    const tolerance = Math.max(4, expected * 0.1)
    return Math.abs(actualDuration - expected) <= tolerance
  }

  private expectedDuration(request: DownloadRequest): number | null {
    const full = typeof request.duration === 'number' && request.duration > 0 ? request.duration : null
    if (!request.trimStart?.trim() && !request.trimEnd?.trim()) return full

    const start = this.parseTimestamp(request.trimStart) ?? 0
    const end = this.parseTimestamp(request.trimEnd) ?? full
    if (end === null || end <= start) return null
    return end - start
  }

  private parseTimestamp(value?: string | null): number | null {
    const trimmed = value?.trim()
    if (!trimmed) return null
    const parts = trimmed.split(':').map((part) => (part.trim() ? Number(part) : NaN))
    if (parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) return null
    return parts.reduce((total, part) => total * 60 + part, 0)
  }

  // Same rule as YtDlpService.buildDownloadSection, which silently drops a range
  // it cannot use and downloads the whole video under a "[cut ...]" name.
  private hasInvalidTrim(request: DownloadRequest): boolean {
    const start = request.trimStart?.trim()
    const end = request.trimEnd?.trim()
    const startSec = start ? this.parseTimestamp(start) : 0
    const endSec = end ? this.parseTimestamp(end) : null
    if ((start && startSec === null) || (end && endSec === null)) return true
    return startSec !== null && endSec !== null && startSec >= endSec
  }

  private async relabelOutputFile(task: DownloadTask): Promise<string> {
    const outputFile = task.outputFile
    const requestedHeight = this.resolveRequestedHeight(task.request.quality)
    const actualHeight = task.actualHeight
    if (!outputFile || !requestedHeight || !actualHeight || requestedHeight === actualHeight) {
      return outputFile ?? ''
    }

    const parsed = path.parse(outputFile)
    const requestedTag = new RegExp(`\\[\\s*${requestedHeight}p\\s*\\]`, 'i')
    if (!requestedTag.test(parsed.name)) return outputFile

    const nextName = parsed.name.replace(requestedTag, `[${actualHeight}p]`)
    let nextPath = path.join(parsed.dir, `${nextName}${parsed.ext}`)
    if (nextPath === outputFile) return outputFile

    for (let suffix = 1; existsSync(nextPath); suffix++) {
      nextPath = path.join(parsed.dir, `${nextName} (${suffix})${parsed.ext}`)
    }

    try {
      await rename(outputFile, nextPath)
      return nextPath
    } catch {
      return outputFile
    }
  }

  private emitQueue(): void {
    this.emitPending = true

    if (this.emitTimer) {
      return
    }

    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      if (this.emitPending) {
        this.emitPending = false
        this.pruneTerminalTasks()
        this.onQueueChanged(this.getQueue())
      }
    }, DownloadManager.EMIT_THROTTLE_MS)
  }

  private emitQueueImmediate(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    this.emitPending = false
    this.pruneTerminalTasks()
    this.onQueueChanged(this.getQueue())
  }

  private pruneTerminalTasks(): void {
    const terminalTasks: DownloadTask[] = []
    for (const task of this.tasks.values()) {
      if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
        terminalTasks.push(task)
      }
    }

    if (terminalTasks.length <= DownloadManager.MAX_TERMINAL_TASKS) {
      return
    }

    terminalTasks.sort((a, b) => a.updatedAt - b.updatedAt)
    const toRemove = terminalTasks.length - DownloadManager.MAX_TERMINAL_TASKS
    for (let i = 0; i < toRemove; i++) {
      this.tasks.delete(terminalTasks[i].id)
      this.retryNotBefore.delete(terminalTasks[i].id)
    }
  }


  private nextQueueIndex(): number {
    let maxIndex = -1
    for (const task of this.tasks.values()) {
      if (task.queueIndex > maxIndex) {
        maxIndex = task.queueIndex
      }
    }

    return maxIndex + 1
  }
}
