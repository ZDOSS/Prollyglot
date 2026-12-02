import { languageLabel } from "./language-catalog.ts";
import type { CaptionPresentationEntry, CaptionPresentationFrame } from "./types";

export interface CaptionRowView {
  key: string;
  historyDepth: number;
  sourceLanguage: string;
  original: string;
  showOriginal: boolean;
  originalFallback: boolean;
  translationText: string;
  translationIsStatus: boolean;
  reserveTranslation: boolean;
  translationLanguage: string;
  stateClass: "" | "translation-waiting" | "translation-pending" | "translation-unavailable";
}

export interface CaptionRowDiff {
  /** True when a row was added, removed, or reordered. Text edits stay false. */
  structureChanged: boolean;
  /** True when the overlay should measure overflow once. */
  measureLayout: boolean;
}

export function showsTranslationPlaceholder(entry: { translation?: string }): boolean {
  return !entry.translation;
}

export function captionRowKey(sessionId: number, utteranceId: number): string {
  return `${sessionId}:${utteranceId}`;
}

export function captionRowViews(
  frame: CaptionPresentationFrame | undefined,
  maximumLines: number
): CaptionRowView[] {
  const mode = frame?.mode ?? "original";
  const visible = (frame?.entries ?? []).slice(-Math.max(1, maximumLines));
  const targetLanguage = frame?.targetLanguage ?? "";
  return visible.map((entry, index) => rowView(
    entry,
    mode,
    targetLanguage,
    visible.length - index - 1
  ));
}

export function selectCaptionViews(
  previousFull: readonly CaptionRowView[],
  nextFull: readonly CaptionRowView[],
  fittedKeys: readonly string[] | undefined,
  forceMeasure: boolean
): { views: CaptionRowView[]; retainFit: boolean } {
  const contentChanged = forceMeasure || diffCaptionRows(previousFull, nextFull).measureLayout;
  if (!contentChanged && fittedKeys && fittedKeys.length > 0 && fittedKeys.length < nextFull.length) {
    const allowed = new Set(fittedKeys);
    const retained = nextFull.filter((view) => allowed.has(view.key));
    if (retained.length === fittedKeys.length) return { views: retained, retainFit: true };
  }
  return { views: [...nextFull], retainFit: false };
}

export function diffCaptionRows(
  previous: readonly CaptionRowView[],
  next: readonly CaptionRowView[]
): CaptionRowDiff {
  const structureChanged = previous.length !== next.length
    || previous.some((row, index) => row.key !== next[index]?.key);
  const measureLayout = structureChanged || next.some((row, index) => {
    const prior = previous[index];
    if (!prior || prior.key !== row.key) return true;
    return prior.original !== row.original
      || prior.translationText !== row.translationText
      || prior.historyDepth !== row.historyDepth
      || prior.reserveTranslation !== row.reserveTranslation
      || prior.showOriginal !== row.showOriginal;
  });
  return { structureChanged, measureLayout };
}

function rowView(
  entry: CaptionPresentationEntry,
  mode: CaptionPresentationFrame["mode"],
  targetLanguage: string,
  historyDepth: number
): CaptionRowView {
  const waiting = !entry.isFinal;
  const stateClass = waiting
    ? "translation-waiting"
    : entry.translationPending ? "translation-pending" : "translation-unavailable";
  const status = translationStatus(entry, targetLanguage);
  const reserveTranslation = mode !== "original";
  const showTranslation = Boolean(entry.translation);
  if (mode === "original") {
    return {
      key: entry.key,
      historyDepth,
      sourceLanguage: entry.sourceLanguage,
      original: entry.original,
      showOriginal: true,
      originalFallback: false,
      translationText: "",
      translationIsStatus: false,
      reserveTranslation: false,
      translationLanguage: targetLanguage,
      stateClass: ""
    };
  }
  if (mode === "translated" && showTranslation) {
    return {
      key: entry.key,
      historyDepth,
      sourceLanguage: entry.sourceLanguage,
      original: entry.original,
      showOriginal: false,
      originalFallback: false,
      translationText: entry.translation ?? "",
      translationIsStatus: false,
      reserveTranslation: true,
      translationLanguage: targetLanguage,
      stateClass: ""
    };
  }
  return {
    key: entry.key,
    historyDepth,
    sourceLanguage: entry.sourceLanguage,
    original: entry.original,
    showOriginal: mode === "both" || !showTranslation,
    originalFallback: mode === "translated" && !showTranslation,
    translationText: showTranslation ? entry.translation ?? "" : status,
    translationIsStatus: !showTranslation,
    reserveTranslation,
    translationLanguage: targetLanguage,
    stateClass: showTranslation ? "" : stateClass
  };
}

function translationStatus(entry: CaptionPresentationEntry, targetLanguage: string): string {
  const target = targetLanguage ? languageLabel(targetLanguage) : "Translation";
  if (!entry.isFinal) return `${target} is catching up…`;
  if (entry.translationPending) return "Translating…";
  return `${target} unavailable`;
}
