// "60 to 100" → "sixty to one hundred", "7:00" → "seven", "7:45" / "745" → "seven forty five",
// so recognised digits and clock forms match a script written in words.
const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ")
const TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ")

function words(n: number): string {
  if (n < 20) return ONES[n]
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : "")
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + words(n % 100) : "")
  if (n < 1e6) return words(Math.floor(n / 1000)) + " thousand" + (n % 1000 ? " " + words(n % 1000) : "")
  return String(n)
}

function clockWords(h: number, m: number): string {
  if (m === 0) return words(h)
  if (m < 10) return `${words(h)} oh ${words(m)}`
  return `${words(h)} ${words(m)}`
}

export const digitsToWords = (text: string) =>
  text
    .replace(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/g, (match, hh: string, mm: string) => {
      const h = parseInt(hh, 10)
      const m = parseInt(mm, 10)
      if (h > 23 || m > 59) return match
      return clockWords(h, m)
    })
    .replace(/\d+(?:,\d{3})*/g, m => {
      // Compact 3-digit clock forms without a colon (e.g. "745" → "seven forty five").
      if (!m.includes(",") && m.length === 3 && m[0] !== "0") {
        const h = parseInt(m[0], 10)
        const min = parseInt(m.slice(1), 10)
        if (min >= 10 && min <= 59) return clockWords(h, min)
      }
      const n = parseInt(m.replace(/,/g, ""), 10)
      return Number.isFinite(n) ? words(n) : m
    })
