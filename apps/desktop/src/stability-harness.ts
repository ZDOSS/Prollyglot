import "./styles.css";

import {
  CaptionOutputController,
  type CaptionTranslationClient
} from "./caption-output";
import { TranscriptPanel } from "./transcript-panel";
import { applyTranscriptUpdate } from "./transcript-document";
import { TRANSLATION_MODELS } from "./translation-catalog";
import { transcriptViewIsShown, initialWorkspaceNavigation, reduceWorkspaceNavigation } from "./workspace-navigation";
import type {
  CaptionOutputMode,
  CaptionPresentationFrame,
  TranscriptSegment,
  TranscriptSnapshot,
  TranscriptUpdate,
  TranslationCatalogStatus
} from "./types";

interface OverlayPreview {
  setPresentation: (frame: CaptionPresentationFrame) => void;
}

interface PendingTranslation {
  text: string;
  resolve: (text: string) => void;
}

interface UpdateSample {
  index: number;
  ops: number;
  ms: number;
}

export interface StabilityReport {
  updates: number;
  maxOps: number;
  maxMs: number;
  firstMaxOps: number;
  lastMaxOps: number;
  firstMaxMs: number;
  lastMaxMs: number;
  translatingAfterTranslation: boolean;
  maxOverlayRows: number;
  hiddenMutations: number;
  visibleSegments: number;
  visibleMaxOps: number;
}

interface StabilityApi {
  advance(ms: number): void;
  partial(utteranceId: number, text: string): void;
  finalize(utteranceId: number, text: string): void;
  resolve(sourceText: string, translated: string): void;
  pending(): string[];
  clear(): void;
  setMode(mode: CaptionOutputMode): void;
  setControlHidden(hidden: boolean): void;
  setTranscriptShown(shown: boolean): void;
  overlayRows(): number;
  translatingAfterTranslation(): boolean;
  hiddenMutations(): number;
  visibleSegments(): number;
  transcriptText(): string;
  settle(): Promise<void>;
  runLongStream(): Promise<StabilityReport>;
}

declare global {
  interface Window {
    __PROLLYGLOT_STABILITY__?: StabilityApi;
    __PROLLYGLOT_OVERLAY_PREVIEW__?: OverlayPreview;
  }
}

const SIMULATED_UTTERANCES = 300;
const SIMULATED_STEP_MICROS = 2_000_000;

class ScriptedTranslator implements CaptionTranslationClient {
  readonly id = "stability-captions";
  readonly requests: PendingTranslation[] = [];
  auto = false;

  prepare(): Promise<void> {
    return Promise.resolve();
  }

  translate(request: { text: string }): Promise<string> {
    if (this.auto) return Promise.resolve(fakeTranslation(request.text));
    return new Promise((resolve) => {
      this.requests.push({ text: request.text, resolve });
    });
  }

  close(): void {}

  isActive(): boolean {
    return true;
  }
}

function fakeTranslation(text: string): string {
  return `en:${text}`;
}

function readyCatalog(): TranslationCatalogStatus {
  return {
    models: TRANSLATION_MODELS.map((model) => ({
      phase: model.modelId === "Xenova/opus-mt-es-en" ? "ready" : "notInstalled",
      kind: model.kind,
      sourceLanguages: [...model.sourceLanguages],
      targetLanguages: [...model.targetLanguages],
      modelId: model.modelId,
      displayName: model.displayName,
      license: model.license,
      downloadedBytes: model.totalBytes,
      totalBytes: model.totalBytes
    }))
  };
}

function segment(utteranceId: number, text: string, isFinal: boolean, endMicros: number): TranscriptSegment {
  return {
    utteranceId,
    startMicros: Math.max(0, endMicros - 800_000),
    endMicros,
    sourceLanguage: "es",
    text,
    isFinal
  };
}

function overlayDocument(): Document {
  const frame = document.querySelector<HTMLIFrameElement>("#overlay-frame");
  const doc = frame?.contentDocument;
  if (!doc) throw new Error("The caption overlay frame is not available.");
  return doc;
}

function overlayPreview(): OverlayPreview {
  const preview = document.querySelector<HTMLIFrameElement>("#overlay-frame")
    ?.contentWindow
    ?.__PROLLYGLOT_OVERLAY_PREVIEW__;
  if (!preview) throw new Error("The caption overlay is not ready.");
  return preview;
}

