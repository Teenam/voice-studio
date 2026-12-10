// Continuous flow matcher: aligns a rolling speech transcript against a window of script lines
// [current, current+1, current+2] (plus current-1 briefly after an advance) to detect word progress,
// seamless line advances, and mid-line restarts.
import { levenshteinDistance } from "./levenshtein"
import { digitsToWords } from "./numbers"
import { tokenize, type TextElement } from "./word-tokenizer"

export interface FlowLine {
  id: string
  text: string
  tokens?: TextElement[]
}

export interface FlowWindow {
  /** Previous line (i-1), kept for ~2 s after an advance to absorb trailing words. */
  prev: FlowLine | null
  /** Current line (i). */
  current: FlowLine
  /** Upcoming lines [i+1, i+2]. */
  next: FlowLine[]
}

export interface FlowMatchState {
  /** Highest TextElement index matched on the current line (-1 = none). */
  tokenIndex: number
  /** Progress fraction on the current line in [0, 1]. */
  progress: number
}

export type FlowEvent = "progress" | "advance" | "restart" | "none"

export interface FlowMatchResult {
  event: FlowEvent
  /** Offset from current line: 0 for current, +1 for i+1, +2 for i+2, -1 if matched prev. */
  targetOffset: number
  /** TextElement index into the target line's tokens (-1 = none). */
  tokenIndex: number
  /** Confidence in [0, 1]. */
  confidence: number
  /** Start word index in the normalized heard-word sequence for an advance/restart trigger. */
  triggerStartWord?: number
  /** Number of matched words in the advance/restart trigger. */
  triggerWordCount?: number
  /** End index (1-based) in target line prefix reached by the trigger (includes skipped opening word). */
  triggerPrefixLen?: number
  /** True if the trigger skipped target word 0 (e.g. an unrecognised opening interjection). */
  skippedFirstWord?: boolean
  /** Total normalized heard words in the transcript. */
  heardWordCount?: number
  /** Trailing heard words after the current-line progress match (e.g. opening word of next line). */
  unmatchedTail?: number
}

interface RefWord {
  norm: string
  weight: number
  elementIndex: number
}

interface HeardWord {
  raw: string
  norm: string
}

interface LocalAlignResult {
  score: number
  startI: number
  endI: number
  startJ: number
  endJ: number
  matchedCount: number
  simSum: number
  /** Score contributed specifically by matches at heard indices >= splitI. */
  suffixScore: number
  suffixMatched: number
}

interface PrefixSuffixCandidate {
  score: number
  startI: number
  endI: number
  firstMatchedJ: number
  endJ: number
  matchedCount: number
  avgSim: number
  weightSum: number
  gaps: number
}

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "to", "of", "in", "on", "at", "for",
  "is", "it", "be", "as", "by", "so", "if", "no", "he", "she", "we", "they",
  "i", "you", "my", "me", "his", "her", "this", "that", "was", "are", "were",
  "with", "from", "just", "not",
])

const INTERJECTIONS = new Set([
  "ugh", "uh", "ah", "oh", "um", "er", "hm", "hmm", "huh", "ahh", "ohh", "uhh",
])

const TRIGGER_SIM_MIN = 0.72
const WORD_MATCH_SIM_MIN = 0.6
const ADVANCE_CUR_PROGRESS_MIN = 0.45
const RESTART_CUR_PROGRESS_MIN = 0.3

