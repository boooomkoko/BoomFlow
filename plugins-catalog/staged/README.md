# Staged Official Plugins (Temporarily Unlisted)

The 13 first-party `boomflow.*` plugins are temporarily parked here while undergoing manual QA and live Cadence SPB verification.

- They are **not** listed in `plugins-catalog/index.json` and **not** published to `https://flow.boooom.cn/plugins`.
- To re-list a plugin after testing:
  1. Move `plugins-catalog/staged/<id>` back to `plugins-catalog/plugins/<id>`.
  2. Run `bfpm check`, `bfpm test`, and `bfpm publish --dry-run --out plugins-catalog/packages/<id>/<version> --publisher-id official:boomflow --json`.
  3. Append the generated entry to `plugins-catalog/index.json` (incrementing `serial` and updating `issuedAtMs`).
