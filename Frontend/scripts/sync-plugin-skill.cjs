#!/usr/bin/env node
/**
 * Syncs BoomFlow's canonical Plugin SDK contracts, @boomflow/sdk types,
 * and auto-extracted bf_sdk.il / bf_sdk.tcl host signatures into
 * `skills/boomflow-plugin-dev/references/` so `npx skills add boooomkoko/BoomFlow`
 * installs a 100% self-contained, up-to-date Agent Skill.
 */

const fs = require('node:fs')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SDK_DOCS_DIR = path.join(REPO_ROOT, 'docs', 'plugin-sdk')
const JS_SDK_DIR = path.join(REPO_ROOT, 'packages', 'boomflow-sdk')
const SKILL_REFS_DIR = path.join(REPO_ROOT, 'skills', 'boomflow-plugin-dev', 'references')
const SKILL_SCHEMAS_DIR = path.join(SKILL_REFS_DIR, 'schemas')

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function readTextIfExists(filePath) {
  if (!fs.existsSync(filePath)) return ''
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
}

function generateHostSdkApiDoc() {
  const skillText = readTextIfExists(path.join(REPO_ROOT, 'Cadence', 'allegro', 'tools', 'bf_sdk.il'))
  const tclText = readTextIfExists(path.join(REPO_ROOT, 'Cadence', 'capture', 'tools', 'bf_sdk.tcl'))

  const skillSigs = []
  for (const line of skillText.split('\n')) {
    const m = /^\s*(?:procedure|defun)\s*\(\s*(bf_[A-Za-z0-9_]+\s*\([^)]*\))/.exec(line)
    if (!m) continue
    const sig = m[1].trim()
    if (
      sig.startsWith('bf_sdk_') ||
      sig.startsWith('bf_json_set_err') ||
      sig.startsWith('bf_json_skip_') ||
      sig.startsWith('bf_json_hex_') ||
      sig.startsWith('bf_json_byte_') ||
      sig.startsWith('bf_json_codepoint_') ||
      sig.startsWith('bf_json_parse_string') ||
      sig.startsWith('bf_json_parse_number') ||
      sig.startsWith('bf_json_parse_object') ||
      sig.startsWith('bf_json_parse_array') ||
      sig.startsWith('bf_json_parse_value') ||
      sig.startsWith('bf_json_parse_result')
    ) {
      continue
    }
    skillSigs.push(sig)
  }

  const tclSigs = []
  for (const line of tclText.split('\n')) {
    const m = /^\s*proc\s+(::BoomFlowPlugin::([A-Za-z0-9_]+))\s+(\{[^}]*\})/.exec(line)
    if (!m) continue
    const fullName = m[1]
    const shortName = m[2]
    const params = m[3]
    if (
      shortName.startsWith('_') ||
      ['setDropboxDir', 'registerPlugin', 'unregisterPlugin', 'listPlugins', 'dispatch', 'maybeSpillResponse'].includes(
        shortName
      )
    ) {
      continue
    }
    tclSigs.push(`${fullName} ${params}`)
  }

  return `# BoomFlow Native Host SDK Reference (\`bf_sdk.il\` & \`bf_sdk.tcl\`)

> Auto-extracted directly from \`Cadence/allegro/tools/bf_sdk.il\` and \`Cadence/capture/tools/bf_sdk.tcl\`.
> Use these host helpers ONLY when writing \`execution: "native"\` Allegro SKILL or OrCAD Capture Tcl plugins (prefer managed QuickJS-ng + Canonical IR whenever possible).

## Allegro SKILL Host Helpers (\`bf_sdk.il\`)

All \`.il\` / \`.ils\` files MUST remain pure 7-bit ASCII (including comments). Prefix all plugin global functions with \`<publisher>_<name>_\`.

\`\`\`skill
${skillSigs.join('\n')}
\`\`\`

### Key Usage Reminders
- Poll \`bf_should_cancel()\` inside long loops and report progress with \`bf_progress(pct msg)\`.
- Always convert units via \`bf_to_db_units(val unit)\` / \`bf_from_db_units(dbVal targetUnit)\` and inspect active board units via \`bf_get_design_units()\`.
- Wrap modifying operations with \`bf_with_transaction(fn)\` and never call \`axlSaveDesign\` inside a transaction.
- Return structured payloads via \`bf_ok(dataJson)\` or \`bf_err(code msg detail)\`.

## OrCAD Capture Tcl Host Helpers (\`bf_sdk.tcl\`)

All \`.tcl\` files MUST remain pure 7-bit ASCII and Tcl 8.4 compatible (SPB 16.6 — no \`{*}\`, no \`clock milliseconds\`). Wrap plugin procs inside \`namespace eval ::BoomFlowPlugin::<publisher>_<name> { ... }\`.

\`\`\`tcl
${tclSigs.join('\n')}
\`\`\`

### Key Usage Reminders
- Always traverse schematic objects with managed DBO iterators (\`::BoomFlowPlugin::withParts\`, \`::BoomFlowPlugin::withProps\`); NEVER call \`DboTclHelper_sReleaseAllCreatedPtrs\` or \`DboTclHelper_sDeleteCString\`.
- Poll \`::BoomFlowPlugin::shouldCancel\` (or \`::BoomFlowPlugin::bf_should_cancel\`) in long loops.
- Use \`::BoomFlowPlugin::ok\` and \`::BoomFlowPlugin::err\` for structured responses.
`
}

function main() {
  ensureDir(SKILL_REFS_DIR)
  ensureDir(SKILL_SCHEMAS_DIR)

  const copies = [
    { src: path.join(SDK_DOCS_DIR, 'AGENTS.template.md'), dest: path.join(SKILL_REFS_DIR, 'AGENTS.md') },
    { src: path.join(SDK_DOCS_DIR, 'llms.txt'), dest: path.join(SKILL_REFS_DIR, 'llms.txt') },
    { src: path.join(SDK_DOCS_DIR, 'llms-full.txt'), dest: path.join(SKILL_REFS_DIR, 'llms-full.txt') },
    { src: path.join(SDK_DOCS_DIR, 'cookbook.md'), dest: path.join(SKILL_REFS_DIR, 'cookbook.md') },
    { src: path.join(SDK_DOCS_DIR, 'spb-api-matrix.v1.json'), dest: path.join(SKILL_REFS_DIR, 'spb-api-matrix.v1.json') },
    { src: path.join(JS_SDK_DIR, 'src', 'index.d.ts'), dest: path.join(SKILL_REFS_DIR, 'boomflow-sdk.d.ts') },
    { src: path.join(JS_SDK_DIR, 'README.md'), dest: path.join(SKILL_REFS_DIR, 'boomflow-sdk.md') },
  ]

  let count = 0
  for (const item of copies) {
    if (!fs.existsSync(item.src)) continue
    fs.copyFileSync(item.src, item.dest)
    count += 1
  }

  const schemasSrcDir = path.join(SDK_DOCS_DIR, 'schemas')
  if (fs.existsSync(schemasSrcDir)) {
    for (const file of fs.readdirSync(schemasSrcDir)) {
      if (!file.endsWith('.schema.json')) continue
      fs.copyFileSync(path.join(schemasSrcDir, file), path.join(SKILL_SCHEMAS_DIR, file))
      count += 1
    }
  }

  fs.writeFileSync(path.join(SKILL_REFS_DIR, 'host-sdk-api.md'), generateHostSdkApiDoc(), 'utf8')
  count += 1

  console.log(`[sync-plugin-skill] Synced ${count} reference file(s) -> skills/boomflow-plugin-dev/references/`)
}

main()
