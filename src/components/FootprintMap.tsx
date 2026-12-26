import { memo, useEffect, useMemo, useRef, useState } from 'react';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import * as polyline from '@mapbox/polyline';
import type { Activity } from '../types';
import { useLocale } from '../hooks/useLocale';
import { useTheme } from '../hooks/useTheme';
import { chinaCities } from '../static/city';
import {
  MAPBOX_TOKEN,
  MAP_TILE_ACCESS_TOKEN,
  MAP_TILE_STYLE_DARK,
  MAP_TILE_STYLE_LIGHT,
  MAP_TILE_VENDOR,
} from '../themes/classic/utils/const';
import { getMapStyle } from '../themes/classic/utils/geoUtils';

const cityNames = chinaCities.map((c) => c.name);
const MUNICIPALITIES = ['北京市', '上海市', '天津市', '重庆市'];

// City is the smallest unit: districts/counties merge into their city.
export function cityForActivity(a: Activity): string | null {
  const loc = a.location_country;
  if (!loc || loc === 'None') return null;
  for (const m of MUNICIPALITIES) if (loc.includes(m)) return m;
  if (loc.includes('浦东新区')) return '上海市';
  // Prefer full names ending in 市, earliest in the address. Bare city
  // names only count in the "广州:广东省" colon format, so road names
  // like 白云山南路 never match 山南市. Provinces never match.
  let best: string | null = null;
  let bestIdx = Infinity;
  for (const name of cityNames) {
    if (!name.endsWith('市')) continue;
    const idx = loc.indexOf(name);
    if (idx >= 0 && idx < bestIdx) {
      best = name;
      bestIdx = idx;
    }
  }
  if (best) return best;
  const head = loc.split(':')[0].trim();
  const bare = cityNames.find((name) => name === `${head}市`);
  return bare ?? null;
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
  const { dark } = useTheme();
  const zh = locale === 'zh';
  const [year, setYear] = useState<string>(String(new Date().getFullYear()));
  const [selected, setSelected] = useState<number | null>(null);
  const [selectedMerged, setSelectedMerged] = useState<string | null>(null);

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
    // Segment by city changes only: consecutive runs in the same city are
    // one stay, however long the gap; returning after another city starts
    // a new segment.
    const sorted = runs
      .filter((a) => year === 'all' || a.start_date_local.startsWith(year))
      .slice()
      .sort((a, b) => a.start_date_local.localeCompare(b.start_date_local));
    type Seg = CityStat & { latSum: number; lngSum: number; n: number };
    const segs: Seg[] = [];
    for (let idx = 0; idx < sorted.length; idx++) {
      const a = sorted[idx];
      let city = cityForActivity(a);
      if (!city) {
        // Blank address: inherit when neighbours agree on one city
        // (covers treadmill runs and missing-address GPS runs at home).
        const prev = segs[segs.length - 1]?.city;
        let next: string | null = null;
        for (let j = idx + 1; j < sorted.length; j++) {
          next = cityForActivity(sorted[j]);
          if (next) break;
        }
        if (prev && prev === next) city = prev;
        else continue;
      }
      const date = a.start_date_local.slice(0, 10);
      let s = segs[segs.length - 1];
      if (!s || s.city !== city) {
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
        segs.push(s);
      }
      s.count += 1;
      s.km += a.distance / 1000;
      s.last = date;
      s.activities.push(a);
      const c = centroid(a);
      if (c) {
        s.latSum += c[0];
        s.lngSum += c[1];
        s.n += 1;
      }
    }
    return segs
      .filter((s) => s.n > 0)
      .map((s) => ({ ...s, lat: s.latSum / s.n, lng: s.lngSum / s.n }));
  }, [runs, year]);

  const merged = useMemo<CityStat[]>(() => {
    const map = new Map<string, CityStat>();
    for (const seg of cities) {
      const m = map.get(seg.city);
      if (!m) {
        map.set(seg.city, { ...seg, activities: [...seg.activities] });
      } else {
        m.lat = (m.lat * m.count + seg.lat * seg.count) / (m.count + seg.count);
        m.lng = (m.lng * m.count + seg.lng * seg.count) / (m.count + seg.count);
        m.count += seg.count;
        m.km += seg.km;
        m.last = seg.last;
        m.activities.push(...seg.activities);
      }
    }
    return [...map.values()];
  }, [cities]);
  const selectedCity =
    selectedMerged !== null
      ? (merged.find((c) => c.city === selectedMerged) ?? null)
      : selected === null
        ? null
        : (cities[selected] ?? null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const rafRef = useRef(0);
  const [mapReady, setMapReady] = useState(0);

  // Create the real tile map once; style follows the app theme.
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const style = getMapStyle(
      MAP_TILE_VENDOR,
      dark ? MAP_TILE_STYLE_DARK : MAP_TILE_STYLE_LIGHT,
      MAP_TILE_ACCESS_TOKEN
    );
    mapboxgl.accessToken = MAPBOX_TOKEN;
    const map = new mapboxgl.Map({
      container: containerRef.current,
      style,
      center: [104, 35],
      zoom: 3,
      attributionControl: { compact: true },
    });
    map.addControl(new mapboxgl.NavigationControl(), 'top-right');
    map.addControl(new mapboxgl.FullscreenControl(), 'top-right');
    mapRef.current = map;
    map.on('load', () => setMapReady((n) => n + 1));
    return () => {
      cancelAnimationFrame(rafRef.current);
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Theme change: swap basemap style, then re-run the draw effect.
  const darkRef = useRef(dark);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || darkRef.current === dark) return;
    darkRef.current = dark;
    map.setStyle(
      getMapStyle(
        MAP_TILE_VENDOR,
        dark ? MAP_TILE_STYLE_DARK : MAP_TILE_STYLE_LIGHT,
        MAP_TILE_ACCESS_TOKEN
      )
    );
    map.once('style.load', () => setMapReady((n) => n + 1));
  }, [dark]);

  // Draw route + city circles as map layers (not HTML markers, so they
  // stay glued to their coordinates at every zoom). Replays the tour
  // animation whenever the segments change.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    if (!map.isStyleLoaded()) {
      map.once('style.load', () => setMapReady((n) => n + 1));
      return;
    }
    cancelAnimationFrame(rafRef.current);
    const LAYERS = [
      'fp-label',
      'fp-count',
      'fp-circles',
      'fp-pulse',
      'fp-route',
      'fp-route-casing',
      'fp-route-base',
      'fp-tracks',
    ];
    for (const id of LAYERS) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    for (const id of ['fp-cities', 'fp-route', 'fp-route-base', 'fp-tracks']) {
      if (map.getSource(id)) map.removeSource(id);
    }
    if (!cities.length) return;

    const reduced = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;

    // Merged city circles: one per city, radius grows with run count.
    const cityFeatures = merged.map((c) => ({
      type: 'Feature' as const,
      properties: {
        city: c.city,
        count: c.count,
        radius: Math.min(32, Math.max(12, 9 + Math.sqrt(c.count) * 1.5)),
        label: `${c.city.replace(/市$/, '')} ${c.km >= 100 ? Math.round(c.km) : c.km.toFixed(1)} km`,
      },
      geometry: { type: 'Point' as const, coordinates: [c.lng, c.lat] },
    }));
    map.addSource('fp-cities', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: cityFeatures },
    });
    const cityFilter = (visible: string[]) =>
      [
        'in',
        ['get', 'city'],
        ['literal', visible],
      ] as unknown as mapboxgl.FilterSpecification;
    const addCityLayers = (visibleCities: string[]) => {
      const filter = cityFilter(visibleCities);
      map.addLayer({
        id: 'fp-pulse',
        type: 'circle',
        source: 'fp-cities',
        filter: ['==', ['get', 'city'], ''],
        paint: {
          'circle-radius': 12,
          'circle-color': 'rgba(232,89,12,0)',
          'circle-stroke-color': '#e8590c',
          'circle-stroke-width': 2,
          'circle-stroke-opacity': 0,
        },
      });
      map.addLayer({
        id: 'fp-circles',
        type: 'circle',
        source: 'fp-cities',
        filter,
        paint: {
          'circle-radius': ['get', 'radius'],
          'circle-color': 'rgba(20,80,110,0.08)',
          'circle-stroke-color': '#14506e',
          'circle-stroke-width': 2,
        },
      });
      map.addLayer({
        id: 'fp-count',
        type: 'symbol',
        source: 'fp-cities',
        filter,
        layout: {
          'text-field': ['to-string', ['get', 'count']],
          'text-font': ['Open Sans Bold'],
          'text-size': 13,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: {
          'text-color': '#14506e',
          'text-halo-color': 'rgba(255,255,255,0.9)',
          'text-halo-width': 1.2,
        },
      });
      map.addLayer({
        id: 'fp-label',
        type: 'symbol',
        source: 'fp-cities',
        filter,
        layout: {
          'text-field': ['get', 'label'],
          'text-font': ['Noto Sans CJK JP Regular'],
          'text-size': 12,
          'text-anchor': 'left',
          'text-offset': [1.6, 0],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: {
          'text-color': dark ? '#e8e8e8' : '#1a1a1a',
          'text-halo-color': dark
            ? 'rgba(0,0,0,0.85)'
            : 'rgba(255,255,255,0.9)',
          'text-halo-width': 1.4,
        },
      });
    };
    const onCityClick = (e: mapboxgl.MapMouseEvent) => {
      const feats = map.queryRenderedFeatures(e.point, {
        layers: ['fp-circles', 'fp-count', 'fp-label'].filter((id) =>
          map.getLayer(id)
        ),
      });
      const city = feats[0]?.properties?.city as string | undefined;
      if (city) {
        setSelected(null);
        setSelectedMerged(city);
      }
    };
    map.on('click', onCityClick);

    if (selectedCity) {
      const lines: [number, number][][] = [];
      const bounds = new mapboxgl.LngLatBounds();
      for (const a of selectedCity.activities) {
        if (!a.summary_polyline) continue;
        try {
          const coords = polyline.decode(a.summary_polyline);
          const step = Math.max(1, Math.ceil(coords.length / 300));
          const line: [number, number][] = [];
          coords.forEach(([lat, lng], i) => {
            if (i % step === 0 || i === coords.length - 1) {
              line.push([lng, lat]);
              bounds.extend([lng, lat]);
            }
          });
          if (line.length > 1) lines.push(line);
        } catch {
          /* skip */
        }
      }
      map.addSource('fp-tracks', {
        type: 'geojson',
        data: {
          type: 'Feature',
          properties: {},
          geometry: { type: 'MultiLineString', coordinates: lines },
        },
      });
      map.addLayer({
        id: 'fp-tracks',
        type: 'line',
        source: 'fp-tracks',
        paint: {
          'line-color': '#f97316',
          'line-opacity': 0.55,
          'line-width': 1.8,
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      addCityLayers(merged.map((c) => c.city));
      if (!bounds.isEmpty())
        map.fitBounds(bounds, { padding: 40, duration: reduced ? 0 : 800 });
      return () => {
        map.off('click', onCityClick);
      };
    }

    // Overview: arc legs between segment centres, drawn progressively.
    const centre = new Map(merged.map((c) => [c.city, c]));
    const legs: [number, number][][] = [];
    for (let i = 1; i < cities.length; i++) {
      const a = centre.get(cities[i - 1].city)!;
      const b = centre.get(cities[i].city)!;
      const [x1, y1] = [a.lng, a.lat];
      const [x2, y2] = [b.lng, b.lat];
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 + Math.hypot(x2 - x1, y2 - y1) * 0.18;
      const pts: [number, number][] = [];
      for (let t = 0; t <= 1.0001; t += 0.05) {
        pts.push([
          (1 - t) * (1 - t) * x1 + 2 * (1 - t) * t * mx + t * t * x2,
          (1 - t) * (1 - t) * y1 + 2 * (1 - t) * t * my + t * t * y2,
        ]);
      }
      legs.push(pts);
    }
    const routeData = (coords: [number, number][][]) => ({
      type: 'Feature' as const,
      properties: {},
      geometry: { type: 'MultiLineString' as const, coordinates: coords },
    });
    // Static underlay (casing + faint line) guarantees the route is
    // visible even if the animation loop is throttled.
    map.addSource('fp-route-base', {
      type: 'geojson',
      data: routeData(legs),
    });
    map.addLayer({
      id: 'fp-route-casing',
      type: 'line',
      source: 'fp-route-base',
      paint: {
        'line-color': dark ? '#000000' : '#ffffff',
        'line-opacity': 0.55,
        'line-width': 5,
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    });
    map.addLayer({
      id: 'fp-route-base',
      type: 'line',
      source: 'fp-route-base',
      paint: {
        'line-color': dark ? '#7fb3d5' : '#14506e',
        'line-opacity': 0.45,
        'line-width': 2.5,
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    });
    map.addSource('fp-route', { type: 'geojson', data: routeData(legs) });
    map.addLayer({
      id: 'fp-route',
      type: 'line',
      source: 'fp-route',
      paint: {
        'line-color': '#e8590c',
        'line-opacity': 0.95,
        'line-width': 3,
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    });
    addCityLayers(reduced ? merged.map((c) => c.city) : []);

    const bounds = new mapboxgl.LngLatBounds();
    merged.forEach((c) => bounds.extend([c.lng, c.lat]));
    if (!bounds.isEmpty())
      map.fitBounds(bounds, {
        padding: { top: 60, bottom: 60, left: 50, right: 130 },
        maxZoom: 10,
        duration: 0,
      });

    const source = map.getSource('fp-route') as mapboxgl.GeoJSONSource;
    const legMs = reduced ? 0 : 700;
    const shown: string[] = [];
    let pulseCity = '';
    let pulseStart = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const elapsed = now - start;
      const doneLegs = legMs ? Math.floor(elapsed / legMs) : legs.length;
      const partial = legMs ? (elapsed % legMs) / legMs : 1;
      const coords: [number, number][][] = legs.slice(0, doneLegs);
      if (doneLegs < legs.length && partial > 0) {
        const leg = legs[doneLegs];
        const n = Math.max(2, Math.ceil(leg.length * partial));
        coords.push(leg.slice(0, n));
      }
      source.setData(routeData(coords));
      // City circle appears when the line arrives, with a pulse ring.
      const arrived = Math.min(cities.length - 1, doneLegs);
      let changed = false;
      for (let i = 0; i <= arrived; i++) {
        const city = cities[i].city;
        if (!shown.includes(city)) {
          shown.push(city);
          changed = true;
          pulseCity = city;
          pulseStart = now;
        }
      }
      if (changed && map.getLayer('fp-circles')) {
        const filter = cityFilter([...shown]);
        for (const id of ['fp-circles', 'fp-count', 'fp-label'])
          map.setFilter(id, filter);
        map.setFilter('fp-pulse', ['==', ['get', 'city'], pulseCity]);
      }
      if (pulseCity && map.getLayer('fp-pulse')) {
        const t = Math.min(1, (now - pulseStart) / 900);
        const base =
          cityFeatures.find((f) => f.properties.city === pulseCity)?.properties
            .radius ?? 12;
        map.setPaintProperty(
          'fp-pulse',
          'circle-radius',
          base * (0.7 + 1.5 * t)
        );
        map.setPaintProperty(
          'fp-pulse',
          'circle-stroke-opacity',
          0.9 * (1 - t)
        );
        if (t >= 1) pulseCity = '';
      }
      if (doneLegs < legs.length || pulseCity)
        rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafRef.current);
      map.off('click', onCityClick);
    };
  }, [cities, merged, selectedCity, mapReady, dark]);

  return (
    <section
      aria-label={zh ? '足迹地图' : 'Footprint map'}
      className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] p-5"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">
          {zh ? '足迹地图' : 'Footprint Map'}
          <span className="ml-2 text-xs font-normal text-[var(--color-muted)]">
            {cities.length} {zh ? '段' : 'stays'} ·{' '}
            {cities.reduce((s, c) => s + c.km, 0).toFixed(0)} km
          </span>
        </h2>
        <div className="flex items-center gap-2">
          {selectedCity && (
            <button
              className="rounded-lg border border-[var(--color-border)] px-3 py-1 text-sm"
              onClick={() => {
                setSelected(null);
                setSelectedMerged(null);
              }}
            >
              {zh ? '返回全国' : 'Back'}
            </button>
          )}
          <label className="text-xs text-[var(--color-muted)]">
            {zh ? '年份' : 'Year'}
            <select
              aria-label={zh ? '足迹年份' : 'Footprint year'}
              className="ml-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-card)] px-2 py-1 text-sm text-[var(--color-text)]"
              value={year}
              onChange={(e) => {
                setYear(e.target.value);
                setSelected(null);
                setSelectedMerged(null);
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
      </div>
      {selectedCity && (
        <p className="mb-2 text-sm font-medium">
          {selectedCity.city} · {selectedCity.count}
          {zh ? '次' : ' runs'} · {selectedCity.km.toFixed(0)} km
        </p>
      )}
      <div
        ref={containerRef}
        className="w-full overflow-hidden rounded-lg"
        style={{ height: 480 }}
        role="img"
        aria-label={zh ? '城市足迹地图' : 'City footprint map'}
      />
      <div className="mt-3 flex items-center gap-2 overflow-x-auto pb-1">
        <button
          aria-pressed={selected === null}
          onClick={() => {
            setSelected(null);
            setSelectedMerged(null);
          }}
          className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium ${selected === null ? 'bg-[#14506e] text-white' : 'border border-[var(--color-border)]'}`}
        >
          {zh ? '全部' : 'All'} ({cities.length})
        </button>
        {cities.map((c, i) => (
          <button
            key={`${c.city}-${c.first}`}
            aria-pressed={selected === i}
            onClick={() => {
              setSelectedMerged(null);
              setSelected(selected === i ? null : i);
            }}
            className={`flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm hover:bg-[var(--color-bg)] ${selected === i ? 'bg-[var(--color-bg)] font-medium' : ''}`}
          >
            <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#14506e] text-[10px] font-semibold text-white">
              {i + 1}
            </span>
            {c.city.replace(/市$/, '')}
            <span className="text-[var(--color-muted)]">
              {c.km >= 100 ? Math.round(c.km) : c.km.toFixed(1)} km
            </span>
          </button>
        ))}
      </div>
    </section>
  );
});
