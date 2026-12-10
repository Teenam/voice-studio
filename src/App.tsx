import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AudioEngine, listInputs } from "./lib/audio-engine"
import { isMobileDevice } from "./lib/device"
import { PlaybackController } from "./lib/playback"
import { Recorder, type AdvanceEvent, type FinishedTake, type PrompterState } from "./lib/recorder"
import { SoundTagger } from "./lib/sound-tagger"
import { BrowserSTT, LocalSTT, type ModelStatus } from "./lib/stt"
import { db, requestPersistence, uid } from "./lib/storage"
import { deriveVersion, newLineId, parseScript, toMarkdown } from "./lib/script"
import { findSoundWords } from "./lib/sound-words"
import { buildExport, canWriteFolders, shareZip, writeToFolder } from "./lib/export"
import { encodeWav } from "./lib/wav"
import { Sync, type SyncStatus } from "./lib/sync"
import { DriveTarget, GitHubTarget } from "./lib/sync-targets"
import { finishGoogleSignIn, GOOGLE_CLIENT_ID, liveToken, startGoogleSignIn } from "./lib/google-auth"
import { Producer, type Fix } from "./lib/producer"
import { finishSignIn } from "./lib/openrouter-auth"
import { defaultSettings, type Project, type ScriptVersion, type Settings as S, type Take } from "./lib/types"
import { Import } from "./ui/Import"
import { Prompter } from "./ui/Prompter"
import { Dock } from "./ui/Dock"
import { Panel, type Tab } from "./ui/Panel"
import { Checklist, Settings } from "./ui/Settings"
import { Icon } from "./ui/Icon"
import { Picker } from "./ui/Picker"

/** Speech models still to fetch on first start, as a "low–high" MB range, or "" if none. */
function modelDownloadMb(s: S, mobile: boolean) {
  const live = s.engine === "local" ? (mobile ? [28, 28] : [60, 155]) : [0, 0] // Moonshine tiny on phone, base on desktop (WebGPU is larger)
  const words = s.wordTimes ? 77 : 0 // Whisper base.en
  if (!live[1] && !words) return ""
  const lo = 4 + live[0] + words // + 4 MB YAMNet sound tags
  const hi = 4 + live[1] + words
  return lo === hi ? `${lo}` : `${lo}–${hi}`
}

const idlePrompter: PrompterState = { phase: "idle", tokenIndex: -1, ghostTokenIndex: -1, restartSeq: 0 }