async function waitForOverlay(): Promise<void> {
  const frame = document.querySelector<HTMLIFrameElement>("#overlay-frame");
  if (!frame) throw new Error("Missing overlay frame.");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (frame.contentWindow?.__PROLLYGLOT_OVERLAY_PREVIEW__) return;
    await new Promise((resolve) => window.setTimeout(resolve, 20));
  }
  throw new Error("The caption overlay did not publish its preview hook.");
}

function installClock(): { advance: (ms: number) => void } {
  let now = Date.now();
  let nextId = 1;
  const pending = new Map<number, { at: number; cb: () => void }>();
  Date.now = () => now;
  window.setTimeout = ((callback: TimerHandler, delay?: number) => {
    const id = nextId++;
    pending.set(id, {
      at: now + (delay ?? 0),
      cb: () => {
        if (typeof callback === "function") callback();
      }
    });
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    if (id !== undefined) pending.delete(id);
  }) as typeof window.clearTimeout;
  return {
    advance(ms: number) {
      now += ms;
      const due = [...pending.entries()]
        .filter(([, timer]) => timer.at <= now)
        .sort((left, right) => left[1].at - right[1].at);
      for (const [id, timer] of due) {
        pending.delete(id);
        timer.cb();
      }
    }
  };
}

async function boot(): Promise<void> {
  await waitForOverlay();
  const clock = installClock();
  const translator = new ScriptedTranslator();
  const catalog = readyCatalog();
  const controller = new CaptionOutputController(
    { snapshot: () => catalog, subscribe: () => () => undefined },
    () => translator,
    async (frame) => {
      overlayPreview().setPresentation(frame);
    },
    () => undefined
  );
  controller.setPresentationEpoch({ sessionId: 2, runtimeRevision: 2 });
  controller.setOutputMode("both");

  const transcriptHost = document.querySelector<HTMLElement>("#transcript-host");
  if (!transcriptHost) throw new Error("Missing transcript host.");
  const panel = new TranscriptPanel(transcriptHost, {
    outputMode: () => controller.outputMode(),
    translationTarget: () => controller.translationTarget(),
    translationFor: (item) => controller.translationFor(item),
    isTranslationPending: (item) => controller.isTranslationPending(item)
  }, {
    clear: async () => undefined,
    reportError: () => undefined,
    setFollowLatest: () => undefined
  });

  let snapshot: TranscriptSnapshot = { revision: 0, committed: [] };
  let navigation = reduceWorkspaceNavigation(initialWorkspaceNavigation("full"), {
    type: "navigate",
    destination: "captions"
  });
  let hiddenMutations = 0;
  let translatingAfterTranslation = false;
  const translatedKeys = new Set<string>();
  let maxOverlayRows = 0;
  const transcriptObserver = new MutationObserver((records) => {
    if (!transcriptViewIsShown(navigation, false)) hiddenMutations += records.length;
  });
  transcriptObserver.observe(transcriptHost, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true
  });

  const publishTranscript = () => {
    if (!transcriptViewIsShown(navigation, false)) return;
    panel.render(transcriptHost, snapshot, { followLatest: true });
  };

  const noteOverlay = () => {
    const rows = [...overlayDocument().querySelectorAll<HTMLElement>(".caption-entry")];
    maxOverlayRows = Math.max(maxOverlayRows, rows.length);
    for (const row of rows) {
      const key = row.dataset.captionKey ?? "";
      const text = row.textContent ?? "";
      if (row.querySelector(".caption-translation:not(.caption-translation-status)")) {
        translatedKeys.add(key);
      }
      if (translatedKeys.has(key) && text.includes("Translating…")) {
        translatingAfterTranslation = true;
      }
    }
  };

  const apply = (update: TranscriptUpdate) => {
    const applied = applyTranscriptUpdate(snapshot, update);
    if (applied.status !== "applied") return;
    snapshot = applied.snapshot;
    controller.updateTranscript(snapshot);
    publishTranscript();
    noteOverlay();
  };

  const settleFrames = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
    for (let frame = 0; frame < 3; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    }
  };

  const measure = async (run: () => void): Promise<{ ops: number; ms: number }> => {
    let ops = 0;
    const observer = new MutationObserver((records) => {
      ops += records.length;
    });
    observer.observe(overlayDocument().body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true
    });
    observer.observe(transcriptHost, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true
    });
    const started = performance.now();
    run();
    await settleFrames();
    observer.disconnect();
    noteOverlay();
    return { ops, ms: performance.now() - started };
  };

  const api: StabilityApi = {
    advance: (ms) => clock.advance(ms),
    partial(utteranceId, text) {
      apply({
        kind: "partial",
        revision: snapshot.revision + 1,
        segment: segment(utteranceId, text, false, utteranceId * SIMULATED_STEP_MICROS)
      });
    },
    finalize(utteranceId, text) {
      apply({
        kind: "finalized",
        revision: snapshot.revision + 1,
        segment: segment(utteranceId, text, true, utteranceId * SIMULATED_STEP_MICROS)
      });
    },
    resolve(sourceText, translated) {
      const request = translator.requests.find((item) => item.text === sourceText);
      if (!request) throw new Error(`No translation is waiting for “${sourceText}”.`);
      translator.requests.splice(translator.requests.indexOf(request), 1);
      request.resolve(translated);
      noteOverlay();
    },
    pending: () => translator.requests.map((request) => request.text),
    clear() {
      apply({ kind: "snapshot", revision: snapshot.revision + 1, committed: [] });
    },
    setMode(mode) {
      controller.setOutputMode(mode);
      publishTranscript();
      noteOverlay();
    },
    setControlHidden(hidden) {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (hidden ? "hidden" : "visible")
      });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    setTranscriptShown(shown) {
      navigation = reduceWorkspaceNavigation(initialWorkspaceNavigation("full"), {
        type: "navigate",
        destination: shown ? "transcript" : "captions"
      });
      transcriptHost.hidden = !transcriptViewIsShown(navigation, false);
      publishTranscript();
    },
    overlayRows: () => overlayDocument().querySelectorAll(".caption-entry").length,
    translatingAfterTranslation: () => translatingAfterTranslation,
    hiddenMutations: () => hiddenMutations,
    visibleSegments: () => transcriptHost.querySelectorAll(".transcript-segment").length,
    transcriptText: () => [...transcriptHost.querySelectorAll(".transcript-segment")]
      .map((row) => row.textContent ?? "")
      .join("\n"),
    settle: () => settleFrames(),
    async runLongStream() {
      translator.auto = true;
      const samples: UpdateSample[] = [];
      api.setTranscriptShown(false);
      await Promise.resolve();
      const hiddenBefore = hiddenMutations;
      api.setMode("both");
      for (let utteranceId = 1; utteranceId <= SIMULATED_UTTERANCES; utteranceId += 1) {
        if (utteranceId === 100) api.setMode("original");
        if (utteranceId === 140) api.setMode("both");
        if (utteranceId === 180) api.clear();
        const sample = await measure(() => {
          api.finalize(utteranceId, `frase ${utteranceId} corregida`);
        });
        samples.push({ index: utteranceId, ...sample });
      }
      const hiddenDuring = hiddenMutations - hiddenBefore;
      api.setTranscriptShown(true);
      const visibleSamples: UpdateSample[] = [];
      for (let utteranceId = SIMULATED_UTTERANCES + 1; utteranceId <= SIMULATED_UTTERANCES + 20; utteranceId += 1) {
        const sample = await measure(() => {
          api.finalize(utteranceId, `frase ${utteranceId} visible`);
        });
        visibleSamples.push({ index: utteranceId, ...sample });
      }
      const first = samples.slice(0, 30);
      const last = samples.slice(-30);
      const maxOf = (items: UpdateSample[], field: "ops" | "ms") =>
        items.reduce((max, item) => Math.max(max, item[field]), 0);
      return {
        updates: samples.length,
        maxOps: maxOf(samples, "ops"),
        maxMs: maxOf(samples, "ms"),
        firstMaxOps: maxOf(first, "ops"),
        lastMaxOps: maxOf(last, "ops"),
        firstMaxMs: maxOf(first, "ms"),
        lastMaxMs: maxOf(last, "ms"),
        translatingAfterTranslation,
        maxOverlayRows,
        hiddenMutations: hiddenDuring,
        visibleSegments: api.visibleSegments(),
        visibleMaxOps: maxOf(visibleSamples, "ops")
      };
    }
  };

  window.__PROLLYGLOT_STABILITY__ = api;
  document.body.dataset.stabilityReady = "true";
}

void boot().catch((error: unknown) => {
  document.body.dataset.stabilityReady = "error";
  document.body.dataset.stabilityError = error instanceof Error ? error.message : String(error);
  console.error(error);
});
