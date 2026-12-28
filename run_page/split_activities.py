#!/usr/bin/env python3
"""Split activities.json into lite metadata and per-year tracks files.

activities.json stays the canonical generated file (weather sync and other
tools read it). The homepage only needs metadata, so it loads
activities-lite.json (summary_polyline replaced by null plus a has_track
flag); GPS polylines live in tracks-YYYY.json (run_id -> polyline, one file
per year) and are lazy-loaded for the year actually viewed. Per-year files
also stay small enough to push through the GitHub API. Regenerated on every
data sync via make_activities_file and gen_svg, so a new activity lands in
the lite file (homepage latest list) and its year's tracks file same day.
"""

import glob
import json
import os

from config import JSON_FILE, JSON_LITE_FILE, JSON_TRACKS_DIR


def _write_json(path, data):
    tmp = f"{path}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def split_activities(
    json_file=JSON_FILE, lite_file=JSON_LITE_FILE, tracks_dir=JSON_TRACKS_DIR
):
    with open(json_file) as f:
        activities = json.load(f)
    lite = []
    tracks_by_year = {}
    for activity in activities:
        polyline = activity.get("summary_polyline")
        if polyline:
            year = str(activity.get("start_date_local") or "")[:4]
            if len(year) == 4 and year.isdigit():
                tracks_by_year.setdefault(year, {})[str(activity["run_id"])] = polyline
        lite.append(
            {
                **activity,
                "summary_polyline": None,
                "has_track": bool(polyline and len(polyline) > 20),
            }
        )
    _write_json(lite_file, lite)
    written = set()
    for year, tracks in sorted(tracks_by_year.items()):
        path = os.path.join(tracks_dir, f"tracks-{year}.json")
        _write_json(path, tracks)
        written.add(os.path.abspath(path))
    # Remove stale per-year files (and the legacy single tracks.json) so
    # deleted years do not linger in the repo or the build.
    for path in glob.glob(os.path.join(tracks_dir, "tracks-*.json")) + [
        os.path.join(tracks_dir, "tracks.json")
    ]:
        if os.path.abspath(path) not in written and os.path.exists(path):
            os.remove(path)
    return len(lite), sum(len(t) for t in tracks_by_year.values())


if __name__ == "__main__":
    lite_count, track_count = split_activities()
    print(f"split {lite_count} activities, {track_count} tracks")