export default function App() {
  const isMobile = useMemo(() => isMobileDevice(), [])
  const [settings, setSettings] = useState<S>(() => (isMobile ? { ...defaultSettings, wordTimes: false } : defaultSettings))
  const [loaded, setLoaded] = useState(false)
  const [projects, setProjects] = useState<Project[]>([])
  const [project, setProject] = useState<Project | null>(null)
  const [versions, setVersions] = useState<ScriptVersion[]>([])
  const [takes, setTakes] = useState<Take[]>([])
  const [current, setCurrent] = useState(0)
  const [panelOpen, setPanelOpen] = useState(false)
  const [tab, setTab] = useState<Tab>("takes")
  const [prompter, setPrompter] = useState<PrompterState>(idlePrompter)
  const [micOn, setMicOn] = useState(false)
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([])
  const [message, setMessage] = useState("")
  const [showSettings, setShowSettings] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [showNotes, setShowNotes] = useState(false)
  const [modelStatus, setModelStatus] = useState<ModelStatus>({ live: "not loaded", words: "not loaded" })
  const [tagStatus, setTagStatus] = useState("not loaded")
  const [persisted, setPersisted] = useState(false)
  const [toast, setToast] = useState("")
  const [syncStatus, setSyncStatus] = useState<SyncStatus>({ phase: "off", pending: 0, message: "", where: "" })

  const version = useMemo(() => versions.find(v => v.id === project?.currentVersionId) ?? null, [versions, project])

  // Engines live for the whole session.
  const eng = useRef<{ audio: AudioEngine; tagger: SoundTagger; local: LocalSTT; browser: BrowserSTT; rec: Recorder } | null>(null)
  if (!eng.current) {
    const audio = new AudioEngine()
    const tagger = new SoundTagger()
    const local = new LocalSTT({ mobile: isMobile })
    const browser = new BrowserSTT()
    const rec = new Recorder(audio, tagger, local, browser, { silenceSec: 1, soundThreshold: 0.25, engine: "local" })
    eng.current = { audio, tagger, local, browser, rec }
  }
  const E = eng.current
  const sync = useRef<Sync | null>(null)
  if (!sync.current) sync.current = new Sync(db)
  const S = sync.current

  // Latest state for engine callbacks.
  const st = useRef({ settings, project, version, takes, current, micOn })
  st.current = { settings, project, version, takes, current, micOn }

  const loadSecondaryModels = useCallback(() => {
    E.tagger.load()?.then(() => setTagStatus(E.tagger.status))
    setTagStatus(E.tagger.status)
    if (st.current.settings.wordTimes) E.local.load("words")
  }, [E])

  useEffect(() => {
    ;(async () => {
      let s = await db.settings()
      let migrated = false
      if (isMobile) {
        if (!s.phoneWordTimesMigrated) {
          s = { ...s, wordTimes: false, phoneWordTimesMigrated: true }
          migrated = true
        }
        if (s.engine === "browser") {
          s = { ...s, engine: "local" }
          migrated = true
        }
      }
      if (migrated) await db.saveSettings(s)
      try {
        const key = await finishSignIn()
        if (key) {
          s = { ...s, openrouterKey: key }
          await db.saveSettings(s)
          setTimeout(() => flash("Signed in with OpenRouter. This browser has its own key, capped at $5."), 0)
        }
      } catch (e) {
        setTimeout(() => flash("OpenRouter sign-in failed: " + String((e as Error).message)), 0)
      }
      try {
        const g = finishGoogleSignIn()
        if (g) {
          const first = !s.googleConnected
          s = { ...s, googleConnected: true, googleToken: g.token, googleTokenExpires: g.expiresAt }
          await db.saveSettings(s)
          if (first) setTimeout(() => flash("Signed in with Google. Takes now go to My Drive › Voice Studio as you record.", 7000), 0)
        }
      } catch (e) {
        setTimeout(() => flash(String((e as Error).message), 7000), 0)
      }
      // Google tokens last an hour. Renew on open, once per session, so takes keep sending.
      if (s.googleConnected && GOOGLE_CLIENT_ID && !liveToken(s, 10 * 60_000) && navigator.onLine && !sessionStorage.getItem("g-auto")) {
        sessionStorage.setItem("g-auto", "1")
        startGoogleSignIn()
        return
      }
      setSettings(s)
      const ps = (await db.projects()).sort((a, b) => b.createdAt - a.createdAt)
      setProjects(ps)
      if (ps[0]) await openProject(ps[0])
      setPersisted(await requestPersistence())
      setLoaded(true)
    })()
    S.onStatus = setSyncStatus
    const online = () => S.schedule(500)
    window.addEventListener("online", online)
    E.local.onStatus = s => {
      setModelStatus(s)
      if (s.live.startsWith("ready")) loadSecondaryModels()
    }
    E.rec.onPrompterState = setPrompter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    E.rec.opts = {
      silenceSec: settings.silenceSec,
      soundThreshold: settings.soundThreshold,
      engine: settings.engine,
      autoAdvance: settings.autoAdvance,
    }
    if (loaded) db.saveSettings(settings)
  }, [settings, loaded, E])

  useEffect(() => {
    if (micOn && settings.engine === "local") E.local.load("live")
  }, [micOn, settings.engine, E])

  // Where takes go: Drive once signed in with Google, else a GitHub repo if one is set up.
  useEffect(() => {
    if (!loaded) return
    if (settings.googleConnected && GOOGLE_CLIENT_ID) S.setTarget(new DriveTarget(() => liveToken(st.current.settings)))
    else if (settings.githubRepo && settings.githubToken) S.setTarget(new GitHubTarget({ repo: settings.githubRepo, token: settings.githubToken }))
    else S.setTarget(null)
    S.schedule(500)
  }, [settings.googleConnected, settings.githubRepo, settings.githubToken, loaded, S])
  // A renewed Google token: send what waited.
  useEffect(() => {
    if (loaded) S.schedule(500)
  }, [settings.googleToken, loaded, S])
  useEffect(() => {
    if (loaded) S.schedule()
  }, [takes, version, loaded, S])

  useEffect(() => {
    if (version) E.rec.setLineWindow(version.lines, current)
  }, [version, current, E])

  const flash = (m: string, ms = 4000) => {
    setToast(m)
    setTimeout(() => setToast(t => (t === m ? "" : t)), ms)
  }

  async function openProject(p: Project) {
    setProject(p)
    setVersions(await db.versions(p.id))
    setTakes(await db.takes(p.id))
    setCurrent(0)
    setPanelOpen(false)
  }

  const createProject = async (name: string, episode: string, text: string) => {
    const { lines } = parseScript(text)
    const pid = uid("p")
    const v: ScriptVersion = { id: uid("v"), projectId: pid, parentId: null, createdAt: Date.now(), label: "Imported", lines }
    const p: Project = { id: pid, name, episode, currentVersionId: v.id, createdAt: Date.now() }
    await db.saveVersion(v)
    await db.saveProject(p)
    setProjects([p, ...projects])
    setShowImport(false)
    await openProject(p)
  }

  const commitVersion = async (v: ScriptVersion) => {
    await db.saveVersion(v)
    const p = { ...st.current.project!, currentVersionId: v.id }
    await db.saveProject(p)
    setVersions(vs => [...vs, v])
    setProject(p)
    return v
  }

  // ---- Takes ----
  const onAdvance = useCallback((ev: AdvanceEvent) => {
    const { version } = st.current
    if (!version) return
    if (version.lines[ev.toIndex]?.id !== ev.toLineId) return
    st.current.current = ev.toIndex
    setCurrent(ev.toIndex)
  }, [])
  useEffect(() => {
    E.rec.onAdvance = onAdvance
  }, [E, onAdvance])

  const onTake = useCallback(
    (ft: FinishedTake) => {
      const { project, version, takes, current, settings } = st.current
      if (!project || !version) return
      const lineIdx = ft.lineId ? version.lines.findIndex(l => l.id === ft.lineId) : current
      const resolvedIdx = lineIdx >= 0 ? lineIdx : current
      const line = version.lines[resolvedIdx]
      if (!line) return
      const n = takes.filter(t => t.lineId === line.id).length + 1
      const words = ft.liveText ? ft.liveText.split(/\s+/).length : 0
      const take: Take = {
        id: uid("t"),
        projectId: project.id,
        lineId: line.id,
        versionId: version.id,
        lineText: line.text,
        n,
        createdAt: Date.now(),
        sampleRate: ft.sampleRate,
        durationSec: ft.durationSec,
        transcript: ft.liveText,
        words: [],
        wordSource: "none",
        sounds: ft.sounds,
        soundWords: [],
        meter: ft.meter,
        wpm: ft.voicedSec > 0.5 && words ? Math.round((words / ft.voicedSec) * 60) : null,
        kept: false,
        incomplete: ft.incomplete,
      }
      st.current.takes = [...takes, take]
      setTakes(ts => [...ts, take])
      if (ft.flowCut) {
        setMessage(ft.isRestart ? `Line ${resolvedIdx + 1} — take ${n + 1}` : `Line ${resolvedIdx + 1}, take ${n} saved`)
      } else if (ft.incomplete) {
        setMessage(
          ft.incompleteReason === "loading"
            ? "Voice model still loading — tap the next line to move on"
            : ft.incompleteReason === "unmatched"
              ? `Didn't catch the words — read line ${resolvedIdx + 1} again`
              : `Line ${resolvedIdx + 1} stopped early (take ${n} kept) — read it again`,
        )
        E.rec.arm()
      } else if (settings.autoAdvance && resolvedIdx === st.current.current) {
        if (resolvedIdx + 1 < version.lines.length) {
          const next = resolvedIdx + 1
          st.current.current = next
          setCurrent(next)
          E.rec.setLineWindow(version.lines, next)
          setMessage(`Line ${resolvedIdx + 1}, take ${n} saved`)
          E.rec.arm()
        } else {
          setMessage("Last line done — export when ready")
          E.rec.disarm()
        }
      } else {
        setMessage(resolvedIdx === st.current.current ? `Take ${n} saved` : `Line ${resolvedIdx + 1}, take ${n} saved`)
      }
      // Persist audio + metadata and run word alignment in the background so the next line starts immediately.
      void (async () => {
        try {
          await db.saveWav(take.id, encodeWav(ft.samples, ft.sampleRate))
          await db.saveTake(take)
          S.schedule()
          if (settings.wordTimes && (settings.engine !== "local" || E.local.status.live.startsWith("ready"))) {
            E.local.load("words")
            const w = await E.local.words(ft.audio16k)
            if (w && w.length) {
              const span = w[w.length - 1].end - w[0].start
              const wpm = span > 0.5 ? Math.round((w.length / span) * 60) : take.wpm
              const updated: Take = { ...take, words: w, wpm, wordSource: "whisper-browser", soundWords: findSoundWords(w), transcript: w.map(x => x.w).join(" ") }
              await db.saveTake(updated)
              setTakes(ts => ts.map(t => (t.id === updated.id ? updated : t)))
            }
          }
        } catch (err) {
          console.error("Background take save failed:", err)
        }
      })()
    },
    [E, S],
  )
  useEffect(() => {
    E.rec.onTake = onTake
  }, [E, onTake])

  // ---- Mic & playback ----
  const stopMic = useCallback(async () => {
    E.rec.disarm()
    E.rec.detach()
    st.current.micOn = false
    setMicOn(false)
    setPrompter(idlePrompter)
    await E.audio.stop()
  }, [E])

  const playbackRef = useRef<PlaybackController | null>(null)
  if (!playbackRef.current) {
    playbackRef.current = new PlaybackController({
      isMicOn: () => st.current.micOn || E.audio.active,
      stopMic,
      onMicStoppedForPlayback: () => setMessage("Mic turned off to play — tap the mic button to turn it back on"),
    })
  }
  const playback = playbackRef.current
  const onTakePlay = useCallback((el: HTMLAudioElement) => {
    void playback.handlePlay(el)
  }, [playback])
  const onTakeStop = useCallback((el: HTMLAudioElement) => {
    playback.handleStop(el)
  }, [playback])

  const startMic = async (file?: File) => {
    try {
      playback.stopAll()
      const cur = st.current.settings
      if (file) {
        await E.audio.startFile(file)
        E.audio.onEnded = () => setMessage("Test file finished")
      } else {
        await E.audio.startMic(cur.deviceId || undefined)
        setInputs(await listInputs())
      }
      if (!cur.modelNoticeSeen) {
        const mb = modelDownloadMb(cur, isMobile)
        if (mb) flash(`First start downloads the speech models once, about ${mb} MB. On a phone, use Wi-Fi.`, 9000)
        setSettings(s => ({ ...s, modelNoticeSeen: true }))
      }
      if (cur.engine === "local") {
        if (E.local.status.live.startsWith("ready")) loadSecondaryModels()
        else E.local.load("live")
      } else {
        loadSecondaryModels()
      }
      E.rec.attach()
      E.rec.arm()
      st.current.micOn = true
      setMicOn(true)
      const i = E.audio.info
      if (i && !i.processingOff) flash("The browser kept some voice processing on; breaths may be softened.")
    } catch (e) {
      flash("Mic error: " + String((e as Error).message))
    }
  }
  const toggleMic = () => (micOn ? stopMic() : startMic())
  if (import.meta.env.DEV) (window as unknown as { __vs: object }).__vs = { startFile: (b: Blob) => stopMic().then(() => startMic(b as File)), E, getState: () => st.current }

  const tap = () => {
    if (!micOn) return
    if (E.rec.phase === "recording") E.rec.forceStop()
    else E.rec.forceStart()
  }

  const onSelectLine = useCallback(
    (i: number) => {
      if (E.rec.phase !== "recording") setCurrent(i)
    },
    [E],
  )
  const onOpenLine = useCallback(
    (i: number) => {
      if (E.rec.phase !== "recording") setCurrent(i)
      setPanelOpen(true)
      setTab(t => (t === "versions" ? "takes" : t))
    },
    [E],
  )
  const onDiscard = useCallback(() => E.rec.discard(), [E])
  const onRetryModel = useCallback(() => E.local.load("live"), [E])

  // Keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) return
      if (e.code === "Space") {
        e.preventDefault()
        tap()
      } else if (e.code === "Backspace") {
        e.preventDefault()
        E.rec.discard()
      } else if (e.code === "KeyM") toggleMic()
      else if ((e.code === "ArrowDown" || e.code === "ArrowUp") && E.rec.phase !== "recording" && version) {
        e.preventDefault()
        setCurrent(c => Math.max(0, Math.min(version.lines.length - 1, c + (e.code === "ArrowDown" ? 1 : -1))))
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  // ---- Script edits ----
  const editLine = async (lineId: string, text: string, label?: string) => {
    const v = st.current.version!
    const idx = v.lines.findIndex(l => l.id === lineId)
    return commitVersion(deriveVersion(v, label ?? `Line ${idx + 1} edited`, ls => ls.map(l => (l.id === lineId ? { ...l, text } : l))))
  }
  const applyFixes = async (fixes: Fix[], label: string) => {
    if (!fixes.length) return
    const v = st.current.version!
    await commitVersion(deriveVersion(v, label, ls => ls.map(l => ({ ...l, text: fixes.find(f => f.lineId === l.id)?.text ?? l.text }))))
    flash(`${fixes.length} line(s) changed — they now need a new take`)
  }
  const insertAfter = async (lineId: string) => {
    const v = st.current.version!
    const idx = v.lines.findIndex(l => l.id === lineId)
    await commitVersion(deriveVersion(v, `Line inserted after ${idx + 1}`, ls => [...ls.slice(0, idx + 1), { id: newLineId(), text: "New line" }, ...ls.slice(idx + 1)]))
    setCurrent(idx + 1)
    setPanelOpen(true)
    setTab("line")
  }
  const deleteLine = async (lineId: string) => {
    const v = st.current.version!
    const idx = v.lines.findIndex(l => l.id === lineId)
    const nextLen = v.lines.length - 1
    await commitVersion(deriveVersion(v, `Line ${idx + 1} removed`, ls => ls.filter(l => l.id !== lineId)))
    setCurrent(c => Math.max(0, Math.min(nextLen - 1, c)))
    setPanelOpen(false)
  }
  const openVersion = async (id: string) => {
    const p = { ...project!, currentVersionId: id }
    await db.saveProject(p)
    setProject(p)
    setCurrent(0)
  }

  // ---- Export ----
  const doExport = async (pickNew = false) => {
    if (!project || !version) return
    try {
      flash("Building export…")
      const { files, missing } = await buildExport(project, version, takes)
      const note = missing.length ? ` (no take yet for line ${missing.join(", ")})` : ""
      if (canWriteFolders()) {
        const where = await writeToFolder(files, pickNew)
        flash(`Saved ${Object.keys(files).length} files to ${where}${note}`)
      } else {
        const how = await shareZip(files, project.episode || "episode")
        flash(`Zip ${how}${note}`)
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") flash("Export failed: " + String((e as Error).message))
    }
  }
  const downloadScript = () => {
    if (!project || !version) return
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([toMarkdown(project.name, version.lines)], { type: "text/markdown" }))
    a.download = "script.md"
    a.click()
  }

  const producer = useMemo(() => (settings.openrouterKey ? new Producer(settings.openrouterKey, settings.model, settings.producerBrief) : null), [settings.openrouterKey, settings.model, settings.producerBrief])
  const doneCount = useMemo(
    () => (version ? version.lines.filter(l => takes.some(t => t.lineId === l.id && t.lineText === l.text && !t.incomplete)).length : 0),
    [version, takes],
  )

  if (!loaded) return <div className="loading">Loading…</div>
  if (!project || !version || showImport)
    return (
      <div className="app">
        <Import onCreate={createProject} onCancel={project ? () => setShowImport(false) : undefined} />
        {!project && <Checklist />}
      </div>
    )

  const curLine = version.lines[current] ?? null
  const isApple = /iPhone|iPad/.test(navigator.userAgent)
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches
  const syncText =
    syncStatus.phase === "idle"
      ? `on ${syncStatus.where}`
      : syncStatus.phase === "uploading"
        ? `sending ${syncStatus.pending}`
        : syncStatus.phase === "offline"
          ? `${syncStatus.pending} waiting for internet`
          : syncStatus.phase === "signin"
            ? `${syncStatus.pending} waiting`
            : "sending failed"
  const statusText = `${version.label} · ${doneCount} of ${version.lines.length} lines read` + (syncStatus.phase !== "off" ? ` · ${syncText}${syncStatus.message ? ` (${syncStatus.message})` : ""}` : "")
  const micLabel = inputs.find(d => d.deviceId === settings.deviceId)?.label || (settings.deviceId ? "Mic " + settings.deviceId.slice(0, 4) : "Default mic")

  return (
    <div className={"app studio " + (panelOpen ? "with-panel" : "")}>
      <header className="top">
        <div className="top-id">
          <a className="icon-btn" href="https://teenam.github.io/#voice-studio" title="All apps (teenam.github.io)" aria-label="Back to all apps">
            <Icon name="back" />
          </a>
          <Picker
            className="project"
            title="Script"
            label={project.name}
            value={project.id}
            onChange={id => {
              const p = projects.find(x => x.id === id)
              if (p) openProject(p)
            }}
          >
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Picker>
          <span className="status" title={statusText}>
            <span className="status-version">{version.label} · </span>
            {doneCount}/{version.lines.length}
            <span className="status-version"> read</span>
            {syncStatus.phase !== "off" && (
              <span className={syncStatus.phase === "error" || syncStatus.phase === "signin" ? "sync-error" : undefined} title={syncStatus.message}>
                {" · " + syncText}
              </span>
            )}
            {syncStatus.phase === "signin" && (
              <>
                {" · "}
                <button className="link" onClick={() => (settings.googleConnected ? startGoogleSignIn() : setShowSettings(true))}>
                  {settings.googleConnected ? "Reconnect Google" : "Check GitHub token"}
                </button>
              </>
            )}
          </span>
        </div>
        <div className="top-tools">
          <Picker
            className="input-pick"
            title="Microphone"
            label={micLabel}
            value={settings.deviceId}
            onChange={async id => {
              setSettings({ ...settings, deviceId: id })
              if (micOn) {
                await stopMic()
                setTimeout(() => startMic(), 100)
              }
            }}
          >
            <option value="">Default mic</option>
            {inputs.map(d => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || "Mic " + d.deviceId.slice(0, 4)}
              </option>
            ))}
          </Picker>
          <button className="quiet" onClick={() => setShowNotes(!showNotes)} title="Show the On screen column">
            {showNotes ? "Hide notes" : "Notes"}
          </button>
          <button
            className="quiet"
            onClick={() => {
              setPanelOpen(true)
              setTab("versions")
            }}
          >
            Versions
          </button>
          <div className="grow" />
          <button className="primary" onClick={() => doExport()} title={canWriteFolders() ? "Writes into <episode folder>/vo/" : "Makes a zip"}>
            Export
          </button>
          {canWriteFolders() && (
            <button className="icon-btn" onClick={() => doExport(true)} title="Export to a different episode folder" aria-label="Export to a different folder">
              <Icon name="folder" />
            </button>
          )}
        </div>
        <div className="top-end">
          <button className="icon-btn" onClick={downloadScript} title="Download this version as script.md" aria-label="Download script.md">
            <Icon name="download" />
          </button>
          <button className="icon-btn" onClick={() => setShowSettings(true)} title="Settings" aria-label="Settings">
            <Icon name="settings" />
          </button>
        </div>
      </header>

      {isApple && !standalone && !persisted && !settings.homeTipDismissed && (
        <div className="banner">
          <span>Add to Home Screen (Share → Add to Home Screen) so Safari doesn't clear your takes after a week away.</span>
          <button className="icon-btn" onClick={() => setSettings(s => ({ ...s, homeTipDismissed: true }))} title="Close" aria-label="Close this tip">
            <Icon name="x" />
          </button>
        </div>
      )}

      <main className="main">
        <Prompter
          lines={version.lines}
          takes={takes}
          current={current}
          tokenIndex={prompter.phase === "recording" || prompter.phase === "finishing" ? prompter.tokenIndex : -1}
          ghostTokenIndex={prompter.phase === "recording" ? prompter.ghostTokenIndex : -1}
          restartSeq={prompter.restartSeq}
          recording={prompter.phase === "recording"}
          fontSize={settings.fontSize}
          showNotes={showNotes}
          onSelect={onSelectLine}
          onEdit={onOpenLine}
        />
        {panelOpen && (
          <Panel
            tab={tab}
            setTab={setTab}
            line={curLine}
            lineIndex={current}
            version={version}
            versions={versions}
            takes={takes}
            producer={producer}
            onClose={() => setPanelOpen(false)}
            onTakePlay={onTakePlay}
            onTakeStop={onTakeStop}
            onTakeChange={async t => {
              await db.saveTake(t)
              setTakes(ts => ts.map(x => (x.id === t.id ? t : x)))
            }}
            onTakeDelete={async t => {
              await db.deleteTake(t.id)
              setTakes(ts => ts.filter(x => x.id !== t.id))
            }}
            onEditLine={editLine}
            onApplyFixes={applyFixes}
            onInsertAfter={insertAfter}
            onDeleteLine={deleteLine}
            onOpenVersion={openVersion}
          />
        )}
      </main>

      <Dock
        rec={E.rec}
        micOn={micOn}
        message={message}
        engine={settings.engine}
        modelStatus={modelStatus}
        onRetryModel={onRetryModel}
        onMic={toggleMic}
        onTap={tap}
        onDiscard={onDiscard}
      />

      {showSettings && (
        <Settings
          settings={settings}
          onChange={setSettings}
          onClose={() => setShowSettings(false)}
          isMobile={isMobile}
          modelStatus={modelStatus}
          tagStatus={tagStatus}
          inputInfo={E.audio.info ? `${E.audio.info.label} · ${E.audio.info.sampleRate} Hz · browser processing ${E.audio.info.processingOff ? "off" : "partly on"}` : ""}
          persisted={persisted}
          syncStatus={syncStatus}
          onTestGitHub={cfg => new GitHubTarget(cfg).test()}
          googleAvailable={!!GOOGLE_CLIENT_ID}
          onGoogleSignIn={() => startGoogleSignIn()}
          onGoogleSignOut={() => setSettings(x => ({ ...x, googleConnected: false, googleToken: "", googleTokenExpires: 0 }))}
          onTestFile={f => {
            setShowSettings(false)
            stopMic().then(() => startMic(f))
          }}
          onNewScript={() => {
            setShowSettings(false)
            setShowImport(true)
          }}
          onDeleteProject={async () => {
            await stopMic()
            await db.deleteProject(project.id)
            const ps = projects.filter(p => p.id !== project.id)
            setProjects(ps)
            setShowSettings(false)
            if (ps[0]) openProject(ps[0])
            else setProject(null)
          }}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
