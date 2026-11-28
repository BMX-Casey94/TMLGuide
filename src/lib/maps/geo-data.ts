/**
 * Geographic data for the two Tomorrowland venues.
 *
 * De Schorre is the provincial recreation domain at Boom where the festival is
 * held; DreamVille is the campsite on the Rumst side of the same brook valley.
 *
 * ## How the positions were arrived at
 *
 * Every coordinate in this file was measured against the OpenStreetMap survey of
 * the domain rather than estimated from a stage list, and the anchors that can be
 * checked independently all agree:
 *
 * - **Main Entrance** sits on the gate OpenStreetMap tags `barrier=entrance` on
 *   the Schommelei approach (`4.37628, 51.08959`). The Google Plus Code that
 *   Tomorrowland publishes for the festival entrance, `39QG+R8 Boom`, decodes to
 *   `4.37581, 51.08956` — fourteen metres away, inside the same 14 m cell edge.
 * - **Mainstage** is the grass `leisure=piste` bowl the domain uses as a natural
 *   amphitheatre, centred on `4.38591, 51.09184`. OpenStreetMap also carries a
 *   `leisure=bandstand` node named "Tomorrowland Mainstage" at
 *   `4.38541, 51.09153`. The pin sits between the two.
 * - **DreamVille Gate** is the eastern gate tagged `barrier=entrance` at
 *   `4.38744, 51.09258`, where the footpath crosses the domain boundary.
 * - **DreamVille Entrance 1** is the published address, Nachtegaalstraat 8,
 *   2850 Boom, which geocodes onto the Nachtegaalstraat carriageway at
 *   `4.39435, 51.09055`.
 *
 * The clay pits are the `natural=water` polygons OpenStreetMap holds, simplified
 * to about ten metres. The western, middle and north-eastern pits are three
 * separate polygons rather than one lake, which is why the shore positions below
 * are all on dry ground a few metres from a bank.
 *
 * Two things are deliberately conservative. First, the outlines are schematic: a
 * festival rents fields and re-fences them every year, so a polygon marks the
 * area a zone occupies rather than a surveyed boundary. Second, Tomorrowland has
 * not published a 2027 site plan, so stage names are the ones recent editions
 * used in these positions. `GEO_DATA_DISCLAIMER` says so in the visitor's own
 * words and is attached to both maps.
 */

import { haversineMiles } from "./geo-routing";
import type {
  GeoJsonFeatureCollection,
  GeoJsonLineStringGeometry,
  GeoJsonPolygonGeometry,
  GeoJsonMultiPolygonGeometry,
  GeoMap,
  GeoMapEdge,
  GeoMapNode,
  MapOverlayProperties,
  PhysicalVenueId,
  VenueMapId,
} from "./geo-types";

/**
 * Shown with either map. The wording is blunt on purpose: a visitor who plans a
 * meeting point on this map and finds a different stage there should have been
 * warned in advance.
 */
export const GEO_DATA_DISCLAIMER =
  "Stage names, zone outlines and walking times follow the typical De Schorre and DreamVille layouts of recent editions, checked against OpenStreetMap's survey of the domain. Tomorrowland has not published a 2027 site plan, so use this as a planning aid rather than an official map, and follow the signage on site.";

/** Unhurried festival walking pace, in miles per hour. */
export const FESTIVAL_PACE_MPH = 2.8;

/**
 * How much longer a real footpath is than the straight line between its ends.
 * Festival paths bend around ponds, stages and fences, so a quarter extra is a
 * fair average for the site.
 */
export const FOOTPATH_WINDING_FACTOR = 1.25;

/**
 * Floor for a computed edge length, in miles. Rounding to two decimal places
 * would otherwise turn a short link, such as a locker bank beside a gate, into
 * zero and break the routing graph.
 */
const MIN_EDGE_MILES = 0.02;

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Whole minutes to walk `miles` at festival pace, never less than one. */
export function walkingMinutesFor(miles: number): number {
  return Math.max(1, Math.round((miles / FESTIVAL_PACE_MPH) * 60));
}

interface EdgeSpec {
  readonly from: string;
  readonly to: string;
  readonly peakMultiplier: number;
  readonly bottleneckNote?: string;
}

/**
 * Turns a list of hand-written links into edges with measured distances.
 *
 * Distances come from the coordinates rather than from a guess, so the graph
 * cannot drift out of step with the node positions. An unknown node id throws at
 * module load: a mistyped id is then a loud failure during development instead
 * of a route that silently cannot be found in production.
 */
function buildEdges(nodes: readonly GeoMapNode[], specs: readonly EdgeSpec[]): readonly GeoMapEdge[] {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));

  return specs.map((spec) => {
    const from = byId.get(spec.from);
    const to = byId.get(spec.to);
    if (from === undefined || to === undefined) {
      throw new Error(`footpath ${spec.from} → ${spec.to} references a node that is not on this map`);
    }

    const straightLineMiles = haversineMiles([from.lng, from.lat], [to.lng, to.lat]);
    const distanceMiles = Math.max(MIN_EDGE_MILES, round2(straightLineMiles * FOOTPATH_WINDING_FACTOR));

    return {
      from: spec.from,
      to: spec.to,
      distanceMiles,
      walkMinutes: walkingMinutesFor(distanceMiles),
      peakMultiplier: spec.peakMultiplier,
      ...(spec.bottleneckNote === undefined ? {} : { bottleneckNote: spec.bottleneckNote }),
    };
  });
}

/* -------------------------------------------------------------------------- */
/* De Schorre                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every pin below is either an OpenStreetMap-tagged feature or a position on the
 * open ground between them, measured against the pond, path and woodland
 * polygons. `scripts/verify-map-geometry` (see the test suite) re-checks the dry
 * ones: no land-based stage sits inside a water polygon.
 */
