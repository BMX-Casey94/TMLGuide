import { z } from "zod";
import { httpsUrlSchema, isoDateSchema } from "../schemas";

/**
 * Unofficial, historical 2026 Global Journey package price estimates for
 * Tomorrowland Belgium.
 *
 * Tomorrowland does not publish static 2027 Global Journey price tables on its
 * public web pages (prices vary by departure city, transport mode and
 * accommodation and are only shown inside the interactive Global Journey
 * Simulator). These records store verified 2026 community-reported simulator
 * figures from a public guide so "Ask the guide" can answer approximate
 * Global Journey price questions accurately while explicitly labelling them
 * as 2026 community estimates rather than official 2027 Tomorrowland prices.
 */

const CHECKED_ON = "2026-12-03";

export const GLOBAL_JOURNEY_ESTIMATE_DISCLAIMER =
  "Community estimate based on 2026 Global Journey sale prices — not an official 2027 Tomorrowland price. Final 2027 prices are set in the official Global Journey Simulator (and a 3.4% booking fee applies at checkout).";

const sourceSchema = z.strictObject({
  url: httpsUrlSchema,
  title: z.string().trim().min(1).max(200),
  publishedOn: isoDateSchema.nullable(),
  checkedOn: isoDateSchema,
});

export const globalJourneyEstimateSchema = z.strictObject({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(600),
  minEur: z.number().positive(),
  maxEur: z.number().positive().nullable(),
  referenceYear: z.number().int().min(2020).max(2030),
  source: sourceSchema,
});

export type GlobalJourneyEstimate = z.infer<typeof globalJourneyEstimateSchema>;

const TODO_SOBRE_TML_SOURCE = {
  url: "https://todosobretomorrowland.com/cuanto-cuesta-global-journey-tomorrowland/",
  title: "Todo sobre Tomorrowland — Global Journey packages and 2026 price tables",
  publishedOn: "2026-11-21",
  checkedOn: CHECKED_ON,
} as const;

const rawGlobalJourneyEstimates: readonly GlobalJourneyEstimate[] = [
  {
    id: "gj-cheapest-bus-dreamville",
    name: "Cheapest Global Journey package — Bus Package + DreamVille (Magnificent Greens)",
    summary:
      "The cheapest Global Journey package option in the 2026 sale was a Bus Package + Full Madness Pass + DreamVille Magnificent Greens (bring your own tent): from €862 per person from Eindhoven before fees (€891 after the 3.4% booking fee), or from €912 from Amsterdam, rising up to €3,181–€3,231 for Montagoe Ensuite.",
    minEur: 862,
    maxEur: 3231,
    referenceYear: 2026,
    source: TODO_SOBRE_TML_SOURCE,
  },
  {
    id: "gj-hotel-packages",
    name: "Global Journey Hotel Packages (Brussels & Antwerp)",
    summary:
      "Hotel Packages bundle a Full Madness Pass, hotel stay and daily festival transfers (no international flight or train). In the 2026 sale, Friday–Monday packages started at €880 per person before fees (€909 after the 3.4% booking fee) at hostel level (Meininger Brussels City Center), €917–€984.50 for Bronze, €1,084.50 for Silver, €1,168.50 for Concept, €1,229 for Gold and €1,285 for Experience Hotel in Antwerp. Thursday–Monday packages ranged from €959 to €1,487.50.",
    minEur: 880,
    maxEur: 1487.5,
    referenceYear: 2026,
    source: TODO_SOBRE_TML_SOURCE,
  },
  {
    id: "gj-train-packages",
    name: "Global Journey Train Packages (Amsterdam, Paris, Düsseldorf, London)",
    summary:
      "Train Packages bundle return train travel, Full Madness Pass and DreamVille or hotel accommodation. In the 2026 sale, the Amsterdam Party Train (Thursday–Monday) + DreamVille started at €1,158 per person for Magnificent Greens up to €3,477 for Ensuite.",
    minEur: 1158,
    maxEur: 3477,
    referenceYear: 2026,
    source: TODO_SOBRE_TML_SOURCE,
  },
  {
    id: "gj-flight-packages",
    name: "Global Journey Flight Packages (European departures)",
    summary:
      "Flight Packages bundle return flights, Full Madness Pass and DreamVille or hotel accommodation. In the 2026 sale, European departures such as Madrid and Barcelona (Thursday–Monday) + DreamVille Magnificent Greens started at €1,154–€1,164 per person (up to €3,483 for Ensuite), Barcelona Flight + Hotel ranged from €1,396 to €1,944, and Ibiza Party Flight + DreamVille started at €1,486 up to €3,805. Long-haul intercontinental flights cost more and depend on departure city.",
    minEur: 1154,
    maxEur: 3805,
    referenceYear: 2026,
    source: TODO_SOBRE_TML_SOURCE,
  },
  {
    id: "gj-experience-packages",
    name: "Global Journey Experience Packages (Discover Belgium, Discover Europe, Surprise, Youth, Wellbeing)",
    summary:
      "In the 2026 sale, Discover Belgium + DreamVille started at €1,332 per person (Magnificent Greens) up to €3,651 (Ensuite); Discover Europe (3–5 cities) started around €2,300–€2,500 per person; Youth (under-26) was €1,945 (1P) / €3,180 (2P); Love Tomorrow €2,378 (€2,740 Comfort); Belgian Grand Prix €2,583 (€2,945 Comfort); Wellbeing €2,895 (€3,257 Comfort); and Surprise Package (Weekend 2) was €4,704 (1P) / €7,085 (2P).",
    minEur: 1332,
    maxEur: 7085,
    referenceYear: 2026,
    source: TODO_SOBRE_TML_SOURCE,
  },
];

export const globalJourneyEstimates: readonly GlobalJourneyEstimate[] = rawGlobalJourneyEstimates.map((entry) =>
  globalJourneyEstimateSchema.parse(entry),
);
