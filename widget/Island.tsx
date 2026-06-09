import app from "ags/gtk4/app"
import { Astal, Gtk, Gdk } from "ags/gtk4"
import { createPoll, interval, timeout } from "ags/time"
import { execAsync, subprocess } from "ags/process"
import { createState, createComputed, Accessor } from "ags"
import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"
import Calendar, { Day } from "./Calendar"
import { playDetach, playFlip } from "./Goo"
import { ms } from "./anim"

// External control surface for the countdown timer. Assigned inside Island();
// driven by app.ts's requestHandler (`island-timer <min>` → `ags request`).
export type TimerState = { active: boolean; secs: number; paused: boolean; total: number }
export const timerControl: {
  start: (min: number) => void
  stop: () => void
  toggle: () => void
  state: () => TimerState
} = {
  start: () => {},
  stop: () => {},
  toggle: () => {},
  state: () => ({ active: false, secs: 0, paused: false, total: 0 }),
}

// External control for the low-battery warning — `ags request battery test`
// forces the warning to show (for testing without draining the battery).
export const batteryControl: { test: () => void } = { test: () => {} }

// Roots long-lived GLib objects (e.g. the recording FileMonitor) so gjs's GC
// doesn't collect them once Island() returns — a collected monitor stops firing.
const _keepAlive: unknown[] = []

type Music = {
  has: boolean
  playing: boolean
  title: string
  artist: string
  artPath: string
}

type Voice = {
  active: boolean
  micMuted: boolean
  sinkMuted: boolean
  camOn: boolean
}

// Nerd Font glyphs (Material Design Icons range) — verified to render.
const ICON = {
  micOn: "󰍬",
  micOff: "󰍭",
  volOn: "󰕾",
  volOff: "󰝟",
  camOn: "󰕧",
  camOff: "󰕨",
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)

// French names hard-coded (system locale is en_US; avoids a locale install).
const JOURS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"]
const MOIS = [
  "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre",
]

// ---------- scrolling title (marquees when it overflows + hovered) ----------
function ScrollingTitle(props: { text: Accessor<string>; active: Accessor<boolean> }) {
  let sw: Gtk.ScrolledWindow | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let dir = 1

  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (sw) sw.get_hadjustment().set_value(0)
  }

  function start() {
    stop()
    dir = 1
    timer = setInterval(() => {
      if (!sw) return
      const adj = sw.get_hadjustment()
      const max = adj.get_upper() - adj.get_page_size()
      if (max <= 1) return
      let v = adj.get_value() + dir * 0.7
      if (v >= max) {
        v = max
        dir = -1
      } else if (v <= 0) {
        v = 0
        dir = 1
      }
      adj.set_value(v)
    }, 30)
  }

  props.active.subscribe(() => (props.active.peek() ? start() : stop()))

  return (
    <Gtk.ScrolledWindow
      class="title-scroll"
      widthRequest={200}
      hexpand={false}
      propagateNaturalWidth={false}
      hscrollbarPolicy={Gtk.PolicyType.NEVER}
      vscrollbarPolicy={Gtk.PolicyType.NEVER}
      $={(self) => (sw = self)}
    >
      <label class="music-title" label={props.text} xalign={0} />
    </Gtk.ScrolledWindow>
  )
}

