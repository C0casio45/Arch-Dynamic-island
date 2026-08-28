#!/usr/bin/gjs -m
// ============================================================================
// Island Timer — a standalone GTK4 control panel for the Dynamic Island's
// countdown timer pill. It talks to the running AGS island over the SAME IPC
// the `island-timer` CLI uses (`ags request -i ags "timer …"`):
//   • timer <minutes>  start / restart
//   • timer toggle     pause / resume
//   • timer stop       cancel
//   • timer state      → {active,secs,paused,total}  (polled for a LIVE view)
// So the app and the pill stay in sync no matter which one drives the timer.
//
// Theme-agnostic: pulls @bg/@fg from omarchy's current theme (like the island),
// so it matches whatever theme is active. Launchable from walker via the
// island-timer.desktop entry.
// ============================================================================
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"

// ---- theme colors ----------------------------------------------------------
// Source = the active omarchy theme's CANONICAL palette `colors.toml`
// (background/foreground/accent), which reflects light vs dark correctly. NOT
// waybar.css: that holds the BAR colour (kept dark even in a light theme, which
// is why the island pill stays dark) and made this app come out dark on a light
// theme. Falls back to waybar.css's @define-color, then to a default.
function themeColors() {
  let bg = "#1e1e2e"
  let fg = "#eeeeee"
  let accent = null
  // Omarchy v4 moved per-user state out of ~/.config/omarchy/current/.
  const base = GLib.get_home_dir() + "/.local/state/omarchy/current/theme"
  const read = (p) => {
    try {
      const [ok, bytes] = GLib.file_get_contents(p)
      return ok ? new TextDecoder().decode(bytes) : null
    } catch (_e) {
      return null
    }
  }
  const toml = read(base + "/colors.toml")
  if (toml) {
    const grab = (k) =>
      (toml.match(new RegExp(`^\\s*${k}\\s*=\\s*["']?(#[0-9a-fA-F]{3,8})`, "m")) || [])[1]
    bg = grab("background") || bg
    fg = grab("foreground") || fg
    accent = grab("accent") || null
  } else {
    const wb = read(base + "/waybar.css")
    if (wb) {
      const grab = (k) => (wb.match(new RegExp(`@define-color\\s+${k}\\s+(#[0-9a-fA-F]{3,8})`)) || [])[1]
      bg = grab("background") || bg
      fg = grab("foreground") || fg
    }
  }
  if (!accent) accent = fg
  return { bg, fg, accent }
}
const { bg, fg, accent } = themeColors()

function hexToRGB(hex) {
  let h = hex.replace("#", "")
  if (h.length === 3)
    h = h
      .split("")
      .map((c) => c + c)
      .join("")
  return [
    parseInt(h.slice(0, 2), 16) / 255,
    parseInt(h.slice(2, 4), 16) / 255,
    parseInt(h.slice(4, 6), 16) / 255,
  ]
}
const FG = hexToRGB(fg)
const BG = hexToRGB(bg)
const ACCENT = hexToRGB(accent)
const luminance = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
// Match the GTK base variant to the theme so default chrome (and Adwaita's button
// background-IMAGE, which paints OVER our background-color and was leaving white
// text on a light button = the "blanc sur blanc" bug) doesn't fight our colors.
const DARK_THEME = luminance(BG) < 0.5

// ---- IPC to the island via files -------------------------------------------
// The AGS island (and its `ags request` IPC) is gone — the island is now a Rust
// app that watches /tmp/island-timer-cmd for commands and publishes its live
// state to /tmp/island-timer-state. So: commands are WRITTEN, state is READ.
//   "timer 25" → write "25"   "timer toggle" → write "toggle"   "timer stop" → "stop"
//   "timer state" → read the JSON {active,secs,total,paused}
function islandRequest(msg) {
  return new Promise((resolve) => {
    try {
      if (msg === "timer state") {
        let out = ""
        try {
          const [ok, bytes] = GLib.file_get_contents("/tmp/island-timer-state")
          if (ok) out = new TextDecoder().decode(bytes).trim()
        } catch (_e) {
          /* island not running yet → leave empty (parseState falls back) */
        }
        resolve(out)
        return
      }
      const arg = msg.replace(/^timer\s+/, "") // "25" | "toggle" | "stop"
      GLib.file_set_contents("/tmp/island-timer-cmd", new TextEncoder().encode(arg + "\n"))
      resolve("")
    } catch (_e) {
      resolve("")
    }
  })
}

