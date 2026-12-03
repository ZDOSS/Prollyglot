import { translationStatusForRoute } from "./translation-catalog.ts";
import {
  supportedTranslationLanguage,
  type TranslationLanguage
} from "./language-catalog.ts";
import { isExpectedTranslationCancellation } from "./translation-scheduler.ts";
import type { TranslationService } from "./translation.ts";
import { LatestPublisher } from "./latest-publisher.ts";
import { captionRowKey } from "./caption-rows.ts";
import type {
  CaptionOutputMode,
  CaptionPresentationEntry,
  CaptionPresentationFrame,
  TranscriptSegment,
  TranscriptSnapshot,
  TranslationCatalogStatus
} from "./types";

const MAX_OVERLAY_SEGMENTS = 4;
const OVERLAY_CONTEXT_GAP_MICROS = 5_000_000;
const MAX_RECENT_FINAL_TRANSLATIONS = 8;
export const CAPTION_WORK_LIMIT = MAX_RECENT_FINAL_TRANSLATIONS;
const LIVE_TRANSLATION_DELAY_MS = 420;
const LIVE_TRANSLATION_INTERVAL_MS = 900;
const LIVE_TRANSLATION_MIN_CHARACTERS = 4;

type TranslationState =
  | { phase: "ready"; text: string }
  | { phase: "failed"; message: string };

interface StoredTranslation {
  generation: number;
  sourceText: string;
  text: string;
}

interface UtteranceRecord {
  generation: number;
  sourceText: string;
  translation?: StoredTranslation;
  failure?: { generation: number; message: string };
}

interface InflightTranslation {
  utteranceId: number;
  generation: number;
  sourceText: string;
  sessionId: string;
  targetLanguage: TranslationLanguage;
  epoch: number;
}

export interface CaptionTranslationClient {
  readonly id: string;
  prepare(sourceLanguage: TranslationLanguage, targetLanguage: TranslationLanguage): Promise<void>;
  translate(request: {
    sourceRevision: number;
    workloadProfile: "captionLive" | "captionFinal";
    sourceLanguage: TranslationLanguage;
    targetLanguage: TranslationLanguage;
    text: string;
    coalesceKey: string;
  }): Promise<string>;
  close(reason: string): void;
  isActive(): boolean;
}

export interface PresentationEpoch {
  sessionId: number;
  runtimeRevision: number;
}

export class CaptionOutputController {
  private readonly openTranslator: () => CaptionTranslationClient;
  private readonly reportError: (message: string) => void;
  private readonly reportDiagnostic: (message: string) => void;
  private transcript: TranscriptSnapshot = { revision: 0, committed: [] };
  private mode: CaptionOutputMode = "original";
  private targetLanguage: TranslationLanguage = "en";
  private catalog: TranslationCatalogStatus;
  private readonly utterances = new Map<number, UtteranceRecord>();
  private readonly pending = new Map<number, InflightTranslation>();
  private translationActive = true;
  private session?: CaptionTranslationClient;
  private liveCandidate?: TranscriptSegment;
  private liveRequest?: InflightTranslation;
  private liveReadyAtMs = 0;
  private lastLiveStartedAtMs = 0;
  private liveTimer?: ReturnType<typeof setTimeout>;
  private translationEpoch = 1;
  private presentationEpoch?: PresentationEpoch;
  private presentationRevision = 0;
  private readableAtMs = 0;
  private readableSignature = "";
  private readonly presentationPublisher: LatestPublisher<CaptionPresentationFrame>;

  constructor(
    catalogSource: {
      snapshot(): TranslationCatalogStatus;
      subscribe(listener: (catalog: TranslationCatalogStatus) => void): () => void;
    },
    openTranslator: () => CaptionTranslationClient,
    publishPresentation: (frame: CaptionPresentationFrame) => Promise<void>,
    reportError: (message: string) => void,
    reportDiagnostic: (message: string) => void = () => undefined
  ) {
    this.openTranslator = openTranslator;
    this.reportError = reportError;
    this.reportDiagnostic = reportDiagnostic;
    this.presentationPublisher = new LatestPublisher(publishPresentation, (error) => {
      this.reportError(error instanceof Error ? error.message : String(error));
    });
    this.catalog = catalogSource.snapshot();
    catalogSource.subscribe((catalog) => {
      const recovered = catalog.models.some((model) => {
        const previousPhase = this.catalog.models.find(
          ({ modelId }) => modelId === model.modelId
        )?.phase;
        return model.phase === "ready"
          && (previousPhase === "failed" || previousPhase === "corrupt");
      });
      if (recovered) {
        for (const record of this.utterances.values()) record.failure = undefined;
      }
      this.catalog = catalog;
      this.scheduleTranslations();
      this.publish();
    });
  }

