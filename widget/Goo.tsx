import app from "ags/gtk4/app"
import { Astal, Gtk, Gdk } from "ags/gtk4"
import { interval } from "ags/time"
import GObject from "gi://GObject?version=2.0"
import Graphene from "gi://Graphene?version=1.0"
import { SLOWMO, ms } from "./anim"

// ============================================================================
// Goo.tsx — "gooey"/metaball detachment, native (NO GLSL).
//
// GskGLShader (the only way to push custom GLSL via snapshot) is DEPRECATED
// since GTK 4.16 and is a no-op on the default ngl/Vulkan renderer (we're on
// 4.22). So instead of a shader we rebuild the classic SVG goo filter out of
// two render nodes that the modern renderer DOES support:
//
//   push_blur(radius)            == feGaussianBlur   (soften the blobs)
//   push_color_matrix(M, offset) == feColorMatrix    (snap the blurred alpha
//                                                      back to a hard edge)
//
// Two solid blobs blurred together overlap in the blur halo; the alpha
// threshold then re-hardens that overlap into a single liquid "neck" → goo.
//
// CONSTRAINT this respects: the threshold acts on ONE surface's alpha buffer,
// so blobs only merge if they live in the SAME widget tree. Our real pill /
// music / voice are 3 separate layer-shell windows that CAN'T goo across each
// other. The trick: don't merge them — during the ~entry animation we spawn a
// throwaway transparent overlay window holding FAKE duplicate blobs, goo those,
// then crossfade to the real (separate, crisp) windows and destroy the overlay.
// Nothing about the steady-state layout changes.
// ============================================================================

// ---- tunables -------------------------------------------------------------
// BLUR sets how far two blobs can "reach" to fuse; GAIN/BIAS are the alpha
// threshold (survive iff blurred_alpha > BIAS/GAIN). Higher GAIN = crisper
// edge. These three are the whole look — tweak them first.
const BLUR = 4
const ALPHA_GAIN = 19
const ALPHA_BIAS = 8

// Transparent breathing room around the blobs so the blur halo isn't clipped
// to the widget bounds (a hard rectangle of cut-off goo otherwise).
const PAD = 18

// ---- one-time CSS ----------------------------------------------------------
// Reuses the host's @bg (defined in app.ts via app.start css) so the fake
// blobs match the real pills automatically. reset=false keeps the host css.
// Radii mirror app.ts: date-pill = 14px, music/voice pill = 9999px (circle).
let cssDone = false
function ensureCss() {
  if (cssDone) return
  cssDone = true
  app.apply_css(
    `
    window.goo-window { background: transparent; }
    .goo-pill { background-color: @bg; border-radius: 14px; }
    .goo-dot  { background-color: @bg; border-radius: 9999px; }
    `,
    false,
  )
}

// ---- GooBox: the filter ----------------------------------------------------
// A plain Box that lays out its children normally but, on snapshot, wraps them
// in blur (inner) + alpha-contrast color-matrix (outer) → the goo.
export class GooBox extends Gtk.Box {
  vfunc_snapshot(snapshot: Gtk.Snapshot) {
    // Diagonal color matrix, column-major: index 15 (alpha) = GAIN, rest
    // identity → a' = a*GAIN, rgb untouched. Diagonal ⇒ transpose-invariant,
    // so GSK's exact matrix convention doesn't bite us here.
    const m = new Graphene.Matrix()
    m.init_from_float([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, ALPHA_GAIN,
    ])
    const offset = new Graphene.Vec4()
    offset.init(0, 0, 0, -ALPHA_BIAS) // a' = a*GAIN - BIAS, clamped → hard edge

    snapshot.push_color_matrix(m, offset) // OUTER: threshold the blurred result
    snapshot.push_blur(BLUR) //              INNER: blur the raw blobs
    let child = this.get_first_child()
    while (child) {
      this.snapshot_child(child, snapshot)
      child = child.get_next_sibling()
    }
    snapshot.pop() // end blur
    snapshot.pop() // end color matrix
  }
}
GObject.registerClass({ GTypeName: "IslandGooBox" }, GooBox)

// ---- helpers ---------------------------------------------------------------
function blob(cls: string, w: number, h: number): Gtk.Box {
  const b = new Gtk.Box()
  b.add_css_class(cls)
  b.set_size_request(w, h)
  return b
}

