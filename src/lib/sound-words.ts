import type { Word } from "./types"

/** Onomatopoeia and fillers that make good type hits. */
export const SOUND_WORDS = new Set(
  (
    "boom bang bam pow wham whack thud thump crash smash splash splat whoosh swoosh zip zap zoom " +
    "buzz ding dong click clack tick tock pop snap crack crunch beep honk vroom " +
    "ugh ugh argh gah grr hmm hmmm huh hm uh um umm er erm ah ahh aah oh ohh ooh oof ow ouch " +
    "wow whoa woah yay yikes eek eww ew yuck phew pfft psst shh tsk meh duh oops whoops " +
    "haha hahaha heh hehe aha ha"
  ).split(/\s+/),
)

const norm = (w: string) => w.toLowerCase().replace(/[^a-z]/g, "")

export function findSoundWords(words: Word[]): Word[] {
  return words.filter(w => SOUND_WORDS.has(norm(w.w)))
}

export function findSoundWordsInText(text: string): string[] {
  return text.split(/\s+/).map(norm).filter(w => SOUND_WORDS.has(w))
}
