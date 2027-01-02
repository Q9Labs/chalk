package chalksfu

import (
	"slices"
	"strings"
)

// regionRanks orders the nodes for a caller from country, for placement to try nearest first. A node
// in the first region of the country's nearestRegions entry ranks 0, the next 1, and so on; a node in
// a region the entry does not name ranks after those, and a node with no region, such as a demand window
// node a one-region controller opened, last. A caller whose country is unknown, or missing from the table,
// counts as near the fleet's home: CHALK_SFU_HOME_REGION, else the first static standing node's region, so
// placement stays where it was before regions. When that
// caller has no home region to be near, because the first standing node has none, or no node names a
// region, every node ranks the same, and placement is exactly what it was.
func (f *Fleet) regionRanks(country string) func(*Adapter) int {
	near, known := nearestRegions[country]
	switch {
	case known:
	case f.config.HomeRegion != "":
		near = []string{f.config.HomeRegion}
	case len(f.nodes) > 0 && f.nodes[0].region != "":
		near = []string{f.nodes[0].region}
	}
	if len(near) == 0 {
		return func(*Adapter) int { return 0 }
	}
	return func(node *Adapter) int {
		if node.region == "" {
			return len(near) + 1
		}
		if index := slices.Index(near, node.region); index >= 0 {
			return index
		}
		return len(near)
	}
}

// beats reports whether a node with room beats the pick so far. Standing nodes come first in
// placement order, so an unbooked class keeps a standing pick over any window node with no region.
// A window node with a region and a standing node compare by how near their regions are alone, the
// standing node winning a tie, so a region's standing nodes fill before its window nodes.
func beats(unbooked bool, pick, next placementSelection) bool {
	switch {
	case pick.node == nil:
		return true
	case next.regional != pick.regional && next.window != pick.window:
		if next.regional {
			return next.near < pick.near
		}
		return next.near <= pick.near
	case unbooked && next.window != pick.window:
		return pick.window
	case next.rank != pick.rank:
		return next.rank < pick.rank
	case !unbooked:
		return next.free < pick.free
	}
	return next.free > pick.free
}

// better is the window pick when it beats the standing pick, else the standing pick.
func better(unbooked bool, standing, window placementSelection) placementSelection {
	if window.node != nil && beats(unbooked, standing, window) {
		return window
	}
	return standing
}

func placementKind(window bool) int {
	if window {
		return 1
	}
	return 0
}

// pick takes next's node, keeping what the selection noted about the nodes it left out.
func (selection *placementSelection) pick(next placementSelection) {
	selection.node, selection.load, selection.free, selection.rank, selection.near = next.node, next.load, next.free, next.rank, next.near
	selection.window, selection.regional = next.window, next.regional
}

// regionRank is the rank a node's region gives it for a class. An unbooked class may grow past its
// guess, so its region preference holds only while the node keeps room to spare: past that, every
// node ranks alike and most room decides.
func (load nodeLoad) regionRank(near, fit, expected int, unbooked bool) int {
	if unbooked && fit-load.reservation(expected) < spareRoom {
		return noRegionPreference
	}
	return near
}

// nearestRegion is the region of the node nearest the caller by rank, empty when no node names one. A
// refused call records it, so the window controller opens room where the call would have gone.
// It holds f.mu.
func (f *Fleet) nearestRegion(rank func(*Adapter) int) string {
	var nearest *Adapter
	for _, node := range f.placementOrder {
		if node.region != "" && (nearest == nil || rank(node) < rank(nearest)) {
			nearest = node
		}
	}
	if nearest == nil {
		return ""
	}
	return nearest.region
}

// nearestRegions lists, for each caller country (ISO 3166, as Cloudflare's CF-IPCountry gives it),
// DigitalOcean regions from the lowest round trip to the highest. Only regions the fleet runs nodes in
// matter: the rest are skipped. A node in a region a list leaves out ranks after the listed ones, so a
// node at another provider works at once and joins a list when it should win there.
//
// Pakistan, the UAE and Oman reach Singapore fastest, while Saudi Arabia, Egypt, Turkey, Europe and
// America reach Frankfurt fastest: see docs/operators/sfu-regions.md for the measurements behind each group.
var nearestRegions = regionTable(regionGroups)

var regionGroups = map[string]string{
	// South Asia west of India.
	"PK AF": "sgp1 fra1 blr1 ams3 lon1",
	// India and its neighbours.
	"IN BD LK NP BT MV": "blr1 sgp1 fra1 ams3 lon1",
	// South-east Asia.
	"SG MY ID TH VN PH KH LA MM BN TL": "sgp1 blr1 syd1 fra1",
	// East Asia.
	"CN HK MO TW JP KR MN": "sgp1 sfo3 syd1 blr1 fra1",
	// Oceania.
	"AU NZ PG FJ": "syd1 sgp1 sfo3",
	// The lower Gulf, whose cables run east: Singapore beats Frankfurt by about 40 ms.
	"AE OM BH": "sgp1 fra1 blr1 ams3 lon1",
	// Qatar reaches Bangalore fastest, then Frankfurt.
	"QA": "blr1 fra1 ams3 lon1 sgp1",
	// Saudi Arabia, the Levant, Iraq and Iran.
	"SA YE IQ JO LB SY PS IL IR": "fra1 ams3 lon1 blr1 sgp1",
	// Kuwait and Turkey reach Singapore before Bangalore (158 and 191 ms against 220 and 238).
	"KW TR": "fra1 ams3 lon1 sgp1 blr1",
	// Egypt and the rest of Africa.
	"EG LY SD MA DZ TN NG GH CI SN CM KE ET TZ UG RW ZA ZW ZM MZ AO BW NA MU": "fra1 ams3 lon1 blr1 sgp1",
	// The British Isles.
	"GB IE": "lon1 ams3 fra1 nyc3",
	// The Low Countries.
	"NL BE LU": "ams3 fra1 lon1",
	// The rest of Europe, the Caucasus and Central Asia.
	"DE AT CH FR IT ES PT DK SE NO FI IS PL CZ SK HU SI HR BA RS ME MK AL GR BG RO MD UA BY LT LV EE RU CY MT GE AM AZ KZ UZ TM KG TJ": "fra1 ams3 lon1 blr1 sgp1",
	// North America.
	"US CA": "nyc3 nyc1 tor1 atl1 sfo3 lon1 ams3 fra1",
	// Latin America.
	"MX GT HN SV NI CR PA CU DO JM PR CO VE EC PE BO CL AR UY PY BR": "atl1 nyc3 nyc1 sfo3 tor1 lon1 fra1",
}

func regionTable(groups map[string]string) map[string][]string {
	table := map[string][]string{}
	for countries, regions := range groups {
		for _, country := range strings.Fields(countries) {
			table[country] = strings.Fields(regions)
		}
	}
	return table
}