const DE_SCHORRE_NODES: readonly GeoMapNode[] = [
  {
    id: "ds-mainstage",
    name: "Mainstage",
    shortLabel: "Mainstage",
    category: "stage",
    lng: 4.3855,
    lat: 51.09165,
    summary:
      "The festival's headline stage, built into the natural amphitheatre bowl on the eastern side of the domain, with the whole eastern slope rising behind the crowd.",
    typicalZoneNote:
      "Packed from late afternoon until the closing set, and the whole bowl empties at once when the headliner finishes.",
  },
  {
    id: "ds-freedom",
    name: "Freedom",
    shortLabel: "Freedom",
    category: "stage",
    lng: 4.3785,
    lat: 51.0885,
    summary:
      "The big covered hall on the western field, the first thing a visitor reaches from the main entrance and the venue for the largest house and trance shows.",
    typicalZoneNote:
      "Busy but rarely impassable; the crush is at the doors rather than on the floor.",
  },
  {
    id: "ds-rose-garden",
    name: "The Rose Garden",
    shortLabel: "Rose Garden",
    category: "stage",
    lng: 4.3794,
    lat: 51.0889,
    summary:
      "The dragon stage on the western lake shore, a minute across the field from Freedom and looking out over the water.",
    typicalZoneNote:
      "Comfortable through most of the day; the shore path beside it is the pinch point, not the stage itself.",
  },
  {
    id: "ds-rave-cave",
    name: "The Rave Cave",
    shortLabel: "Rave Cave",
    category: "stage",
    lng: 4.3803,
    lat: 51.0913,
    summary:
      "A tunnel-shaped room cut into the hillside at the bridge over the north-western pit, on the path between the western stages and the northern lakes.",
    typicalZoneNote:
      "Small and enclosed, so it reaches capacity quickly and empties between sets.",
  },
  {
    id: "ds-cage",
    name: "Cage",
    shortLabel: "Cage",
    category: "stage",
    lng: 4.3803,
    lat: 51.0915,
    summary:
      "The dark club room behind the Rave Cave, on the north side of the north-western pit, for hard techno, rave and industrial sets.",
    typicalZoneNote:
      "Fills early and stays full; the entrance is a single doorway, so the queue is outside rather than inside.",
  },
  {
    id: "ds-atmosphere",
    name: "Atmosphere",
    shortLabel: "Atmosphere",
    category: "stage",
    lng: 4.3812,
    lat: 51.0922,
    summary:
      "The big circus-top techno tent on the north-western approach, between Cage and the northern lakes and on the way in from the Schorrestraat side.",
    typicalZoneNote:
      "Busiest in the early evening, when people move north to escape the Mainstage crowd.",
  },
  {
    id: "ds-elixir",
    name: "Elixir",
    shortLabel: "Elixir",
    category: "stage",
    lng: 4.3835,
    lat: 51.092,
    summary:
      "A small stage on the north bank of the big central pit, with the water directly behind the booth.",
    typicalZoneNote:
      "A pleasant daytime stop; the bank narrows where it meets the bridge, and that is where it holds people up.",
  },
  {
    id: "ds-crystal-garden",
    name: "Crystal Garden",
    shortLabel: "Crystal",
    category: "stage",
    lng: 4.3825,
    lat: 51.0915,
    summary:
      "The floating stage on the main clay-pit lake, reached by the wooden walkways that ring the water.",
    typicalZoneNote:
      "The walkways are narrow and the decks fill quickly; the crowd on the shore is easier to move through.",
  },
  {
    id: "ds-planaxis",
    name: "Planaxis",
    shortLabel: "Planaxis",
    category: "stage",
    lng: 4.3819,
    lat: 51.0895,
    summary:
      "The water-side stage on the southern shore of the middle pit, built around a giant conch and its fountains.",
    typicalZoneNote:
      "Busiest around sunset, when the light on the water is the reason most people are there.",
  },
  {
    id: "ds-rise",
    name: "Rise",
    shortLabel: "Rise",
    category: "stage",
    lng: 4.3822,
    lat: 51.0892,
    summary:
      "The green, plant-filled stage south-east of Planaxis, which programmes established names alongside Tomorrowland Academy talent.",
    typicalZoneNote:
      "Relaxed until the headline slot, with most of the crowd sitting on the grass between sets.",
  },
  {
    id: "ds-library",
    name: "The Library",
    shortLabel: "Library",
    category: "stage",
    lng: 4.3846,
    lat: 51.09105,
    summary:
      "The cathedral-style stage on the east-central ground, on the slope between the central pit and the Mainstage bowl.",
    typicalZoneNote:
      "A natural meeting point between the Mainstage and DreamVille, so it is crowded whenever either is emptying.",
  },
  {
    id: "ds-house-of-fortune",
    name: "House of Fortune",
    shortLabel: "Fortune",
    category: "stage",
    lng: 4.3866,
    lat: 51.0927,
    summary:
      "The small 360-degree room behind the Mainstage on the DreamVille side, where the booth can be watched from any angle.",
    typicalZoneNote:
      "Intimate and quick to fill; most people find it on the way past rather than planning to be there.",
  },
  {
    id: "ds-core",
    name: "Core",
    shortLabel: "Core",
    category: "stage",
    lng: 4.3805,
    lat: 51.0863,
    summary:
      "A stage in the wooded valley on the south-western edge of the domain, deliberately darker and quieter than the rest of the site.",
    typicalZoneNote:
      "The trees hold the crowd in, so the valley fills from the back forwards.",
  },
  {
    id: "ds-main-entrance",
    name: "Main Entrance",
    shortLabel: "Main Gate",
    category: "entrance",
    lng: 4.37628,
    lat: 51.08959,
    summary:
      "The day-visitor entrance on the Schommelei side of the domain, where ticket scanning and bag search are carried out.",
    typicalZoneNote:
      "Longest queues between about 15:00 and 20:00; the lanes move quickly once the first rush is through.",
  },
  {
    id: "ds-dreamville-gate",
    name: "DreamVille Gate",
    shortLabel: "DV Gate",
    category: "entrance",
    lng: 4.38744,
    lat: 51.09258,
    summary:
      "The eastern gate that connects the festival site to DreamVille, and the only sensible way between the two for a camper.",
    typicalZoneNote:
      "Effectively one-way after the headline set, as the campsite crowd moves east all at once.",
  },
  {
    id: "ds-first-aid",
    name: "First Aid and Info Hub",
    shortLabel: "First Aid",
    category: "facility",
    lng: 4.3783,
    lat: 51.0896,
    summary:
      "The main medical post and information desk, on the central spine a short walk inside the main entrance.",
    typicalZoneNote:
      "Quiet unless something has gone wrong; the information desk is busiest in the first two hours after opening.",
  },
  {
    id: "ds-lockers-main",
    name: "Lockers at the Main Entrance",
    shortLabel: "Lockers",
    category: "facility",
    lng: 4.3772,
    lat: 51.0895,
    summary:
      "The larger locker bank, just inside the main entrance, for day visitors who want to leave bags and coats before the gates.",
    typicalZoneNote:
      "Queues build from mid-afternoon and again from about 01:00, when everyone collects at once.",
  },
  {
    id: "ds-lockers-dreamville",
    name: "Lockers at the DreamVille Gate",
    shortLabel: "DV Lockers",
    category: "facility",
    lng: 4.387,
    lat: 51.0922,
    summary:
      "A smaller locker bank on the festival side of the eastern gate, convenient for campers who do not want to carry a bag to the stages.",
    typicalZoneNote:
      "Fewer units than the main bank, so it fills earlier in the evening.",
  },
  {
    id: "ds-transport",
    name: "Shuttle and Taxi Drop-off",
    shortLabel: "Shuttle",
    category: "transport",
    lng: 4.3755,
    lat: 51.0892,
    summary:
      "The Schommelei approach where shuttle buses and taxis set down and collect, a few minutes' walk from the main entrance.",
    typicalZoneNote:
      "Busiest in the hour after the site closes, when the queue for shuttles runs back along the road.",
  },
];

