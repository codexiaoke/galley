/**
 * 演示自动播放时，一页停多久（毫秒）：按页面上的字数，每秒 7 个字，3.5 到 14 秒之间。
 */
export function defaultPageStay(textChars: number): number {
  return Math.min(14000, Math.max(3500, (textChars * 1000) / 7));
}
