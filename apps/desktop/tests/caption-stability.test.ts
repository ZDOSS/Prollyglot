import assert from "node:assert/strict";
import test, { mock } from "node:test";

import {
  CAPTION_WORK_LIMIT,
  CaptionOutputController,
  captionWorkSegments,
  type CaptionTranslationClient
} from "../src/caption-output.ts";
import {
  captionRowViews,
  diffCaptionRows,
  selectCaptionViews,
  showsTranslationPlaceholder
} from "../src/caption-rows.ts";
import { TRANSLATION_MODELS } from "../src/translation-catalog.ts";
import type {
  CaptionPresentationFrame,
  TranscriptSegment,
  TranslationCatalogStatus
} from "../src/types.ts";

interface PendingTranslation {
  text: string;
  resolve(text: string): void;
  reject(error: Error): void;
}

class FakeTranslator implements CaptionTranslationClient {
  readonly id = "fake-captions";
  readonly requests: PendingTranslation[] = [];

  prepare(): Promise<void> {
    return Promise.resolve();
  }

  translate(request: { text: string }): Promise<string> {
    return new Promise((resolve, reject) => {
      this.requests.push({ text: request.text, resolve, reject });
    });
  }

  close(): void {}

  isActive(): boolean {
    return true;
  }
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

function segment(
  utteranceId: number,
  text: string,
  isFinal: boolean,
  endMicros: number
): TranscriptSegment {
  return {
    utteranceId,
    startMicros: 100,
    endMicros,
    sourceLanguage: "es",
    text,
    isFinal
  };
}

function controllerFor(translator: FakeTranslator): CaptionOutputController {
  const catalog = readyCatalog();
  const controller = new CaptionOutputController(
    {
      snapshot: () => catalog,
      subscribe: () => () => undefined
    },
    () => translator,
    async () => undefined,
    () => undefined
  );
  controller.setPresentationEpoch({ sessionId: 7, runtimeRevision: 3 });
  controller.setOutputMode("both");
  return controller;
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test("a corrected final keeps the caption row when a stale translation arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const translator = new FakeTranslator();
  const controller = controllerFor(translator);
  controller.updateTranscript({
    revision: 1,
    provisional: segment(4, "buenos dias", false, 200),
    committed: []
  });
  const partial = controller.entries()[0];
  assert.ok(partial);
  assert.equal(partial.key, "7:4");
  t.mock.timers.tick(1_000);
  assert.equal(translator.requests[0]?.text, "buenos dias");

  controller.updateTranscript({
    revision: 2,
    committed: [segment(4, "buenos días", true, 480)]
  });
  assert.equal(controller.entries()[0]?.key, partial.key);
  assert.equal(controller.entries()[0]?.original, "buenos días");

  const stale = translator.requests.find((request) => request.text === "buenos dias");
  assert.ok(stale);
  stale.resolve("good day");
  await flush();

  const corrected = controller.entries()[0];
  assert.ok(corrected);
  assert.equal(corrected.key, partial.key);
  assert.equal(corrected.original, "buenos días");
  assert.equal(corrected.translation, "good day");
  assert.equal(showsTranslationPlaceholder(corrected), false);
  mock.timers.reset();
});

test("a late translation does not overwrite a newer caption correction", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const translator = new FakeTranslator();
  const controller = controllerFor(translator);
  controller.updateTranscript({
    revision: 1,
    provisional: segment(9, "hola amigo", false, 200),
    committed: []
  });
  const key = controller.entries()[0]?.key;
  t.mock.timers.tick(1_000);
  controller.updateTranscript({
    revision: 2,
    committed: [segment(9, "hola, amigo", true, 520)]
  });
  const newer = translator.requests.find((request) => request.text === "hola, amigo");
  const older = translator.requests.find((request) => request.text === "hola amigo");
  assert.ok(newer);
  assert.ok(older);

  newer.resolve("hello, friend");
  await flush();
  assert.equal(controller.entries()[0]?.translation, "hello, friend");

  older.resolve("hello");
  await flush();
  const entry = controller.entries()[0];
  assert.ok(entry);
  assert.equal(entry.key, key);
  assert.equal(entry.original, "hola, amigo");
  assert.equal(entry.translation, "hello, friend");
  assert.equal(showsTranslationPlaceholder(entry), false);
  mock.timers.reset();
});