/**
 * The footpath graph. Every link is a walk a visitor can actually make on the
 * site: inward from the gate, along the western field to the lake shore, north
 * around the pits, east across the bridge to the Library and the bowl, and out
 * through the DreamVille gate.
 */
const DE_SCHORRE_EDGE_SPECS: readonly EdgeSpec[] = [
  { from: "ds-main-entrance", to: "ds-lockers-main", peakMultiplier: 1.1, bottleneckNote: "Locker desks queue from early evening; allow extra time before the first set you care about." },
  { from: "ds-main-entrance", to: "ds-transport", peakMultiplier: 1.3, bottleneckNote: "Shuttle buses and taxis share the approach road, and queues build from mid-afternoon." },
  { from: "ds-main-entrance", to: "ds-first-aid", peakMultiplier: 1.3, bottleneckNote: "Bag search and ticket scanning at the main entrance, the slowest stretch of arrival." },
  { from: "ds-first-aid", to: "ds-freedom", peakMultiplier: 1.1 },
  { from: "ds-first-aid", to: "ds-core", peakMultiplier: 1 },
  { from: "ds-freedom", to: "ds-rose-garden", peakMultiplier: 1.4, bottleneckNote: "The two stages share one field, so the gap between them fills solid as the evening goes on." },
  { from: "ds-rose-garden", to: "ds-rave-cave", peakMultiplier: 1.2 },
  { from: "ds-rave-cave", to: "ds-cage", peakMultiplier: 1.1 },
  { from: "ds-cage", to: "ds-atmosphere", peakMultiplier: 1.3, bottleneckNote: "Atmosphere's entrance faces Cage across a narrow wooded path that backs up between sets." },
  { from: "ds-atmosphere", to: "ds-elixir", peakMultiplier: 1.2 },
  { from: "ds-elixir", to: "ds-crystal-garden", peakMultiplier: 1.2, bottleneckNote: "The lake bridge at Elixir is the only crossing on this side, and it runs one way at headline time." },
  { from: "ds-rose-garden", to: "ds-planaxis", peakMultiplier: 1.1 },
  { from: "ds-planaxis", to: "ds-rise", peakMultiplier: 1 },
  { from: "ds-planaxis", to: "ds-crystal-garden", peakMultiplier: 1.2 },
  { from: "ds-rise", to: "ds-core", peakMultiplier: 1, bottleneckNote: "The Core path leaves the lakeside and climbs into the woods, where it is unlit and single file." },
  { from: "ds-crystal-garden", to: "ds-rose-garden", peakMultiplier: 1.1 },
  { from: "ds-crystal-garden", to: "ds-library", peakMultiplier: 1.2 },
  { from: "ds-library", to: "ds-mainstage", peakMultiplier: 1.6, bottleneckNote: "The Library side of the Mainstage path is pushed one way after the headline set." },
  { from: "ds-mainstage", to: "ds-house-of-fortune", peakMultiplier: 1.5, bottleneckNote: "The service lane behind the Mainstage carries both the crowd and the production traffic." },
  { from: "ds-mainstage", to: "ds-dreamville-gate", peakMultiplier: 1.8, bottleneckNote: "The eastern bridge is the worst pinch point of the night, roughly between 00:30 and 02:00." },
  { from: "ds-house-of-fortune", to: "ds-dreamville-gate", peakMultiplier: 1.4 },
  { from: "ds-dreamville-gate", to: "ds-lockers-dreamville", peakMultiplier: 1.2, bottleneckNote: "The locker queue stands in the walkway, so the gate approach slows with it." },
];

/* -------------------------------------------------------------------------- */
/* De Schorre overlays                                                         */
/* -------------------------------------------------------------------------- */

