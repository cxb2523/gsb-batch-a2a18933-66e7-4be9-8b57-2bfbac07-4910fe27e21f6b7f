import { describe, expect, it } from 'vitest'
import { MeltSimulation } from '@meltgl/displacement-engine'
import type { SimulationMember } from '@meltgl/displacement-engine'
import { Texture } from '@meltgl/render-pipeline'
import { createStubGL } from './stubGl.js'

// Small, cheap simulation so a test can drive hundreds of steps quickly.
const simOptions = {
  simulationScale: 0.125,
  substeps: 1,
  viscosityIterations: 2,
  pressureIterations: 2,
  pressureCycles: 1,
  snapshotEvery: 4,
  maxKeyframes: 8,
} as const

const makeMember = (gl: WebGL2RenderingContext): SimulationMember => ({
  texture: new Texture(gl, { width: 8, height: 8 }),
  rect: [0, 0, 1, 1],
})

describe('MeltSimulation seek continuity', () => {
  it('rewinds to a keyframe instead of restarting at zero', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    sim.setMembers([makeMember(gl)])

    sim.seek((16 / 60), Number.POSITIVE_INFINITY)
    expect(sim.elapsed).toBeCloseTo(16 / 60, 10)
    expect(sim.keyframeCount).toBeGreaterThan(0)

    // Exact seek to a moment covered by a keyframe lands on the requested
    // step and never falls back to the unmelted initial state.
    sim.seek((6 / 60), Number.POSITIVE_INFINITY)
    expect(sim.elapsed).toBeCloseTo(6 / 60, 10)
    expect(sim.pending).toBe(false)
  })

  it('still reaches a target earlier than the first keyframe', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    sim.setMembers([makeMember(gl)])

    sim.seek((16 / 60), Number.POSITIVE_INFINITY)
    // No keyframe exists at or before step 2. The old implementation reset to
    // zero and then stopped, leaving the canvas stuck on the unmelted frame.
    sim.seek((2 / 60), Number.POSITIVE_INFINITY)
    expect(sim.elapsed).toBeCloseTo(2 / 60, 10)
    expect(sim.pending).toBe(false)

    sim.dispose()
  })

  it('seekTo only repoints the target and resumes from a nearby keyframe', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    sim.setMembers([makeMember(gl)])

    sim.seek((20 / 60), Number.POSITIVE_INFINITY)
    const advancedSteps = (sim as unknown as { steps: number }).steps

    // A backwards repoint restores a keyframe synchronously, then leaves the
    // remaining gap for bounded catch-up rather than blocking.
    const settled = sim.seekTo(7 / 60)
    expect(settled).toBe(false)
    const restoredSteps = (sim as unknown as { steps: number }).steps
    expect(restoredSteps).toBeLessThan(advancedSteps)
    expect(restoredSteps).toBeGreaterThan(0)

    let frames = 0
    while (sim.pending && frames < 100) {
      sim.catchUp(4)
      frames += 1
    }
    // One keyframe spacing (4 steps) at four steps per frame is a single frame.
    expect(frames).toBeLessThanOrEqual(30)
    expect(sim.pending).toBe(false)

    sim.dispose()
  })

  it('bounds catch-up within 30 frames even after a long forward jump', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, { ...simOptions, snapshotEvery: 12, maxKeyframes: 16 }, true)
    sim.resize(48, 48)
    sim.setMembers([makeMember(gl)])

    // Build a keyframe history first.
    sim.seek((120 / 60), Number.POSITIVE_INFINITY)
    // Jump to a later, not-yet-simulated moment using the target-only API.
    sim.seekTo(240 / 60)

    let frames = 0
    while (sim.pending && frames < 100) {
      sim.catchUp(24)
      frames += 1
    }
    expect(frames).toBeLessThanOrEqual(30)
    expect(sim.pending).toBe(false)

    sim.dispose()
  })

  it('clears all pressure targets when restoring a keyframe', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    sim.setMembers([makeMember(gl)])
    sim.seek((16 / 60), Number.POSITIVE_INFINITY)
    expect(() => sim.seek((2 / 60), Number.POSITIVE_INFINITY)).not.toThrow()
    expect(sim.pending).toBe(false)
    sim.dispose()
  })
})

