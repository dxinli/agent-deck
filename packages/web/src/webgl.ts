// Whether the browser renders WebGL in software. xterm's WebGL addon uploads glyphs and draws every frame; a software
// rasterizer (SwiftShader, llvmpipe, the Windows basic display driver) does that on the CPU and is several times slower
// than xterm's DOM renderer for a dense TUI screen, with long main-thread tasks that also delay input and output.
// Callers keep the DOM renderer there and use WebGL only where a GPU backs it.

/** Renderer names of software WebGL implementations (ANGLE's SwiftShader, Mesa's llvmpipe/softpipe/swrast, Windows' basic driver). */
const SOFTWARE = /\b(swiftshader|llvmpipe|softpipe|swrast|software|microsoft basic render|basic render driver|mesa offscreen)\b/i;

/** True when a WebGL renderer string names a software implementation. Unknown or empty renderer names are not treated as software. */
export const isSoftwareRenderer = (renderer: string | null | undefined): boolean => !!renderer && SOFTWARE.test(renderer);

/**
 * The browser's WebGL2 renderer name, when a context can be created. The probe context is released at once (and with it
 * its WebGL context slot); a browser without WebGL2, or an environment without canvas support (tests), gives undefined.
 */
export function webglRendererName(): string | undefined {
  if (typeof document === "undefined" || typeof WebGL2RenderingContext === "undefined") return undefined;
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = document.createElement("canvas").getContext("webgl2");
  } catch {
    return undefined;
  }
  if (!gl) return undefined;
  try {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    return typeof renderer === "string" ? renderer : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {}
  }
}

// The probe creates and releases a WebGL context; its answer cannot change during the page's life, so it is taken once.
let softwareCache: boolean | undefined;

/** True when this browser's WebGL2 runs on a software renderer (so the DOM renderer is the faster one). */
export const isSoftwareWebgl = (): boolean => (softwareCache ??= isSoftwareRenderer(webglRendererName()));

/** Test seam: forget the cached probe (the next call probes again). */
export const resetSoftwareWebglProbe = (): void => void (softwareCache = undefined);