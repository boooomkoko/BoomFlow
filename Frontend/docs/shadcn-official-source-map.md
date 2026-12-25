# BoomFlow Frontend: shadcn Official Source Map

> Purpose: keep a stable record of where BoomFlow's local `cn-*` style-system files came from in the official `shadcn-ui/ui` repository, so future maintenance and sync work can start from the right upstream files.

## Why This File Exists

BoomFlow's current runtime style-switching system was adapted from the official shadcn v4 implementation.

The official docs explain how to use styles and presets, but they do not provide a dedicated implementation document for how the `/create` page internally does runtime style switching.

Because of that, future changes in this project should use this file as the "where did this come from?" reference before editing:

- `src/components/ui/*`
- `src/components/ui/icons/*`
- `src/styles/style-*.css`
- `src/components/style-provider.tsx`

This document is intended to be read together with:

- [shadcn-radix-sync-plan.md](./shadcn-radix-sync-plan.md)

## Upstream Reference Snapshot

The mappings below were checked against this upstream snapshot:

- Repository: `https://github.com/shadcn-ui/ui`
- Branch used for discovery: `main`
- Local inspected commit: `fc62d5781d2927242fc5ed6c1011fca7290fbde1`
- Local inspected commit date: `2026-04-09`

Use `main` links when checking for the newest upstream changes.

Use the pinned commit if a future upstream refactor makes the current layout hard to compare.

## Main Upstream Source-of-Truth Paths

For BoomFlow's current style-system architecture, the important official paths are:

- Component structure layer:
  - `apps/v4/registry/bases/radix/ui/*.tsx`
- Icon registry layer:
  - `apps/v4/registry/icons/*`
- Runtime create-page icon placeholder:
  - `apps/v4/app/(app)/create/components/icon-placeholder.tsx`
- Style skin layer:
  - `apps/v4/registry/styles/style-*.css`

## Local `src/components/ui` -> Official Component Mapping

Rule of thumb:

- If a local file has an official match, the upstream reference is:
  - `apps/v4/registry/bases/radix/ui/<same-file-name>`
- If it does not have an official match, it is a BoomFlow-only local component and should not be treated as part of the sync layer.

### Files with official `radix ui` counterparts

- `accordion.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/accordion.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/accordion.tsx>
- `alert.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/alert.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/alert.tsx>
- `avatar.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/avatar.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/avatar.tsx>
- `badge.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/badge.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/badge.tsx>
- `button.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/button.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/button.tsx>
- `button-group.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/button-group.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/button-group.tsx>
- `card.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/card.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/card.tsx>
- `checkbox.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/checkbox.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/checkbox.tsx>
- `dialog.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/dialog.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/dialog.tsx>
- `field.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/field.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/field.tsx>
- `input.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/input.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/input.tsx>
- `input-group.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/input-group.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/input-group.tsx>
- `item.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/item.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/item.tsx>
- `kbd.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/kbd.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/kbd.tsx>
- `label.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/label.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/label.tsx>
- `progress.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/progress.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/progress.tsx>
- `radio-group.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/radio-group.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/radio-group.tsx>
- `scroll-area.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/scroll-area.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/scroll-area.tsx>
- `select.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/select.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/select.tsx>
- `separator.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/separator.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/separator.tsx>
- `sonner.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/sonner.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/sonner.tsx>
- `tabs.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/tabs.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/tabs.tsx>
- `textarea.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/textarea.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/textarea.tsx>
- `toggle.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/toggle.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/toggle.tsx>
- `toggle-group.tsx`
  - Official path: `apps/v4/registry/bases/radix/ui/toggle-group.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/toggle-group.tsx>

### Files without official counterparts

These are BoomFlow-only local components and should not be treated as official sync-layer files:

- `animated-theme-toggler.tsx`
- `card-tilt.tsx`
- `magic-card.tsx`
- `morphing-text.tsx`
- `progressive-blur.tsx`

Recommended long-term direction:

- move these out of `src/components/ui`
- keep `src/components/ui` reserved for official-compatible sync targets

## Local `src/components/ui/icons` -> Official Mapping

### Files with official `registry/icons` counterparts

- `__hugeicons__.ts`
  - Official path: `apps/v4/registry/icons/__hugeicons__.ts`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/__hugeicons__.ts>
- `__lucide__.ts`
  - Official path: `apps/v4/registry/icons/__lucide__.ts`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/__lucide__.ts>
- `__remixicon__.ts`
  - Official path: `apps/v4/registry/icons/__remixicon__.ts`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/__remixicon__.ts>
- `create-icon-loader.tsx`
  - Official path: `apps/v4/registry/icons/create-icon-loader.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/create-icon-loader.tsx>
