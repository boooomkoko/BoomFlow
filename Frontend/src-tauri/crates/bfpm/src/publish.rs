use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use plugin_core::{
    inspect_bfpkg, pack_plugin_dir, scan_plugin_dir, validate_manifest, Diagnostic,
    DiagnosticSeverity, EnginesSpec, LocalizedText, PluginCoreError, PluginHost, PluginManifest,
    RiskLevel, SafeUnpackLimits, SurfaceRenderer, TrustTier, MANIFEST_FILENAME,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{
    discover_fixture_paths, run_quickjs_fixtures, take_opt_value, validate_plugin_forms,
    FixtureRunOutcome, FormValidationOutcome,
};

/// Canonical 24-field catalog entry mirrored directly from
/// `Frontend/src-tauri/src/extension_runtime/catalog.rs::CatalogPluginEntry`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPluginEntry {
    pub id: String,
    pub publisher: String,
    pub publisher_id: String,
    pub version: String,
    pub display_name: LocalizedText,
    pub description: LocalizedText,
    pub category: String,
    pub slot: Option<String>,
    pub hosts: Vec<String>,
    pub runtimes: Vec<String>,
    pub trust_tier: TrustTier,
    pub risk_level: RiskLevel,
    pub is_opaque: bool,
    pub license: String,
    pub repository: Option<String>,
    pub engines: EnginesSpec,
    pub requires_capabilities: Vec<String>,
    pub permissions: Vec<String>,
    pub download_url: String,
    pub fallback_urls: Vec<String>,
    pub download_sha256: String,
    pub size_bytes: u64,
    pub quality_score: f64,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GateOutcome {
    step: usize,
    name: String,
    ok: bool,
    detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChecklistItem {
    item: String,
    passed: bool,
    required: bool,
    detail: String,
}

fn is_valid_spdx_expression(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    trimmed.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'.' | b'+' | b' ' | b'(' | b')' | b'/')
    })
}

fn is_valid_repository_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 12 || trimmed.len() > 512 || trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    trimmed.starts_with("https://") || trimmed.starts_with("http://")
}

fn derive_catalog_category(manifest: &PluginManifest) -> String {
    if !manifest.contributes.assets.is_empty() && manifest.contributes.commands.is_empty() {
        return "asset".to_string();
    }
    if manifest
        .contributes
        .surfaces
        .iter()
        .any(|s| s.renderer == SurfaceRenderer::Webui)
    {
        return "webui".to_string();
    }
    if manifest
        .contributes
        .commands
        .iter()
        .any(|c| c.runtime.is_native())
    {
        return "script".to_string();
    }
    if !manifest.contributes.commands.is_empty() {
        return "managed".to_string();
    }
    manifest
        .contributes
        .surfaces
        .first()
        .and_then(|s| s.category.clone())
        .unwrap_or_else(|| "managed".to_string())
}

fn derive_catalog_hosts(manifest: &PluginManifest) -> Vec<String> {
    let mut hosts = BTreeSet::new();
    for cmd in &manifest.contributes.commands {
        let h = match cmd.host {
            PluginHost::Allegro => "allegro",
            PluginHost::Capture => "capture",
            PluginHost::Standalone => "standalone",
        };
        hosts.insert(h.to_string());
    }
    if hosts.is_empty() {
        if manifest.engines.allegro.is_some() {
            hosts.insert("allegro".to_string());
        }
        if manifest.engines.capture.is_some() {
            hosts.insert("capture".to_string());
        }
    }
    if hosts.is_empty() {
        hosts.insert("standalone".to_string());
    }
    hosts.into_iter().collect()
}

fn derive_catalog_runtimes(manifest: &PluginManifest) -> Vec<String> {
    let mut runtimes = BTreeSet::new();
    for cmd in &manifest.contributes.commands {
        runtimes.insert(cmd.runtime.as_str().to_string());
    }
    if runtimes.is_empty() {
        runtimes.insert("none".to_string());
    }
    runtimes.into_iter().collect()
}

