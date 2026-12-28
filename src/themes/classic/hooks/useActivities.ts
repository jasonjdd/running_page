import { useMemo } from 'react';
import type { Activity } from '../utils/utils';
import { locationForRun, titleForRun } from '../utils/utils';
import activitiesUrl from '@/static/activities-lite.json?url';

const trackFileUrls = import.meta.glob<string>('@/static/tracks-*.json', {
  query: '?url',
  import: 'default',
  eager: true,
});
import { COUNTRY_STANDARDIZATION } from '../static/city';

interface ProcessedActivities {
  activities: Activity[];
  years: string[];
  countries: string[];
  provinces: string[];
  cities: Record<string, number>;
  runPeriod: Record<string, number>;
  thisYear: string;
}

const standardizeCountryName = (country: string): string => {
  for (const [pattern, standardName] of COUNTRY_STANDARDIZATION) {
    if (country.includes(pattern)) {
      return standardName;
    }
  }
  return country;
};

let activityDataCache: Activity[] | null = null;
let activityDataError: unknown = null;
let activityDataPromise: Promise<Activity[]> | null = null;

// Classic theme draws routes on its homepage, so it merges every year's
// tracks file eagerly; the dashboard theme loads metadata only.
const loadActivityData = () => {
  activityDataPromise ??= Promise.all([
    fetch(activitiesUrl).then((response) => {
      if (!response.ok) {
        throw new Error(`Failed to load activities: ${response.status}`);
      }
      return response.json() as Promise<Activity[]>;
    }),
    Promise.all(
      Object.values(trackFileUrls).map((url) =>
        fetch(url)
          .then((response) =>
            response.ok
              ? (response.json() as Promise<Record<string, string>>)
              : {}
          )
          .catch(() => ({}) as Record<string, string>)
      )
    ).then((parts) => Object.assign({}, ...parts)),
  ])
    .then(([activities, tracks]) =>
      activities.map((activity) => {
        const polyline = tracks[String(activity.run_id)];
        return polyline && !activity.summary_polyline
          ? { ...activity, summary_polyline: polyline }
          : activity;
      })
    )
    .then((activityData) => {
      activityDataCache = activityData;
      return activityData;
    })
    .catch((error: unknown) => {
      activityDataError = error;
      throw error;
    });

  return activityDataPromise;
};

const getActivityData = () => {
  if (activityDataError) throw activityDataError;
  if (activityDataCache) return activityDataCache;
  throw loadActivityData();
};

const processActivities = (activityData: Activity[]): ProcessedActivities => {
  const cities: Record<string, number> = {};
  const runPeriod: Record<string, number> = {};
  const provinces: Set<string> = new Set();
  const countries: Set<string> = new Set();
  const years: Set<string> = new Set();

  activityData.forEach((run) => {
    const location = locationForRun(run);

    const periodName = titleForRun(run);
    if (periodName) {
      runPeriod[periodName] = runPeriod[periodName]
        ? runPeriod[periodName] + 1
        : 1;
    }

    const { city, province, country } = location;
    // drop only one char city
    if (city.length > 1) {
      cities[city] = cities[city] ? cities[city] + run.distance : run.distance;
    }
    if (province) provinces.add(province);
    if (country) countries.add(standardizeCountryName(country));
    const year = run.start_date_local.slice(0, 4);
    years.add(year);
  });

  const yearsArray = [...years].sort().reverse();
  const thisYear = yearsArray[0] || '';

  return {
    activities: activityData,
    years: yearsArray,
    countries: [...countries],
    provinces: [...provinces],
    cities,
    runPeriod,
    thisYear,
  };
};

let processedActivitiesCache: {
  activityData: Activity[];
  processedActivities: ProcessedActivities;
} | null = null;

const getProcessedActivities = (activityData: Activity[]) => {
  if (processedActivitiesCache?.activityData === activityData) {
    return processedActivitiesCache.processedActivities;
  }

  const processedActivities = processActivities(activityData);
  processedActivitiesCache = { activityData, processedActivities };
  return processedActivities;
};

const useActivities = () => {
  const activityData = getActivityData();
  return useMemo(() => getProcessedActivities(activityData), [activityData]);
};

export default useActivities;
