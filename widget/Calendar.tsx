import { Gtk } from "ags/gtk4"
import { createState, createComputed, Accessor } from "ags"
import GLib from "gi://GLib?version=2.0"

const MOIS = [
  "Janvier", "Février", "Mars", "Avril", "Mai", "Juin",
  "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre",
]
const WEEKDAYS = ["lun", "mar", "mer", "jeu", "ven", "sam", "dim"]

export type Day = { y: number; m: number; d: number }
export const sameDay = (a: Day, b: Day) => a.y === b.y && a.m === b.m && a.d === b.d

// 0 = Monday … 6 = Sunday
function firstDowMon(y: number, m: number) {
  return GLib.DateTime.new_local(y, m, 1, 0, 0, 0).get_day_of_week() - 1
}
function daysIn(y: number, m: number) {
  const ny = m === 12 ? y + 1 : y
  const nm = m === 12 ? 1 : m + 1
  return GLib.DateTime.new_local(ny, nm, 1, 0, 0, 0).add_days(-1).get_day_of_month()
}

// A cell carries its REAL date (resolving adjacent-month days) so a click sends
// the correct day even for the greyed-out leading/trailing cells.
type Cell = { text: string; other: boolean; today: boolean; date: Day }

function cellAt(y: number, m: number, i: number, today: Day): Cell {
  const fd = firstDowMon(y, m)
  const dim = daysIn(y, m)
  const dn = i - fd + 1
  if (dn < 1) {
    const pm = m === 1 ? 12 : m - 1
    const py = m === 1 ? y - 1 : y
    const d = daysIn(py, pm) + dn
    return { text: String(d), other: true, today: false, date: { y: py, m: pm, d } }
  }
  if (dn > dim) {
    const nm = m === 12 ? 1 : m + 1
    const ny = m === 12 ? y + 1 : y
    const d = dn - dim
    return { text: String(d), other: true, today: false, date: { y: ny, m: nm, d } }
  }
  const isToday = y === today.y && m === today.m && dn === today.d
  return { text: String(dn), other: false, today: isToday, date: { y, m, d: dn } }
}

export default function Calendar(props: {
  selected: Accessor<Day>
  onSelect: (d: Day) => void
}) {
  const now = GLib.DateTime.new_now_local()
  const today: Day = { y: now.get_year(), m: now.get_month(), d: now.get_day_of_month() }
  const [ym, setYm] = createState({ y: today.y, m: today.m })

  const prev = () =>
    setYm((s) => (s.m === 1 ? { y: s.y - 1, m: 12 } : { y: s.y, m: s.m - 1 }))
  const next = () =>
    setYm((s) => (s.m === 12 ? { y: s.y + 1, m: 1 } : { y: s.y, m: s.m + 1 }))

  // One computed grid (42 cells) recomputed only when the month changes.
  const grid = ym((s) => Array.from({ length: 42 }, (_, i) => cellAt(s.y, s.m, i, today)))

  const rows = Array.from({ length: 6 }, (_, r) => (
    <box class="cal-row" homogeneous>
      {Array.from({ length: 7 }, (_, c) => {
        const i = r * 7 + c
        // Class depends on BOTH the grid (month) AND the selected day so the
        // highlight follows clicks. A GestureClick makes the (label) cell pick a
        // day without turning it into a GTK button (avoids the button reset).
        const cls = createComputed(() => {
          const cell = grid()[i]
          return (
            "cal-day" +
            (cell.other ? " other" : "") +
            (cell.today ? " today" : "") +
            (sameDay(cell.date, props.selected()) ? " selected" : "")
          )
        })
        return (
          <label
            class={cls}
            label={grid((g) => g[i].text)}
            halign={Gtk.Align.CENTER}
            $={(self) => {
              const click = new Gtk.GestureClick()
              click.connect("released", () => props.onSelect(grid.peek()[i].date))
              self.add_controller(click)
            }}
          />
        )
      })}
    </box>
  ))

  return (
    <box class="calendar" orientation={Gtk.Orientation.VERTICAL}>
      <box class="cal-header">
        <label
          class="cal-title"
          hexpand
          xalign={0}
          label={ym((s) => `${MOIS[s.m - 1]} ${s.y}`)}
        />
        <button class="cal-nav" onClicked={prev}>
          <label label="‹" />
        </button>
        <button class="cal-nav" onClicked={next}>
          <label label="›" />
        </button>
      </box>

      <box class="cal-weekdays" homogeneous>
        {WEEKDAYS.map((d) => (
          <label class="cal-weekday" label={d} halign={Gtk.Align.CENTER} />
        ))}
      </box>

      {rows}
    </box>
  )
}
