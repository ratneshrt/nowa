// Turns what I type after /loc into a place on the map.
//
// Names go to OpenStreetMap's Nominatim, which ranks places by importance and
// knows alternate and old names: "banaras", "benares" and "kashi" all land on
// Varanasi, "bombay" on Mumbai. "paris, texas" narrows it down. Open-Meteo then
// gives the timezone for those coordinates. A shared Telegram location skips
// the search and is reverse geocoded instead.

export type Place = { place: string; lat: number; lon: number; timezone: string }

type NomResult = {
  name: string
  lat: string
  lon: string
  address?: Record<string, string>
}

// Nominatim's usage policy asks for an identifying User-Agent and at most one
// request a second, which a personal bot never comes close to.
const UA = { "User-Agent": "ratne.sh-now-bot (+https://www.ratne.sh)" }

// City level only: two decimals is about a kilometre.
const round = (n: number) => Math.round(n * 100) / 100

function describe(name: string, a: Record<string, string> = {}): string {
  return [name, a.state && a.state !== name ? a.state : null, a.country].filter(Boolean).join(", ")
}

async function timezoneAt(lat: number, lon: number): Promise<string> {
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&timezone=auto&forecast_days=1`, { headers: UA })
  const tz = res.ok ? ((await res.json()) as { timezone?: string }).timezone : undefined
  if (!tz) throw new Error("could not work out the timezone")
  return tz
}

// Best match first, then up to two different alternatives.
export async function searchPlace(query: string): Promise<Place[]> {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=en&featureType=settlement&addressdetails=1&q=${encodeURIComponent(query)}`
  const res = await fetch(url, { headers: UA })
  if (!res.ok) throw new Error(`geocoder ${res.status}`)
  const seen = new Set<string>()
  const hits = ((await res.json()) as NomResult[]).filter((r) => {
    const key = describe(r.name, r.address)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 3)
  return Promise.all(hits.map(async (r) => {
    const lat = round(parseFloat(r.lat)), lon = round(parseFloat(r.lon))
    return { place: describe(r.name, r.address), lat, lon, timezone: await timezoneAt(lat, lon) }
  }))
}

export async function placeFromCoords(lat: number, lon: number): Promise<Place> {
  const [nameRes, timezone] = await Promise.all([
    fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=en&lat=${lat}&lon=${lon}`, { headers: UA }),
    timezoneAt(lat, lon),
  ])
  let place = `${round(lat)}, ${round(lon)}`
  if (nameRes.ok) {
    const a = ((await nameRes.json()) as { address?: Record<string, string> }).address ?? {}
    const city = a.city ?? a.town ?? a.village ?? a.county ?? a.state_district
    if (city) place = describe(city, a)
  }
  return { place, lat: round(lat), lon: round(lon), timezone }
}

// What the site should call the place when I didn't type a name (shared pin).
export function shortName(place: string): string {
  return place.split(",")[0].trim().toLowerCase()
}