  static fromService(
    service: TranslationService,
    publishPresentation: (frame: CaptionPresentationFrame) => Promise<void>,
    reportError: (message: string) => void,
    reportDiagnostic: (message: string) => void = () => undefined
  ): CaptionOutputController {
    return new CaptionOutputController(
      service,
      () => service.openSession("captions"),
      publishPresentation,
      reportError,
      reportDiagnostic
    );
  }

  outputMode(): CaptionOutputMode {
    return this.mode;
  }

  translationTarget(): TranslationLanguage {
    return this.targetLanguage;
  }

  setPresentationEpoch(epoch: PresentationEpoch | undefined): void {
    if (!epoch) {
      if (!this.presentationEpoch) return;
      this.presentationEpoch = undefined;
      this.closeSession("The caption presentation session stopped.");
      return;
    }

    if (this.presentationEpoch?.sessionId !== epoch.sessionId) {
      const replacingActiveSession = this.presentationEpoch !== undefined;
      this.closeSession("A newer caption presentation session started.");
      if (replacingActiveSession) {
        this.transcript = { revision: this.transcript.revision, committed: [] };
        this.utterances.clear();
        this.pending.clear();
      }
      this.presentationRevision = 0;
      this.readableAtMs = 0;
      this.readableSignature = "";
    }
    this.presentationEpoch = { ...epoch };
    this.publish();
  }

  prepare(sourceLanguage: TranslationLanguage): Promise<void> {
    if (!this.translationEnabled()
      || sourceLanguage === this.targetLanguage
      || !this.translationModelUsable(sourceLanguage)) {
      return Promise.resolve();
    }
    return this.ensureSession().prepare(sourceLanguage, this.targetLanguage);
  }

  setTranslationActive(active: boolean): void {
    if (this.translationActive === active) return;
    this.translationActive = active;
    if (!active) this.closeSession("Audio-caption translation paused.");
    else this.scheduleTranslations();
    this.publish();
  }

  setOutputMode(mode: CaptionOutputMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (mode === "original") {
      this.closeSession("Translated caption output was disabled.");
    } else {
      this.scheduleTranslations();
    }
    this.publish();
  }

  setTranslationTarget(targetLanguage: TranslationLanguage): void {
    if (this.targetLanguage === targetLanguage) return;
    this.targetLanguage = targetLanguage;
    this.discardTranslations("The caption translation language changed.");
    this.scheduleTranslations();
    this.publish();
  }

  updateTranscript(transcript: TranscriptSnapshot): void {
    this.transcript = transcript;
    if (transcript.committed.length === 0 && !transcript.provisional) {
      this.discardTranslations("The caption transcript was cleared.");
      this.publish();
      return;
    }

    for (const segment of captionWorkSegments(transcript)) this.syncUtterance(segment);
    const provisional = transcript.provisional;
    if (!provisional) {
      this.liveCandidate = undefined;
      this.cancelLiveTimer();
    } else {
      this.considerLive(provisional);
    }
    this.scheduleTranslations();
    this.publish();
  }

  translationFor(segment: TranscriptSegment): TranslationState | undefined {
    const record = this.utterances.get(segment.utteranceId);
    if (record?.translation?.text) return { phase: "ready", text: record.translation.text };
    if (record?.failure && record.failure.generation === record.generation) {
      return { phase: "failed", message: record.failure.message };
    }
    return undefined;
  }

  isTranslationPending(segment: TranscriptSegment): boolean {
    if (!this.translationEnabled()) return false;
    const record = this.utterances.get(segment.utteranceId);
    if (record?.translation?.text) return false;
    if (record?.failure && record.failure.generation === record.generation) return false;
    return this.liveRequest?.utteranceId === segment.utteranceId
      || this.pending.has(segment.utteranceId)
      || this.liveCandidate?.utteranceId === segment.utteranceId;
  }

