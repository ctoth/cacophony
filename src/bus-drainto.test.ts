/**
 * Tests for Bus.drainTo / Bus.destroy({ drainTo }) and the inbound
 * source-tracking that backs it. A draining bus moves every source routed to
 * it (primary route and/or send) onto a target bus before teardown, so live
 * playbacks keep feeding a live bus instead of the dead `input`.
 */

import { AudioBuffer } from "standardized-audio-context-mock";
import { describe, expect, it, vi } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { createOfflineNodeCacophony } from "./node";
import { cacophony, expectNotReachable, expectPath } from "./setupTests";

const buildSound = async () => {
  const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
  return cacophony.createSound(buffer as unknown as AudioBuffer);
};

describe("Bus.drainTo: primary route", () => {
  it("reroutes a playing primary-routed sound onto the target bus", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("drain-primary-a");
    const busB = cacophony.createBus("drain-primary-b");
    sound.routeTo(busA);
    const [playback] = sound.play();

    busA.drainTo(busB);

    // _routeTarget is now busB.
    expect((sound as unknown as { _routeTarget: unknown })._routeTarget).toBe(busB);
    expectPath(playback.outputNode, [], busB.input);

    busA.destroy();
    busB.destroy();
  });
});

describe("Bus.drainTo: send", () => {
  it("moves a send (preserving gain) and rewires the per-playback sendGain", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("drain-send-a");
    const busB = cacophony.createBus("drain-send-b");
    sound.routeTo(busA, 0.3);
    const [playback] = sound.play();

    const oldSendGain = playback._sendGains.get(busA);
    expect(oldSendGain).toBeDefined();
    const oldSendGainDisconnect = vi.spyOn(oldSendGain!, "disconnect");

    busA.drainTo(busB);

    const sends = (sound as unknown as { _sends: Map<unknown, number> })._sends;
    expect(sends.has(busA)).toBe(false);
    expect(sends.get(busB)).toBe(0.3);
    // Old per-playback sendGain to busA was disconnected and dropped.
    expect(oldSendGainDisconnect).toHaveBeenCalled();
    expect(playback._sendGains.has(busA)).toBe(false);
    const newSendGain = playback._sendGains.get(busB);
    expect(newSendGain).toBeDefined();
    expect(newSendGain!.gain.value).toBe(0.3);
    expectPath(playback._sendTap, [newSendGain!], busB.input);

    busA.destroy();
    busB.destroy();
  });
});

describe("Bus.drainTo: synth sources", () => {
  it("reroutes a playing primary-routed synth onto the target bus", () => {
    const synth = cacophony.createOscillator({});
    const busA = cacophony.createBus("drain-synth-primary-a");
    const busB = cacophony.createBus("drain-synth-primary-b");
    synth.routeTo(busA);
    const [playback] = synth.play();

    busA.drainTo(busB);

    expect((synth as unknown as { _routeTarget: unknown })._routeTarget).toBe(busB);
    expectPath(playback.outputNode, [], busB.input);

    busA.destroy();
    busB.destroy();
  });

  it("moves a synth send when the sending bus drains", () => {
    const synth = cacophony.createOscillator({});
    const busA = cacophony.createBus("drain-synth-send-a");
    const busB = cacophony.createBus("drain-synth-send-b");
    synth.routeTo(busA, 0.25);
    const [playback] = synth.play();

    const oldSendGain = playback._sendGains.get(busA);
    expect(oldSendGain).toBeDefined();
    const oldSendGainDisconnect = vi.spyOn(oldSendGain!, "disconnect");

    busA.drainTo(busB);

    const sends = (synth as unknown as { _sends: Map<unknown, number> })._sends;
    expect(sends.has(busA)).toBe(false);
    expect(sends.get(busB)).toBe(0.25);
    expect(playback._sendGains.has(busA)).toBe(false);
    expect(oldSendGainDisconnect).toHaveBeenCalled();
    const newSendGain = playback._sendGains.get(busB);
    expect(newSendGain).toBeDefined();
    expectPath(playback._sendTap, [newSendGain!], busB.input);

    busA.destroy();
    busB.destroy();
  });
});

describe("Bus.destroy({ drainTo })", () => {
  it("reroutes then destroys", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("destroy-drain-a");
    const busB = cacophony.createBus("destroy-drain-b");
    sound.routeTo(busA);
    sound.play();

    busA.destroy({ drainTo: busB });

    expect(busA.destroyed).toBe(true);
    expect((sound as unknown as { _routeTarget: unknown })._routeTarget).toBe(busB);

    busB.destroy();
  });

  it("default destroy() does NOT reroute — sound stays on _routeTarget = busA", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("destroy-no-drain");
    sound.routeTo(busA);
    const [playback] = sound.play();
    // No live rewire to master should happen at destroy time.
    const disconnectSpy = vi.spyOn(playback.outputNode, "disconnect");
    const connectSpy = vi.spyOn(playback.outputNode, "connect");

    busA.destroy();

    expect(busA.destroyed).toBe(true);
    expect((sound as unknown as { _routeTarget: unknown })._routeTarget).toBe(busA);
    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
  });
});