- `icon-hugeicons.tsx`
  - Official path: `apps/v4/registry/icons/icon-hugeicons.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/icon-hugeicons.tsx>
- `icon-lucide.tsx`
  - Official path: `apps/v4/registry/icons/icon-lucide.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/icon-lucide.tsx>
- `icon-remixicon.tsx`
  - Official path: `apps/v4/registry/icons/icon-remixicon.tsx`
  - Live link: <https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/icons/icon-remixicon.tsx>

### Local icon file with a different official origin

- `icon-placeholder.tsx`
  - This is not from `apps/v4/registry/icons`
  - It maps more closely to:
    - `apps/v4/app/(app)/create/components/icon-placeholder.tsx`
  - Live link:
    - <https://github.com/shadcn-ui/ui/blob/main/apps/v4/app/%28app%29/create/components/icon-placeholder.tsx>

### Icon libraries

BoomFlow supports three icon libraries: `lucide`, `hugeicons`, `remixicon`.

Official v4 also includes `tabler` and `phosphor` support, but BoomFlow has removed them to reduce bundle size and maintenance surface. If upstream components start requiring `tabler` or `phosphor` props, they will need to be stripped or mapped during sync.

## Style Files: Where the Visual Differences Actually Come From

When checking whether an upstream update affects BoomFlow, do not only compare:

- `src/components/ui/*.tsx`

Also compare:

- `src/styles/style-nova.css`
- `src/styles/style-vega.css`
- `src/styles/style-lyra.css`
- `src/styles/style-maia.css`
- `src/styles/style-mira.css`
- `src/styles/style-luma.css`

Official upstream source:

- <https://github.com/shadcn-ui/ui/tree/main/apps/v4/registry/styles>

This is important because many official changes land in the style skin files rather than in the component TSX files.

## Practical Read Order Before Editing This System

If a future change touches the runtime style system, read in this order:

1. This file:
   - `docs/shadcn-official-source-map.md`
2. The maintenance plan:
   - `docs/shadcn-radix-sync-plan.md`
3. Local files directly involved:
   - `src/components/style-provider.tsx`
   - `src/index.css`
   - the relevant `src/components/ui/*.tsx`
   - the relevant `src/styles/style-*.css`
4. Official upstream counterparts:
   - `apps/v4/registry/bases/radix/ui/*`
   - `apps/v4/registry/icons/*`
   - `apps/v4/registry/styles/*`

## Maintenance Guidance

When updating upstream-aligned files:

- Prefer syncing from official source first, then apply the smallest possible local patch.
- Do not treat BoomFlow-only files as part of the official compatibility layer.
- If a local file under `src/components/ui` has no official source, consider moving it out before further sync work.
- If an official component starts requiring `tabler` or `phosphor` icon props, strip them during sync (BoomFlow no longer supports those libraries).

## Quick Notes

- BoomFlow currently follows the official `radix` track, not the `base` track.
- BoomFlow uses local runtime state for style switching, not the official `/create` URL-driven state model.
- Official documentation covers how to use presets and styles, but not the full internal implementation of `/create`.
- Because of that, GitHub source inspection remains necessary for low-level sync work.
