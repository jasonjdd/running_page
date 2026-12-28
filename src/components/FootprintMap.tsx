import { memo, useEffect, useMemo, useRef, useState } from 'react';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import * as polyline from '@mapbox/polyline';
import type { Activity } from '../types';
import { useLocale } from '../hooks/useLocale';
import { useTracksMerged } from '../hooks/useActivities';
import { useTheme } from '../hooks/useTheme';
import cityCenters from '../static/city-centers.json';
import {
  MAPBOX_TOKEN,
  MAP_TILE_ACCESS_TOKEN,
  MAP_TILE_STYLE_DARK,
  MAP_TILE_STYLE_LIGHT,
  MAP_TILE_VENDOR,
} from '../themes/classic/utils/const';
import { getMapStyle } from '../themes/classic/utils/geoUtils';

// City is the smallest unit: districts/counties merge into their city.
// Classification is by actual GPS coordinates only — the activity name /
// location label never decides the city (Garmin once labelled a Beijing
// run as 广州, which put a 广州 circle on Beijing). The track centroid is
// matched to the nearest prefecture-level city centre; validated against
// point-in-polygon city boundaries for all 1151 tracked activities
// (1151/1151 agree, 2026-12-28 full scan). Activities without a track
// return null and fall back to neighbour inheritance in the caller.
const CENTERS = cityCenters.cities as [string, number, number][];

