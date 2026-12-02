import { icons } from "./icons.ts";
import { languageLabel } from "./language-catalog.ts";
import type {
  CaptionOutputMode,
  TranscriptSegment,
  TranscriptSnapshot
} from "./types.ts";

const BOTTOM_THRESHOLD = 48;
export const TRANSCRIPT_ROW_HEIGHT = 96;
export const TRANSCRIPT_OVERSCAN = 3;
export const TRANSCRIPT_MAX_RENDERED_ROWS = 48;

export interface TranscriptLayoutWindow {
  start: number;
  end: number;
  offset: number;
  total: number;
}

export function transcriptLayoutWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  heightAt: (index: number) => number = () => TRANSCRIPT_ROW_HEIGHT
): TranscriptLayoutWindow {
  if (count <= 0) return { start: 0, end: 0, offset: 0, total: 0 };
  const safeScroll = Math.max(0, scrollTop);
  let total = 0;
  let start = 0;
  let before = 0;
  for (let index = 0; index < count; index += 1) {
    const height = Math.max(1, heightAt(index));
    if (before + height <= safeScroll) {
      before += height;
      start = index + 1;
    }
    total += height;
  }
  start = Math.max(0, Math.min(start, count) - TRANSCRIPT_OVERSCAN);
  let offset = 0;
  for (let index = 0; index < start; index += 1) offset += Math.max(1, heightAt(index));
  const viewport = Math.max(viewportHeight, 1);
  const limit = viewport + TRANSCRIPT_OVERSCAN * TRANSCRIPT_ROW_HEIGHT;
  let end = start;
  let covered = 0;
  while (end < count && end - start < TRANSCRIPT_MAX_RENDERED_ROWS && covered < limit) {
    covered += Math.max(1, heightAt(end));
    end += 1;
  }
  if (end === start && start < count) end = start + 1;
  return { start, end, offset, total };
}

export function transcriptRowsToPaint(
  visible: boolean,
  count: number,
  scrollTop: number,
  viewportHeight: number
): { start: number; end: number } {
  if (!visible) return { start: 0, end: 0 };
  const window = transcriptLayoutWindow(count, scrollTop, viewportHeight);
  return { start: window.start, end: window.end };
}

function transcriptRowKey(segment: TranscriptSegment): string {
  return `utterance:${segment.utteranceId}`;
}

type TranslationState =
  | { phase: "ready"; text: string }
  | { phase: "failed"; message: string };

export interface TranscriptPresentation {
  outputMode: () => CaptionOutputMode;
  translationTarget: () => string;
  translationFor: (segment: TranscriptSegment) => TranslationState | undefined;
  isTranslationPending: (segment: TranscriptSegment) => boolean;
}

export interface TranscriptPanelActions {
  clear: () => Promise<void>;
  reportError: (message: string) => void;
  setFollowLatest: (follow: boolean) => void;
}

export interface TranscriptPanelOptions {
  forceLatest?: boolean;
  followLatest: boolean;
}

export interface TranscriptScrollInput {
  forceLatest: boolean;
  hasPreviousList: boolean;
  followLatest: boolean;
  distanceFromBottom: number;
}

export function shouldFollowTranscriptLatest(input: TranscriptScrollInput): boolean {
  return input.forceLatest
    || !input.hasPreviousList
    || input.followLatest
    || input.distanceFromBottom <= BOTTOM_THRESHOLD;
}

