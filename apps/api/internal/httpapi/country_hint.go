package httpapi

import (
	"context"
	"strings"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/observability"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

// withCountryHint records a Tenant's server's hint of where the people in a new Episode are, so it is
// placed near them rather than near the server. Only a backend caller is trusted with it: a person's own
// device is placed by the edge's country alone, so it cannot pick its node. A hint the table does not know
// never fails the request: the Episode is placed as if none were given, and a warning names the hint.
func withCountryHint(ctx context.Context, tenantID, spaceID utilities.ID, hint string) context.Context {
	if hint == "" || !backendCaller(ctx) {
		return ctx
	}
	code, recognized := normalizeCountryHint(hint)
	if !recognized {
		observability.RequestLogger(ctx).WarnContext(ctx, "Unrecognized country hint on a new Episode", "event", "chalk_sfu.country_hint_unrecognized",
			"tenant_id", tenantID.String(), "space_id", spaceID.String(), "country_hint", safeCountryHint(hint))
		return ctx
	}
	if code == "" {
		return ctx
	}
	return mediaplane.WithCallerCountry(ctx, code)
}

// normalizeCountryHint turns an ISO 3166-1 alpha-2 or alpha-3 code, an English country name, or a common
// short form such as KSA, UAE, UK or USA into the alpha-2 code, ignoring case and extra spaces. An empty
// hint and Cloudflare's XX (unknown) and T1 (Tor) are recognized as no country, so code is empty.
func normalizeCountryHint(raw string) (code string, recognized bool) {
	key := countryKey(raw)
	switch key {
	case "", "xx", "t1":
		return "", true
	}
	code, recognized = countryHints[key]
	return code, recognized
}

// countryKey lowercases s, collapses its spaces, and drops a leading "the", so "  The  Netherlands" and
// "netherlands" meet.
func countryKey(s string) string {
	key := strings.ToLower(strings.Join(strings.Fields(s), " "))
	return strings.TrimPrefix(key, "the ")
}

// safeCountryHint keeps a hint fit for a log line: printable ASCII only, at most 32 characters.
func safeCountryHint(hint string) string {
	var out strings.Builder
	for _, r := range hint {
		if out.Len() == 32 {
			break
		}
		if r >= 0x20 && r < 0x7f {
			out.WriteRune(r)
		} else {
			out.WriteByte('?')
		}
	}
	return out.String()
}

// countryHints maps each key countryKey makes from a code, a name or an alias to its alpha-2 code.
var countryHints = countryHintTable(countryNames, countryAliases)

func countryHintTable(table string, aliases map[string]string) map[string]string {
	hints := make(map[string]string, 1024)
	for line := range strings.Lines(table) {
		fields := strings.SplitN(strings.TrimSpace(line), " ", 3)
		if len(fields) < 3 {
			continue
		}
		alpha2 := fields[0]
		hints[countryKey(alpha2)] = alpha2
		hints[countryKey(fields[1])] = alpha2
		for name := range strings.SplitSeq(fields[2], "|") {
			hints[countryKey(name)] = alpha2
		}
	}
	for alias, alpha2 := range aliases {
		hints[countryKey(alias)] = alpha2
	}
	return hints
}

// countryAliases are the short forms people write for a country more often than its codes.
var countryAliases = map[string]string{
	"KSA":              "SA",
	"UAE":              "AE",
	"UK":               "GB",
	"U.K.":             "GB",
	"Great Britain":    "GB",
	"Britain":          "GB",
	"England":          "GB",
	"Scotland":         "GB",
	"Wales":            "GB",
	"Northern Ireland": "GB",
	"US":               "US",
	"U.S.":             "US",
	"U.S.A.":           "US",
	"Holland":          "NL",
	"Emirates":         "AE",
}

// countryNames lists every ISO 3166-1 country: its alpha-2 and alpha-3 codes, then its English names
// separated by "|", the ISO short name and the everyday name where they differ. XK is Kosovo, which ISO
// leaves to users and Cloudflare sends.
const countryNames = `
AD AND Andorra
AE ARE United Arab Emirates
AF AFG Afghanistan
AG ATG Antigua and Barbuda|Antigua & Barbuda
AI AIA Anguilla
AL ALB Albania
AM ARM Armenia
AO AGO Angola
AQ ATA Antarctica
AR ARG Argentina
AS ASM American Samoa
AT AUT Austria
AU AUS Australia
AW ABW Aruba
AX ALA Åland Islands|Aland Islands
AZ AZE Azerbaijan
BA BIH Bosnia and Herzegovina|Bosnia & Herzegovina|Bosnia
BB BRB Barbados
BD BGD Bangladesh
BE BEL Belgium
BF BFA Burkina Faso
BG BGR Bulgaria
BH BHR Bahrain
BI BDI Burundi
BJ BEN Benin
BL BLM Saint Barthélemy|Saint Barthelemy|St. Barthélemy|St. Barthelemy
BM BMU Bermuda
BN BRN Brunei Darussalam|Brunei
BO BOL Bolivia (Plurinational State of)|Bolivia
BQ BES Bonaire, Sint Eustatius and Saba|Caribbean Netherlands
BR BRA Brazil
BS BHS Bahamas
BT BTN Bhutan
BV BVT Bouvet Island
BW BWA Botswana
BY BLR Belarus
BZ BLZ Belize
CA CAN Canada
CC CCK Cocos (Keeling) Islands|Cocos Islands
CD COD Congo, Democratic Republic of the|Democratic Republic of the Congo|DR Congo|DRC|Congo - Kinshasa
CF CAF Central African Republic
CG COG Congo|Republic of the Congo|Congo - Brazzaville
CH CHE Switzerland
CI CIV Côte d'Ivoire|Côte d’Ivoire|Cote d'Ivoire|Cote d’Ivoire|Ivory Coast
CK COK Cook Islands
CL CHL Chile
CM CMR Cameroon
CN CHN China
CO COL Colombia
CR CRI Costa Rica
CU CUB Cuba
CV CPV Cabo Verde|Cape Verde
CW CUW Curaçao|Curacao
CX CXR Christmas Island
CY CYP Cyprus
CZ CZE Czechia|Czech Republic
DE DEU Germany
DJ DJI Djibouti
DK DNK Denmark
DM DMA Dominica
DO DOM Dominican Republic
DZ DZA Algeria
EC ECU Ecuador
EE EST Estonia
EG EGY Egypt
EH ESH Western Sahara
ER ERI Eritrea
ES ESP Spain
ET ETH Ethiopia
FI FIN Finland
FJ FJI Fiji
FK FLK Falkland Islands (Malvinas)|Falkland Islands
FM FSM Micronesia (Federated States of)|Micronesia
FO FRO Faroe Islands
FR FRA France
GA GAB Gabon
GB GBR United Kingdom of Great Britain and Northern Ireland|United Kingdom
GD GRD Grenada
GE GEO Georgia
GF GUF French Guiana
GG GGY Guernsey
GH GHA Ghana
GI GIB Gibraltar
GL GRL Greenland
GM GMB Gambia
GN GIN Guinea
GP GLP Guadeloupe
GQ GNQ Equatorial Guinea
GR GRC Greece
GS SGS South Georgia and the South Sandwich Islands|South Georgia & South Sandwich Islands
GT GTM Guatemala
GU GUM Guam
GW GNB Guinea-Bissau
GY GUY Guyana
HK HKG Hong Kong|Hong Kong SAR China
HM HMD Heard Island and McDonald Islands|Heard & McDonald Islands
HN HND Honduras
HR HRV Croatia
HT HTI Haiti
HU HUN Hungary
ID IDN Indonesia
IE IRL Ireland
IL ISR Israel
IM IMN Isle of Man
IN IND India
IO IOT British Indian Ocean Territory
IQ IRQ Iraq
IR IRN Iran (Islamic Republic of)|Iran
IS ISL Iceland
IT ITA Italy
JE JEY Jersey
JM JAM Jamaica
JO JOR Jordan
JP JPN Japan
KE KEN Kenya
KG KGZ Kyrgyzstan
KH KHM Cambodia
KI KIR Kiribati
KM COM Comoros
KN KNA Saint Kitts and Nevis|St. Kitts & Nevis
KP PRK Korea (Democratic People's Republic of)|North Korea
KR KOR Korea, Republic of|South Korea|Korea
KW KWT Kuwait
KY CYM Cayman Islands
KZ KAZ Kazakhstan
LA LAO Lao People's Democratic Republic|Laos
LB LBN Lebanon
LC LCA Saint Lucia|St. Lucia
LI LIE Liechtenstein
LK LKA Sri Lanka
LR LBR Liberia
LS LSO Lesotho
LT LTU Lithuania
LU LUX Luxembourg
LV LVA Latvia
LY LBY Libya
MA MAR Morocco
MC MCO Monaco
MD MDA Moldova, Republic of|Moldova
ME MNE Montenegro
MF MAF Saint Martin (French part)|Saint Martin|St. Martin
MG MDG Madagascar
MH MHL Marshall Islands
MK MKD North Macedonia|Macedonia
ML MLI Mali
MM MMR Myanmar|Burma|Myanmar (Burma)
MN MNG Mongolia
MO MAC Macao|Macau|Macau SAR China
MP MNP Northern Mariana Islands
MQ MTQ Martinique
MR MRT Mauritania
MS MSR Montserrat
MT MLT Malta
MU MUS Mauritius
MV MDV Maldives
MW MWI Malawi
MX MEX Mexico
MY MYS Malaysia
MZ MOZ Mozambique
NA NAM Namibia
NC NCL New Caledonia
NE NER Niger
NF NFK Norfolk Island
NG NGA Nigeria
NI NIC Nicaragua
NL NLD Netherlands, Kingdom of the|Netherlands
NO NOR Norway
NP NPL Nepal
NR NRU Nauru
NU NIU Niue
NZ NZL New Zealand
OM OMN Oman
PA PAN Panama
PE PER Peru
PF PYF French Polynesia
PG PNG Papua New Guinea
PH PHL Philippines
PK PAK Pakistan
PL POL Poland
PM SPM Saint Pierre and Miquelon|St. Pierre & Miquelon
PN PCN Pitcairn|Pitcairn Islands
PR PRI Puerto Rico
PS PSE Palestine, State of|Palestine|Palestinian Territories
PT PRT Portugal
PW PLW Palau
PY PRY Paraguay
QA QAT Qatar
RE REU Réunion|Reunion
RO ROU Romania
RS SRB Serbia
RU RUS Russian Federation|Russia
RW RWA Rwanda
SA SAU Saudi Arabia|Kingdom of Saudi Arabia
SB SLB Solomon Islands
SC SYC Seychelles
SD SDN Sudan
SE SWE Sweden
SG SGP Singapore
SH SHN Saint Helena, Ascension and Tristan da Cunha|Saint Helena|St. Helena
SI SVN Slovenia
SJ SJM Svalbard and Jan Mayen|Svalbard & Jan Mayen
SK SVK Slovakia
SL SLE Sierra Leone
SM SMR San Marino
SN SEN Senegal
SO SOM Somalia
SR SUR Suriname
SS SSD South Sudan
ST STP Sao Tome and Principe|São Tomé and Príncipe|São Tomé & Príncipe
SV SLV El Salvador
SX SXM Sint Maarten (Dutch part)|Sint Maarten
SY SYR Syrian Arab Republic|Syria
SZ SWZ Eswatini|Swaziland
TC TCA Turks and Caicos Islands|Turks & Caicos Islands
TD TCD Chad
TF ATF French Southern Territories
TG TGO Togo
TH THA Thailand
TJ TJK Tajikistan
TK TKL Tokelau
TL TLS Timor-Leste|East Timor
TM TKM Turkmenistan
TN TUN Tunisia
TO TON Tonga
TR TUR Türkiye|Turkiye|Turkey
TT TTO Trinidad and Tobago|Trinidad & Tobago
TV TUV Tuvalu
TW TWN Taiwan, Province of China|Taiwan
TZ TZA Tanzania, United Republic of|Tanzania
UA UKR Ukraine
UG UGA Uganda
UM UMI United States Minor Outlying Islands|U.S. Outlying Islands
US USA United States of America|United States
UY URY Uruguay
UZ UZB Uzbekistan
VA VAT Holy See|Vatican City
VC VCT Saint Vincent and the Grenadines|St. Vincent & Grenadines
VE VEN Venezuela (Bolivarian Republic of)|Venezuela
VG VGB Virgin Islands (British)|British Virgin Islands
VI VIR Virgin Islands (U.S.)|U.S. Virgin Islands
VN VNM Viet Nam|Vietnam
VU VUT Vanuatu
WF WLF Wallis and Futuna|Wallis & Futuna
WS WSM Samoa
XK XKX Kosovo
YE YEM Yemen
YT MYT Mayotte
ZA ZAF South Africa
ZM ZMB Zambia
ZW ZWE Zimbabwe
`
