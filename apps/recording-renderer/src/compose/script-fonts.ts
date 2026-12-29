/**
 * Names and chat come in any script. These are the scripts Figtree lacks, as
 * [@fontsource-variable package, subset]; the Vite build copies one file each.
 */
export const SCRIPT_FONTS = [
  ["noto-sans", "cyrillic"],
  ["noto-sans", "greek"],
  ["noto-sans", "vietnamese"],
  ["noto-sans", "devanagari"],
  ["noto-sans-arabic", "arabic"],
  ["noto-sans-bengali", "bengali"],
  ["noto-sans-hebrew", "hebrew"],
  ["noto-sans-tamil", "tamil"],
  ["noto-sans-thai", "thai"],
] as const;

/** Excalidraw's own font for Chinese and Japanese. It is 200 files, so only a Recording that has such text loads it. */
export const CJK_FONT = "Xiaolai";
export const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
