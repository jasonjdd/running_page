#!/usr/bin/env python3
"""Backfill historical weather for Run activities from Open-Meteo.

Reads src/static/activities.json, decodes the first point of each Run's
summary_polyline (WGS84, same as Open-Meteo), and writes
src/static/weather.json keyed by run_id. Incremental: run_ids already
present are skipped, so re-running only fetches new activities.

Requests are batched by 0.1-degree coordinate cell and calendar year,
so a full backfill of ~1000 activities needs only a few dozen requests.
Standard library only, so the daily sync environment needs no new deps.
"""

import json
import os
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta

PARENT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ACTIVITIES_FILE = os.path.join(PARENT, "src", "static", "activities.json")
WEATHER_FILE = os.path.join(PARENT, "src", "static", "weather.json")

ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive"
FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
HOURLY_VARS = (
    "temperature_2m,apparent_temperature,relative_humidity_2m,"
    "weather_code,wind_speed_10m,wind_direction_10m"
)

# WMO weather interpretation codes -> Chinese description
WEATHER_DESCRIPTIONS = {
    0: "晴",
    1: "多云",
    2: "多云",
    3: "阴",
    45: "雾",
    48: "雾凇",
    51: "毛毛雨",
    53: "毛毛雨",
    55: "毛毛雨",
    56: "冻毛毛雨",
    57: "冻毛毛雨",
    61: "小雨",
    63: "中雨",
    65: "大雨",
    66: "冻雨",
    67: "冻雨",
    71: "小雪",
    73: "中雪",
    75: "大雪",
    77: "雪粒",
    80: "阵雨",
    81: "阵雨",
    82: "暴雨",
    85: "阵雪",
    86: "阵雪",
    95: "雷阵雨",
    96: "雷阵雨伴冰雹",
    99: "雷阵雨伴冰雹",
}

COMPASS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"]


def compass_text(degrees):
    if degrees is None:
        return None
    return COMPASS[int((degrees % 360) / 45 + 0.5) % 8] + "风"


def decode_first_point(polyline):
    """Decode the first (lat, lng) from a Google encoded polyline."""
    values = []
    index = 0
    while len(values) < 2:
        shift = 0
        result = 0
        while True:
            byte = ord(polyline[index]) - 63
            index += 1
            result |= (byte & 0x1F) << shift
            shift += 5
            if byte < 0x20:
                break
        values.append(~(result >> 1) if result & 1 else result >> 1)
    return values[0] / 1e5, values[1] / 1e5


def fetch_hourly(lat, lng, start_date, end_date):
    """Hourly weather dict {iso_hour: {...}} for one cell and date range.

    Uses the archive API; falls back to the forecast API (which also
    serves recent past days) when archive values are still null.
    """
    params = {
        "latitude": f"{lat:.4f}",
        "longitude": f"{lng:.4f}",
        "start_date": start_date,
        "end_date": end_date,
        "hourly": HOURLY_VARS,
        "timezone": "auto",
    }
    for base_url in (ARCHIVE_URL, FORECAST_URL):
        url = base_url + "?" + urllib.parse.urlencode(params)
        for attempt in range(3):
            try:
                request = urllib.request.Request(
                    url, headers={"User-Agent": "running_page weather_sync"}
                )
                with urllib.request.urlopen(request, timeout=60) as response:
                    payload = json.load(response)
                break
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(2 * (attempt + 1))
        hourly = payload.get("hourly") or {}
        times = hourly.get("time") or []
        temps = hourly.get("temperature_2m") or []
        if not times or all(t is None for t in temps):
            continue  # archive lag for very recent days: try forecast API
        result = {}
        for i, iso_hour in enumerate(times):
            if temps[i] is None:
                continue
            result[iso_hour] = {
                "temperature": temps[i],
                "apparent_temperature": hourly["apparent_temperature"][i],
                "humidity": hourly["relative_humidity_2m"][i],
                "weather_code": hourly["weather_code"][i],
                "wind_speed": hourly["wind_speed_10m"][i],
                "wind_direction": hourly["wind_direction_10m"][i],
            }
        return result
    return {}


def nearest_hour_key(start_local):
    """Round a local start time to the nearest whole hour ISO key."""
    moment = datetime.strptime(start_local[:19], "%Y-%m-%d %H:%M:%S")
    if moment.minute >= 30:
        moment += timedelta(hours=1)
    return moment.strftime("%Y-%m-%dT%H:00")


def sync_weather(verbose=True):
    with open(ACTIVITIES_FILE, encoding="utf-8") as f:
        activities = json.load(f)
    weather = {}
    if os.path.exists(WEATHER_FILE):
        with open(WEATHER_FILE, encoding="utf-8") as f:
            weather = json.load(f)

    runs = [a for a in activities if a.get("type") == "Run"]
    no_track = [a for a in runs if not a.get("summary_polyline")]
    pending = [
        a for a in runs if a.get("summary_polyline") and str(a["run_id"]) not in weather
    ]
    if verbose:
        print(
            f"weather_sync: {len(runs)} runs, {len(weather)} already stored, "
            f"{len(pending)} pending, {len(no_track)} without track skipped"
        )
    if not pending:
        return weather

    # Group pending runs by 0.1-degree cell and year to batch requests.
    groups = defaultdict(list)
    for activity in pending:
        lat, lng = decode_first_point(activity["summary_polyline"])
        cell = (round(lat, 1), round(lng, 1))
        year = activity["start_date_local"][:4]
        groups[(cell, year)].append((activity, lat, lng))

    added = 0
    failed = 0
    for (cell, _year), items in sorted(groups.items()):
        dates = sorted(a["start_date_local"][:10] for a, _, _ in items)
        try:
            hourly = fetch_hourly(cell[0], cell[1], dates[0], dates[-1])
        except Exception as error:  # keep going; next run retries these
            print(f"weather_sync: fetch failed for {cell} {dates[0]}: {error}")
            failed += len(items)
            continue
        time.sleep(0.2)  # be polite to the free API
        for activity, _lat, _lng in items:
            key = nearest_hour_key(activity["start_date_local"])
            # Rounding 23:xx up crosses into the next day, which may be
            # outside the fetched range; fall back to the start hour.
            record = hourly.get(key)
            if record is None:
                exact = activity["start_date_local"][:13].replace(" ", "T")
                record = hourly.get(exact + ":00")
            if record is None or record["weather_code"] is None:
                failed += 1
                continue
            code = int(record["weather_code"])
            weather[str(activity["run_id"])] = {
                "weather_code": code,
                "description": WEATHER_DESCRIPTIONS.get(code, "未知"),
                "temperature": record["temperature"],
                "apparent_temperature": record["apparent_temperature"],
                "wind_speed": record["wind_speed"],
                "wind_direction": record["wind_direction"],
                "wind_direction_text": compass_text(record["wind_direction"]),
                "humidity": record["humidity"],
            }
            added += 1

    with open(WEATHER_FILE, "w", encoding="utf-8") as f:
        json.dump(weather, f, ensure_ascii=False, sort_keys=True)
        f.write("\n")
    if verbose:
        print(
            f"weather_sync: added {added}, failed {failed}, "
            f"total stored {len(weather)}"
        )
    return weather


if __name__ == "__main__":
    try:
        sync_weather()
    except Exception as error:
        print(f"weather_sync failed: {error}", file=sys.stderr)
        sys.exit(1)
