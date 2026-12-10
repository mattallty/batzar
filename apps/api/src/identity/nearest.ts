import type { Region } from "../regions.ts";

/**
 * The location Cloudflare gives of a request, of which only these fields are read: its continent,
 * such as `EU` or `NA`, and its longitude, as text.
 */
export interface RequestLocation {
  readonly continent: string;
  readonly longitude: string;
}

/**
 * The Region nearest to where a request comes from, for an Agent that names none. Europe and
 * Africa are nearer the EU; the Americas and Oceania nearer the US. Asia is split at 75° east,
 * roughly the longitude beyond which the US West coast is nearer than Europe. With no location,
 * the EU is chosen, whose residency promise is the stricter one for its residents. Only an open
 * Region is chosen: where the nearest is not open, the first open one is.
 */
export function nearestRegion(
  location: Partial<RequestLocation> | undefined,
  open: ReadonlyArray<Region>,
): Region {
  const nearest = nearestOfAll(location);
  return open.includes(nearest) ? nearest : (open[0] ?? nearest);
}

/** The nearest Region of all, open or not. */
function nearestOfAll(location: Partial<RequestLocation> | undefined): Region {
  switch (location?.continent) {
    case "EU":
    case "AF":
      return "eu";
    case "NA":
    case "SA":
    case "OC":
      return "us";
    case "AS": {
      const longitude = Number(location.longitude);
      return Number.isFinite(longitude) && longitude >= 75 ? "us" : "eu";
    }
    default:
      return "eu";
  }
}

/**
 * The location of an incoming request, when Cloudflare gave one: its visitor location headers,
 * which reach the server through the tunnel.
 */
export function locationOf(request: Request): Partial<RequestLocation> | undefined {
  const continent = request.headers.get("cf-ipcontinent") ?? undefined;
  const longitude = request.headers.get("cf-iplongitude") ?? undefined;
  return continent === undefined && longitude === undefined ? undefined : { continent, longitude };
}