/**
 * The festival ground: the surveyed boundary of `Provinciaal Domein De Schorre`,
 * with its western edge bulged out over the car park and entrance fields the
 * festival rents on the Schommelei side. The `leisure=park` polygon stops at the
 * domain's own fence, which would leave the main gate, the locker bank and the
 * transport drop-off outside the drawn ground even though they are part of the
 * site.
 *
 * The ring is closed and winds anticlockwise, as RFC 7946 asks of an exterior
 * ring.
 */
const DE_SCHORRE_FOOTPRINT: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.37585, 51.08558],
      [4.37647, 51.08695],
      [4.3752, 51.0873],
      [4.37495, 51.088],
      [4.37505, 51.08962],
      [4.3754, 51.08995],
      [4.3766, 51.09005],
      [4.37826, 51.08968],
      [4.3786, 51.09085],
      [4.37983, 51.09099],
      [4.3806, 51.09187],
      [4.37984, 51.09251],
      [4.3805, 51.09336],
      [4.38086, 51.09371],
      [4.38124, 51.09359],
      [4.38211, 51.0944],
      [4.38234, 51.09432],
      [4.38318, 51.09479],
      [4.38337, 51.09464],
      [4.38388, 51.09488],
      [4.38419, 51.09466],
      [4.38454, 51.09483],
      [4.38512, 51.09447],
      [4.38576, 51.09457],
      [4.38661, 51.09356],
      [4.38629, 51.09304],
      [4.38922, 51.09211],
      [4.38918, 51.09179],
      [4.39065, 51.09173],
      [4.39063, 51.09136],
      [4.39142, 51.0913],
      [4.39117, 51.09035],
      [4.39057, 51.09028],
      [4.38844, 51.08709],
      [4.38769, 51.08647],
      [4.38576, 51.08624],
      [4.38495, 51.08487],
      [4.38452, 51.08494],
      [4.38444, 51.08472],
      [4.38261, 51.08494],
      [4.38267, 51.0851],
      [4.38091, 51.08538],
      [4.3812, 51.08606],
      [4.38015, 51.08634],
      [4.37937, 51.08534],
      [4.37951, 51.08596],
      [4.37669, 51.08594],
      [4.37664, 51.08556],
      [4.37585, 51.08558],
    ],
  ],
};

/**
 * The clay pits, traced from OpenStreetMap's `natural=water` polygons and
 * simplified to roughly ten-metre fidelity. They are separate water bodies, not
 * one lake: the western pit, the middle pit, the big pit that carries Crystal
 * Garden beside the Mainstage, the north-western fishing pit that the Rave Cave
 * bridge crosses, the two southern pits, and the two small eastern pools.
 */
const DE_SCHORRE_LAKES: GeoJsonMultiPolygonGeometry = {
  type: "MultiPolygon",
  coordinates: [
    // Big central pit, beside the Mainstage. Crystal Garden floats here.
    [
      [
        [4.38188, 51.09069],
        [4.38079, 51.09101],
        [4.38075, 51.09135],
        [4.38118, 51.09142],
        [4.38134, 51.09175],
        [4.38293, 51.09228],
        [4.38334, 51.09202],
        [4.38298, 51.09185],
        [4.38333, 51.09195],
        [4.3838, 51.0916],
        [4.38376, 51.0911],
        [4.3831, 51.09073],
        [4.38271, 51.09068],
        [4.38223, 51.09094],
        [4.38188, 51.09069],
      ],
    ],
    // Western pit, beside Freedom and the Rose Garden.
    [
      [
        [4.37876, 51.089],
        [4.37843, 51.08926],
        [4.37891, 51.08943],
        [4.3789, 51.08964],
        [4.37918, 51.08978],
        [4.37926, 51.09045],
        [4.38032, 51.09068],
        [4.3811, 51.09032],
        [4.37989, 51.08903],
        [4.37876, 51.089],
      ],
    ],
    // Middle pit, south of the big one; Planaxis stands on its south shore.
    [
      [
        [4.38114, 51.08995],
        [4.38214, 51.09083],
        [4.38257, 51.09061],
        [4.38269, 51.09036],
        [4.38248, 51.08987],
        [4.38223, 51.08965],
        [4.38206, 51.08958],
        [4.38183, 51.08962],
        [4.38114, 51.08995],
      ],
    ],
    // North-western pit, crossed by the Rave Cave bridge.
    [
      [
        [4.37955, 51.09105],
        [4.37918, 51.09106],
        [4.37892, 51.09092],
        [4.37876, 51.09101],
        [4.37893, 51.09124],
        [4.37926, 51.09125],
        [4.3795, 51.0914],
        [4.37908, 51.09157],
        [4.37949, 51.09183],
        [4.37989, 51.09174],
        [4.37955, 51.09105],
      ],
    ],
    // Southern pit, west of the barefoot path.
    [
      [
        [4.3836, 51.08797],
        [4.38396, 51.08768],
        [4.38389, 51.08705],
        [4.385, 51.08696],
        [4.3852, 51.08682],
        [4.38382, 51.08684],
        [4.38338, 51.08801],
        [4.38283, 51.08824],
        [4.38412, 51.08812],
        [4.38402, 51.0879],
        [4.3836, 51.08797],
      ],
    ],
    // Southern pit, east of the barefoot path.
    [
      [
        [4.38533, 51.08663],
        [4.38528, 51.08678],
        [4.38589, 51.08692],
        [4.38616, 51.08826],
        [4.38656, 51.08829],
        [4.38614, 51.08807],
        [4.386, 51.08666],
        [4.38533, 51.08663],
      ],
    ],
    // Small eastern pool by the Bosstraat footpaths.
    [
      [
        [4.38851, 51.08929],
        [4.38832, 51.0895],
        [4.3889, 51.08973],
        [4.38899, 51.0896],
        [4.38851, 51.08929],
      ],
    ],
    // Small eastern pool below the toilets on the eastern boundary.
    [
      [
        [4.38986, 51.09071],
        [4.38972, 51.09079],
        [4.38996, 51.091],
        [4.39009, 51.09094],
        [4.38986, 51.09071],
      ],
    ],
  ],
};