describe("Bus.drainTo: unregister on bus-identity change with unchanged resolved node", () => {
  it.skipIf(!nodeBackendAvailable)("restores older voices exactly once alongside fallback voices", async () => {
    const { cacophony: engine, context } = await createOfflineNodeCacophony({
      length: 48000,
      sampleRate: 48000,
      quiet: true,
    });
    const buffer = context.createBuffer(1, 48000, 48000);
    buffer.getChannelData(0).fill(0.5);
    const sound = await engine.createSound(buffer, "buffer", "stereo");
    try {
      const bus = engine.createBus();
      sound.routeTo(bus);
      sound.play();
      bus.destroy();
      sound.play();
      sound.routeTo(engine.master);
      const audio = await context.startRendering();
      expect(audio.getChannelData(0).every((sample) => Math.abs(sample - Math.SQRT1_2) < 1e-5)).toBe(true);
    } finally {
      sound.cleanup();
      engine.dispose();
    }
  });

  it("rerouting off a destroyed bus to master unregisters the sound from the old bus", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("identity-unreg-a");
    // Route a playing sound to busA; the sound registers in busA._routedSources.
    sound.routeTo(busA);
    const [before] = sound.play();
    const routedSources = (busA as unknown as { _routedSources: Set<unknown> })._routedSources;
    expect(routedSources.has(sound)).toBe(true);

    // Destroy busA with NO drain. _routeTarget stays busA; the destroyed bus now
    // resolves to globalGainNode (master) at preplay/_resolveRouteTargetNode.
    busA.destroy();
    expect(routedSources.has(sound)).toBe(true);

    // Reroute to master. oldTargetNode (destroyed busA -> globalGainNode) and
    // newTargetNode (master -> globalGainNode) are EQUAL, so the old
    // node-equality early-return would have skipped the unregister. The fix
    // drives the unregister off the BUS-identity change instead.
    const [after] = sound.play();
    sound.routeTo(cacophony.master);
    for (const voice of [before, after]) {
      expectPath(voice.outputNode, [], cacophony.master.input);
      expectNotReachable(voice.outputNode, busA.input);
    }

    // The sound is no longer leaked in busA's source-tracking.
    expect(routedSources.has(sound)).toBe(false);
    // _routeTarget collapsed to master (null).
    expect((sound as unknown as { _routeTarget: unknown })._routeTarget).toBe(null);

    // A subsequent cleanup must not throw and fully detaches the sound.
    expect(() => sound.cleanup()).not.toThrow();
  });
});

describe("Bus.drainTo: guards", () => {
  it.each(["drain", "destroy"])("keeps sends intact when %s targets a destroyed bus", async (operation) => {
    const sound = await buildSound();
    const bus = cacophony.createBus();
    const target = cacophony.createBus();
    sound.routeTo(bus, 1);
    const [voice] = sound.play();
    const send = voice._sendGains.get(bus)!;
    target.destroy();
    expect(() => (operation === "drain" ? bus.drainTo(target) : bus.destroy({ drainTo: target }))).toThrow(/destroyed/);
    expect(bus.destroyed).toBe(false);
    expect(voice._sendGains.get(bus)).toBe(send);
    expectPath(voice._sendTap, [send], bus.input);
    const [next] = sound.play();
    expectPath(next._sendTap, [next._sendGains.get(bus)!], bus.input);
    sound.cleanup();
    bus.destroy();
  });

  it("throws when draining a bus to itself", () => {
    const bus = cacophony.createBus("drain-self");
    expect(() => bus.drainTo(bus)).toThrow(/itself/);
    bus.destroy();
  });

  it("throws when draining a destroyed bus", () => {
    const busA = cacophony.createBus("drain-dead-a");
    const busB = cacophony.createBus("drain-dead-b");
    busA.destroy();
    expect(() => busA.drainTo(busB)).toThrow(/destroyed/);
    busB.destroy();
  });
});

describe("Bus.drainTo: registration cleanup", () => {
  it("keeps a sound registered with a bus when primary reroute leaves a send behind", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("drain-send-only-a");
    const busB = cacophony.createBus("drain-send-only-b");
    const busC = cacophony.createBus("drain-send-only-c");
    sound.routeTo(busA);
    sound.routeTo(busA, 0.45);
    const [playback] = sound.play();

    sound.routeTo(busB);

    const routedSources = (busA as unknown as { _routedSources: Set<unknown> })._routedSources;
    expect(routedSources.has(sound)).toBe(true);

    const oldSendGain = playback._sendGains.get(busA);
    expect(oldSendGain).toBeDefined();
    const oldSendGainDisconnect = vi.spyOn(oldSendGain!, "disconnect");

    busA.drainTo(busC);

    const sends = (sound as unknown as { _sends: Map<unknown, number> })._sends;
    expect((sound as unknown as { _routeTarget: unknown })._routeTarget).toBe(busB);
    expect(sends.has(busA)).toBe(false);
    expect(sends.get(busC)).toBe(0.45);
    expect(playback._sendGains.has(busA)).toBe(false);
    expect(oldSendGainDisconnect).toHaveBeenCalled();

    busA.destroy();
    busB.destroy();
    busC.destroy();
  });

  it("does not touch a sound that was cleaned up before the bus drains", async () => {
    const sound = await buildSound();
    const busA = cacophony.createBus("drain-cleanup-a");
    const busB = cacophony.createBus("drain-cleanup-b");
    sound.routeTo(busA);
    sound.routeTo(busA, 0.5);
    sound.play();

    // Cleanup unregisters the sound from busA's source-tracking.
    sound.cleanup();
    const onDrainedSpy = vi.spyOn(sound, "_onBusDrained");

    // Draining the now-empty bus must not reach the dead sound (no throw).
    expect(() => busA.drainTo(busB)).not.toThrow();
    expect(onDrainedSpy).not.toHaveBeenCalled();

    busA.destroy();
    busB.destroy();
  });
});
