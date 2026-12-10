import { describe, expect, it } from "vitest"
import { matchFlow, splitTranscriptAtWord, type FlowLine, type FlowWindow } from "./flow-matcher"
import { digitsToWords } from "./numbers"
import { tokenize } from "./word-tokenizer"

const line = (id: string, text: string): FlowLine => ({ id, text })

const tokenAt = (text: string, word: string, n = 0) =>
  tokenize(text).filter(t => t.type === "TOKEN" && t.value.toLowerCase() === word.toLowerCase())[n].index

const makeWindow = (lines: FlowLine[], i: number, prev: FlowLine | null = null): FlowWindow => ({
  prev,
  current: lines[i],
  next: lines.slice(i + 1, i + 3),
})

const SCRIPT = [
  line("l1", "My neighbour's cat has never once been on time."),
  line("l2", "Breakfast is at seven. He shows up at seven forty-five. [deadpan]"),
  line("l3", "Ugh. Every single day."),
  line("l4", "So last week, she moved breakfast to eight. [sigh]"),
  line("l5", "Boom. Seven forty-five. Waiting at the door."),
  line("l6", "Which means... [pause]"),
  line("l7", "he was never late. He was just training her. [smirk]"),
]

describe("word-tokenizer contractions and numbers clock forms", () => {
  it("keeps apostrophes inside words without swallowing outer quotes", () => {
    const tokens = tokenize("My neighbour's cat don't like 'rain'.").filter(t => t.type === "TOKEN").map(t => t.value)
    expect(tokens).toEqual(["My", "neighbour's", "cat", "don't", "like", "rain"])
  })

  it("normalizes clock and compact time forms alongside regular numbers", () => {
    expect(digitsToWords("Breakfast is at 7:00.")).toBe("Breakfast is at seven.")
    expect(digitsToWords("He shows up at 7:45.")).toBe("He shows up at seven forty five.")
    expect(digitsToWords("Boom. 745. Waiting at the door.")).toBe("Boom. seven forty five. Waiting at the door.")
    expect(digitsToWords("He shows up at 745, uh")).toBe("He shows up at seven forty five, uh")
    expect(digitsToWords("Meet at 7:05 or 12:00.")).toBe("Meet at seven oh five or twelve.")
    expect(digitsToWords("105")).toBe("one hundred five")
  })
})

