import "./styles.css";

import { listen } from "@tauri-apps/api/event";

import { desktopBridge, isTauri } from "./bridge";
import {
  captionRowViews,
  diffCaptionRows,
  type CaptionRowView
} from "./caption-rows";
import { PresentationCursor, captionDisplayState } from "./presentation-state";
import {
  DEFAULT_OVERLAY_SETTINGS,
  RUNTIME_EVENTS,
  type CaptionPresentationFrame,
  type OverlaySettings
} from "./types";

const root = document.querySelector<HTMLElement>("#overlay-app");
if (!root) throw new Error("missing overlay root");

root.innerHTML = `
  <div id="caption-surface" class="caption-surface" role="status" aria-live="polite" data-tauri-drag-region hidden>
    <div id="caption-text" class="caption-text"></div>
  </div>
`;

function requireElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`missing element: ${selector}`);
  return element;
}

const surface = requireElement<HTMLElement>("#caption-surface");
const captionText = requireElement<HTMLElement>("#caption-text");
const cursor = new PresentationCursor<CaptionPresentationFrame>();
let frame: CaptionPresentationFrame | undefined;
let overlaySettings: OverlaySettings = { ...DEFAULT_OVERLAY_SETTINGS };
let visibilityTimer: number | undefined;
let renderedRows: CaptionRowView[] = [];
let fittedKeys: string[] | undefined;
let requestedKeys: string[] | undefined;

declare global {
  interface Window {
    __PROLLYGLOT_OVERLAY_PREVIEW__?: {
      setPresentation: (frame: CaptionPresentationFrame) => void;
    };
  }
}

function captionLine(text: string, className: string, language: string): HTMLElement {
  const line = document.createElement("span");
  line.className = className;
  line.lang = language;
  line.textContent = text;
  return line;
}

function syncRow(group: HTMLElement, view: CaptionRowView): void {
  group.dataset.captionKey = view.key;
  group.dataset.historyDepth = String(view.historyDepth);
  group.classList.toggle("caption-history", view.historyDepth > 0);
  group.classList.remove("translation-waiting", "translation-pending", "translation-unavailable");
  if (view.stateClass) group.classList.add(view.stateClass);

  const sourceLanguage = view.sourceLanguage === "auto" ? "" : view.sourceLanguage;
  let original = group.querySelector<HTMLElement>(":scope > .caption-original");
  if (view.showOriginal) {
    if (!original) {
      original = captionLine(view.original, "caption-line caption-original", sourceLanguage);
      group.prepend(original);
    }
    original.lang = sourceLanguage;
    if (original.textContent !== view.original) original.textContent = view.original;
    original.classList.toggle("caption-fallback", view.originalFallback);
  } else {
    original?.remove();
  }

  let translation = group.querySelector<HTMLElement>(":scope > .caption-translation");
  if (view.reserveTranslation) {
    const className = view.translationIsStatus
      ? "caption-line caption-translation caption-translation-status"
      : "caption-line caption-translation";
    if (!translation) {
      translation = captionLine(view.translationText, className, view.translationLanguage);
      group.append(translation);
    }
    translation.className = className;
    translation.lang = view.translationLanguage;
    if (translation.textContent !== view.translationText) translation.textContent = view.translationText;
  } else {
    translation?.remove();
  }
}

function fitHistoryWithoutClipping(): void {
  const contentOverflows = () => {
    const first = captionText.firstElementChild?.getBoundingClientRect();
    const last = captionText.lastElementChild?.getBoundingClientRect();
    if (!first || !last) return false;
    const bounds = captionText.getBoundingClientRect();
    return first.top < bounds.top - 1
      || last.bottom > bounds.bottom + 1
      || captionText.scrollHeight > captionText.clientHeight + 1;
  };
  while (captionText.children.length > 1 && contentOverflows()) {
    captionText.firstElementChild?.remove();
  }
  const remaining = [...captionText.querySelectorAll<HTMLElement>(":scope > .caption-entry")];
  remaining.forEach((entry, index) => {
    const historyDepth = remaining.length - index - 1;
    entry.dataset.historyDepth = String(historyDepth);
    entry.classList.toggle("caption-history", historyDepth > 0);
  });
  fittedKeys = remaining.map((entry) => entry.dataset.captionKey ?? "");
  const allowed = new Set(fittedKeys);
  renderedRows = renderedRows.filter((row) => allowed.has(row.key));
}