export function cityForCoordinates(lat: number, lng: number): string {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let best = CENTERS[0][0];
  let bestDist = Infinity;
  for (const [name, clng, clat] of CENTERS) {
    const dx = (lng - clng) * cosLat;
    const dy = lat - clat;
    const d = dx * dx + dy * dy;
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return best;
}

export function cityForActivity(a: Activity): string | null {
  const c = centroid(a);
  if (!c) return null;
  return cityForCoordinates(c[0], c[1]);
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
  activities: liteActivities,
}: {
  activities: Activity[];
}) {
  const { locale } = useLocale();
  const { dark } = useTheme();
  const zh = locale === 'zh';
  const [year, setYear] = useState<string>(String(new Date().getFullYear()));
  // Only fetch the selected year's tracks file ('all' loads every year).
  const trackYears = useMemo(
    () => (year === 'all' ? undefined : [year]),
    [year]
  );
  const activities = useTracksMerged(liteActivities, trackYears);
  const [selected, setSelected] = useState<number | null>(null);
  const [selectedMerged, setSelectedMerged] = useState<string | null>(null);
  const [currentSeg, setCurrentSeg] = useState(0);
  const stripRef = useRef<HTMLDivElement>(null);
  const currentSegRef = useRef(0);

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
  useEffect(() => {
    const strip = stripRef.current;
    const el = strip?.querySelector<HTMLElement>(`[data-seg="${currentSeg}"]`);
    if (strip && el) {
      strip.scrollTo({
        left: el.offsetLeft - strip.clientWidth / 2 + el.clientWidth / 2,
        behavior: 'smooth',
      });
    }
  }, [currentSeg]);
  const selectedCity =
    selectedMerged !== null
      ? (merged.find((c) => c.city === selectedMerged) ?? null)
      : selected === null
        ? null
        : (cities[selected] ?? null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const rafRef = useRef(0);
  const animGenRef = useRef(0);
  // Segments array whose tour is already shown finished: returning from
  // a city view restores the completed route directly, no replay.
  const finishedForRef = useRef<CityStat[] | null>(null);
  const overviewZoomRef = useRef<number | null>(null);
  const selectedRef = useRef(false);
  selectedRef.current = selectedCity !== null;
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
    // Manually zooming back out to the overview panorama exits the city
    // track view, so the route lines come back instead of staying gone.
    map.on('zoomend', () => {
      const oz = overviewZoomRef.current;
      if (selectedRef.current && oz !== null && map.getZoom() <= oz + 0.75) {
        setSelected(null);
        setSelectedMerged(null);
      }
    });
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
  // animation whenever the segments change; switching year/selection
  // cancels the running animation immediately via cleanup + generation
  // token, so no stale frames can draw the old route.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const gen = ++animGenRef.current;
    if (!map.isStyleLoaded()) {
      const onStyle = () => setMapReady((n) => n + 1);
      map.once('style.load', onStyle);
      return () => {
        animGenRef.current += 1;
        map.off('style.load', onStyle);
      };
    }
    cancelAnimationFrame(rafRef.current);
    const LAYERS = [
      'fp-traveler-num',
      'fp-traveler',
      'fp-label',
      'fp-count',
      'fp-circles',
      'fp-pulse',
      'fp-route',
      'fp-route-casing',
      'fp-tracks',
    ];
    for (const id of LAYERS) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    for (const id of ['fp-anim', 'fp-tracks']) {
      if (map.getSource(id)) map.removeSource(id);
    }
    if (!cities.length) return;

    const reduced = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;
    const radiusFor = (count: number) =>
      Math.min(19, Math.max(10, 9.5 + Math.sqrt(count) * 0.6));
    type Cum = {
      city: string;
      count: number;
      km: number;
      lat: number;
      lng: number;
    };
    const featureOf = (c: Cum, scale = 1) => ({
      type: 'Feature' as const,
      properties: {
        kind: 'city',
        city: c.city,
        count: c.count,
        radius: radiusFor(c.count) * scale,
        label: `${c.city.replace(/市$/, '')} ${c.km >= 100 ? Math.round(c.km) : c.km.toFixed(1)} km`,
      },
      geometry: { type: 'Point' as const, coordinates: [c.lng, c.lat] },
    });
    const emptyFC = {
      type: 'FeatureCollection' as const,
      features: [] as never[],
    };

    // ONE GeoJSON source for route + traveller + pulse + city circles.
    // Separate sources are tiled asynchronously by Mapbox workers and
    // render at different animation instants (line ahead of the dot,
    // circles seconds behind); a single source updates atomically, so
    // every rendered frame is one consistent tick.
    map.addSource('fp-anim', { type: 'geojson', data: emptyFC });

    // White rounded-rect image stretched behind the label text
    // (icon-text-fit) to give city labels the original author's
    // pill look without HTML markers.
    if (!map.hasImage('fp-pill')) {
      const c = document.createElement('canvas');
      c.width = 32;
      c.height = 28;
      const g = c.getContext('2d')!;
      g.fillStyle = dark ? 'rgba(24,32,40,0.92)' : 'rgba(255,255,255,0.94)';
      g.strokeStyle = dark ? 'rgba(255,255,255,0.25)' : 'rgba(20,80,110,0.25)';
      g.beginPath();
      g.roundRect(1, 1, 30, 26, 13);
      g.fill();
      g.stroke();
      map.addImage('fp-pill', g.getImageData(0, 0, 32, 28), {
        pixelRatio: 2,
        stretchX: [[12, 20]],
        stretchY: [[10, 18]],
        content: [12, 8, 20, 20],
      });
    }
    const addAnimLayers = () => {
      map.addLayer({
        id: 'fp-route-casing',
        type: 'line',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'route'],
        paint: {
          'line-color': dark ? '#000000' : '#ffffff',
          'line-opacity': 0.35,
          'line-width': 3.6,
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'fp-route',
        type: 'line',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'route'],
        paint: {
          'line-color': dark ? '#7fb3d5' : '#1d5c85',
          'line-opacity': 0.92,
          'line-width': 1.8,
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      map.addLayer({
        id: 'fp-pulse',
        type: 'circle',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'pulse'],
        paint: {
          'circle-radius': ['get', 'radius'],
          'circle-color': 'rgba(29,92,133,0)',
          'circle-stroke-color': dark ? '#7fb3d5' : '#1d5c85',
          'circle-stroke-width': 1.6,
          'circle-stroke-opacity': ['get', 'opacity'],
        },
      });
      map.addLayer({
        id: 'fp-circles',
        type: 'circle',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'city'],
        paint: {
          'circle-radius': ['get', 'radius'],
          'circle-color': dark ? '#2e7dab' : '#14506e',
          'circle-opacity': 0.95,
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1.6,
          'circle-stroke-opacity': 0.95,
        },
      });
      map.addLayer({
        id: 'fp-count',
        type: 'symbol',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'city'],
        layout: {
          'text-field': ['to-string', ['get', 'count']],
          'text-font': ['Open Sans Bold'],
          'text-size': 11,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': 'rgba(20,80,110,0.6)',
          'text-halo-width': 0.6,
        },
      });
      map.addLayer({
        id: 'fp-label',
        type: 'symbol',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'city'],
        layout: {
          'text-field': ['get', 'label'],
          'text-font': ['Noto Sans CJK JP Regular'],
          'text-size': 11.5,
          'text-anchor': 'left',
          'text-offset': [1.35, 0],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
          'icon-image': 'fp-pill',
          'icon-text-fit': 'both',
          'icon-text-fit-padding': [1, 5, 1, 5],
          'icon-anchor': 'left',
          'icon-offset': [13, 0],
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
        },
        paint: {
          'text-color': dark ? '#e8e8e8' : '#17384d',
        },
      });
      map.addLayer({
        id: 'fp-traveler',
        type: 'circle',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'traveler'],
        paint: {
          'circle-radius': ['get', 'radius'],
          'circle-color': dark ? '#7fb3d5' : '#1d5c85',
          'circle-opacity': ['get', 'opacity'],
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 1.5,
          'circle-stroke-opacity': ['get', 'opacity'],
        },
      });
      map.addLayer({
        id: 'fp-traveler-num',
        type: 'symbol',
        source: 'fp-anim',
        filter: ['==', ['get', 'kind'], 'traveler'],
        layout: {
          'text-field': ['to-string', ['get', 'seq']],
          'text-font': ['Open Sans Bold'],
          'text-size': 9,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': '#ffffff' },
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
    const cleanup = () => {
      animGenRef.current += 1;
      cancelAnimationFrame(rafRef.current);
      map.off('click', onCityClick);
    };
    const animSource = map.getSource('fp-anim') as mapboxgl.GeoJSONSource;
    type PointMark = {
      coord: [number, number];
      radius: number;
      opacity: number;
      seq?: number;
    } | null;
    const setAnim = (state: {
      coords?: [number, number][][];
      traveler?: PointMark;
      pulse?: PointMark;
      cities?: Cum[];
      scaleCity?: string;
      scale?: number;
    }) => {
      const features: object[] = [];
      if (state.coords?.length) {
        features.push({
          type: 'Feature',
          properties: { kind: 'route' },
          geometry: { type: 'MultiLineString', coordinates: state.coords },
        });
      }
      for (const [kind, mark] of [
        ['pulse', state.pulse],
        ['traveler', state.traveler],
      ] as const) {
        if (mark) {
          features.push({
            type: 'Feature',
            properties: {
              kind,
              radius: mark.radius,
              opacity: mark.opacity,
              seq: mark.seq ?? 0,
            },
            geometry: { type: 'Point', coordinates: mark.coord },
          });
        }
      }
      for (const c of state.cities ?? []) {
        features.push(
          featureOf(c, c.city === state.scaleCity ? (state.scale ?? 1) : 1)
        );
      }
      animSource.setData({
        type: 'FeatureCollection',
        features,
      } as Parameters<mapboxgl.GeoJSONSource['setData']>[0]);
    };
    const setCities = (list: Cum[], scaleCity = '', scale = 1) =>
      setAnim({ cities: list, scaleCity, scale });

    if (selectedCity) {
      finishedForRef.current = cities;
      const ob = new mapboxgl.LngLatBounds();
      merged.forEach((c) => ob.extend([c.lng, c.lat]));
      if (!ob.isEmpty()) {
        const cam = map.cameraForBounds(ob, {
          padding: { top: 60, bottom: 60, left: 50, right: 130 },
          maxZoom: 10,
        });
        if (cam?.zoom != null) overviewZoomRef.current = cam.zoom;
      }
      const lines: [number, number][][] = [];
      const bounds = new mapboxgl.LngLatBounds();
      for (const a of selectedCity.activities) {
        if (!a.summary_polyline) continue;
        try {
          const coords = polyline.decode(a.summary_polyline);
          const step = Math.max(1, Math.ceil(coords.length / 300));
          const line: [number, number][] = [];
          coords.forEach(([lat, lng], i) => {
            // Bounds from every decoded point, so the fitted centre is
            // the real centre of the track extent, not the city circle's
            // weighted centroid (which sits where runs are densest).
            bounds.extend([lng, lat]);
            if (i % step === 0 || i === coords.length - 1) {
              line.push([lng, lat]);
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
          'line-color': dark ? '#7fb3d5' : '#1d5c85',
          'line-opacity': 0.55,
          'line-width': 1.8,
        },
        layout: { 'line-cap': 'round', 'line-join': 'round' },
      });
      addAnimLayers();
      setCities(merged);
      if (!bounds.isEmpty()) {
        // Centre explicitly on the track bounds centre. fitBounds alone
        // can leave the view feeling centred on the city circle when
        // tracks are dense around it and sparse at the edges.
        map.resize();
        const padding = { top: 48, bottom: 48, left: 48, right: 64 };
        const cam = map.cameraForBounds(bounds, { padding, maxZoom: 14 });
        if (cam?.zoom != null) {
          map.easeTo({
            center: bounds.getCenter(),
            zoom: cam.zoom,
            // Overview fitBounds leaves asymmetric map padding behind
            // (right: 130 for labels); without clearing it the track
            // centre renders offset from the visible centre.
            padding: { top: 0, bottom: 0, left: 0, right: 0 },
            duration: reduced ? 0 : 800,
          });
        } else {
          map.fitBounds(bounds, { padding, duration: reduced ? 0 : 800 });
        }
      }
      return cleanup;
    }

    // Overview tour: ONE route line, drawn progressively leg by leg.
    // The casing shares the same source, so it only ever underlays the
    // part already drawn — the full route is never pre-displayed.
    const centre = new Map(merged.map((c) => [c.city, c]));
    interface Leg {
      pts: [number, number][];
      at: (t: number) => [number, number];
      dest: string;
      revisit: boolean;
      countBefore: number;
      countAfter: number;
      tEdge: number;
      // Per-leg timing, filled in after the overview fit: the head
      // advances at one constant visual speed, so duration is
      // proportional to the leg's on-screen length.
      distPx: number;
      drawMs: number;
      fuseMs: number;
      startMs: number;
      // Cumulative on-screen length at each sampled point, and the
      // distance fraction where the head touches the circle edge.
      // The bezier parameter is not arc-length uniform, so the head
      // is placed by distance, not by parameter.
      cumPx: number[];
      edgeFrac: number;
    }
    const legs: Leg[] = [];
    const seen = new Set<string>([cities[0].city]);
    const cumCount = new Map<string, number>([
      [cities[0].city, cities[0].count],
    ]);
    for (let i = 1; i < cities.length; i++) {
      const a = centre.get(cities[i - 1].city)!;
      const b = centre.get(cities[i].city)!;
      const [x1, y1] = [a.lng, a.lat];
      const [x2, y2] = [b.lng, b.lat];
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 + Math.hypot(x2 - x1, y2 - y1) * 0.18;
      const at = (t: number): [number, number] => [
        (1 - t) * (1 - t) * x1 + 2 * (1 - t) * t * mx + t * t * x2,
        (1 - t) * (1 - t) * y1 + 2 * (1 - t) * t * my + t * t * y2,
      ];
      const pts: [number, number][] = [];
      for (let t = 0; t <= 1.0001; t += 0.04) pts.push(at(Math.min(1, t)));
      const dest = cities[i].city;
      const before = cumCount.get(dest) ?? 0;
      legs.push({
        pts,
        at,
        dest,
        revisit: seen.has(dest),
        countBefore: before,
        countAfter: before + cities[i].count,
        tEdge: 1,
        distPx: 0,
        drawMs: 0,
        fuseMs: 0,
        startMs: 0,
        cumPx: [],
        edgeFrac: 1,
      });
      seen.add(dest);
      cumCount.set(dest, before + cities[i].count);
    }
    addAnimLayers();

    const bounds = new mapboxgl.LngLatBounds();
    merged.forEach((c) => bounds.extend([c.lng, c.lat]));
    if (!bounds.isEmpty()) {
      map.fitBounds(bounds, {
        padding: { top: 60, bottom: 60, left: 50, right: 130 },
        maxZoom: 10,
        duration: 0,
      });
      overviewZoomRef.current = map.getZoom();
    }
    const overviewCenter = map.getCenter();
    const overviewZoom = map.getZoom();
    const returnToOverview = (animate = true) => {
      map.easeTo({
        center: overviewCenter,
        zoom: overviewZoom,
        padding: { top: 0, bottom: 0, left: 0, right: 0 },
        duration: animate && !reduced ? 700 : 0,
      });
    };
    // Gentle camera follow: centre drifts a fraction of the way
    // toward the line head and zoom breathes slightly, so the tour
    // feels alive without losing the global route. Programmatic
    // jumpTo carries no originalEvent, so it never self-interrupts.
    const followCamera = (head: [number, number], push = 0) => {
      const cur = map.getCenter();
      const targetLng =
        overviewCenter.lng + (head[0] - overviewCenter.lng) * 0.22;
      const targetLat =
        overviewCenter.lat + (head[1] - overviewCenter.lat) * 0.22;
      map.jumpTo({
        center: [
          cur.lng + (targetLng - cur.lng) * 0.06,
          cur.lat + (targetLat - cur.lat) * 0.06,
        ],
        zoom:
          map.getZoom() + (overviewZoom + 0.28 + push - map.getZoom()) * 0.04,
      });
    };
    // tEdge is where the line head first touches the destination
    // circle's edge. For revisits the drawn line stops there and the
    // traveller ball rolls in and fuses; for first visits the circle
    // pops in at that same moment instead of waiting for the head to
    // reach the city centre, which read as a lag on short legs.
    for (const leg of legs) {
      const dest = centre.get(leg.dest)!;
      const cPx = map.project([dest.lng, dest.lat]);
      const touch =
        radiusFor(leg.revisit ? leg.countBefore : leg.countAfter) + 7;
      leg.tEdge = 1;
      for (let t = leg.revisit ? 0.55 : 0.1; t <= 1; t += 0.01) {
        const p = map.project(leg.at(t));
        if (Math.hypot(p.x - cPx.x, p.y - cPx.y) <= touch) {
          leg.tEdge = t;
          break;
        }
      }
    }

    if (reduced || !legs.length || finishedForRef.current === cities) {
      currentSegRef.current = cities.length - 1;
      setCurrentSeg(cities.length - 1);
      setAnim({ coords: legs.map((l) => l.pts), cities: merged });
      finishedForRef.current = cities;
      return cleanup;
    }

    // Cumulative per-city totals as the tour arrives: the number inside
    // a circle is the running total, updated when a revisit fuses.
    const cum = new Map<string, Cum>();
    const order: string[] = [];
    const arrive = (seg: CityStat) => {
      const m = centre.get(seg.city)!;
      const prev = cum.get(seg.city);
      if (prev) {
        prev.count += seg.count;
        prev.km += seg.km;
      } else {
        cum.set(seg.city, {
          city: seg.city,
          count: seg.count,
          km: seg.km,
          lat: m.lat,
          lng: m.lng,
        });
        order.push(seg.city);
      }
    };
    arrive(cities[0]);

    // Constant visual speed: the head advances at the same on-screen
    // pace on every leg, so each leg's duration is proportional to
    // its projected length — short hops no longer crawl and long
    // hauls no longer fly. Total duration is whatever that adds up
    // to; watching the tour is the point. Arrival pauses are short
    // and identical so they never break the flow.
    const SPEED_PX_PER_SEC = 230;
    const ARRIVE_PAUSE_MS = 170;
    const initialMs = 260;
    let cursorMs = initialMs;
    for (const leg of legs) {
      const cumPx = [0];
      let prev = map.project(leg.pts[0]);
      for (const pt of leg.pts.slice(1)) {
        const p = map.project(pt);
        cumPx.push(
          cumPx[cumPx.length - 1] + Math.hypot(p.x - prev.x, p.y - prev.y)
        );
        prev = p;
      }
      leg.cumPx = cumPx;
      leg.distPx = cumPx[cumPx.length - 1];
      // Distance fraction at the circle edge (tEdge is a bezier
      // parameter; convert through the sampled cumulative lengths).
      const edgeIdx = Math.min(
        leg.pts.length - 1,
        Math.round(leg.tEdge * (leg.pts.length - 1))
      );
      leg.edgeFrac = leg.distPx ? cumPx[edgeIdx] / leg.distPx : 1;
      // Revisits draw only to the circle edge; the remaining roll-in
      // is part of the fuse phase at the same speed.
      const drawFrac = leg.revisit ? leg.edgeFrac : 1;
      leg.drawMs = Math.max(
        120,
        ((leg.distPx * drawFrac) / SPEED_PX_PER_SEC) * 1000
      );
      leg.fuseMs = leg.revisit
        ? ((leg.distPx * (1 - leg.edgeFrac)) / SPEED_PX_PER_SEC) * 1000 + 120
        : ARRIVE_PAUSE_MS;
      leg.startMs = cursorMs;
      cursorMs += leg.drawMs + leg.fuseMs;
    }
    // Head position at a distance fraction along a leg.
    const headAt = (leg: Leg, frac: number): [number, number] => {
      const target = Math.min(1, Math.max(0, frac)) * leg.distPx;
      let i = 1;
      while (i < leg.cumPx.length - 1 && leg.cumPx[i] < target) i++;
      const segLen = leg.cumPx[i] - leg.cumPx[i - 1] || 1;
      const f = (target - leg.cumPx[i - 1]) / segLen;
      const [x1, y1] = leg.pts[i - 1];
      const [x2, y2] = leg.pts[i];
      return [x1 + (x2 - x1) * f, y1 + (y2 - y1) * f];
    };
    const totalMs = cursorMs;
    const arrivedFlag = new Array<boolean>(legs.length).fill(false);
    const countedFlag = new Array<boolean>(legs.length).fill(false);
    const easeOut = (t: number) => 1 - (1 - t) * (1 - t);
    const start = performance.now();

    // User map interaction interrupts the tour and shows everything
    // at once. Only events carrying an originalEvent are user-driven
    // (programmatic fitBounds/easeTo must not self-interrupt).
    let interrupted = false;
    const interrupt = (e: { originalEvent?: unknown }) => {
      if (interrupted || !e.originalEvent) return;
      interrupted = true;
      cancelAnimationFrame(rafRef.current);
      setAnim({ coords: legs.map((l) => l.pts), cities: merged });
      finishedForRef.current = cities;
      currentSegRef.current = cities.length - 1;
      setCurrentSeg(cities.length - 1);
      returnToOverview();
    };
    const INTERRUPT_EVENTS = [
      'dragstart',
      'zoomstart',
      'wheel',
      'dblclick',
      'rotatestart',
      'pitchstart',
    ] as const;
    for (const ev of INTERRUPT_EVENTS) map.on(ev, interrupt);

    let lastDraw = 0;
    const tick = (now: number) => {
      if (interrupted || gen !== animGenRef.current) return; // stop dead
      const elapsed = now - start;
      // Cap source updates at ~30fps: flooding the GeoJSON worker at
      // 60fps makes rendered frames lag the clock unevenly.
      if (elapsed < totalMs && now - lastDraw < 33) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      lastDraw = now;
      // Process every transition up to now (frame drops included).
      for (let i = 0; i < legs.length; i++) {
        const legI = legs[i];
        if (
          !arrivedFlag[i] &&
          elapsed >=
            legI.startMs +
              legI.drawMs * (legI.revisit ? 1 : Math.min(legI.edgeFrac, 0.92))
        ) {
          arrivedFlag[i] = true;
          if (!legI.revisit) arrive(cities[i + 1]);
        }
        if (
          !countedFlag[i] &&
          elapsed >= legI.startMs + legI.drawMs + legI.fuseMs / 2
        ) {
          countedFlag[i] = true;
          if (legI.revisit) arrive(cities[i + 1]);
        }
      }
      const shown = order.map((city) => cum.get(city)!);

      if (elapsed < initialMs) {
        const t = elapsed / initialMs;
        const c0 = shown[0];
        setAnim({
          cities: shown,
          scaleCity: c0.city,
          scale: 1 + 0.18 * Math.sin((Math.PI / 2) * t),
          pulse: {
            coord: [c0.lng, c0.lat],
            radius: radiusFor(c0.count) * (0.7 + 1.6 * t),
            opacity: 0.9 * (1 - t),
          },
        });
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      let idx = legs.length - 1;
      for (let i = 0; i < legs.length; i++) {
        if (elapsed < legs[i].startMs + legs[i].drawMs + legs[i].fuseMs) {
          idx = i;
          break;
        }
      }
      const leg = legs[idx];
      if (currentSegRef.current !== idx + 1) {
        currentSegRef.current = idx + 1;
        setCurrentSeg(idx + 1);
      }
      const legElapsed = elapsed - leg.startMs;
      const dest = centre.get(leg.dest)!;
      const coords: [number, number][][] = legs.slice(0, idx).map((l) => l.pts);
      const partial = (frac: number) => {
        const target = frac * leg.distPx;
        const done = leg.pts.filter((_, i) => leg.cumPx[i] < target);
        return [...done, headAt(leg, frac)];
      };

      if (legElapsed < leg.drawMs) {
        // Drawing: line head and traveller ball are the same point in
        // the same atomic update; the line can never run ahead. The
        // head advances by distance at the constant visual speed.
        const t = legElapsed / leg.drawMs;
        const headFrac = (leg.revisit ? leg.edgeFrac : 1) * t;
        followCamera(headAt(leg, headFrac));
        coords.push(partial(headFrac));
        if (!leg.revisit && arrivedFlag[idx]) {
          // Head touched the circle edge: circle + count + label are
          // already shown in this same frame, growing with the pulse
          // while the line completes to the centre.
          const p = Math.min(
            1,
            (headFrac - leg.edgeFrac) / Math.max(0.01, 1 - leg.edgeFrac)
          );
          const r = radiusFor(leg.countAfter);
          setAnim({
            coords,
            traveler: {
              coord: headAt(leg, headFrac),
              radius: 8.5,
              opacity: 0.95,
              seq: idx + 2,
            },
            pulse: {
              coord: [dest.lng, dest.lat],
              radius: r * (0.7 + 1.6 * p),
              opacity: 0.9 * (1 - p),
            },
            cities: shown,
            scaleCity: leg.dest,
            scale: 1 + 0.18 * Math.sin((Math.PI / 2) * p),
          });
        } else {
          setAnim({
            coords,
            traveler: {
              coord: headAt(leg, headFrac),
              radius: 8.5,
              opacity: 0.95,
              seq: idx + 2,
            },
            cities: shown,
          });
        }
      } else if (elapsed < totalMs) {
        // Arrival: fuse with the existing circle (revisit) or pop in
        // with a pulse ring (first visit).
        const t = Math.min(1, (legElapsed - leg.drawMs) / leg.fuseMs);
        followCamera([dest.lng, dest.lat], 0.18 * Math.sin(Math.PI * t));
        if (leg.revisit) {
          // Roll-in continues at the same visual speed (linear in
          // distance); only the ball growth/pulse ease.
          const headFrac = leg.edgeFrac + (1 - leg.edgeFrac) * t;
          coords.push(partial(headFrac));
          const rAfter = radiusFor(leg.countAfter);
          setAnim({
            coords,
            traveler: {
              coord: headAt(leg, headFrac),
              radius: 7 + (rAfter - 7) * easeOut(t),
              opacity: 0.9 * (1 - t),
            },
            pulse: {
              coord: [dest.lng, dest.lat],
              radius: rAfter * (0.8 + 1.3 * t),
              opacity: 0.7 * (1 - t),
            },
            cities: shown,
            scaleCity: leg.dest,
            scale: 1 + 0.3 * Math.sin(Math.PI * t),
          });
        } else {
          coords.push(leg.pts);
          const r = radiusFor(leg.countAfter);
          setAnim({
            coords,
            traveler: {
              coord: [dest.lng, dest.lat],
              radius: 7 * (1 - t),
              opacity: 0.9 * (1 - t),
            },
            pulse: {
              coord: [dest.lng, dest.lat],
              radius: r * (0.7 + 1.6 * t),
              opacity: 0.9 * (1 - t),
            },
            cities: shown,
            scaleCity: leg.dest,
            scale: 1.18 - 0.18 * easeOut(t),
          });
        }
      } else {
        // Finished: full route, final totals, no traveller/pulse.
        setAnim({ coords: legs.map((l) => l.pts), cities: merged });
        finishedForRef.current = cities;
        currentSegRef.current = cities.length - 1;
        setCurrentSeg(cities.length - 1);
        returnToOverview();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      for (const ev of INTERRUPT_EVENTS) map.off(ev, interrupt);
      cleanup();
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
      <div
        ref={stripRef}
        className="mt-3 flex items-center gap-2 overflow-x-auto pb-1"
      >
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
            data-seg={i}
            aria-pressed={selected === i}
            aria-current={currentSeg === i ? 'true' : undefined}
            onClick={() => {
              setSelectedMerged(null);
              setSelected(selected === i ? null : i);
            }}
            className={`flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm hover:bg-[var(--color-bg)] ${currentSeg === i && selected === null ? 'bg-[#14506e] font-medium text-white' : selected === i ? 'bg-[var(--color-bg)] font-medium' : ''}`}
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
