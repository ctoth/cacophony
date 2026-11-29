import { expect, test } from "@playwright/test";

declare global {
  interface Window {
    hrtfSendBandGains(): number[];
    runHrtfSendLevels(
      frequency: number,
      positions: [number, number, number][],
    ): Promise<{ supported: false } | { supported: true; levels: number[] }>;
    runHrtfSendAlignment(): Promise<{ supported: false } | { supported: true; offset: number }>;
    runPannedSendMatchesDirect(
      kind: "stereo" | "equalpower",
    ): Promise<{ supported: false } | { supported: true; maximumError: number; maximum: number }>;
  }
}

// In front, to the right, behind and above-left of the listener (Web Audio frame), 2 m away.
const POSITIONS: [number, number, number][] = [
  [0, 0, -2],
  [2, 0, 0],
  [0, 0, 2],
  [-1.2, 1.2, -1.1],
];

// Band index in OCTAVE_BAND_CENTERS for each probe frequency.
const PROBES: [number, number][] = [
  [250, 1],
  [1000, 3],
  [4000, 5],
];

for (const [frequency, band] of PROBES) {
  test(`an HRTF voice's room send at ${frequency} Hz is the same from every direction and follows the diffuse-field band gain`, async ({
    page,
  }) => {
    await page.goto("/browser-tests/hrtf-room-send.html");
    const result = await page.evaluate(([f, p]) => window.runHrtfSendLevels(f, p), [frequency, POSITIONS] as const);
    test.skip(!result.supported && process.platform === "win32", "OfflineAudioContext unavailable in this browser");
    expect(result.supported).toBe(true);
    if (!result.supported) return;
    const expectedDb = 20 * Math.log10((await page.evaluate(() => window.hrtfSendBandGains()))[band]!);
    for (const level of result.levels) {
      // Direction does not reach the send: identical within rounding.
      expect(Math.abs(level - result.levels[0]!)).toBeLessThan(0.01);
      // The band stage renders its target within 1 dB at band centres.
      expect(Math.abs(level - expectedDb)).toBeLessThan(1);
    }
  });
}

test("an HRTF voice's room send keeps its time against the panned direct sound in Chromium", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "The send delay is Chromium's HRTF panner latency");
  await page.goto("/browser-tests/hrtf-room-send.html");
  const result = await page.evaluate(() => window.runHrtfSendAlignment());
  expect(result.supported).toBe(true);
  if (!result.supported) return;
  // Within 0.1 ms at 48 kHz.
  expect(Math.abs(result.offset)).toBeLessThanOrEqual(5);
});

for (const kind of ["stereo", "equalpower"] as const) {
  test(`${kind === "stereo" ? "a stereo" : "an equal-power"}-panned voice still sends its panned direct path`, async ({
    page,
  }) => {
    await page.goto("/browser-tests/hrtf-room-send.html");
    const result = await page.evaluate((k) => window.runPannedSendMatchesDirect(k), kind);
    test.skip(!result.supported && process.platform === "win32", "OfflineAudioContext unavailable in this browser");
    expect(result.supported).toBe(true);
    if (!result.supported) return;
    expect(result.maximum).toBeGreaterThan(0.1);
    expect(result.maximumError).toBeLessThan(1e-6);
  });
}
