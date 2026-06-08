#!/usr/bin/env python3
"""Dynamic Island agenda feed — reads a Google Calendar SECRET iCal URL (no OAuth).

Secret URL goes in  ~/.config/ags/agenda-url  (Google Calendar → Settings → your
calendar → Integrate calendar → "Secret address in iCal format").

Prints events in a window around today (default ~180 days back … ~400 ahead,
override via AGENDA_PAST_DAYS / AGENDA_FUTURE_DAYS), one TAB-separated line each:
    date <TAB> time <TAB> title <TAB> end <TAB> loc_b64 <TAB> video <TAB> desc_b64
  • date    YYYY-MM-DD (local)         • time/end  HH:MM (empty = all-day)
  • title   single line                • loc_b64   base64(location)  ("" if none)
  • video   Meet/Teams URL ("" if none)• desc_b64  base64(cleaned description)
loc/desc are base64 so they survive tabs/newlines on the single line; the island
decodes them only when an event is clicked. Prints __NOAGENDA__ (reason→stderr)
when there's no URL or the feed can't be fetched/parsed. Recurring events ARE
expanded. The first 3 fields keep the original contract (the agenda list display).
"""
import os
import sys
import re
import html
import base64
import datetime
import urllib.request
from pathlib import Path

URL_FILE = Path.home() / ".config" / "ags" / "agenda-url"
# Window expanded around "now" (recurrences included). The whole .ics is fetched
# regardless of window, so widening it costs ~nothing in network (only a little
# expansion CPU) and lets the calendar navigate past/future months with ZERO
# fetch delay — everything is already in the island's memory. Override via env.
PAST_DAYS = int(os.environ.get("AGENDA_PAST_DAYS", "180"))      # ~6 months back
FUTURE_DAYS = int(os.environ.get("AGENDA_FUTURE_DAYS", "400"))  # ~13 months ahead


def read_url():
    try:
        for line in URL_FILE.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                return line
    except FileNotFoundError:
        return None
    except Exception as e:
        print(f"agenda: cannot read {URL_FILE}: {e}", file=sys.stderr)
    return None


def clean_desc(raw: str) -> str:
    """Google descriptions can be HTML-ish — turn them into readable plain text."""
    if not raw:
        return ""
    t = raw.replace("\r\n", "\n")
    t = re.sub(r"(?i)<br\s*/?>|</p>|</div>", "\n", t)
    t = re.sub(r"(?i)<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>.*?</a>", r"\1", t)  # keep link URLs
    t = re.sub(r"<[^>]+>", "", t)            # strip remaining tags
    t = html.unescape(t)
    t = re.sub(r"\n[ \t]+\n", "\n\n", t)
    t = re.sub(r"\n{3,}", "\n\n", t)         # collapse blank runs
    return t.strip()


def b64(s: str) -> str:
    return base64.b64encode(s.encode("utf-8")).decode("ascii") if s else ""


def video_link(e) -> str:
    for key in ("X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL"):
        v = e.get(key)
        if v and str(v).strip():
            return str(v).strip().split()[0]
    return ""


def main():
    url = read_url()
    if not url:
        print("__NOAGENDA__")
        print("agenda: no URL in ~/.config/ags/agenda-url", file=sys.stderr)
        return
    try:
        import icalendar
        import recurring_ical_events

        req = urllib.request.Request(url, headers={"User-Agent": "island-agenda"})
        with urllib.request.urlopen(req, timeout=15) as r:
            data = r.read()
        cal = icalendar.Calendar.from_ical(data)

        now = datetime.datetime.now().astimezone()
        events = recurring_ical_events.of(cal).between(
            now - datetime.timedelta(days=PAST_DAYS),
            now + datetime.timedelta(days=FUTURE_DAYS),
        )

        rows = []
        for e in events:
            dtstart = e.get("DTSTART")
            if dtstart is None:
                continue
            s = dtstart.dt
            end_obj = e.get("DTEND")
            title = re.sub(r"\s+", " ", str(e.get("SUMMARY") or "").replace("\t", " ")).strip()
            loc = str(e.get("LOCATION") or "").strip()
            desc = clean_desc(str(e.get("DESCRIPTION") or ""))[:900]  # char-safe trim
            video = video_link(e)

            if isinstance(s, datetime.datetime):
                ls = s.astimezone()
                date, time = ls.strftime("%Y-%m-%d"), ls.strftime("%H:%M")
                end = ""
                if end_obj is not None and isinstance(end_obj.dt, datetime.datetime):
                    end = end_obj.dt.astimezone().strftime("%H:%M")
                rows.append((date, time, title, end, b64(loc), video, b64(desc)))
            else:  # all-day
                rows.append((s.strftime("%Y-%m-%d"), "", title, "", b64(loc), video, b64(desc)))

        rows.sort(key=lambda r: (r[0], r[1] or "00:00"))
        print("\n".join("\t".join(r) for r in rows))
    except Exception as e:
        print("__NOAGENDA__")
        print(f"agenda: fetch/parse failed: {e}", file=sys.stderr)


if __name__ == "__main__":
    main()
