import GLib from "gi://GLib?version=2.0"

// ============================================================================
// anim.ts — shared animation-timing knob for the island.
//
// SLOWMO is a global slow-motion multiplier for DEBUGGING animation fluidity
// (the goo bud-off, the calendar open/close choreography, the side-pill
// reveals). 1 = normal speed — the DEFAULT, so this module is a NO-OP in
// production (ms(450) === 450). Bump it to watch every phase in slow motion and
// see exactly where the goo / pill / dropdown desync.
//
//   echo 8 > ~/.config/ags/slowmo && systemctl --user restart dynamic-island
//   echo 1 > ~/.config/ags/slowmo && systemctl --user restart dynamic-island   (normal)
//   (or export ISLAND_SLOWMO=8 in the service env)
//
// Read ONCE at startup: CSS transition durations are baked into the stylesheet
// at app.start and can't change live, so changing SLOWMO needs a service
// restart. NOTE (project memory): restarts orphan layer surfaces — a relog
// clears them; minimise restarts during a session.
//
// Wrap EVERY animation duration in ms() and every tween/choreography interval
// in ms() so they all scale together (CSS, GTK revealers, JS tweens, the goo).
// Do NOT wrap polling intervals (hover, clock, timer ticks) — those aren't
// animations and slowing them just makes the UI feel laggy.
// ============================================================================
function readSlowmo(): number {
  const env = GLib.getenv("ISLAND_SLOWMO")
  if (env) {
    const n = parseFloat(env)
    if (n > 0) return n
  }
  try {
    const [ok, bytes] = GLib.file_get_contents(`${GLib.get_home_dir()}/.config/ags/slowmo`)
    if (ok) {
      const n = parseFloat(new TextDecoder().decode(bytes).trim())
      if (n > 0) return n
    }
  } catch (_e) {
    /* no file → normal speed */
  }
  return 1
}

export const SLOWMO = readSlowmo()

// Scale a base duration/interval (in ms) by SLOWMO, rounded to an int.
export const ms = (base: number) => Math.round(base * SLOWMO)
