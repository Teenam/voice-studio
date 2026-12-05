// "60 to 100" → "sixty to one hundred", so recognised digits match a script written in words.
const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ")
const TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ")

function words(n: number): string {
  if (n < 20) return ONES[n]
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : "")
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + words(n % 100) : "")
  if (n < 1e6) return words(Math.floor(n / 1000)) + " thousand" + (n % 1000 ? " " + words(n % 1000) : "")
  return String(n)
}

export const digitsToWords = (text: string) =>
  text.replace(/\d[\d,]*/g, m => {
    const n = parseInt(m.replace(/,/g, ""), 10)
    return Number.isFinite(n) ? words(n) : m
  })
