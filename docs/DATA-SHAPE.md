# Inmate record shape — measured

Generated 2026-12-13T16:53:12.081Z from `data/snapshots/full-2026-12-13`.
8327 rows, 8327 unique MDOC numbers. The site reported the same unique total, so this is a complete snapshot.

## Size and identity

| Property | Value |
|---|---|
| Rows in snapshot | 8327 |
| Raw rows in file (with page overlap) | 8328 |
| Unique MDOC numbers | 8327 |
| Duplicates removed | 1 |
| MDOC number digits | 1 digits: 1, 2 digits: 5, 3 digits: 51, 4 digits: 320, 5 digits: 2599, 6 digits: 5351 |
| MDOC number range | 8 – 181456 |
| Same-name groups (different MDOC) | 14 groups, 28 rows |
| Rows with a photo | 89.6% |

## Custody split

This is the number that sets the genesis mint.

| Canonical status | Rows |
|---|---|
| `community` | 5795 |
| `incarcerated` | 2532 |

### Where the incarcerated rows are

| Facility | Inmates |
|---|---|
| Facility - Maine State Prison | 951 |
| Facility - Mountain View Correctional Facility | 408 |
| Facility - Maine Correctional Center | 282 |
| Facility - Bolduc Correctional Facility | 222 |
| Facility - Maine Correctional Center - Women's Services | 107 |
| Facility - Southern Maine Women's ReEntry Center | 102 |
| Community - Bangor (Main Office), Adult | 62 |
| Community - Portland (Main Office) | 58 |
| Community - Lewiston (Main Office), Adult | 57 |
| Facility - Downeast Correctional Facility | 47 |

## Fields

| Field | Present | Distinct | Max length | Samples |
|---|---|---|---|---|
| `mdoc_number` | 100.0% | 8327 | 6 | `56771`, `19569`, `61189`, `173267`, `1929` |
| `name` | 100.0% | 8313 | 41 | `Abbott, Courtney Danielle`, `Abbott, Matthew A.`, `Abbott, Tiffany M`, `Abbott, Tyson Michael Austin`, `Abbott, Vincent Andrew` |
| `photo_path` | 100.0% | 7464 | 67 | `/online/correctionssearch/images/m`, `/online/correctionssearccorrection`, `/online/correctionssearch/images/m`, `/online/correctionssearch/images/m`, `/online/correctionssearch/images/m` |
| `status` | 100.0% | 15 | 45 | `In Community Warrant Absconded`, `In Community Pending Violation`, `Incarcerated Incarcerated`, `In Community Probation`, `Incarcerated Interstate Active Det` |
| `date_of_birth` | 100.0% | 6370 | 10 | `6/22/1983`, `10/30/1967`, `8/22/1984`, `11/23/2005`, `12/6/1973` |
| `race` | 100.0% | 7 | 35 | `White`, `Black or African American`, `Native American`, `Asian`, `Unknown` |
| `gender` | 100.0% | 3 | 1 | `F`, `M`, `U` |
| `earliest_release_date` | 97.6% | 1995 | 10 | `11/27/2027`, `10/19/2027`, `12/8/2029`, `8/7/2027`, `3/10/2027` |
| `location` | 100.0% | 34 | 55 | `Community - Lewiston (Main Office)`, `Community - Farmington, Adult`, `Community - Ellsworth, Adult`, `Facility - Maine State Prison`, `Facility - Maine Correctional Cent` |
| `detail_path` | 100.0% | 8327 | 29 | `detail.pl?mdoc_number1=56771`, `detail.pl?mdoc_number1=19569`, `detail.pl?mdoc_number1=61189`, `detail.pl?mdoc_number1=173267`, `detail.pl?mdoc_number1=1929` |

## Status cell

The cell is `<status> <flag>`. One column, two meanings — split it on parse.

| Raw cell value | Rows |
|---|---|
| `In Community Probation` | 3916 |
| `Incarcerated Incarcerated` | 2055 |
| `In Community Warrant Absconded` | 890 |
| `In Community Pending Violation` | 391 |
| `Incarcerated Pending Violation - Incarcerated` | 335 |
| `In Community Interstate Compact In` | 237 |
| `In Community Interstate Compact Out` | 233 |
| `In Community County Jail` | 96 |
| `Incarcerated SCCP` | 76 |
| `Incarcerated Interstate Active Detainer` | 49 |
| `In Community Partial Revocation - County Jail` | 24 |
| `Incarcerated Committed - In Custody` | 11 |
| `In Community Parole` | 8 |
| `Incarcerated Boarder` | 5 |
| `Incarcerated Interstate Active Detainer Out` | 1 |