function screenWidth(): number {
  try {
    const m0 = Gdk.Display.get_default()?.get_monitors().get_item(0) as Gdk.Monitor | null
    if (m0) return m0.get_geometry().width
  } catch (_e) {
    /* fallback */
  }
  return 1920
}

// Monotonic easings (NO overshoot — overshoot made the pastille dash past its
// rest point and snap back right as the crossfade fired = "strange" jump).
//   APPEAR: decelerate out to rest.   DISAPPEAR: accelerate back into the pill.
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3)
const easeInCubic = (t: number) => t * t * t

// "in" appear: the blob starts as a CIRCLE and stretches to the measured pill
// width after a slight delay, reaching full width BEFORE it lands (a liquid grow,
// not a pop-in at target size). Both are fractions of the travel duration.
const WIDTH_DELAY = 0.15 // hold a circle for this fraction of the travel, then…
const WIDTH_GROW = 0.5 //   …ease the width over this fraction (full at 0.65 < 1)

// ---- playDetach ------------------------------------------------------------
// Spawns the throwaway goo overlay and animates the pastille budding off (mode
// "in") or merging back into (mode "out") the pill, then fades the overlay out.
// The real CENTRE pill stays visible the whole time — the overlay only draws an
// anchor on the pill's end + the pastille (no full fake pill, no morph). The
// CALLER only:
//   • on "in": reveals the real side window in onDone (it crossfades in OVER the
//     blob, which is HELD opaque on a lower layer until the pill is solid), and
//   • on "out": hides the real side window when calling — the opaque goo
//     pastille starts exactly over it, covering the hand-off.
//
// All coords are screen px. `restInner` = distance from centre to the
// pastille's INNER edge at rest (e.g. pillNat/2 + GAP, the same number Island
// already computes for `targetOffset`). `side` = which side of the pill it
// detaches toward.
export interface DetachOpts {
  side: "left" | "right"
  mode?: "in" | "out" // "in" = appear (bud OUT), "out" = disappear (suck IN). def "in"
  centerX?: number //   default = screen centre
  pillHalf: number //   half the centre pill's width
  restInner: number //  centre→pastille inner edge at rest
  pillH?: number //     pill height (default 28, = app.ts min-height)
  dot?: number //       pastille HEIGHT (and width when no widthOf); default 28
  widthOf?: () => number // blob WIDTH each frame (real pill width); absent → circle (w=h)
  overlap?: number //   how far the pastille starts INSIDE the pill (default 22)
  duration?: number //  ms of travel (default 380)
  topY?: number //      blob top, screen px (default 4 = date-root padding-top),
  //                    so the goo lines up with the real pills → no jump at the
  //                    crossfade. The blur halo above is clipped a few px (the
  //                    window top is the screen top); harmless for a side neck.
  onDone?: () => void // "in": fired when the blob lands at rest → reveal the real pill
}