  entries(): CaptionPresentationEntry[] {
    const sessionId = this.presentationEpoch?.sessionId ?? 0;
    return recentCaptionSegments(this.transcript).map((segment) => {
      const translation = this.translationFor(segment);
      return {
        key: captionRowKey(sessionId, segment.utteranceId),
        sourceLanguage: segment.sourceLanguage,
        original: segment.text,
        translation: translation?.phase === "ready" ? translation.text : undefined,
        translationPending: this.isTranslationPending(segment),
        isFinal: segment.isFinal
      };
    });
  }

  private considerLive(provisional: TranscriptSegment): void {
    const sourceLanguage = supportedSourceLanguage(provisional.sourceLanguage);
    const record = this.utterances.get(provisional.utteranceId);
    const usable = Boolean(sourceLanguage
      && sourceLanguage !== this.targetLanguage
      && this.translationModelUsable(sourceLanguage));
    const current = this.translationMatchesCurrent(record, provisional.text);
    const sameRequest = this.sameInflight(this.liveRequest, provisional.utteranceId, record, provisional.text)
      || this.sameInflight(this.pending.get(provisional.utteranceId), provisional.utteranceId, record, provisional.text);
    if (
      !this.translationEnabled()
      || !usable
      || provisional.text.trim().length < LIVE_TRANSLATION_MIN_CHARACTERS
      || current
      || sameRequest
    ) return;

    const replacingSameUtterance = this.liveCandidate?.utteranceId === provisional.utteranceId;
    this.liveCandidate = provisional;
    if (!replacingSameUtterance) {
      this.liveReadyAtMs = Math.max(
        Date.now() + LIVE_TRANSLATION_DELAY_MS,
        this.lastLiveStartedAtMs + LIVE_TRANSLATION_INTERVAL_MS
      );
    }
    this.armLiveTimer();
  }

  private scheduleTranslations(): void {
    if (!this.translationEnabled()) return;
    const session = this.ensureSession();
    for (const segment of this.transcript.committed.slice(-MAX_RECENT_FINAL_TRANSLATIONS)) {
      const sourceLanguage = supportedSourceLanguage(segment.sourceLanguage);
      const record = this.syncUtterance(segment);
      if (
        !sourceLanguage
        || sourceLanguage === this.targetLanguage
        || !this.translationModelUsable(sourceLanguage)
        || this.translationMatchesCurrent(record, segment.text)
        || record.failure?.generation === record.generation
        || this.sameInflight(this.pending.get(segment.utteranceId), segment.utteranceId, record, segment.text)
        || this.sameInflight(this.liveRequest, segment.utteranceId, record, segment.text)
      ) continue;
      const inflight = {
        utteranceId: segment.utteranceId,
        generation: record.generation,
        sourceText: segment.text,
        sessionId: session.id,
        targetLanguage: this.targetLanguage,
        epoch: this.translationEpoch
      };
      this.pending.set(segment.utteranceId, inflight);
      void this.translateFinal(session, segment, sourceLanguage, inflight);
    }
    this.armLiveTimer();
  }

  private async translateFinal(
    session: CaptionTranslationClient,
    segment: TranscriptSegment,
    sourceLanguage: TranslationLanguage,
    inflight: InflightTranslation
  ): Promise<void> {
    const startedAtMs = Date.now();
    try {
      const text = await session.translate({
        sourceRevision: this.transcript.revision,
        workloadProfile: "captionFinal",
        sourceLanguage,
        targetLanguage: inflight.targetLanguage,
        text: inflight.sourceText,
        coalesceKey: `caption-final:${inflight.utteranceId}`
      });
      if (this.canAccept(session.id, inflight.targetLanguage, inflight.epoch)) {
        this.acceptTranslation(inflight.utteranceId, inflight.generation, inflight.sourceText, text);
      }
    } catch (error) {
      if (!isExpectedTranslationCancellation(error) && this.canAccept(session.id, inflight.targetLanguage, inflight.epoch)) {
        this.recordFailure(inflight, error instanceof Error ? error.message : String(error));
        const message = error instanceof Error ? error.message : String(error);
        this.reportError(`Translation stopped: ${message}`);
      }
    } finally {
      this.clearInflight(this.pending, inflight);
      this.reportDiagnostic(
        `${sourceLanguage} to ${inflight.targetLanguage} final caption settled in ${Date.now() - startedAtMs} ms.`
      );
      this.publish();
    }
  }

