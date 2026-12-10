// Minimal headless WebGL2 stand-in. It does not rasterise anything; its job
// is to hand back identifiable handle objects and to track the lifetime of
// every GPU resource so the simulation's lifecycle can be asserted in node.

export interface TrackedResource {
  readonly kind: string
  readonly id: number
  disposed: boolean
  readonly stack?: string
}

export interface StubGLStats {
  live(): number
  liveResources(): TrackedResource[]
  created(kind: string): number
  disposed(kind: string): number
}

const RESOURCE_KINDS = [
  'createBuffer',
  'createFramebuffer',
  'createProgram',
  'createShader',
  'createTexture',
  'createVertexArray',
] as const

export interface StubWebGL2 {
  gl: WebGL2RenderingContext
  stats: StubGLStats
}

export const createStubGL = (): StubWebGL2 => {
  const FRAMEBUFFER_COMPLETE = 0x8cd5
  const live = new Set<TrackedResource>()
  const createdCounters = new Map<string, number>()
  const disposedCounters = new Map<string, number>()
  let nextId = 1

  const makeResource = (kind: string): TrackedResource => {
    const resource: TrackedResource = {
      kind,
      id: nextId++,
      disposed: false,
      stack: kind === 'createTexture' ? new Error().stack : undefined,
    }
    live.add(resource)
    createdCounters.set(kind, (createdCounters.get(kind) ?? 0) + 1)
    return resource
  }

  const deleteResource = (kind: string, resource: TrackedResource | null): void => {
    if (!resource) return
    if (resource.disposed) return
    resource.disposed = true
    live.delete(resource)
    disposedCounters.set(kind, (disposedCounters.get(kind) ?? 0) + 1)
  }

  // Constants the production code actually reads. Everything else resolves to
  // a unique numeric token through the proxy.
  const constants: Record<string, number> = {
    FRAMEBUFFER_COMPLETE,
    RGBA16F: 0x881a,
    RG16F: 0x822c,
    R16F: 0x822d,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    RG: 0x8227,
    RED: 0x1903,
    HALF_FLOAT: 0x140b,
    UNSIGNED_BYTE: 0x1401,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER: 0x8d40,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLES: 0x0004,
    UNSIGNED_INT: 0x1405,
    UNSIGNED_SHORT: 0x1403,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ACTIVE_UNIFORMS: 0x8b86,
    TEXTURE0: 0x84c0,
  }

  const base = {
    ...constants,
  } as unknown as WebGL2RenderingContext

  const gl = new Proxy(base, {
    get(target, property, receiver) {
      if (property in target) return Reflect.get(target, property, receiver)
      if (typeof property !== 'string') return undefined
      // Any unrecognised numeric enum: a stable non-zero token.
      if (/^[A-Z][A-Z0-9_]*$/.test(property)) return 0x9000 + (property.length * 31 + property.charCodeAt(0))
      // Methods are harmless no-ops unless overridden below.
      return () => undefined
    },
  })

  const define = (name: string, value: unknown): void => {
    Object.defineProperty(gl, name, { value, configurable: true, writable: true })
  }

  for (const kind of RESOURCE_KINDS) {
    define(kind, () => makeResource(kind))
  }
  define('deleteBuffer', (r: TrackedResource | null) => deleteResource('createBuffer', r))
  define('deleteFramebuffer', (r: TrackedResource | null) => deleteResource('createFramebuffer', r))
  define('deleteProgram', (r: TrackedResource | null) => deleteResource('createProgram', r))
  define('deleteShader', (r: TrackedResource | null) => deleteResource('createShader', r))
  define('deleteTexture', (r: TrackedResource | null) => deleteResource('createTexture', r))
  define('deleteVertexArray', (r: TrackedResource | null) => deleteResource('createVertexArray', r))

  // Program introspection: report no active uniforms so Program keeps an empty
  // map, and pretend shaders compile and programs link.
  define('getShaderParameter', (_shader: unknown, pname: number) => (pname === gl.COMPILE_STATUS ? true : 0))
  define('getShaderInfoLog', () => '')
  define('getProgramParameter', (_program: unknown, pname: number) => {
    if (pname === gl.LINK_STATUS) return true
    if (pname === gl.ACTIVE_UNIFORMS) return 0
    return 0
  })
  define('getProgramInfoLog', () => '')
  define('getActiveUniform', () => null)
  define('getUniformLocation', () => null)
  define('checkFramebufferStatus', () => FRAMEBUFFER_COMPLETE)
  define('getExtension', () => ({}))
  define('isContextLost', () => false)

  const stats: StubGLStats = {
    live: () => live.size,
    liveResources: () => [...live],
    created: (kind: string) => createdCounters.get(kind) ?? 0,
    disposed: (kind: string) => disposedCounters.get(kind) ?? 0,
  }

  return { gl, stats }
}