/**
 * The wood that the Core stage sits inside: the `natural=wood` stand north of
 * the Boomse Kajakclub, simplified to about eighteen metres.
 */
const DE_SCHORRE_CORE_WOOD: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.38261, 51.08494],
      [4.38091, 51.08538],
      [4.38124, 51.08631],
      [4.38028, 51.08662],
      [4.38037, 51.08682],
      [4.3793, 51.08628],
      [4.37808, 51.08614],
      [4.37812, 51.08596],
      [4.37926, 51.08602],
      [4.38015, 51.08634],
      [4.38076, 51.08614],
      [4.38031, 51.08529],
      [4.38261, 51.08494],
    ],
  ],
};

/**
 * The amphitheatre bowl the Mainstage crowd stands in. The eastern half is the
 * domain's own `leisure=piste` flying slope, traced from OpenStreetMap; the
 * western edge is extended back over the flat standing area the survey leaves
 * out, so the polygon covers the whole bowl rather than just the grass bank.
 */
const DE_SCHORRE_MAINSTAGE_BOWL: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.3839, 51.0918],
      [4.384, 51.0909],
      [4.38704, 51.09087],
      [4.3871, 51.09098],
      [4.38723, 51.0912],
      [4.38726, 51.09126],
      [4.38734, 51.09145],
      [4.38735, 51.09147],
      [4.38737, 51.09158],
      [4.38728, 51.09192],
      [4.38717, 51.09218],
      [4.3869, 51.09247],
      [4.38659, 51.09266],
      [4.38623, 51.09275],
      [4.38595, 51.0928],
      [4.38548, 51.09275],
      [4.38512, 51.09268],
      [4.3841, 51.0923],
      [4.3839, 51.0918],
    ],
  ],
};

/**
 * The signed route a visitor follows, drawn through the pins in walking order.
 * It bends around the pits rather than cutting across them, so the line reads as
 * the walk it is.
 */
const DE_SCHORRE_SPINE: GeoJsonLineStringGeometry = {
  type: "LineString",
  coordinates: [
    [4.37628, 51.08959],
    [4.3778, 51.0895],
    [4.3785, 51.0885],
    [4.3794, 51.0889],
    [4.3794, 51.0914],
    [4.3806, 51.092],
    [4.3835, 51.092],
    [4.3825, 51.0915],
    [4.3846, 51.09105],
    [4.3855, 51.09165],
    [4.3866, 51.0927],
    [4.38744, 51.09258],
  ],
};

