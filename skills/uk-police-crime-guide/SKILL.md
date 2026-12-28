---
name: uk-police-crime-guide
description: Gates and workflows for the ukcrime_* tools (data.police.uk street crime, police outcomes, stop and search, neighbourhood teams). Use before quoting a count, trend or comparison from them, when tracing what happened to crimes on a street, when breaking stop and search down by ethnicity or outcome, or when an area, month or id choice is unclear.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.3"
---

## Scope

Use these tools for crime near a place, historical force and district totals, police outcomes, stop and search breakdowns, and who polices an address. No key is needed.

Use other sources for Police Scotland crime, court verdicts or sentences, exact incident sites, live incidents and official crime rates. Bring your own population denominators. A neighbourhood’s `population` is usually absent.

## Identifiers

| Id | Where it comes from | What takes it |
|:---|:--------------------|:--------------|
| Force id (`cumbria`, `btp`) | `ukcrime_list_reference` forces; `located_force` in a point or location search's area echo (absent when that lookup failed, which the notice says, or when a location returned no records); `ukcrime_find_neighbourhood` | Every `force` input; names such as "Dyfed-Powys Police" also resolve |
| Neighbourhood id (`LOCC2KES`, `NC04`) | `ukcrime_find_neighbourhood` for a point; `located_neighbourhood` in a point or location search's echo; `ukcrime_list_reference` neighbourhoods with a name filter | Area `neighbourhood` on the three searches, and `ukcrime_find_neighbourhood` by id. Case is forgiven when only one id matches |
| `location_id` | `location.location_id` on API crime and stop records, `crime.location.location_id` on outcomes, or `top_locations` on any search that returns IDs. Whole-force crime files have coordinates only. | Area `location` on all three searches within the API window |
| `persistent_id` (64 hex characters) | A crime or an outcome’s nested `crime`, when available. Anti-social behaviour, early files and some British Transport Police records lack it. | `ukcrime_get_crime_outcomes` rejects numeric IDs. A shared ID can return just one history. Check `persistent_id_shared` and compare category, month and the numeric `id` where available. A collision outside the fetched set can go undetected. Historical IDs may no longer resolve. |

## Gates

1. **Read `notice` even when a count looks plausible.** Another force can contribute records where the local force sent none. Check `ukcrime_list_reference` with `topic: "availability"` and the force before making a comparison. Look at `publication_as_of` and skip unchecked or missing months. Point and polygon samples can miss a boundary, and a station’s territorial force tells you nothing about British Transport Police coverage. Check `btp` separately.
2. **Start with a published month.** Read `latest_month` from availability or omit `month` on a search. Set `month_from` at most 11 months earlier. Only whole-force crimes go back before the rolling 36-month window, to December 2010. Compare like categories across years. Before May 2013, broader groups included `public-disorder-weapons`.
3. **Check each month before interpreting a trend.** For crimes, `by_month[].force_published` can be false even when the count is positive. An absent flag leaves coverage unknown. A small-file warning indicates possible undercoverage even when the flag is true. File size cannot tell you how many crimes are missing. Check `unfiltered_total` or repeat without filters to separate a filter’s zero from an empty source.
4. **Exclude unpublished months from stop and search averages.** Check `by_month[].force_published` and the notice. Use the stop and search publisher list in availability, which can be fresher than the archive.
5. **Choose the right geography.** For a force total, use `ukcrime_search_crimes` with `area: "force"` and its force ID. The total already includes unplaced crimes. For a district, copy a name from `by_district` into `district`. These are census labels within that force file. Former districts can persist, and a district can straddle forces. Treat `(not recorded)` as unknown. Northern Ireland can lack district and outcome values even on mapped rows.
6. **Split a refused area into tiles that do not overlap.** For an area smaller than the one-mile circle, or one too large to answer, search polygons and sum their totals; overlapping rings count the same crime twice.
7. **Outcome names are the latest stage only.** A crime's latest outcome can read "Awaiting court outcome" or "Court result unavailable": the case went to court and the verdict is never published. The "Suspect charged" step before it shows only in the history from `ukcrime_get_crime_outcomes`, so a charge count needs histories.

## Workflows

**Which crimes had one outcome.** Pass `outcome` to list them and read their `persistent_id`s for `ukcrime_get_crime_outcomes`. On `ukcrime_search_crimes` it matches the latest outcome name exactly as `by_outcome` shows it ("Offender given a caution"; "(not recorded)" for crimes with none, which includes all anti-social behaviour); crime records carry no code, so `cautioned` matches nothing there. `ukcrime_search_outcomes` takes a code (`cautioned`) or a name. A value that matches nothing returns zero and the notice lists the values present: copy one. Case and runs of whitespace, underscores, slashes or dashes do not matter. Partial names miss. `total` against `unfiltered_total` gives the share.

**Outcomes over time.** `ukcrime_search_outcomes` takes one month per call with no range, so loop the months. Published outcomes keep moving: a recent month's rows lean to "Awaiting court outcome" and an older month's to "Court result unavailable" and other closed names, so compare outcome mixes only between months of similar age (in `ukcrime_search_crimes` the same drift shows as "Under investigation" dominating recent months). A `ukcrime_search_outcomes` row's own `month` can differ from the month searched, and a crime's earlier steps can be missing there, so read one crime's sequence from `ukcrime_get_crime_outcomes`.

**Crimes on one street.** Search a point or polygon near the street with `street_name_contains` (all three searches take it). Words match in any order and part of a word counts ("Granby St" finds Granby Street; "On or near" is ignored; a value needs a word besides it), so the counts, `top_locations` and the page cover only matching map points. When the notice says the matches span several street names ("high street" also finds Highcross Street), narrow the value or keep only the `location_id` of the street you mean; when it says no street matched, it lists the names present: copy one. Then search area `location` for that id, with `month_from` for a range. For a map, compare `locations_total` with the length of `top_locations` and raise `locations_limit` independently of the row page. Whole-force crime points group by coordinates and provide no location IDs. Several map points can share one name, and a record with no location never matches (so it is refused with area `force_unplaced`). A `street_name` labels an anonymised map point ("On or near Shopping Area"), not where anything happened.

**Stop and search by ethnicity.** Search area `force` (it includes stops the force could not place) over months the force published. Self-defined ethnicity values are full "Group - Subgroup" strings and a filter matches the whole value, ignoring case and separator variants, so sum breakdown rows sharing a group prefix instead of filtering for a group, leaving out "Other ethnic group - Not stated", which is a missing answer, not a group; officer-defined ethnicity is already broad (White, Asian, Black, Other). To cross-tab, read a breakdown unfiltered first, copy a full value into a filter, and read another field's breakdown; a filter that matches nothing returns zero, and the notice lists up to 12 of the values present for each filtered field (the unfiltered breakdown has them all). Some forces leave whole fields blank, which shows as `(not recorded)`; check its share before quoting an outcome or legislation rate.

**Comparing areas.** Use the same months, category and area shape: two points are equal one-mile circles, while neighbourhoods differ in size and rarely publish population. Run each area as its own range call, apply gates 1, 3 and 4 to each, and bring denominators from census data, not this server.