export function formatTranscriptTimestamp(micros: number): string {
  const seconds = Math.max(0, Math.floor(micros / 1_000_000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export class TranscriptPanel {
  private readonly previewContent: HTMLElement;
  private readonly presentation: TranscriptPresentation;
  private readonly actions: TranscriptPanelActions;
  private readonly paintedTranscripts = new WeakMap<HTMLOListElement, TranscriptSnapshot>();
  private readonly rowHeights = new Map<string, number>();
  private measuring = false;

  constructor(
    previewContent: HTMLElement,
    presentation: TranscriptPresentation,
    actions: TranscriptPanelActions
  ) {
    this.previewContent = previewContent;
    this.presentation = presentation;
    this.actions = actions;
  }

  renderPreview(transcript: TranscriptSnapshot): void {
    const segments = transcript.committed.slice(-6);
    if (transcript.provisional) segments.push(transcript.provisional);
    if (segments.length === 0) {
      if (!this.previewContent.querySelector(".session-preview-empty")) {
        this.previewContent.replaceChildren();
        const empty = document.createElement("div");
        empty.className = "session-preview-empty";
        empty.innerHTML = `${icons.transcript}<strong>Waiting for captions</strong><span>The newest finalized and provisional text will stay visible here.</span>`;
        this.previewContent.append(empty);
      }
      return;
    }

    let list = this.previewContent.querySelector<HTMLOListElement>(":scope > .session-preview-list");
    if (!list) {
      this.previewContent.replaceChildren();
      list = document.createElement("ol");
      list.className = "session-preview-list";
      list.setAttribute("aria-label", "Latest captions");
      this.previewContent.append(list);
    }
    const keys = segments.map(transcriptRowKey).join("\n");
    if (list.dataset.rowKeys !== keys) {
      list.replaceChildren();
      list.dataset.rowKeys = keys;
      for (const segment of segments) list.append(this.createSegment(segment, true));
    } else {
      segments.forEach((segment, index) => {
        const item = list.children[index];
        if (item instanceof HTMLElement) this.updateSegment(item, segment, true);
      });
    }
    requestAnimationFrame(() => {
      this.previewContent.scrollTop = this.previewContent.scrollHeight;
    });
  }

  render(
    content: HTMLElement,
    transcript: TranscriptSnapshot,
    options: TranscriptPanelOptions
  ): void {
    content.className = "transcript-content";
    const frame = this.ensureTranscriptFrame(content);
    const count = transcriptSegmentCount(transcript);
    frame.summary.textContent = `${transcript.committed.length} finalized ${transcript.committed.length === 1 ? "caption" : "captions"}`;
    frame.clear.disabled = count === 0;
    if (count === 0) {
      this.actions.setFollowLatest(true);
      frame.latest.hidden = true;
      frame.empty.hidden = false;
      frame.list.hidden = true;
      frame.list.replaceChildren();
      return;
    }

    const previousDistanceFromBottom = frame.list.hidden
      ? 0
      : frame.list.scrollHeight - frame.list.clientHeight - frame.list.scrollTop;
    const shouldFollowLatest = shouldFollowTranscriptLatest({
      forceLatest: options.forceLatest ?? false,
      hasPreviousList: frame.list.childElementCount > 0,
      followLatest: options.followLatest,
      distanceFromBottom: previousDistanceFromBottom
    });
    frame.empty.hidden = true;
    frame.list.hidden = false;
    frame.latest.hidden = shouldFollowLatest;
    this.paintedTranscripts.set(frame.list, transcript);
    const viewport = frame.list.clientHeight || 320;
    this.paintTranscriptWindow(frame.list, transcript, frame.list.scrollTop, viewport);
    this.measureTranscriptRows(frame.list);

    requestAnimationFrame(() => {
      if (shouldFollowLatest) {
        this.actions.setFollowLatest(true);
        frame.list.scrollTop = frame.list.scrollHeight;
        frame.latest.hidden = true;
        this.paintTranscriptWindow(
          frame.list,
          transcript,
          frame.list.scrollTop,
          frame.list.clientHeight || viewport
        );
        this.measureTranscriptRows(frame.list);
      }
    });
  }

  private ensureTranscriptFrame(content: HTMLElement): {
    summary: HTMLElement;
    latest: HTMLButtonElement;
    clear: HTMLButtonElement;
    empty: HTMLElement;
    list: HTMLOListElement;
  } {
    const existing = content.querySelector<HTMLOListElement>(":scope > .transcript-list");
    const summary = content.querySelector<HTMLElement>(":scope > .dialog-toolbar .dialog-summary");
    const latest = content.querySelector<HTMLButtonElement>(":scope > .dialog-toolbar .transcript-latest");
    const clear = content.querySelector<HTMLButtonElement>(":scope > .dialog-toolbar .transcript-clear");
    const empty = content.querySelector<HTMLElement>(":scope > .empty-copy");
    if (existing && summary && latest && clear && empty) {
      return { summary, latest, clear, empty, list: existing };
    }

    content.replaceChildren();
    const toolbar = document.createElement("div");
    toolbar.className = "dialog-toolbar";
    const summaryNode = document.createElement("span");
    summaryNode.className = "dialog-summary";
    const actions = document.createElement("div");
    actions.className = "dialog-toolbar-actions";
    const latestButton = document.createElement("button");
    latestButton.type = "button";
    latestButton.className = "text-button transcript-latest";
    latestButton.textContent = "Latest";
    const clearButton = document.createElement("button");
    clearButton.type = "button";
    clearButton.className = "text-button transcript-clear";
    clearButton.textContent = "Clear";
    clearButton.addEventListener("click", () => {
      void this.actions.clear().catch((error: unknown) => {
        this.actions.reportError(error instanceof Error ? error.message : String(error));
      });
    });
    actions.append(latestButton, clearButton);
    toolbar.append(summaryNode, actions);

    const emptyCopy = document.createElement("p");
    emptyCopy.className = "empty-copy";
    emptyCopy.textContent = "Finalized captions from this session will appear here.";

    const list = document.createElement("ol");
    list.className = "transcript-list";
    list.setAttribute("aria-label", "Session transcript");
    list.style.setProperty("--transcript-row-height", `${TRANSCRIPT_ROW_HEIGHT}px`);
    const spacer = document.createElement("li");
    spacer.className = "transcript-spacer";
    spacer.setAttribute("aria-hidden", "true");
    list.append(spacer);
    latestButton.addEventListener("click", () => {
      this.actions.setFollowLatest(true);
      list.scrollTop = list.scrollHeight;
      latestButton.hidden = true;
    });
    list.addEventListener("scroll", () => {
      const distanceFromBottom = list.scrollHeight - list.clientHeight - list.scrollTop;
      const follow = distanceFromBottom <= BOTTOM_THRESHOLD;
      this.actions.setFollowLatest(follow);
      latestButton.hidden = follow;
      const transcript = this.paintedTranscripts.get(list);
      if (!transcript) return;
      this.paintTranscriptWindow(list, transcript, list.scrollTop, list.clientHeight || 320);
      this.measureTranscriptRows(list);
    }, { passive: true });
    content.append(toolbar, emptyCopy, list);
    return { summary: summaryNode, latest: latestButton, clear: clearButton, empty: emptyCopy, list };
  }

  private paintTranscriptWindow(
    list: HTMLOListElement,
    transcript: TranscriptSnapshot,
    scrollTop: number,
    viewport: number
  ): void {
    const count = transcriptSegmentCount(transcript);
    const layout = transcriptLayoutWindow(
      count,
      scrollTop,
      viewport,
      (index) => this.rowHeightAt(transcript, index)
    );
    this.paintTranscriptRows(list, transcript, layout);
  }

  private rowHeightAt(transcript: TranscriptSnapshot, index: number): number {
    const segment = transcriptSegmentAt(transcript, index);
    if (!segment) return TRANSCRIPT_ROW_HEIGHT;
    return this.rowHeights.get(transcriptRowKey(segment)) ?? TRANSCRIPT_ROW_HEIGHT;
  }

  private measureTranscriptRows(list: HTMLOListElement): void {
    if (this.measuring) return;
    this.measuring = true;
    requestAnimationFrame(() => {
      this.measuring = false;
      let changed = false;
      for (const item of list.querySelectorAll<HTMLElement>(":scope > .transcript-segment")) {
        const key = item.dataset.rowKey;
        const height = item.offsetHeight;
        if (!key || height <= 0 || this.rowHeights.get(key) === height) continue;
        this.rowHeights.set(key, height);
        changed = true;
      }
      if (!changed) return;
      const transcript = this.paintedTranscripts.get(list);
      if (!transcript) return;
      this.paintTranscriptWindow(list, transcript, list.scrollTop, list.clientHeight || 320);
    });
  }

  private paintTranscriptRows(
    list: HTMLOListElement,
    transcript: TranscriptSnapshot,
    layout: TranscriptLayoutWindow
  ): void {
    const spacer = list.querySelector<HTMLElement>(":scope > .transcript-spacer")
      ?? list.appendChild(document.createElement("li"));
    spacer.className = "transcript-spacer";
    spacer.style.height = `${layout.total}px`;
    const wanted = new Map<string, { segment: TranscriptSegment; index: number }>();
    for (let index = layout.start; index < layout.end; index += 1) {
      const segment = transcriptSegmentAt(transcript, index);
      if (segment) wanted.set(transcriptRowKey(segment), { segment, index });
    }
    const existing = new Map<string, HTMLElement>();
    for (const child of [...list.querySelectorAll<HTMLElement>(":scope > .transcript-segment")]) {
      const key = child.dataset.rowKey;
      if (!key || !wanted.has(key)) child.remove();
      else existing.set(key, child);
    }
    let top = layout.offset;
    for (let index = layout.start; index < layout.end; index += 1) {
      const segment = transcriptSegmentAt(transcript, index);
      if (!segment) continue;
      const key = transcriptRowKey(segment);
      let item = existing.get(key);
      if (!item) {
        item = this.createSegment(segment, false);
        item.dataset.rowKey = key;
        list.append(item);
      } else {
        this.updateSegment(item, segment, false);
      }
      item.style.top = `${top}px`;
      top += this.rowHeightAt(transcript, index);
    }
  }

  private createSegment(segment: TranscriptSegment, preview: boolean): HTMLElement {
    const item = document.createElement("li");
    if (!preview) item.dataset.rowKey = transcriptRowKey(segment);
    const timestamp = document.createElement("time");
    item.append(timestamp);
    this.updateSegment(item, segment, preview);
    return item;
  }

  private updateSegment(item: HTMLElement, segment: TranscriptSegment, preview: boolean): void {
    item.className = `transcript-segment${segment.isFinal ? "" : " provisional"}`;
    const timestamp = item.querySelector("time") ?? item.appendChild(document.createElement("time"));
    const stamp = segment.isFinal ? formatTranscriptTimestamp(segment.startMicros) : "Live";
    if (timestamp.textContent !== stamp) timestamp.textContent = stamp;
    const translated = this.presentation.translationFor(segment);
    const signature = [
      segment.text,
      segment.sourceLanguage,
      segment.isFinal,
      this.presentation.outputMode(),
      this.presentation.translationTarget(),
      translated?.phase ?? "",
      translated?.phase === "ready" ? translated.text : "",
      this.presentation.isTranslationPending(segment)
    ].join("\n");
    if (item.dataset.captionSignature === signature && item.querySelector(".transcript-copy")) return;
    item.dataset.captionSignature = signature;
    item.querySelector(".transcript-copy")?.remove();
    this.appendCaption(item, segment);
    if (preview) item.dataset.rowKey = transcriptRowKey(segment);
  }

  private appendCaption(item: HTMLElement, segment: TranscriptSegment): void {
    const copy = document.createElement("span");
    copy.className = "transcript-copy";
    const original = document.createElement("span");
    original.className = "transcript-text transcript-original";
    original.lang = segment.sourceLanguage === "auto" ? "" : segment.sourceLanguage;
    original.textContent = segment.text;
    const mode = this.presentation.outputMode();
    const translated = this.presentation.translationFor(segment);
    const targetLanguage = this.presentation.translationTarget();
    const targetLabel = languageLabel(targetLanguage);

    if (mode === "original") {
      copy.append(original);
      item.append(copy);
      return;
    }

    const translation = document.createElement("span");
    translation.className = "transcript-text transcript-translation";
    translation.lang = targetLanguage;
    if (translated?.phase === "ready") translation.textContent = translated.text;

    if (mode === "both") copy.append(original);
    if (translated?.phase === "ready") {
      copy.append(translation);
    } else {
      if (mode === "translated") {
        original.classList.add("translation-fallback");
        copy.append(original);
      }
      const note = document.createElement("span");
      note.className = "transcript-translation-state";
      note.textContent = translated?.phase === "failed"
        ? `${targetLabel} unavailable · showing original`
        : this.presentation.isTranslationPending(segment)
          ? `Translating to ${targetLabel}…`
          : `${targetLabel} translator is not ready`;
      copy.append(note);
    }
    item.append(copy);
  }
}

function transcriptSegmentCount(transcript: TranscriptSnapshot): number {
  return transcript.committed.length + (transcript.provisional ? 1 : 0);
}

function transcriptSegmentAt(
  transcript: TranscriptSnapshot,
  index: number
): TranscriptSegment | undefined {
  if (index < transcript.committed.length) return transcript.committed[index];
  if (transcript.provisional && index === transcript.committed.length) return transcript.provisional;
  return undefined;
}