### Flag part

| Flag | Rows |
|---|---|
| `Probation` | 3916 |
| `none` | 2055 |
| `Warrant Absconded` | 890 |
| `Pending Violation` | 391 |
| `Pending Violation - Incarcerated` | 335 |
| `Interstate Compact In` | 237 |
| `Interstate Compact Out` | 233 |
| `County Jail` | 96 |
| `SCCP` | 76 |
| `Interstate Active Detainer` | 49 |
| `Partial Revocation - County Jail` | 24 |
| `Committed - In Custody` | 11 |
| `Parole` | 8 |
| `Boarder` | 5 |
| `Interstate Active Detainer Out` | 1 |

## Names

| Shape | Rows |
|---|---|
| last, first middle | 7653 |
| last, first | 485 |
| last, first middle extra | 158 |
| last, suffix, first middle | 31 |

Names carrying a suffix ("Last, Jr., First Middle"): `Beaulieu, II, Charles Richard`, `Beaulieu, Jr., Roger Joseph`, `Bibeau, Jr., Stephen Onil`, `Campbell, III, Larkin Hilton-Thomas`, `Comeau, Jr., Joseph Stanley`, `Cushman, III, Robert M`

Parsing rule: split on comma. 2 parts = last + rest. 3 parts = last, suffix, rest.

Name collisions exist, so a name is not an identity:

- `Anderson, Sean Thomas` — 2 different MDOC numbers
- `Auger, Robert Paul` — 2 different MDOC numbers
- `Creamer, Rocky Lee` — 2 different MDOC numbers
- `Fraser, Timothy Patrick` — 2 different MDOC numbers
- `Harmon, John David` — 2 different MDOC numbers

## Dates

| Property | Value |
|---|---|
| DOB parsed | 8327 / 8327, 1933-10-23 .. 2026-09-04 |
| Release date present | 8131 / 8327 (97.6%) |
| Release date range | 2026-12-13 .. 2203-10-28 |
| Release date in the past | 2 rows |
| Release date after 2100 | 18 rows (life sentences) |

## Photos

89.6% of rows have a real photo under `/online/correctionssearch/images/mdoc_photos/<mdoc>.jpg`.
The rest point at `/online/correctionssearch/images/no_photo_icon.gif`, which the site serves from a misspelled path. Do not mirror or serve these images.

## Canonical record

Proposed shape for the store layer. Names and the raw MDOC number stay out of anything published.

```ts
type Custody = "incarcerated" | "community";

interface InmateRow {
  mdoc_number: number;                  // 1-6 digits, the stable key
  person_key: string;                   // sha256(pepper + mdoc_number), the only public id
  name: { last: string; suffix: string | null; first: string; middle: string | null };
  custody: Custody;                     // from the status cell prefix
  flag: string | null;                  // "Probation", "Warrant Absconded", "Pending Violation", ...
  has_warrant: boolean;                 // flag = "Warrant Absconded"
  date_of_birth: string | null;         // ISO date
  earliest_release_date: string | null; // ISO date; 2.4% null, some past 2100
  facility: string;                     // location cell, 34 distinct values
  facility_kind: "state" | "community"; // "Facility -" or "Community -" prefix
  race: string;
  gender: "M" | "F" | "U";
  has_photo: boolean;                   // store the flag, never the bytes
}
```

## Notes for the data model

1. **MDOC number is the only stable key.** One name maps to several MDOC numbers, and names are reformatted over time.
2. **Custody is categorical.** A released person stays in the list as `community`, so release is a status change, not a missing row.
3. **The status cell packs a flag.** Split `Incarcerated Pending Violation - Incarcerated` into custody + flag, or the diff will produce false releases.
4. **`Incarcerated` with a `community` location exists** (`Incarcerated SCCP`, 76 rows). Decide which side of the rule these fall on; they are in custody but living in the community.
5. **Dates are unusable as a release signal.** 2.4% are missing, 2 are in the past, and some are past 2100.
6. **Page boundary rows repeat.** The first row of page N+1 is the last row of page N. Deduplicate on MDOC number.
