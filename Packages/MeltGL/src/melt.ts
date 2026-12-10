import { Clock } from '@meltgl/animation-clock'
import { Emitter, MeltError, clamp } from '@meltgl/common'
import type { Disposable, FrameInfo } from '@meltgl/common'
import { preferredBackend } from '@meltgl/render-surface'
import { TransitionController } from '@meltgl/transition-controller'
import type { MeltState } from '@meltgl/transition-controller'
import { MELT_DEFAULTS, MELT_RANGES, prefersReducedMotion, resolveMaxStepsPerFrame, validateOptions } from './options.js'
import type { MeltConfig, MeltGLOptions } from './options.js'
import { resolveSource } from './resolveSource.js'
import { SvgRenderer } from './svgRenderer.js'
import { WebglRenderer } from './webglRenderer.js'
import type { MeltRenderer } from './renderer.js'

export interface MeltEvents extends Record<string, unknown> {
  progress: number
  statechange: MeltState
  complete: MeltState
  contextlost: undefined
}

const buildConfig = (options: MeltGLOptions): MeltConfig => ({
  ...options.simulation,
  material: options.material ?? 'wax',
  ...(options.layers && options.layers.length > 0 ? { layers: options.layers } : {}),
})

const asMeltError = (error: unknown): MeltError => {
  if (error instanceof MeltError) return error
  return new MeltError('source-unavailable', error instanceof Error ? error.message : String(error))
}

export class MeltGL extends Emitter<MeltEvents> implements Disposable {
  readonly renderer: MeltRenderer
  readonly transition: TransitionController
  readonly duration: number

  private readonly clock: Clock
  private readonly reducedMotion: boolean
  private prepared = false
  private suspended = false
  private disposed = false

  private constructor(options: MeltGLOptions) {
    super()
    validateOptions(options)
    this.reducedMotion = (options.respectReducedMotion ?? true) && prefersReducedMotion()
    this.duration = clamp(options.duration ?? MELT_DEFAULTS.duration, ...MELT_RANGES.duration)

    const backend = options.backend ?? 'auto'
    const useWebgl = backend === 'webgl2' || (backend === 'auto' && preferredBackend() === 'webgl2')
    const config = buildConfig(options)
    const source = resolveSource(options.source)

    this.renderer = useWebgl
      ? new WebglRenderer({
          target: options.target,
          source,
          key: options.key ?? 'auto',
          simulation: config,
          filters: options.filters ?? [],
          maxPixelRatio: options.maxPixelRatio ?? MELT_DEFAULTS.maxPixelRatio,
          maxStepsPerFrame: resolveMaxStepsPerFrame(options.maxStepsPerFrame),
          onContextLost: () => this.onContextLost(),
          onResize: () => this.handleSurfaceResize(),
        })
      : new SvgRenderer({ target: options.target, source, config, duration: this.duration })

    this.transition = new TransitionController({
      duration: this.reducedMotion ? MELT_DEFAULTS.reducedMotionDuration : this.duration,
      easing: options.easing ?? 'linear',
      loop: options.loop ?? false,
    })

    this.clock = new Clock()
    this.transition.attach(this.clock)
    this.clock.on('tick', this.onTick)
    this.transition.on('statechange', (state) => this.emit('statechange', state))
    this.transition.on('complete', (state) => {
      this.emit('complete', state)
      this.syncClock()
    })
  }

  static async create(options: MeltGLOptions): Promise<MeltGL> {
    const instance = new MeltGL(options)
    try {
      await instance.renderer.prepare()
      instance.prepared = true
      instance.render()
    } catch (error) {
      instance.dispose()
      throw asMeltError(error)
    }
    instance.syncClock()
    if (options.autoPlay) instance.play()
    return instance
  }

  get progress(): number {
    return this.transition.progress
  }

  get state(): MeltState {
    return this.transition.state
  }

  get backend(): 'webgl2' | 'svg' {
    return this.renderer.backend
  }

  get settled(): boolean {
    return this.renderer.settled
  }

