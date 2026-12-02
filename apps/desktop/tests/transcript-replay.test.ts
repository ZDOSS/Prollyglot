import assert from "node:assert/strict";
import test from "node:test";

import { createInitialAppState, reduceAppState } from "../src/app-store.ts";
import { applyTranscriptUpdate } from "../src/transcript-document.ts";
import {
  TRANSCRIPT_MAX_RENDERED_ROWS,
  transcriptRowsToPaint
} from "../src/transcript-panel.ts";
import {
  initialWorkspaceNavigation,
  reduceWorkspaceNavigation,
  transcriptViewIsShown
} from "../src/workspace-navigation.ts";
import type { TranscriptSegment, TranscriptSnapshot } from "../src/types.ts";

function segment(utteranceId: number, text: string, isFinal: boolean): TranscriptSegment {
  return {
    utteranceId,
    startMicros: utteranceId * 1_000,
    endMicros: utteranceId * 1_000 + 800,
    sourceLanguage: "en",
    text,
    isFinal
  };
}

test("a long ASR replay keeps each update and each paint bounded", () => {
  let state = createInitialAppState();
  const history = state.transcript.committed;
  let navigation = initialWorkspaceNavigation("full");
  assert.equal(transcriptViewIsShown(navigation, false), false);

  for (let utteranceId = 0; utteranceId < 3_000; utteranceId += 1) {
    const partial = reduceAppState(state, {
      type: "transcript/applied",
      update: {
        kind: "partial",
        revision: state.transcript.revision + 1,
        segment: segment(utteranceId, "partial wording", false)
      }
    });
    assert.equal(partial.transcriptGap, undefined);
    state = partial.state;
    assert.equal(state.transcript.committed, history);

    const corrected = applyTranscriptUpdate(state.transcript, {
      kind: "partial",
      revision: state.transcript.revision + 1,
      segment: segment(utteranceId, "corrected wording", false)
    });
    assert.equal(corrected.status, "applied");
    assert.equal(corrected.segmentsTouched, 1);
    assert.equal(corrected.snapshot.committed, history);
    state = { ...state, transcript: corrected.snapshot };

    const finalized = applyTranscriptUpdate(state.transcript, {
      kind: "finalized",
      revision: state.transcript.revision + 1,
      segment: segment(utteranceId, "corrected wording.", true)
    });
    assert.equal(finalized.status, "applied");
    assert.equal(finalized.segmentsTouched, 1);
    assert.equal(finalized.snapshot.committed, history);
    state = { ...state, transcript: finalized.snapshot };

    assert.deepEqual(
      transcriptRowsToPaint(transcriptViewIsShown(navigation, false), state.transcript.committed.length, 0, 4_000),
      { start: 0, end: 0 }
    );
  }

  const transcript: TranscriptSnapshot = state.transcript;
  assert.equal(transcript.committed.length, 3_000);
  assert.equal(transcript.committed[2_999]?.text, "corrected wording.");
  assert.equal(transcript.provisional, undefined);
  const visible = transcriptRowsToPaint(true, transcript.committed.length, 0, 8_000);
  assert.ok(visible.end - visible.start <= TRANSCRIPT_MAX_RENDERED_ROWS);
  assert.ok(visible.end - visible.start > 0);

  navigation = reduceWorkspaceNavigation(navigation, { type: "navigate", destination: "transcript" });
  assert.equal(transcriptViewIsShown(navigation, false), true);
  navigation = reduceWorkspaceNavigation(navigation, { type: "navigate", destination: "captions" });
  assert.equal(transcriptViewIsShown(navigation, false), false);
  const compact = reduceWorkspaceNavigation(initialWorkspaceNavigation("compact"), {
    type: "navigate",
    destination: "transcript"
  });
  assert.equal(transcriptViewIsShown(compact, true), true);
  assert.equal(transcriptViewIsShown(compact, false), false);
});
