type SubscriberFunction = (
  final_transcript: string,
  interim_transcript: string,
) => void

export default class SpeechRecognizer {
  private recognizer: SpeechRecognition | null = null
  private subscribers: SubscriberFunction[] = []
  private shouldListen = false
  private running = false

  constructor(language: string = "en-US") {
    // Feature-detect the Web Speech API: constructing the recognizer throws
    // a ReferenceError in browsers that do not implement it (e.g. Firefox).
    const SpeechRecognitionCtor: typeof SpeechRecognition | undefined =
      typeof SpeechRecognition !== "undefined"
        ? SpeechRecognition
        : typeof webkitSpeechRecognition !== "undefined"
          ? webkitSpeechRecognition
          : undefined

    if (SpeechRecognitionCtor === undefined) {
      return
    }

    const recognizer = new SpeechRecognitionCtor()
    this.recognizer = recognizer

    recognizer.lang = language
    recognizer.continuous = true
    recognizer.interimResults = true

    recognizer.onstart = () => {
      this.running = true
    }

    recognizer.onresult = e => {
      let final_transcript = ""
      let interim_transcript = ""

      for (let i = e.resultIndex; i < e.results.length; ++i) {
        const result = e.results[i]
        const transcript = result[0].transcript

        if (result.isFinal) {
          final_transcript += transcript
        } else {
          interim_transcript += transcript
        }
      }

      for (let subscriber of this.subscribers) {
        subscriber(final_transcript, interim_transcript)
      }
    }

    recognizer.onerror = e => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        this.shouldListen = false
      }
    }

    recognizer.onend = () => {
      this.running = false
      if (this.shouldListen) {
        this.tryStart()
      }
    }
  }

  private tryStart(): void {
    if (this.recognizer === null || this.running) {
      return
    }
    try {
      this.running = true
      this.recognizer.start()
    } catch (err) {
      // InvalidStateError means already started or still stopping; onend will reset running.
      if ((err as DOMException)?.name !== "InvalidStateError") {
        this.running = false
      }
    }
  }

  start(): void {
    if (this.recognizer === null) {
      return
    }
    this.shouldListen = true
    this.tryStart()
  }

  stop(): void {
    if (this.recognizer === null) {
      return
    }
    this.shouldListen = false
    if (!this.running) {
      return
    }
    try {
      this.recognizer.stop()
    } catch {
      this.running = false
    }
  }

  onresult(subscriber: SubscriberFunction): void {
    this.subscribers.push(subscriber)
  }

  setLanguage(language: string): void {
    if (this.recognizer === null) {
      return
    }
    const wasListening = this.shouldListen
    if (wasListening) {
      this.stop()
    }
    this.recognizer.lang = language
    if (wasListening) {
      this.start()
    }
  }

  getIsSupported(): boolean {
    return this.recognizer !== null
  }
}