  play(): void {
    this.assertLive()
    this.transition.play()
    this.pointRenderer()
    this.syncClock()
  }

  reverse(): void {
    this.assertLive()
    this.transition.reverse()
    this.pointRenderer()
    this.syncClock()
  }

  toggle(): void {
    this.assertLive()
    this.transition.toggle()
    this.pointRenderer()
    this.syncClock()
  }

  pause(): void {
    this.assertLive()
    this.transition.pause()
    this.pointRenderer()
    this.syncClock()
  }

  suspend(): void {
    this.assertLive()
    this.suspended = true
    this.clock.stop()
  }

  resume(): void {
    this.assertLive()
    this.suspended = false
    this.syncClock()
  }

  seek(progress: number): void {
    this.assertLive()
    this.transition.seek(progress)
    // Only repoint the simulation target here. A burst of rapid scrubs must
    // not queue one full seek per event; the frame loop catches up in bounded
    // steps so the canvas always settles on the latest requested moment.
    this.renderer.seekTo(this.transition.eased * this.duration)
    this.renderer.draw({ time: this.clock.time, delta: 0, frame: 0 }, this.transition.progress)
    this.emit('progress', this.transition.progress)
    this.syncClock()
  }

  reset(): void {
    this.assertLive()
    this.transition.reset()
    this.pointRenderer()
    this.render()
  }

  configure(config: MeltConfig): void {
    this.assertLive()
    this.renderer.configure(config)
    // Options may have rebuilt the simulation and discarded its state, so the
    // target must be reasserted from the current progress before redrawing.
    this.pointRenderer()
    this.render()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clock.dispose()
    this.transition.dispose()
    this.renderer.dispose()
    this.clear()
  }

  private assertLive(): void {
    if (this.disposed) throw new MeltError('disposed', 'this melt has been disposed')
  }

  /**
   * Repoint the renderer at the transition's current moment without
   * advancing the simulation. This keeps every transport action (play,
   * reverse, pause, seek, reset, loop flip) anchored to the visible progress,
   * including after a pause of any length.
   */
  private pointRenderer(): void {
    if (!this.prepared || this.disposed) return
    this.renderer.seekTo(this.transition.eased * this.duration)
  }

  /**
   * Called by the WebGL renderer after the surface was rebuilt for a new
   * size. The solver is reinitialised at the new dimensions by the resize, so
   * re-anchor to the current timeline moment and render one frame right away.
   * This keeps a paused/resumed or scrubbed page correct after a resize even
   * when the frame clock had been stopped at rest; the normal bounded
   * catch-up in render()/the clock closes any remaining gap within the same
   * frame budget as dragging.
   */
  private handleSurfaceResize(): void {
    if (!this.prepared || this.disposed) return
    this.render()
  }

  private syncClock(): void {
    if (this.disposed || this.suspended) return
    const needsFrames = this.transition.running || this.renderer.dynamic || !this.renderer.settled
    if (needsFrames) this.clock.start()
    else this.clock.stop()
  }

  private render(frame: FrameInfo = { time: this.clock.time, delta: 0, frame: 0 }): void {
    if (!this.prepared || this.disposed) return
    // The transition may have moved (playback, or a loop direction flip) since
    // the last frame. Repoint the simulation at its current moment first, then
    // close any remaining gap in bounded steps. Rewinds restore a keyframe
    // instead of restarting, so loop boundaries and reverses stay continuous.
    this.renderer.seekTo(this.transition.eased * this.duration)
    this.renderer.advance()
    this.renderer.draw(frame, this.transition.progress)
    this.emit('progress', this.transition.progress)
    this.syncClock()
  }

  private readonly onTick = (frame: FrameInfo): void => {
    this.render(frame)
  }

  private readonly onContextLost = (): void => {
    this.clock.stop()
    this.emit('contextlost', undefined)
  }
}

export const createMelt = (options: MeltGLOptions): Promise<MeltGL> => MeltGL.create(options)