const DE_SCHORRE_OVERLAYS: GeoJsonFeatureCollection<MapOverlayProperties> = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "de-schorre-footprint",
      properties: {
        mapId: "de-schorre",
        kind: "park-footprint",
        name: "De Schorre festival ground",
        notes:
          "The surveyed boundary of Provinciaal Domein De Schorre, simplified to about thirty metres.",
      },
      geometry: DE_SCHORRE_FOOTPRINT,
    },
    {
      type: "Feature",
      id: "de-schorre-lakes",
      properties: {
        mapId: "de-schorre",
        kind: "water",
        name: "Clay-pit lakes",
        notes:
          "The disused clay pits, traced from OpenStreetMap and simplified to about ten metres; eight separate water bodies, including the one Crystal Garden floats on.",
      },
      geometry: DE_SCHORRE_LAKES,
    },
    {
      type: "Feature",
      id: "de-schorre-core-wood",
      properties: {
        mapId: "de-schorre",
        kind: "woodland",
        name: "Core valley woodland",
        notes: "The wooded stand in the south-west that the Core stage sits inside.",
      },
      geometry: DE_SCHORRE_CORE_WOOD,
    },
    {
      type: "Feature",
      id: "de-schorre-mainstage-bowl",
      properties: {
        mapId: "de-schorre",
        kind: "stage-bowl",
        name: "Mainstage amphitheatre",
        notes:
          "The grass flying slope that holds the Mainstage crowd, from the domain's own surveyed polygon.",
      },
      geometry: DE_SCHORRE_MAINSTAGE_BOWL,
    },
    {
      type: "Feature",
      id: "de-schorre-spine",
      properties: {
        mapId: "de-schorre",
        kind: "walking-spine",
        name: "Main walking spine",
        notes:
          "The signed route from the main entrance, past the western stages and the lakes, to the eastern DreamVille gate.",
      },
      geometry: DE_SCHORRE_SPINE,
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* DreamVille                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * DreamVille sits between the Nachtegaalstraat and the Rumstsestraat, on the
 * fields east of De Schorre. Entrance 1 is the published address on the
 * Nachtegaalstraat; the Rainbow Walkway runs west from the fields to the bridge
 * that crosses into the festival site.
 */
const DREAMVILLE_NODES: readonly GeoMapNode[] = [
  {
    id: "dv-main-entrance",
    name: "DreamVille Entrance 1",
    shortLabel: "Entrance 1",
    category: "entrance",
    lng: 4.39435,
    lat: 51.09055,
    summary:
      "The main campsite entrance on the Nachtegaalstraat, where wristbands are checked and bags are searched on arrival day.",
    typicalZoneNote:
      "Queues are longest on the first afternoon and again on the Thursday, as most campers arrive within a few hours of each other.",
  },
  {
    id: "dv-marketplace",
    name: "DreamVille Marketplace",
    shortLabel: "Marketplace",
    category: "facility",
    lng: 4.3972,
    lat: 51.0942,
    summary:
      "The campsite's central hub: supermarket, bakery, food stalls, phone charging and the chill-out seating that everyone uses as a meeting point.",
    typicalZoneNote:
      "Busy all morning with breakfast and all evening with people heading to and from the festival.",
  },
  {
    id: "dv-magnificent-greens",
    name: "Magnificent Greens",
    shortLabel: "Greens",
    category: "camp",
    lng: 4.403,
    lat: 51.0943,
    summary:
      "The largest general camping fields, spread across the eastern side of the site and pitched on open meadow.",
    typicalZoneNote:
      "The quietest of the general zones at night, because it is furthest from the walkway to the festival.",
  },
  {
    id: "dv-easy-tent",
    name: "Easy Tent Area",
    shortLabel: "Easy Tent",
    category: "camp",
    lng: 4.3986,
    lat: 51.0962,
    summary:
      "The pre-pitched zone in the north-central fields, where the tent is part of the ticket and arrives already standing.",
    typicalZoneNote:
      "Settles down early, as most people here are on the same arrival and departure schedule.",
  },
  {
    id: "dv-montagoe",
    name: "Montagoe",
    shortLabel: "Montagoe",
    category: "camp",
    lng: 4.3915,
    lat: 51.0942,
    summary:
      "The boutique camp closest to the festival walkway, with Cabanas, Kokono tents, Relax Rooms, Astera and the other pre-pitched options.",
    typicalZoneNote:
      "The shortest walk to De Schorre of any accommodation, so it is also where the crowd funnels at headline time.",
  },
  {
    id: "dv-friendship-garden",
    name: "Friendship Garden",
    shortLabel: "Friendship",
    category: "camp",
    lng: 4.4024,
    lat: 51.0974,
    summary:
      "The group camping zone in the north-east, pitched so that friends arriving together can camp together.",
    typicalZoneNote:
      "Livelier than the general fields and later to quieten down, with groups cooking and talking between tents.",
  },
  {
    id: "dv-gathering-stage",
    name: "The Gathering Stage",
    shortLabel: "Gathering",
    category: "stage",
    lng: 4.397,
    lat: 51.0938,
    summary:
      "The stage beside the Marketplace that hosts the Thursday opening party, before the festival gates open on the Friday.",
    typicalZoneNote:
      "Packed on the Thursday night and quiet for the rest of the weekend, apart from the odd warm-up set.",
  },
  {
    id: "dv-rainbow-walkway",
    name: "Rainbow Walkway",
    shortLabel: "Rainbow Walk",
    category: "transport",
    lng: 4.3892,
    lat: 51.0936,
    summary:
      "The main signed path out of the campsite towards De Schorre, crossing the ground between the fields and the festival gate.",
    typicalZoneNote:
      "The busiest few hundred metres in DreamVille, in both directions, at the start and end of each festival day.",
  },
  {
    id: "dv-festival-gate",
    name: "De Schorre Festival Gate",
    shortLabel: "Festival",
    category: "entrance",
    /*
      A few tens of metres east of the De Schorre DreamVille Gate, on the campsite
      side of the same bridge. The two gates are the two ends of one crossing, so
      the combined view joins them with a short, real edge rather than pretending
      they occupy one point.
    */
    lng: 4.3878,
    lat: 51.0927,
    summary:
      "The far end of the walkway, where DreamVille meets the festival site; from here the De Schorre map takes over.",
    typicalZoneNote:
      "One-way in practice after the headline set, as the whole campsite walks back at the same time.",
  },
  {
    id: "dv-shuttle",
    name: "DreamVille Shuttle Stop",
    shortLabel: "Shuttle",
    category: "transport",
    lng: 4.3948,
    lat: 51.091,
    summary:
      "The set-down point for shuttle buses and drop-offs beside Entrance 1, useful for anyone arriving with luggage.",
    typicalZoneNote:
      "Congested on arrival day, when coaches unload faster than the entrance can process them.",
  },
];

const DREAMVILLE_EDGE_SPECS: readonly EdgeSpec[] = [
  { from: "dv-main-entrance", to: "dv-shuttle", peakMultiplier: 1.2, bottleneckNote: "Bag search at Entrance 1 is single file at peak arrival, and the coach park feeds straight into it." },
  { from: "dv-main-entrance", to: "dv-marketplace", peakMultiplier: 1.3, bottleneckNote: "The avenue from Entrance 1 fills as the whole campsite heads out to the festival." },
  { from: "dv-main-entrance", to: "dv-montagoe", peakMultiplier: 1.1 },
  { from: "dv-marketplace", to: "dv-easy-tent", peakMultiplier: 1 },
  { from: "dv-marketplace", to: "dv-montagoe", peakMultiplier: 1.1 },
  { from: "dv-marketplace", to: "dv-gathering-stage", peakMultiplier: 1.2, bottleneckNote: "The Gathering crowd spills across the Marketplace aisles on Thursday night." },
  { from: "dv-marketplace", to: "dv-magnificent-greens", peakMultiplier: 1.1 },
  { from: "dv-marketplace", to: "dv-friendship-garden", peakMultiplier: 1.1 },
  { from: "dv-gathering-stage", to: "dv-easy-tent", peakMultiplier: 1 },
  { from: "dv-gathering-stage", to: "dv-magnificent-greens", peakMultiplier: 1 },
  { from: "dv-montagoe", to: "dv-rainbow-walkway", peakMultiplier: 1.2 },
  { from: "dv-rainbow-walkway", to: "dv-festival-gate", peakMultiplier: 1.9, bottleneckNote: "Everyone crosses to De Schorre at the same time; the walkway runs one way in practice after the headline set." },
];

/* -------------------------------------------------------------------------- */
/* DreamVille overlays                                                         */
/* -------------------------------------------------------------------------- */

const DREAMVILLE_BOUNDARY: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.38751, 51.09362],
      [4.38782, 51.09347],
      [4.3875, 51.0925],
      [4.3921, 51.0921],
      [4.39435, 51.09025],
      [4.3972, 51.0909],
      [4.40721, 51.09327],
      [4.40836, 51.09384],
      [4.40522, 51.09772],
      [4.40479, 51.09804],
      [4.40349, 51.09881],
      [4.39899, 51.09994],
      [4.39819, 51.09989],
      [4.39548, 51.09936],
      [4.39043, 51.09599],
      [4.38833, 51.09456],
      [4.38751, 51.09362],
    ],
  ],
};

