import { expect, test, type Page } from "@playwright/test";

interface StabilityApi {
  advance(ms: number): void;
  partial(utteranceId: number, text: string): void;
  finalize(utteranceId: number, text: string): void;
  resolve(sourceText: string, translated: string): void;
  clear(): void;
  setMode(mode: "original" | "translated" | "both"): void;
  setControlHidden(hidden: boolean): void;
  setTranscriptShown(shown: boolean): void;
  translatingAfterTranslation(): boolean;
  hiddenMutations(): number;
  visibleSegments(): number;
  transcriptText(): string;
  settle(): Promise<void>;
  runLongStream(): Promise<StabilityReport>;
}

interface StabilityReport {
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

declare global {
  interface Window {
    __PROLLYGLOT_STABILITY__: StabilityApi;
  }
}

async function openHarness(page: Page): Promise<void> {
  await page.goto("/stability-harness.html");
  await page.waitForFunction(() => document.body.dataset.stabilityReady === "true");
  await expect(page.locator("body")).not.toHaveAttribute("data-stability-error", /.+/);
}

test("a corrected line keeps its overlay row and does not return to Translating", async ({ page }) => {
  await openHarness(page);
  const frame = page.frameLocator("#overlay-frame");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.partial(4, "buenos dias"));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.advance(1000));
  const row = frame.locator(".caption-entry");
  await expect(row).toHaveCount(1);
  const before = await row.boundingBox();
  expect(before?.height ?? 0).toBeGreaterThan(0);
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.resolve("buenos dias", "good day"));
  await expect(row).toContainText("good day");
  await row.evaluate((element) => {
    element.setAttribute("data-probe", "kept");
  });
  const afterTranslation = await row.boundingBox();
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.finalize(4, "buenos días"));
  await expect(row).toHaveAttribute("data-probe", "kept");
  await expect(row).toHaveAttribute("data-caption-key", "2:4");
  await expect(row).toContainText("buenos días");
  await expect(row).toContainText("good day");
  await expect(row).not.toContainText("Translating");
  const afterCorrection = await row.boundingBox();
  expect(Math.abs((before?.height ?? 0) - (afterTranslation?.height ?? 0))).toBeLessThanOrEqual(2);
  expect(Math.abs((afterTranslation?.height ?? 0) - (afterCorrection?.height ?? 0))).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.translatingAfterTranslation())).toBe(false);
});

test("a late translation of older wording does not replace the newer caption", async ({ page }) => {
  await openHarness(page);
  const frame = page.frameLocator("#overlay-frame");
  const row = frame.locator(".caption-entry");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.partial(9, "hola amigo"));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.advance(1000));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.finalize(9, "hola, amigo"));
  await row.evaluate((element) => element.setAttribute("data-probe", "kept"));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.resolve("hola, amigo", "hello, friend"));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.resolve("hola amigo", "hello"));
  await expect(row).toHaveAttribute("data-probe", "kept");
  await expect(row).toContainText("hello, friend");
  await expect(row).not.toContainText("Translating");
  await expect(row).not.toHaveText(/\bhello\b(?!,)/);
});

test("clear drops an in-flight translation and original-only hides the translation line", async ({ page }) => {
  await openHarness(page);
  const frame = page.frameLocator("#overlay-frame");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.partial(3, "buenos dias"));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.advance(1000));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.clear());
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.finalize(3, "adios amigo"));
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.resolve("buenos dias", "good day"));
  const row = frame.locator(".caption-entry");
  await expect(row).toContainText("adios amigo");
  await expect(row).not.toContainText("good day");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.resolve("adios amigo", "goodbye, friend"));
  await expect(row).toContainText("goodbye, friend");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.setMode("original"));
  await expect(frame.locator(".caption-translation")).toHaveCount(0);
  await expect(row).toContainText("adios amigo");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.setMode("both"));
  await expect(row).toContainText("goodbye, friend");
});

test("a hidden control document still updates the overlay, and a hidden transcript does not repaint", async ({ page }) => {
  await openHarness(page);
  const frame = page.frameLocator("#overlay-frame");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.setControlHidden(true));
  expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
  await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.finalize(11, "sigue llegando"));
  await expect(frame.locator(".caption-original")).toContainText("sigue llegando");
  await page.evaluate(async () => {
    const api = window.__PROLLYGLOT_STABILITY__;
    api.setTranscriptShown(true);
    api.finalize(12, "linea ya pintada");
    await api.settle();
    api.setTranscriptShown(false);
    await api.settle();
  });
  const painted = await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.transcriptText());
  expect(painted).toContain("linea ya pintada");
  expect(await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.visibleSegments())).toBeGreaterThan(0);
  const hiddenBefore = await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.hiddenMutations());
  await page.evaluate(async () => {
    const api = window.__PROLLYGLOT_STABILITY__;
    api.finalize(13, "linea despues de ocultar");
    await api.settle();
  });
  expect(await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.hiddenMutations())).toBe(hiddenBefore);
  expect(await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.transcriptText())).toBe(painted);
  await expect(frame.locator(".caption-original").last()).toContainText("linea despues de ocultar");
});

test("ten simulated minutes stay bounded", async ({ page }) => {
  test.setTimeout(120_000);
  await openHarness(page);
  const report = await page.evaluate(() => window.__PROLLYGLOT_STABILITY__.runLongStream());
  expect(report.updates).toBe(300);
  expect(report.translatingAfterTranslation).toBe(false);
  expect(report.maxOverlayRows).toBeLessThanOrEqual(3);
  expect(report.hiddenMutations).toBe(0);
  expect(report.maxOps).toBeLessThanOrEqual(80);
  expect(report.lastMaxOps).toBeLessThanOrEqual(report.firstMaxOps + 8);
  expect(report.visibleSegments).toBeGreaterThan(0);
  expect(report.visibleSegments).toBeLessThanOrEqual(48);
  expect(report.visibleMaxOps).toBeLessThanOrEqual(320);
  expect(report.lastMaxMs).toBeLessThanOrEqual(Math.max(40, report.firstMaxMs * 4));
});
