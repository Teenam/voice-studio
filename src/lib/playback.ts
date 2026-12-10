// Coordinates take playback with mic capture and Safari's AudioSession API.
// On iOS, while a getUserMedia mic stream is active the system audio session stays in
// "play-and-record" (call volume / earpiece). Stopping the mic cleanly and switching
// navigator.audioSession.type to "playback" routes take playback to the main speaker
// and media volume bar, then restores "auto" once playback pauses or finishes.

export type AudioSessionType = "auto" | "playback" | "transient" | "transient-solo" | "ambient" | "play-and-record"

export interface AudioSessionLike {
  type: AudioSessionType
}

export interface NavigatorWithAudioSession {
  audioSession?: AudioSessionLike
}

export interface PlayableAudio {
  muted: boolean
  volume: number
  pause(): void
}

export interface PlaybackControllerDeps {
  isMicOn: () => boolean
  stopMic: () => Promise<void> | void
  onMicStoppedForPlayback?: () => void
  nav?: NavigatorWithAudioSession
}

export function setAudioSessionType(
  type: AudioSessionType,
  nav: NavigatorWithAudioSession | undefined = typeof navigator !== "undefined" ? (navigator as NavigatorWithAudioSession) : undefined,
): boolean {
  const session = nav?.audioSession
  if (!session) return false
  try {
    session.type = type
    return true
  } catch {
    return false
  }
}

export class PlaybackController {
  private active = new Set<PlayableAudio>()

  constructor(private deps: PlaybackControllerDeps) {}

  get playingCount(): number {
    return this.active.size
  }

  async handlePlay(el: PlayableAudio): Promise<void> {
    for (const other of this.active) {
      if (other !== el) {
        this.active.delete(other)
        try {
          other.pause()
        } catch {
          // Ignore pause errors on detached elements.
        }
      }
    }
    el.muted = false
    el.volume = 1
    this.active.add(el)

    let stopPromise: Promise<void> | void
    if (this.deps.isMicOn()) {
      stopPromise = this.deps.stopMic()
      this.deps.onMicStoppedForPlayback?.()
    }
    setAudioSessionType("playback", this.deps.nav)
    if (stopPromise) {
      await stopPromise
      if (this.active.has(el)) {
        setAudioSessionType("playback", this.deps.nav)
      }
    }
  }

  handleStop(el: PlayableAudio): void {
    if (!this.active.delete(el)) return
    if (this.active.size === 0) {
      setAudioSessionType("auto", this.deps.nav)
    }
  }

  stopAll(): void {
    for (const el of this.active) {
      try {
        el.pause()
      } catch {
        // Ignore pause errors on detached elements.
      }
    }
    this.active.clear()
    setAudioSessionType("auto", this.deps.nav)
  }
}