export function playDetach(opts: DetachOpts): () => void {
  ensureCss()

  const pillH = opts.pillH ?? 28
  const dotH = opts.dot ?? 28 // blob HEIGHT (= the side pill's min-height)
  const overlap = opts.overlap ?? 22
  const duration = (opts.duration ?? 380) * SLOWMO
  const centerX = opts.centerX ?? screenWidth() / 2
  const topY = opts.topY ?? 4
  const mode = opts.mode ?? "in"
  const dir = opts.side === "right" ? 1 : -1
  const W = screenWidth()
  const H = topY + Math.max(pillH, dotH) + PAD

  // Blob WIDTH tracks the REAL pill so the bud matches a wide text pill
  // (timer/meeting/record), not just a 28px circle. Re-read each frame: at the
  // "in" the pill's label may not be laid out at frame 0, but it is by the time
  // the blob lands → the hand-off width is always right (and the blob grows into
  // it, a nice liquid touch). No widthOf (music/voice) → width = height = circle,
  // exactly as before. Never narrower than the height (a stadium ≥ its end-cap).
  const measureW = opts.widthOf ?? (() => dotH)
  const widthAt = () => Math.max(dotH, Math.round(measureW()))
  let dotW = mode === "in" ? dotH : widthAt() // "in" starts a CIRCLE (grows below); "out" starts full

  // Canvas: full-width transparent overlay so Fixed X == screen X.
  const { TOP, LEFT, RIGHT } = Astal.WindowAnchor
  const win = new Astal.Window({
    application: app,
    namespace: "island-goo",
    // TOP (behind the OVERLAY pills): the anchor sits ON the pill so behind, it's
    // hidden by the pill (no more covering the clock/weather); the pastille buds
    // out to the SIDE, beyond the pill's edge, so THAT part stays visible.
    layer: Astal.Layer.TOP,
    anchor: TOP | LEFT | RIGHT,
    exclusivity: Astal.Exclusivity.IGNORE,
  })
  win.add_css_class("goo-window")

  const fixed = new Gtk.Fixed()
  fixed.set_size_request(W, H)

  const goo = new GooBox()
  goo.append(fixed)
  win.set_child(goo)

  // ANCHOR: a circle (Ø = pillH) sitting on the pill's rounded END. A pill of
  // height H has end-caps that are semicircles of radius H/2, so this circle's
  // outer half coincides EXACTLY with the real pill's end — the neck appears to
  // grow straight out of it, and the real pill (clock + text) stays fully
  // VISIBLE (no morph, no full fake pill over the centre). Its inner half is
  // buried in the pill (same @bg → invisible).
  const anchorCx = centerX + dir * (opts.pillHalf - pillH / 2)
  const anchor = blob("goo-dot", pillH, pillH)
  fixed.put(anchor, anchorCx - pillH / 2, topY)

  // Pastille, vertically centred on the pill.
  const dotY = topY + (pillH - dotH) / 2
  const pastille = blob("goo-dot", dotW, dotH)
  const leftOf = (inner: number) => {
    const edgeX = centerX + dir * inner
    return dir > 0 ? edgeX : edgeX - dotW // right side: inner edge IS the left;
    //                                      left side: left = inner edge - width
  }

  // Travel (signed inner-edge distance from centre): "in" = merged → rest (bud
  // out); "out" = rest → merged (suck back in).
  const innerMerged = opts.pillHalf - overlap
  const innerRest = opts.restInner
  const fromInner = mode === "out" ? innerRest : innerMerged
  const toInner = mode === "out" ? innerMerged : innerRest
  const ease = mode === "out" ? easeInCubic : easeOutCubic

  fixed.put(pastille, leftOf(fromInner), dotY)
  win.set_visible(true)

  // ---- animate ----
  // "in" (appear): travel OUT, then HOLD the blob fully opaque (no fade) while
  // the caller's real pill crossfades in ON TOP (the pill window is on a higher
  // layer). The solid blob behind fills every not-yet-opaque pixel, so the
  // hand-off has NO gap and NO transparency dip; once the pill is solid we just
  // destroy the now-occluded blob. "out" (disappear): travel back IN, then fade
  // the blob out as it merges into the pill.
  const isIn = mode === "in"
  // in: hold ≥ the pill's reveal crossfade (ms(250) in Island) + margin, so the
  // pill is fully opaque before the blob behind it is destroyed. out: short fade.
  const TAIL_MS = isIn ? ms(300) : 100 * SLOWMO
  const FRAME = 16
  const total = duration + TAIL_MS
  let elapsed = 0
  let announced = false
  let timer: { cancel: () => void } | null = null
  let dead = false
  const destroy = () => {
    if (dead) return // idempotent: natural end AND abort can both call this
    dead = true
    timer?.cancel()
    timer = null
    win.destroy()
  }
  timer = interval(FRAME, () => {
    elapsed += FRAME
    const p = Math.min(1, elapsed / duration)
    const inner = fromInner + (toInner - fromInner) * ease(p)
    // Width: "in" grows CIRCLE → measured target after WIDTH_DELAY, reaching full
    // BEFORE it lands (liquid stretch, not a pop-in at target size). The delay
    // also hides the 1-frame measure race at the start of "in" (ext≈0 → a circle
    // regardless of the not-yet-laid-out label). "out" stays full width (the pill
    // it replaces is full-size) and just retracts.
    const local = easeOutCubic(Math.max(0, Math.min(1, (p - WIDTH_DELAY) / WIDTH_GROW)))
    const ext = isIn ? local : 1
    const w = Math.round(dotH + (widthAt() - dotH) * ext)
    if (w !== dotW) {
      dotW = w
      pastille.set_size_request(dotW, dotH)
    }
    fixed.move(pastille, Math.round(leftOf(inner)), dotY)

    if (elapsed >= duration) {
      if (!announced) {
        announced = true
        // in: reveal the real pill NOW — it crossfades in over the held opaque
        // blob (no gap). out: nothing to reveal.
        opts.onDone?.()
      }
      if (!isIn) {
        // out only: dissolve the blob once it has merged back into the pill.
        const fp = Math.min(1, (elapsed - duration) / TAIL_MS)
        win.opacity = 1 - fp
      }
    }
    if (elapsed >= total) destroy()
  })

  // Caller can abort early (e.g. state flipped back mid-animation).
  return destroy
}

