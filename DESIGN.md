# Design System: Bank Indonesia Sandbox — RD-v2 Operator Console
**Project ID:** 13840554066285467443 (Stitch), reference screen `dee64c1d791540069174335632f8cd49` "Overview"

Derived from the final approved Stitch screen, which was generated on the Mercury design language from [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md) (`design-md/mercury`, MIT). This file is the design standard for every RD-v2 frontend: BI, Bank BRI, Bank Mandiri and Bank BCA run the same console, each showing its own Organization.

## 1. Visual Theme & Atmosphere

A private-bank operations room: calm, precise and quietly confident. The working area is a bright, airy near-white canvas framed by a deep ink-violet top bar, so every screen feels bracketed and anchored. Content floats on softly rounded white cards that lift from the canvas by tone, with only a whisper of shadow on the two hero cards. Key performance figures sit on pale lavender cards, which read as "summary" at a glance.

The mood is **airy but information-dense**: large, light-weight hero figures carry the headline numbers, while tables and lists below are compact and tabular. Exactly one saturated colour, Console Indigo, marks the single most important action of a view; everything else whispers in translucent pills and soft ink. There is no decoration: no gradients, glass, illustrations or emoji. Calm comes from restraint, alignment and generous spacing between groups, and the data is the only thing allowed to be loud.

## 2. Color Palette & Roles