// ---- glyphs (Nerd Font MDI, in-font monochrome) ----------------------------
const G_HOURGLASS = "\u{F051F}" // timer-sand
const G_PAUSE = "\u{F03E4}"
const G_PLAY = "\u{F040A}"
const G_STOP = "\u{F04DB}"

const fmt = (s) => {
  s = Math.max(0, Math.round(s))
  const m = Math.floor(s / 60)
  const ss = s % 60
  return `${m}:${ss < 10 ? "0" + ss : ss}`
}

const PRESETS = [5, 10, 15, 25, 45]
const MIN_M = 1
const MAX_M = 180

// ---- app -------------------------------------------------------------------
const app = new Gtk.Application({ application_id: "com.scriptorartis.IslandTimer" })

app.connect("activate", () => {
  // single-window: focus the existing one on a re-launch
  const existing = app.get_active_window()
  if (existing) {
    existing.present()
    return
  }

  // Base GTK variant follows the theme (dark themes → dark Adwaita chrome).
  const settings = Gtk.Settings.get_default()
  if (settings) settings.set_property("gtk-application-prefer-dark-theme", DARK_THEME)

  // mutable view state
  let selectedMin = 25
  let draw = { active: false, secs: 0, total: 0, paused: false }

  // ---- CSS ----
  const css = `
    @define-color bg ${bg};
    @define-color fg ${fg};
    @define-color accent ${accent};
    window, window.background {
      background-color: @bg;
      background-image: none;
      color: @fg;
    }
    /* No global label color rule: labels INHERIT colour from their container, so
       text on the ink primary button / selected preset becomes @bg (cream) while
       text on light surfaces stays @fg (ink). A global label rule would override
       that inheritance and give black-on-black on the ink surfaces. */
    .wrap { padding: 28px; min-width: 344px; }
    .title {
      font-family: "JetBrainsMono Nerd Font", monospace;
      font-size: 13px; font-weight: bold;
      letter-spacing: 0.06em;
      color: @fg;
    }
    .time {
      font-family: "JetBrainsMono Nerd Font", monospace;
      font-size: 44px; font-weight: bold;
      letter-spacing: -0.02em;
      font-feature-settings: "tnum" 1;
    }
    .status { font-size: 12px; letter-spacing: 0.04em; color: alpha(@fg, 0.55); }
    .section {
      font-size: 11px; font-weight: bold;
      letter-spacing: 0.10em;
      color: alpha(@fg, 0.40);
    }
    /* Secondary surfaces (presets, stepper, pause/stop): faint ink wash on paper
       (and a faint paper wash on ink in a dark theme — symmetric via alpha@fg). */
    button.pill, button.preset, button.step {
      background-color: alpha(@fg, 0.06);
      background-image: none;
      color: @fg;
      border: none; box-shadow: none;
      border-radius: 9999px;
      font-family: "JetBrainsMono Nerd Font", monospace;
      font-weight: bold;
      transition: background-color 150ms ease;
    }
    button.pill:hover, button.preset:hover, button.step:hover {
      background-color: alpha(@fg, 0.12);
    }
    button.preset { min-width: 46px; min-height: 36px; padding: 0 10px; font-size: 14px; }
    /* armed duration = ink pill (the calm "selected" cue, no colour) */
    button.preset.selected, button.preset.selected:hover {
      background-color: @fg; color: @bg;
    }
    button.step { min-width: 40px; min-height: 40px; padding: 0; font-size: 18px; }
    button.pill { min-height: 40px; padding: 0 16px; font-size: 13px; }
    /* Primary = INK (matches the black island pill), cream text — ~18:1, the
       deliberate "touch of black". Blue is reserved for the running ring only. */
    button.primary {
      background-color: @fg; background-image: none; color: @bg;
      border-radius: 9999px; min-height: 46px; padding: 0 22px;
      font-family: "JetBrainsMono Nerd Font", monospace;
      font-size: 14px; font-weight: bold;
      border: none;
      box-shadow: 0 1px 2px alpha(@fg, 0.12), 0 4px 12px alpha(@fg, 0.10);
      transition: background-color 150ms ease, box-shadow 150ms ease;
    }
    button.primary:hover { background-color: alpha(@fg, 0.88); }
    button.primary:active { background-color: @fg; box-shadow: none; }
    button:disabled { opacity: 0.32; }
    .stepval {
      font-family: "JetBrainsMono Nerd Font", monospace;
      font-size: 16px; font-weight: bold; min-width: 96px;
      font-feature-settings: "tnum" 1;
      color: alpha(@fg, 0.55);
    }
  `
  const provider = new Gtk.CssProvider()
  provider.load_from_string(css) // GTK 4.12+
  Gtk.StyleContext.add_provider_for_display(
    Gdk.Display.get_default(),
    provider,
    Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
  )

  // ---- progress ring (Cairo) ----
  const ring = new Gtk.DrawingArea()
  ring.set_size_request(208, 208)
  ring.set_draw_func((_area, cr, w, h) => {
    const stroke = 14
    const cx = w / 2
    const cy = h / 2
    const r = Math.min(w, h) / 2 - stroke
    // track (barely-there groove)
    cr.setLineWidth(stroke)
    cr.setLineCap(1) // ROUND
    cr.setSourceRGBA(FG[0], FG[1], FG[2], 0.08)
    cr.arc(cx, cy, r, 0, 2 * Math.PI)
    cr.stroke()
    // remaining-time arc (only while a timer is live)
    if (draw.active && draw.total > 0) {
      const frac = Math.max(0, Math.min(1, draw.secs / draw.total))
      const start = -Math.PI / 2
      cr.setSourceRGBA(ACCENT[0], ACCENT[1], ACCENT[2], draw.paused ? 0.45 : 1)
      cr.arc(cx, cy, r, start, start + 2 * Math.PI * frac)
      cr.stroke()
    }
  })

  // center overlay: time + status
  const timeLabel = new Gtk.Label({ label: fmt(selectedMin * 60) })
  timeLabel.add_css_class("time")
  const statusLabel = new Gtk.Label({ label: "Prêt" })
  statusLabel.add_css_class("status")
  const centerBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    halign: Gtk.Align.CENTER,
    valign: Gtk.Align.CENTER,
    spacing: 2,
  })
  centerBox.append(timeLabel)
  centerBox.append(statusLabel)

  const overlay = new Gtk.Overlay()
  overlay.set_child(ring)
  overlay.add_overlay(centerBox)
  overlay.set_halign(Gtk.Align.CENTER)

  // ---- presets row ----
  const presetsBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 8,
    halign: Gtk.Align.CENTER,
  })
  const presetBtns = []
  for (const m of PRESETS) {
    const b = new Gtk.Button({ label: String(m) })
    b.add_css_class("preset")
    b.connect("clicked", () => {
      selectedMin = m
      syncStepper()
      islandRequest(`timer ${m}`).then(refresh)
    })
    presetsBox.append(b)
    presetBtns.push({ m, b })
  }
  // Highlight the preset matching the armed duration (ink pill); none if custom.
  const updatePresets = () => {
    for (const { m, b } of presetBtns) {
      if (m === selectedMin) b.add_css_class("selected")
      else b.remove_css_class("selected")
    }
  }

  // ---- custom stepper ----
  const minus = new Gtk.Button({ label: "−" })
  minus.add_css_class("step")
  const plus = new Gtk.Button({ label: "+" })
  plus.add_css_class("step")
  const stepVal = new Gtk.Label({ label: `${selectedMin} min` })
  stepVal.add_css_class("stepval")
  stepVal.set_halign(Gtk.Align.CENTER)
  const syncStepper = () => {
    stepVal.set_label(`${selectedMin} min`)
    updatePresets()
  }
  const bump = (d) => {
    selectedMin = Math.max(MIN_M, Math.min(MAX_M, selectedMin + d))
    syncStepper()
    if (!draw.active) {
      timeLabel.set_label(fmt(selectedMin * 60))
      ring.queue_draw()
    }
  }
  minus.connect("clicked", () => bump(-1))
  plus.connect("clicked", () => bump(1))
  const stepBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 10,
    halign: Gtk.Align.CENTER,
  })
  stepBox.append(minus)
  stepBox.append(stepVal)
  stepBox.append(plus)

  // ---- primary: start / restart ----
  const startBtn = new Gtk.Button({ label: `${G_HOURGLASS}  Démarrer` })
  startBtn.add_css_class("primary")
  startBtn.set_hexpand(true)
  startBtn.connect("clicked", () => islandRequest(`timer ${selectedMin}`).then(refresh))

  // ---- controls: pause / stop ----
  const pauseBtn = new Gtk.Button({ label: `${G_PAUSE}  Pause` })
  pauseBtn.add_css_class("pill")
  pauseBtn.set_hexpand(true)
  pauseBtn.set_sensitive(false)
  pauseBtn.connect("clicked", () => islandRequest("timer toggle").then(refresh))

  const stopBtn = new Gtk.Button({ label: `${G_STOP}  Arrêter` })
  stopBtn.add_css_class("pill")
  stopBtn.set_hexpand(true)
  stopBtn.set_sensitive(false)
  stopBtn.connect("clicked", () => islandRequest("timer stop").then(refresh))

  const ctrlBox = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 10,
    homogeneous: true,
  })
  ctrlBox.append(pauseBtn)
  ctrlBox.append(stopBtn)

  // ---- assemble ----
  const sectionLabel = (t) => {
    const l = new Gtk.Label({ label: t.toUpperCase(), xalign: 0 })
    l.add_css_class("section")
    return l
  }
  const header = new Gtk.Label({ label: `${G_HOURGLASS}  Minuteur` })
  header.add_css_class("title")
  header.set_halign(Gtk.Align.CENTER)

  const wrap = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 16 })
  wrap.add_css_class("wrap")
  wrap.append(header)
  wrap.append(overlay)
  wrap.append(sectionLabel("Rapide"))
  wrap.append(presetsBox)
  wrap.append(sectionLabel("Durée"))
  wrap.append(stepBox)
  wrap.append(startBtn)
  wrap.append(ctrlBox)

  const win = new Gtk.ApplicationWindow({
    application: app,
    title: "Minuteur",
    resizable: false,
  })
  win.set_default_size(400, 0)
  win.set_child(wrap)
  updatePresets() // initial armed-preset highlight (default 25)

  // Esc closes the window
  const keys = new Gtk.EventControllerKey()
  keys.connect("key-pressed", (_c, keyval) => {
    if (keyval === Gdk.KEY_Escape) {
      win.close()
      return true
    }
    return false
  })
  win.add_controller(keys)

  // ---- live state → UI ----
  function render(st) {
    draw = st
    if (st.active) {
      timeLabel.set_label(fmt(st.secs))
      statusLabel.set_label(st.paused ? "En pause" : "En cours")
      pauseBtn.set_label(st.paused ? `${G_PLAY}  Reprendre` : `${G_PAUSE}  Pause`)
      pauseBtn.set_sensitive(true)
      stopBtn.set_sensitive(true)
      startBtn.set_label(`${G_HOURGLASS}  Relancer`)
    } else {
      timeLabel.set_label(fmt(selectedMin * 60))
      statusLabel.set_label("Prêt")
      pauseBtn.set_label(`${G_PAUSE}  Pause`)
      pauseBtn.set_sensitive(false)
      stopBtn.set_sensitive(false)
      startBtn.set_label(`${G_HOURGLASS}  Démarrer`)
    }
    ring.queue_draw()
  }
  function parseState(out) {
    try {
      const o = JSON.parse(out)
      if (typeof o.active === "boolean") return o
    } catch (_e) {
      /* island not running / bad reply */
    }
    return { active: false, secs: 0, total: 0, paused: false }
  }
  function refresh() {
    return islandRequest("timer state").then((out) => render(parseState(out)))
  }

  refresh()
  // poll twice a second so external changes (pill click, CLI) reflect here
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
    refresh()
    return GLib.SOURCE_CONTINUE
  })

  win.present()
})

app.run(null)