function renderCaption(forceMeasure = false): boolean {
  const mode = frame?.mode ?? "original";
  captionText.dataset.mode = mode;
  let views = captionRowViews(frame, overlaySettings.maximumLines);
  const keys = views.map((view) => view.key);
  if (forceMeasure) fittedKeys = undefined;
  if (fittedKeys && requestedKeys && sameKeys(requestedKeys, keys)) {
    const allowed = new Set(fittedKeys);
    views = views.filter((view) => allowed.has(view.key));
  } else {
    fittedKeys = undefined;
  }
  requestedKeys = keys;
  const diff = diffCaptionRows(renderedRows, views);
  const existing = new Map<string, HTMLElement>();
  for (const child of captionText.querySelectorAll<HTMLElement>(":scope > .caption-entry")) {
    const key = child.dataset.captionKey;
    if (key) existing.set(key, child);
  }
  const nextNodes: HTMLElement[] = [];
  for (const view of views) {
    const group = existing.get(view.key) ?? document.createElement("span");
    group.className = "caption-entry";
    syncRow(group, view);
    nextNodes.push(group);
    existing.delete(view.key);
  }
  for (const leftover of existing.values()) leftover.remove();
  nextNodes.forEach((node, index) => {
    if (captionText.children[index] !== node) captionText.insertBefore(node, captionText.children[index] ?? null);
  });
  renderedRows = views;
  if (surface.hidden || (!forceMeasure && !diff.measureLayout)) return false;
  fitHistoryWithoutClipping();
  return true;
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function cancelVisibilityTimer(): void {
  if (visibilityTimer !== undefined) window.clearTimeout(visibilityTimer);
  visibilityTimer = undefined;
}

function applyVisibility(nowMs = Date.now(), alreadyMeasured = false): void {
  cancelVisibilityTimer();
  const state = frame
    ? captionDisplayState(
        frame,
        overlaySettings.readingTimeSeconds,
        overlaySettings.fadeDurationMs,
        nowMs
      )
    : { phase: "hidden" as const };
  surface.classList.toggle("caption-fading", state.phase === "fading");
  const wasHidden = surface.hidden;
  surface.hidden = state.phase === "hidden" || captionText.childElementCount === 0;
  if (!alreadyMeasured && wasHidden && !surface.hidden) fitHistoryWithoutClipping();
  if ("nextAtMs" in state && state.nextAtMs !== undefined) {
    visibilityTimer = window.setTimeout(
      () => applyVisibility(),
      Math.max(0, state.nextAtMs - nowMs)
    );
  }
}

function handlePresentation(next: CaptionPresentationFrame): void {
  if (!cursor.accept(next)) return;
  frame = structuredClone(next);
  const measured = renderCaption();
  applyVisibility(Date.now(), measured);
}

function applySettings(settings: OverlaySettings): void {
  overlaySettings = { ...settings };
  surface.style.fontFamily = settings.fontFamily;
  surface.style.fontSize = `${settings.fontSize}px`;
  surface.style.setProperty("--source-caption-color", settings.textColor);
  surface.style.setProperty("--translated-caption-color", settings.translatedTextColor);
  surface.style.backgroundColor = `rgba(11, 15, 18, ${settings.backgroundOpacity})`;
  surface.style.maxWidth = `${settings.width}px`;
  surface.style.setProperty("--maximum-lines", String(settings.maximumLines));
  surface.style.setProperty("--caption-fade-duration", `${settings.fadeDurationMs}ms`);
  surface.dataset.clickThrough = String(settings.clickThrough);
  surface.dataset.bilingualLayout = settings.bilingualLayout;
  requireElement<HTMLElement>("#overlay-app").dataset.position = settings.position;
  const measured = renderCaption(true);
  applyVisibility(Date.now(), measured);
}

applySettings({ ...DEFAULT_OVERLAY_SETTINGS });
void desktopBridge.configurationSnapshot()
  .then(({ config }) => applySettings(config.overlay))
  .catch((error) => console.error("Could not load caption appearance.", error));
void desktopBridge.onConfiguration(({ config }) => applySettings(config.overlay));
if (!isTauri()) {
  handlePresentation({
    sessionId: 1,
    runtimeRevision: 1,
    presentationRevision: 1,
    phase: "holding",
    readableAtMs: Date.now(),
    mode: "both",
    targetLanguage: "en",
    entries: [{
      key: "preview",
      sourceLanguage: "ja",
      original: "今日は何をする予定ですか？",
      translation: "What are you planning to do today?",
      translationPending: false,
      isFinal: true
    }]
  });
  if (import.meta.env.DEV) {
    window.__PROLLYGLOT_OVERLAY_PREVIEW__ = { setPresentation: handlePresentation };
  }
}

if (isTauri()) {
  void listen<CaptionPresentationFrame>(
    RUNTIME_EVENTS.captionPresentation,
    ({ payload }) => handlePresentation(payload)
  );
}