fn derive_catalog_tags(
    manifest: &PluginManifest,
    category: &str,
    hosts: &[String],
    runtimes: &[String],
) -> Vec<String> {
    let mut tags = BTreeSet::new();
    tags.insert(category.to_ascii_lowercase());
    for h in hosts {
        tags.insert(h.to_ascii_lowercase());
    }
    for r in runtimes {
        if r != "none" {
            tags.insert(r.to_ascii_lowercase());
        }
    }
    for asset in &manifest.contributes.assets {
        tags.insert(asset.slot.to_ascii_lowercase());
    }
    for surf in &manifest.contributes.surfaces {
        if let Some(ref cat) = surf.category {
            let trimmed = cat.trim().to_ascii_lowercase();
            if !trimmed.is_empty() {
                tags.insert(trimmed);
            }
        }
        if let Some(ref aliases) = surf.search_aliases {
            for tok in aliases.split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
                let clean = tok.trim().to_ascii_lowercase();
                if clean.len() >= 2 && clean.len() <= 32 {
                    tags.insert(clean);
                }
            }
        }
    }
    if let Some((_, name_part)) = manifest.id.split_once('.') {
        for tok in name_part.split('-') {
            let clean = tok.trim().to_ascii_lowercase();
            if clean.len() >= 2 {
                tags.insert(clean);
            }
        }
    }
    tags.into_iter().collect()
}

fn build_zero_secret_workflow_steps(plugin_id: &str, version: &str) -> Vec<String> {
    vec![
        format!(
            "1. Run `bfpm publish <plugin_dir> --dry-run --out ./dist --json` to execute all 5 pre-publish gates and generate `{}-{}.bfpkg` + `catalog-entry.json`.",
            plugin_id, version
        ),
        "2. Replace `publisherId` in `catalog-entry.json` with your immutable GitHub numeric user ID (`github:<numeric_user_id>`, never a mutable username; query `https://api.github.com/users/<login>` -> `id`).".to_string(),
        format!(
            "3. Fork/branch the BoomFlow plugin catalog repository, copy your clean plugin source directory (excluding `.bfpm-preview/` and `.bfpm-tmp/`) to `plugins-catalog/plugins/{}/`, and commit pinned source files.",
            plugin_id
        ),
        "4. Append the validated 24-field `catalog-entry.json` object to `plugins-catalog/index.json` (and copy the `.bfpkg` artifact if submitting directly to a local/starter mirror, or let zero-secret CI verify deterministic packing from pinned source).".to_string(),
        "5. Open a standard Pull Request against `main`. BoomFlow's zero-secret `pull_request` workflow runs `bfpm check`, `bfpm pack`, `bfpm inspect`, Zip safety limits, and SHA-256 parity with `permissions: { contents: read }` and zero repository secrets.".to_string(),
        "6. Once CI passes, the Merge Bot verifies immutable `github:<user_id>` namespace ownership against the final head SHA, and the isolated signing service signs the atomic catalog bundle (`index` + `revocations` + `serial` + `expiresAt`) with the dedicated `minisign` catalog key.".to_string(),
    ]
}