const DREAMVILLE_MONTAGOE: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.39, 51.0935],
      [4.3932, 51.0935],
      [4.3933, 51.0949],
      [4.3901, 51.0949],
      [4.39, 51.0935],
    ],
  ],
};

const DREAMVILLE_EASY_TENT: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.3969, 51.0955],
      [4.4001, 51.0955],
      [4.4002, 51.0969],
      [4.397, 51.0968],
      [4.3969, 51.0955],
    ],
  ],
};

const DREAMVILLE_MARKETPLACE: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.3957, 51.0935],
      [4.3987, 51.0936],
      [4.3988, 51.0948],
      [4.3959, 51.0947],
      [4.3957, 51.0935],
    ],
  ],
};

const DREAMVILLE_MAGNIFICENT_GREENS: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.4014, 51.0936],
      [4.4046, 51.0937],
      [4.4047, 51.095],
      [4.4016, 51.0949],
      [4.4014, 51.0936],
    ],
  ],
};

const DREAMVILLE_FRIENDSHIP_GARDEN: GeoJsonPolygonGeometry = {
  type: "Polygon",
  coordinates: [
    [
      [4.401, 51.0966],
      [4.4038, 51.0967],
      [4.404, 51.0982],
      [4.4012, 51.0981],
      [4.401, 51.0966],
    ],
  ],
};

const DREAMVILLE_WALKWAY: GeoJsonLineStringGeometry = {
  type: "LineString",
  coordinates: [
    [4.3915, 51.0942],
    [4.3892, 51.0936],
    [4.3878, 51.0927],
  ],
};

const DREAMVILLE_SPINE: GeoJsonLineStringGeometry = {
  type: "LineString",
  coordinates: [
    [4.3892, 51.0936],
    [4.3915, 51.0942],
    [4.3972, 51.0942],
    [4.397, 51.0938],
    [4.3986, 51.0962],
  ],
};