test("a failed final translation is not requested again until the wording changes", async () => {
  const translator = new FakeTranslator();
  const controller = controllerFor(translator);
  controller.updateTranscript({
    revision: 1,
    committed: [segment(4, "buenos dias", true, 400)]
  });
  const failed = translator.requests.find((request) => request.text === "buenos dias");
  assert.ok(failed);
  failed.reject(new Error("The translator stopped."));
  await flush();
  const attempts = translator.requests.filter((request) => request.text === "buenos dias").length;

  controller.updateTranscript({
    revision: 2,
    committed: [segment(4, "buenos dias", true, 400)],
    provisional: segment(5, "otra frase", false, 900)
  });
  assert.equal(
    translator.requests.filter((request) => request.text === "buenos dias").length,
    attempts
  );

  controller.updateTranscript({
    revision: 3,
    committed: [segment(4, "buenos días", true, 480)]
  });
  assert.ok(translator.requests.some((request) => request.text === "buenos días"));
});

test("clearing the transcript ignores a translation started before the clear", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const translator = new FakeTranslator();
  const controller = controllerFor(translator);
  controller.updateTranscript({
    revision: 1,
    provisional: segment(9, "hola amigo", false, 200),
    committed: []
  });
  t.mock.timers.tick(1_000);
  controller.updateTranscript({
    revision: 2,
    committed: [segment(9, "hola, amigo", true, 520)]
  });
  const stale = translator.requests.find((request) => request.text === "hola, amigo");
  assert.ok(stale);

  controller.updateTranscript({ revision: 3, committed: [] });
  controller.updateTranscript({
    revision: 4,
    provisional: segment(9, "adios amigo", false, 900),
    committed: []
  });
  t.mock.timers.tick(1_000);
  stale.resolve("hello, friend");
  await flush();
  assert.notEqual(controller.entries()[0]?.translation, "hello, friend");

  const current = translator.requests.find((request) => request.text === "adios amigo");
  assert.ok(current);
  current.resolve("goodbye, friend");
  await flush();
  assert.equal(controller.entries()[0]?.key, "7:9");
  assert.equal(controller.entries()[0]?.translation, "goodbye, friend");
  mock.timers.reset();
});

test("shorter caption text brings hidden history back for measurement", () => {
  const frame: CaptionPresentationFrame = {
    sessionId: 7,
    runtimeRevision: 3,
    presentationRevision: 2,
    phase: "holding",
    readableAtMs: 1,
    mode: "both",
    targetLanguage: "en",
    entries: [
      { key: "7:1", sourceLanguage: "es", original: "una", translation: "one", translationPending: false, isFinal: true },
      { key: "7:2", sourceLanguage: "es", original: "dos", translation: "two", translationPending: false, isFinal: true }
    ]
  };
  const full = captionRowViews(frame, 3);
  const fitted = selectCaptionViews(full, full, ["7:2"], false);
  assert.equal(fitted.retainFit, true);
  assert.deepEqual(fitted.views.map((view) => view.key), ["7:2"]);

  const shorter: CaptionPresentationFrame = {
    ...frame,
    presentationRevision: 3,
    entries: [
      { key: "7:1", sourceLanguage: "es", original: "una", translation: "one", translationPending: false, isFinal: true },
      { key: "7:2", sourceLanguage: "es", original: "2", translationPending: true, isFinal: true }
    ]
  };
  const restored = selectCaptionViews(full, captionRowViews(shorter, 3), ["7:2"], false);
  assert.equal(restored.retainFit, false);
  assert.deepEqual(restored.views.map((view) => view.key), ["7:1", "7:2"]);
});

test("caption corrections patch the same reserved row", () => {
  const frame: CaptionPresentationFrame = {
    sessionId: 7,
    runtimeRevision: 3,
    presentationRevision: 2,
    phase: "holding",
    readableAtMs: 1,
    mode: "both",
    targetLanguage: "en",
    entries: [{
      key: "7:4",
      sourceLanguage: "es",
      original: "buenos dias",
      translationPending: true,
      isFinal: true
    }]
  };
  const waiting = captionRowViews(frame, 3);
  assert.equal(waiting[0]?.reserveTranslation, true);
  assert.equal(waiting[0]?.translationIsStatus, true);
  const corrected: CaptionPresentationFrame = {
    ...frame,
    presentationRevision: 3,
    entries: [{
      key: "7:4",
      sourceLanguage: "es",
      original: "buenos días",
      translation: "good day",
      translationPending: false,
      isFinal: true
    }]
  };
  const next = captionRowViews(corrected, 3);
  const diff = diffCaptionRows(waiting, next);
  assert.equal(diff.structureChanged, false);
  assert.equal(next[0]?.key, waiting[0]?.key);
  assert.equal(next[0]?.reserveTranslation, true);
  assert.equal(next[0]?.translationIsStatus, false);
  assert.ok(captionWorkSegments({
    revision: 1,
    provisional: segment(1, "live", false, 10),
    committed: Array.from({ length: 40 }, (_, index) => segment(index + 2, `line ${index}`, true, index))
  }).length <= CAPTION_WORK_LIMIT);
});
