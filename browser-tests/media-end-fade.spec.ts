import { expect, test } from "@playwright/test";

/** A streamed clip's level, measured on the graph, over its last second and at its end. */
test("streamed media fades into its region end", async ({ page }) => {
  await page.goto("/browser-tests/prepare-seek.html");
  const supported = await page.evaluate(() => typeof AudioContext === "function");
  test.skip(!supported && process.platform === "win32", "Windows WebKit does not expose AudioContext");
  const rate = 24_000;
  const frames = rate * 6;
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++)
    bytes.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 440) / rate) * 16_000), 44 + i * 2);
  const url = "http://127.0.0.1:4173/fade-test.wav";
  await page.route(url, async (route) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(bytes.length - 1, Number(range[2])) : bytes.length - 1;
    await route.fulfill({
      status: range ? 206 : 200,
      headers: {
        "Content-Type": "audio/wav",
        "Accept-Ranges": "bytes",
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}),
      },
      body: bytes.subarray(start, end + 1),
    });
  });
  const result = await page.evaluate(async (url) => {
    const { Cacophony } = await import("/src/cacophony.ts");
    const context = new AudioContext();
    const engine = new Cacophony(context, undefined, { autoUnlock: false, autoRecover: false, quiet: true });
    const sound = await engine.createSound(url, "html", "stereo");
    try {
      await context.resume();
      const [voice] = sound.preplay();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      voice.connect(analyser);
      // WebKit can report the start a second late, so leave time at full level.
      voice.setMediaRegion(0, 5);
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
        cursors: samples.map((s) => `${s.cursor.toFixed(2)}:${s.level.toFixed(3)}`).join(" "),
        full: mean(3.2, 3.9),
        half: mean(4.4, 4.6),
        tail: mean(4.86, 4.99),
      };
    } finally {
      sound.cleanup();
      engine.dispose();
      await context.close();
    }
  }, url);
  expect(result.ended).toBe(true);
  expect(result.state).toBe("stopped");
  expect(result.last!.cursor).toBeLessThan(5.2);
  expect(result.full, result.cursors).toBeGreaterThan(0.1);
  expect(result.half / result.full).toBeGreaterThan(0.3);
  expect(result.half / result.full).toBeLessThan(0.7);
  expect(result.tail / result.full).toBeLessThan(0.25);
});
