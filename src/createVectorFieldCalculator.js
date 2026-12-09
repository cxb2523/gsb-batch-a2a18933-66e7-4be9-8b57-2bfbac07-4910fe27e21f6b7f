export default function createVectorFieldCalculator(drawContext, segmentedLines, field) {
  const WORKGROUP_SIZE = 8;
  const {
    POINT_DIMENSIONS, POINTS_PER_LINE, LINE_COUNT, SEGMENTS_PER_LINE, ATTRIBUTES_PER_LINE,
    lineCoordinates, lineLifeCycle
  } = segmentedLines;
  const { device } = drawContext;

  const computeBindGroupLayout = device.createBindGroupLayout({
    label: 'Flow simulation bind group layout',
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'storage' }
    }, {
      binding: 1,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'storage' }
    }]
  });

  const computePipelineLayout = device.createPipelineLayout({
    label: 'Flow simulation compute pipeline layout',
    bindGroupLayouts: [computeBindGroupLayout]
  });

  const computeBindGroup = device.createBindGroup({
    label: 'Line render compute bind group A',
    layout: computeBindGroupLayout,
    entries: [{
      binding: 0,
      resource: { buffer: lineCoordinates, }
    }, {
      binding: 1,
      resource: { buffer: lineLifeCycle, }
    },
    ]
  });

  // Monotonic token of the most recent save request. Every async compilation
  // captures the token it started with and is allowed to publish its pipeline
  // only while its token is still the latest. This makes out-of-order
  // completions, failed compiles and superseded requests incapable of switching
  // the running scene back to an older field.
  let latestRequestToken = 0;

  // Version of the field that is currently active. The scene boots with the
  // field from sharedState (version 1); it is incremented only when a save is
  // successfully compiled AND becomes the active field. Failed or superseded
  // requests never bump it.
  let activeFieldVersion = 1;

  // The single pipeline/module pair currently driving the simulation.
  let activePipeline;
  let activeShaderModule;
  ({ pipeline: activePipeline, shaderModule: activeShaderModule } = createPipeline(field, 'Flow simulation initial pipeline'));

  return {
    updatePositions,
    setNewField,
    // Test/observability hook: version of the field currently in use.
    __version: () => activeFieldVersion
  };

  function setNewField(newField, onDone) {
    const requestToken = ++latestRequestToken;

    let shaderModule;
    try {
      shaderModule = device.createShaderModule({
        label: 'Flow simulation shader',
        code: buildShaderCode(newField)
      });
    } catch (err) {
      // Module creation itself threw (API validation). Report only if this
      // request is still the newest; otherwise it was superseded.
      if (requestToken !== latestRequestToken) {
        if (onDone) onDone(null, { superseded: true, version: activeFieldVersion });
      } else if (onDone) {
        onDone(String(err && err.message ? err.message : err));
      }
      return;
    }

    shaderModule.getCompilationInfo().then((info) => {
      // A newer save landed while this shader was compiling. This request can
      // never become active: release its GPU resources and report superseded.
      if (requestToken !== latestRequestToken) {
        releaseShaderModule(shaderModule);
        if (onDone) onDone(null, { superseded: true, version: activeFieldVersion });
        return;
      }

      const errors = info.messages.filter((m) => m.type === 'error');
      if (errors.length > 0) {
        // Compilation failed: the current pipeline/field stays exactly as-is.
        // The failed module owns no pipeline and is released.
        console.error('Error compiling shader:', errors);
        releaseShaderModule(shaderModule);
        if (onDone) onDone(errors[0].message);
        return;
      }

      let updatedPipeline;
      try {
        updatedPipeline = device.createComputePipeline({
          label: 'Flow simulation pipeline',
          layout: computePipelineLayout,
          compute: {
            module: shaderModule,
            entryPoint: 'computeMain',
          }
        });
      } catch (err) {
        releaseShaderModule(shaderModule);
        if (onDone) onDone(String(err && err.message ? err.message : err));
        return;
      }

      // A save may have landed during the (synchronous) pipeline creation too.
      if (requestToken !== latestRequestToken) {
        releaseShaderModule(shaderModule);
        // GPUPipeline has no destroy(); dropping the reference lets the device
        // reclaim it once in-flight work finishes.
        if (onDone) onDone(null, { superseded: true, version: activeFieldVersion });
        return;
      }

      // Atomic hand-off: from the next frame on only the newest field runs.
      const previousShaderModule = activeShaderModule;
      activePipeline = updatedPipeline;
      activeShaderModule = shaderModule;
      activeFieldVersion += 1;

      // Retire the previous field's shader module. The old pipeline reference
      // is dropped here as well; no per-save GPU objects are retained.
      releaseShaderModule(previousShaderModule);

      if (onDone) onDone(null, { version: activeFieldVersion });
    }).catch((err) => {
      releaseShaderModule(shaderModule);
      if (requestToken !== latestRequestToken) {
        if (onDone) onDone(null, { superseded: true, version: activeFieldVersion });
      } else if (onDone) {
        onDone(String(err && err.message ? err.message : err));
      }
    });
  }

  function updatePositions(encoder, activeLineCount = LINE_COUNT) {
    // Only lines that have actually been emitted/armed need simulation. The
    // caller passes the visible (armed) line count; dispatching zero groups
    // when nothing is armed avoids churning every slot from its random seed
    // and keeps a just-reset lifecycle buffer at zero until new lines grow.
    const requested = Number.isFinite(activeLineCount) ? Math.trunc(activeLineCount) : LINE_COUNT;
    const count = Math.max(0, Math.min(LINE_COUNT, requested));
    const workgroupCount = Math.ceil(count / WORKGROUP_SIZE);
    if (workgroupCount <= 0) {
      return;
    }

    const computePass = encoder.beginComputePass();
    computePass.setPipeline(activePipeline);
    computePass.setBindGroup(0, computeBindGroup);
    computePass.dispatchWorkgroups(workgroupCount);
    computePass.end();
  }

  function createPipeline(field, label) {
    const shaderModule = device.createShaderModule({
      label: label || 'Flow simulation shader',
      code: buildShaderCode(field)
    });
    const pipeline = device.createComputePipeline({
      label: 'Flow simulation pipeline',
      layout: computePipelineLayout,
      compute: {
        module: shaderModule,
        entryPoint: 'computeMain',
      }
    });
    return { pipeline, shaderModule };
  }

  // GPUShaderModule.destroy() is available in newer WebGPU implementations;
  // where it is not, dropping the reference is the supported reclamation path.
  // The call is best-effort and must never break the save state machine.
  function releaseShaderModule(shaderModule) {
    if (!shaderModule) return;
    try {
      if (typeof shaderModule.destroy === 'function') {
        shaderModule.destroy();
      }
    } catch (_) {
      // Already destroyed or the implementation rejected the call; the
      // reference is dropped regardless.
    }
  }

  function buildShaderCode(field) {
    return `
        @group(0) @binding(0) var<storage, read_write> lineCoordinates: array<f32>;
        @group(0) @binding(1) var<storage, read_write> lineLifeCycle: array<u32>;

        ${field}

        fn rk4(pos: vec4f) -> vec4f {
            let k1 = getVelocityAtPoint(pos);
            let k2 = getVelocityAtPoint(pos + 0.5 * dt * k1);
            let k3 = getVelocityAtPoint(pos + 0.5 * dt * k2);
            let k4 = getVelocityAtPoint(pos + dt * k3);
            return pos + dt * (k1 + 2.0 * k2 + 2.0 * k3 + k4) / 6.0;
        }

        fn rand(co: vec4f) -> f32 {
            let t = dot(vec4f(12.9898, 78.233, 53.12, 4375.85453), co);
            let x = sin(t) * (4375.85453 + t);
            return fract(x);
        }

        @compute
        @workgroup_size(${WORKGROUP_SIZE})
        fn computeMain(@builtin(global_invocation_id) cell: vec3u) {
            let lineIndex = cell.x;
            if (lineIndex >= ${LINE_COUNT}) {
                return;
            }
            // first we get the last point in the line:
            var lineHead   = lineLifeCycle[lineIndex * ${ATTRIBUTES_PER_LINE} + 0];
            var lineLength = lineLifeCycle[lineIndex * ${ATTRIBUTES_PER_LINE} + 1];
            var lastPosIndex = lineIndex * ${POINTS_PER_LINE} + lineHead * ${POINT_DIMENSIONS};
            var lastPos = vec4f(
                lineCoordinates[lastPosIndex + 0], lineCoordinates[lastPosIndex + 1],
                lineCoordinates[lastPosIndex + 2], lineCoordinates[lastPosIndex + 3]
                );

            if (rand(lastPos * f32(lineIndex)) > 10) { // disabled temporary
                lastPos = vec4f(rand(lastPos), rand(lastPos - 1), rand(lastPos + 1), rand(lastPos + 2)) * 2.0 - 1.0;

                lastPosIndex = lineIndex * ${POINTS_PER_LINE} + (${SEGMENTS_PER_LINE} * ${POINT_DIMENSIONS});
                lineCoordinates[lastPosIndex + 0] = lastPos.x;
                lineCoordinates[lastPosIndex + 1] = lastPos.y;
                lineCoordinates[lastPosIndex + 2] = lastPos.z;
                lineCoordinates[lastPosIndex + 3] = lastPos.w;
                lineLength = 0;
                lineHead = ${SEGMENTS_PER_LINE};
            }

            // advance it:
            let newPos = rk4(lastPos);

            // Update the line:
            let newLength = clamp(1 + lineLength, 0, ${SEGMENTS_PER_LINE});
            let newPosIndex = lineIndex * ${POINTS_PER_LINE} + ((lineHead + 1) * ${POINT_DIMENSIONS}) % (${POINTS_PER_LINE});
            lineCoordinates[newPosIndex + 0] = newPos.x;
            lineCoordinates[newPosIndex + 1] = newPos.y;
            lineCoordinates[newPosIndex + 2] = newPos.z;
            lineCoordinates[newPosIndex + 3] = newPos.w;

            lineLifeCycle[lineIndex * ${ATTRIBUTES_PER_LINE} + 0] = (lineHead + 1) % (${SEGMENTS_PER_LINE + 1});
            lineLifeCycle[lineIndex * ${ATTRIBUTES_PER_LINE} + 1] = newLength;
        }
        `;
  }
}