export function normalizeWord(w: string): string {
  return w.toLowerCase().replace(/['’]/g, "")
}

export function wordSimilarity(a: string, b: string): number {
  const na = normalizeWord(a)
  const nb = normalizeWord(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (INTERJECTIONS.has(na) && INTERJECTIONS.has(nb)) return 0.9
  const d = levenshteinDistance(na, nb)
  return 1 - d / Math.max(na.length, nb.length)
}

function wordWeight(norm: string): number {
  return STOP_WORDS.has(norm) ? 0.5 : 1.0
}

function extractRefWords(line: FlowLine): { tokens: TextElement[]; words: RefWord[] } {
  const tokens = line.tokens ?? tokenize(line.text)
  const words: RefWord[] = []
  for (const el of tokens) {
    if (el.type !== "TOKEN") continue
    if (/^\d+$/.test(el.value)) {
      const expanded = tokenize(digitsToWords(el.value)).filter(e => e.type === "TOKEN")
      for (const sub of expanded) {
        const norm = normalizeWord(sub.value)
        if (norm) words.push({ norm, weight: wordWeight(norm), elementIndex: el.index })
      }
    } else {
      const norm = normalizeWord(el.value)
      if (norm) words.push({ norm, weight: wordWeight(norm), elementIndex: el.index })
    }
  }
  return { tokens, words }
}

export function extractHeardWords(transcript: string): HeardWord[] {
  if (!transcript) return []
  const tokens = tokenize(digitsToWords(transcript))
  const out: HeardWord[] = []
  for (const el of tokens) {
    if (el.type !== "TOKEN") continue
    const norm = normalizeWord(el.value)
    if (norm) out.push({ raw: el.value, norm })
  }
  return out
}

/** Split a transcript at a normalized heard-word index into before/after strings. */
export function splitTranscriptAtWord(transcript: string, wordIndex: number): { before: string; after: string } {
  const words = extractHeardWords(transcript)
  if (wordIndex <= 0) return { before: "", after: words.map(w => w.raw).join(" ") }
  if (wordIndex >= words.length) return { before: words.map(w => w.raw).join(" "), after: "" }
  return {
    before: words
      .slice(0, wordIndex)
      .map(w => w.raw)
      .join(" "),
    after: words
      .slice(wordIndex)
      .map(w => w.raw)
      .join(" "),
  }
}

export function sharedPrefixLength(a: RefWord[], b: RefWord[]): number {
  let k = 0
  while (k < a.length && k < b.length && wordSimilarity(a[k].norm, b[k].norm) >= 0.8) k++
  return k
}

function wordPosForTokenIndex(words: RefWord[], tokenIndex: number): number {
  if (tokenIndex < 0) return -1
  let pos = -1
  for (let i = 0; i < words.length; i++) {
    if (words[i].elementIndex <= tokenIndex) pos = i
    else break
  }
  return pos
}

/**
 * Banded Smith-Waterman local alignment of `heard` against `ref[startPos..endPos)`.
 * Returns the highest-scoring alignment (earliest endJ on ties) plus suffix stats for `splitI`.
 */
function alignLocal(
  heard: HeardWord[],
  ref: RefWord[],
  startPos: number,
  endPos: number,
  splitI = 0,
): LocalAlignResult {
  const m = heard.length
  const refSlice = ref.slice(startPos, endPos)
  const n = refSlice.length
  if (!m || !n) {
    return { score: 0, startI: 0, endI: 0, startJ: startPos, endJ: startPos, matchedCount: 0, simSum: 0, suffixScore: 0, suffixMatched: 0 }
  }

  const cols = n + 1
  const dp = new Float64Array((m + 1) * cols)
  const bp = new Uint8Array((m + 1) * cols) // 0=stop, 1=diag, 2=up(ins), 3=left(del)
  const useBand = m * n > 2000
  const halfBand = Math.max(12, Math.abs(m - n) + 8)

  let bestScore = 0
  let bestI = 0
  let bestJ = 0

  for (let i = 1; i <= m; i++) {
    const h = heard[i - 1].norm
    const center = useBand ? Math.round((i * n) / m) : 0
    const jLo = useBand ? Math.max(1, center - halfBand) : 1
    const jHi = useBand ? Math.min(n, center + halfBand) : n
    const rowOff = i * cols
    const prevOff = (i - 1) * cols

    for (let j = jLo; j <= jHi; j++) {
      const rw = refSlice[j - 1]
      const sim = wordSimilarity(h, rw.norm)
      const sub = sim >= WORD_MATCH_SIM_MIN ? 2 * sim * (rw.weight === 1 ? 1.0 : 0.55) : -1.2
      const diag = dp[prevOff + j - 1] + sub
      const up = dp[prevOff + j] - 1.0
      const left = dp[rowOff + j - 1] - 1.0

      let best = 0
      let op = 0
      if (diag > best) {
        best = diag
        op = 1
      }
      if (up > best) {
        best = up
        op = 2
      }
      if (left > best) {
        best = left
        op = 3
      }
      dp[rowOff + j] = best
      bp[rowOff + j] = op

      if (best > bestScore) {
        bestScore = best
        bestI = i
        bestJ = j
      }
    }
  }

  if (bestScore <= 0 || bestJ === 0) {
    return { score: 0, startI: 0, endI: 0, startJ: startPos, endJ: startPos, matchedCount: 0, simSum: 0, suffixScore: 0, suffixMatched: 0 }
  }

  // Traceback to gather match quality and suffix coverage.
  let ci = bestI
  let cj = bestJ
  let matchedCount = 0
  let simSum = 0
  let suffixScore = 0
  let suffixMatched = 0
  while (ci > 0 && cj > 0) {
    const op = bp[ci * cols + cj]
    if (op === 0) break
    if (op === 1) {
      const rw = refSlice[cj - 1]
      const sim = wordSimilarity(heard[ci - 1].norm, rw.norm)
      if (sim >= WORD_MATCH_SIM_MIN) {
        matchedCount++
        simSum += sim
        if (ci - 1 >= splitI) {
          suffixMatched++
          suffixScore += 2 * sim
        }
      } else if (ci - 1 >= splitI) {
        suffixScore -= 1.2
      }
      ci--
      cj--
    } else if (op === 2) {
      if (ci - 1 >= splitI) suffixScore -= 1.0
      ci--
    } else {
      if (ci - 1 >= splitI) suffixScore -= 1.0
      cj--
    }
  }

  return {
    score: bestScore,
    startI: ci,
    endI: bestI,
    startJ: startPos + cj,
    endJ: startPos + bestJ,
    matchedCount,
    simSum,
    suffixScore,
    suffixMatched,
  }
}

/**
 * Semi-global alignment anchoring the start of `target` against the newest suffix of `heard`
 * (ending at `m` or `m - 1` to tolerate a trailing partial ASR word).
 */
function matchPrefixSuffix(
  heard: HeardWord[],
  target: RefWord[],
  maxPrefixLen: number,
  minStartI = 0,
): PrefixSuffixCandidate | null {
  const m = heard.length
  const pLen = Math.min(target.length, maxPrefixLen)
  if (!m || !pLen || minStartI >= m) return null

  const NEG_INF = -1e9
  const cols = pLen + 1
  const dp = new Float64Array((m + 1) * cols)
  const bp = new Uint8Array((m + 1) * cols) // 0=start, 1=diag, 2=up(ins), 3=left(del), 4=skip-first

  dp.fill(NEG_INF)
  const skipFirstPenalty = INTERJECTIONS.has(target[0].norm) ? -0.4 : -1.6

  // Free start along heard for i >= minStartI; optionally allow skipping target[0].
  for (let i = minStartI; i <= m; i++) {
    dp[i * cols] = 0
    if (pLen >= 2) {
      dp[i * cols + 1] = skipFirstPenalty
      bp[i * cols + 1] = 4
    }
  }

  for (let i = minStartI + 1; i <= m; i++) {
    const h = heard[i - 1].norm
    const rowOff = i * cols
    const prevOff = (i - 1) * cols
    for (let j = 1; j <= pLen; j++) {
      const sim = wordSimilarity(h, target[j - 1].norm)
      const diag = dp[prevOff + j - 1] + (sim >= WORD_MATCH_SIM_MIN ? 2 * sim : -1.2)
      const up = dp[prevOff + j] - 1.1
      const left = dp[rowOff + j - 1] - 1.1

      let best = j === 1 && pLen >= 2 ? skipFirstPenalty : NEG_INF
      let op = j === 1 && pLen >= 2 ? 4 : 0
      if (diag > best) {
        best = diag
        op = 1
      }
      if (up > best) {
        best = up
        op = 2
      }
      if (left > best) {
        best = left
        op = 3
      }
      dp[rowOff + j] = best
      bp[rowOff + j] = op
    }
  }

  const endIs = m >= 3 ? [m, m - 1] : [m]
  let bestCand: PrefixSuffixCandidate | null = null
  let bestRank = -Infinity

  for (const endI of endIs) {
    if (endI <= minStartI) continue
    const endBonus = endI === m ? 0.3 : 0
    for (let endJ = 1; endJ <= pLen; endJ++) {
      // Suffix alignment must end on an actual matched word, never trailing insertion gaps.
      if (bp[endI * cols + endJ] !== 1) continue
      if (wordSimilarity(heard[endI - 1].norm, target[endJ - 1].norm) < WORD_MATCH_SIM_MIN) continue
      const score = dp[endI * cols + endJ]
      if (score <= 0) continue

      let ci = endI
      let cj = endJ
      let matchedCount = 0
      let simSum = 0
      let weightSum = 0
      let gaps = 0
      let firstMatchedJ = endJ

      while (cj > 0) {
        const op = bp[ci * cols + cj]
        if (op === 4 || op === 0) break
        if (op === 1) {
          const sim = wordSimilarity(heard[ci - 1].norm, target[cj - 1].norm)
          if (sim >= WORD_MATCH_SIM_MIN) {
            matchedCount++
            simSum += sim
            weightSum += target[cj - 1].weight
            firstMatchedJ = cj - 1
          } else {
            gaps++
          }
          ci--
          cj--
        } else if (op === 2) {
          gaps++
          ci--
        } else {
          gaps++
          cj--
        }
      }

      if (matchedCount === 0 || ci < minStartI) continue
      if (gaps > Math.floor(matchedCount / 2)) continue
      const avgSim = simSum / matchedCount
      const rank = score + endBonus
      if (rank > bestRank) {
        bestRank = rank
        bestCand = {
          score,
          startI: ci,
          endI,
          firstMatchedJ,
          endJ,
          matchedCount,
          avgSim,
          weightSum,
          gaps,
        }
      }
    }
  }

  return bestCand
}

function validateTriggerCandidate(
  cand: PrefixSuffixCandidate | null,
  targetWords: RefWord[],
  lcp: number,
  allowNonInterjectionSkip: boolean,
): boolean {
  if (!cand) return false
  if (cand.avgSim < TRIGGER_SIM_MIN) return false

  const baseK = targetWords.length <= 3 ? Math.min(2, targetWords.length) : 2
  const minK = lcp > 0 ? Math.min(targetWords.length, lcp + 2) : baseK
  if (cand.matchedCount < minK) return false

  if (lcp > 0 && targetWords.length > lcp && cand.endJ <= lcp) return false

  const totalWeight = targetWords.reduce((a, w) => a + w.weight, 0)
  const minWeight = Math.min(1.5, totalWeight * 0.85)
  if (cand.weightSum < minWeight) return false

  if (cand.gaps > Math.floor(cand.matchedCount / 2)) return false

  if (cand.firstMatchedJ > 0) {
    if (cand.firstMatchedJ > 1) return false
    const skippedInterjection = INTERJECTIONS.has(targetWords[0].norm)
    const strongNonInterjection = allowNonInterjectionSkip && lcp === 0 && cand.matchedCount >= 3 && cand.avgSim >= 0.85
    if (!skippedInterjection && !strongNonInterjection) return false
  }

  return true
}

/**
 * Match a rolling transcript against `[prev?, current, next[0]?, next[1]?]` and decide
 * whether the reader is progressing, advancing to a following line, or restarting the current line.
 */
export function matchFlow(
  transcript: string,
  window: FlowWindow,
  state: FlowMatchState,
): FlowMatchResult {
  const heard = extractHeardWords(transcript)
  if (!heard.length) {
    return { event: "none", targetOffset: 0, tokenIndex: state.tokenIndex, confidence: 0, heardWordCount: 0 }
  }

  const cur = extractRefWords(window.current)
  const curWords = cur.words
  const stateWordPos = wordPosForTokenIndex(curWords, state.tokenIndex)

  // 1. Check advance candidates (i+1, i+2).
  let bestAdvance: {
    offset: number
    cand: PrefixSuffixCandidate
    targetWords: RefWord[]
    rank: number
  } | null = null

  for (let idx = 0; idx < Math.min(2, window.next.length); idx++) {
    const nextLine = window.next[idx]
    const nextData = extractRefWords(nextLine)
    const nextWords = nextData.words
    if (!nextWords.length) continue

    const lcp = sharedPrefixLength(curWords, nextWords)
    const cand = matchPrefixSuffix(heard, nextWords, Math.max(12, lcp + 6))
    if (!validateTriggerCandidate(cand, nextWords, lcp, true)) continue
    const c = cand!

    // Compute effective progress on current line using the transcript before this trigger.
    let effProgress = state.progress
    if (curWords.length && c.startI > 0) {
      const prefixHeard = heard.slice(0, c.startI)
      const pAlign = alignLocal(prefixHeard, curWords, 0, curWords.length)
      if (pAlign.score >= 1.2 && pAlign.endJ > 0) {
        effProgress = Math.max(effProgress, pAlign.endJ / curWords.length)
      }
    }

    // If next line is completely contained within LCP, require high progress on current line.
    if (lcp >= nextWords.length && effProgress < 0.75) continue

    // Require either >= ~45% progress on current line, OR >= 3 consecutive matched words of next line.
    const strongJump = c.matchedCount >= Math.max(3, lcp + 2) && c.gaps === 0
    if (effProgress < ADVANCE_CUR_PROGRESS_MIN && !strongJump) continue

    // Continuation priority: if current line forward alignment explains the exact same suffix
    // at least as well, stay on current line (avoids false advance on repeated phrases).
    if (curWords.length) {
      const searchStart = stateWordPos < 0 ? 0 : Math.max(0, stateWordPos - 4)
      const curAlign = alignLocal(heard, curWords, searchStart, curWords.length, c.startI)
      if (
        curAlign.endI >= c.endI &&
        curAlign.suffixMatched >= c.matchedCount &&
        curAlign.suffixScore >= c.score - 0.1
      ) {
        continue
      }
    }

    // Prefer i+1 slightly over i+2 on ties.
    const rank = c.score + (idx === 0 ? 0.25 : 0)
    if (!bestAdvance || rank > bestAdvance.rank) {
      bestAdvance = { offset: idx + 1, cand: c, targetWords: nextWords, rank }
    }
  }

  if (bestAdvance) {
    const { offset, cand, targetWords } = bestAdvance
    const tokenIndex = targetWords[Math.min(targetWords.length - 1, cand.endJ - 1)].elementIndex
    return {
      event: "advance",
      targetOffset: offset,
      tokenIndex,
      confidence: Math.min(1, cand.avgSim),
      triggerStartWord: cand.startI,
      triggerWordCount: cand.matchedCount,
      triggerPrefixLen: cand.endJ,
      skippedFirstWord: cand.firstMatchedJ > 0,
      heardWordCount: heard.length,
    }
  }

  // 2. Check restart on current line.
  if (curWords.length) {
    const minStartI = curWords.length <= 3 ? 1 : 2
    const rCand = matchPrefixSuffix(heard, curWords, Math.min(curWords.length, 16), minStartI)
    if (validateTriggerCandidate(rCand, curWords, 0, false)) {
      const c = rCand!
      if (c.startI >= minStartI) {
        const prefixHeard = heard.slice(0, c.startI)
        const pAlign = alignLocal(prefixHeard, curWords, 0, curWords.length)
        const prefixWordPos = pAlign.score >= 1.2 && pAlign.endJ > 0 ? pAlign.endJ - 1 : -1
        const prefixProg = pAlign.score >= 1.2 && pAlign.endJ > 0 ? pAlign.endJ / curWords.length : 0
        const effWordPos = Math.max(stateWordPos, prefixWordPos)
        const effProg = Math.max(state.progress, prefixProg)
        const priorPassed = effProg >= RESTART_CUR_PROGRESS_MIN || effWordPos >= 2
        const hasPriorEvidence = prefixWordPos >= 0 || stateWordPos >= 2 || state.progress >= RESTART_CUR_PROGRESS_MIN

        if (priorPassed && hasPriorEvidence) {
          // Ensure this isn't simply a forward continuation on a line with repeated phrases
          // (e.g. "He was never late. He was just training her.").
          const fullAlign = alignLocal(heard, curWords, 0, curWords.length, c.startI)
          const explainedAsContinuation =
            fullAlign.startI < c.startI &&
            fullAlign.endI >= c.endI &&
            fullAlign.suffixMatched >= c.matchedCount &&
            fullAlign.suffixScore >= c.score - 0.1

          if (!explainedAsContinuation) {
            const tokenIndex = curWords[Math.min(curWords.length - 1, c.endJ - 1)].elementIndex
            return {
              event: "restart",
              targetOffset: 0,
              tokenIndex,
              confidence: Math.min(1, c.avgSim),
              triggerStartWord: c.startI,
              triggerWordCount: c.matchedCount,
              triggerPrefixLen: c.endJ,
              skippedFirstWord: c.firstMatchedJ > 0,
              heardWordCount: heard.length,
            }
          }
        }
      }
    }
  }

  // 3. Normal progress on current line.
  if (curWords.length) {
    const startPos = stateWordPos < 0 ? 0 : Math.max(0, stateWordPos - 4)
    const anchor = stateWordPos < 0 ? 0 : stateWordPos
    const endPos = Math.min(curWords.length, anchor + Math.max(6, heard.length * 2 + 6))
    const align = alignLocal(heard, curWords, startPos, endPos)
    const minScore = curWords.length === 1 ? 1.0 : 1.2

    if (align.endJ > startPos && align.score >= minScore) {
      const matchedIdx = curWords[align.endJ - 1].elementIndex
      const nextIdx = Math.max(state.tokenIndex, matchedIdx)
      const avgSim = align.matchedCount ? align.simSum / align.matchedCount : 0

      // If previous line is still in the grace window and explains the newest suffix much better
      // without advancing current line, treat as prev residue.
      if (nextIdx > state.tokenIndex) {
        return {
          event: "progress",
          targetOffset: 0,
          tokenIndex: nextIdx,
          confidence: Math.min(1, avgSim),
          heardWordCount: heard.length,
          unmatchedTail: Math.max(0, heard.length - align.endI),
        }
      }
      return {
        event: "none",
        targetOffset: 0,
        tokenIndex: state.tokenIndex,
        confidence: Math.min(1, avgSim),
        heardWordCount: heard.length,
        unmatchedTail: Math.max(0, heard.length - align.endI),
      }
    }
  }

  // 4. Check if the transcript is just trailing words from prev line (during ~2 s grace window).
  if (window.prev) {
    const prevWords = extractRefWords(window.prev).words
    if (prevWords.length) {
      const prevAlign = alignLocal(heard, prevWords, 0, prevWords.length)
      if (prevAlign.score >= 1.2) {
        return {
          event: "none",
          targetOffset: -1,
          tokenIndex: state.tokenIndex,
          confidence: 0,
          heardWordCount: heard.length,
        }
      }
    }
  }

  return {
    event: "none",
    targetOffset: 0,
    tokenIndex: state.tokenIndex,
    confidence: 0,
    heardWordCount: heard.length,
  }
}
