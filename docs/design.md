# Aera — Design System (as coded)

> Extracted from the actual Flutter code at commit `6c35294`: `lib/core/theme/` (`aera_colors.dart`, `aera_typography.dart`, `aera_spacing.dart`, `aera_radii.dart`, `aera_theme.dart`) and `lib/core/widgets/`. Where the code has no token or rule, this document says so — nothing here is invented. The final section is **guidance for the V1 UX pass**, clearly separated from current state.
>
> Note: `docs/screens/` in the repo contains only a Stitch project zip (`stitch_new_project_initiation.zip`) — there are no per-screen spec files to extract rules from at this commit. Screen behaviour truth is the Flutter code itself.

## 1. Foundations

- **Framework:** Material 3 (`useMaterial3: true`), **light theme only** in code (`AeraTheme.lightTheme` is the only theme defined — there is no dark theme in the codebase today).
- **Font:** Inter throughout (bundled family name `Inter` in the theme; typography tokens are built with `GoogleFonts.inter`).

## 2. Colors (`AeraColors`)

### Brand / ink / surfaces
| Token | Value | Role |
|---|---|---|
| `ink` | `#151917` | Primary text |
| `inkSoft` | `#343B37` | Secondary text |
| `canvas` | `#F6F5F1` | Scaffold background |
| `surface` | `#FFFFFF` | Cards, sheets |
| `surfaceSubtle` | `#EEF0EC` | Subtle fills |
| `line` | `#DCE0DB` | Borders, dividers |
| `scrim` | `#151917` | Overlay scrim base |

### Accent (deep teal-green)
| Token | Value |
|---|---|
| `accent` | `#1E5A58` |
| `accentSoft` | `#E0EEEB` |
| `accentDeep` | `#12403F` |

### Semantic
| Token | Value | Soft |
|---|---|---|
| `success` | `#2F7D5A` | `#E5F2EA` |
| `warning` | `#9A6A22` | `#F8EEDB` |
| `danger` | `#A84A46` | `#F7E8E7` |
| `info` | `#4D6882` | `#E9EFF5` |

### Material container scale (also in code)
`surfaceDim #D8DBD7`, `surfaceBright #F7FAF6`, `surfaceContainerLowest #FFFFFF`, `surfaceContainerLow #F1F4F1`, `surfaceContainer #ECEFEB`, `surfaceContainerHigh #E6E9E5`, `surfaceContainerHighest #E0E3E0`; Material primary set: `primary #004240`, `onPrimary #FFFFFF`, `primaryContainer #1E5A58`, `onPrimaryContainer #96CFCC`, `primaryFixed #B3EDEA`, `primaryFixedDim #97D1CE`; secondary: `secondary #59605B`, `secondaryContainer #DAE1DB`, `onSecondaryContainer #5D6460`, `secondaryFixed #DDE4DE`; tertiary: `tertiary #5A2F19`.

### Theme wiring (as coded in `aera_theme.dart`)
- `colorScheme.primary = accent`, `onPrimary = surface`, `primaryContainer = accentSoft`, `onPrimaryContainer = accentDeep`, `error = danger`, `outline = line`.
- AppBar: transparent background, elevation 0, title in `h3`, ink icons.
- Cards: `surface` background, elevation 0, `borderLg` radius, 1px `line` border, margin 0.
- Inputs: filled with `surface`, padding 16×14, `borderMd` radius, 1px `line` border.
- Dividers: `line`, thickness 1.

## 3. Typography (`AeraTypography`, Inter)

| Token | Size | Weight | Line height | Letter spacing | Color |
|---|---|---|---|---|---|
| `display` | 36 | 700 | 1.08 | −3% | ink |
| `h1` | 30 | 700 | 1.12 | −2.5% | ink |
| `h2` | 24 | 600 | 1.20 | −2% | ink |
| `h3` | 18 | 600 | 1.25 | −1% | ink |
| `body` | 16 | 400 | 1.50 | — | ink |
| `bodyMedium` | 14 | 500 | 1.45 | — | inkSoft |
| `bodySm` | 14 | 400 | 1.45 | — | inkSoft |
| `label` | 12 | 600 | 1.25 | +1% | inkSoft |
| `labelUpper` | 11 | 700 | 1.20 | +8% (uppercase use) | inkSoft |
| `money` | 28 | 700 | 1.05 | −2.5% | ink |

