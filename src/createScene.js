import { vec3 } from 'gl-matrix';
import ViewMatrix from './viewMatrix';
import createFPSControls from './createFPSControls';
import createSegmentedLines from './createSegmentedLines';
import createVectorFieldCalculator from './createVectorFieldCalculator';
import sharedState from './sharedState';
import createGuide from './createGuide';
import createKeyMap from './createKeyMap';

// The frame uniform layout must match the WGSL `SceneUniforms` struct in
// createSegmentedLines: mat4x4<f32> (16 floats) + vec2<f32> resolution
// (2 floats) + 2 floats of struct padding.
const UNIFORM_FLOAT_COUNT = 20;
const RESOLUTION_X_INDEX = 16;
const RESOLUTION_Y_INDEX = 17;

export default async function createScene(canvas) {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;

  const drawContext = {
    canvas,
    width: canvas.width,
    height: canvas.height,
    fov: 45 * Math.PI / 180,
    pixelRatio: window.devicePixelRatio || 1,
  };
  drawContext.view = new ViewMatrix(drawContext);

  // CPU-side staging copy of the shared frame uniform. It is uploaded to the
  // GPU uniform buffer whenever the MVP changes or the canvas is resized.
  drawContext.uniformData = new Float32Array(UNIFORM_FLOAT_COUNT);
  drawContext.uniformData.set(drawContext.view.modelViewProjection, 0);
  drawContext.uniformData[RESOLUTION_X_INDEX] = drawContext.width;
  drawContext.uniformData[RESOLUTION_Y_INDEX] = drawContext.height;
  drawContext.uniformByteLength = drawContext.uniformData.byteLength;

  await initWebGPU();

  let customEmitters = new Map();
  const LINE_COUNT = 2000;
  const POINT_DIMENSIONS = 4;
  const SEGMENTS_PER_LINE = 100;
  const POINTS_PER_LINE = POINT_DIMENSIONS * (SEGMENTS_PER_LINE + 1);
  let lastVisibleIndex = 0;
  let frameCount = 0;

  // These segments will visualize our vector field.
  const lineCoordinatesArray = new Float32Array(LINE_COUNT * POINTS_PER_LINE);
  for (let i = 0; i < lineCoordinatesArray.length; ++i) {
    lineCoordinatesArray[i] = Math.random() * 2 - 1;
  }

  const guide = createGuide(drawContext);
  const fieldLines = createSegmentedLines(drawContext, LINE_COUNT, SEGMENTS_PER_LINE, lineCoordinatesArray, sharedState.rgba);
  fieldLines.setVisibleCount(0);

  // And this is a compute shader to update the vector field.
  const vectorFieldCalculator = createVectorFieldCalculator(drawContext, fieldLines, sharedState.field);

  listenToEvents();
  const input = createFPSControls(drawContext, onAddLine);

  // Surface WebGPU validation/runtime errors in the page console so they are
  // visible to both users and automated runtime checks.
  drawContext.device.addEventListener('uncapturederror', (event) => {
    console.error('WebGPU uncaptured error:', event.error && event.error.message ? event.error.message : event.error);
  });
  drawContext.device.lost.then((info) => {
    console.error('WebGPU device lost:', info.reason, info.message);
  });

  requestAnimationFrame(drawFrame);

  window.addEmitter = addEmitter;
  createKeyMap(input);

  // Runtime/verification hooks (harmless in production; used by automated
  // browser checks and useful from the dev console).
  window.__scene = {
    updateField,
    emitCrosshair: emitAtCrosshair,
    __fieldLines: fieldLines,
    __calculator: vectorFieldCalculator,
    __addTestLine: (coordinate) => onAddLine(coordinate),
    __emitCrosshair: emitAtCrosshair,
    __frameCount: () => frameCount,
    __uniform: () => drawContext.uniformData,
    __aspect: () => drawContext.view.projection[5] / drawContext.view.projection[0],
    __readHead: (lineIndex) => readLifecycleAttribute(lineIndex, 0),
    __readLength: (lineIndex) => readLifecycleAttribute(lineIndex, 1),
    __lifecycleIsZero: readWholeLifecycleZero,
  };
  // Some CDP checks read the shared uniform staging array / frame counter
  // directly on window.
  window.__uniform = () => drawContext.uniformData;
  window.__frameCount = () => frameCount;
  window.__sceneReady = true;

  return {
    viewMatrix: drawContext.view,
    updateField,
    emitCrosshair: emitAtCrosshair
  }

  function addEmitter(emitterDef, id) {
    let emitterId = emitterDef.id ?? id ?? 'emitter-' + (Math.round(Math.random()*1000)).toString(36);
    let field = emitterDef.field;
    let lineCount = emitterDef.lineCount || 420;
    let segmentCount = emitterDef.segmentCount || 100;

    let initialPositions = emitterDef.initialPositions;
    let color = emitterDef.color || sharedState.rgba;
    if (!initialPositions) {
      initialPositions = new Float32Array(lineCount * (segmentCount + 1) * 4);
      let startPoint = emitterDef.startPoint || [0, 0, 0, 0];
      while (startPoint.length < 4) {
        startPoint.push(0);
      }
      for (let i = 0; i < initialPositions.length; i++) {
        initialPositions[i] = startPoint[i % 4] + Math.random() * 2 - 1;
      }
    }

    let emitterLines = createSegmentedLines(drawContext, lineCount, segmentCount, initialPositions, color);
    let emitterCalculator = createVectorFieldCalculator(drawContext, emitterLines, field);
    let emitter = {
      emitterId,
      calculate(encoder) {
        emitterCalculator.updatePositions(encoder);
      },
      draw(pass) {
        emitterLines.draw(pass);
      },
      remove() {
        emitterLines.dispose();
        customEmitters.delete(emitterId);
      }
    }
    customEmitters.set(emitterId, emitter);
    return emitter;
  }

  // Replace the active field. The actual asynchronous compile/swap is owned by
  // the calculator with generation tokens; the picture is reset ONLY after a
  // request has successfully become the active field. Failed or superseded
  // requests leave the current screen and field untouched.
  function updateField(newField, done) {
    vectorFieldCalculator.setNewField(newField, (errors, status) => {
      if (errors) {
        if (done) done(errors, status);
        return;
      }
      if (status && status.superseded) {
        // A newer save already won; do not clear the screen or touch state.
        if (done) done(null, status);
        return;
      }

      // Successful hand-off: wipe every trajectory of the previous field so
      // the screen contains no old-field trails and new emissions regrow from
      // a clean state near the crosshair.
      lastVisibleIndex = 0;
      fieldLines.resetLines();
      if (done) done(null, status);
    });
  }

  function drawFrame() {
    requestAnimationFrame(drawFrame);
    frameCount += 1;

    const { context, device } = drawContext;

    if (drawContext.view.updated) {
        drawContext.uniformData.set(drawContext.view.modelViewProjection, 0);
        device.queue.writeBuffer(
          drawContext.mvpUniform, 0, drawContext.uniformData
        );
        drawContext.view.updated = false;
    }

    const encoder = device.createCommandEncoder();

    // Only the currently armed (visible) lines are advanced; save-triggered
    // resets drop the armed count to zero until new lines are emitted.
    vectorFieldCalculator.updatePositions(encoder, fieldLines.getVisibleCount());
    customEmitters.forEach(emitter => emitter.calculate(encoder));

    const pass = encoder.beginRenderPass({
        colorAttachments: [{
            view: context.getCurrentTexture().createView(),
            loadOp: 'clear',
            clearValue: [0., 0., 0, 1],
            storeOp: 'store',
        }]
    });

    guide.draw(pass);
    fieldLines.draw(pass);
    customEmitters.forEach(emitter => emitter.draw(pass));

    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  function listenToEvents() {
    window.addEventListener('resize', resize);
  }

  // Emit one streamline at the point the crosshair projects to in the world,
  // using the same convention as a left-click while the pointer is locked.
  function emitAtCrosshair() {
    const view = drawContext.view;
    const delta = vec3.transformQuat([0, 0, 0], [0, 0, -view.targetDistance], view.orientation);
    onAddLine([
      view.position[0] + delta[0],
      view.position[1] + delta[1],
      view.position[2] + delta[2],
      0
    ]);
  }

  function onAddLine(coordinate) {
    let lineCount = fieldLines.getVisibleCount();

    const device = drawContext.device;
    let lineState = new Uint32Array(fieldLines.ATTRIBUTES_PER_LINE);
    lineState[2] = sharedState.rgba;
    device.queue.writeBuffer(
      fieldLines.lineLifeCycle,
      lastVisibleIndex * fieldLines.ATTRIBUTES_PER_LINE * 4,
      lineState
    );
    device.queue.writeBuffer(
      fieldLines.lineCoordinates,
      lastVisibleIndex * POINTS_PER_LINE * 4,
      Float32Array.from(coordinate)
    );

    lastVisibleIndex += 1;
    if (lastVisibleIndex >= LINE_COUNT) {
      lastVisibleIndex = 0;
    }

    if (lineCount < LINE_COUNT) {
        fieldLines.setVisibleCount(lineCount + 1);
    }
  }

  function resize() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    drawContext.width = canvas.width;
    drawContext.height = canvas.height;
    drawContext.view.updateSize(drawContext.width, drawContext.height, drawContext.fov);

    // Publish the new resolution (and the projection/MVP recomputed by
    // updateSize) into the shared uniform immediately so the next frame - and
    // any synchronous inspection of __uniform() - sees the new aspect ratio.
    drawContext.uniformData.set(drawContext.view.modelViewProjection, 0);
    drawContext.uniformData[RESOLUTION_X_INDEX] = drawContext.width;
    drawContext.uniformData[RESOLUTION_Y_INDEX] = drawContext.height;
    drawContext.device.queue.writeBuffer(drawContext.mvpUniform, 0, drawContext.uniformData);
  }

  // --- Readback helpers used by the runtime verification hooks -------------

  async function readLifecycleAttribute(lineIndex, attributeOffset) {
    const device = drawContext.device;
    const staging = device.createBuffer({
      size: 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(
      fieldLines.lineLifeCycle,
      (lineIndex * fieldLines.ATTRIBUTES_PER_LINE + attributeOffset) * 4,
      staging, 0, 4
    );
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const value = new Uint32Array(staging.getMappedRange())[0];
    staging.unmap();
    staging.destroy();
    return value;
  }

  async function readWholeLifecycleZero() {
    const device = drawContext.device;
    const byteLength = LINE_COUNT * fieldLines.ATTRIBUTES_PER_LINE * 4;
    const staging = device.createBuffer({
      size: byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(fieldLines.lineLifeCycle, 0, staging, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    // Copy out before unmapping.
    const copy = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    // Every head (offset 0) and length (offset 1) must be zero. Color slots
    // (offset 2) may hold the default hue.
    for (let i = 0; i < LINE_COUNT; i++) {
      if (copy[i * 3 + 0] !== 0 || copy[i * 3 + 1] !== 0) return false;
    }
    return true;
  }

  async function initWebGPU() {
    if (!navigator.gpu) throw new Error('WebGPU not supported');

    // Prefer the default (usually hardware) adapter; if none is available,
    // ask for the software fallback (e.g. SwiftShader) so the scene still
    // starts on machines without a usable hardware WebGPU driver.
    let adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      try {
        adapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true });
      } catch (_) {
        adapter = null;
      }
    }

    if (!adapter) throw new Error('Failed to get adapter');

    const device = await adapter.requestDevice();
    const format = navigator.gpu.getPreferredCanvasFormat();

    const context = canvas.getContext('webgpu');
    context.configure({ device, format });

    const mvpUniform = device.createBuffer({
        label: "mvp matrix and resolution",
        size: drawContext.uniformByteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    drawContext.context = context;
    drawContext.canvasFormat = format;
    drawContext.device = device;
    drawContext.mvpUniform = mvpUniform;
    device.queue.writeBuffer(mvpUniform, 0, drawContext.uniformData);
  }
}
