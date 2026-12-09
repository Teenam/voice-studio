import { type TextElement, tokenize } from "./word-tokenizer"
import { levenshteinDistance } from "./levenshtein"

// This is the "secret sauce" of this whole project: a robust algorithm to match
// the reference text and the speech recognized text using the levenshtein distance.
export const computeSpeechRecognitionTokenIndex = (
  recognized: string,
  reference: TextElement[],
  lastRecognizedTokenIndex: number,
) => {
  // Tokenize the recognized input:
  const recognized_tokens = tokenize(recognized).filter(
    element => element.type === "TOKEN",
  )

  // Convert the tokens back to a string:
  const comparison_string = recognized_tokens
    .reduce(
      (accumulator, currentToken) => accumulator + " " + currentToken.value,
      "",
    )
    .replace(/\s+/, " ")
    .trim()

  if (lastRecognizedTokenIndex < 0) {
    lastRecognizedTokenIndex = 0
  }

  // Now, let's pick the next few tokens from the reference text starting at the last recognized token index.
  // To simplify, we'll pluck recognized_tokens.length * 2 + 10, and we'll filter out the delimiters:
  const reference_tokens = reference
    .slice(
      lastRecognizedTokenIndex,
      lastRecognizedTokenIndex + recognized_tokens.length * 2 + 10,
    )
    .filter(element => element.type === "TOKEN")

  // Now, compute the levenshtein distances between the comparison string
  // and each possible substring created from the reference tokens:
  const distances: number[] = []

  let i = 0

  while (++i <= reference_tokens.length) {
    const reference_substring = reference_tokens
      .slice(0, i)
      .reduce(
        (accumulator, currentToken) => accumulator + " " + currentToken.value,
        "",
      )
      .replace(/\s+/, " ")
      .trim()
    distances.push(levenshteinDistance(comparison_string, reference_substring))
  }

  // Find the index of the minimum distance:
  const index = distances.indexOf(Math.min(...distances))

  // Trace that back to the token object:
  const token = reference_tokens[index]

  if (token) {
    return token.index
  }

  return lastRecognizedTokenIndex
}

/**
 * Match a sliding-window transcript against the line from the previous matched token
 * (with a small look-back) so highlighting moves forward monotonically even when the
 * audio window no longer starts at word 0.
 */
export const matchLiveTokenIndex = (
  recognized: string,
  reference: TextElement[],
  lastRecognizedTokenIndex: number,
  lookBackTokens = 4,
): number => {
  const heard = tokenize(recognized)
    .filter(e => e.type === "TOKEN")
    .map(e => e.value.toLowerCase())
  if (!heard.length) return lastRecognizedTokenIndex

  const refTokens = reference.filter(e => e.type === "TOKEN")
  if (!refTokens.length) return lastRecognizedTokenIndex

  let prevPos = -1
  if (lastRecognizedTokenIndex >= 0) {
    for (let i = 0; i < refTokens.length; i++) {
      if (refTokens[i].index <= lastRecognizedTokenIndex) prevPos = i
      else break
    }
  }

  const startPos = prevPos < 0 ? 0 : Math.max(0, prevPos - lookBackTokens)
  const anchor = prevPos < 0 ? 0 : prevPos
  const endPos = Math.min(refTokens.length, anchor + Math.max(4, heard.length * 2 + 4))
  const refSlice = refTokens.slice(startPos, endPos)
  if (!refSlice.length) return lastRecognizedTokenIndex

  const m = heard.length
  const n = refSlice.length
  const prevRow = new Float64Array(n + 1)
  const currRow = new Float64Array(n + 1)

  for (let i = 1; i <= m; i++) {
    currRow[0] = 0
    const h = heard[i - 1]
    for (let j = 1; j <= n; j++) {
      const r = refSlice[j - 1].value.toLowerCase()
      let sim = 1
      if (h !== r) {
        const d = levenshteinDistance(h, r)
        sim = 1 - d / Math.max(h.length, r.length)
      }
      const sub = sim >= 0.6 ? 2 * sim : -1
      const v = Math.max(0, prevRow[j - 1] + sub, prevRow[j] - 1, currRow[j - 1] - 1)
      currRow[j] = v
    }
    prevRow.set(currRow)
  }

  let bestScore = 0
  let bestJ = -1
  for (let j = 1; j <= n; j++) {
    if (prevRow[j] > bestScore) {
      bestScore = prevRow[j]
      bestJ = j
    }
  }

  if (bestJ < 1 || bestScore < 1.2) return lastRecognizedTokenIndex
  const matchedIndex = refSlice[bestJ - 1].index
  return Math.max(lastRecognizedTokenIndex, matchedIndex)
}