Mapped onto Material's TextTheme in `aera_theme.dart` (displayLarge→display, headlineLarge→h1, headlineMedium→h2, headlineSmall→h3, bodyLarge→body, bodyMedium→bodyMedium, bodySmall→bodySm, labelLarge→label, labelMedium→labelUpper). **There is no token for small/caption text below 11px, and no separate monospace/numeric token** — money uses the `money` token above.

## 4. Spacing (`AeraSpacing`) — 4px base scale

`s1 4 · s2 8 · s3 12 · s4 16 · s5 20 · s6 24 · s7 28 · s8 32 · s10 40 · s12 48 · s16 64`. No other spacing tokens exist; values outside this scale in widgets are ad-hoc and should be migrated to tokens when touched.

## 5. Radii (`AeraRadii`)

`xs 6 · sm 10 · md 14 · lg 18 · xl 24 · full 999`, each with a matching `BorderRadius` constant (`borderXs` … `borderFull`). Cards use `lg`; inputs use `md` (as wired in the theme).

## 6. Shared components (`lib/core/widgets/`)

The shared widget library is deliberately small — these are the sanctioned building blocks:

| Widget | Purpose |
|---|---|
| `AeraButton` | Primary actions |
| `AeraCard` | Card container (theme card style) |
| `AeraMetricCard` | Dashboard metric display (pairs with the `money`/headline type tokens) |
| `AeraStatusChip` | Status pills for job/quote/invoice/request states |
| `AeraTextField` | Text input (theme input style) |
| `AeraAppBar` | App bar |
| `AeraBottomNav` | Bottom navigation |
| `TextPromptDialog` | Simple text-entry dialog |

**Honest gaps (no token/rule in code):** no defined elevation/shadow scale beyond "cards are flat (elevation 0, 1px border)"; no icon-size scale; no animation/motion duration tokens; no dark theme; no defined minimum touch-target token. Feature screens (`lib/features/*/`) contain additional local widgets that are not part of the shared library — treat them as screen-specific, not system components.

## 7. Screen inventory (from `lib/features/`)

auth · onboarding · dashboard (owner home) · calendar · customers · jobs · requests · quotes · invoices · technician (field execution) · field · team · settings · portal (customer-facing surfaces in-app/web) · ai (parked) · more. Navigation is `go_router` with a route guard (`lib/core/router/`); the app scaffold provides the bottom-nav shell.

---

## 8. GUIDANCE — V1 UX clean-up pass (NOT current state)

This section is a locked product decision (Dec 2026), not a description of today's UI. It is a **clean-up pass, not a redesign**: colors, typography, logo and the token system above do not change.

Principles:
1. **Fewest taps** — the technician job screen is one screen: job, customer, problem, and the big actions (start, photos, notes, parts, complete) without hunting through menus.
2. **Big targets for field conditions** — gloves, sunlight, one hand. If a target would fail with gloves on, it fails the pass.
3. **State always visible** — especially offline: a tech must always be able to see "saved on phone, will sync" vs "synced". (The offline capability itself is a planned build — see `phases.md`.)
4. **Owner home in 5 seconds** — today's jobs + the five owner numbers, readable at a glance at 10pm.
5. **Plain words** — no jargon anywhere; the QuickBooks/Xero connect flow must read like instructions to a person, not a developer ("Connect QuickBooks — we'll copy your customers and invoices across. Nothing is changed in QuickBooks.").
6. **Dispatch board for re-cutting the day** — same-day emergencies first-class: reassign/reschedule in the flow of work, not in a settings-like screen.
7. **Portal polish only** — the customer portal already works; this pass is wording, spacing and clarity, not new portal features.

Explicitly out of the pass: new brand identity, new design system, animations for decoration, touching screens that already work.
