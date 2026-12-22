import { expect, test } from "@playwright/test";

/** A streamed clip's level, measured on the graph, over its last second and at its end. */
test("streamed media fades into its region end", async ({ page }) => {
  await page.goto("/browser-tests/prepare-seek.html");
  const supported = await page.evaluate(() => typeof AudioContext === "function");
  test.skip(!supported && process.platform === "win32", "Windows WebKit does not expose AudioContext");
  const result = await page.evaluate(async () => {
    const { Cacophony } = await import("/src/cacophony.ts");
    const rate = 24_000;
    const frames = rate * 6;
    const view = new DataView(new ArrayBuffer(44 + frames * 2));
    const text = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    text(0, "RIFF");
    view.setUint32(4, 36 + frames * 2, true);
    text(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, "data");
    view.setUint32(40, frames * 2, true);
    for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.sin((i * 2 * Math.PI * 440) / rate) * 16_000, true);
    const url = URL.createObjectURL(new Blob([view.buffer], { type: "audio/wav" }));
    const context = new AudioContext();
    const engine = new Cacophony(context, undefined, { autoUnlock: false, autoRecover: false, quiet: true });
    const sound = await engine.createSound(url, "html", "stereo");
    try {
      await context.resume();
      const [voice] = sound.preplay();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      voice.connect(analyser);
      voice.setMediaRegion(0, 3);
      const samples: { cursor: number; level: number }[] = [];
      const data = new Float32Array(analyser.fftSize);
      let ended = false;
      voice.on("ended", () => {
        ended = true;
      });
      voice.seek(1);
      voice.play({ fadeOut: 1000 });
      const deadline = performance.now() + 10_000;
      while (!ended && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (!voice.isPlaying) continue;
        analyser.getFloatTimeDomainData(data);
        samples.push({
          cursor: voice.currentTime,
          level: Math.sqrt(data.reduce((sum, v) => sum + v * v, 0) / data.length),
        });
      }
      const mean = (from: number, to: number) => {
        const levels = samples.filter((s) => s.cursor >= from && s.cursor < to).map((s) => s.level);
        return levels.reduce((sum, v) => sum + v, 0) / levels.length;
      };
      return {
        ended,
        state: voice.state,
        last: samples.at(-1),
        full: mean(1.4, 1.9),
        half: mean(2.4, 2.6),
        tail: mean(2.88, 2.96),
      };
    } finally {
      sound.cleanup();
      engine.dispose();
      await context.close();
      URL.revokeObjectURL(url);
    }
  });
  expect(result.ended).toBe(true);
  expect(result.state).toBe("stopped");
  expect(result.last!.cursor).toBeLessThan(3.2);
  expect(result.full).toBeGreaterThan(0.1);
  expect(result.half / result.full).toBeGreaterThan(0.3);
  expect(result.half / result.full).toBeLessThan(0.7);
  expect(result.tail / result.full).toBeLessThan(0.25);
});
