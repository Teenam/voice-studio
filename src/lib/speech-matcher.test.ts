import { describe, expect, it } from "vitest"
import { computeSpeechRecognitionTokenIndex, matchLiveTokenIndex } from "./speech-matcher"
import { digitsToWords } from "./numbers"
import { tokenize } from "./word-tokenizer"

const LINE = "The quick brown fox jumps over the lazy dog."
const tokens = tokenize(LINE)
/** Index (into the element list) of the n-th occurrence of a word. */
const at = (word: string, n = 0, els = tokens) => els.filter(t => t.type === "TOKEN" && t.value === word)[n].index
const match = (heard: string, els = tokens, from = 0) => computeSpeechRecognitionTokenIndex(heard, els, from)

describe("word matcher", () => {
  it("follows a correct partial reading", () => {
    expect(match("The quick brown")).toBe(at("brown"))
  })

  it("reaches the last word of a full reading", () => {
    expect(match("The quick brown fox jumps over the lazy dog")).toBe(at("dog"))
  })

  it("tolerates misheard words", () => {
    expect(match("the quik brown focks")).toBe(at("fox"))
  })

  it("ignores punctuation in what was heard", () => {
    expect(match("The, quick... brown!")).toBe(at("brown"))
  })

  it("skips [tags] in the script", () => {
    const els = tokenize("[sneer] Nobody checks [pause] the label.")
    expect(els.some(e => e.type === "TOKEN" && e.value.includes("sneer"))).toBe(false)
    expect(match("nobody checks the", els)).toBe(at("the", 0, els))
  })

  it("does not jump past words that were not said", () => {
    expect(match("The quick")).toBeLessThan(at("fox"))
  })

  it("searches forward from the last matched word", () => {
    expect(match("over the lazy", tokens, at("jumps"))).toBe(at("lazy"))
  })
})

describe("sliding-window live matcher", () => {
  it("advances monotonically across a sliding window", () => {
    let idx = -1
    idx = matchLiveTokenIndex("The quick brown", tokens, idx)
    expect(idx).toBe(at("brown"))
    // Next sliding window drops the start of the sentence.
    idx = matchLiveTokenIndex("brown fox jumps over", tokens, idx)
    expect(idx).toBe(at("over"))
    // Stale or shorter output never moves the highlight backward.
    expect(matchLiveTokenIndex("quick brown", tokens, idx)).toBe(at("over"))
    idx = matchLiveTokenIndex("jumps over the lazy dog", tokens, idx)
    expect(idx).toBe(at("dog"))
  })

  it("ignores unrelated text without advancing", () => {
    expect(matchLiveTokenIndex("completely unrelated banana", tokens, -1)).toBe(-1)
  })

  it("picks the earliest occurrence of a repeated word", () => {
    expect(matchLiveTokenIndex("The", tokens, -1)).toBe(at("The"))
  })
})

describe("digits read as words", () => {
  it.each([
    ["60 to 100", "sixty to one hundred"],
    ["0", "zero"],
    ["13", "thirteen"],
    ["42", "forty two"],
    ["105", "one hundred five"],
    ["1,250", "one thousand two hundred fifty"],
    ["999999", "nine hundred ninety nine thousand nine hundred ninety nine"],
    ["no digits here", "no digits here"],
  ])("%s → %s", (input, out) => {
    expect(digitsToWords(input)).toBe(out)
  })

  it("leaves numbers of a million and over as digits", () => {
    expect(digitsToWords("1000000")).toBe("1000000")
  })

  it("lets digits from the recogniser match a script written in words", () => {
    const els = tokenize("Your heart beats sixty to one hundred times a minute.")
    const heard = "your heart beats 60 to 100"
    expect(match(digitsToWords(heard), els)).toBe(at("hundred", 0, els))
    // Without the conversion the matcher falls short of "hundred".
    expect(match(heard, els)).toBeLessThan(at("hundred", 0, els))
  })
})
