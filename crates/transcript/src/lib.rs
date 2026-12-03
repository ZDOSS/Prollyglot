//! In-memory transcript state with replaceable partials and immutable finals.

use std::collections::HashSet;

use prollyglot_asr::{SpeechEvent, SpeechHypothesis};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSegment {
    pub utterance_id: u64,
    pub start_micros: u64,
    pub end_micros: u64,
    pub source_language: String,
    pub text: String,
    pub is_final: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSnapshot {
    pub revision: u64,
    pub provisional: Option<TranscriptSegment>,
    pub committed: Vec<TranscriptSegment>,
}

/// A bounded transcript change. Live captions emit one partial or one
/// finalized segment. Full snapshots are for bootstrap, clear, and recovery.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TranscriptUpdate {
    Snapshot {
        revision: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provisional: Option<TranscriptSegment>,
        committed: Vec<TranscriptSegment>,
    },
    Partial {
        revision: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        segment: Option<TranscriptSegment>,
    },
    Finalized {
        revision: u64,
        segment: TranscriptSegment,
    },
}

impl TranscriptUpdate {
    /// How many segments this event carries. Live partials and finals stay at
    /// one so playback length cannot inflate each update.
    pub fn transmitted_segments(&self) -> usize {
        match self {
            Self::Snapshot {
                committed,
                provisional,
                ..
            } => committed.len() + usize::from(provisional.is_some()),
            Self::Partial { segment, .. } => usize::from(segment.is_some()),
            Self::Finalized { .. } => 1,
        }
    }
}

#[derive(Default)]
pub struct TranscriptStore {
    snapshot: TranscriptSnapshot,
    finalized_utterances: HashSet<u64>,
}

/// Returns a bounded run of recent utterances for the live caption overlay.
///
/// Finalized utterances remain separate so the UI can give pause-based turns
/// their own visual lines. A long gap starts a new run rather than resurrecting
/// stale captions when speech resumes.
pub fn recent_caption_lines(
    snapshot: &TranscriptSnapshot,
    max_segments: usize,
    max_gap_micros: u64,
) -> Vec<String> {
    if max_segments == 0 {
        return Vec::new();
    }

    let mut recent = Vec::<&TranscriptSegment>::with_capacity(max_segments);
    let mut next_start = None;

    if let Some(provisional) = snapshot
        .provisional
        .as_ref()
        .filter(|segment| !segment.text.is_empty())
    {
        recent.push(provisional);
        next_start = Some(provisional.start_micros);
    }

    for committed in snapshot.committed.iter().rev() {
        if recent.len() >= max_segments {
            break;
        }
        if let Some(start) = next_start
            && start.saturating_sub(committed.end_micros) > max_gap_micros
        {
            break;
        }
        recent.push(committed);
        next_start = Some(committed.start_micros);
    }

    recent.reverse();
    recent
        .into_iter()
        .map(|segment| segment.text.clone())
        .collect()
}

impl TranscriptStore {
    pub fn snapshot(&self) -> &TranscriptSnapshot {
        &self.snapshot
    }

    pub fn apply(&mut self, event: SpeechEvent) -> Option<TranscriptUpdate> {
        match event {
            SpeechEvent::Partial(hypothesis) => self.apply_partial(hypothesis),
            SpeechEvent::Final(hypothesis) => self.apply_final(hypothesis),
        }
    }

    pub fn clear(&mut self) -> Option<TranscriptUpdate> {
        if self.snapshot.provisional.is_none()
            && self.snapshot.committed.is_empty()
            && self.finalized_utterances.is_empty()
        {
            return None;
        }
        self.snapshot.provisional = None;
        self.snapshot.committed.clear();
        self.finalized_utterances.clear();
        self.bump_revision();
        Some(self.snapshot_update())
    }

    /// Removes only the replaceable hypothesis when its source audio became
    /// discontinuous. Already committed transcript segments remain intact.
    pub fn discard_provisional(&mut self) -> Option<TranscriptUpdate> {
        self.snapshot.provisional.take()?;
        self.bump_revision();
        Some(TranscriptUpdate::Partial {
            revision: self.snapshot.revision,
            segment: None,
        })
    }

    fn apply_partial(&mut self, hypothesis: SpeechHypothesis) -> Option<TranscriptUpdate> {
        if self.finalized_utterances.contains(&hypothesis.utterance_id) {
            return None;
        }
        let next = segment(hypothesis, false);
        let next = (!next.text.is_empty()).then_some(next);
        if self.snapshot.provisional == next {
            return None;
        }
        self.snapshot.provisional = next;
        self.bump_revision();
        Some(TranscriptUpdate::Partial {
            revision: self.snapshot.revision,
            segment: self.snapshot.provisional.clone(),
        })
    }

