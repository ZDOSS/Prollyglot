import type { TranscriptSegment, TranscriptSnapshot, TranscriptUpdate } from "./types";

export interface TranscriptApplyResult {
  status: "applied" | "stale" | "gap";
  snapshot: TranscriptSnapshot;
  /** Segments copied into this update. Live updates stay at or below one. */
  segmentsTouched: number;
}

export function applyTranscriptUpdate(
  current: TranscriptSnapshot,
  update: TranscriptUpdate
): TranscriptApplyResult {
  if (update.kind === "snapshot") {
    if (update.revision < current.revision) {
      return { status: "stale", snapshot: current, segmentsTouched: 0 };
    }
    const provisional = update.provisional;
    return {
      status: "applied",
      segmentsTouched: update.committed.length + (provisional ? 1 : 0),
      snapshot: {
        revision: update.revision,
        provisional,
        committed: update.committed
      }
    };
  }

  if (update.revision <= current.revision) {
    return { status: "stale", snapshot: current, segmentsTouched: 0 };
  }
  if (update.revision !== current.revision + 1) {
    return { status: "gap", snapshot: current, segmentsTouched: 0 };
  }

  if (update.kind === "partial") {
    return {
      status: "applied",
      segmentsTouched: 1,
      snapshot: {
        revision: update.revision,
        provisional: update.segment,
        committed: current.committed
      }
    };
  }

  const segment = update.segment;
  const committed = current.committed;
  const last = committed[committed.length - 1];
  if (last?.utteranceId !== segment.utteranceId) committed.push(segment);
  else committed[committed.length - 1] = segment;
  const provisional = current.provisional?.utteranceId === segment.utteranceId
    ? undefined
    : current.provisional;
  return {
    status: "applied",
    segmentsTouched: 1,
    snapshot: {
      revision: update.revision,
      provisional,
      committed
    }
  };
}

export function transcriptUpdateFromSnapshot(snapshot: TranscriptSnapshot): TranscriptUpdate {
  return {
    kind: "snapshot",
    revision: snapshot.revision,
    provisional: snapshot.provisional,
    committed: snapshot.committed
  };
}

/**
 * Holds transcript events that arrive while a snapshot is in flight so they
 * can be applied after that snapshot instead of being dropped as a gap.
 */
export class TranscriptRecoveryQueue {
  private active = false;
  private readonly queued: TranscriptUpdate[] = [];

  isActive(): boolean {
    return this.active;
  }

  begin(): void {
    this.active = true;
  }

  enqueue(update: TranscriptUpdate): void {
    this.queued.push(update);
  }

  finish(): TranscriptUpdate[] {
    const queued = this.queued.splice(0);
    this.active = false;
    return queued;
  }
}