  private armLiveTimer(): void {
    if (!this.liveCandidate || this.liveTimer !== undefined || !this.translationEnabled()) return;
    const delay = Math.max(0, this.liveReadyAtMs - Date.now());
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      const candidate = this.liveCandidate;
      this.liveCandidate = undefined;
      if (candidate) void this.translateLive(candidate);
    }, delay);
  }

  private async translateLive(segment: TranscriptSegment): Promise<void> {
    const sourceLanguage = supportedSourceLanguage(segment.sourceLanguage);
    const record = this.utterances.get(segment.utteranceId) ?? this.syncUtterance(segment);
    if (
      !sourceLanguage
      || sourceLanguage === this.targetLanguage
      || !this.translationModelUsable(sourceLanguage)
      || !this.translationEnabled()
    ) return;
    const session = this.ensureSession();
    const inflight: InflightTranslation = {
      utteranceId: segment.utteranceId,
      generation: record.generation,
      sourceText: segment.text,
      sessionId: session.id,
      targetLanguage: this.targetLanguage,
      epoch: this.translationEpoch
    };
    this.liveRequest = inflight;
    this.lastLiveStartedAtMs = Date.now();
    this.publish();
    try {
      const text = await session.translate({
        sourceRevision: this.transcript.revision,
        workloadProfile: "captionLive",
        sourceLanguage,
        targetLanguage: inflight.targetLanguage,
        text: inflight.sourceText,
        coalesceKey: `caption-live:${inflight.utteranceId}`
      });
      if (this.canAccept(session.id, inflight.targetLanguage, inflight.epoch) && this.utteranceStillPresent(inflight.utteranceId)) {
        this.acceptTranslation(inflight.utteranceId, inflight.generation, inflight.sourceText, text);
      }
    } catch (error) {
      if (!isExpectedTranslationCancellation(error)) {
        const message = error instanceof Error ? error.message : String(error);
        this.reportDiagnostic(`Live translation attempt stopped: ${message}`);
      }
    } finally {
      if (
        this.liveRequest?.utteranceId === inflight.utteranceId
        && this.liveRequest.generation === inflight.generation
        && this.liveRequest.sessionId === inflight.sessionId
        && this.liveRequest.epoch === inflight.epoch
      ) {
        this.liveRequest = undefined;
      }
      const current = this.transcript.provisional;
      if (
        current
        && current.utteranceId === inflight.utteranceId
        && this.translationEnabled()
        && this.session?.id === session.id
        && this.targetLanguage === inflight.targetLanguage
        && current.text !== inflight.sourceText
      ) {
        this.liveCandidate = current;
        this.liveReadyAtMs = Math.max(
          Date.now() + 120,
          this.lastLiveStartedAtMs + LIVE_TRANSLATION_INTERVAL_MS
        );
        this.armLiveTimer();
      }
      this.publish();
    }
  }

  private syncUtterance(segment: TranscriptSegment): UtteranceRecord {
    const existing = this.utterances.get(segment.utteranceId);
    if (!existing) {
      const created = { generation: 1, sourceText: segment.text };
      this.utterances.set(segment.utteranceId, created);
      return created;
    }
    if (existing.sourceText !== segment.text) {
      existing.generation += 1;
      existing.sourceText = segment.text;
    }
    return existing;
  }

  private acceptTranslation(
    utteranceId: number,
    generation: number,
    sourceText: string,
    text: string
  ): void {
    const record = this.utterances.get(utteranceId);
    if (!record) return;
    const current = record.translation;
    if (current && generation < current.generation) return;
    if (current && generation === current.generation && current.sourceText !== sourceText) return;
    record.translation = { generation, sourceText, text };
    if (record.failure && record.failure.generation <= generation) record.failure = undefined;
  }

  private recordFailure(inflight: InflightTranslation, message: string): void {
    const record = this.utterances.get(inflight.utteranceId);
    if (!record || record.generation !== inflight.generation) return;
    if (record.translation && record.translation.generation >= inflight.generation) return;
    record.failure = { generation: inflight.generation, message };
  }

  private translationMatchesCurrent(record: UtteranceRecord | undefined, sourceText: string): boolean {
    return record?.translation?.generation === record?.generation
      && record?.translation?.sourceText === sourceText;
  }

  private sameInflight(
    inflight: InflightTranslation | undefined,
    utteranceId: number,
    record: UtteranceRecord | undefined,
    sourceText: string
  ): boolean {
    return inflight?.utteranceId === utteranceId
      && inflight.generation === record?.generation
      && inflight.sourceText === sourceText
      && inflight.targetLanguage === this.targetLanguage;
  }

  private discardTranslations(reason: string): void {
    this.translationEpoch += 1;
    this.utterances.clear();
    this.closeSession(reason);
  }

  private canAccept(
    sessionId: string,
    targetLanguage: TranslationLanguage,
    epoch: number
  ): boolean {
    return this.translationEpoch === epoch
      && this.session?.id === sessionId
      && this.targetLanguage === targetLanguage;
  }

  private clearInflight(pending: Map<number, InflightTranslation>, inflight: InflightTranslation): void {
    const current = pending.get(inflight.utteranceId);
    if (
      current
      && current.generation === inflight.generation
      && current.sessionId === inflight.sessionId
      && current.sourceText === inflight.sourceText
    ) pending.delete(inflight.utteranceId);
  }

  private utteranceStillPresent(utteranceId: number): boolean {
    return this.transcript.provisional?.utteranceId === utteranceId
      || this.utterances.has(utteranceId);
  }

  private ensureSession(): CaptionTranslationClient {
    if (this.session && !this.session.isActive()) this.session = undefined;
    this.session ??= this.openTranslator();
    return this.session;
  }

  private closeSession(reason: string): void {
    this.cancelLiveTimer();
    this.liveCandidate = undefined;
    this.liveRequest = undefined;
    this.pending.clear();
    this.session?.close(reason);
    this.session = undefined;
  }

  private cancelLiveTimer(): void {
    if (this.liveTimer !== undefined) clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
  }

  private translationModelUsable(sourceLanguage: TranslationLanguage): boolean {
    const phase = translationStatusForRoute(
      this.catalog,
      sourceLanguage,
      this.targetLanguage
    )?.phase;
    return phase === "ready" || phase === "loading";
  }

  private translationEnabled(): boolean {
    return this.translationActive && this.mode !== "original";
  }

  private publish(): void {
    const epoch = this.presentationEpoch;
    if (!epoch) return;
    const entries = this.entries();
    const signature = JSON.stringify([
      this.mode,
      this.mode === "original" ? undefined : this.targetLanguage,
      entries.map((entry) => [
        entry.key,
        entry.original,
        entry.translation,
        entry.translationPending,
        entry.isFinal
      ])
    ]);
    if (entries.length > 0 && signature !== this.readableSignature) {
      this.readableSignature = signature;
      this.readableAtMs = Date.now();
    } else if (entries.length === 0) {
      this.readableSignature = "";
      this.readableAtMs = 0;
    }
    this.presentationRevision += 1;
    this.presentationPublisher.publish({
      ...epoch,
      presentationRevision: this.presentationRevision,
      phase: entries.length === 0
        ? "cleared"
        : entries.some(({ isFinal }) => !isFinal) ? "active" : "holding",
      readableAtMs: this.readableAtMs,
      mode: this.mode,
      targetLanguage: this.mode === "original" ? undefined : this.targetLanguage,
      entries
    });
  }
}

