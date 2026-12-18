---
description: BoomFlow pure shadcn/ui 6-theme engineering standards & mandatory automated verification gates.
---

# BoomFlow Frontend UI Standards (Always-On)

All BoomFlow views and dialogs (`Frontend/src/features/boomflow/{views,components}/`) MUST strictly follow **pure official shadcn/ui** across all 6 installed themes (`vega`, `nova`, `lyra`, `maia`, `mira`, `luma`) in both light and dark modes, from `400px` compact sidebar width to wide desktop workbench width.

## Core Principle: Use Native shadcn — Never Patch Around It
- **Never override `.cn-*` internals** in `Frontend/src/index.css` or `Frontend/src/styles/style-*.css` to compensate for mismatched props or layout hacks.
- **Always compose with official primitives** installed in `Frontend/src/components/ui/`:
  - Cards: `<Card>` with `<CardHeader>`, `<CardTitle>`, `<CardDescription>`, `<CardAction>`, `<CardContent>`, `<CardFooter>` (avoid stripping card slots with `gap-0 py-0` and hand-rolled header/footer `<div>`s).
  - Forms & Dialogs: `<DialogContent>` (keep native theme padding — never override with `p-4`), `<FieldSet>`, `<FieldLegend>`, `<FieldGroup>`, `<Field>`, `<FieldLabel>`, `<FieldTitle>`, `<FieldDescription>`, `<RadioGroup>` + `<FieldLabel><Field>` for selectable cards.
  - Lists inside Dialogs/ScrollAreas: `<ItemGroup>`, `<Item variant="outline|muted">`, `<ItemContent>`, `<ItemTitle>`, `<ItemDescription>`, `<ItemActions>` (instead of nesting `<Card>` inside `<ScrollArea>`).
  - Collapsible sections, filters & menus: `<Collapsible>`, `<Tabs>`, `<ToggleGroup>`, `<InputGroup>`, `<DropdownMenu>`, `<Alert>`, `<Empty>`, `<ScrollArea>`, `<Separator>`, `<Badge>`.

## 1. Outer Padding & Frame Contract (Single Source of Truth)
- **Standard outer gutter is `12px` (`p-3` / `px-3`)** across `AppHeader`, `AppFooter`, `AppContent`, and `HomeView`.
- **Never duplicate outer padding in tool views**: Every non-home view is already wrapped by `AppContent` (`mx-auto w-full p-3`). A tool view's root element MUST NOT add `p-*`, `px-*`, or `py-*`.
- **Full-width workbenches** (`layout: { flexFill: true, fullWidth: true }`) MUST render a complete 4-sided frame inside `AppContent`'s `p-3` using native `<Card>` or `border border-border` + `SHADCN_PANEL_RADIUS` (never borderless square edges).

## 2. `<Card>` `ring-1` & Shadow Clipping Prevention
- All 6 themes draw `.cn-card` outlines with **outer `ring-1` (`box-shadow`)** (and `luma` adds `shadow-md`).
- **Never put `overflow-hidden` on an ancestor container** wrapping `<Card>` (layout `div`, split `grid`, `Tabs`, `TabsContent`) with `0` padding — it slices off the 4 straight edges leaving only corner arcs. Use `min-h-0 flex-1` for flex height constraints instead; `<Card>`'s own built-in `overflow-hidden` clips inner children safely.
- **Inside `<ScrollArea>`**:
  - Put `max-h-*` and `[&>div]:!block` on `viewportClassName` (not on the root `ScrollArea` className).
  - Give the inner wrapper at least `p-0.5` (or `p-1` around form controls/items) so `focus-visible:ring-[3px]` never clips. Prefer `<Item variant="outline|muted">` over `<Card>` inside scrollable dialogs.
- **Highlighting `<Card>`**: Use `ring-primary` / `hover:ring-primary/50`, NEVER `border-primary` (`<Card>` has no CSS `border`).

## 3. Native shadcn Height Tiers (Zero Hardcoded `h-*` Overrides)
Never mix different shadcn size tiers or hack arbitrary heights (`h-6`/`h-7`/`h-8`) onto shadcn controls in the same horizontal row. Rely purely on shadcn's 3 native tiers:

| Tier | `vega`/`maia`/`luma` | `nova`/`lyra` | `mira` | Native Controls Allowed Together in One Row |
| :--- | :---: | :---: | :---: | :--- |
| **`default`** (Forms / Rows with `Input` or `InputGroup`) | `36px` (`h-9`) | `32px` (`h-8`) | `28px` (`h-7`) | `Button` (`default` / `icon`), `SelectTrigger` (`default`), `Input`, `InputGroup`, `ToggleGroup` (`default`) |
| **`sm`** (Compact Action / Filter Bars without `Input`) | `32px` (`h-8`) | `28px` (`h-7`) | `24px` (`h-6`) | `Button` (`sm` / `icon-sm`), `SelectTrigger` (`sm`), `ToggleGroup` (`sm`) |
| **`xs`** (Micro Inline Button Strips Only) | `24px` (`h-6`) | `24px` (`h-6`) | `20px` (`h-5`) | ONLY `Button` (`xs` / `icon-xs`) — **NEVER** pair with `SelectTrigger`, `ToggleGroup`, `Input`, or `InputGroup` |

- **Rows containing `<Input>` or `<InputGroup>` MUST use the native `default` tier** — do NOT shrink `Input`/`InputGroup` with custom height tokens to fit a `sm` row.
- **Responsive icon-only vs labeled buttons**: Switch natively between `size="sm"` and `size="icon-sm"` (or `default` and `icon`) — NEVER hack `aspect-square px-0` onto text buttons.
- **Never hardcode `h-5`/`h-6`/`h-7`/`h-8` on `<ToggleGroupItem>`, `<SelectTrigger>`, or `<Button size="...">`**.

## 4. Radius, Scrollbars, Zero Hover Jitter & Narrow Breakpoints
- For any custom bordered container, use `SHADCN_PANEL_RADIUS`, `SHADCN_ITEM_RADIUS`, or `SHADCN_CONTROL_RADIUS` from `Frontend/src/features/boomflow/constants.ts` (never hardcoded `rounded-md`/`rounded-lg`).
- **Never use native `overflow-x-auto`** for badge/KPI/layer/unit strips (renders jarring Windows OS scrollbars); use `flex-wrap` or `<ScrollArea orientation="horizontal">`.
- **Zero hover layout shift**: Never toggle `hidden` → `block`/`flex`/`inline-flex` on `hover:` / `group-hover:` for in-flow elements. Keep them in-flow with `opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto` (or `absolute`).
- **Narrow sidebar (`400px`)**: Two-pane workbenches MUST switch to full-height native `<Tabs>` below `md` (`768px`) instead of vertical stacking.

## 5. Mandatory Automated Enforcement
After ANY frontend UI edit, ALWAYS run and pass (exit code `0`):
```pwsh
Set-Location e:\Code\BoomFlow\Frontend
npm run check:ui
npx tsc --noEmit
npm run build
```
`npm run check:ui` (`Frontend/scripts/check-ui-standards.cjs`) is wired into `npm run build` so regressions fail fast automatically.