pub fn cmd_publish(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut dir = PathBuf::from(".");
    let mut dir_set = false;
    let mut dry_run = false;
    let mut out_dir: Option<PathBuf> = None;
    let mut publisher_id_override: Option<String> = None;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm publish <plugin_dir> [--dry-run] [--out <dir>] [--publisher-id <id>] [--json]\n"
                        .to_string(),
                ));
            }
            "--dry-run" => dry_run = true,
            "-o" | "--out" => {
                out_dir = Some(PathBuf::from(take_opt_value(args, &mut i, "--out")?));
            }
            "--publisher-id" => {
                publisher_id_override =
                    Some(take_opt_value(args, &mut i, "--publisher-id")?);
            }
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm publish`", a),
                });
            }
            pos => {
                if dir_set {
                    return Err(PluginCoreError::InvalidArgument {
                        message: format!("unexpected extra argument '{}'", pos),
                    });
                }
                dir = PathBuf::from(pos);
                dir_set = true;
            }
        }
        i += 1;
    }

    let manifest_path = dir.join(MANIFEST_FILENAME);
    let manifest_raw = fs::read_to_string(&manifest_path)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", manifest_path.display()), e))?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;

    // Without --dry-run: NEVER silently mutate git, remotes, or ask for upload secrets.
    if !dry_run {
        let workflow_steps = build_zero_secret_workflow_steps(&manifest.id, &manifest.version);
        let recommended = format!(
            "bfpm publish {} --dry-run --out {} --json",
            dir.display(),
            out_dir
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "./dist".to_string())
        );
        if json_out {
            let payload = json!({
                "ok": true,
                "mode": "workflow_guidance",
                "dryRun": false,
                "pluginId": manifest.id,
                "version": manifest.version,
                "mutatedGit": false,
                "mutatedRemotes": false,
                "zeroSecretWorkflow": true,
                "recommendedCommand": recommended,
                "workflowSteps": workflow_steps,
                "note": "BoomFlow uses a zero-secret Pull Request catalog pipeline; `bfpm publish` never mutates git history/remotes or uploads artifacts with local tokens. Run with `--dry-run` to execute all pre-publish gates and generate `catalog-entry.json` + `.bfpkg`."
            });
            return Ok((0, serde_json::to_string_pretty(&payload).unwrap()));
        }

        let mut buf = format!(
            "BoomFlow Zero-Secret Catalog PR Workflow for '{}' v{}\n\
             (No git state, remotes, or credentials were touched.)\n\n",
            manifest.id, manifest.version
        );
        for step in &workflow_steps {
            buf.push_str(&format!("  {}\n", step));
        }
        buf.push_str(&format!("\nNext step:\n  {}\n", recommended));
        return Ok((0, buf));
    }

    // === --dry-run: Run full 5-gate pre-publish pipeline ===
    let mut gates: Vec<GateOutcome> = Vec::new();
    let mut gate_diagnostics: Vec<Diagnostic> = Vec::new();

    // Gate 1: validate_manifest + scan_plugin_dir (0 errors required)
    let manifest_diags = validate_manifest(&manifest);
    let scan_report = scan_plugin_dir(&dir)?;
    let manifest_ok = !manifest_diags
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);
    let gate1_ok = manifest_ok && scan_report.ok;
    if !manifest_ok {
        gate_diagnostics.extend(
            manifest_diags
                .iter()
                .filter(|d| d.severity == DiagnosticSeverity::Error)
                .cloned(),
        );
    }
    if !scan_report.ok {
        gate_diagnostics.extend(
            scan_report
                .diagnostics
                .iter()
                .filter(|d| d.severity == DiagnosticSeverity::Error)
                .cloned(),
        );
    }
    gates.push(GateOutcome {
        step: 1,
        name: "manifest_and_security_scan".to_string(),
        ok: gate1_ok,
        detail: if gate1_ok {
            format!(
                "Manifest v1 valid & static scan clean ({} files scanned, risk={:?}, opaque={})",
                scan_report.scanned_files, scan_report.risk_level, scan_report.is_opaque
            )
        } else {
            format!(
                "Manifest/scan failed with {} error diagnostic(s)",
                gate_diagnostics.len()
            )
        },
    });

    // Gate 2: SPDX license presence check + repository URL presence check
    let license_trimmed = manifest
        .license
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let license_ok = is_valid_spdx_expression(&license_trimmed);
    if !license_ok {
        gate_diagnostics.push(Diagnostic::error(
            "PUBLISH_LICENSE_REQUIRED",
            Some(MANIFEST_FILENAME.to_string()),
            None,
            "Catalog publication requires a valid SPDX `license` identifier in boomflow-plugin.json (e.g. \"MIT\", \"Apache-2.0\").".to_string(),
            Some("Add a valid SPDX license string to \"license\" in boomflow-plugin.json.".to_string()),
            Some("publish#compliance".to_string()),
        ));
    }

    let repo_trimmed = manifest
        .repository
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let repo_ok = is_valid_repository_url(&repo_trimmed);
    if !repo_ok {
        gate_diagnostics.push(Diagnostic::error(
            "PUBLISH_REPOSITORY_REQUIRED",
            Some(MANIFEST_FILENAME.to_string()),
            None,
            "Catalog publication requires a valid `repository` URL (`https://...`) in boomflow-plugin.json for source provenance.".to_string(),
            Some("Add \"repository\": \"https://github.com/<org>/<repo>\" to boomflow-plugin.json.".to_string()),
            Some("publish#compliance".to_string()),
        ));
    }

    let gate2_ok = license_ok && repo_ok;
    gates.push(GateOutcome {
        step: 2,
        name: "license_and_repository".to_string(),
        ok: gate2_ok,
        detail: if gate2_ok {
            format!("SPDX license='{}', repository='{}'", license_trimmed, repo_trimmed)
        } else {
            "Missing or invalid SPDX license and/or repository URL".to_string()
        },
    });

    // Gate 3: Declarative form validation + real QuickJS-ng fixture execution (if fixtures exist)
    let form_results: Vec<FormValidationOutcome> = validate_plugin_forms(&dir, &manifest);
    let forms_ok = form_results.iter().all(|f| f.ok);
    for f in &form_results {
        if !f.ok {
            gate_diagnostics.extend(
                f.diagnostics
                    .iter()
                    .filter(|d| d.severity == DiagnosticSeverity::Error)
                    .cloned(),
            );
        }
    }

    let fixture_paths = discover_fixture_paths(&dir, &[]);
    let fixture_results: Vec<FixtureRunOutcome> =
        run_quickjs_fixtures(&dir, &manifest, &fixture_paths)?;
    let fixtures_ok = fixture_results.iter().all(|f| f.ok);
    for fx in &fixture_results {
        if !fx.ok {
            gate_diagnostics.push(Diagnostic::error(
                "PUBLISH_FIXTURE_FAILED",
                Some(fx.fixture_path.clone()),
                None,
                format!(
                    "QuickJS fixture '{}' ({}) failed: {}",
                    fx.name,
                    fx.command_id,
                    fx.failures.join("; ")
                ),
                Some("Run `bfpm test --json` to debug fixture failures before publishing.".to_string()),
                Some("testing#fixtures".to_string()),
            ));
        }
    }

    let gate3_ok = forms_ok && fixtures_ok;
    gates.push(GateOutcome {
        step: 3,
        name: "forms_and_quickjs_fixtures".to_string(),
        ok: gate3_ok,
        detail: format!(
            "{} declarative form(s) checked (ok={}), {} QuickJS fixture(s) executed (ok={})",
            form_results.len(),
            forms_ok,
            fixture_results.len(),
            fixtures_ok
        ),
    });

    // Stop before packing / emitting catalog-entry.json if Gates 1-3 failed
    if !(gate1_ok && gate2_ok && gate3_ok) {
        if json_out {
            let payload = json!({
                "ok": false,
                "dryRun": true,
                "pluginId": manifest.id,
                "version": manifest.version,
                "gates": gates,
                "diagnostics": gate_diagnostics,
                "forms": form_results,
                "fixtures": fixture_results,
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        let mut msg = format!(
            "bfpm publish --dry-run FAILED for '{}' v{}\n",
            manifest.id, manifest.version
        );
        for g in &gates {
            msg.push_str(&format!(
                "  [{}] Gate {}: {} — {}\n",
                if g.ok { "PASS" } else { "FAIL" },
                g.step,
                g.name,
                g.detail
            ));
        }
        for d in &gate_diagnostics {
            msg.push_str(&format!("  [ERROR] {} {}\n", d.code, d.message));
        }
        return Ok((1, msg));
    }

    // Gate 4: Deterministic pack_plugin_dir into <out>/<id>-<version>.bfpkg + inspect_bfpkg
    let resolved_out = out_dir.unwrap_or_else(|| dir.join(".bfpm-tmp").join("publish"));
    fs::create_dir_all(&resolved_out).map_err(|e| {
        PluginCoreError::io_err(format!("creating output dir {}", resolved_out.display()), e)
    })?;

    let bfpkg_name = format!("{}-{}.bfpkg", manifest.id, manifest.version);
    let bfpkg_path = resolved_out.join(&bfpkg_name);
    let pack_summary = pack_plugin_dir(&dir, &bfpkg_path)?;
    let inspect_summary = inspect_bfpkg(&bfpkg_path, &SafeUnpackLimits::default())?;
    let archive_size_bytes = fs::metadata(&bfpkg_path)
        .map_err(|e| PluginCoreError::io_err(format!("stat {}", bfpkg_path.display()), e))?
        .len();

    let inspect_manifest_ok = inspect_summary.manifest.is_some()
        && !inspect_summary
            .manifest_diagnostics
            .iter()
            .any(|d| d.severity == DiagnosticSeverity::Error);
    let sha_match = pack_summary.package_sha256 == inspect_summary.package_sha256;
    let gate4_ok = inspect_manifest_ok && sha_match && archive_size_bytes > 0;

    gates.push(GateOutcome {
        step: 4,
        name: "pack_and_inspect_bfpkg".to_string(),
        ok: gate4_ok,
        detail: format!(
            "Packed {} ({} compressed bytes, {} files, sha256={}...)",
            bfpkg_name,
            archive_size_bytes,
            inspect_summary.entry_count,
            &pack_summary.package_sha256[..16.min(pack_summary.package_sha256.len())]
        ),
    });

    if !gate4_ok {
        let err_payload = json!({
            "ok": false,
            "dryRun": true,
            "errorCode": "PUBLISH_PACK_INSPECT_FAILED",
            "pluginId": manifest.id,
            "version": manifest.version,
            "gates": gates,
            "inspectDiagnostics": inspect_summary.manifest_diagnostics,
        });
        if json_out {
            return Ok((1, serde_json::to_string_pretty(&err_payload).unwrap()));
        }
        return Ok((
            1,
            format!(
                "Gate 4 failed: packed archive '{}' failed inspect_bfpkg verification.\n",
                bfpkg_path.display()
            ),
        ));
    }

    // Gate 5: Emit ready-to-submit 24-field catalog-entry.json + PR checklist
    let publisher_id = publisher_id_override
        .or_else(|| {
            std::env::var("BFPM_PUBLISHER_ID")
                .ok()
                .filter(|v| !v.trim().is_empty())
        })
        .unwrap_or_else(|| "github:<REPLACE_WITH_NUMERIC_GITHUB_USER_ID>".to_string());
    let publisher_id_resolved = !publisher_id.contains("REPLACE_WITH_NUMERIC_GITHUB_USER_ID");

    let category = derive_catalog_category(&manifest);
    let hosts = derive_catalog_hosts(&manifest);
    let runtimes = derive_catalog_runtimes(&manifest);
    let tags = derive_catalog_tags(&manifest, &category, &hosts, &runtimes);
    let permissions: Vec<String> = manifest.permissions.granted_names().into_iter().collect();
    let slot = manifest
        .contributes
        .assets
        .first()
        .map(|a| a.slot.clone())
        .or_else(|| {
            manifest
                .contributes
                .surfaces
                .iter()
                .find_map(|s| s.slot.clone())
        });
    let download_url = format!(
        "packages/{}/{}/{}",
        manifest.id, manifest.version, bfpkg_name
    );

    let catalog_entry = CatalogPluginEntry {
        id: manifest.id.clone(),
        publisher: manifest.publisher.clone(),
        publisher_id: publisher_id.clone(),
        version: manifest.version.clone(),
        display_name: manifest.display_name.clone(),
        description: manifest.description.clone(),
        category,
        slot,
        hosts,
        runtimes,
        trust_tier: TrustTier::Community,
        risk_level: scan_report.risk_level,
        is_opaque: scan_report.is_opaque,
        license: license_trimmed,
        repository: Some(repo_trimmed),
        engines: manifest.engines.clone(),
        requires_capabilities: manifest.requires_capabilities.clone(),
        permissions,
        download_url,
        fallback_urls: Vec::new(),
        download_sha256: pack_summary.package_sha256.clone(),
        size_bytes: archive_size_bytes,
        quality_score: 0.0,
        tags,
    };

    let catalog_entry_path = resolved_out.join("catalog-entry.json");
    let catalog_entry_pretty = format!(
        "{}\n",
        serde_json::to_string_pretty(&catalog_entry).unwrap()
    );
    fs::write(&catalog_entry_path, catalog_entry_pretty.as_bytes()).map_err(|e| {
        PluginCoreError::io_err(format!("writing {}", catalog_entry_path.display()), e)
    })?;

    gates.push(GateOutcome {
        step: 5,
        name: "emit_catalog_entry".to_string(),
        ok: true,
        detail: format!("Wrote 24-field {}", catalog_entry_path.display()),
    });

    let has_preview_artifacts = dir.join(".bfpm-preview").exists();
    let pr_checklist = vec![
        ChecklistItem {
            item: "Manifest v1 & static security scan (0 errors)".to_string(),
            passed: gate1_ok,
            required: true,
            detail: format!("risk={:?}, isOpaque={}", scan_report.risk_level, scan_report.is_opaque),
        },
        ChecklistItem {
            item: "SPDX license & source repository URL declared".to_string(),
            passed: gate2_ok,
            required: true,
            detail: format!(
                "license={}, repository={}",
                catalog_entry.license,
                catalog_entry.repository.as_deref().unwrap_or("")
            ),
        },
        ChecklistItem {
            item: "Declarative forms & QuickJS-ng fixtures verified".to_string(),
            passed: gate3_ok,
            required: true,
            detail: format!(
                "{} form(s), {} fixture(s)",
                form_results.len(),
                fixture_results.len()
            ),
        },
        ChecklistItem {
            item: "Deterministic .bfpkg packed & SafeUnpackLimits verified".to_string(),
            passed: gate4_ok,
            required: true,
            detail: format!(
                "sha256={}, sizeBytes={}",
                catalog_entry.download_sha256, catalog_entry.size_bytes
            ),
        },
        ChecklistItem {
            item: "Immutable publisherId set (github:<numeric_user_id> or org:<name>)".to_string(),
            passed: publisher_id_resolved,
            required: true,
            detail: if publisher_id_resolved {
                format!("publisherId={}", publisher_id)
            } else {
                "Replace placeholder publisherId in catalog-entry.json (or pass --publisher-id github:<id>) before opening PR.".to_string()
            },
        },
        ChecklistItem {
            item: "No temporary .bfpm-preview/ artifacts inside plugin directory".to_string(),
            passed: !has_preview_artifacts,
            required: false,
            detail: if has_preview_artifacts {
                "Detected .bfpm-preview/ inside plugin dir; remove it before committing so preview PNGs are not packed into .bfpkg.".to_string()
            } else {
                "Source tree is free of .bfpm-preview/ artifacts.".to_string()
            },
        },
        ChecklistItem {
            item: "Copyright & Cadence clean-room attestation".to_string(),
            passed: false,
            required: true,
            detail: "Confirm PR contains zero proprietary Cadence manuals/binaries and all third-party licenses permit redistribution.".to_string(),
        },
    ];

    let workflow_steps = build_zero_secret_workflow_steps(&manifest.id, &manifest.version);

    if json_out {
        let payload = json!({
            "ok": true,
            "dryRun": true,
            "pluginId": manifest.id,
            "version": manifest.version,
            "outDir": resolved_out.to_string_lossy().to_string(),
            "bfpkgPath": bfpkg_path.to_string_lossy().to_string(),
            "catalogEntryPath": catalog_entry_path.to_string_lossy().to_string(),
            "gates": gates,
            "catalogEntry": catalog_entry,
            "prChecklist": pr_checklist,
            "workflowSteps": workflow_steps,
        });
        Ok((0, serde_json::to_string_pretty(&payload).unwrap()))
    } else {
        let mut buf = format!(
            "bfpm publish --dry-run PASS for '{}' v{}\n",
            manifest.id, manifest.version
        );
        for g in &gates {
            buf.push_str(&format!("  [PASS] Gate {}: {} — {}\n", g.step, g.name, g.detail));
        }
        buf.push_str(&format!(
            "\nArtifacts:\n  .bfpkg:        {}\n  catalog-entry: {}\n\nPR Checklist:\n",
            bfpkg_path.display(),
            catalog_entry_path.display()
        ));
        for item in &pr_checklist {
            buf.push_str(&format!(
                "  [{}] {} — {}\n",
                if item.passed { "x" } else { " " },
                item.item,
                item.detail
            ));
        }
        Ok((0, buf))
    }
}
