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

/** Prefix offsets for transcript rows. Lookups do not walk the session. */
export class TranscriptRowIndex {
  private readonly offsets: number[] = [0];

  count(): number {
    return Math.max(0, this.offsets.length - 1);
  }

  total(): number {
    return this.offsets[this.offsets.length - 1] ?? 0;
  }

  offsetAt(index: number): number {
    if (index <= 0) return 0;
    if (index >= this.offsets.length) return this.total();
    return this.offsets[index] ?? 0;
  }

  reset(): void {
    this.offsets.length = 1;
    this.offsets[0] = 0;
  }

  grow(count: number, heightAt: (index: number) => number): void {
    if (count < this.count()) {
      this.offsets.length = count + 1;
      return;
    }
    while (this.count() < count) {
      const index = this.count();
      const height = Math.max(1, heightAt(index));
      this.offsets.push(this.total() + height);
    }
  }

  setHeight(index: number, height: number): boolean {
    if (index < 0 || index >= this.count()) return false;
    const next = Math.max(1, height);
    const current = this.offsetAt(index + 1) - this.offsetAt(index);
    const delta = next - current;
    if (delta === 0) return false;
    for (let cursor = index + 1; cursor < this.offsets.length; cursor += 1) {
      this.offsets[cursor] = (this.offsets[cursor] ?? 0) + delta;
    }
    return true;
  }

  firstRowAt(scrollTop: number): number {
    const count = this.count();
    if (count <= 0) return 0;
    const target = Math.max(0, scrollTop);
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.offsetAt(mid + 1) <= target) low = mid + 1;
      else high = mid;
    }
    return Math.min(low, count - 1);
  }

  window(scrollTop: number, viewportHeight: number): TranscriptLayoutWindow {
    const count = this.count();
    if (count <= 0) return { start: 0, end: 0, offset: 0, total: 0 };
    const viewport = Math.max(viewportHeight, 1);
    const firstVisible = this.firstRowAt(scrollTop);
    const start = Math.max(0, firstVisible - TRANSCRIPT_OVERSCAN);
    const viewportEnd = Math.max(0, scrollTop) + viewport;
    let end = firstVisible;
    while (
      end < count
      && end - start < TRANSCRIPT_MAX_RENDERED_ROWS
      && this.offsetAt(end) < viewportEnd
    ) {
      end += 1;
    }
    if (end === firstVisible && end < count) end += 1;
    const overscanEnd = Math.min(count, end + TRANSCRIPT_OVERSCAN, start + TRANSCRIPT_MAX_RENDERED_ROWS);
    return {
      start,
      end: overscanEnd,
      offset: this.offsetAt(start),
      total: this.total()
    };
  }
}

export function transcriptAnchorAfterResize(
  followLatest: boolean,
  anchorIndex: number,
  anchorOffset: number,
  index: TranscriptRowIndex,
  viewportHeight: number
): number {
  if (followLatest) return Math.max(0, index.total() - Math.max(viewportHeight, 1));
  return Math.max(0, index.offsetAt(anchorIndex) + anchorOffset);
}

export function transcriptLayoutWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  heightAt: (index: number) => number = () => TRANSCRIPT_ROW_HEIGHT
): TranscriptLayoutWindow {
  const index = new TranscriptRowIndex();
  index.grow(count, heightAt);
  return index.window(scrollTop, viewportHeight);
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
  private readonly rowIndex = new TranscriptRowIndex();
  private readonly rowKeys: string[] = [];
  private followLatest = true;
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
    this.followLatest = shouldFollowLatest;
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
      this.followLatest = follow;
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
    this.syncRowIndex(transcript);
    const layout = this.rowIndex.window(scrollTop, viewport);
    this.paintTranscriptRows(list, transcript, layout);
  }

  private syncRowIndex(transcript: TranscriptSnapshot): void {
    const count = transcriptSegmentCount(transcript);
    const previous = this.rowIndex.count();
    const prefixStable = previous === 0
      || this.rowKeyAt(transcript, previous - 1) === this.rowKeys[previous - 1];
    if (!prefixStable || count < previous) {
      this.rowIndex.reset();
      this.rowKeys.length = 0;
      this.rowIndex.grow(count, (index) => this.rowHeightAt(transcript, index));
      for (let index = 0; index < count; index += 1) this.rowKeys[index] = this.rowKeyAt(transcript, index);
      return;
    }
    if (count > previous) {
      this.rowIndex.grow(count, (index) => this.rowHeightAt(transcript, index));
    }
    for (let index = Math.max(0, previous - 1); index < count; index += 1) {
      this.rowKeys[index] = this.rowKeyAt(transcript, index);
    }
  }

  private rowKeyAt(transcript: TranscriptSnapshot, index: number): string {
    const segment = transcriptSegmentAt(transcript, index);
    return segment ? transcriptRowKey(segment) : "";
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
      const anchorIndex = this.rowIndex.firstRowAt(list.scrollTop);
      const anchorOffset = list.scrollTop - this.rowIndex.offsetAt(anchorIndex);
      const follow = this.followLatest;
      let changed = false;
      for (const item of list.querySelectorAll<HTMLElement>(":scope > .transcript-segment")) {
        const key = item.dataset.rowKey;
        const index = Number(item.dataset.rowIndex);
        const height = item.offsetHeight;
        if (!key || !Number.isInteger(index) || height <= 0 || this.rowHeights.get(key) === height) continue;
        this.rowHeights.set(key, height);
        changed = this.rowIndex.setHeight(index, height) || changed;
      }
      if (!changed) return;
      const transcript = this.paintedTranscripts.get(list);
      if (!transcript) return;
      const viewport = list.clientHeight || 320;
      const scrollTop = transcriptAnchorAfterResize(
        follow,
        anchorIndex,
        anchorOffset,
        this.rowIndex,
        viewport
      );
      list.scrollTop = scrollTop;
      this.paintTranscriptWindow(list, transcript, scrollTop, viewport);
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
      item.dataset.rowIndex = String(index);
      item.style.top = `${this.rowIndex.offsetAt(index)}px`;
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