describe("flow-matcher", () => {
  it("tracks progress and advances when the reader starts the next line", () => {
    const w = makeWindow(SCRIPT, 0)
    const p1 = matchFlow("My neighbor's cat has never once", w, { tokenIndex: -1, progress: 0 })
    expect(p1.event).toBe("progress")
    expect(p1.targetOffset).toBe(0)
    expect(p1.tokenIndex).toBe(tokenAt(SCRIPT[0].text, "once"))

    const adv = matchFlow("My neighbor's cat has never once been on time. Breakfast is at", w, {
      tokenIndex: p1.tokenIndex,
      progress: 6 / 9,
    })
    expect(adv.event).toBe("advance")
    expect(adv.targetOffset).toBe(1)
    expect(adv.tokenIndex).toBe(tokenAt(SCRIPT[1].text, "at"))
    expect(adv.confidence).toBeGreaterThanOrEqual(0.72)

    const split = splitTranscriptAtWord("My neighbor's cat has never once been on time. Breakfast is at", adv.triggerStartWord!)
    expect(split.before.toLowerCase()).toContain("on time")
    expect(split.after.toLowerCase()).toBe("breakfast is at")
  })

  it("detects a mid-line restart after passing 30% progress", () => {
    const w = makeWindow(SCRIPT, 0)
    const res = matchFlow("My neighbor's cat has never my neighbor's cat", w, {
      tokenIndex: tokenAt(SCRIPT[0].text, "never"),
      progress: 5 / 9,
    })
    expect(res.event).toBe("restart")
    expect(res.targetOffset).toBe(0)
    expect(res.tokenIndex).toBe(tokenAt(SCRIPT[0].text, "cat"))
    expect(res.triggerStartWord).toBe(5)
  })

  it("does not falsely restart on repeated stop-word phrases inside the same line", () => {
    const w = makeWindow(SCRIPT, 6) // "he was never late. He was just training her."
    const res = matchFlow("he was never late he was just", w, {
      tokenIndex: tokenAt(SCRIPT[6].text, "late"),
      progress: 4 / 9,
    })
    expect(res.event).toBe("progress")
    expect(res.tokenIndex).toBe(tokenAt(SCRIPT[6].text, "just"))
  })

  it("does not falsely advance on shared-prefix lines until past LCP+2", () => {
    const shared = [
      line("s1", "We went to the store and bought fresh milk."),
      line("s2", "We went to the park and fed the ducks."),
    ]
    const w = makeWindow(shared, 0)

    // Reading only the shared prefix on line 1 must stay progress, never advance.
    const onPrefix = matchFlow("We went to the", w, { tokenIndex: -1, progress: 0 })
    expect(onPrefix.event).toBe("progress")
    expect(onPrefix.targetOffset).toBe(0)

    // Reading line 1 then starting line 2's shared prefix alone must NOT advance yet.
    const onlyLcp = matchFlow("We went to the store and bought fresh milk we went to the", w, {
      tokenIndex: tokenAt(shared[0].text, "milk"),
      progress: 1,
    })
    expect(onlyLcp.event).not.toBe("advance")

    // Once >= LCP+2 words of line 2 are spoken ("we went to the park and"), advance fires.
    const pastLcp = matchFlow("We went to the store and bought fresh milk we went to the park and", w, {
      tokenIndex: tokenAt(shared[0].text, "milk"),
      progress: 1,
    })
    expect(pastLcp.event).toBe("advance")
    expect(pastLcp.targetOffset).toBe(1)
    expect(pastLcp.tokenIndex).toBe(tokenAt(shared[1].text, "and"))
  })

  it("handles short lines (<= 3 words) and interjection variants", () => {
    const shortLines = [
      line("a1", "Breakfast is at seven. He shows up at seven forty-five."),
      line("a2", "Ugh. Every single day."),
      line("a3", "Wait really?"),
    ]
    const w0 = makeWindow(shortLines, 0)
    // "Uh" matches "Ugh" as an interjection.
    const adv1 = matchFlow("Breakfast is at 7:00 he shows up at 7:45 uh every", w0, {
      tokenIndex: tokenAt(shortLines[0].text, "forty"),
      progress: 0.9,
    })
    expect(adv1.event).toBe("advance")
    expect(adv1.targetOffset).toBe(1)

    // Short 2-word next line triggers with k = 2.
    const w1 = makeWindow(shortLines, 1)
    const adv2 = matchFlow("ugh every single day wait really", w1, {
      tokenIndex: tokenAt(shortLines[1].text, "day"),
      progress: 1,
    })
    expect(adv2.event).toBe("advance")
    expect(adv2.targetOffset).toBe(1)
    expect(adv2.tokenIndex).toBe(tokenAt(shortLines[2].text, "really"))
  })

  it("ignores ad-libs and noise without advancing", () => {
    const w = makeWindow(SCRIPT, 0)
    const adlib = matchFlow("hold on let me check my microphone levels real quick", w, { tokenIndex: -1, progress: 0 })
    expect(adlib.event).toBe("none")
    expect(adlib.tokenIndex).toBe(-1)

    // Even after reading part of line 1, an ad-lib does not advance or restart.
    const midAdlib = matchFlow("My neighbor's cat has never wait sorry let me cough", w, {
      tokenIndex: tokenAt(SCRIPT[0].text, "never"),
      progress: 5 / 9,
    })
    expect(midAdlib.event).toBe("none")
  })

  it("matches clock/number normalization and contractions seamlessly", () => {
    const lines = [
      line("c1", "I don't think he's coming before seven forty-five."),
      line("c2", "Boom. Seven forty-five. Waiting at the door."),
    ]
    const w = makeWindow(lines, 0)
    const prog = matchFlow("I don't think he's coming before 7:45", w, { tokenIndex: -1, progress: 0 })
    expect(prog.event).toBe("progress")
    expect(prog.tokenIndex).toBe(tokenAt(lines[0].text, "five"))

    const adv = matchFlow("coming before 7:45 boom 745 waiting", w, {
      tokenIndex: prog.tokenIndex,
      progress: 1,
    })
    expect(adv.event).toBe("advance")
    expect(adv.targetOffset).toBe(1)
    expect(adv.tokenIndex).toBe(tokenAt(lines[1].text, "Waiting"))
  })

  it("downweights stop words so 'he was' alone does not trigger advance, while 'he was never' does", () => {
    const w = makeWindow(SCRIPT, 5) // "Which means... [pause]" -> "he was never late..."
    const twoStop = matchFlow("which means he was", w, { tokenIndex: tokenAt(SCRIPT[5].text, "means"), progress: 1 })
    expect(twoStop.event).not.toBe("advance")

    const withContent = matchFlow("which means he was never", w, { tokenIndex: tokenAt(SCRIPT[5].text, "means"), progress: 1 })
    expect(withContent.event).toBe("advance")
    expect(withContent.targetOffset).toBe(1)
    expect(withContent.tokenIndex).toBe(tokenAt(SCRIPT[6].text, "never"))
  })

  it("supports skipping directly to i+2", () => {
    const w = makeWindow(SCRIPT, 0)
    const skip = matchFlow("My neighbor's cat has never once been on time ugh every single day", w, {
      tokenIndex: tokenAt(SCRIPT[0].text, "time"),
      progress: 1,
    })
    expect(skip.event).toBe("advance")
    expect(skip.targetOffset).toBe(2)
  })
})