describe('MeltSimulation keyframe lifecycle', () => {
  it('keeps the keyframe buffer bounded under repeated scrubs', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    sim.setMembers([makeMember(gl)])

    for (let round = 0; round < 200; round += 1) {
      sim.seek(((8 + (round % 24)) / 60), Number.POSITIVE_INFINITY)
      sim.seekTo(2 / 60)
      sim.catchUp(Number.POSITIVE_INFINITY)
      expect(sim.keyframeCount).toBeLessThanOrEqual(simOptions.maxKeyframes)
    }

    sim.dispose()
  })

  it('disposes every GPU resource it allocated', () => {
    const { gl, stats } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    const member = makeMember(gl)
    sim.setMembers([member])
    sim.seek((20 / 60), Number.POSITIVE_INFINITY)

    const createdTextures = stats.created('createTexture')
    expect(createdTextures).toBeGreaterThan(0)

    member.texture.dispose()
    sim.dispose()

    expect(stats.live()).toBe(0)
    expect(stats.disposed('createTexture')).toBe(createdTextures)
  })

  it('drops keyframes on resize and configure so stale state cannot reappear', () => {
    const { gl } = createStubGL()
    const sim = new MeltSimulation(gl, simOptions, true)
    sim.resize(32, 32)
    sim.setMembers([makeMember(gl)])
    sim.seek((20 / 60), Number.POSITIVE_INFINITY)
    expect(sim.keyframeCount).toBeGreaterThan(0)

    sim.resize(40, 40)
    expect(sim.keyframeCount).toBe(0)
    expect(sim.elapsed).toBe(0)

    sim.seek((20 / 60), Number.POSITIVE_INFINITY)
    sim.configure({ meltPoint: 0.6 })
    expect(sim.keyframeCount).toBe(0)

    sim.dispose()
  })
})

describe('MeltSimulation long-running stability', () => {
  it('holds GPU resource growth under 10% across 200 mixed operation rounds', () => {
    const { gl, stats } = createStubGL()
    const maxKeyframes = 12
    const sim = new MeltSimulation(gl, { ...simOptions, maxKeyframes }, true)
    sim.resize(48, 32)
    const member = makeMember(gl)
    sim.setMembers([member])

    // Warm-up: drive the simulation far enough to saturate the keyframe cache,
    // mirroring how a real memory run discards pre-steady-state samples. Once
    // the buffer is full, eviction keeps its resource count pinned at capacity.
    sim.seek((maxKeyframes * 4 * 2) / 60, Number.POSITIVE_INFINITY)
    expect(sim.keyframeCount).toBe(maxKeyframes)

    // Measured phase mirrors the acceptance harness: loop playback with
    // repeated scrubs, reverses, pauses/resumes, resets and occasional
    // size/material changes.
    const samples: number[] = []
    const saturate = (): void => {
      // Rebuild a full keyframe history so each sample reads the saturated
      // high-water mark rather than a transient empty cache after a reset.
      sim.seek((maxKeyframes * 4 * 2) / 60, Number.POSITIVE_INFINITY)
    }
    for (let round = 1; round <= 200; round += 1) {
      const direction = round % 2 === 0 ? 1 : -1
      const moment = direction > 0 ? 0.2 + (round % 7) * 0.08 : 0.9 - (round % 7) * 0.08
      sim.seekTo(moment)
      sim.catchUp(8)
      if (round % 5 === 0) sim.seek((0.15 + (round % 9) * 0.07), 12)
      if (round % 11 === 0) sim.reset()
      if (round % 23 === 0) sim.configure({ meltPoint: 0.4 + (round % 4) * 0.08 })
      if (round % 47 === 0) sim.resize(48 + (round % 3) * 8, 32 + (round % 2) * 6)
      if (round % 50 === 0) {
        saturate()
        samples.push(stats.live())
      }
    }

    expect(samples).toHaveLength(4)
    // Acceptance rule: the last three samples must grow no more than 10% over
    // the second sample (the first one still absorbs post-warm-up settling).
    const baseline = samples[1] as number
    expect(baseline).toBeGreaterThan(0)
    for (const later of samples.slice(1)) {
      const growth = (later - baseline) / baseline
      expect(growth).toBeLessThanOrEqual(0.1)
    }
    // Keyframes stay bounded at capacity regardless of operation count.
    expect(sim.keyframeCount).toBeLessThanOrEqual(maxKeyframes)

    sim.dispose()
    member.texture.dispose()
    expect(stats.live()).toBe(0)
  })
})
