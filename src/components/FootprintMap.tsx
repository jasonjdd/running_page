import { memo, useEffect, useMemo, useState } from 'react';
import * as polyline from '@mapbox/polyline';
import type { Activity } from '../types';
import { useLocale } from '../hooks/useLocale';
import { chinaCities } from '../static/city';

type GeoFeature = {
  properties: { name: string };
  geometry: { type: string; coordinates: number[][][][] };
};

const BOUNDS = { minLng: 73, maxLng: 136, minLat: 15, maxLat: 54 };
const W = 720;
const H = 520;

function project(lng: number, lat: number): [number, number] {
  return [
    ((lng - BOUNDS.minLng) / (BOUNDS.maxLng - BOUNDS.minLng)) * W,
    H - ((lat - BOUNDS.minLat) / (BOUNDS.maxLat - BOUNDS.minLat)) * H,
  ];
}

function featureToPath(f: GeoFeature): string {
  const polys =
    f.geometry.type === 'Polygon'
      ? [f.geometry.coordinates as unknown as number[][][]]
      : f.geometry.coordinates;
  return polys
    .flatMap((poly) =>
      poly.map(
        (ring) =>
          ring
            .map(([lng, lat], i) => {
              const [x, y] = project(lng, lat);
              return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
            })
            .join(' ') + ' Z'
      )
    )
    .join(' ');
}

const cityNames = chinaCities.map((c) => c.name);
const MUNICIPALITIES = ['北京市', '上海市', '天津市', '重庆市'];

// City is the smallest unit: districts/counties merge into their city.
export function cityForActivity(a: Activity): string | null {
  const loc = a.location_country;
  if (!loc || loc === 'None') return null;
  for (const m of MUNICIPALITIES) if (loc.includes(m)) return m;
  const match = cityNames.find((name) => loc.includes(name));
  return match ?? null;
}

interface CityStat {
  city: string;
  count: number;
  km: number;
  first: string;
  last: string;
  lat: number;
  lng: number;
  activities: Activity[];
}

function centroid(a: Activity): [number, number] | null {
  if (!a.summary_polyline) return null;
  try {
    const coords = polyline.decode(a.summary_polyline);
    if (!coords.length) return null;
    const lat = coords.reduce((s, c) => s + c[0], 0) / coords.length;
    const lng = coords.reduce((s, c) => s + c[1], 0) / coords.length;
    return [lat, lng];
  } catch {
    return null;
  }
}