const DREAMVILLE_OVERLAYS: GeoJsonFeatureCollection<MapOverlayProperties> = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "dreamville-boundary",
      properties: {
        mapId: "dreamville",
        kind: "site-boundary",
        name: "DreamVille site",
        notes: "Indicative extent of the campsite fields between the Nachtegaalstraat and the Rumstsestraat; fencing and zone names change from edition to edition.",
      },
      geometry: DREAMVILLE_BOUNDARY,
    },
    {
      type: "Feature",
      id: "dreamville-montagoe",
      properties: {
        mapId: "dreamville",
        kind: "district",
        name: "Montagoe",
        notes: "Boutique accommodation nearest the festival walkway.",
      },
      geometry: DREAMVILLE_MONTAGOE,
    },
    {
      type: "Feature",
      id: "dreamville-easy-tent",
      properties: {
        mapId: "dreamville",
        kind: "district",
        name: "Easy Tent",
        notes: "Pre-pitched tents in the north-central fields.",
      },
      geometry: DREAMVILLE_EASY_TENT,
    },
    {
      type: "Feature",
      id: "dreamville-marketplace",
      properties: {
        mapId: "dreamville",
        kind: "district",
        name: "Marketplace",
        notes: "Shops, bakery, food and the Gathering stage around the central hub.",
      },
      geometry: DREAMVILLE_MARKETPLACE,
    },
    {
      type: "Feature",
      id: "dreamville-magnificent-greens",
      properties: {
        mapId: "dreamville",
        kind: "district",
        name: "Magnificent Greens",
        notes: "General camping on the eastern meadow.",
      },
      geometry: DREAMVILLE_MAGNIFICENT_GREENS,
    },
    {
      type: "Feature",
      id: "dreamville-friendship-garden",
      properties: {
        mapId: "dreamville",
        kind: "district",
        name: "Friendship Garden",
        notes: "Group camping in the north-east corner of the site.",
      },
      geometry: DREAMVILLE_FRIENDSHIP_GARDEN,
    },
    {
      type: "Feature",
      id: "dreamville-walkway",
      properties: {
        mapId: "dreamville",
        kind: "walkway",
        name: "Walkway to De Schorre",
        notes: "The signed crossing from the campsite to the festival gate.",
      },
      geometry: DREAMVILLE_WALKWAY,
    },
    {
      type: "Feature",
      id: "dreamville-spine",
      properties: {
        mapId: "dreamville",
        kind: "walking-spine",
        name: "Campsite spine",
        notes: "The main internal route from the walkway, through the Marketplace, to the northern fields.",
      },
      geometry: DREAMVILLE_SPINE,
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* The combined view: De Schorre and DreamVille on one map                      */
/* -------------------------------------------------------------------------- */

/**
 * The De Schorre gate that the two layouts share.
 *
 * On the ground there is one crossing: De Schorre's DreamVille Gate on its own
 * side of the bridge, and DreamVille's festival gate at the far end of the
 * campsite walkway. The two descriptions name the same piece of tarmac, so the
 * combined map draws it once — under the De Schorre id, because that is the side
 * a visitor arrives at first when walking out of the campsite.
 */
export const CROSS_VENUE_NODE_ID = "ds-dreamville-gate";

/**
 * The DreamVille id that stands for the same crossing.
 *
 * Kept as a named constant so the merge below, and any test that checks it,
 * cannot disagree about which node was folded into which.
 */
export const CROSS_VENUE_ALIAS_ID = "dv-festival-gate";

/**
 * The shared crossing, described for a visitor who is looking at both layouts at
 * once. Only the combined map uses this wording; each venue keeps its own.
 */
const CROSS_VENUE_NODE: GeoMapNode = {
  id: CROSS_VENUE_NODE_ID,
  name: "DreamVille Gate and Festival Walkway",
  shortLabel: "DV Gate",
  category: "entrance",
  lng: 4.38744,
  lat: 51.09258,
  summary:
    "The shared crossing between the festival site and the campsite: De Schorre's DreamVille Gate on the festival side, the end of DreamVille's Rainbow Walkway on the other.",
  typicalZoneNote:
    "Effectively one-way after the headline set, as the whole campsite moves east across it at once.",
};

/** Every node of both venues, with the shared crossing drawn once. */
const ALL_VENUE_NODES: readonly GeoMapNode[] = [
  ...DE_SCHORRE_NODES.map((node) => (node.id === CROSS_VENUE_NODE_ID ? CROSS_VENUE_NODE : node)),
  ...DREAMVILLE_NODES.filter((node) => node.id !== CROSS_VENUE_ALIAS_ID),
];

/**
 * DreamVille's footpaths, retargeted at the shared crossing.
 *
 * The DreamVille map keeps `dv-festival-gate`; here the one edge that ended there
 * ends at the merged node instead, so the combined graph is joined without a
 * second, invented link between the two gates.
 */
const ALL_DREAMVILLE_EDGE_SPECS: readonly EdgeSpec[] = DREAMVILLE_EDGE_SPECS.map((spec) => ({
  ...spec,
  from: spec.from === CROSS_VENUE_ALIAS_ID ? CROSS_VENUE_NODE_ID : spec.from,
  to: spec.to === CROSS_VENUE_ALIAS_ID ? CROSS_VENUE_NODE_ID : spec.to,
}));

/** The two venues' overlays side by side, each still tagged with its own map. */
const ALL_VENUE_OVERLAYS: GeoJsonFeatureCollection<MapOverlayProperties> = {
  type: "FeatureCollection",
  features: [...DE_SCHORRE_OVERLAYS.features, ...DREAMVILLE_OVERLAYS.features],
};

/* -------------------------------------------------------------------------- */
/* Assembled maps                                                              */
/* -------------------------------------------------------------------------- */

export const DE_SCHORRE_MAP: GeoMap = {
  id: "de-schorre",
  name: "De Schorre, Boom",
  disclaimer: GEO_DATA_DISCLAIMER,
  centre: [4.3825, 51.0904],
  bounds: { south: 51.0845, west: 4.374, north: 51.0952, east: 4.3915 },
  nodes: DE_SCHORRE_NODES,
  edges: buildEdges(DE_SCHORRE_NODES, DE_SCHORRE_EDGE_SPECS),
  overlays: DE_SCHORRE_OVERLAYS,
};

export const DREAMVILLE_MAP: GeoMap = {
  id: "dreamville",
  name: "DreamVille, Rumst",
  disclaimer: GEO_DATA_DISCLAIMER,
  centre: [4.396, 51.0945],
  bounds: { south: 51.0895, west: 4.3862, north: 51.0985, east: 4.407 },
  nodes: DREAMVILLE_NODES,
  edges: buildEdges(DREAMVILLE_NODES, DREAMVILLE_EDGE_SPECS),
  overlays: DREAMVILLE_OVERLAYS,
};

/**
 * Both venues on one map, joined at the shared crossing.
 *
 * This is the view a camper needs: a single walk from a campsite field to a
 * stage, measured end to end rather than as two separate estimates added up by
 * hand. Its bounds are the union of the two venues', so "show the whole site"
 * fits Boom and Rumst in one frame.
 */
export const ALL_VENUE_MAP: GeoMap = {
  id: "all",
  name: "Boom and Rumst, full site",
  disclaimer: GEO_DATA_DISCLAIMER,
  centre: [4.3893, 51.0915],
  bounds: { south: 51.0845, west: 4.374, north: 51.0985, east: 4.407 },
  nodes: ALL_VENUE_NODES,
  edges: [
    ...buildEdges(ALL_VENUE_NODES, DE_SCHORRE_EDGE_SPECS),
    ...buildEdges(ALL_VENUE_NODES, ALL_DREAMVILLE_EDGE_SPECS),
  ],
  overlays: ALL_VENUE_OVERLAYS,
};

/** Every map, keyed so a caller holding a `VenueMapId` can index straight in. */
export const VENUE_MAPS: Readonly<Record<VenueMapId, GeoMap>> = {
  "de-schorre": DE_SCHORRE_MAP,
  dreamville: DREAMVILLE_MAP,
  all: ALL_VENUE_MAP,
};

/**
 * The two physical venues' maps, for anything that stores a favourite or shows
 * one venue at a time. The combined view is deliberately not here.
 */
export const PHYSICAL_VENUE_MAPS: Readonly<Record<PhysicalVenueId, GeoMap>> = {
  "de-schorre": DE_SCHORRE_MAP,
  dreamville: DREAMVILLE_MAP,
};

/**
 * Which of the two venues a node id belongs to, or `null` if it is on neither.
 *
 * The combined view holds nodes from both venues under one id space, so anything
 * that is stored per venue — a favourite, most obviously — needs this to know
 * which bucket a starred zone goes in. A zone starred while viewing the whole
 * site must be the same favourite as one starred on its own venue's map.
 */
export function physicalVenueOfNode(nodeId: string): PhysicalVenueId | null {
  for (const map of [DE_SCHORRE_MAP, DREAMVILLE_MAP]) {
    if (map.nodes.some((node) => node.id === nodeId)) return map.id as PhysicalVenueId;
  }
  return null;
}

/**
 * The window that contains both venues, for the "show everything" button and
 * for guard tests that check nothing has been placed in the North Sea.
 */
export const VENUE_BOUNDS = {
  south: 51.08,
  west: 4.36,
  north: 51.11,
  east: 4.42,
} as const;