export default function Island() {
  const { TOP, LEFT, RIGHT } = Astal.WindowAnchor

  const [calOpen, setCalOpen] = createState(false)
  const [musicHover, setMusicHover] = createState(false)
  const [voiceHover, setVoiceHover] = createState(false)
  // Hover keep-alive controllers on the music/voice ROOTS (wider than the pill):
  // once expanded, staying anywhere in the root keeps the controls open — a
  // generous buffer so a slight stray off the small pill doesn't collapse it.
  // Expanding still requires the pill. Assigned in each window's root `$` below.
  let mMusicRoot: Gtk.EventControllerMotion | null = null
  let mVoiceRoot: Gtk.EventControllerMotion | null = null

  // Goo detachment: the real side windows are GATED on these (not directly on
  // music.has / voice.active) so the gooey overlay plays the bud-off/merge, and
  // the real crisp pill is shown/hidden in sync with it. The centre date-pill is
  // NEVER hidden — the goo only anchors on its end (see Goo.tsx).
  const [musicReveal, setMusicReveal] = createState(false)
  const [voiceReveal, setVoiceReveal] = createState(false)

  // "Detachment" entry animation: pills start collapsed (offset toward center +
  // transparent), then animate out. GTK4 has no transform, so we tween margin +
  // opacity (the approved approximation), staggered for an organic feel.
  const [boot, setBoot] = createState(true)
  timeout(220, () => setBoot(false))

  // Clock + date, built from GLib (no subprocess). The pill shows this UNLESS a
  // meeting is imminent (then it morphs into the next-meeting live activity — see
  // dateLabel below).
  const clock = createPoll("", 1000, () => {
    const dt = GLib.DateTime.new_now_local()
    const wd = cap(JOURS[dt.get_day_of_week() - 1] ?? "")
    const day = dt.get_day_of_month()
    const mo = MOIS[dt.get_month() - 1] ?? ""
    const hm = dt.format("%H:%M") ?? ""
    return `${wd} ${day} ${mo}  ${hm}`
  })

  // Full weather text for the dropdown panel. omarchy-weather-status returns
  // "<icon>  <place>  ·  Temp X°C  ·  Wind Y" — but wttr.in sometimes returns a
  // raw latitude as the place. We drop the place and keep Temp/Wind, in French.
  const weatherFull = createPoll("", 600_000, async () => {
    try {
      const raw = await execAsync([
        "bash",
        "-c",
        'PATH="$HOME/.local/share/omarchy/bin:$PATH" omarchy-weather-status',
      ])
      const segs = raw.split("·").map((s) => s.trim())
      const temp = (segs.find((s) => /Temp/i.test(s)) || "").replace(/Temp\s*/i, "")
      const wind = (segs.find((s) => /Wind/i.test(s)) || "").replace(/Wind\s*/i, "")
      const parts: string[] = []
      if (temp) parts.push(temp)
      if (wind) parts.push(wind)
      return parts.length ? parts.join("   ·   ") : "Météo indisponible"
    } catch {
      return "Météo indisponible"
    }
  })

  // Weather icon glyph (omarchy returns a Nerd Font weather glyph) for the pill.
  const weatherIcon = createPoll("", 600_000, async () => {
    try {
      return (
        await execAsync([
          "bash",
          "-c",
          'PATH="$HOME/.local/share/omarchy/bin:$PATH" omarchy-weather-icon',
        ])
      ).trim()
    } catch {
      return ""
    }
  })

  // ---------- low-battery warning (date-pill morph) ----------
  // Poll /sys for the battery; when it crosses a low threshold while DISCHARGING,
  // the date pill briefly morphs (grows slightly + shows "Batterie faible XX%"),
  // iPhone-DI style, then reverts to the clock after ~6s. Fires once per threshold
  // (20/10/5) and resets when charging. Test without draining the battery:
  //   ags request battery test
  const BAT = ["BAT0", "BAT1", "BATT", "BAT"]
    .map((n) => `/sys/class/power_supply/${n}`)
    .find((p) => GLib.file_test(`${p}/capacity`, GLib.FileTest.EXISTS))
  const readBattery = (): { pct: number; charging: boolean } => {
    if (!BAT) return { pct: 100, charging: true }
    try {
      const [okc, cb] = GLib.file_get_contents(`${BAT}/capacity`)
      const [oks, sb] = GLib.file_get_contents(`${BAT}/status`)
      const pct = okc ? parseInt(new TextDecoder().decode(cb).trim(), 10) : 100
      const status = oks ? new TextDecoder().decode(sb).trim().toLowerCase() : ""
      return { pct: isNaN(pct) ? 100 : pct, charging: status !== "discharging" }
    } catch {
      return { pct: 100, charging: true }
    }
  }
  const [battery, setBattery] = createState(readBattery())
  interval(30_000, () => setBattery(readBattery()))

  const [batteryWarn, setBatteryWarn] = createState(false) // logical "show" (~6s)
  // Transition (grow/shrink): the window is a FIXED-size surface; batteryVisible
  // maps/unmaps it, and batteryReveal toggles the `.shown` class that CSS-grows
  // the pill INSIDE it — from the date-pill's size up to the warning size, and
  // back down on dismiss (a child relayout, so the layer surface never resizes).
  const [batteryVisible, setBatteryVisible] = createState(false)
  const [batteryReveal, setBatteryReveal] = createState(false)
  let batteryWarnTimer: { cancel: () => void } | null = null
  let batterySeq: { cancel: () => void } | null = null
  let lastWarnLevel = 999 // fire once per crossed threshold; reset when charging
  const showBatteryWarn = () => {
    setBatteryWarn(true)
    batteryWarnTimer?.cancel()
    batteryWarnTimer = timeout(6000, () => setBatteryWarn(false))
  }
  // Click the warning → dismiss early (it shrinks back, then the window unmaps).
  const dismissBattery = () => {
    batteryWarnTimer?.cancel()
    setBatteryWarn(false)
  }
  batteryWarn.subscribe(() => {
    batterySeq?.cancel()
    if (batteryWarn.peek()) {
      setBatteryVisible(true) // map at the initial (date-pill) size — batteryReveal=false
      batterySeq = timeout(ms(40), () => batteryWarn.peek() && setBatteryReveal(true)) // then GROW
    } else {
      setBatteryReveal(false) // SHRINK back to the initial size ...
      batterySeq = timeout(ms(340), () => !batteryWarn.peek() && setBatteryVisible(false)) // ... then unmap
    }
  })
  battery.subscribe(() => {
    const b = battery.peek()
    if (b.charging) {
      lastWarnLevel = 999
      return
    }
    const crossed = [20, 10, 5].find((t) => b.pct <= t && lastWarnLevel > t)
    if (crossed !== undefined) {
      lastWarnLevel = crossed
      showBatteryWarn()
    }
  })
  // `ags request battery test` → fake a low level so the warning shows on demand.
  batteryControl.test = () => {
    lastWarnLevel = 999
    setBattery({ pct: 15, charging: false })
  }

  // ---------- agenda (Google Calendar via secret iCal URL — see scripts/agenda.sh) ----
  const AGENDA_SH = `${GLib.get_home_dir()}/.config/ags/scripts/agenda.sh`
  const AGENDA_NOTIFY = `${GLib.get_home_dir()}/.config/ags/scripts/agenda-notify.sh`
  // loc/desc arrive base64-encoded (tab/newline-safe on the one-line TSV record);
  // they're decoded only when an event is clicked → shown as a notification.
  type CalEvent = {
    date: string; time: string; title: string
    end: string; loc: string; video: string; desc: string // extra detail for the click→notification
  }
  const p2 = (n: number) => String(n).padStart(2, "0")
  const dayKey = (d: Day) => `${d.y}-${p2(d.m)}-${p2(d.d)}` // matches agenda.sh YYYY-MM-DD
  const todayDay = (): Day => {
    const dt = GLib.DateTime.new_now_local()
    return { y: dt.get_year(), m: dt.get_month(), d: dt.get_day_of_month() }
  }
  const frDate = (d: Day) => {
    const dow = GLib.DateTime.new_local(d.y, d.m, d.d, 0, 0, 0).get_day_of_week()
    return `${cap(JOURS[dow - 1] ?? "")} ${d.d} ${MOIS[d.m - 1] ?? ""}`
  }

  // The day whose events the agenda panel shows. Defaults to today; reset to
  // today each time the calendar opens; changed by clicking a day in the grid.
  const [selectedDay, setSelectedDay] = createState<Day>(todayDay())

  // Upcoming events (~45 days), refreshed every 10 min like the weather — never
  // blocks the UI. `connected:false` (sentinel "__NOAGENDA__") = gcalcli not set
  // up, distinct from "connected but no events". Starts not-connected so it shows
  // the right hint until the first poll resolves.
  const agenda = createPoll<{ connected: boolean; events: CalEvent[] }>(
    { connected: false, events: [] },
    600_000,
    async () => {
      try {
        const out = (await execAsync(["bash", AGENDA_SH])).trim()
        if (out === "__NOAGENDA__") return { connected: false, events: [] }
        const events = out
          ? out.split("\n").map((l) => {
              const f = l.split("\t")
              return {
                date: f[0] ?? "", time: f[1] ?? "", title: f[2] ?? "",
                end: f[3] ?? "", loc: f[4] ?? "", video: f[5] ?? "", desc: f[6] ?? "",
              }
            })
          : []
        return { connected: true, events }
      } catch {
        return { connected: false, events: [] }
      }
    },
  )

  // Events of the selected day, sorted by start time — pure filter, instant on
  // click (no network). All-day events (empty time) sort first.
  const dayEvents = createComputed(() => {
    const key = dayKey(selectedDay())
    return agenda()
      .events.filter((e) => e.date === key)
      .sort((a, b) => a.time.localeCompare(b.time))
  })

  // Click an agenda item → pop its full details (time, location, video link,
  // description) as a notification. Done OUTSIDE the island (the hover dropdown
  // closes on pointer-leave, so an in-island detail panel would be unreadable).
  const notifyEvent = (e?: CalEvent) => {
    if (!e) return
    execAsync(["bash", AGENDA_NOTIFY, e.date, e.title, e.time, e.end, e.loc, e.video, e.desc]).catch(() => {})
  }

  // ---------- next-meeting "live activity" -------------------------------------
  // When a timed event today is within MEETING_LEAD minutes, the date pill morphs
  // into a live countdown "⏱ 12 min · Title"; a click joins its video call (else
  // pops the details). Reverts to the clock once nothing is imminent. iPhone-DI
  // style — no extra window, and the pill auto-widens (reposition re-measures it).
  const MEETING_LEAD = 15 // minutes ahead to start showing the next meeting
  const hmToMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3, 5)
  // A meeting the user dismissed via the pill's ✕ (keyed by date|time|title so
  // only THAT occurrence stays hidden; a later meeting still shows, and tomorrow's
  // recurrence has a new date → new key → shows again). No reset needed.
  const mkey = (e: CalEvent) => `${e.date}|${e.time}|${e.title}`
  const [dismissedMeeting, setDismissedMeeting] = createState("")
  const nextMeeting = createComputed(() => {
    clock() // heartbeat: recompute as the minute (→ the countdown) ticks over
    const events = agenda().events // and whenever the agenda itself refreshes
    const dt = GLib.DateTime.new_now_local()
    const now = dt.get_hour() * 60 + dt.get_minute()
    const today = dayKey(todayDay())
    let best: { ev: CalEvent; mins: number } | null = null
    for (const e of events) {
      if (e.date !== today || !e.time) continue
      if (mkey(e) === dismissedMeeting()) continue // dismissed via the pill's ✕
      const mins = hmToMin(e.time) - now
      if (mins < 0 || mins > MEETING_LEAD) continue
      if (!best || mins < best.mins) best = { ev: e, mins }
    }
    return best
  })
  // The meeting side-pill's text: "⏱ 12′ Title" while a meeting is imminent.
  const meetingLabel = createComputed(() => {
    const m = nextMeeting()
    if (!m) return ""
    const t = m.ev.title.length > 16 ? m.ev.title.slice(0, 15) + "…" : m.ev.title
    return `⏱ ${m.mins}′ ${t}`
  })
  const [meetingReveal, setMeetingReveal] = createState(false)
  const joinMeeting = () => {
    const m = nextMeeting.peek()
    if (!m) return
    if (m.ev.video) execAsync(["xdg-open", m.ev.video]).catch(() => {})
    else notifyEvent(m.ev) // no video link → show the details notification instead
  }
  // ✕ on the meeting pill: hide THIS meeting's reminder (see mkey/dismissedMeeting).
  const dismissMeeting = () => {
    const m = nextMeeting.peek()
    if (m) setDismissedMeeting(mkey(m.ev))
  }

  // Voice: "en vocal" = an app is recording the mic (a source-output exists).
  // One bash call returns: <recording-stream-count>|<mic mute>|<sink mute>.
  const VOICE_SH = `${GLib.get_home_dir()}/.config/ags/scripts/voice.sh`
  const [voice, setVoice] = createState<Voice>({
    active: false,
    micMuted: false,
    sinkMuted: false,
    camOn: true,
  })
  // VIDEO-CALL CONNECT FLICKER: apps briefly open then close the mic while
  // negotiating, so `active` flutters true→false→true in well under a second.
  // Un-debounced, the goo plays "in" (bud out LEFT) and then immediately "out"
  // (the pastille sucks back toward the CENTRE — i.e. rightward, under the clock;
  // exactly the user's report). So HOLD an active→inactive flip for
  // VOICE_OFF_GRACE; a re-activation within it cancels the blip → the goo buds in
  // ONCE and stays. (Other fields — mute/cam — still update immediately.)
  const VOICE_OFF_GRACE = 800
  let pendingVoiceOff: { cancel: () => void } | null = null
  const refreshVoice = () => {
    execAsync(["bash", VOICE_SH, "status"])
      .then((out) => {
        const [active = "0", mic = "0", sound = "0", cam = "0"] = out.trim().split("|")
        const isActive = active === "1"
        const v: Voice = {
          active: isActive,
          micMuted: mic === "1",
          sinkMuted: sound === "1",
          camOn: cam === "1",
        }
        if (isActive) {
          pendingVoiceOff?.cancel() // (re)activated → cancel any pending off
          pendingVoiceOff = null
          setVoice(v)
        } else if (voice.peek().active) {
          // just went inactive while showing active → debounce the OFF. Keep
          // active, refresh the other fields, confirm the off after the grace
          // (do NOT reset the timer on repeat blips — only a re-activation cancels).
          setVoice({ ...v, active: true })
          if (!pendingVoiceOff)
            pendingVoiceOff = timeout(VOICE_OFF_GRACE, () => {
              pendingVoiceOff = null
              setVoice({ ...voice.peek(), active: false })
            })
        } else {
          setVoice(v) // already inactive → just sync the mute/cam fields
        }
      })
      .catch(() => {})
  }
  // Event-driven: one persistent `pactl subscribe` re-checks only when audio
  // actually changes (mic record start/stop, mute) — no 1.5s polling.
  subprocess(
    ["pactl", "subscribe"],
    (line) => {
      if (/source|sink/.test(line)) refreshVoice()
    },
    () => {},
  )
  refreshVoice()

  // Now-playing via one persistent `playerctl -F` (follow) process — it streams
  // a line on every track/status change, so there is NO per-second polling.
  // While music plays it stays alive (0 respawns); when no player exists it
  // prints "GONE" and retries every 3s (cheap, and only while idle).
  const [music, setMusic] = createState<Music>({
    has: false,
    playing: false,
    title: "",
    artist: "",
    artPath: "",
  })

  const clearMusic = () =>
    setMusic({ has: false, playing: false, title: "", artist: "", artPath: "" })

  const onMusicLine = (line: string) => {
    const l = line.trim()
    if (!l || l === "GONE") return clearMusic()
    const [status = "", title = "", artist = "", artUrl = ""] = l.split("\t")
    if (!title) return clearMusic()
    let artPath = ""
    if (artUrl.startsWith("http")) {
      const name = artUrl.split("/").pop() || "art"
      const path = `/tmp/island-art-${name}`
      if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
        artPath = path // already cached → show immediately
      } else {
        // NOT cached: download, THEN set artPath. Setting it up-front (the old bug)
        // pointed the css at a file that didn't exist yet → grey, with nothing to
        // re-trigger the load when the download finished. Applying it on completion
        // flips the css "" → file so GTK loads it. Guarded by title so a slow
        // download can't paint a stale cover onto a track that already changed.
        execAsync(["bash", "-c", `curl -sfL "${artUrl}" -o "${path}"`])
          .then(() => setMusic((m) => (m.title === title ? { ...m, artPath: path } : m)))
          .catch(() => {})
      }
    } else if (artUrl.startsWith("file://")) {
      artPath = decodeURIComponent(artUrl.replace("file://", ""))
    }
    setMusic({ has: true, playing: status === "Playing", title, artist, artPath })
  }

  subprocess(
    [
      "bash",
      "-c",
      'while true; do playerctl -F -f "{{status}}\t{{title}}\t{{artist}}\t{{mpris:artUrl}}" metadata 2>/dev/null; echo GONE; sleep 3; done',
    ],
    onMusicLine,
    () => {},
  )

  // (Album art is applied as inline css on the .albumart widget — see below —
  // which is more localized than rewriting a global CssProvider per track.)
  const display = Gdk.Display.get_default()

  const titleLabel = createComputed(() => {
    const m = music()
    if (!m.has) return ""
    return m.artist ? `${m.title} — ${m.artist}` : m.title
  })

  // The music window is independent (its own layer surface) so expanding it
  // never moves the date. We position it dynamically, just right of the
  // centered date pill, by measuring the pill's real width.
  let screenW = 1920
  try {
    const m0 = display?.get_monitors().get_item(0) as Gdk.Monitor | null
    if (m0) screenW = m0.get_geometry().width
  } catch (_e) {
    /* fallback */
  }
  const GAP = 2
  // The side-pill roots inset their pill 4px from the window's inner edge (the
  // .music-root/.voice-root/… inner padding). The goo must add this so its blob
  // rests EXACTLY where the real pill lands — without it the blob sat 4px too
  // close to centre, so the pill visibly jumped 4px at the goo↔pill hand-off.
  const SIDE_INNER_PAD = 4
  // The open calendar CARD is now much wider than the pill: it holds the grid +
  // the agenda column side by side → cal-col(230) + events-col(190 + 14 margin)
  // + card padding(28) ≈ 478. Pinned as the cal-card's widthRequest (a MIN so
  // the columns never squish); set ≥ the content's natural width so the card is
  // exactly CARD_W (no overflow) and the open window is exactly CARD_W + 60 (the
  // cal-root's 30+30 side padding = transparent shadow room). The side pills must
  // clear that whole window when open (see targetOffset).
  const CARD_W = 478
  const CAL_PAD = 60 // cal-root horizontal padding (30 each side) → window = CARD_W + CAL_PAD
  const [pillNat, setPillNat] = createState(210)
  let pillRef: Gtk.Widget | null = null

  // marginLeft/Right of a layer surface can't be CSS-animated, so the side
  // windows tween their offset in JS (one-shot per open/close, no battery cost).
  // Collapsed = snug to the measured pill; open = clear of the wide CARD.
  // On open, the side pills clear the VISIBLE card edge + OPEN_SHADOW px — just
  // past the soft drop shadow, not the whole CAL_PAD (30px each side) of
  // transparent window padding. Was `CARD_W + CAL_PAD` (clear the entire window)
  // → a too-big ~32px gap from the card; now ~14px (OPEN_SHADOW + GAP). Closed:
  // snug to the visible pill.
  const OPEN_SHADOW = 12
  const targetOffset = () => {
    const half = calOpen.peek() ? CARD_W / 2 + OPEN_SHADOW : pillNat.peek() / 2
    return Math.round(screenW / 2 + half + GAP)
  }

  // Small reusable exponential ease-out tween (28ms steps). Re-targetable (a new
  // call cancels the in-flight tween). The per-call `factor` override lets the
  // CLOSE use a snappier curve than the open (bigger factor = converges faster).
  const makeTween = (
    get: () => number,
    set: (n: number) => void,
    factor: number,
    maxStep = Infinity, // cap the per-frame delta (see easeBlock — cross-surface sync)
    stepMs = 28,
  ) => {
    let t: { cancel: () => void } | null = null
    return (to: number, f: number = factor) => {
      t?.cancel()
      t = interval(ms(stepMs), () => {
        const cur = get()
        // Snap within 2px (not 1): easeBlock rounds blockW to EVEN, so a step can
        // land 2px from an even target and otherwise stall there forever.
        if (Math.abs(to - cur) <= 2) {
          set(to)
          t?.cancel()
          t = null
        } else {
          let next = cur + (to - cur) * f
          // Cap the per-frame delta. blockW drives TWO independent layer surfaces
          // (the pill + the calendar card) that have SEPARATE frame clocks, so a
          // big step lands on one a frame before the other → a visible edge
          // mismatch (the "clignote / pas 100% synchro" at fast speed; the rounded
          // corners' AA makes even ~1px of skew shimmer). Small steps keep any
          // 1-frame skew tiny. (blockW's setter re-snaps the result to even.)
          const d = next - cur
          if (Math.abs(d) > maxStep) next = cur + (d < 0 ? -maxStep : maxStep)
          set(Math.round(next))
        }
      })
    }
  }

  const [sideOffset, setSideOffset] = createState(Math.round(screenW / 2 + 110))
  const easeSide = makeTween(() => sideOffset.peek(), setSideOffset, 0.22)

  // ---------- gooey detachment (Goo.tsx) ----------
  // A pastille buds off the centre pill (liquid neck) when music/voice APPEARS,
  // and merges back in when it DISAPPEARS. The centre pill is NEVER hidden — the
  // goo only anchors on its end. The real side window is gated on `setReveal`:
  // shown on the "in" goo's onDone (crossfades in under the fading goo), hidden
  // at once on disappear (the opaque "out" goo starts over it, covering the
  // hand-off). Track changes never re-trigger — has/active stay true; only
  // appear/disappear flip.
  //
  // Suppress goo for the first ~1.2s: a player/mic already live at login just
  // appears via the existing .boot slide, no goo on every startup.
  let ready = false
  timeout(1200, () => (ready = true))

  const wireDetach = (
    state: Accessor<unknown>,
    isActive: () => boolean,
    side: ("left" | "right") | (() => "left" | "right"),
    setReveal: (b: boolean) => void,
    widthOf?: () => number, // blob width getter (real pill width); absent → circle
  ) => {
    const sideOf = typeof side === "function" ? side : () => side
    let prev = false
    let shownSide: "left" | "right" = "right" // the side the pill budded in on
    let abort: (() => void) | null = null // playDetach's destroy is idempotent
    state.subscribe(() => {
      const active = isActive()
      // Persist the live side WHILE active so the "out" goo retracts on the SAME
      // side it budded in on (slot-derived sides go null when inactive → sideOf()
      // would otherwise fall back to "right").
      if (active) shownSide = sideOf()
      // A pure side-FLIP (active stays true; the slot moves right↔left when
      // music/voice/record claims a slot) replays NO goo — the window just moves
      // to the new side via displaySide. (A goo "flow across" on flip was tried
      // and REVERTED: the window position is reactive/instant and fought the goo
      // timing — it broke more than it fixed. Revisit only with a clean repro.)
      if (active === prev) return
      prev = active
      abort?.() // a new transition cancels any goo still in flight
      abort = null
      const half = pillNat.peek() / 2
      const restInner = half + GAP + SIDE_INNER_PAD
      if (active) {
        if (!ready) return setReveal(true) // startup: appear without goo
        // Reveal the real pill AT onDone: the goo is on a LOWER layer and (in "in"
        // mode) stays OPAQUE through a hold, so the pill crossfades in ON TOP of a
        // solid blob — no gap/flicker.
        abort = playDetach({
          side: shownSide, mode: "in", pillHalf: half, restInner, widthOf,
          onDone: () => setReveal(true),
        })
      } else {
        setReveal(false) // hide the real one; the opaque "out" goo covers it
        if (!ready) return
        abort = playDetach({ side: shownSide, mode: "out", pillHalf: half, restInner, widthOf })
      }
    })
  }
  wireDetach(music, () => music.peek().has, "right", setMusicReveal)
  wireDetach(voice, () => voice.peek().active, "left", setVoiceReveal)
  // ---------- Recording chrono (● mm:ss while a screen recording runs) -------
  // omarchy-capture-screenrecording (gpu-screen-recorder) writes the output path
  // to /tmp/omarchy-screenrecord-filename while recording and removes it on stop.
  // We watch that file (event-driven — NO idle polling) and, while it exists, run
  // a 1s tick computing elapsed from the timestamp baked into the filename (so the
  // chrono is accurate even if the island restarts mid-recording). Click = stop.
  const REC_FILE = "/tmp/omarchy-screenrecord-filename"
  const [recording, setRecording] = createState<{ active: boolean; secs: number }>({
    active: false,
    secs: 0,
  })
  const fmtMS = (secs: number) => {
    const m = Math.floor(secs / 60)
    const s = secs % 60
    return `${m}:${s < 10 ? "0" + s : s}`
  }
  const nowUnix = () => GLib.DateTime.new_now_local().to_unix()
  const recStartUnix = (): number => {
    try {
      const [ok, bytes] = GLib.file_get_contents(REC_FILE)
      if (!ok) return 0
      const m = new TextDecoder()
        .decode(bytes)
        .match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/) // screenrecording-…
      if (!m) return 0
      const dt = GLib.DateTime.new_local(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6])
      return dt ? dt.to_unix() : 0
    } catch {
      return 0
    }
  }
  let recTick: { cancel: () => void } | null = null
  const recBegin = () => {
    const start = recStartUnix() || nowUnix()
    recTick?.cancel()
    const tick = () => setRecording({ active: true, secs: Math.max(0, nowUnix() - start) })
    tick()
    recTick = interval(1000, tick)
  }
  const recEnd = () => {
    recTick?.cancel()
    recTick = null
    setRecording({ active: false, secs: 0 })
  }
  if (GLib.file_test(REC_FILE, GLib.FileTest.EXISTS)) recBegin() // started before us
  try {
    const mon = Gio.File.new_for_path(REC_FILE).monitor_file(Gio.FileMonitorFlags.NONE, null)
    _keepAlive.push(mon) // else gjs GC collects it and events stop arriving
    mon.connect("changed", (_m, _f, _o, ev) => {
      if (ev === Gio.FileMonitorEvent.CREATED || ev === Gio.FileMonitorEvent.CHANGED) recBegin()
      else if (ev === Gio.FileMonitorEvent.DELETED) recEnd()
    })
  } catch (_e) {
    /* no monitor → chrono just never shows; harmless */
  }
  const recordTime = recording((r) => (r.active ? fmtMS(r.secs) : ""))
  const [recordReveal, setRecordReveal] = createState(false)
  const stopRecording = () =>
    execAsync([
      "bash",
      "-c",
      'PATH="$HOME/.local/share/omarchy/bin:$PATH" omarchy-capture-screenrecording --stop-recording',
    ]).catch(() => {})

  // ---------- Minuteur (countdown timer) -------------------------------------
  // Triggered externally: `island-timer <minutes>` → ags request → timerControl.
  // Click the pill = pause/resume; `island-timer stop` cancels; 0 fires a notif.
  const [timer, setTimer] = createState<TimerState>({
    active: false,
    secs: 0,
    paused: false,
    total: 0,
  })
  let timerHandle: { cancel: () => void } | null = null
  const stopTimer = () => {
    timerHandle?.cancel()
    timerHandle = null
    setTimer({ active: false, secs: 0, paused: false, total: 0 })
  }
  const startTimer = (minutes: number) => {
    timerHandle?.cancel()
    const total = Math.max(1, Math.round(minutes * 60))
    setTimer({ active: true, secs: total, paused: false, total })
    timerHandle = interval(1000, () => {
      const t = timer.peek()
      if (!t.active || t.paused) return
      if (t.secs <= 1) {
        stopTimer()
        execAsync([
          "notify-send", "-a", "Minuteur", "-i", "alarm-symbolic", "Minuteur terminé", "⏰",
        ]).catch(() => {})
      } else {
        setTimer({ ...t, secs: t.secs - 1 })
      }
    })
  }
  const toggleTimer = () => {
    const t = timer.peek()
    if (t.active) setTimer({ ...t, paused: !t.paused })
  }
  timerControl.start = startTimer
  timerControl.stop = stopTimer
  timerControl.toggle = toggleTimer
  timerControl.state = () => timer.peek()
  // Nerd Font MDI glyphs (in-font, monochrome): hourglass (timer-sand) running,
  // pause bars when paused. The U+23Fx clock glyphs aren't in the font (fallback-
  // only, and ⏸ risks a colour-emoji fallback), so we use the native MDI ones.
  const timerLabel = timer((t) =>
    t.active ? `${t.paused ? "\u{F03E4}" : "\u{F051F}"} ${fmtMS(t.secs)}` : "",
  )
  const [timerReveal, setTimerReveal] = createState(false)

  // ---------- Slot allocator -------------------------------------------------
  // Two physical sides. Fixed occupants reserve their side (music→right while
  // playing, mic call→left). The transient activities then fill whichever side is
  // FREE, preferring right then left, hidden if none — priority
  // recording > timer > meeting (recording must always be visible; a meeting also
  // has its own reminder notification, so it's the most expendable here).
  const slots = createComputed(() => {
    let right = music().has
    let left = voice().active
    const pick = (on: boolean): "left" | "right" | null => {
      if (!on) return null
      if (!right) return ((right = true), "right")
      if (!left) return ((left = true), "left")
      return null
    }
    return {
      record: pick(recording().active),
      timer: pick(timer().active),
      meeting: pick(nextMeeting() !== null),
    }
  })
  const recordSide = slots((s) => s.record)
  const timerSide = slots((s) => s.timer)
  const meetingSide = slots((s) => s.meeting)
  // Refs to each side pill's pill box, captured when its window builds (below).
  // The goo MEASURES the real pill's width through these so it buds a matching-
  // width blob (a wide stadium for timer/meeting/record) instead of a fixed 28px
  // circle. Read lazily via a closure — the windows are built after this point.
  let recordPillRef: Gtk.Widget | null = null
  let timerPillRef: Gtk.Widget | null = null
  let meetingPillRef: Gtk.Widget | null = null
  const measureOf = (ref: () => Gtk.Widget | null) => (): number =>
    ref()?.measure(Gtk.Orientation.HORIZONTAL, -1)[1] ?? 0
  const wireSide = (
    side: Accessor<"left" | "right" | null>,
    setReveal: (b: boolean) => void,
    widthOf: () => number,
  ) => wireDetach(side, () => side.peek() !== null, () => side.peek() ?? "right", setReveal, widthOf)
  wireSide(recordSide, setRecordReveal, measureOf(() => recordPillRef))
  wireSide(timerSide, setTimerReveal, measureOf(() => timerPillRef))
  wireSide(meetingSide, setMeetingReveal, measureOf(() => meetingPillRef))

  // blockW drives the PILL's width (widthRequest). The card is a FIXED CARD_W
  // (its own widthRequest), and on OPEN the pill tweens up to that SAME CARD_W —
  // so the open pill and the dropdown are EXACTLY the same width and stack as one
  // block, edge-to-edge. Collapsed = the measured pill width (`pillNat`, snug to
  // the text). Both the date and cal windows are the same fixed 538px surface
  // (CARD_W + 60 padding), TOP-anchored → centred on 960, so the pill (centred in
  // its window) and the card (centred in its window) align to the pixel. No
  // opacity fade — appear/disappear is purely the grow (vertical unfold + width).
  const [blockW, setBlockW] = createState(210)
  // Round blockW to EVEN every step: the pill and the cal-card both center inside
  // their identical 538px windows, so an ODD width lands on a half-pixel and the
  // two surfaces can round it 1px apart (the "slight offset when done fast"). An
  // even width centres exactly → pill and card stay pixel-locked through the tween.
  // maxStep 12 + a per-frame (16ms) cadence: the pill and the calendar card are
  // two independent surfaces bound to blockW, so big per-frame jumps show as edge
  // flicker when one surface lags the other by a frame. Small capped steps keep
  // that skew ≤12px → barely perceptible (two surfaces can't be frame-perfect).
  const easeBlock = makeTween(() => blockW.peek(), (n) => setBlockW(n % 2 ? n + 1 : n), 0.24, 12, 16)

  // Two states drive the cal window, decoupled from calOpen:
  //  • calVisible = surface mapped. On close we keep it mapped while the content
  //    folds, then unmap — so the calendar doesn't vanish instantly while the
  //    pill is still retracting (that was the close desync).
  //  • calReveal  = the SLIDE_DOWN Revealer's child (the vertical unfold). It
  //    must start false WHEN THE SURFACE MAPS, then flip true a frame later, so
  //    the unfold actually animates (a revealer created already-revealed snaps).
  const [calVisible, setCalVisible] = createState(false)
  const [calReveal, setCalReveal] = createState(false)
  // `.date-pill.open` drops the pill's SHADOW while the card is shown (so the two
  // read as one block, no internal shadow line). Timed to the card's height: set
  // as the card starts unfolding, cleared at the fold-end. The pill stays fully
  // rounded throughout — the card hides its bottom rounding — so there's no
  // corner flip to time, only the shadow.
  const [pillOpen, setPillOpen] = createState(false)

  // SEQUENCED so the calendar is NEVER visible at a width != the pill (the
  // grid's min-width ~284 can't shrink to the collapsed pill ~224, so showing it
  // mid-width-change always looked "wider than the pill"). iOS-island style:
  //   OPEN  → widen the pill FIRST, THEN unfold the calendar (at full width).
  //   CLOSE → fold the calendar FIRST (still at full width), THEN narrow the pill.
  // Width (the PILL's blockW) and height (the card's Revealer) animate TOGETHER:
  // on open the pill widens to CARD_W as the card unfolds; on close the card
  // folds (height→0, still CARD_W wide) while the pill narrows back to pillNat.
  let seqTimer: { cancel: () => void } | null = null
  calOpen.subscribe(() => {
    easeSide(targetOffset())
    seqTimer?.cancel()
    seqTimer = null
    if (calOpen.peek()) {
      setSelectedDay(todayDay()) // each open starts on today's agenda
      setCalVisible(true) // map (Revealer folded: calReveal=false)
      easeBlock(CARD_W) // grow WIDTH to the FULL card width (pill == dropdown)
      seqTimer = timeout(ms(30), () => {
        if (calOpen.peek()) {
          setCalReveal(true) // grow HEIGHT (a frame later so the unfold animates)
          setPillOpen(true) // drop the pill shadow as the card starts to unfold
        }
      })
    } else {
      setCalReveal(false) // shrink HEIGHT (fold) ...
      easeBlock(pillNat.peek(), 0.42) // ... + shrink WIDTH, AT THE SAME TIME
      // Unmap the surface at the fold-end (= the revealer's OWN duration ms(380),
      // so it lands within a frame of the fold completing at ANY SLOWMO) and
      // restore the pill's shadow at the same instant the card is gone.
      seqTimer = timeout(ms(380), () => {
        if (!calOpen.peek()) {
          setCalVisible(false) // unmap
          setPillOpen(false) // restore the pill shadow (card gone)
        }
      })
    }
  })

  const reposition = () => {
    // Measure only the COLLAPSED pill (it's wider when open). Snap pillNat, the
    // collapsed block width, and the side spacing directly — a quiet refresh
    // when the time / weather icon changes the pill's width.
    if (!pillRef || calOpen.peek()) return
    const nat = pillRef.measure(Gtk.Orientation.HORIZONTAL, -1)[1]
    if (nat > 0) {
      // Round UP to an EVEN width so the collapsed pill (widthRequest=blockW),
      // centred in its even 538px window, lands exactly on 960 (an odd width →
      // 0.5px off-centre). (Stable: once blockW ≥ content, measure returns
      // blockW, so this doesn't drift.)
      const even = nat % 2 === 0 ? nat : nat + 1
      setPillNat(even)
      setBlockW(even)
      setSideOffset(Math.round(screenW / 2 + even / 2 + GAP))
    }
  }

  // Calendar open/close is now fully event-driven (no hyprctl polling): a motion
  // controller on the date pill AND one on the calendar window track the pointer.
  // calOpen = over either; a short debounce bridges the touching seam between
  // them so moving pill→calendar doesn't flicker closed. (The date pill and the
  // calendar are separate, fixed-size windows, so enter/leave is reliable here —
  // the old unreliability was a single window that grew and got stuck.)
  let mPill: Gtk.EventControllerMotion | null = null
  let mCal: Gtk.EventControllerMotion | null = null
  // Also a controller on the whole date-root: the date WINDOW is wider/taller
  // than the pill (transparent padding around it) and, now that the cal window is
  // BEHIND it (TOP layer), that transparent padding sits IN FRONT of the cal and
  // eats the pointer — a ~6px full-width dead band between the pill and the
  // calendar where the hover-close fired. Covering the whole date-root closes
  // that gap (open is still triggered ONLY by the pill, below).
  let mDateRoot: Gtk.EventControllerMotion | null = null
  let watch: { cancel: () => void } | null = null
  const stopWatch = () => {
    watch?.cancel()
    watch = null
  }
  // Close by polling the controllers' `contains-pointer` PROPERTY (pure memory
  // read, NO subprocess — unlike the old hyprctl watchdog) only while open.
  // Self-correcting, so a missed crossing event can't leave it stuck open.
  const startWatch = () => {
    if (watch) return
    watch = interval(200, () => {
      const inside =
        mPill?.containsPointer === true ||
        mCal?.containsPointer === true ||
        mDateRoot?.containsPointer === true
      if (!inside) {
        setCalOpen(false)
        stopWatch()
      }
    })
  }
  const pillController = (self: Gtk.Widget) => {
    mPill = new Gtk.EventControllerMotion()
    mPill.connect("enter", () => {
      setCalOpen(true)
      startWatch()
    })
    self.add_controller(mPill)
  }
  const calController = (self: Gtk.Widget) => {
    mCal = new Gtk.EventControllerMotion()
    self.add_controller(mCal)
  }
  // Close-watch coverage only (NOT an open trigger): keeps the cal open while the
  // pointer is anywhere over the date window, incl. its transparent padding —
  // which now overlays the behind-it cal window and would otherwise be a dead band.
  const dateRootController = (self: Gtk.Widget) => {
    mDateRoot = new Gtk.EventControllerMotion()
    self.add_controller(mDateRoot)
  }

  // PROP ORDER MATTERS: `visible` MUST come AFTER `layer` on every window below.
  // gnim maps the layer surface the moment visible=true, and gtk4-layer-shell
  // won't move an already-mapped surface to another layer — so a visible-FIRST
  // window gets stuck on the TOP layer instead of OVERLAY. waybar is also on TOP,
  // so a stuck island ends up co-level with waybar; when waybar re-maps (a hide/
  // show toggle) it lands on top of the island and STEALS the hover (the pill is
  // still visible through waybar's transparent centre, but waybar grabs input).
  // On OVERLAY the island is always above waybar → hover is reliable & toggle-proof.
  const dateWindow = (
    <window
      name="island-date"
      namespace="island"
      class="island-window"
      layer={Astal.Layer.OVERLAY}
      exclusivity={Astal.Exclusivity.IGNORE}
      anchor={TOP}
      application={app}
      visible
    >
      <box class="date-root" halign={Gtk.Align.CENTER} $={dateRootController}>
        <box
          /* `.open` (driven by pillOpen) only drops the pill's shadow while the
             card is shown — the pill stays fully rounded (the card hides its
             bottom rounding). pillOpen tracks the card's height: true as it starts
             unfolding (ms 30), false at the fold-end (ms 380). */
          class={createComputed(
            () => "date-pill" + (pillOpen() ? " open" : "") + (boot() ? " boot" : ""),
          )}
          /* hexpand + halign:CENTER centre the pill inside the FIXED-width
             date-root; widthRequest=blockW then grows the pill INSIDE that fixed
             window (smooth GTK relayout — no janky layer-surface resize). */
          hexpand
          halign={Gtk.Align.CENTER}
          widthRequest={blockW}
          $={(self) => {
            pillRef = self
            // Open-on-hover lives on the PILL (tight zone) — not the wide,
            // mostly-transparent date-root.
            pillController(self)
            timeout(250, reposition)
            // Re-measure whenever the pill's CONTENTS change width: the time
            // (every minute) AND the weather icon, which loads async after the
            // first 250ms measure — without this, pillNat (→ calendar width &
            // side spacing) is stuck at the icon-less width and the calendar
            // ends up ~13px narrower than the pill header.
            clock.subscribe(reposition)
            weatherIcon.subscribe(reposition)
          }}
        >
          {/* hexpand + halign:CENTER = the canonical GTK4 "centre a content-sized
              group in a wider box": the inner box claims all the pill's extra
              width (hexpand) but draws at its natural size, centred (halign) — so
              the clock + icon stay centred when the pill widens to the card width
              on open (they were packed at the START = left otherwise). */}
          <box hexpand halign={Gtk.Align.CENTER}>
            <label label={clock} />
            <label class="weather-icon" label={weatherIcon} />
          </box>
        </box>
      </box>
    </window>
  )

  // Agenda column — embedded INSIDE the calendar card (right of the grid, shares
  // its reveal). Defined BEFORE calWindow since the card references it. Up to
  // MAX_EVT fixed slots shown/hidden reactively (like the grid) + an overflow
  // line — no dynamic-list API needed.
  const MAX_EVT = 8
  const eventsCol = (
    <box class="events-col" orientation={Gtk.Orientation.VERTICAL} widthRequest={190}>
      <label class="events-date" xalign={0} label={selectedDay((d) => frDate(d))} />

      {Array.from({ length: MAX_EVT }, (_, i) => (
        <box
          class="event-item"
          visible={dayEvents((l) => i < l.length)}
          $={(self) => {
            // Click the row → notification with that event's full details.
            try {
              self.set_cursor(Gdk.Cursor.new_from_name("pointer", null))
            } catch (_e) {
              /* cursor is just affordance */
            }
            const click = new Gtk.GestureClick()
            click.connect("released", () => notifyEvent(dayEvents.peek()[i]))
            self.add_controller(click)
          }}
        >
          <label class="event-time" label={dayEvents((l) => l[i]?.time || "·")} />
          <label
            class="event-title"
            label={dayEvents((l) => l[i]?.title ?? "")}
            xalign={0}
            hexpand
            wrap={false}
            maxWidthChars={16}
            ellipsize={3}
          />
        </box>
      ))}

      <label
        class="events-more"
        xalign={0}
        visible={dayEvents((l) => l.length > MAX_EVT)}
        label={dayEvents((l) => `+ ${l.length - MAX_EVT} autres`)}
      />
      <label
        class="events-empty"
        xalign={0}
        visible={createComputed(() => agenda().connected && dayEvents().length === 0)}
        label="Rien de prévu"
      />
      <label
        class="events-empty"
        xalign={0}
        visible={createComputed(() => !agenda().connected)}
        label="Agenda non connecté"
      />
    </box>
  )

  // Calendar in its OWN window so the glass blur applies only to it (transient),
  // and so hiding it unmaps the surface (no stuck zone). marginTop makes it
  // touch the date pill's bottom → the two read as one continuous block.
  const calWindow = (
    <window
      name="island-cal"
      namespace="island-cal"
      class="island-window"
      /* TOP, not OVERLAY: puts the card BEHIND the date pill (which is OVERLAY).
         The card top is pulled up to the pill's mid-height (marginTop 18) to hide
         the pill's rounded bottom corners — it must be BEHIND so it FILLS the
         rounding with @bg instead of covering the pill's clock text. (TOP renders
         below OVERLAY here, same as the goo; visible still comes AFTER layer so
         the surface maps on the intended level — see the dateWindow note.) */
      layer={Astal.Layer.TOP}
      exclusivity={Astal.Exclusivity.IGNORE}
      anchor={TOP}
      /* Card top at the pill's VERTICAL MID-HEIGHT (date-root padding-top 4 +
         half of .date-pill min-height 28 = 18) — the rounded bottom corners
         (radius 14) span exactly the pill's bottom half, so a card top at 18
         covers/backs the WHOLE rounding when open (no peeking arc at the seam). */
      marginTop={18}
      visible={calVisible}
      application={app}
    >
      <box class="cal-root" $={calController}>
        <box
          class="cal-card"
          orientation={Gtk.Orientation.VERTICAL}
          /* Width follows blockW — the SAME value as the pill — so the card grows
             HORIZONTALLY in lockstep with the pill (210 → CARD_W) as it opens,
             then both shrink together on close. The two-column content's natural
             width (~450) would otherwise floor the card and stop it shrinking to
             the pill width, so the body is wrapped in a ScrolledWindow
             (propagateNaturalWidth=false) that CLIPS it below natural during the
             grow (the proven pattern from ScrollingTitle). halign:CENTER → it
             expands from the centre (mirroring the pill); valign:START → on close
             it folds UP toward the pill (the layer window can't shrink). */
          widthRequest={blockW}
          halign={Gtk.Align.CENTER}
          valign={Gtk.Align.START}
        >
          {/* SLIDE_DOWN reveal = the vertical unfold (height); folds to 0 on close.
              Together with the blockW width tween → a DIAGONAL expand/collapse. */}
          <revealer
            revealChild={calReveal}
            transitionType={Gtk.RevealerTransitionType.SLIDE_DOWN}
            transitionDuration={ms(380)}
          >
            {/* Horizontal clip: lets the card be narrower than the two-column
                content during the width grow (content revealed left→right), then
                shows the full body at CARD_W. propagateNaturalWidth=false is the
                only way to clip below natural width (see ScrollingTitle). */}
            <Gtk.ScrolledWindow
              class="cal-clip"
              /* widthRequest goes HERE (not just on the card): a ScrolledWindow
                 only clips below its content's natural width when IT ITSELF has a
                 constrained width (cf. ScrollingTitle). = blockW − 28 (the card's
                 L+R padding) so the CARD ends up exactly blockW → grows with the
                 pill. propagateNaturalWidth=false stops it forcing the card wider. */
              widthRequest={blockW((w) => Math.max(0, w - 28))}
              propagateNaturalWidth={false}
              propagateNaturalHeight={true}
              /* EXTERNAL (not NEVER) for horizontal: NEVER makes the SW fit its
                 child's MINIMUM width (the rigid 230+190 columns ≈ 434) → no clip.
                 EXTERNAL shows no scrollbar BUT lets the viewport be smaller than
                 the content (clips it), which is what makes the width grow work. */
              hscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
              vscrollbarPolicy={Gtk.PolicyType.NEVER}
            >
              {/* Two columns: calendar grid (+ weather) LEFT, the day's agenda RIGHT. */}
              <box class="cal-body" orientation={Gtk.Orientation.HORIZONTAL} halign={Gtk.Align.START}>
                <box class="cal-col" orientation={Gtk.Orientation.VERTICAL} widthRequest={230}>
                  <Calendar selected={selectedDay} onSelect={setSelectedDay} />
                  <label
                    class="weather-full"
                    label={weatherFull}
                    canTarget={false}
                    wrap={false}
                    xalign={0}
                  />
                </box>
                {eventsCol}
              </box>
            </Gtk.ScrolledWindow>
          </revealer>
        </box>
      </box>
    </window>
  )

  const musicWindow = (
    <window
      name="island-music"
      namespace="island"
      class="island-window"
      layer={Astal.Layer.OVERLAY}
      exclusivity={Astal.Exclusivity.IGNORE}
      anchor={TOP | LEFT}
      marginLeft={sideOffset}
      application={app}
      visible
    >
      <box
        class="music-root"
        halign={Gtk.Align.START}
        $={(self) => {
          mMusicRoot = new Gtk.EventControllerMotion()
          self.add_controller(mMusicRoot)
        }}
      >
        <revealer
          revealChild={musicReveal}
          transitionType={Gtk.RevealerTransitionType.CROSSFADE}
          transitionDuration={ms(250)}
        >
          <box
            class={createComputed(
              () => "music-pill" + (musicHover() ? " expanded" : "") + (boot() ? " boot" : ""),
            )}
            valign={Gtk.Align.START}
            $={(self) => {
              const m = new Gtk.EventControllerMotion()
              self.add_controller(m)
              // Expand on the pill; KEEP expanded while anywhere in the wider
              // music-root (a generous buffer so the controls don't collapse on a
              // slight stray off the small pill).
              interval(250, () => {
                if (m.containsPointer === true) setMusicHover(true)
                else if (musicHover.peek() && mMusicRoot?.containsPointer !== true)
                  setMusicHover(false)
              })
            }}
          >
            <box
              class={music((m) => (m.playing ? "albumart playing" : "albumart"))}
              valign={Gtk.Align.CENTER}
              css={music((m) =>
                m.artPath ? `background-image: url("file://${m.artPath}");` : "",
              )}
            />
            {/* The window is fixed-width (.music-root min-width), so this slide
                animates purely inside GTK — no layer-surface resize to outrun,
                so it's smooth and identical on every hover. */}
            <revealer
              revealChild={musicHover}
              transitionType={Gtk.RevealerTransitionType.SLIDE_RIGHT}
              transitionDuration={ms(450)}
            >
              <box valign={Gtk.Align.CENTER}>
                <ScrollingTitle text={titleLabel} active={musicHover} />
                <button
                  class="ctrl"
                  onClicked={() => execAsync(["playerctl", "previous"]).catch(() => {})}
                >
                  <label label={"⏮"} />
                </button>
                <button
                  class="ctrl play"
                  onClicked={() => execAsync(["playerctl", "play-pause"]).catch(() => {})}
                >
                  <label label={music((m) => (m.playing ? "⏸" : "▶"))} />
                </button>
                <button
                  class="ctrl"
                  onClicked={() => execAsync(["playerctl", "next"]).catch(() => {})}
                >
                  <label label={"⏭"} />
                </button>
              </box>
            </revealer>
          </box>
        </revealer>
      </box>
    </window>
  )

  // Voice: mirror of music on the LEFT of the date pill. Own window, shown only
  // while recording (visible={active}); anchored RIGHT so it expands LEFT (away
  // from the date) on hover, revealing system mute toggles for sound and mic.
  const voiceWindow = (
    <window
      name="island-voice"
      namespace="island"
      class="island-window"
      layer={Astal.Layer.OVERLAY}
      exclusivity={Astal.Exclusivity.IGNORE}
      anchor={TOP | RIGHT}
      marginRight={sideOffset}
      visible={voiceReveal}
      application={app}
    >
      <box
        class="voice-root"
        halign={Gtk.Align.END}
        $={(self) => {
          mVoiceRoot = new Gtk.EventControllerMotion()
          self.add_controller(mVoiceRoot)
        }}
      >
        <box
          class={createComputed(
            () => "voice-pill" + (voiceHover() ? " expanded" : "") + (boot() ? " boot" : ""),
          )}
          valign={Gtk.Align.START}
          /* hexpand + halign END: .voice-root is now min-width 240 (the hover
             buffer), and a horizontal box packs its child at the START (left) by
             default → without this the rec-dot flies ~200px left of the date pill.
             hexpand makes the cell fill the 240 root, halign END pins the pill to
             its RIGHT (snug to centre, where the goo rests); it still expands LEFT.
             (Music is halign START — it sits left and expands right — so it needs
             none of this.) */
          hexpand
          halign={Gtk.Align.END}
          $={(self) => {
            const m = new Gtk.EventControllerMotion()
            self.add_controller(m)
            // Expand on the pill; KEEP expanded while anywhere in the wider
            // voice-root (generous buffer; see music).
            interval(250, () => {
              if (m.containsPointer === true) setVoiceHover(true)
              else if (voiceHover.peek() && mVoiceRoot?.containsPointer !== true)
                setVoiceHover(false)
            })
          }}
        >
          {/* Controls revealed on hover (to the LEFT of the rec dot): camera,
              sound, mic. visible-toggle takes 0 width when hidden. */}
          <box valign={Gtk.Align.CENTER} visible={voiceHover}>
            <button
              class={voice((v) => (v.camOn ? "ctrl" : "ctrl muted"))}
              onClicked={() =>
                execAsync(["bash", VOICE_SH, voice.peek().camOn ? "cam-off" : "cam-on"])
                  .then(() => timeout(400, refreshVoice)) // cam isn't a pactl event
                  .catch(() => {})
              }
            >
              <label label={voice((v) => (v.camOn ? ICON.camOn : ICON.camOff))} />
            </button>
            <button
              class={voice((v) => (v.sinkMuted ? "ctrl muted" : "ctrl"))}
              onClicked={() => execAsync(["bash", VOICE_SH, "sound"]).catch(() => {})}
            >
              <label label={voice((v) => (v.sinkMuted ? ICON.volOff : ICON.volOn))} />
            </button>
            <button
              class={voice((v) => (v.micMuted ? "ctrl muted" : "ctrl"))}
              onClicked={() =>
                execAsync([
                  "bash",
                  "-c",
                  "pactl set-source-mute @DEFAULT_SOURCE@ toggle",
                ]).catch(() => {})
              }
            >
              <label label={voice((v) => (v.micMuted ? ICON.micOff : ICON.micOn))} />
            </button>
          </box>
          {/* Always-visible recording dot (stays on hover, on the right). */}
          <box class="rec-dot" valign={Gtk.Align.CENTER} />
        </box>
      </box>
    </window>
  )

  // Next-meeting side pill — same RIGHT slot as music (they never coexist), same
  // marginLeft={sideOffset} so it lands exactly where the goo's pastille rests.
  // Revealed (with the goo) only when a meeting is imminent AND no music plays.
  // A goo-driven side pill that sits on whichever side `side` resolves to (its
  // anchor/margins/halign/padding follow `side` so it lands exactly where music
  // (right) / voice (left) sit). meeting / timer / record all share this shape.
  const sidePill = (opts: {
    name: string
    rootBase: string // "meeting-root" → "meeting-root left|right"
    pillClass: string
    side: Accessor<"left" | "right" | null>
    reveal: Accessor<boolean>
    onClick: () => void
    content: JSX.Element
    pillRef?: (w: Gtk.Widget) => void // capture the pill box so the goo can measure it
    onClose?: () => void // if set: hovering the pill reveals a ✕ that calls this
  }) => {
    // The window's POSITION (anchor/margins/halign/class) follows a STICKY side
    // that holds the last non-null value. When `side` goes null (the pill is
    // deactivating) the ternaries below would otherwise fall to their "right"
    // branch and instantly yank the whole window from the left slot to the right
    // WHILE the pill is still crossfading out → a stray pill flashing left→right.
    // displaySide keeps the window on its real side until the fade finishes (the
    // goo already persists its side the same way, via shownSide in wireDetach).
    const [displaySide, setDisplaySide] = createState<"left" | "right">(
      opts.side.peek() ?? "right",
    )
    // FLIP morph — a transient pill changing slots (e.g. timer right→left when
    // Spotify starts and music claims the right). Instead of the window
    // TELEPORTING, hide it INSTANTLY (unmap via `flipping`), reposition while
    // hidden, and fly a blob from the old side ACROSS to the new (playFlip,
    // behind the clock), then remap at the new side OVER the held-opaque blob.
    // No reveal/goo changes → wireDetach (which returns early on a same-active
    // side change) is untouched. prevSide tells an APPEAR (null→side) or a
    // duplicate emit (the slot accessors double-fire) from a real side↔side.
    const [flipping, setFlipping] = createState(false)
    let flipPillBox: Gtk.Widget | null = null
    let flipAbort: (() => void) | null = null
    let prevSide = opts.side.peek()
    opts.side.subscribe(() => {
      const s = opts.side.peek()
      const from = prevSide
      prevSide = s
      if (s === null) {
        // deactivating: drop any flip, return to a normal mapped window (the pill
        // is hidden via reveal anyway); displaySide holds for wireDetach's goo-out.
        flipAbort?.()
        flipAbort = null
        setFlipping(false)
        return
      }
      if (from === null || from === s) {
        setDisplaySide(s) // appear, or a duplicate emit — just sit on the side
        return
      }
      // real FLIP from → s. The displaced pill RE-APPEARS on its new side with a
      // normal goo BUD-IN ("le gooey se fait à gauche") — NOT a blob travelling
      // across behind the clock. The OLD side just unmaps; the slot's new
      // occupant (music/voice) buds in THERE via its own goo ("à droite la
      // transformation"). Net: two goos bud out of the clock at once — the
      // displaced pill to its new side, the new occupant to the freed side.
      flipAbort?.()
      if (!ready) {
        setDisplaySide(s) // startup: no goo, just move
        return
      }
      const half = pillNat.peek() / 2
      const restInner = half + GAP + SIDE_INNER_PAD
      const width = flipPillBox?.measure(Gtk.Orientation.HORIZONTAL, -1)[1] ?? 0
      setFlipping(true) // unmap on the OLD side (instant vanish — the new occupant goos in there)
      setDisplaySide(s) // move to the new side while unmapped
      flipAbort = playDetach({
        side: s,
        mode: "in",
        pillHalf: half,
        restInner,
        widthOf: () => width,
        onDone: () => setFlipping(false), // reveal the pill on the new side, over the goo
      })
    })
    // Hover state for the optional ✕ (only ever set true when opts.onClose exists,
    // since the hover controller below is added only then).
    const [closeHover, setCloseHover] = createState(false)
    // The ✕ shows on the OUTER side (away from centre) of whichever slot the pill
    // is in — the pill grows outward there: a LEADING ✕ on the left slot, a
    // TRAILING ✕ on the right slot. Only one is ever revealed.
    const leadClose = createComputed(() => closeHover() && displaySide() === "left")
    const trailClose = createComputed(() => closeHover() && displaySide() === "right")
    // Shared ✕ click controller: CAPTURE + claim so it never also fires onClick.
    const closeCtl = (self: Gtk.Widget) => {
      try {
        self.set_cursor(Gdk.Cursor.new_from_name("pointer", null))
      } catch (_e) {
        /* affordance */
      }
      const g = new Gtk.GestureClick()
      g.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
      g.connect("pressed", () => g.set_state(Gtk.EventSequenceState.CLAIMED))
      g.connect("released", () => opts.onClose?.())
      self.add_controller(g)
    }
    return (
    <window
      name={opts.name}
      namespace="island"
      class="island-window"
      layer={Astal.Layer.OVERLAY}
      exclusivity={Astal.Exclusivity.IGNORE}
      anchor={displaySide((s) => (s === "left" ? TOP | RIGHT : TOP | LEFT))}
      marginLeft={createComputed(() => (displaySide() === "left" ? 0 : sideOffset()))}
      marginRight={createComputed(() => (displaySide() === "left" ? sideOffset() : 0))}
      application={app}
      visible={flipping((f) => !f)}
    >
      <box
        class={displaySide((s) => `${opts.rootBase} ${s === "left" ? "left" : "right"}`)}
        halign={displaySide((s) => (s === "left" ? Gtk.Align.END : Gtk.Align.START))}
      >
        <revealer
          revealChild={opts.reveal}
          transitionType={Gtk.RevealerTransitionType.CROSSFADE}
          transitionDuration={ms(250)}
        >
          <box
            class={opts.pillClass}
            valign={Gtk.Align.START}
            $={(self) => {
              try {
                self.set_cursor(Gdk.Cursor.new_from_name("pointer", null))
              } catch (_e) {
                /* cursor is just affordance */
              }
              const click = new Gtk.GestureClick()
              click.connect("released", () => opts.onClick())
              self.add_controller(click)
              opts.pillRef?.(self) // let the goo measure this pill's real width
              flipPillBox = self // …and let the FLIP blob measure it too
              if (opts.onClose) {
                // hovering the pill reveals the ✕ (and grows the pill)
                const mh = new Gtk.EventControllerMotion()
                self.add_controller(mh)
                interval(250, () => setCloseHover(mh.containsPointer === true))
              }
            }}
          >
            {/* leading ✕ — left slot (pill grows left → this is the outer side) */}
            <revealer
              revealChild={leadClose}
              transitionType={Gtk.RevealerTransitionType.SLIDE_LEFT}
              transitionDuration={ms(200)}
            >
              <box class="pill-close lead" valign={Gtk.Align.CENTER} $={closeCtl}>
                <label label={"\u{F0156}"} />
              </box>
            </revealer>
            {opts.content}
            {/* trailing ✕ — right slot (pill grows right → outer side) */}
            <revealer
              revealChild={trailClose}
              transitionType={Gtk.RevealerTransitionType.SLIDE_RIGHT}
              transitionDuration={ms(200)}
            >
              <box class="pill-close" valign={Gtk.Align.CENTER} $={closeCtl}>
                <label label={"\u{F0156}"} />
              </box>
            </revealer>
          </box>
        </revealer>
      </box>
    </window>
    )
  }

  const meetingWindow = sidePill({
    name: "island-meeting",
    rootBase: "meeting-root",
    pillClass: "meeting-pill",
    side: meetingSide,
    reveal: meetingReveal,
    onClick: joinMeeting,
    content: <label class="meeting-text" label={meetingLabel} wrap={false} />,
    pillRef: (w) => (meetingPillRef = w),
    onClose: dismissMeeting,
  })
  const timerWindow = sidePill({
    name: "island-timer",
    rootBase: "timer-root",
    pillClass: "timer-pill",
    side: timerSide,
    reveal: timerReveal,
    onClick: toggleTimer,
    content: <label class="timer-text" label={timerLabel} wrap={false} />,
    pillRef: (w) => (timerPillRef = w),
  })
  const recordWindow = sidePill({
    name: "island-record",
    rootBase: "record-root",
    pillClass: "record-pill",
    side: recordSide,
    reveal: recordReveal,
    onClick: stopRecording,
    content: (
      <box class="record-inner">
        <box class="rec-dot" valign={Gtk.Align.CENTER} />
        <label class="record-text" label={recordTime} wrap={false} />
      </box>
    ),
    pillRef: (w) => (recordPillRef = w),
  })

  // ---------- low-battery warning window (its OWN window, over the date pill) --
  // FIXED-size surface (a layer surface can't shrink): the pill GROWS/SHRINKS
  // inside it. On show it maps at the date-pill's size and grows to the warning
  // size (iPhone-DI style); on dismiss (6s timeout OR a click) it shrinks back,
  // then the window unmaps. @bg pill, Apple battery SVG (white outline + red
  // fill) + white text, centred OVER the date pill. visible AFTER layer (dateWindow note).
  const BATTERY_ICON = `${GLib.get_home_dir()}/.config/ags/assets/battery-low.svg`
  const batteryWindow = (
    <window
      name="island-battery"
      namespace="island"
      class="island-window"
      layer={Astal.Layer.OVERLAY}
      exclusivity={Astal.Exclusivity.IGNORE}
      anchor={TOP}
      application={app}
      visible={batteryVisible}
    >
      <box class="battery-root" halign={Gtk.Align.CENTER}>
        <box
          class="battery-pill"
          /* Sizing is INLINE so the INITIAL width matches the date pill's real
             width (blockW — weather-aware) → the warning grows out of the clock,
             covering it with no peek-out. batteryReveal flips initial↔grown; the
             .battery-pill `transition` animates it. */
          css={createComputed(() =>
            batteryReveal()
              ? "min-width: 300px; min-height: 44px; padding: 0 24px; border-radius: 16px;"
              : `min-width: ${blockW() || 200}px; min-height: 28px; padding: 0 16px; border-radius: 14px;`,
          )}
          hexpand
          halign={Gtk.Align.CENTER}
          valign={Gtk.Align.START}
          $={(self) => {
            self.set_overflow(Gtk.Overflow.HIDDEN) // clip content while small → revealed as the pill grows
            try {
              self.set_cursor(Gdk.Cursor.new_from_name("pointer", null))
            } catch (_e) {
              /* cursor is affordance only */
            }
            const click = new Gtk.GestureClick()
            click.connect("released", () => dismissBattery())
            self.add_controller(click)
          }}
        >
          {/* inner hexpand + halign:CENTER keeps the icon+text centred when the
              pill is WIDER than the content (mirrors the date pill's inner box). */}
          <box hexpand halign={Gtk.Align.CENTER}>
            <box
              class="battery-icon"
              valign={Gtk.Align.CENTER}
              css={`background-image: url("file://${BATTERY_ICON}");`}
            />
            <label class="battery-text" label={battery((b) => `Batterie faible · ${b.pct} %`)} />
          </box>
        </box>
      </box>
    </window>
  )

  return [
    dateWindow,
    calWindow,
    musicWindow,
    voiceWindow,
    meetingWindow,
    timerWindow,
    recordWindow,
    batteryWindow,
  ]
}