// ---- playFlip --------------------------------------------------------------
// A side pill changed slots (e.g. a timer on the RIGHT when Spotify starts and
// music claims the right → the timer moves to the LEFT). Instead of the window
// teleporting, the caller unmaps it and we fly a throwaway blob from the OLD
// rest position ACROSS the centre to the NEW one. On the TOP layer (behind the
// OVERLAY pills) so the clock stays readable — the blob ducks BEHIND the date
// pill mid-trip and re-emerges on the far side. The caller hides the real pill
// for the whole trip and re-shows it at `to` in onDone (it lands OVER the blob,
// which is held opaque, then destroyed). Width is identical on both sides, so
// this is a pure translate — no circle→stadium grow.
export interface FlipOpts {
  from: "left" | "right"
  to: "left" | "right"
  restInner: number //  centre→pill inner edge at rest (same number Island computes)
  width: number //      the pill's width (identical on both sides)
  centerX?: number
  pillH?: number //     pill height (default 28)
  topY?: number //      blob top (default 4)
  duration?: number //  ms of travel (default 460)
  onDone?: () => void // fired at landing → caller re-shows the real pill at `to`
}

export function playFlip(opts: FlipOpts): () => void {
  ensureCss()
  const pillH = opts.pillH ?? 28
  const dotH = pillH
  const dotW = Math.max(dotH, Math.round(opts.width))
  const duration = (opts.duration ?? 460) * SLOWMO
  const centerX = opts.centerX ?? screenWidth() / 2
  const topY = opts.topY ?? 4
  const W = screenWidth()
  const H = topY + Math.max(pillH, dotH) + PAD

  const { TOP, LEFT, RIGHT } = Astal.WindowAnchor
  const win = new Astal.Window({
    application: app,
    namespace: "island-goo",
    layer: Astal.Layer.TOP, // behind the pills → the clock stays visible
    anchor: TOP | LEFT | RIGHT,
    exclusivity: Astal.Exclusivity.IGNORE,
  })
  win.add_css_class("goo-window")
  const fixed = new Gtk.Fixed()
  fixed.set_size_request(W, H)
  const goo = new GooBox()
  goo.append(fixed)
  win.set_child(goo)

  // Blob left-edge X at a side's rest position (mirrors playDetach.leftOf).
  const restLeftX = (side: "left" | "right") => {
    const edgeX = centerX + (side === "right" ? 1 : -1) * opts.restInner
    return side === "right" ? edgeX : edgeX - dotW
  }
  const xFrom = restLeftX(opts.from)
  const xTo = restLeftX(opts.to)
  const dotY = topY + (pillH - dotH) / 2
  const dot = blob("goo-dot", dotW, dotH)
  fixed.put(dot, Math.round(xFrom), dotY)
  win.set_visible(true)

  // easeInOut: accelerate off the old side, decelerate onto the new.
  const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
  const TAIL_MS = ms(300) // hold opaque while the real pill re-shows over it
  const FRAME = 16
  const total = duration + TAIL_MS
  let elapsed = 0
  let announced = false
  let timer: { cancel: () => void } | null = null
  let dead = false
  const destroy = () => {
    if (dead) return
    dead = true
    timer?.cancel()
    timer = null
    win.destroy()
  }
  timer = interval(FRAME, () => {
    elapsed += FRAME
    const p = Math.min(1, elapsed / duration)
    fixed.move(dot, Math.round(xFrom + (xTo - xFrom) * easeInOut(p)), dotY)
    if (elapsed >= duration && !announced) {
      announced = true
      opts.onDone?.() // re-show the real pill at `to`, over the held-opaque blob
    }
    if (elapsed >= total) destroy()
  })
  return destroy
}

// ---- demo ------------------------------------------------------------------
// Standalone visual check (not used by Island). Plays a detach on each side,
// looping, so you can eyeball the goo. Run from a throwaway entry:
//   import { demo } from "./widget/Goo"; app.start({ css, main: demo })
export function demo(): void {
  const W = screenWidth()
  const loop = () => {
    playDetach({ side: "right", pillHalf: 105, restInner: 105 + 2 })
    playDetach({ side: "left", pillHalf: 105, restInner: 105 + 2 })
  }
  loop()
  interval(1600, loop)
}
