// A stay request that carries dates, occupancy or a nightly budget needs live rates, which only the travel
// research path can verify. 3 Dec production replay: the local-places shortcut took the dated Indiranagar request
// first and could only answer with unpriced listings (or nothing). Pure and dependency-free so both chat routes
// can call it before any planner loads.
export function isDatedStayResearch(text: string): boolean {
  return /\b(?:hotels?|stays?|resorts?|homestays?|hostels?)\b/i.test(text)
    && /\b\d{1,2}(?:st|nd|rd|th)?\s*(?:to|-|–|until|till)\s*\d{1,2}(?:st|nd|rd|th)?\s+[a-z]{3,9}\b|\b\d{4}-\d{2}-\d{2}\b|\b\d+\s+adults?\b|\bper\s+night\b|\bcheck[\s-]?(?:in|out)\b/i.test(text)
}
