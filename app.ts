import GLib from "gi://GLib?version=2.0"
import app from "ags/gtk4/app"
import Island, { timerControl, batteryControl } from "./widget/Island"
import { ms } from "./widget/anim"

// --- Theme-agnostic: pull colors from omarchy's CURRENT theme ---
// Every omarchy theme ships a waybar.css defining @background / @foreground.
function themeColors() {
  const path = `${GLib.get_home_dir()}/.config/omarchy/current/theme/waybar.css`
  let bg = "#1e1e2e"
  let fg = "#eeeeee"
  try {
    const [ok, bytes] = GLib.file_get_contents(path)
    if (ok) {
      const txt = new TextDecoder().decode(bytes)
      const bgm = txt.match(/@define-color\s+background\s+(#[0-9a-fA-F]{3,8})/)
      const fgm = txt.match(/@define-color\s+foreground\s+(#[0-9a-fA-F]{3,8})/)
      if (bgm) bg = bgm[1]
      if (fgm) fg = fgm[1]
    }
  } catch (_e) {
    // keep fallbacks
  }
  return { bg, fg }
}

const { bg, fg } = themeColors()

const css = `
@define-color bg ${bg};
@define-color fg ${fg};

window.island-window { background: transparent; }

/* Transparent padding around each widget = breathing room at the top AND
   room for the drop shadow to render (the surface is content-sized, so
   without this the shadow gets clipped to a hard rectangle). */
.date-root {
  /* FIXED width (min-width == .cal-root's, side padding == .cal-root's) so the
     date window and the cal window are the SAME fixed-size surface, centred on
     the same pixel. The pill grows INSIDE this fixed window via widthRequest
     (GTK relayout — smooth) instead of resizing the layer surface (a Wayland
     reconfigure — janky, and it desynced from the calendar's own resize). The
     pill is centred inside via hexpand + halign:CENTER.
     min-width == CARD_W (478) so the date window is the SAME 538px surface as the
     cal window (478 card + 60 padding) → the pill can grow to the FULL card width
     and the two read as ONE block, edge-to-edge. */
  min-width: 478px;
  padding: 4px 30px 6px 30px;
}
.music-root {
  padding: 4px 22px 18px 4px;
  /* Fixed width = the window never resizes on hover, so the reveal animates
     inside GTK (smooth, every time) instead of racing the layer surface. */
  min-width: 420px;
}
/* ---------- date / time pill = the block's HEADER ---------- */
.date-pill {
  background-color: @bg; /* fully opaque (no transparency — like the iPhone island) */
  color: @fg;
  border-radius: 14px;
  box-shadow: 0 2px 7px 0 alpha(black, 0.13);
  min-height: 28px;
  padding: 0 16px;
  font-family: "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
  font-size: 13px;
  font-weight: bold;
  /* border-radius is constant (the pill stays fully rounded — see .open), so it
     isn't transitioned. */
  transition:
    padding ${ms(450)}ms cubic-bezier(0.25, 1, 0.5, 1),
    background-color ${ms(200)}ms ease,
    opacity ${ms(450)}ms cubic-bezier(0.16, 1, 0.3, 1);
}
/* Detachment entry: fade in. */
.date-pill.boot {
  opacity: 0;
}
/* On open: widen (via padding — min-width doesn't grow the box on a layer
   surface) + flatten the bottom so it merges into the calendar card below. */
.date-pill.open {
  /* Keep the pill FULLY rounded even when open — the dropdown card tucks under
     its bottom and hides the rounding in normal use, so flattening is needless
     (and flattening made the bottom corners snap square on close). We only drop
     the shadow so the pill + card read as one block (no internal shadow line). */
  box-shadow: none;
}
.weather-icon {
  margin-left: 13px;
  font-size: 14px;
}

/* low-battery warning — its OWN window (island-battery) shown OVER the date pill.
   A layer surface can't shrink back after growing, so morphing the date pill left
   it stuck big; this separate window just unmaps. iPhone-DI style: a slightly
   bigger @bg pill with an Apple battery SVG (white outline + red fill) + WHITE text. */
.battery-root {
  /* FIXED size → the window/layer surface never resizes; the pill grows/shrinks
     INSIDE it. Room for the grown pill (300x44) + shadow; top 4 aligns the pill
     with the date pill so it reads as the clock growing. */
  min-width: 360px;
  min-height: 66px;
  padding: 4px 30px 18px 30px;
}
.battery-pill {
  background-color: @bg;
  color: @fg;
  box-shadow: 0 2px 9px 0 alpha(black, 0.16);
  font-family: "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
  font-size: 14px;
  font-weight: bold;
  /* SIZE is driven by INLINE css in Island.tsx — initial = the date pill's real
     width (blockW, weather-aware) so the warning grows OUT of the clock with no
     peek-out; grown = the warning size. Content is clipped (overflow=HIDDEN) →
     revealed BY the grow, no fade. This transition animates those inline
     changes; both axes share ms(300) so width and height grow in lockstep. */
  transition:
    min-width ${ms(300)}ms ease,
    min-height ${ms(300)}ms ease,
    padding ${ms(300)}ms ease,
    border-radius ${ms(300)}ms ease;
}
.battery-icon {
  min-width: 32px;
  min-height: 16px;
  margin-right: 12px;
  background-size: contain;
  background-repeat: no-repeat;
  background-position: center;
}
.battery-text {
  color: @fg; /* white/cream — the icon carries the red */
}

/* ---------- calendar card (glass) joined under the pill ---------- */
.cal-root {
  /* FIXED width (min-width == .date-root's = CARD_W 478) so the cal window is the
     SAME 538px surface as the date window, centred on 960. The card grows INSIDE
     it via widthRequest={blockW} (a smooth GTK relayout, in lockstep with the
     pill) instead of resizing the layer surface (a janky Wayland reconfigure that
     desyncs the two windows). The card is centred inside via halign:CENTER, so it
     expands HORIZONTALLY from the centre as it opens — the two-column content is
     clipped by an inner ScrolledWindow (propagateNaturalWidth=false) so the card
     can be narrower than the content during the grow. No min-height: the window's
     HEIGHT grows with the SLIDE_DOWN Revealer (content reveals downward).
     Side/bottom padding = transparent margin: it holds the card's drop shadow
     (else clipped) AND doubles as the keep-open HOVER BUFFER — mCal covers the
     whole cal-root, padding included, so once the calendar is OPEN the pointer
     can stray well past the visible card without it snapping shut. Enlarged from
     0 30 42 30 for that; harmless because the cal window only exists WHILE open
     (this bigger input area never eats clicks when closed). Tune these numbers to
     taste. Top 0 so the card touches the pill. */
  min-width: 478px;
  padding: 0 44px 84px 44px;
}
.cal-card {
  /* Sizes to its content (calendar column + agenda column) → wider than the
     pill. No hexpand (it would fill the root instead of requesting its natural
     width). */
  color: @fg;
  background-color: @bg; /* fully opaque (no transparency) */
  /* No border: the pill has none, so a card border would make the block's
     sides inconsistent at the seam (and inset the card's fill 1px). The soft
     drop shadow alone defines the card. */
  /* Flat TOP, rounded BOTTOM: the pill now widens to the SAME width as the card
     (blockW → CARD_W on open), so they stack edge-to-edge as ONE block. The pill
     (.open) has a flat bottom + rounded top; the card mirrors it with a flat top
     + rounded bottom → seamless seam, no notches/shoulders. */
  border-radius: 0 0 16px 16px;
  box-shadow: 0 12px 28px 0 alpha(black, 0.3);
  /* Only SIDE padding here. The VERTICAL inset (top/bottom) lives on .cal-body,
     INSIDE the SLIDE_DOWN revealer, so the revealer folds it to a TRUE height 0
     on close — on the card it left a ~28px @bg stub that the unmap escamoted
     ("le dropdown ne se réduit pas complètement avant de disparaître"). */
  padding: 0 14px;
}
/* Horizontal clip wrapper (lets the card grow narrower than the 2-col content
   during the open). Fully transparent + no scroll undershoot fade at the clip
   edge, so it's invisible — just a clip. */
.cal-clip,
.cal-clip > viewport {
  background: transparent;
  border: none;
}
.cal-clip undershoot.left,
.cal-clip undershoot.right,
.cal-clip undershoot.top,
.cal-clip undershoot.bottom {
  background: none;
}
/* Vertical inset for the card content. Lives HERE (inside the SLIDE_DOWN
   revealer, on .cal-body), NOT on .cal-card, so the revealer can fold it to a
   TRUE height 0 on close — otherwise the card bottoms out at its own ~28px of
   vertical padding (a @bg stub) that the unmap then escamotes, so the dropdown
   "ne se réduit pas complètement avant de disparaître". */
.cal-body {
  padding: 16px 0 12px 0;
}
/* Calendar column (grid + weather) — left side of the card. */
.cal-col {
  min-width: 230px;
}
/* Agenda column — right side of the card, separated by a thin divider. */
.events-col {
  min-width: 190px;
  margin-left: 14px;
  padding-left: 14px;
  border-left: 1px solid alpha(@fg, 0.12);
}

.cal-header {
  margin-bottom: 8px;
}
.cal-title {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 14px;
  font-weight: bold;
}
.island-window button.cal-nav {
  font-size: 17px;
  padding: 0 8px;
  border-radius: 8px;
  color: alpha(@fg, 0.75);
}
.island-window button.cal-nav:hover {
  background-color: alpha(@fg, 0.1);
}
.cal-weekdays {
  margin-bottom: 4px;
}
.cal-weekday {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 11px;
  color: alpha(@fg, 0.45);
}
.cal-day {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
  /* min-width 26 (was 30) → the grid's floor (7×26 + card padding ≈ 210) is now
     BELOW the collapsed pill width (~224), so on close the card can shrink all
     the way to the pill width (no leftover gap). Doesn't affect the OPEN look:
     the cells stretch to fill the wide card then (min-width only bites on close). */
  min-width: 26px;
  min-height: 28px;
  border-radius: 9px;
}
.cal-day.other {
  color: alpha(@fg, 0.28);
}
.cal-day.today {
  background-color: alpha(@fg, 0.15);
  font-weight: bold;
}
/* clicked day: an inset ring (distinct from today's filled bg; both can coexist) */
.cal-day.selected {
  box-shadow: inset 0 0 0 2px alpha(@fg, 0.55);
}
.weather-full {
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid alpha(@fg, 0.12);
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
  color: alpha(@fg, 0.75);
}

/* ---------- agenda column (Google Calendar, right of the calendar grid) ---- */
.events-date {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 13px;
  font-weight: bold;
  margin-bottom: 8px;
}
.event-item {
  margin: 3px 0;
}
.event-time {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
  color: alpha(@fg, 0.55);
  min-width: 40px;
  margin-right: 8px;
}
.event-title {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
}
.events-more {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 11px;
  color: alpha(@fg, 0.45);
  margin-top: 4px;
}
.events-empty {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
  color: alpha(@fg, 0.5);
}

/* ---------- music pill (independent window, hidden when nothing plays) ---- */
/* ---------- next-meeting side pill (right slot; shown when no music) ------- */
/* The meeting pill appears on EITHER free side, so its root mirrors .music-root
   (right) / .voice-root (left): same 4px top → vertically aligned with the date
   pill (was 0 → the pill sat 4px too high), 18px bottom + 22px OUTER for the drop
   shadow, 4px INNER so the pill lands exactly where the goo pastille rests. The
   .left/.right class is bound to meetingSide in Island.tsx. */
.meeting-root.right {
  padding: 4px 22px 18px 4px;
}
.meeting-root.left {
  padding: 4px 4px 18px 22px;
}
.meeting-pill {
  background-color: @bg; /* matches the island — opaque */
  color: @fg;
  border-radius: 9999px; /* stadium, like the music pill */
  box-shadow: 0 2px 7px 0 alpha(black, 0.13);
  min-height: 28px;
  padding: 0 14px;
  font-family: "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
  font-size: 12px;
  font-weight: bold;
}

/* ✕ revealed on hover inside a side pill (the meeting reminder) to dismiss it. */
.pill-close {
  margin-left: 8px;
  padding: 1px 5px;
  border-radius: 8px;
  color: alpha(@fg, 0.55);
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 13px;
}
.pill-close:hover {
  background-color: alpha(@fg, 0.15);
  color: @fg;
}
/* leading ✕ (left slot): gap goes on the RIGHT (toward the text) instead. */
.pill-close.lead {
  margin-left: 0;
  margin-right: 8px;
}

/* Minuteur + chrono d'enregistrement = free-side pills, same shape/positioning
   as .meeting-* (roots mirror .music-root/.voice-root so they align with the
   date pill and land on the goo rest). See the slot allocator in Island.tsx. */
.timer-root.right,
.record-root.right {
  padding: 4px 22px 18px 4px;
}
.timer-root.left,
.record-root.left {
  padding: 4px 4px 18px 22px;
}
.timer-pill,
.record-pill {
  background-color: @bg;
  color: @fg;
  border-radius: 9999px;
  box-shadow: 0 2px 7px 0 alpha(black, 0.13);
  min-height: 28px;
  font-family: "JetBrainsMono Nerd Font", "JetBrains Mono", monospace;
  font-size: 12px;
  font-weight: bold;
}
.timer-pill {
  padding: 0 14px;
}
/* record: red pulsing dot (reuses .rec-dot from the voice pill) + mm:ss. Less
   left padding since .rec-dot already carries its own margin. */
.record-pill {
  padding: 0 13px 0 7px;
}
.record-text {
  margin-left: 3px;
}

.music-pill {
  background-color: @bg; /* fully opaque (no transparency — like the iPhone island) */
  color: @fg;
  /* radius stays 9999px at EVERY size: a circle when collapsed, a smooth
     stadium when expanded — no corner morph (a 9999->18px transition flashed
     round->square->round). */
  border-radius: 9999px;
  box-shadow: 0 2px 7px 0 alpha(black, 0.13);
  padding: 2px;
  transition:
    margin ${ms(550)}ms cubic-bezier(0.16, 1, 0.3, 1),
    opacity ${ms(400)}ms ease-out;
}
/* detachment entry: slide out from behind the centre + fade in */
.music-pill.boot {
  opacity: 0;
  margin-left: -32px;
}
/* "breathing" glow while playing (replaces the impossible CSS spin) */
@keyframes albumpulse {
  0% {
    box-shadow: 0 0 3px 0 alpha(@fg, 0.12);
  }
  50% {
    box-shadow: 0 0 11px 1px alpha(@fg, 0.34);
  }
  100% {
    box-shadow: 0 0 3px 0 alpha(@fg, 0.12);
  }
}
.albumart.playing {
  animation: albumpulse 2.6s ease-in-out infinite;
}
.albumart {
  min-width: 24px;
  min-height: 24px;
  border-radius: 50%;
  background-size: cover;
  background-position: center;
  background-color: alpha(@fg, 0.2);
}
.title-scroll {
  min-width: 150px;
  margin: 0 6px 0 10px;
}
.music-title {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
}

/* neutralize default button chrome inside the island */
.island-window button {
  background: transparent;
  border: none;
  box-shadow: none;
  outline: none;
  padding: 0;
  margin: 0;
  min-height: 0;
  min-width: 0;
}

/* media controls — higher specificity so they keep their spacing.
   Kept short vertically so the collapsed pill is album-art height. */
.island-window button.ctrl {
  font-family: "JetBrainsMono Nerd Font", monospace;
  font-size: 12px;
  padding: 0 7px;
  margin: 0 1px;
  border-radius: 8px;
}
.island-window button.ctrl.play {
  font-size: 14px;
}
.island-window button.ctrl:hover {
  background-color: alpha(@fg, 0.12);
}
.island-window button.ctrl.muted {
  color: #c25555;
}

/* ---------- voice pill (left, mirror of music; only while recording) ------- */
.voice-root {
  padding: 4px 4px 18px 22px;
  /* Fixed width like .music-root: the window doesn't resize on hover (smooth
     in-GTK reveal) AND the extra transparent width LEFT of the pill is the
     keep-expanded HOVER BUFFER (mVoiceRoot covers it). The pill is halign END
     so this min-width extends the root LEFT without shifting it. */
  min-width: 240px;
}
.voice-pill {
  background-color: @bg; /* fully opaque (no transparency — like the iPhone island) */
  color: @fg;
  border-radius: 9999px; /* circle at rest */
  box-shadow: 0 2px 7px 0 alpha(black, 0.13);
  padding: 2px;
  /* constant 9999px radius (see .music-pill) — no corner morph on expand. */
  transition:
    margin ${ms(550)}ms cubic-bezier(0.16, 1, 0.3, 1),
    opacity ${ms(400)}ms ease-out;
}
.voice-pill.boot {
  opacity: 0;
  margin-right: -32px;
}
/* Recording dot — always visible while in voice, gently pulsing. */
@keyframes recpulse {
  0%   { opacity: 1; }
  50%  { opacity: 0.4; }
  100% { opacity: 1; }
}
.rec-dot {
  min-width: 12px;
  min-height: 12px;
  margin: 6px;
  border-radius: 50%;
  background-color: #e23b3b;
  box-shadow: 0 0 5px 0 alpha(#e23b3b, 0.7);
  animation: recpulse 2s ease-in-out infinite;
}
`

app.start({
  css,
  // `island-timer <minutes>` / `island-timer stop` reach us here via `ags request`.
  requestHandler(request: string | string[], res: (response: string) => void) {
    try {
      // `ags request` delivers the argv (an array); older paths deliver a string.
      const msg = Array.isArray(request) ? request.join(" ") : String(request)
      const parts = msg.trim().split(/\s+/)
      if (parts[0] === "timer") {
        if (parts[1] === "state") {
          // The standalone Island Timer app polls this for a live, synced view.
          return res(JSON.stringify(timerControl.state()))
        }
        if (parts[1] === "stop") {
          timerControl.stop()
          return res("timer stopped")
        }
        if (parts[1] === "toggle" || parts[1] === "pause") {
          timerControl.toggle()
          return res(JSON.stringify(timerControl.state()))
        }
        const min = parseFloat(parts[1])
        if (min > 0) {
          timerControl.start(min)
          return res(`timer started: ${min} min`)
        }
        return res("usage: timer <minutes> | timer stop")
      }
      if (parts[0] === "battery") {
        if (parts[1] === "test") {
          batteryControl.test()
          return res("battery warn shown")
        }
        return res("usage: battery test")
      }
      res("unknown request")
    } catch (e) {
      res(`error: ${e}`)
    }
  },
  main() {
    Island()
  },
})
