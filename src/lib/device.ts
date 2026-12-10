/** True on phones and tablets (touch/coarse pointer, iOS/Android UA, or iPadOS desktop UA with touch). */
export function isMobileDevice(): boolean {
  if (typeof navigator === "undefined") return false
  const ua = navigator.userAgent || ""
  if (/iPhone|iPad|iPod|Android/i.test(ua)) return true
  // iPadOS Safari reports a Macintosh desktop UA with multi-touch support.
  if (/Macintosh/i.test(ua) && (navigator.maxTouchPoints ?? 0) > 1) return true
  if (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches) return true
  return false
}
