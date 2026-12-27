#!/usr/bin/env python3
"""Backfill historical weather for all activities from Open-Meteo.

Reads src/static/activities.json and writes src/static/weather.json
keyed by run_id. Coordinates come from, in order: the first point of
the activity's summary_polyline (WGS84, same as Open-Meteo), a city
parsed from location_country, or the nearest-in-time activity that
has coordinates (indoor training has neither track nor location).
Each record carries a "source" field: track / city / nearest.
Incremental: run_ids already present are skipped.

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

# City-centre coordinates for activities without a track. Covers the
# cities present in the data; extend as new cities appear.
CITY_COORDS = {
    "北京": (39.9042, 116.4074),
    "北京市": (39.9042, 116.4074),
    "苏州": (31.2989, 120.5853),
    "苏州市": (31.2989, 120.5853),
    "保定": (38.8744, 115.4646),
    "保定市": (38.8744, 115.4646),
    "易县": (39.3547, 115.4989),
    "上海": (31.2304, 121.4737),
    "上海市": (31.2304, 121.4737),
    "天津": (39.3434, 117.3616),
    "天津市": (39.3434, 117.3616),
    "广州": (23.1291, 113.2644),
    "广州市": (23.1291, 113.2644),
    "深圳": (22.5431, 114.0579),
    "深圳市": (22.5431, 114.0579),
    "西安": (34.3416, 108.9398),
    "西安市": (34.3416, 108.9398),
    "台州": (28.6564, 121.4208),
    "台州市": (28.6564, 121.4208),
}


def city_coords(location):
    """Coordinates for a city named in a location_country string."""
    if not location:
        return None
    # Prefer the longest match so 北京市 wins over 北京, and a full
    # address ending in 北京市 still resolves.
    matches = [name for name in CITY_COORDS if name in location]
    if not matches:
        return None
    return CITY_COORDS[max(matches, key=len)]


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

    # Resolve coordinates for every activity first: track, then city,
    # then nearest-in-time activity that resolved (for indoor training).
    resolved = {}  # run_id -> (lat, lng, source)
    for activity in activities:
        if activity.get("summary_polyline"):
            try:
                lat, lng = decode_first_point(activity["summary_polyline"])
                resolved[activity["run_id"]] = (lat, lng, "track")
                continue
            except Exception:
                pass
        coords = city_coords(activity.get("location_country"))
        if coords:
            resolved[activity["run_id"]] = (coords[0], coords[1], "city")
    anchors = sorted(
        (a["start_date_local"], resolved[a["run_id"]][:2])
        for a in activities
        if a["run_id"] in resolved
    )
    if anchors:
        import bisect

        anchor_times = [t for t, _ in anchors]
        for activity in activities:
            if activity["run_id"] in resolved:
                continue
            idx = bisect.bisect_left(anchor_times, activity["start_date_local"])
            candidates = []
            if idx < len(anchors):
                candidates.append(anchors[idx])
            if idx > 0:
                candidates.append(anchors[idx - 1])
            nearest = min(
                candidates,
                key=lambda c: abs(
                    (
                        datetime.strptime(c[0][:19], "%Y-%m-%d %H:%M:%S")
                        - datetime.strptime(
                            activity["start_date_local"][:19], "%Y-%m-%d %H:%M:%S"
                        )
                    ).total_seconds()
                ),
            )
            lat, lng = nearest[1]
            resolved[activity["run_id"]] = (lat, lng, "nearest")

    # Tag pre-existing records (all were track-based runs).
    for record in weather.values():
        record.setdefault("source", "track")

    pending = [
        a
        for a in activities
        if str(a["run_id"]) not in weather and a["run_id"] in resolved
    ]
    unresolved = [a for a in activities if a["run_id"] not in resolved]
    if verbose:
        print(
            f"weather_sync: {len(activities)} activities, "
            f"{len(weather)} already stored, {len(pending)} pending, "
            f"{len(unresolved)} without coordinates"
        )
    if not pending:
        with open(WEATHER_FILE, "w", encoding="utf-8") as f:
            json.dump(weather, f, ensure_ascii=False, sort_keys=True)
            f.write("\n")
        return weather

    # Group pending activities by 0.1-degree cell and year to batch.
    groups = defaultdict(list)
    for activity in pending:
        lat, lng, _source = resolved[activity["run_id"]]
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
                "source": resolved[activity["run_id"]][2],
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