    fn apply_final(&mut self, hypothesis: SpeechHypothesis) -> Option<TranscriptUpdate> {
        if !self.finalized_utterances.insert(hypothesis.utterance_id) {
            return None;
        }

        if self
            .snapshot
            .provisional
            .as_ref()
            .is_some_and(|partial| partial.utterance_id == hypothesis.utterance_id)
        {
            self.snapshot.provisional = None;
        }

        let final_segment = segment(hypothesis, true);
        if final_segment.text.is_empty() {
            self.bump_revision();
            return Some(TranscriptUpdate::Partial {
                revision: self.snapshot.revision,
                segment: None,
            });
        }
        self.snapshot.committed.push(final_segment.clone());
        self.bump_revision();
        Some(TranscriptUpdate::Finalized {
            revision: self.snapshot.revision,
            segment: final_segment,
        })
    }

    fn snapshot_update(&self) -> TranscriptUpdate {
        TranscriptUpdate::Snapshot {
            revision: self.snapshot.revision,
            provisional: self.snapshot.provisional.clone(),
            committed: self.snapshot.committed.clone(),
        }
    }

    fn bump_revision(&mut self) {
        self.snapshot.revision = self.snapshot.revision.wrapping_add(1);
    }
}

fn segment(hypothesis: SpeechHypothesis, is_final: bool) -> TranscriptSegment {
    TranscriptSegment {
        utterance_id: hypothesis.utterance_id,
        start_micros: hypothesis.start_micros,
        end_micros: hypothesis.end_micros.max(hypothesis.start_micros),
        source_language: hypothesis.language,
        text: hypothesis.text.trim().to_owned(),
        is_final,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hypothesis(utterance_id: u64, text: &str, end_micros: u64) -> SpeechHypothesis {
        SpeechHypothesis {
            utterance_id,
            text: text.into(),
            start_micros: 100,
            end_micros,
            language: "en".into(),
        }
    }

    #[test]
    fn partials_replace_only_the_provisional_segment() {
        let mut store = TranscriptStore::default();
        store.apply(SpeechEvent::Partial(hypothesis(1, "good", 200)));
        store.apply(SpeechEvent::Partial(hypothesis(1, "good morning", 300)));

        assert_eq!(store.snapshot().committed, Vec::new());
        assert_eq!(
            store
                .snapshot()
                .provisional
                .as_ref()
                .map(|item| item.text.as_str()),
            Some("good morning")
        );
        assert_eq!(store.snapshot().revision, 2);
    }

    #[test]
    fn final_text_is_committed_once_and_never_churns() {
        let mut store = TranscriptStore::default();
        store.apply(SpeechEvent::Partial(hypothesis(7, "we are", 200)));
        assert!(matches!(
            store.apply(SpeechEvent::Final(hypothesis(7, "we are live", 300))),
            Some(TranscriptUpdate::Finalized { .. })
        ));
        assert_eq!(
            store.apply(SpeechEvent::Final(hypothesis(7, "changed", 400))),
            None
        );
        assert_eq!(
            store.apply(SpeechEvent::Partial(hypothesis(7, "changed again", 500))),
            None
        );

        assert!(store.snapshot().provisional.is_none());
        assert_eq!(store.snapshot().committed.len(), 1);
        assert_eq!(store.snapshot().committed[0].text, "we are live");
    }

    #[test]
    fn timestamps_are_never_negative_in_duration() {
        let mut store = TranscriptStore::default();
        let mut result = hypothesis(1, "hello", 50);
        result.start_micros = 100;
        store.apply(SpeechEvent::Final(result));

        assert_eq!(store.snapshot().committed[0].end_micros, 100);
    }

    #[test]
    fn empty_final_clears_matching_partial_without_committing() {
        let mut store = TranscriptStore::default();
        store.apply(SpeechEvent::Partial(hypothesis(1, "noise", 200)));
        store.apply(SpeechEvent::Final(hypothesis(1, "  ", 300)));

        assert!(store.snapshot().provisional.is_none());
        assert!(store.snapshot().committed.is_empty());
    }

    #[test]
    fn discarding_a_provisional_segment_preserves_committed_history() {
        let mut store = TranscriptStore::default();
        store.apply(SpeechEvent::Final(hypothesis(1, "finished", 200)));
        store.apply(SpeechEvent::Partial(hypothesis(2, "unfinished", 300)));

        assert!(matches!(
            store.discard_provisional(),
            Some(TranscriptUpdate::Partial { segment: None, .. })
        ));
        assert!(store.snapshot().provisional.is_none());
        assert_eq!(store.snapshot().committed.len(), 1);
        assert_eq!(store.snapshot().committed[0].text, "finished");
    }

    #[test]
    fn clearing_an_empty_final_resets_utterance_identity_for_the_next_session() {
        let mut store = TranscriptStore::default();
        store.apply(SpeechEvent::Final(hypothesis(0, "", 200)));

        assert!(matches!(
            store.clear(),
            Some(TranscriptUpdate::Snapshot { .. })
        ));
        assert!(matches!(
            store.apply(SpeechEvent::Final(hypothesis(0, "new session", 300))),
            Some(TranscriptUpdate::Finalized { .. })
        ));
        assert_eq!(store.snapshot().committed[0].text, "new session");
    }

    #[test]
    fn recent_caption_lines_keep_pause_bounded_turns_separate() {
        let snapshot = TranscriptSnapshot {
            revision: 4,
            committed: vec![
                TranscriptSegment {
                    utterance_id: 1,
                    start_micros: 0,
                    end_micros: 1_000_000,
                    source_language: "en".into(),
                    text: "Are you going?".into(),
                    is_final: true,
                },
                TranscriptSegment {
                    utterance_id: 2,
                    start_micros: 1_300_000,
                    end_micros: 2_000_000,
                    source_language: "en".into(),
                    text: "Yeah, probably.".into(),
                    is_final: true,
                },
            ],
            provisional: Some(TranscriptSegment {
                utterance_id: 3,
                start_micros: 2_200_000,
                end_micros: 2_600_000,
                source_language: "en".into(),
                text: "Okay".into(),
                is_final: false,
            }),
        };

        assert_eq!(
            recent_caption_lines(&snapshot, 3, 2_000_000),
            vec!["Are you going?", "Yeah, probably.", "Okay"]
        );
        assert_eq!(
            recent_caption_lines(&snapshot, 2, 2_000_000),
            vec!["Yeah, probably.", "Okay"]
        );
    }

    #[test]
    fn recent_caption_lines_do_not_restore_stale_context() {
        let snapshot = TranscriptSnapshot {
            revision: 2,
            committed: vec![TranscriptSegment {
                utterance_id: 1,
                start_micros: 0,
                end_micros: 1_000_000,
                source_language: "en".into(),
                text: "Old caption".into(),
                is_final: true,
            }],
            provisional: Some(TranscriptSegment {
                utterance_id: 2,
                start_micros: 5_000_000,
                end_micros: 5_300_000,
                source_language: "en".into(),
                text: "New caption".into(),
                is_final: false,
            }),
        };

        assert_eq!(
            recent_caption_lines(&snapshot, 4, 2_000_000),
            vec!["New caption"]
        );
        assert!(recent_caption_lines(&snapshot, 0, 2_000_000).is_empty());
    }

    #[test]
    fn long_asr_replay_keeps_each_live_update_bounded() {
        let mut store = TranscriptStore::default();
        let mut max_transmitted = 0_usize;
        for utterance_id in 0..4_000u64 {
            let partial = store
                .apply(SpeechEvent::Partial(hypothesis(
                    utterance_id,
                    "partial wording",
                    200 + utterance_id,
                )))
                .expect("partial changes the hypothesis");
            max_transmitted = max_transmitted.max(partial.transmitted_segments());
            let corrected = store
                .apply(SpeechEvent::Partial(hypothesis(
                    utterance_id,
                    "corrected wording",
                    260 + utterance_id,
                )))
                .expect("a correction replaces the same hypothesis");
            max_transmitted = max_transmitted.max(corrected.transmitted_segments());
            let finalized = store
                .apply(SpeechEvent::Final(hypothesis(
                    utterance_id,
                    "corrected wording.",
                    300 + utterance_id,
                )))
                .expect("final appends one segment");
            max_transmitted = max_transmitted.max(finalized.transmitted_segments());
            assert!(matches!(finalized, TranscriptUpdate::Finalized { .. }));
        }

        assert!(max_transmitted <= 1);
        assert_eq!(store.snapshot().committed.len(), 4_000);
        assert_eq!(
            store
                .snapshot()
                .committed
                .last()
                .map(|segment| segment.text.as_str()),
            Some("corrected wording.")
        );
        let cleared = store.clear().expect("clear publishes one snapshot");
        assert_eq!(cleared.transmitted_segments(), 0);
        assert!(store.snapshot().committed.is_empty());
    }
}