### Frame and surfaces
- **Deep Ink-Violet Night** (#171721): the top bar on every screen. Frames the light working area.
- **Raised Night** (#1e1e2a): the search field and pills that sit on the top bar.
- **Near-White Canvas** (#fbfcfd): page background behind all content.
- **Pure White Surface** (#ffffff): content cards, tables, the sidebar, menus and dialogs.
- **Soft Lavender** (#edecfb): KPI summary cards, the active sidebar row, segmented-control tracks and secondary pill fills (also used at 60–80% opacity for hover washes).

### Ink
- **Deep Plum Ink** (#28253b): headings, values, table text, sidebar labels.
- **Muted Violet Ink** (#554e7b): secondary labels, captions, group eyebrows, table headers.
- **Cool Slate** (#70707d): timestamps, helper text, placeholders (4.75:1 on canvas).
- **Pale Lavender-White** (#ededf3): primary text on the night top bar.
- **Fog Grey** (#c3c3cc): secondary text and placeholders on the night top bar; 1px dividers.

### Action and accent
- **Console Indigo** (#5266eb): the one primary pill per view, selected segments, links ("View all"), chart lines, the current timeline dot, focus rings. On lavender it only marks (badge numerals, bars, dots); text on lavender stays ink, because indigo on lavender is 4.04:1.
- **Periwinkle** (#9cb4e8): the second data series next to indigo (SBN share, secondary bars, future timeline dots).
- **Sandbox Amber** (#b45309 text on #fffbeb, or amber at 20% on night): the "SANDBOX" environment tag in the top bar.

### Status (text on tint, always with a leading dot and a word)
| Status | Ink | Tint | Used for |
|---|---|---|---|
| Finalized / success | Deep Emerald (#047857) | Mint Mist (#ecfdf5) | `FINALIZED`, `MATCHED`, positive deltas (▲) |
| Pending / warning | Burnt Amber (#b45309) | Cream (#fffbeb) | `PENDING APPROVAL`, `OVERDUE` |
| Unknown / neutral | Graphite (#4b5563) | Cloud Grey (#f3f4f6) | `UNKNOWN`, `DRAFT`, `CANCELLED` |
| Failed / danger | Brick Red (#b91c1c), dot #dc2626 | Blush (#fef2f2) | `FAILED`, `MISMATCH`, `COMPROMISED`, negative deltas (▼) |

`UNKNOWN` is always neutral grey, never red: a timeout is not a failure (spec §7.1). All status pairs meet WCAG AA (4.84–6.87:1).

### Organization marks
Every Organization carries a logo mark wherever it appears (top bar, counterparty cells, holder stacks, bank-position columns).
- **Bank Indonesia:** a 28px rounded-square white slot holding the official BI logo. Until the official file is supplied from BI's brand kit, a deep-navy "BI" monogram stands in. Never redraw or imitate the official logo.
- **Bank BRI:** 24px circle, Deep Teal (#0f766e), white geometric "R" (Rakyat).
- **Bank Mandiri:** 24px circle, Burnt Amber (#b45309), white "M".
- **Bank BCA:** 24px circle, Crimson (#9f1239), white "C" (Central).

The sandbox uses these real bank names, but their marks are invented and must never imitate the bank's own logo. White on each mark is at least 5:1.

## 3. Typography Rules

- **Families:** **Inter** for all interface text (labels, body, tables, buttons, captions), and **Space Grotesk** for display moments (page title, hero figures, KPI values, card titles). Both are self-hosted. Monospace (system `ui-monospace`) only for identifiers: transaction and message references such as `0x5f3a…91c2`.
- **Weights stay light:** body 400, interface 420, headings and figures 480, hero currency prefix 360. Nothing above 500; hierarchy comes from size, colour and space, never boldness.
- **Scale:**
  | Role | Size | Weight | Use |
  |---|---|---|---|
  | Hero figure | 52px (display) | 480 | "12,48 T" in hero cards |
  | Page title | 28px | 480, slight positive tracking (0.42px) | "Overview" |
  | KPI value | 32–36px | 480 | KPI and bank-position values |
  | Card title | 18–20px | 420 | "Rupiah Digital in circulation", "Recent activity" |
  | Body / UI | 15–16px | 400–420 | sidebar rows, table cells, buttons |
  | Small UI | 13–14px | 420 | pills, tabs, captions |
  | Eyebrow / label | 11–12px, uppercase, 0.06–0.08em tracking | 500 | sidebar group labels, table headers, "TOP SERIES" |
- **Hero currency:** the "Rp" prefix is set smaller and lighter than the digits ("Rp" at about 45% size, Muted Violet Ink), so the number leads.
- **Numbers:** every column of numbers, every amount, time and delta uses tabular figures and is right-aligned. Amounts never wrap. Standalone hero figures keep proportional figures.
- **Case:** uppercase only for eyebrows, table headers and status pills; sentence case everywhere else.

## 4. Component Stylings

* **Top bar:** 56px, Deep Ink-Violet Night, full width. Minimal by rule: on the left the Organization logo mark, the Organization name in Pale Lavender-White (15px) and the amber "SANDBOX" tag; in the centre one search pill (~420px, Raised Night, Fog placeholder "Search references, series, banks…", "⌘K" hint); on the right a bell icon with a small indigo count badge, then the user pill (round initials avatar, name, role caption, chevron). Nothing else: no product wordmark, clock, status pill or help icon. The Organization name is never hidden or truncated, so an operator with several stacks open always knows which one they act in.
* **Sidebar:** 240px, white, 1px hairline right border, full page height. Rows are 36px with an 18px outlined icon (1.5px stroke) and a 15px label in Deep Plum Ink. Group labels are small uppercase eyebrows in Muted Violet Ink, 20px between groups. The active row is a pill-shaped lavender fill with ink text. Count badges (Approvals, Recovery console) are small pill badges with an indigo numeral on a lavender wash, shown only for things that need action. A quiet "Collapse" row with a chevron sits at the bottom; collapsed, the sidebar becomes a 64px icon rail. Labels must fit one line (use "Conversions", not "Issuance & redemption"). Navigation (decision of 2026-12-18): one console, with the sidebar chosen by Organization (BI or bank) and filtered by Business Role.
  - BI stack:
    - WORKSPACE: Dashboard, Approvals
    - RUPIAH DIGITAL: Conversions, Transfers, Supply & backing
    - DFABI: Products & series, Auctions, Secondary market, Asset servicing
    - OPERATIONS: Settlements, Reconciliation, Recovery console
    - GOVERNANCE: Organizations, Policies & limits, Supervision, Administration
  - Bank stack:
    - WORKSPACE: Dashboard, Approvals
    - RUPIAH DIGITAL: RD wallet, Conversions, Transfers
    - DFABI: Portfolio, Auctions, Secondary market, Asset servicing
    - OPERATIONS: Settlements, Reconciliation, Recovery console
    - GOVERNANCE: Administration

  An item appears only when its module exists on that stack and the signed-in role may use it: no placeholder pages, and each ticket adds its item when its feature lands. The backend still refuses on its own. Business messages, Users & roles, Business calendar and Audit log are tabs in Administration, not top-level items; only tabs a spec section or ticket backs. The Treasury Wallet is shown under Asset servicing (BI), not Supply & backing. Ledger components (Paladin, Noto, Pente, RestrictedAtom, IPFS, transactions, events) are never menus: they appear as evidence on the detail page of the business record. No menus for PUAB, LSM, Repo or reopening.
* **Page header:** a small breadcrumb ("Dashboard / Overview") in Muted Violet Ink above the 28px title; on the same row, right-aligned: a pill date picker ("Business date · 14 May 2026" with a calendar icon), a translucent "Export" pill, and the single Console Indigo primary pill ("Review approvals · 7"). A 1px hairline closes the header.
* **Buttons:** all pill-shaped (fully rounded), 36–40px tall, 16–20px horizontal padding, 14–15px Inter at 420. Primary: Console Indigo fill, white label, one per view. Secondary: translucent lavender fill, ink label. Quiet: no fill, indigo or ink label (e.g. "View all", "Previous", "Next" on a faint lavender wash). Hover deepens the wash one step; nothing grows, bounces or glows.
* **Hero cards:** white, generously rounded corners (16px), 24px padding, a whisper-soft diffused shadow (two layers at 2–4% plum ink). Both hero cards share one structure: icon + title row (with an optional segmented control or meta caption on the right), the hero figure with its delta chip, the visual (chart or breakdown), then a three-cell footer above a hairline. This symmetry is the point: RD and DFABI read as peers.
* **KPI cards:** Soft Lavender fill, no border, no shadow, 16px corners, 24px padding. Short label, large light value, one caption line, and an optional tiny indigo sparkline on the right (only from real history). Four sit in a row.
* **Content cards:** white, 16px corners, no border, no shadow; the card title (18–20px) on the left and tabs or "View all" on the right.
* **Bank positions:** a white card with one column per bank separated by hairline dividers; each column has the bank mark and name, then two labelled tabular values (RD balance, DFABI holdings) with small coloured deltas. Visible only to roles allowed to see other banks' positions (BI Supervisor, AC-15.1), never to a BI Operator or a bank.
* **Tables:** borderless inside a content card. Headers are 11–12px uppercase eyebrows in Muted Violet Ink with no fill; rows are 52px, separated by faint hairlines, with no zebra striping; hover is a faint lavender wash. Every cell stays on one line. Reference in monospace with middle truncation; counterparty as bank mark + name; amounts right-aligned and tabular; status as a pill. Footer: "Showing 50" on the left, Previous / Next quiet pills on the right (cursor pagination: no page numbers, no total unless the API gives one).
* **Status pills:** pill-shaped, ~22px tall, 11px uppercase text with 0.06em tracking, a 6px leading dot, status ink on status tint. The text is the backend's own status value.
* **Delta chips:** small pills with a ▲ or ▼ glyph, the percentage and "vs yesterday", emerald on mint for up, brick on blush for down. In compact spots (bank positions) a bare coloured "+1,4%" is enough.
* **Segmented controls and tabs:** a lavender pill track; the selected segment is white with indigo text, others ink-secondary. Used for 7D/30D/90D and All / Rupiah Digital / DFABI.
* **Timeline (Upcoming):** a full-width horizontal hairline rail with evenly spaced 8px dots; the current event's dot and date are Console Indigo, later ones periwinkle-grey. Date above the rail in caption size, event title below in ink with its asset in Muted Violet Ink.
* **Inputs / forms:** white fill, 1px soft grey stroke, 8px corners (subtly rounded), 40px tall, Inter 15px; focus turns the stroke Console Indigo with a 2px indigo ring. Labels sit above in 13px Muted Violet Ink; errors below in Brick Red with an icon. Search on the night bar is the exception: a Raised Night pill without a stroke.
* **Dialogs and drawers:** white, 16px corners, the whisper shadow deepened (≈10% plum ink), a Night scrim at 40%. A maker-checker approval dialog restates the exact instruction (key-value list, tabular amounts) and never offers Approve to the instruction's own maker.
* **Feedback states:** loading uses lavender skeleton blocks, not spinners (spinners only inside buttons); an empty state is one ink line, one helper line and at most one action; an error shows the API's RFC 9457 Problem Details title and detail plus the correlation id in monospace, never a stack trace.

## 5. Layout Principles

- **App shell:** night top bar (56px) across the full width; white sidebar (240px) on the left; the content column on the canvas with 32px padding, left-aligned (not centred) so tables use the width, max content width 1440px.
- **Grid:** 12 columns with 24px gutters. Standard dashboard rhythm, top to bottom: page header → two equal hero cards (6 + 6) → full-width bank positions (role-gated) → four KPI cards (3 + 3 + 3 + 3) → full-width Upcoming timeline → full-width Recent activity table. Tables are always full width so no cell wraps.
- **Spacing:** 4px base; 8 / 12 / 16 / 20 / 24 / 32 / 40px steps. 24px card padding and 24px between cards; 32px between page sections; tight 2–8px gaps inside a component. Whitespace goes between groups, never inside a row.
- **Alignment:** left edges line up down the page; numbers align on their right edge; label-over-value pairs (footer cells, bank positions) share a baseline across columns.
- **Responsive:** desktop first (≥1280px). 1024–1279px: the sidebar collapses to the icon rail, hero cards stay side by side. 768–1023px: hero cards stack, KPI cards go 2 + 2, tables scroll horizontally with the reference column pinned. Below 768px the console is read-only. Touch targets are at least 44px on touch devices.

## 6. Data Visualization

- **Pick the form first.** One number is a KPI card or hero figure, not a chart. Change over time is a line with a 10% wash; part-to-whole of one total is a thin two-part bar; ranking (Top Series) is thin horizontal bars with the value at the right. No pies or donuts, no 3D, no dual y-axis.
- **Colour by job:** the first series is Console Indigo (#5266eb), the second Periwinkle (#9cb4e8); categories never get status colours, and status colours never mean a series. Beyond two series use the `dataviz` reference categorical palette in its fixed order; never cycle or assign by rank.
- **Marks:** 2px lines with round joins and an 8px end dot; area wash at 10% of the line colour; horizontal bars 6–8px tall with fully rounded ends on a pale lavender track; reference lines (e.g. "Supply cap 15 T") 1px dashed in Fog Grey with their label at the left end. No gridline clutter: at most faint solid hairlines, never dashed.
- **Labels:** text uses ink colours, never the series colour. Label the end value or the one point that matters, not every point. A legend (dot + name + share) appears for two or more series.
- **Interaction:** every chart has a hover tooltip, a dark night pill with white tabular text ("14 May · Rp 12,48 T"); line charts show a crosshair dot. Every chart has a "View as table" alternative for accessibility.
- **Honesty:** plot only real backend data. No placeholder curves, invented history or decorative sparklines.

## 7. Content Rules

- **Amounts** come from the backend as decimal strings in raw ledger units; format them with string or BigInt arithmetic, never floats. Full form `Rp 250.000.000.000` (Indonesian grouping); compact form `Rp 12,48 T`, `Rp 410 M` with the exact value in a caption or tooltip.
- **DFABI** amounts are Nominal, labelled as such.
- **Dates and times** are WIB: business dates as `14 May 2026`, times as `14:05`. Every view showing a business date names it once (the header date picker).
- **Terms** follow `GLOSSARY.md` exactly: Organization, Series, Tranche, Asset Instance, Business Message, Settlement Attempt, Conversion.
- **Banks** in mock-ups and seed data are only Bank BRI, Bank Mandiri and Bank BCA.
- **Accessibility:** WCAG 2.2 AA minimum; full keyboard operation with visible indigo focus rings; status always as dot + word, never colour alone; polling updates announced through a polite live region; `prefers-reduced-motion` respected.
- **Data refresh** is REST polling (spec §7.8); no live tickers over WebSocket or SSE.

## 8. Do's and Don'ts

**Do**
- One Console Indigo primary pill per view, for the action the page exists for.
- Keep the top bar minimal and the Organization name always visible.
- Give RD and DFABI equal, symmetric hero cards.
- Keep tables full width, cells on one line, numbers tabular and right-aligned.
- Separate surfaces by tone; reserve shadow for hero cards and floating layers.

**Don't**
- No gradients, glassmorphism, glows, illustrations or emoji.
- No bold (600+) text, no heavy borders, no zebra striping.
- No product wordmark, clock or status clutter in the top bar.
- No real bank names or imitation logos; no redrawn official BI logo.
- No red for `UNKNOWN`; no status colours as decoration or chart series.
- No fake numbers or decorative charts in shipped screens.
- No hiding menu items as a substitute for backend authorization.