export const FootprintMap = memo(function FootprintMap({
  activities,
}: {
  activities: Activity[];
}) {
  const { locale } = useLocale();
  const zh = locale === 'zh';
  const [features, setFeatures] = useState<GeoFeature[]>([]);
  const [year, setYear] = useState<string>('all');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    import('../assets/china-provinces.json').then((mod) => {
      setFeatures(
        (mod.default as { features: GeoFeature[] }).features.filter((f) =>
          f.properties.name?.trim()
        )
      );
    });
  }, []);

  const runs = useMemo(
    () => activities.filter((a) => a.type === 'Run'),
    [activities]
  );
  const years = useMemo(
    () =>
      [...new Set(runs.map((a) => a.start_date_local.slice(0, 4)))]
        .sort()
        .reverse(),
    [runs]
  );

  const cities = useMemo<CityStat[]>(() => {
    const map = new Map<
      string,
      CityStat & { latSum: number; lngSum: number; n: number }
    >();
    for (const a of runs) {
      if (year !== 'all' && !a.start_date_local.startsWith(year)) continue;
      const city = cityForActivity(a);
      if (!city) continue;
      const date = a.start_date_local.slice(0, 10);
      let s = map.get(city);
      if (!s) {
        s = {
          city,
          count: 0,
          km: 0,
          first: date,
          last: date,
          lat: 0,
          lng: 0,
          latSum: 0,
          lngSum: 0,
          n: 0,
          activities: [],
        };
        map.set(city, s);
      }
      s.count += 1;
      s.km += a.distance / 1000;
      if (date < s.first) s.first = date;
      if (date > s.last) s.last = date;
      s.activities.push(a);
      const c = centroid(a);
      if (c) {
        s.latSum += c[0];
        s.lngSum += c[1];
        s.n += 1;
      }
    }
    return [...map.values()]
      .filter((s) => s.n > 0)
      .map((s) => ({ ...s, lat: s.latSum / s.n, lng: s.lngSum / s.n }))
      .sort((a, b) => a.first.localeCompare(b.first));
  }, [runs, year]);

  const selectedCity = cities.find((c) => c.city === selected) ?? null;
  const maxKm = Math.max(1, ...cities.map((c) => c.km));

  const trackPaths = useMemo(() => {
    if (!selectedCity) return [];
    const all: [number, number][][] = [];
    for (const a of selectedCity.activities) {
      if (!a.summary_polyline) continue;
      try {
        const coords = polyline.decode(a.summary_polyline);
        if (coords.length > 1) all.push(coords as [number, number][]);
      } catch {
        /* skip */
      }
    }
    const flat = all.flat();
    if (!flat.length) return [];
    const lats = flat.map((c) => c[0]);
    const lngs = flat.map((c) => c[1]);
    const minLat = Math.min(...lats),
      maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs),
      maxLng = Math.max(...lngs);
    const pad = 0.02;
    const latR = maxLat - minLat + pad * 2 || 0.01;
    const lngR = maxLng - minLng + pad * 2 || 0.01;
    const scale = Math.min(W / lngR, 360 / latR);
    const ox = (W - lngR * scale) / 2;
    const oy = (360 - latR * scale) / 2;
    return all.map((coords) =>
      coords
        .map(([lat, lng], i) => {
          const x = (lng - minLng + pad) * scale + ox;
          const y = 360 - ((lat - minLat + pad) * scale + oy);
          return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ')
    );
  }, [selectedCity]);

  return (
    <section
      aria-label={zh ? '足迹地图' : 'Footprint map'}
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">
          {zh ? '足迹地图' : 'Footprint Map'}
          <span className="ml-2 text-xs font-normal text-[var(--color-muted)]">
            {cities.length} {zh ? '个城市' : 'cities'} ·{' '}
            {cities.reduce((s, c) => s + c.km, 0).toFixed(0)} km
          </span>
        </h2>
        <label className="text-xs text-[var(--color-muted)]">
          {zh ? '年份' : 'Year'}
          <select
            aria-label={zh ? '足迹年份' : 'Footprint year'}
            className="ml-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-card)] px-2 py-1 text-sm text-[var(--color-text)]"
            value={year}
            onChange={(e) => {
              setYear(e.target.value);
              setSelected(null);
            }}
          >
            <option value="all">{zh ? '全部' : 'All'}</option>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
      </div>

      {selectedCity ? (
        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-medium">
              {selectedCity.city} · {selectedCity.count}
              {zh ? '次' : ' runs'} · {selectedCity.km.toFixed(0)} km
            </p>
            <button
              className="rounded-lg border border-[var(--color-border)] px-3 py-1 text-sm"
              onClick={() => setSelected(null)}
            >
              {zh ? '返回全国' : 'Back'}
            </button>
          </div>
          <svg
            viewBox={`0 0 ${W} 360`}
            className="w-full"
            role="img"
            aria-label={`${selectedCity.city} ${zh ? '全部轨迹' : 'all tracks'}`}
          >
            {trackPaths.map((d, i) => (
              <path
                key={i}
                d={d}
                fill="none"
                stroke="#f97316"
                strokeOpacity="0.45"
                strokeWidth="1.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          </svg>
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full"
          role="img"
          aria-label={zh ? '城市足迹连线图' : 'City footprint map'}
        >
          <defs>
            <marker
              id="fp-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill="var(--color-accent)" />
            </marker>
          </defs>
          {features.map((f) => (
            <path
              key={f.properties.name}
              d={featureToPath(f)}
              fill="var(--color-bg)"
              stroke="var(--color-border)"
              strokeWidth="0.6"
            />
          ))}
          {cities.slice(1).map((c, i) => {
            const [x1, y1] = project(cities[i].lng, cities[i].lat);
            const [x2, y2] = project(c.lng, c.lat);
            return (
              <line
                key={`line-${c.city}`}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke="var(--color-accent)"
                strokeOpacity="0.55"
                strokeWidth="1.4"
                strokeDasharray="5 4"
                markerEnd="url(#fp-arrow)"
              />
            );
          })}
          {cities.map((c) => {
            const [x, y] = project(c.lng, c.lat);
            const r = 4 + 9 * Math.sqrt(c.km / maxKm);
            return (
              <g
                key={c.city}
                className="cursor-pointer"
                onClick={() => setSelected(c.city)}
              >
                <circle
                  cx={x}
                  cy={y}
                  r={r}
                  fill="#f97316"
                  fillOpacity="0.75"
                  stroke="#fff"
                  strokeWidth="1.2"
                />
                <text
                  x={x + r + 3}
                  y={y + 4}
                  fontSize="13"
                  fill="var(--color-text)"
                >
                  {c.city.replace(/市$/, '')} {c.km.toFixed(0)}km
                </text>
              </g>
            );
          })}
        </svg>
      )}

      <ol className="mt-4 space-y-1 text-sm">
        {cities.map((c, i) => (
          <li key={c.city}>
            <button
              className={`flex w-full flex-wrap items-center gap-x-3 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--color-bg)] ${selected === c.city ? 'bg-[var(--color-bg)]' : ''}`}
              onClick={() => setSelected(selected === c.city ? null : c.city)}
            >
              <span className="w-6 text-[var(--color-muted)]">{i + 1}</span>
              <span className="font-medium">{c.city}</span>
              <span className="text-[var(--color-muted)]">
                {zh ? '首次' : 'first'} {c.first}
              </span>
              <span>
                {c.count}
                {zh ? '次' : ' runs'} · {c.km.toFixed(1)} km
              </span>
              <span className="text-[var(--color-muted)]">
                {zh ? '最近' : 'last'} {c.last}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
});
