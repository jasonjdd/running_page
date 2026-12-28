import { useEffect, useMemo, useState } from 'react';
import type { Activity, SportFilter } from '../types';

// Canonical province extraction — handles all 3 location_country formats,
// only returns Chinese provinces (filters out foreign locations).
export function extractProvince(loc: string | null): string | null {
  if (!loc || loc === 'None') return null;
  // Format 1: Python dict string {'country':'中国','province':'河南省',...}
  if (loc.startsWith('{')) {
    try {
      const d = JSON.parse(
        loc.replace(/'/g, '"').replace(/None/g, 'null')
      ) as Record<string, string>;
      if (d.country === '中国' && d.province) return d.province;
    } catch {
      /* ignore */
    }
    return null;
  }
  // Format 2 & 3: search for full province names first
  const provincePatterns = [
    '北京市',
    '天津市',
    '上海市',
    '重庆市',
    '河北省',
    '山西省',
    '辽宁省',
    '吉林省',
    '黑龙江省',
    '江苏省',
    '浙江省',
    '安徽省',
    '福建省',
    '江西省',
    '山东省',
    '河南省',
    '湖北省',
    '湖南省',
    '广东省',
    '海南省',
    '四川省',
    '贵州省',
    '云南省',
    '陕西省',
    '甘肃省',
    '青海省',
    '内蒙古自治区',
    '广西壮族自治区',
    '西藏自治区',
    '宁夏回族自治区',
    '新疆维吾尔自治区',
    '香港特别行政区',
    '澳门特别行政区',
    '台湾省',
  ];
  for (const p of provincePatterns) {
    if (loc.includes(p)) return p;
  }
  // Fuzzy: short names → full names
  const fuzzy: [string, string][] = [
    ['上海', '上海市'],
    ['北京', '北京市'],
    ['天津', '天津市'],
    ['重庆', '重庆市'],
    ['江苏', '江苏省'],
    ['浙江', '浙江省'],
    ['广东', '广东省'],
    ['河南', '河南省'],
    ['四川', '四川省'],
    ['湖北', '湖北省'],
    ['湖南', '湖南省'],
    ['福建', '福建省'],
    ['安徽', '安徽省'],
    ['山东', '山东省'],
    ['河北', '河北省'],
    ['山西', '山西省'],
    ['云南', '云南省'],
    ['贵州', '贵州省'],
    ['陕西', '陕西省'],
    ['甘肃', '甘肃省'],
    ['辽宁', '辽宁省'],
    ['吉林', '吉林省'],
    ['黑龙江', '黑龙江省'],
    ['海南', '海南省'],
    ['内蒙古', '内蒙古自治区'],
    ['广西', '广西壮族自治区'],
    ['西藏', '西藏自治区'],
    ['新疆', '新疆维吾尔自治区'],
    ['宁夏', '宁夏回族自治区'],
    ['香港', '香港特别行政区'],
    ['澳门', '澳门特别行政区'],
    ['台湾', '台湾省'],
  ];
  for (const [key, val] of fuzzy) {
    if (loc.includes(key)) return val;
  }
  return null;
}

export function useFilteredActivities(
  activities: Activity[],
  filter: SportFilter,
  year: number | null
) {
  return useMemo(() => {
    let filtered = activities;
    if (filter !== 'all') {
      filtered = filtered.filter((a) => a.type === filter);
    }
    if (year) {
      filtered = filtered.filter((a) => {
        const d = new Date(a.start_date_local);
        return d.getFullYear() === year;
      });
    }
    return filtered;
  }, [activities, filter, year]);
}

export function parseMovingTime(
  time: string | number | undefined | null
): number {
  if (!time) return 0;

  if (typeof time === 'number') {
    return isNaN(time) ? 0 : time;
  }

  if (typeof time === 'string') {
    let str = time.trim();
    let extraDaysSeconds = 0;

    // Handle "1 day, 10:44:26" strings
    if (str.includes('day')) {
      const dayMatch = str.match(/(\d+)\s+day/);
      if (dayMatch) {
        extraDaysSeconds = parseInt(dayMatch[1], 10) * 86400;
      }
      str = str.split(',').pop()?.trim() || str;
    }

    // Handle epoch timestamps like "1970-01-02 10:44:26.134000"
    if (str.includes(' ')) {
      const parts = str.split(' ');
      const datePart = parts[0]; // e.g. "1970-01-02"
      str = parts[1]; // e.g. "10:44:26.134000"

      const dateComponents = datePart.split('-');
      if (dateComponents.length === 3) {
        const dayNum = parseInt(dateComponents[2], 10);
        if (!isNaN(dayNum) && dayNum > 1) {
          extraDaysSeconds += (dayNum - 1) * 86400;
        }
      }
    }

    // Strip milliseconds (.134000)
    if (str.includes('.')) {
      str = str.split('.')[0];
    }

    // Parse HH:MM:SS / MM:SS / SS
    const timeParts = str.split(':').map(Number);
    if (timeParts.some(isNaN)) return 0;

    let seconds = 0;
    if (timeParts.length === 3) {
      seconds = timeParts[0] * 3600 + timeParts[1] * 60 + timeParts[2];
    } else if (timeParts.length === 2) {
      seconds = timeParts[0] * 60 + timeParts[1];
    } else if (timeParts.length === 1) {
      seconds = timeParts[0];
    }

    return seconds + extraDaysSeconds;
  }

  return 0;
}

export function formatDistance(meters: number): string {
  return Math.round(meters / 1000).toString();
}

export function formatPace(speedMs: number): string {
  if (!speedMs) return '--';
  const totalSeconds = Math.round(1000 / speedMs);
  const min = Math.floor(totalSeconds / 60);
  const sec = totalSeconds % 60;
  return `${min}:${sec.toString().padStart(2, '0')}`;
}

export function formatDuration(timeStr: string): string {
  const secs = parseMovingTime(timeStr);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function getAvailableYears(activities: Activity[]): number[] {
  const years = new Set(
    activities.map((a) => new Date(a.start_date_local).getFullYear())
  );
  return Array.from(years).sort((a, b) => b - a);
}

// Async data loading (fetch-based, compatible with Suspense).
// Homepage loads the lite metadata file only; GPS polylines live in
// per-year tracks-YYYY.json files and are lazy-loaded by useTracksMerged
// for the year(s) actually viewed. All files are regenerated on every
// data sync (run_page/split_activities.py), so new activities show up
// on the homepage the same day and land in their year's tracks file.
import activitiesUrl from '@/static/activities-lite.json?url';

const trackFileUrls = import.meta.glob<string>('@/static/tracks-*.json', {
  query: '?url',
  import: 'default',
  eager: true,
});

const tracksUrlByYear: Record<string, string> = {};
for (const [path, url] of Object.entries(trackFileUrls)) {
  const match = path.match(/tracks-(\d{4})\.json$/);
  if (match) tracksUrlByYear[match[1]] = url;
}

let activityDataCache: Activity[] | null = null;
let activityDataError: unknown = null;
let activityDataPromise: Promise<Activity[]> | null = null;

const loadActivityData = () => {
  activityDataPromise ??= fetch(activitiesUrl)
    .then((response) => {
      if (!response.ok)
        throw new Error(`Failed to load activities: ${response.status}`);
      return response.json() as Promise<Activity[]>;
    })
    .then((data) => {
      activityDataCache = data;
      return data;
    })
    .catch((error: unknown) => {
      activityDataError = error;
      throw error;
    });
  return activityDataPromise;
};

export const getActivityData = () => {
  if (activityDataError) throw activityDataError;
  if (activityDataCache) return activityDataCache;
  throw loadActivityData();
};

// Reset the module-level cache so an ErrorBoundary can retry after a fetch failure
export function resetActivityData() {
  activityDataCache = null;
  activityDataError = null;
  activityDataPromise = null;
}

// Lazy GPS tracks (run_id -> encoded polyline), fetched per year on demand.
const tracksCacheByYear = new Map<string, Record<string, string>>();
const tracksPromiseByYear = new Map<string, Promise<Record<string, string>>>();

export const loadTracksForYear = (
  year: string
): Promise<Record<string, string>> => {
  const cached = tracksCacheByYear.get(year);
  if (cached) return Promise.resolve(cached);
  const url = tracksUrlByYear[year];
  if (!url) return Promise.resolve({});
  let promise = tracksPromiseByYear.get(year);
  if (!promise) {
    promise = fetch(url)
      .then((response) => {
        if (!response.ok)
          throw new Error(`Failed to load tracks ${year}: ${response.status}`);
        return response.json() as Promise<Record<string, string>>;
      })
      .then((data) => {
        tracksCacheByYear.set(year, data);
        return data;
      })
      .catch((error: unknown) => {
        tracksPromiseByYear.delete(year);
        throw error;
      });
    tracksPromiseByYear.set(year, promise);
  }
  return promise;
};

/** Load and merge the tracks files for the given years (all years if omitted). */
export const loadTracks = async (
  years?: string[]
): Promise<Record<string, string>> => {
  const wanted = years ?? Object.keys(tracksUrlByYear);
  const parts = await Promise.all(
    wanted.map((year) => loadTracksForYear(year).catch(() => ({})))
  );
  return Object.assign({}, ...parts);
};

export function mergeTracks(
  activities: Activity[],
  tracks: Record<string, string>
): Activity[] {
  return activities.map((activity) => {
    const polyline = tracks[String(activity.run_id)];
    return polyline && !activity.summary_polyline
      ? { ...activity, summary_polyline: polyline }
      : activity;
  });
}

function yearsOf(activities: Activity[]): string[] {
  return [
    ...new Set(
      activities
        .filter((a) => a.has_track)
        .map((a) => a.start_date_local.slice(0, 4))
    ),
  ].sort();
}

/**
 * Returns activities with summary_polyline filled in once the relevant
 * per-year tracks files arrive. `years` limits loading to those years
 * (e.g. the selected year); by default the years present in `activities`
 * are loaded. Before arrival (or on fetch failure) returns the lite
 * activities unchanged so the rest of the page keeps working.
 */
export function useTracksMerged(
  activities: Activity[],
  years?: string[]
): Activity[] {
  const wantedYears = useMemo(
    () => years ?? yearsOf(activities),
    [activities, years]
  );
  const yearsKey = wantedYears.join(',');
  const [loadedTracks, setLoadedTracks] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const missing = (yearsKey ? yearsKey.split(',') : []).filter(
      (year) => !tracksCacheByYear.has(year)
    );
    if (!missing.length) return;
    loadTracks(missing)
      .then((data) => {
        if (!cancelled) setLoadedTracks((prev) => ({ ...prev, ...data }));
      })
      .catch(() => {
        /* routes simply stay empty; metadata views are unaffected */
      });
    return () => {
      cancelled = true;
    };
  }, [yearsKey]);
  // Merge from the per-year cache directly so a year loaded by another
  // hook instance (or a changed selection) is picked up immediately.
  const tracks = useMemo(
    () =>
      Object.assign(
        {},
        ...wantedYears.map((year) => tracksCacheByYear.get(year) ?? {}),
        loadedTracks
      ),
    [wantedYears, loadedTracks]
  );
  return useMemo(() => mergeTracks(activities, tracks), [activities, tracks]);
}