export function captionWorkSegments(snapshot: TranscriptSnapshot): TranscriptSegment[] {
  const ordered: TranscriptSegment[] = [];
  const seen = new Set<number>();
  const consider = (segment: TranscriptSegment | undefined) => {
    if (!segment || seen.has(segment.utteranceId)) return;
    if (ordered.length >= CAPTION_WORK_LIMIT) return;
    seen.add(segment.utteranceId);
    ordered.push(segment);
  };
  for (const segment of recentCaptionSegments(snapshot)) consider(segment);
  for (const segment of snapshot.committed.slice(-MAX_RECENT_FINAL_TRANSLATIONS)) consider(segment);
  return ordered;
}

export function supportedSourceLanguage(language: string): TranslationLanguage | undefined {
  return supportedTranslationLanguage(language);
}

export function recentCaptionSegments(snapshot: TranscriptSnapshot): TranscriptSegment[] {
  const recent: TranscriptSegment[] = [];
  let nextStart: number | undefined;
  if (snapshot.provisional?.text.trim()) {
    recent.push(snapshot.provisional);
    nextStart = snapshot.provisional.startMicros;
  }
  for (let index = snapshot.committed.length - 1; index >= 0; index -= 1) {
    const committed = snapshot.committed[index];
    if (!committed || recent.length >= MAX_OVERLAY_SEGMENTS) break;
    if (nextStart !== undefined && nextStart - committed.endMicros > OVERLAY_CONTEXT_GAP_MICROS) break;
    recent.push(committed);
    nextStart = committed.startMicros;
  }
  return recent.reverse();
}
