import { expect, test } from "@playwright/test";

declare global {
  interface Window {
    runInterruptedBandGlideCheck(): Promise<
      | { supported: false }
      | {
          supported: true;
          render: {
            dryLevel: number;
            expectedGain: number;
            maximumStep: number;
            interruptionGain: number;
            midpointGain: number;
            tailMaximumError: number;
          } | null;
        }
    >;
    runBandGainRenderCheck(
      targetDb: number[],
    ): Promise<{ supported: false } | { supported: true; measuredDb: number[] }>;
  }
}

test("interrupts a band-gain glide without a jump and smoothly restores the running dry signal", async ({
  page,
  browserName,
}) => {
  await page.goto("/browser-tests/band-gains.html");
  const result = await page.evaluate(() => window.runInterruptedBandGlideCheck());
  test.skip(
    !result.supported && process.platform === "win32" && browserName !== "chromium",
    "OfflineAudioContext unavailable in this browser",
  );
  expect(result.supported).toBe(true);
  if (!result.supported) return;
  test.skip(result.render === null && browserName !== "chromium", "This engine does not expose offline suspend/resume");
  expect(result.render).not.toBeNull();
  if (!result.render) return;
  const render = result.render;
  expect(render.dryLevel).toBeGreaterThan(0.1);
  expect(render.maximumStep).toBeLessThan(0.001);
  expect(render.interruptionGain).toBeCloseTo(render.expectedGain, 2);
  expect(render.midpointGain).toBeCloseTo((render.expectedGain + 1) / 2, 2);
  expect(render.tailMaximumError).toBeLessThan(1e-6);
});

const TARGETS: Record<string, number[]> = {
  "moderate air absorption": [0, 0, 0, -0.5, -1, -3, -10.6, -36.5],
  "steep air absorption": [0, -0.1, -0.4, -0.9, -2, -6, -21, -73],
  "a door at -25 dB": new Array(8).fill(-25),
};

for (const [name, targetDb] of Object.entries(TARGETS)) {
  test(`native band gains render ${name} within 1 dB at band centers above -30 dB`, async ({ page }) => {
    await page.goto("/browser-tests/band-gains.html");
    const result = await page.evaluate((target) => window.runBandGainRenderCheck(target), targetDb);
    test.skip(!result.supported && process.platform === "win32", "OfflineAudioContext unavailable in this browser");
    expect(result.supported).toBe(true);
    if (!result.supported) return;
    result.measuredDb.forEach((measured, band) => {
      if (targetDb[band] > -30) expect(Math.abs(measured - targetDb[band]), `band ${band}`).toBeLessThanOrEqual(1);
      else expect(measured, `band ${band}`).toBeLessThanOrEqual(-30);
    });
  });
}
