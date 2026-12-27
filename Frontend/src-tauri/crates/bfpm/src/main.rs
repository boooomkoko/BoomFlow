use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use plugin_core::{
    canonical_manifest_json_schema, compute_file_sha256, declarative_form_v1_schema,
    fix_manifest_permissions, inspect_bfpkg, ir_board_v1_schema, ir_schematic_v1_schema,
    migrate_v5_manifest, mutation_ops_v1_schema, pack_plugin_dir, scaffold_plugin, scan_plugin_dir,
    validate_form_spec, validate_manifest, DeclarativeFormSpec, Diagnostic, DiagnosticSeverity,
    PluginCoreError, PluginManifest, PluginRuntime, PluginTemplateKind, SafeUnpackLimits,
    SurfaceRenderer, MANIFEST_FILENAME,
};
use plugin_sandbox::{execute_quickjs, SandboxExecRequest, SandboxResourceBudget};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

mod preview;
mod publish;

const VERSION: &str = env!("CARGO_PKG_VERSION");

const USAGE: &str = "\
bfpm — BoomFlow Plugin Manager CLI (Manifest v1, P0-P4)

USAGE:
  bfpm <COMMAND> [OPTIONS]

COMMANDS:
  init      Scaffold a new BoomFlow plugin project + synchronized AI agent rules
  check     Validate manifest and run static security / SPB compatibility scan
  test      Offline manifest/scan/form/QuickJS fixture runner (optional --live host probe)
  dev       Validate plugin and write isolated dev-mount descriptor (dev-mounts.json)
  run       Execute a managed QuickJS command locally against a fixture (or probe native host)
  status    Read-only query of RecoveryJournal operation status & reconciliation guidance
  preview   Render 7-style x light/dark x viewport HTML preview matrix & optional headless Edge PNGs
  pack      Deterministically pack a plugin directory into a .bfpkg archive
  inspect   Safely inspect a .bfpkg archive without extracting it to disk
  publish   Run full pre-publish gate (--dry-run) & emit 24-field catalog-entry.json + PR checklist
  schema    Export canonical JSON Schemas (plugin, ir-board, ir-schematic, mutation-ops, declarative-form)
  migrate   Migrate a legacy v5 draft manifest to Manifest v1

OPTIONS:
  -h, --help      Show help information
  -V, --version   Show bfpm version

EXAMPLES:
  bfpm init --template logic-quickjs --publisher acme --name refdes-align
  bfpm check ./acme.refdes-align --json
  bfpm test ./acme.refdes-align --json
  bfpm test ./acme.refdes-align --fixture tests/fixtures/board.json --json
  bfpm dev ./acme.refdes-align --json
  bfpm run ./acme.refdes-align acme_refdes_align_run --args '{\"limit\":20}' --fixture tests/fixtures/board.json --json
  bfpm status op_12345 --journal recovery-journal.json --json
  bfpm preview ./acme.refdes-align --styles vega,nova,lyra,maia,mira,luma,rhea --modes light,dark --widths 400,1080 --json
  bfpm pack ./acme.refdes-align -o dist/acme.refdes-align-0.1.0.bfpkg --json
  bfpm inspect dist/acme.refdes-align-0.1.0.bfpkg --json
  bfpm publish ./acme.refdes-align --dry-run --out dist --json
  bfpm schema --name ir-board --out docs/plugin-sdk/schemas/ir-board-v1.schema.json
  bfpm migrate ./legacy-manifest.json --json
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let wants_json = args.iter().any(|a| a == "--json");

    match run(&args) {
        Ok((code, output)) => {
            if !output.is_empty() {
                print!("{}", output);
                if !output.ends_with('\n') {
                    println!();
                }
            }
            if code == 0 {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(code as u8)
            }
        }
        Err(err) => {
            if wants_json {
                let payload = json!({
                    "ok": false,
                    "errorCode": err.code(),
                    "error": err.to_string(),
                });
                println!("{}", serde_json::to_string_pretty(&payload).unwrap());
            } else {
                eprintln!("error: {}", err);
            }
            ExitCode::from(2)
        }
    }
}

fn run(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        return Ok((0, USAGE.to_string()));
    }
    if matches!(args[0].as_str(), "-V" | "--version") {
        return Ok((0, format!("bfpm {}\n", VERSION)));
    }

    let sub = args[0].as_str();
    let rest = &args[1..];

    match sub {
        "init" => cmd_init(rest),
        "check" => cmd_check(rest),
        "test" => cmd_test(rest),
        "dev" => cmd_dev(rest),
        "run" => cmd_run(rest),
        "status" => cmd_status(rest),
        "preview" => preview::cmd_preview(rest),
        "pack" => cmd_pack(rest),
        "inspect" => cmd_inspect(rest),
        "publish" => publish::cmd_publish(rest),
        "schema" => cmd_schema(rest),
        "migrate" => cmd_migrate(rest),
        other => Err(PluginCoreError::InvalidArgument {
            message: format!("unknown command '{}'; run `bfpm --help` for usage", other),
        }),
    }
}

pub(crate) fn take_opt_value(
    args: &[String],
    idx: &mut usize,
    flag: &str,
) -> Result<String, PluginCoreError> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| PluginCoreError::InvalidArgument {
            message: format!("option '{}' requires a value", flag),
        })
}

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn cmd_init(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut template_raw: Option<String> = None;
    let mut publisher: Option<String> = None;
    let mut name: Option<String> = None;
    let mut dir: Option<PathBuf> = None;
    let mut json_out = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm init [dir] --template <kind> --publisher <pub> --name <name> [--json]\n\
                     Templates: asset, logic-quickjs, logic-wasm, script-skill, script-tcl, declarative, webui\n"
                        .to_string(),
                ));
            }
            "-t" | "--template" => template_raw = Some(take_opt_value(args, &mut i, "--template")?),
            "-p" | "--publisher" => publisher = Some(take_opt_value(args, &mut i, "--publisher")?),
            "-n" | "--name" => name = Some(take_opt_value(args, &mut i, "--name")?),
            "-d" | "--dir" => dir = Some(PathBuf::from(take_opt_value(args, &mut i, "--dir")?)),
            "--json" => json_out = true,
            arg if arg.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm init`", arg),
                });
            }
            pos => positionals.push(pos.to_string()),
        }
        i += 1;
    }

    if dir.is_none() && positionals.len() == 1 && publisher.is_some() && name.is_some() {
        dir = Some(PathBuf::from(&positionals[0]));
    } else if positionals.len() >= 3
        && template_raw.is_none()
        && publisher.is_none()
        && name.is_none()
    {
        template_raw = Some(positionals[0].clone());
        publisher = Some(positionals[1].clone());
        name = Some(positionals[2].clone());
        if let Some(d) = positionals.get(3) {
            dir = Some(PathBuf::from(d));
        }
    } else if !positionals.is_empty() && dir.is_none() {
        dir = Some(PathBuf::from(&positionals[0]));
    }

    let template =
        PluginTemplateKind::parse_loose(template_raw.as_deref().unwrap_or("logic-quickjs"))?;
    let publisher = publisher.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `--publisher <pub>` argument".to_string(),
    })?;
    let name = name.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `--name <name>` argument".to_string(),
    })?;
    let dest = dir.unwrap_or_else(|| PathBuf::from(format!("{}.{}", publisher, name)));

    let created = scaffold_plugin(&dest, template, &publisher, &name)?;

    if json_out {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct InitOutput {
            ok: bool,
            template: String,
            plugin_id: String,
            dir: String,
            created_files: Vec<String>,
        }
        let out = InitOutput {
            ok: true,
            template: template.as_str().to_string(),
            plugin_id: format!("{}.{}", publisher, name),
            dir: dest.to_string_lossy().to_string(),
            created_files: created,
        };
        Ok((0, serde_json::to_string_pretty(&out).unwrap()))
    } else {
        let mut buf = format!(
            "Scaffolded BoomFlow plugin '{}.{}' (template: {}) in {}\n",
            publisher,
            name,
            template.as_str(),
            dest.display()
        );
        for f in &created {
            buf.push_str(&format!("  + {}\n", f));
        }
        buf.push_str("\nNext steps:\n  bfpm check --json\n  bfpm test --json\n  bfpm pack\n");
        Ok((0, buf))
    }
}

fn cmd_check(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut dir = PathBuf::from(".");
    let mut dir_set = false;
    let mut json_out = false;
    let mut fix = false;

    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm check [dir] [--json] [--fix]\n".to_string(),
                ));
            }
            "--json" => json_out = true,
            "--fix" => fix = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm check`", a),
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
    }

    let applied_fixes = if fix {
        let (_updated, diffs) = fix_manifest_permissions(&dir)?;
        diffs
    } else {
        Vec::new()
    };

    let report = scan_plugin_dir(&dir)?;
    let exit_code = if report.ok { 0 } else { 1 };

    if json_out {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct CheckOutput {
            ok: bool,
            risk_level: plugin_core::RiskLevel,
            is_opaque: bool,
            is_ascii_clean: bool,
            scanned_files: usize,
            inferred_permissions: Vec<String>,
            missing_permissions: Vec<String>,
            applied_fixes: Vec<String>,
            diagnostics: Vec<Diagnostic>,
        }
        let out = CheckOutput {
            ok: report.ok,
            risk_level: report.risk_level,
            is_opaque: report.is_opaque,
            is_ascii_clean: report.is_ascii_clean,
            scanned_files: report.scanned_files,
            inferred_permissions: report.inferred_permissions.into_iter().collect(),
            missing_permissions: report.missing_permissions.into_iter().collect(),
            applied_fixes,
            diagnostics: report.diagnostics,
        };
        Ok((exit_code, serde_json::to_string_pretty(&out).unwrap()))
    } else {
        let mut buf = String::new();
        if !applied_fixes.is_empty() {
            buf.push_str("Applied manifest permission diffs (review before packing):\n");
            for d in &applied_fixes {
                buf.push_str(&format!("  {}\n", d));
            }
            buf.push('\n');
        }
        buf.push_str(&format!(
            "Status: {} | Risk: {:?} | Opaque: {} | ASCII clean: {} | Files scanned: {}\n",
            if report.ok { "PASS" } else { "FAIL" },
            report.risk_level,
            report.is_opaque,
            report.is_ascii_clean,
            report.scanned_files
        ));
        if !report.inferred_permissions.is_empty() {
            let perms: Vec<&str> = report
                .inferred_permissions
                .iter()
                .map(String::as_str)
                .collect();
            buf.push_str(&format!("Inferred permissions: {}\n", perms.join(", ")));
        }
        for d in &report.diagnostics {
            let sev = match d.severity {
                DiagnosticSeverity::Error => "ERROR",
                DiagnosticSeverity::Warning => "WARN ",
                DiagnosticSeverity::Info => "INFO ",
            };
            let loc = match (&d.file, d.line) {
                (Some(f), Some(l)) => format!("{}:{}", f, l),
                (Some(f), None) => f.clone(),
                _ => "-".to_string(),
            };
            buf.push_str(&format!("  [{}] {} ({}) {}\n", sev, d.code, loc, d.message));
            if let Some(fix_hint) = &d.fix {
                buf.push_str(&format!("          fix: {}\n", fix_hint));
            }
        }
        Ok((exit_code, buf))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FormValidationOutcome {
    pub(crate) surface_id: String,
    pub(crate) path: String,
    pub(crate) ok: bool,
    pub(crate) diagnostics: Vec<Diagnostic>,
}

pub(crate) fn validate_plugin_forms(
    dir: &Path,
    manifest: &PluginManifest,
) -> Vec<FormValidationOutcome> {
    let mut outcomes = Vec::new();
    let known_commands: BTreeSet<&str> = manifest
        .contributes
        .commands
        .iter()
        .map(|c| c.id.as_str())
        .collect();

    for surf in &manifest.contributes.surfaces {
        let Some(form_rel) = surf.form.as_deref() else {
            continue;
        };
        if surf.renderer != SurfaceRenderer::Declarative && surf.form.is_none() {
            continue;
        }
        let full = dir.join(form_rel);
        let mut diags = Vec::new();
        match fs::read_to_string(&full) {
            Err(e) => {
                diags.push(Diagnostic::error(
                    "FORM_READ_ERROR",
                    Some(form_rel.to_string()),
                    None,
                    format!("Failed to read declarative form '{}': {}", form_rel, e),
                    None,
                    Some("declarative-form#root".to_string()),
                ));
            }
            Ok(raw) => match serde_json::from_str::<DeclarativeFormSpec>(&raw) {
                Err(e) => {
                    diags.push(Diagnostic::error(
                        "FORM_PARSE_ERROR",
                        Some(form_rel.to_string()),
                        None,
                        format!("Failed to parse DeclarativeFormSpec '{}': {}", form_rel, e),
                        Some("Ensure form JSON matches declarative-form-v1.schema.json.".to_string()),
                        Some("declarative-form#root".to_string()),
                    ));
                }
                Ok(spec) => {
                    for mut d in validate_form_spec(&spec) {
                        if d.file.is_none() {
                            d.file = Some(form_rel.to_string());
                        }
                        diags.push(d);
                    }
                    if !known_commands.contains(spec.command_id.as_str()) {
                        diags.push(Diagnostic::error(
                            "FORM_UNKNOWN_COMMAND",
                            Some(form_rel.to_string()),
                            None,
                            format!(
                                "Form '{}' references commandId '{}' which is not declared in contributes.commands",
                                form_rel, spec.command_id
                            ),
                            Some("Bind commandId to a command declared in boomflow-plugin.json.".to_string()),
                            Some("declarative-form#root".to_string()),
                        ));
                    }
                }
            },
        }
        let ok = !diags
            .iter()
            .any(|d| d.severity == DiagnosticSeverity::Error);
        outcomes.push(FormValidationOutcome {
            surface_id: surf.id.clone(),
            path: form_rel.to_string(),
            ok,
            diagnostics: diags,
        });
    }
    outcomes
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestFixtureSpec {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    ir: Option<Value>,
    #[serde(default)]
    hook_event: Option<String>,
    #[serde(default)]
    payload: Option<Value>,
    #[serde(default)]
    expect_ops_count: Option<usize>,
    #[serde(default)]
    expect_op_types: Option<Vec<String>>,
    #[serde(default)]
    expect_report_keys: Option<Vec<String>>,
    #[serde(default)]
    expect_error_code: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FixtureRunOutcome {
    pub(crate) name: String,
    pub(crate) fixture_path: String,
    pub(crate) command_id: String,
    pub(crate) status: String,
    pub(crate) ok: bool,
    pub(crate) ops_count: usize,
    pub(crate) op_types: Vec<String>,
    pub(crate) elapsed_ms: u64,
    pub(crate) logs: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) failures: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveBridgeDiscoveryRecord {
    protocol_version: u32,
    #[serde(default)]
    pipe_name: String,
    #[serde(default)]
    bridge: String,
    #[serde(default)]
    instance_id: String,
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    design_name: String,
    #[serde(default)]
    capabilities: Vec<String>,
}

fn discover_live_v2_sessions() -> (Vec<String>, Vec<LiveBridgeDiscoveryRecord>) {
    let mut dirs_checked = Vec::new();
    let mut candidate_dirs: Vec<PathBuf> = Vec::new();

    if let Ok(override_dir) = std::env::var("BOOMFLOW_BRIDGE_DISCOVERY_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            candidate_dirs.push(PathBuf::from(trimmed));
        }
    } else {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data).join("BoomFlow");
            candidate_dirs.push(base.join("ext-runtime").join("bridge-discovery"));
            candidate_dirs.push(base.join("bridge-discovery"));
        }
        let prog_data = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".to_string());
        let users_root = PathBuf::from(prog_data).join("BoomFlow").join("users");
        if let Ok(sid_entries) = fs::read_dir(&users_root) {
            for sid_ent in sid_entries.flatten() {
                let sid_path = sid_ent.path();
                if sid_path.is_dir() {
                    if let Ok(inst_entries) = fs::read_dir(&sid_path) {
                        for inst_ent in inst_entries.flatten() {
                            let disc = inst_ent.path().join("bridge-discovery");
                            if disc.is_dir() {
                                candidate_dirs.push(disc);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut sessions = Vec::new();
    for dir in candidate_dirs {
        dirs_checked.push(dir.to_string_lossy().to_string());
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let is_json = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("json"))
                .unwrap_or(false);
            if !is_json {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let Ok(rec) = serde_json::from_slice::<LiveBridgeDiscoveryRecord>(&bytes) else {
                continue;
            };
            if rec.protocol_version < 2 {
                continue;
            }
            if !rec.pipe_name.starts_with(r"\\.\pipe\boomflow-") {
                continue;
            }
            if rec.pid > 0 && !is_process_alive(rec.pid) {
                continue;
            }
            sessions.push(rec);
        }
    }
    sessions.sort_by(|a, b| {
        a.bridge
            .cmp(&b.bridge)
            .then_with(|| a.pid.cmp(&b.pid))
            .then_with(|| a.pipe_name.cmp(&b.pipe_name))
    });
    (dirs_checked, sessions)
}

#[cfg(windows)]
fn is_process_alive(pid: u32) -> bool {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit: i32, process_id: u32) -> *mut c_void;
        fn GetExitCodeProcess(handle: *mut c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code) != 0;
        CloseHandle(handle);
        ok && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn is_process_alive(_pid: u32) -> bool {
    true
}

pub(crate) fn discover_fixture_paths(dir: &Path, explicit: &[PathBuf]) -> Vec<PathBuf> {
    if !explicit.is_empty() {
        return explicit.to_vec();
    }
    let mut found = Vec::new();
    let fixtures_dir = dir.join("tests").join("fixtures");
    if let Ok(entries) = fs::read_dir(&fixtures_dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("json"))
                    .unwrap_or(false)
            {
                found.push(p);
            }
        }
    }
    let tests_dir = dir.join("tests");
    if let Ok(entries) = fs::read_dir(&tests_dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_file() {
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    if name.ends_with(".fixture.json") {
                        found.push(p);
                    }
                }
            }
        }
    }
    found.sort();
    found
}

fn load_fixture_file(path: &Path) -> Result<TestFixtureSpec, PluginCoreError> {
    let raw = fs::read_to_string(path)
        .map_err(|e| PluginCoreError::io_err(format!("reading fixture {}", path.display()), e))?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| PluginCoreError::ManifestParse {
        message: format!("invalid JSON in fixture {}: {}", path.display(), e),
    })?;
    // Allow raw Board/Schematic IR snapshots directly as fixtures
    if val.get("irVersion").is_some() && val.get("ir").is_none() {
        return Ok(TestFixtureSpec {
            name: path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.to_string()),
            command_id: None,
            args: json!({}),
            ir: Some(val),
            hook_event: None,
            payload: None,
            expect_ops_count: None,
            expect_op_types: None,
            expect_report_keys: None,
            expect_error_code: None,
        });
    }
    serde_json::from_value(val).map_err(|e| PluginCoreError::ManifestParse {
        message: format!("malformed fixture {}: {}", path.display(), e),
    })
}

pub(crate) fn run_quickjs_fixtures(
    dir: &Path,
    manifest: &PluginManifest,
    fixture_paths: &[PathBuf],
) -> Result<Vec<FixtureRunOutcome>, PluginCoreError> {
    let mut fixture_results = Vec::new();

    for fpath in fixture_paths {
        let spec = load_fixture_file(fpath)?;
        let fname = spec.name.clone().unwrap_or_else(|| {
            fpath
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("fixture")
                .to_string()
        });

        let target_cmd = if let Some(ref cid) = spec.command_id {
            manifest.contributes.commands.iter().find(|c| c.id == *cid)
        } else {
            manifest
                .contributes
                .commands
                .iter()
                .find(|c| c.runtime == PluginRuntime::Quickjs)
                .or_else(|| manifest.contributes.commands.first())
        };

        let Some(cmd) = target_cmd else {
            fixture_results.push(FixtureRunOutcome {
                name: fname,
                fixture_path: fpath.to_string_lossy().to_string(),
                command_id: spec.command_id.unwrap_or_default(),
                status: "failed".to_string(),
                ok: false,
                ops_count: 0,
                op_types: vec![],
                elapsed_ms: 0,
                logs: vec![],
                failures: vec!["No matching command declared in boomflow-plugin.json".to_string()],
                error_code: Some("COMMAND_NOT_FOUND".to_string()),
                error: Some("No matching command declared in boomflow-plugin.json".to_string()),
            });
            continue;
        };

        if cmd.runtime != PluginRuntime::Quickjs {
            fixture_results.push(FixtureRunOutcome {
                name: fname,
                fixture_path: fpath.to_string_lossy().to_string(),
                command_id: cmd.id.clone(),
                status: format!("skipped_runtime_{}", cmd.runtime.as_str()),
                ok: true,
                ops_count: 0,
                op_types: vec![],
                elapsed_ms: 0,
                logs: vec![],
                failures: vec![],
                error_code: None,
                error: None,
            });
            continue;
        }

        let Some(entry_rel) = cmd.entry.as_deref() else {
            fixture_results.push(FixtureRunOutcome {
                name: fname,
                fixture_path: fpath.to_string_lossy().to_string(),
                command_id: cmd.id.clone(),
                status: "failed".to_string(),
                ok: false,
                ops_count: 0,
                op_types: vec![],
                elapsed_ms: 0,
                logs: vec![],
                failures: vec!["QuickJS command is missing 'entry' path".to_string()],
                error_code: Some("MANIFEST_ENTRY_MISSING".to_string()),
                error: None,
            });
            continue;
        };

        let entry_bytes = fs::read(dir.join(entry_rel)).map_err(|e| {
            PluginCoreError::io_err(format!("reading entry {}", entry_rel), e)
        })?;

        let mut budget = SandboxResourceBudget::default();
        if let Some(t) = cmd.timeout_ms {
            budget.timeout_ms = t.clamp(100, 60_000);
        }

        let entry_path = dir.join(entry_rel);
        let req = SandboxExecRequest {
            plugin_id: manifest.id.clone(),
            plugin_digest: compute_file_sha256(&entry_path)
                .map_err(|e| PluginCoreError::io_err(format!("hashing {}", entry_rel), e))?,
            entry_bytes,
            command_id: cmd.id.clone(),
            args: if spec.args.is_null() {
                json!({})
            } else {
                spec.args.clone()
            },
            ir_snapshot: spec.ir.unwrap_or_else(|| json!({})),
            hook_event: spec.hook_event.clone(),
            payload: spec.payload.clone(),
            budget,
        };

        match execute_quickjs(&req) {
            Ok(res) => {
                let mut failures = Vec::new();
                let op_types: Vec<String> = res
                    .operations
                    .iter()
                    .map(|o| o.op_name().to_string())
                    .collect();

                if let Some(ref expected_err) = spec.expect_error_code {
                    failures.push(format!(
                        "Expected sandbox error '{}', but execution succeeded",
                        expected_err
                    ));
                }

                // Check command.operations allowlist when declared
                if !cmd.operations.is_empty() {
                    for op in &res.operations {
                        if !cmd.operations.iter().any(|allowed| allowed == op.op_name()) {
                            failures.push(format!(
                                "Emitted operation '{}' is not declared in command.operations {:?}",
                                op.op_name(),
                                cmd.operations
                            ));
                        }
                    }
                }

                if let Some(expected_count) = spec.expect_ops_count {
                    if res.operations.len() != expected_count {
                        failures.push(format!(
                            "expectOpsCount mismatch: expected {}, got {}",
                            expected_count,
                            res.operations.len()
                        ));
                    }
                }

                if let Some(ref expected_types) = spec.expect_op_types {
                    let actual_set: BTreeSet<&str> = op_types.iter().map(String::as_str).collect();
                    let expected_set: BTreeSet<&str> =
                        expected_types.iter().map(String::as_str).collect();
                    for exp in &expected_set {
                        if !actual_set.contains(exp) {
                            failures.push(format!(
                                "expectOpTypes missing '{}'; actual op types: {:?}",
                                exp, op_types
                            ));
                        }
                    }
                    for act in &actual_set {
                        if !expected_set.contains(act) {
                            failures.push(format!(
                                "Unexpected op type '{}' emitted; expectOpTypes was {:?}",
                                act, expected_types
                            ));
                        }
                    }
                }

                if let Some(ref expected_keys) = spec.expect_report_keys {
                    for key in expected_keys {
                        let in_report = res
                            .report
                            .as_ref()
                            .and_then(|v| v.as_object())
                            .map_or(false, |m| m.contains_key(key));
                        let in_root = res
                            .raw_output
                            .as_object()
                            .map_or(false, |m| m.contains_key(key));
                        if !in_report && !in_root {
                            failures.push(format!(
                                "expectReportKeys missing key '{}' in report/output",
                                key
                            ));
                        }
                    }
                }

                let ok = failures.is_empty();
                fixture_results.push(FixtureRunOutcome {
                    name: fname,
                    fixture_path: fpath.to_string_lossy().to_string(),
                    command_id: cmd.id.clone(),
                    status: if ok { "passed" } else { "failed" }.to_string(),
                    ok,
                    ops_count: res.operations.len(),
                    op_types,
                    elapsed_ms: res.elapsed_ms,
                    logs: res.logs,
                    failures,
                    error_code: None,
                    error: None,
                });
            }
            Err(err) => {
                let matched_expected = spec
                    .expect_error_code
                    .as_deref()
                    .map_or(false, |exp| exp == err.code);
                let failures = if matched_expected {
                    vec![]
                } else {
                    vec![format!("[{}] {}: {}", err.code, err.message, err.detail)]
                };
                fixture_results.push(FixtureRunOutcome {
                    name: fname,
                    fixture_path: fpath.to_string_lossy().to_string(),
                    command_id: cmd.id.clone(),
                    status: if matched_expected {
                        "passed_expected_error"
                    } else {
                        "failed"
                    }
                    .to_string(),
                    ok: matched_expected,
                    ops_count: 0,
                    op_types: vec![],
                    elapsed_ms: 0,
                    logs: vec![],
                    failures,
                    error_code: Some(err.code.clone()),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    Ok(fixture_results)
}

fn cmd_test(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut dir = PathBuf::from(".");
    let mut dir_set = false;
    let mut fixtures: Vec<PathBuf> = Vec::new();
    let mut live = false;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm test [dir] [--fixture <path>]... [--live] [--json]\n".to_string(),
                ));
            }
            "-f" | "--fixture" => {
                fixtures.push(PathBuf::from(take_opt_value(args, &mut i, "--fixture")?));
            }
            "--live" => live = true,
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm test`", a),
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

    let manifest_raw = fs::read_to_string(dir.join(MANIFEST_FILENAME)).map_err(|e| {
        PluginCoreError::io_err(
            format!("reading {}", dir.join(MANIFEST_FILENAME).display()),
            e,
        )
    })?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;
    let manifest_diags = validate_manifest(&manifest);
    let scan_report = scan_plugin_dir(&dir)?;
    let form_results = validate_plugin_forms(&dir, &manifest);

    let fixture_paths = discover_fixture_paths(&dir, &fixtures);
    let fixture_results = run_quickjs_fixtures(&dir, &manifest, &fixture_paths)?;

    // Live Named Pipe v2 probe (NEVER falsely reports pass when host session is missing)
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct LiveProbeReport {
        requested: bool,
        status: String,
        ok: bool,
        reason: String,
        discovery_dirs_checked: Vec<String>,
        sessions_found: Vec<LiveBridgeDiscoveryRecord>,
    }

    let live_report = if live {
        let (checked_dirs, sessions) = discover_live_v2_sessions();
        if sessions.is_empty() {
            LiveProbeReport {
                requested: true,
                status: "skipped_missing_host".to_string(),
                ok: false,
                reason: "No live BoomFlow Named Pipe v2 EDA session found in discovery directories; refusing to mark --live tests as passed without a dedicated EDA host session.".to_string(),
                discovery_dirs_checked: checked_dirs,
                sessions_found: sessions,
            }
        } else {
            LiveProbeReport {
                requested: true,
                status: "host_discovered_manual_harness_required".to_string(),
                ok: false,
                reason: format!(
                    "Discovered {} live v2 session(s), but automated mutation against active user designs is blocked; launch a dedicated fixture copy session with BOOMFLOW_LIVE_TEST_SESSION to execute live mutations.",
                    sessions.len()
                ),
                discovery_dirs_checked: checked_dirs,
                sessions_found: sessions,
            }
        }
    } else {
        LiveProbeReport {
            requested: false,
            status: "not_requested".to_string(),
            ok: true,
            reason: "Offline test mode only (pass --live to probe for a live Named Pipe v2 EDA session).".to_string(),
            discovery_dirs_checked: vec![],
            sessions_found: vec![],
        }
    };

    let manifest_ok = !manifest_diags
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);
    let forms_ok = form_results.iter().all(|f| f.ok);
    let fixtures_ok = fixture_results.iter().all(|f| f.ok);
    let overall_ok = manifest_ok && scan_report.ok && forms_ok && fixtures_ok && live_report.ok;
    let exit_code = if overall_ok { 0 } else { 1 };

    if json_out {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct TestOutput {
            ok: bool,
            plugin_id: String,
            manifest_ok: bool,
            scan_ok: bool,
            forms_ok: bool,
            fixtures_ok: bool,
            live_status: String,
            scan_diagnostics: Vec<Diagnostic>,
            forms: Vec<FormValidationOutcome>,
            fixtures: Vec<FixtureRunOutcome>,
            live: LiveProbeReport,
        }
        let out = TestOutput {
            ok: overall_ok,
            plugin_id: manifest.id,
            manifest_ok,
            scan_ok: scan_report.ok,
            forms_ok,
            fixtures_ok,
            live_status: live_report.status.clone(),
            scan_diagnostics: scan_report.diagnostics,
            forms: form_results,
            fixtures: fixture_results,
            live: live_report,
        };
        Ok((exit_code, serde_json::to_string_pretty(&out).unwrap()))
    } else {
        let mut buf = format!(
            "bfpm test '{}' -> {}\n  manifest+scan: {} | forms: {} ({} checked) | fixtures: {} ({} run)\n",
            manifest.id,
            if overall_ok { "PASS" } else { "FAIL" },
            if manifest_ok && scan_report.ok { "PASS" } else { "FAIL" },
            if forms_ok { "PASS" } else { "FAIL" },
            form_results.len(),
            if fixtures_ok { "PASS" } else { "FAIL" },
            fixture_results.len(),
        );
        for f in &form_results {
            buf.push_str(&format!(
                "  [form] {} -> {}\n",
                f.path,
                if f.ok { "PASS" } else { "FAIL" }
            ));
            for d in &f.diagnostics {
                buf.push_str(&format!("         [{:?}] {} {}\n", d.severity, d.code, d.message));
            }
        }
        for fx in &fixture_results {
            buf.push_str(&format!(
                "  [fixture] {} ({}) -> {} ({} op(s), {} ms)\n",
                fx.name, fx.command_id, fx.status, fx.ops_count, fx.elapsed_ms
            ));
            for fail in &fx.failures {
                buf.push_str(&format!("            FAIL: {}\n", fail));
            }
        }
        if live_report.requested {
            buf.push_str(&format!(
                "  [live] {} — {}\n",
                live_report.status, live_report.reason
            ));
        }
        Ok((exit_code, buf))
    }
}

const DEV_SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", ".bfpm-tmp", ".vscode"];

fn collect_file_hashes(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, String>,
) -> Result<(), PluginCoreError> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| PluginCoreError::io_err(format!("reading dir {}", dir.display()), e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| PluginCoreError::io_err(format!("iterating dir {}", dir.display()), e))?;
    entries.sort_by_key(|e| e.file_name());

    for ent in entries {
        let name = ent.file_name();
        let name_str = name.to_string_lossy();
        let path = ent.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| PluginCoreError::io_err(format!("stat {}", path.display()), e))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if DEV_SKIP_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            collect_file_hashes(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| PluginCoreError::InvalidArgument {
                    message: format!("strip_prefix failed: {}", e),
                })?
                .to_string_lossy()
                .replace('\\', "/");
            let sha = compute_file_sha256(&path)
                .map_err(|e| PluginCoreError::io_err(format!("hashing {}", rel), e))?;
            out.insert(rel, sha);
        }
    }
    Ok(())
}

fn cmd_dev(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut dir = PathBuf::from(".");
    let mut dir_set = false;
    let mut out_path: Option<PathBuf> = None;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm dev [dir] [-o|--out <dev-mounts.json>] [--json]\n".to_string(),
                ));
            }
            "-o" | "--out" => {
                out_path = Some(PathBuf::from(take_opt_value(args, &mut i, "--out")?));
            }
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm dev`", a),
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

    let manifest_raw = fs::read_to_string(dir.join(MANIFEST_FILENAME)).map_err(|e| {
        PluginCoreError::io_err(
            format!("reading {}", dir.join(MANIFEST_FILENAME).display()),
            e,
        )
    })?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;
    let scan_report = scan_plugin_dir(&dir)?;
    let form_results = validate_plugin_forms(&dir, &manifest);
    let forms_ok = form_results.iter().all(|f| f.ok);

    if !scan_report.ok || !forms_ok {
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "DEV_VALIDATION_FAILED",
                "scanDiagnostics": scan_report.diagnostics,
                "forms": form_results,
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        return Ok((
            1,
            "Refusing to mount dev plugin with validation errors; run `bfpm test --json` to inspect diagnostics.\n"
                .to_string(),
        ));
    }

    let canonical_dir = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
    let mut file_hashes = BTreeMap::new();
    collect_file_hashes(&dir, &dir, &mut file_hashes)?;

    let target_path = out_path.unwrap_or_else(|| {
        if let Ok(env_p) = std::env::var("BOOMFLOW_DEV_MOUNTS_PATH") {
            if !env_p.trim().is_empty() {
                return PathBuf::from(env_p);
            }
        }
        std::env::temp_dir()
            .join("boomflow-dev")
            .join("dev-mounts.json")
    });

    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                PluginCoreError::io_err(format!("creating {}", parent.display()), e)
            })?;
        }
    }

    let watch_hint = "Hot-reload declarative forms, JSON assets, and managed QuickJS bundles on fileHashes change; re-confirm native SKILL/Tcl edits and restart EDA if native symbols remain loaded.";
    let now_ms = now_epoch_ms();

    let mut mounts_map = serde_json::Map::new();
    if let Ok(existing_raw) = fs::read_to_string(&target_path) {
        if let Ok(existing_val) = serde_json::from_str::<Value>(&existing_raw) {
            if let Some(existing_mounts) = existing_val.get("mounts").and_then(Value::as_object) {
                mounts_map = existing_mounts.clone();
            }
        }
    }

    let entry_obj = json!({
        "devMode": true,
        "pluginId": manifest.id,
        "version": manifest.version,
        "sourceDir": canonical_dir.to_string_lossy().to_string(),
        "fileHashes": file_hashes,
        "watchHint": watch_hint,
        "updatedAtMs": now_ms,
    });
    mounts_map.insert(manifest.id.clone(), entry_obj.clone());

    let descriptor = json!({
        "schemaVersion": 1,
        "devMode": true,
        "pluginId": manifest.id,
        "version": manifest.version,
        "sourceDir": canonical_dir.to_string_lossy().to_string(),
        "fileHashes": file_hashes,
        "watchHint": watch_hint,
        "updatedAtMs": now_ms,
        "mounts": Value::Object(mounts_map),
    });

    let serialized = format!("{}\n", serde_json::to_string_pretty(&descriptor).unwrap());
    fs::write(&target_path, &serialized)
        .map_err(|e| PluginCoreError::io_err(format!("writing {}", target_path.display()), e))?;

    if json_out {
        let out = json!({
            "ok": true,
            "devMode": true,
            "pluginId": manifest.id,
            "version": manifest.version,
            "sourceDir": canonical_dir.to_string_lossy().to_string(),
            "descriptorPath": target_path.to_string_lossy().to_string(),
            "fileCount": file_hashes.len(),
            "fileHashes": file_hashes,
            "watchHint": watch_hint,
        });
        Ok((0, serde_json::to_string_pretty(&out).unwrap()))
    } else {
        Ok((
            0,
            format!(
                "Mounted dev plugin '{}' v{} ({} files hashed)\nDescriptor: {}\nHint: {}\n",
                manifest.id,
                manifest.version,
                file_hashes.len(),
                target_path.display(),
                watch_hint
            ),
        ))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JournalEntryView {
    operation_id: String,
    #[serde(default)]
    request_id: String,
    #[serde(default)]
    plan_id: Option<String>,
    #[serde(default)]
    source_id: String,
    #[serde(default)]
    plugin_id: String,
    #[serde(default)]
    plugin_version: String,
    #[serde(default)]
    plugin_digest: String,
    #[serde(default)]
    command_id: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    document_epoch: u64,
    #[serde(default)]
    args_digest: String,
    status: String,
    #[serde(default)]
    created_at_ms: u64,
    #[serde(default)]
    updated_at_ms: u64,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    backup_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct JournalFileView {
    #[serde(default)]
    schema_version: u32,
    #[serde(default)]
    entries: Vec<JournalEntryView>,
    #[serde(default)]
    crash_records: Vec<Value>,
}

fn reconciliation_guidance_for(status: &str, backup_path: Option<&str>) -> String {
    let backup_note = backup_path
        .map(|p| format!(" Pre-write backup recorded at: {}.", p))
        .unwrap_or_default();
    match status {
        "queued" => "Operation is queued and has not started mutating the design; safe to cancel or wait.".to_string(),
        "dropped" => "Operation was dropped before execution (expired, target changed, revoked, or cancelled). Zero writes occurred; regenerate a fresh plan.".to_string(),
        "running" | "committing" => format!("Operation is currently in flight. Do NOT re-run or retry; wait for terminal confirmation or reconcile if the EDA host disconnected.{}", backup_note),
        "committed" => format!("Operation committed cleanly. No recovery needed; use EDA Undo or backup snapshot if reverting intentionally.{}", backup_note),
        "rolled_back" => "Operation failed and all changes were verified rolled back. Safe to inspect error detail and plan again.".to_string(),
        "failed" => "Operation failed before applying mutations. Review error detail before retrying with a new operationId.".to_string(),
        "partial" => format!("Operation partially applied! Inspect affected objects in the EDA design and either complete remaining items manually or restore from backup before proceeding.{}", backup_note),
        "unknown" => format!("RESULT UNKNOWN — conflicting mutations on this EDA session are blocked. Do NOT blindly retry; re-read target objects in the EDA host, inspect recovery backup, and reconcile explicitly before unlocking.{}", backup_note),
        other => format!("Unrecognized operation status '{}'; inspect recovery journal manually before retrying.{}", other, backup_note),
    }
}

fn resolve_journal_candidates(explicit: Option<PathBuf>) -> Vec<PathBuf> {
    if let Some(p) = explicit {
        return vec![p];
    }
    let mut out = Vec::new();
    if let Ok(env_p) = std::env::var("BOOMFLOW_RECOVERY_JOURNAL") {
        if !env_p.trim().is_empty() {
            out.push(PathBuf::from(env_p));
        }
    }
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local_app).join("BoomFlow");
        out.push(base.join("ext-runtime").join("recovery-journal.json"));
        out.push(base.join("recovery-journal.json"));
    }
    out
}

fn cmd_status(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut operation_id: Option<String> = None;
    let mut journal_path: Option<PathBuf> = None;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm status <operationId> [--journal <path>] [--json]\n".to_string(),
                ));
            }
            "-j" | "--journal" => {
                journal_path = Some(PathBuf::from(take_opt_value(args, &mut i, "--journal")?));
            }
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm status`", a),
                });
            }
            pos => {
                if operation_id.is_some() {
                    return Err(PluginCoreError::InvalidArgument {
                        message: format!("unexpected extra argument '{}'", pos),
                    });
                }
                operation_id = Some(pos.to_string());
            }
        }
        i += 1;
    }

    let op_id = operation_id.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `<operationId>` argument".to_string(),
    })?;

    let candidates = resolve_journal_candidates(journal_path);
    let existing = candidates.iter().find(|p| p.is_file()).cloned();

    let Some(resolved_path) = existing else {
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "JOURNAL_NOT_FOUND",
                "operationId": op_id,
                "checkedPaths": candidates.iter().map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>(),
                "guidance": "Pass --journal <path/to/recovery-journal.json> to inspect a specific BoomFlow recovery journal (read-only).",
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        return Ok((
            1,
            format!(
                "Recovery journal not found for operation '{}'. Pass --journal <path>.\n",
                op_id
            ),
        ));
    };

    // Strictly read-only: NEVER writes to the journal file!
    let raw = fs::read_to_string(&resolved_path).map_err(|e| {
        PluginCoreError::io_err(format!("reading journal {}", resolved_path.display()), e)
    })?;
    let journal: JournalFileView =
        serde_json::from_str(&raw).map_err(|e| PluginCoreError::ManifestParse {
            message: format!("invalid RecoveryJournal JSON in {}: {}", resolved_path.display(), e),
        })?;

    let Some(entry) = journal.entries.into_iter().find(|e| e.operation_id == op_id) else {
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "OPERATION_NOT_FOUND",
                "operationId": op_id,
                "journalPath": resolved_path.to_string_lossy().to_string(),
                "guidance": "Verify operationId spelling or check whether the journal has rotated older terminal entries.",
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        return Ok((
            1,
            format!(
                "Operation '{}' not found in {}\n",
                op_id,
                resolved_path.display()
            ),
        ));
    };

    let guidance = reconciliation_guidance_for(&entry.status, entry.backup_path.as_deref());
    let is_terminal = matches!(
        entry.status.as_str(),
        "dropped" | "committed" | "rolled_back" | "failed" | "partial"
    );
    let safe_to_retry = matches!(entry.status.as_str(), "dropped" | "rolled_back" | "failed");

    if json_out {
        let payload = json!({
            "ok": true,
            "readOnly": true,
            "journalPath": resolved_path.to_string_lossy().to_string(),
            "operation": entry,
            "isTerminal": is_terminal,
            "safeToRetry": safe_to_retry,
            "reconciliationGuidance": guidance,
        });
        Ok((0, serde_json::to_string_pretty(&payload).unwrap()))
    } else {
        Ok((
            0,
            format!(
                "Operation: {} ({})\nPlugin: {} v{} | Command: {} | Host: {} (session {}, epoch {})\nJournal: {}\nDetail: {}\nSafe to retry: {}\nGuidance: {}\n",
                entry.operation_id,
                entry.status,
                entry.plugin_id,
                entry.plugin_version,
                entry.command_id,
                entry.host,
                entry.session_id,
                entry.document_epoch,
                resolved_path.display(),
                if entry.detail.is_empty() { "-" } else { &entry.detail },
                safe_to_retry,
                guidance
            ),
        ))
    }
}

fn cmd_run(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut plugin_dir: Option<PathBuf> = None;
    let mut command_id: Option<String> = None;
    let mut args_json_raw: Option<String> = None;
    let mut fixture_path: Option<PathBuf> = None;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm run <pluginDir> <commandId> [--args <json>] [--fixture <path>] [--json]\n"
                        .to_string(),
                ));
            }
            "--args" => args_json_raw = Some(take_opt_value(args, &mut i, "--args")?),
            "-f" | "--fixture" => {
                fixture_path = Some(PathBuf::from(take_opt_value(args, &mut i, "--fixture")?));
            }
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm run`", a),
                });
            }
            pos => {
                if plugin_dir.is_none() {
                    plugin_dir = Some(PathBuf::from(pos));
                } else if command_id.is_none() {
                    command_id = Some(pos.to_string());
                } else {
                    return Err(PluginCoreError::InvalidArgument {
                        message: format!("unexpected extra argument '{}'", pos),
                    });
                }
            }
        }
        i += 1;
    }

    let dir = plugin_dir.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `<pluginDir>` argument".to_string(),
    })?;
    let cmd_id = command_id.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `<commandId>` argument".to_string(),
    })?;

    let manifest_raw = fs::read_to_string(dir.join(MANIFEST_FILENAME)).map_err(|e| {
        PluginCoreError::io_err(
            format!("reading {}", dir.join(MANIFEST_FILENAME).display()),
            e,
        )
    })?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;

    let Some(cmd) = manifest.contributes.commands.iter().find(|c| c.id == cmd_id) else {
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "COMMAND_NOT_FOUND",
                "pluginId": manifest.id,
                "commandId": cmd_id,
                "error": format!("Command '{}' not found in {}", cmd_id, MANIFEST_FILENAME),
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        return Ok((1, format!("Command '{}' not found in {}\n", cmd_id, MANIFEST_FILENAME)));
    };

    if cmd.runtime != PluginRuntime::Quickjs {
        let (code, msg) = match cmd.runtime {
            PluginRuntime::Skill | PluginRuntime::Tcl | PluginRuntime::Process => (
                "BRIDGE_V2_REQUIRED",
                format!(
                    "Native '{}' command '{}' requires an authenticated live BoomFlow Named Pipe v2 EDA session and explicit user consent; it cannot run offline.",
                    cmd.runtime.as_str(),
                    cmd.id
                ),
            ),
            PluginRuntime::Wasm => (
                "SANDBOX_WASM_RESERVED_P4",
                format!(
                    "WASM command '{}' uses the reserved P4 WASM runtime; use QuickJS-ng for v1 offline execution.",
                    cmd.id
                ),
            ),
            PluginRuntime::None => (
                "HOST_ACTION_REQUIRED",
                format!(
                    "Host-declarative command '{}' requires the BoomFlow desktop host runtime.",
                    cmd.id
                ),
            ),
            PluginRuntime::Quickjs => unreachable!(),
        };
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": code,
                "pluginId": manifest.id,
                "commandId": cmd.id,
                "runtime": cmd.runtime.as_str(),
                "error": msg,
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        return Ok((1, format!("[{}] {}\n", code, msg)));
    }

    let cli_args: Option<Value> = match args_json_raw {
        Some(raw) => Some(serde_json::from_str(&raw).map_err(|e| {
            PluginCoreError::InvalidArgument {
                message: format!("invalid JSON for --args: {}", e),
            }
        })?),
        None => None,
    };

    let (mut effective_args, ir_snapshot, hook_event, payload) = match fixture_path {
        Some(ref fp) => {
            let fx = load_fixture_file(fp)?;
            (
                if fx.args.is_null() { json!({}) } else { fx.args },
                fx.ir.unwrap_or_else(|| json!({})),
                fx.hook_event,
                fx.payload,
            )
        }
        None => (json!({}), json!({}), None, None),
    };

    if let Some(cli_val) = cli_args {
        if let (Some(base_obj), Some(cli_obj)) = (effective_args.as_object_mut(), cli_val.as_object()) {
            for (k, v) in cli_obj {
                base_obj.insert(k.clone(), v.clone());
            }
        } else {
            effective_args = cli_val;
        }
    }

    let entry_rel = cmd.entry.as_deref().ok_or_else(|| PluginCoreError::InvalidArgument {
        message: format!("QuickJS command '{}' is missing 'entry' path", cmd.id),
    })?;
    let entry_full = dir.join(entry_rel);
    let entry_bytes = fs::read(&entry_full)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", entry_full.display()), e))?;

    let mut budget = SandboxResourceBudget::default();
    if let Some(t) = cmd.timeout_ms {
        budget.timeout_ms = t.clamp(100, 60_000);
    }

    let req = SandboxExecRequest {
        plugin_id: manifest.id.clone(),
        plugin_digest: compute_file_sha256(&entry_full)
            .map_err(|e| PluginCoreError::io_err(format!("hashing {}", entry_full.display()), e))?,
        entry_bytes,
        command_id: cmd.id.clone(),
        args: effective_args,
        ir_snapshot,
        hook_event,
        payload,
        budget,
    };

    match execute_quickjs(&req) {
        Ok(res) => {
            if json_out {
                let out = json!({
                    "ok": true,
                    "pluginId": manifest.id,
                    "commandId": cmd.id,
                    "runtime": "quickjs",
                    "operations": res.operations,
                    "report": res.report,
                    "items": res.items,
                    "decision": res.decision,
                    "summary": res.summary,
                    "logs": res.logs,
                    "elapsedMs": res.elapsed_ms,
                });
                Ok((0, serde_json::to_string_pretty(&out).unwrap()))
            } else {
                let mut buf = format!(
                    "Ran {}:{} (quickjs) in {} ms — {} proposed op(s)\n",
                    manifest.id,
                    cmd.id,
                    res.elapsed_ms,
                    res.operations.len()
                );
                if let Some(s) = &res.summary {
                    buf.push_str(&format!("Summary: {}\n", s));
                }
                for line in &res.logs {
                    buf.push_str(&format!("  [log] {}\n", line));
                }
                if !res.operations.is_empty() {
                    buf.push_str(&format!(
                        "Operations:\n{}\n",
                        serde_json::to_string_pretty(&res.operations).unwrap()
                    ));
                }
                Ok((0, buf))
            }
        }
        Err(err) => {
            if json_out {
                let payload = json!({
                    "ok": false,
                    "errorCode": err.code,
                    "pluginId": manifest.id,
                    "commandId": cmd.id,
                    "error": err.message,
                    "detail": err.detail,
                });
                Ok((1, serde_json::to_string_pretty(&payload).unwrap()))
            } else {
                Ok((1, format!("error: {}\n", err)))
            }
        }
    }
}

fn cmd_pack(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut dir = PathBuf::from(".");
    let mut dir_set = false;
    let mut out_path: Option<PathBuf> = None;
    let mut json_out = false;
    let mut no_check = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm pack [dir] [-o|--out <path>] [--no-check] [--json]\n".to_string(),
                ));
            }
            "-o" | "--out" => out_path = Some(PathBuf::from(take_opt_value(args, &mut i, "--out")?)),
            "--json" => json_out = true,
            "--no-check" => no_check = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm pack`", a),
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

    let manifest_raw = fs::read_to_string(dir.join(MANIFEST_FILENAME)).map_err(|e| {
        PluginCoreError::io_err(
            format!("reading {}", dir.join(MANIFEST_FILENAME).display()),
            e,
        )
    })?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;

    if !no_check {
        let report = scan_plugin_dir(&dir)?;
        if !report.ok {
            if json_out {
                let payload = json!({
                    "ok": false,
                    "errorCode": "SCAN_CHECK_FAILED",
                    "diagnostics": report.diagnostics,
                });
                return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
            }
            let mut msg = String::from("Refusing to pack plugin with check errors:\n");
            for d in report
                .diagnostics
                .iter()
                .filter(|d| d.severity == DiagnosticSeverity::Error)
            {
                msg.push_str(&format!("  [ERROR] {} {}\n", d.code, d.message));
            }
            return Ok((1, msg));
        }
    }

    let target_bfpkg = out_path
        .unwrap_or_else(|| dir.join(format!("{}-{}.bfpkg", manifest.id, manifest.version)));
    let summary = pack_plugin_dir(&dir, &target_bfpkg)?;

    if json_out {
        Ok((0, serde_json::to_string_pretty(&summary).unwrap()))
    } else {
        Ok((
            0,
            format!(
                "Packed {} ({} files, {} bytes)\nSHA-256: {}\n",
                summary.output_path, summary.entry_count, summary.total_bytes, summary.package_sha256
            ),
        ))
    }
}

fn cmd_inspect(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut bfpkg: Option<PathBuf> = None;
    let mut json_out = false;

    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => {
                return Ok((0, "USAGE: bfpm inspect <bfpkg> [--json]\n".to_string()));
            }
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm inspect`", a),
                });
            }
            pos => {
                if bfpkg.is_some() {
                    return Err(PluginCoreError::InvalidArgument {
                        message: format!("unexpected extra argument '{}'", pos),
                    });
                }
                bfpkg = Some(PathBuf::from(pos));
            }
        }
    }

    let bfpkg_path = bfpkg.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `<bfpkg>` path argument".to_string(),
    })?;

    let summary = inspect_bfpkg(&bfpkg_path, &SafeUnpackLimits::default())?;
    let has_errors = summary.manifest.is_none()
        || summary
            .manifest_diagnostics
            .iter()
            .any(|d| d.severity == DiagnosticSeverity::Error);
    let exit_code = if has_errors { 1 } else { 0 };

    if json_out {
        Ok((exit_code, serde_json::to_string_pretty(&summary).unwrap()))
    } else {
        let mut buf = format!(
            "Archive: {}\nSHA-256: {}\nEntries: {} | Uncompressed bytes: {}\n",
            bfpkg_path.display(),
            summary.package_sha256,
            summary.entry_count,
            summary.total_bytes
        );
        if let Some(m) = &summary.manifest {
            buf.push_str(&format!(
                "Plugin: {} v{} (publisher: {})\n",
                m.id, m.version, m.publisher
            ));
        } else {
            buf.push_str("Plugin: <missing boomflow-plugin.json>\n");
        }
        if !summary.manifest_diagnostics.is_empty() {
            buf.push_str("Manifest diagnostics:\n");
            for d in &summary.manifest_diagnostics {
                buf.push_str(&format!("  [{:?}] {} {}\n", d.severity, d.code, d.message));
            }
        }
        buf.push_str("Files:\n");
        for (path, hash) in &summary.file_hashes {
            buf.push_str(&format!("  {}  {}\n", &hash[..12], path));
        }
        Ok((exit_code, buf))
    }
}

fn cmd_schema(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut out_path: Option<PathBuf> = None;
    let mut schema_name = "plugin".to_string();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm schema [--name plugin|ir-board|ir-schematic|mutation-ops|declarative-form] [--out <path>]\n"
                        .to_string(),
                ));
            }
            "-n" | "--name" => schema_name = take_opt_value(args, &mut i, "--name")?,
            "-o" | "--out" => out_path = Some(PathBuf::from(take_opt_value(args, &mut i, "--out")?)),
            a => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown argument '{}' for `bfpm schema`", a),
                });
            }
        }
        i += 1;
    }

    let (canonical_label, schema) = match schema_name.trim().to_ascii_lowercase().as_str() {
        "plugin" | "manifest" => ("plugin-v1", canonical_manifest_json_schema()),
        "ir-board" | "board-ir" => ("ir-board-v1", ir_board_v1_schema()),
        "ir-schematic" | "schematic-ir" => ("ir-schematic-v1", ir_schematic_v1_schema()),
        "mutation-ops" | "mutation" => ("mutation-ops-v1", mutation_ops_v1_schema()),
        "declarative-form" | "form" => ("declarative-form-v1", declarative_form_v1_schema()),
        other => {
            return Err(PluginCoreError::InvalidArgument {
                message: format!(
                    "unknown schema name '{}'; expected one of: plugin, ir-board, ir-schematic, mutation-ops, declarative-form",
                    other
                ),
            });
        }
    };
    let rendered = format!("{}\n", serde_json::to_string_pretty(&schema).unwrap());

    if let Some(path) = out_path {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    PluginCoreError::io_err(format!("creating {}", parent.display()), e)
                })?;
            }
        }
        fs::write(&path, &rendered)
            .map_err(|e| PluginCoreError::io_err(format!("writing {}", path.display()), e))?;
        Ok((
            0,
            format!("Wrote canonical {} schema to {}\n", canonical_label, path.display()),
        ))
    } else {
        Ok((0, rendered))
    }
}

fn cmd_migrate(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut input_path: Option<PathBuf> = None;
    let mut out_path: Option<PathBuf> = None;
    let mut in_place = false;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm migrate <manifest.json> [-o|--out <path>] [--in-place] [--json]\n"
                        .to_string(),
                ));
            }
            "-o" | "--out" => out_path = Some(PathBuf::from(take_opt_value(args, &mut i, "--out")?)),
            "--in-place" => in_place = true,
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm migrate`", a),
                });
            }
            pos => {
                if input_path.is_some() {
                    return Err(PluginCoreError::InvalidArgument {
                        message: format!("unexpected extra argument '{}'", pos),
                    });
                }
                input_path = Some(PathBuf::from(pos));
            }
        }
        i += 1;
    }

    let src = input_path.ok_or_else(|| PluginCoreError::InvalidArgument {
        message: "missing required `<manifest.json>` path argument".to_string(),
    })?;
    let raw_str = fs::read_to_string(&src)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", src.display()), e))?;
    let raw_val: Value =
        serde_json::from_str(&raw_str).map_err(|e| PluginCoreError::ManifestParse {
            message: format!("invalid JSON in {}: {}", src.display(), e),
        })?;

    let (migrated, notes) = migrate_v5_manifest(&raw_val)?;
    let diagnostics = validate_manifest(&migrated);
    let ok = !diagnostics
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);

    let write_target: Option<&Path> = if let Some(ref p) = out_path {
        Some(p.as_path())
    } else if in_place {
        Some(src.as_path())
    } else {
        None
    };

    if let Some(target) = write_target {
        if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    PluginCoreError::io_err(format!("creating {}", parent.display()), e)
                })?;
            }
        }
        let pretty = format!("{}\n", serde_json::to_string_pretty(&migrated).unwrap());
        fs::write(target, pretty)
            .map_err(|e| PluginCoreError::io_err(format!("writing {}", target.display()), e))?;
    }

    let exit_code = if ok { 0 } else { 1 };
    if json_out {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct MigrateOutput {
            ok: bool,
            notes: Vec<String>,
            diagnostics: Vec<Diagnostic>,
            manifest: PluginManifest,
        }
        let out = MigrateOutput {
            ok,
            notes,
            diagnostics,
            manifest: migrated,
        };
        Ok((exit_code, serde_json::to_string_pretty(&out).unwrap()))
    } else {
        let mut buf = String::from("Migration notes:\n");
        for note in &notes {
            buf.push_str(&format!("  * {}\n", note));
        }
        if !diagnostics.is_empty() {
            buf.push_str("\nPost-migration diagnostics:\n");
            for d in &diagnostics {
                buf.push_str(&format!("  [{:?}] {} {}\n", d.severity, d.code, d.message));
            }
        }
        buf.push_str("\nMigrated Manifest v1:\n");
        buf.push_str(&serde_json::to_string_pretty(&migrated).unwrap());
        buf.push('\n');
        Ok((exit_code, buf))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(args: &[&str]) -> Vec<String> {
        args.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn cli_end_to_end_init_check_pack_inspect_schema_migrate() {
        let base = std::env::temp_dir().join(format!("bfpm_cli_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let plugin_dir = base.join("acme.demo");
        let pkg_path = base.join("acme.demo-0.1.0.bfpkg");
        let schema_path = base.join("plugin-v1.schema.json");
        let ir_schema_path = base.join("ir-board-v1.schema.json");
        let v5_path = base.join("v5.json");

        // 1. init
        let (code, out) = run(&s(&[
            "init",
            plugin_dir.to_str().unwrap(),
            "--template",
            "logic-quickjs",
            "--publisher",
            "acme",
            "--name",
            "demo",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code, 0);
        let init_json: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(init_json["ok"], true);
        assert_eq!(init_json["pluginId"], "acme.demo");

        // 2. check --json
        let (code, out) = run(&s(&["check", plugin_dir.to_str().unwrap(), "--json"])).unwrap();
        assert_eq!(code, 0);
        let check_json: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(check_json["ok"], true);

        // 3. pack -o ... --json
        let (code, out) = run(&s(&[
            "pack",
            plugin_dir.to_str().unwrap(),
            "-o",
            pkg_path.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code, 0);
        let pack_json: Value = serde_json::from_str(&out).unwrap();
        let pack_sha = pack_json["packageSha256"].as_str().unwrap().to_string();
        assert_eq!(pack_sha.len(), 64);

        // 4. inspect --json
        let (code, out) = run(&s(&["inspect", pkg_path.to_str().unwrap(), "--json"])).unwrap();
        assert_eq!(code, 0);
        let inspect_json: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(inspect_json["packageSha256"], pack_sha);
        assert_eq!(inspect_json["manifest"]["id"], "acme.demo");

        // 5. schema --out & --name
        let (code, _) = run(&s(&["schema", "--out", schema_path.to_str().unwrap()])).unwrap();
        assert_eq!(code, 0);
        assert!(schema_path.is_file());
        let (code, _) = run(&s(&[
            "schema",
            "--name",
            "ir-board",
            "--out",
            ir_schema_path.to_str().unwrap(),
        ]))
        .unwrap();
        assert_eq!(code, 0);
        let ir_schema: Value =
            serde_json::from_str(&fs::read_to_string(&ir_schema_path).unwrap()).unwrap();
        assert_eq!(ir_schema["$id"], plugin_core::IR_BOARD_SCHEMA_URL);

        // 6. migrate --json
        fs::write(
            &v5_path,
            r#"{
                "id": "acme.legacy",
                "version": "1.0.0",
                "kind": "script.skill",
                "displayName": { "zh": "旧脚本", "en": "Legacy" },
                "description": { "zh": "旧版草稿", "en": "Legacy draft" },
                "engines": { "boomflow": ">=0.4.0", "allegro": ">=16.6" },
                "permissions": { "allegro.read": "Read board" },
                "contributes": {
                    "commands": [{
                        "id": "acme_legacy_run",
                        "host": "allegro",
                        "entry": "skill/legacy.il",
                        "execution": "native-advisory",
                        "permissions": ["allegro.read"],
                        "nativeCommand": "bf_acme_legacy"
                    }]
                }
            }"#,
        )
        .unwrap();
        let (code, out) = run(&s(&["migrate", v5_path.to_str().unwrap(), "--json"])).unwrap();
        assert_eq!(code, 0);
        let mig_json: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(mig_json["ok"], true);
        assert_eq!(mig_json["manifest"]["contributes"]["commands"][0]["runtime"], "skill");
        assert_eq!(mig_json["manifest"]["contributes"]["commands"][0]["execution"], "native");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cli_check_fix_repairs_missing_permissions_and_returns_zero() {
        let base = std::env::temp_dir().join(format!("bfpm_cli_fix_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let plugin_dir = base.join("acme.fixtool");

        let (code, _) = run(&s(&[
            "init",
            plugin_dir.to_str().unwrap(),
            "--template",
            "script-skill",
            "--publisher",
            "acme",
            "--name",
            "fixtool",
        ]))
        .unwrap();
        assert_eq!(code, 0);

        fs::write(
            plugin_dir.join("skill/fixtool.il"),
            "procedure(acme_fixtool_apply(args)\n  outfile(\"out.txt\")\n  list(t nil nil)\n)\n",
        )
        .unwrap();

        let (code_before, out_before) =
            run(&s(&["check", plugin_dir.to_str().unwrap(), "--json"])).unwrap();
        assert_eq!(code_before, 1);
        let j_before: Value = serde_json::from_str(&out_before).unwrap();
        assert_eq!(j_before["ok"], false);

        let (code_fix, out_fix) =
            run(&s(&["check", plugin_dir.to_str().unwrap(), "--fix", "--json"])).unwrap();
        assert_eq!(code_fix, 0);
        let j_fix: Value = serde_json::from_str(&out_fix).unwrap();
        assert_eq!(j_fix["ok"], true);
        assert!(!j_fix["appliedFixes"].as_array().unwrap().is_empty());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cli_p2_p3_test_dev_run_status_and_live_missing_host() {
        let base = std::env::temp_dir().join(format!("bfpm_p2p3_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let plugin_dir = base.join("acme.align");
        let (code, _) = run(&s(&[
            "init",
            plugin_dir.to_str().unwrap(),
            "--template",
            "declarative",
            "--publisher",
            "acme",
            "--name",
            "align",
        ]))
        .unwrap();
        assert_eq!(code, 0);

        // Add QuickJS fixture asserting moveRefdes.v1 + report keys
        fs::create_dir_all(plugin_dir.join("tests/fixtures")).unwrap();
        fs::write(
            plugin_dir.join("logic/index.js"),
            r#"
                function plan(ctx) {
                    const ops = [];
                    for (const c of (ctx.ir.components || [])) {
                        if (c.refdesText && !c.refdesText.locked) {
                            ops.push({
                                op: "moveRefdes.v1",
                                objectKey: c.refdesText.objectKey,
                                expect: { xDb: c.refdesText.xDb, yDb: c.refdesText.yDb, locked: false },
                                set: { xDb: c.refdesText.xDb + 25, yDb: c.refdesText.yDb }
                            });
                        }
                    }
                    return {
                        summary: "aligned " + ops.length,
                        operations: ops,
                        report: { movedCount: ops.length, rows: ops }
                    };
                }
                module.exports = { plan };
            "#,
        )
        .unwrap();

        let fixture_path = plugin_dir.join("tests/fixtures/basic.json");
        fs::write(
            &fixture_path,
            serde_json::to_string_pretty(&json!({
                "name": "basic-refdes-align",
                "args": { "filterPrefix": "R", "limit": 10 },
                "ir": {
                    "irVersion": 1,
                    "components": [
                        {
                            "objectKey": "component_1",
                            "refdes": "R1",
                            "footprint": "R0603",
                            "xDb": 1000,
                            "yDb": 1000,
                            "rotation": 0,
                            "layer": "TOP",
                            "refdesText": {
                                "objectKey": "component_1/refdes_text_1",
                                "xDb": 1000,
                                "yDb": 1050,
                                "rotation": 0,
                                "layer": "PACKAGE GEOMETRY/SILKSCREEN_TOP",
                                "locked": false
                            }
                        }
                    ]
                },
                "expectOpsCount": 1,
                "expectOpTypes": ["moveRefdes.v1"],
                "expectReportKeys": ["movedCount", "rows"]
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. bfpm test --json (offline passes manifest + scan + declarative form + QuickJS fixture!)
        let (code, out) = run(&s(&["test", plugin_dir.to_str().unwrap(), "--json"])).unwrap();
        assert_eq!(code, 0, "bfpm test failed: {}", out);
        let test_json: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(test_json["ok"], true);
        assert_eq!(test_json["formsOk"], true);
        assert_eq!(test_json["fixturesOk"], true);
        assert_eq!(test_json["fixtures"][0]["opsCount"], 1);

        // 2. bfpm test --live with empty discovery dir MUST fail cleanly with skipped_missing_host
        let empty_disc = base.join("empty-discovery");
        fs::create_dir_all(&empty_disc).unwrap();
        std::env::set_var("BOOMFLOW_BRIDGE_DISCOVERY_DIR", &empty_disc);
        let (code_live, out_live) =
            run(&s(&["test", plugin_dir.to_str().unwrap(), "--live", "--json"])).unwrap();
        std::env::remove_var("BOOMFLOW_BRIDGE_DISCOVERY_DIR");
        assert_eq!(code_live, 1);
        let live_json: Value = serde_json::from_str(&out_live).unwrap();
        assert_eq!(live_json["ok"], false);
        assert_eq!(live_json["liveStatus"], "skipped_missing_host");

        // 3. bfpm dev --out ... --json
        let dev_out = base.join("dev-mounts.json");
        let (code_dev, out_dev) = run(&s(&[
            "dev",
            plugin_dir.to_str().unwrap(),
            "--out",
            dev_out.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_dev, 0, "bfpm dev failed: {}", out_dev);
        let dev_json: Value = serde_json::from_str(&out_dev).unwrap();
        assert_eq!(dev_json["devMode"], true);
        assert_eq!(dev_json["pluginId"], "acme.align");
        assert!(dev_out.is_file());
        let saved_dev: Value =
            serde_json::from_str(&fs::read_to_string(&dev_out).unwrap()).unwrap();
        assert_eq!(saved_dev["devMode"], true);
        assert!(saved_dev["fileHashes"]["forms/main.form.json"].is_string());

        // 4. bfpm run <dir> <cmdId> --args ... --fixture ... --json
        let (code_run, out_run) = run(&s(&[
            "run",
            plugin_dir.to_str().unwrap(),
            "acme_align_run",
            "--args",
            "{\"limit\":5}",
            "--fixture",
            fixture_path.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_run, 0, "bfpm run failed: {}", out_run);
        let run_json: Value = serde_json::from_str(&out_run).unwrap();
        assert_eq!(run_json["ok"], true);
        assert_eq!(run_json["operations"][0]["op"], "moveRefdes.v1");

        // 5. bfpm run on native SKILL command reports BRIDGE_V2_REQUIRED cleanly
        let skill_dir = base.join("acme.native");
        let (code_init, _) = run(&s(&[
            "init",
            skill_dir.to_str().unwrap(),
            "--template",
            "script-skill",
            "--publisher",
            "acme",
            "--name",
            "native",
        ]))
        .unwrap();
        assert_eq!(code_init, 0);
        let (code_native, out_native) = run(&s(&[
            "run",
            skill_dir.to_str().unwrap(),
            "acme_native_run",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_native, 1);
        let native_json: Value = serde_json::from_str(&out_native).unwrap();
        assert_eq!(native_json["errorCode"], "BRIDGE_V2_REQUIRED");

        // 6. bfpm status <opId> --journal <path> --json (read-only)
        let journal_path = base.join("recovery-journal.json");
        let journal_raw = serde_json::to_string_pretty(&json!({
            "schemaVersion": 1,
            "entries": [
                {
                    "operationId": "op_unknown_99",
                    "requestId": "req_99",
                    "planId": "plan_99",
                    "sourceId": "local",
                    "pluginId": "acme.align",
                    "pluginVersion": "0.1.0",
                    "pluginDigest": "abc",
                    "commandId": "acme_align_run",
                    "host": "allegro",
                    "sessionId": "allegro_1",
                    "documentEpoch": 2,
                    "argsDigest": "def",
                    "status": "unknown",
                    "createdAtMs": 1000,
                    "updatedAtMs": 2000,
                    "detail": "Bridge disconnected mid-commit",
                    "backupPath": "C:\\ProgramData\\BoomFlow\\snap_99.brd"
                }
            ],
            "crashRecords": []
        }))
        .unwrap();
        fs::write(&journal_path, &journal_raw).unwrap();
        let before_hash = compute_file_sha256(&journal_path).unwrap();

        let (code_st, out_st) = run(&s(&[
            "status",
            "op_unknown_99",
            "--journal",
            journal_path.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_st, 0, "bfpm status failed: {}", out_st);
        let st_json: Value = serde_json::from_str(&out_st).unwrap();
        assert_eq!(st_json["ok"], true);
        assert_eq!(st_json["readOnly"], true);
        assert_eq!(st_json["safeToRetry"], false);
        assert_eq!(st_json["operation"]["status"], "unknown");
        assert!(st_json["reconciliationGuidance"]
            .as_str()
            .unwrap()
            .contains("RESULT UNKNOWN"));
        // Verify journal file was untouched (strictly read-only)
        assert_eq!(compute_file_sha256(&journal_path).unwrap(), before_hash);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cli_test_rejects_cyclic_declarative_form_and_exports_all_five_schemas() {
        let base = std::env::temp_dir().join(format!("bfpm_form_schema_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let plugin_dir = base.join("acme.badform");
        let (code, _) = run(&s(&[
            "init",
            plugin_dir.to_str().unwrap(),
            "--template",
            "declarative",
            "--publisher",
            "acme",
            "--name",
            "badform",
        ]))
        .unwrap();
        assert_eq!(code, 0);

        // Overwrite form with cyclic visibleWhen dependency
        fs::write(
            plugin_dir.join("forms/main.form.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "title": { "en": "Cyclic Form" },
                "commandId": "acme_badform_run",
                "fields": [
                    {
                        "key": "a",
                        "type": "text",
                        "label": "A",
                        "visibleWhen": { "op": "eq", "field": "b", "value": "1" }
                    },
                    {
                        "key": "b",
                        "type": "text",
                        "label": "B",
                        "visibleWhen": { "op": "eq", "field": "a", "value": "1" }
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let (code_t, out_t) = run(&s(&["test", plugin_dir.to_str().unwrap(), "--json"])).unwrap();
        assert_eq!(code_t, 1);
        let j: Value = serde_json::from_str(&out_t).unwrap();
        assert_eq!(j["ok"], false);
        assert_eq!(j["formsOk"], false);
        assert!(j["forms"][0]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "FORM_PREDICATE_CYCLE"));

        // Verify all 5 schema names export cleanly
        for name in [
            "plugin",
            "ir-board",
            "ir-schematic",
            "mutation-ops",
            "declarative-form",
        ] {
            let (code_s, out_s) = run(&s(&["schema", "--name", name])).unwrap();
            assert_eq!(code_s, 0);
            let parsed: Value = serde_json::from_str(&out_s).unwrap();
            assert_eq!(
                parsed["$schema"],
                "https://json-schema.org/draft/2020-12/schema"
            );
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cli_p4_preview_declarative_webui_missing_edge_and_live_edge() {
        let base = std::env::temp_dir().join(format!("bfpm_p4_preview_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        // 1. Declarative plugin preview with --no-screenshot --json
        let decl_dir = base.join("acme.declprev");
        let (code, _) = run(&s(&[
            "init",
            decl_dir.to_str().unwrap(),
            "--template",
            "declarative",
            "--publisher",
            "acme",
            "--name",
            "declprev",
        ]))
        .unwrap();
        assert_eq!(code, 0);

        let decl_out = base.join("out-decl");
        let (code_p, out_p) = run(&s(&[
            "preview",
            decl_dir.to_str().unwrap(),
            "--out",
            decl_out.to_str().unwrap(),
            "--no-screenshot",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_p, 0, "preview declarative --no-screenshot failed: {}", out_p);
        let pj: Value = serde_json::from_str(&out_p).unwrap();
        assert_eq!(pj["ok"], true);
        assert_eq!(pj["pluginId"], "acme.declprev");
        assert_eq!(pj["screenshotStatus"], "skipped_by_flag");
        assert_eq!(pj["screenshotsCaptured"], false);
        assert_eq!(pj["styles"].as_array().unwrap().len(), 7);
        assert_eq!(pj["modes"].as_array().unwrap().len(), 2);
        assert_eq!(pj["widths"].as_array().unwrap().len(), 2);
        assert_eq!(pj["isolationCaveat"], preview::ISOLATION_CAVEAT);
        let harness_html = fs::read_to_string(decl_out.join("preview-harness.html")).unwrap();
        assert!(harness_html.contains(".style-rhea"));
        assert!(harness_html.contains(".style-luma"));
        assert!(harness_html.contains("filterPrefix"));

        // 2. WebUI plugin preview with --no-screenshot --json (verifies ui/ copy + Mock Host bridge)
        let webui_dir = base.join("acme.webprev");
        let (code, _) = run(&s(&[
            "init",
            webui_dir.to_str().unwrap(),
            "--template",
            "webui",
            "--publisher",
            "acme",
            "--name",
            "webprev",
        ]))
        .unwrap();
        assert_eq!(code, 0);

        let webui_out = base.join("out-webui");
        let (code_w, out_w) = run(&s(&[
            "preview",
            webui_dir.to_str().unwrap(),
            "--out",
            webui_out.to_str().unwrap(),
            "--styles",
            "vega,rhea",
            "--modes",
            "light,dark",
            "--widths",
            "400,1080",
            "--no-screenshot",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_w, 0, "preview webui --no-screenshot failed: {}", out_w);
        let wj: Value = serde_json::from_str(&out_w).unwrap();
        assert_eq!(wj["ok"], true);
        assert_eq!(wj["surfaces"][0]["renderer"], "webui");
        assert!(webui_out.join("ui/index.html").is_file());
        assert!(webui_out.join("ui/app.js").is_file());
        let webui_harness = fs::read_to_string(webui_out.join("preview-harness.html")).unwrap();
        assert!(webui_harness.contains("bf:init"));
        assert!(webui_harness.contains("bf:theme"));
        assert!(webui_harness.contains("bf:rpc:resp"));

        // 3. Missing msedge.exe simulation -> MUST report skipped_missing_msedge, never claim captured
        let missing_out = base.join("out-missing-edge");
        std::env::set_var("BFPM_MSEDGE_PATH", "none");
        let (code_m, out_m) = run(&s(&[
            "preview",
            decl_dir.to_str().unwrap(),
            "--out",
            missing_out.to_str().unwrap(),
            "--styles",
            "nova",
            "--modes",
            "dark",
            "--widths",
            "400",
            "--json",
        ]))
        .unwrap();
        std::env::remove_var("BFPM_MSEDGE_PATH");
        assert_eq!(code_m, 0, "preview missing edge failed: {}", out_m);
        let mj: Value = serde_json::from_str(&out_m).unwrap();
        assert_eq!(mj["ok"], true);
        assert_eq!(mj["screenshotStatus"], "skipped_missing_msedge");
        assert_eq!(mj["screenshotsCaptured"], false);
        assert!(mj["screenshots"].as_array().unwrap().is_empty());
        assert!(missing_out.join("preview-harness.html").is_file());

        // 4. Live system msedge.exe smoke test (runs when msedge.exe is installed on host)
        if let Some(_edge) = preview::probe_system_msedge() {
            let live_out = base.join("out-live-edge");
            let (code_l, out_l) = run(&s(&[
                "preview",
                decl_dir.to_str().unwrap(),
                "--out",
                live_out.to_str().unwrap(),
                "--styles",
                "vega,rhea",
                "--modes",
                "dark",
                "--widths",
                "400",
                "--json",
            ]))
            .unwrap();
            assert_eq!(code_l, 0, "live msedge preview failed: {}", out_l);
            let lj: Value = serde_json::from_str(&out_l).unwrap();
            assert_eq!(lj["ok"], true);
            assert_eq!(lj["screenshotStatus"], "captured");
            assert_eq!(lj["screenshotsCaptured"], true);
            assert_eq!(lj["isolationCaveat"], preview::ISOLATION_CAVEAT);
            let shots = lj["screenshots"].as_array().unwrap();
            assert_eq!(shots.len(), 2);
            for shot in shots {
                assert_eq!(shot["ok"], true);
                let png_path = PathBuf::from(shot["path"].as_str().unwrap());
                let bytes = fs::read(&png_path).unwrap();
                assert!(bytes.len() > 100);
                assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
            }

            // Live Edge WebUI smoke test (verifies opaque sandbox iframe + ES module + Mock Host)
            let live_webui_out = base.join("out-live-webui-edge");
            let (code_lw, out_lw) = run(&s(&[
                "preview",
                webui_dir.to_str().unwrap(),
                "--out",
                live_webui_out.to_str().unwrap(),
                "--styles",
                "nova",
                "--modes",
                "light",
                "--widths",
                "1080",
                "--json",
            ]))
            .unwrap();
            assert_eq!(code_lw, 0, "live msedge webui preview failed: {}", out_lw);
            let lwj: Value = serde_json::from_str(&out_lw).unwrap();
            assert_eq!(lwj["screenshotStatus"], "captured");
            assert_eq!(lwj["screenshots"][0]["ok"], true);
            let webui_png = PathBuf::from(lwj["screenshots"][0]["path"].as_str().unwrap());
            let webui_bytes = fs::read(&webui_png).unwrap();
            assert!(webui_bytes.len() > 100);
            assert_eq!(&webui_bytes[..8], b"\x89PNG\r\n\x1a\n");
        }

        // 5. Asset plugin with no UI surface returns NO_PREVIEWABLE_SURFACE cleanly
        let asset_dir = base.join("acme.assetonly");
        let (code_a, _) = run(&s(&[
            "init",
            asset_dir.to_str().unwrap(),
            "--template",
            "asset",
            "--publisher",
            "acme",
            "--name",
            "assetonly",
        ]))
        .unwrap();
        assert_eq!(code_a, 0);
        let (code_np, out_np) = run(&s(&[
            "preview",
            asset_dir.to_str().unwrap(),
            "--no-screenshot",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_np, 1);
        let npj: Value = serde_json::from_str(&out_np).unwrap();
        assert_eq!(npj["errorCode"], "NO_PREVIEWABLE_SURFACE");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cli_p4_publish_dry_run_gates_24_fields_and_guidance() {
        let base = std::env::temp_dir().join(format!("bfpm_p4_publish_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let plugin_dir = base.join("acme.pubtool");
        let (code, _) = run(&s(&[
            "init",
            plugin_dir.to_str().unwrap(),
            "--template",
            "declarative",
            "--publisher",
            "acme",
            "--name",
            "pubtool",
        ]))
        .unwrap();
        assert_eq!(code, 0);

        // 1. Without repository URL, Gate 2 MUST fail and refuse to emit catalog-entry.json
        let dist_fail = base.join("dist-fail");
        let (code_fail, out_fail) = run(&s(&[
            "publish",
            plugin_dir.to_str().unwrap(),
            "--dry-run",
            "--out",
            dist_fail.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_fail, 1);
        let fj: Value = serde_json::from_str(&out_fail).unwrap();
        assert_eq!(fj["ok"], false);
        assert!(fj["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "PUBLISH_REPOSITORY_REQUIRED"));
        assert!(!dist_fail.join("catalog-entry.json").exists());

        // 2. Add repository URL + QuickJS fixture -> all 5 gates pass cleanly
        let manifest_path = plugin_dir.join(MANIFEST_FILENAME);
        let mut manifest_val: Value =
            serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
        manifest_val["repository"] = json!("https://github.com/acme-eda/pubtool");
        fs::write(
            &manifest_path,
            format!("{}\n", serde_json::to_string_pretty(&manifest_val).unwrap()),
        )
        .unwrap();

        fs::create_dir_all(plugin_dir.join("tests/fixtures")).unwrap();
        fs::write(
            plugin_dir.join("tests/fixtures/smoke.json"),
            serde_json::to_string_pretty(&json!({
                "name": "smoke-filter",
                "args": { "filterPrefix": "R", "limit": 10 },
                "ir": {
                    "irVersion": 1,
                    "components": [
                        { "objectKey": "c_1", "refdes": "R1", "footprint": "R0603" },
                        { "objectKey": "c_2", "refdes": "C1", "footprint": "C0603" }
                    ]
                },
                "expectOpsCount": 0,
                "expectReportKeys": ["rows"]
            }))
            .unwrap(),
        )
        .unwrap();

        let dist_ok = base.join("dist-ok");
        let (code_ok, out_ok) = run(&s(&[
            "publish",
            plugin_dir.to_str().unwrap(),
            "--dry-run",
            "--out",
            dist_ok.to_str().unwrap(),
            "--publisher-id",
            "github:1234567",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_ok, 0, "publish --dry-run failed: {}", out_ok);
        let oj: Value = serde_json::from_str(&out_ok).unwrap();
        assert_eq!(oj["ok"], true);
        assert_eq!(oj["dryRun"], true);
        assert_eq!(oj["gates"].as_array().unwrap().len(), 5);
        assert!(oj["gates"].as_array().unwrap().iter().all(|g| g["ok"] == true));
        assert!(!oj["prChecklist"].as_array().unwrap().is_empty());

        let bfpkg_path = dist_ok.join("acme.pubtool-0.1.0.bfpkg");
        let entry_path = dist_ok.join("catalog-entry.json");
        assert!(bfpkg_path.is_file());
        assert!(entry_path.is_file());

        // Verify ALL 24 CatalogPluginEntry fields exist & match packed archive metadata
        let entry_json: Value =
            serde_json::from_str(&fs::read_to_string(&entry_path).unwrap()).unwrap();
        let entry_obj = entry_json.as_object().unwrap();
        assert_eq!(
            entry_obj.len(),
            24,
            "CatalogPluginEntry must have exactly 24 fields, got keys: {:?}",
            entry_obj.keys().collect::<Vec<_>>()
        );
        for key in [
            "id",
            "publisher",
            "publisherId",
            "version",
            "displayName",
            "description",
            "category",
            "slot",
            "hosts",
            "runtimes",
            "trustTier",
            "riskLevel",
            "isOpaque",
            "license",
            "repository",
            "engines",
            "requiresCapabilities",
            "permissions",
            "downloadUrl",
            "fallbackUrls",
            "downloadSha256",
            "sizeBytes",
            "qualityScore",
            "tags",
        ] {
            assert!(
                entry_obj.contains_key(key),
                "catalog-entry.json missing required field '{}'",
                key
            );
        }
        assert_eq!(entry_json["trustTier"], "community");
        assert_eq!(entry_json["publisherId"], "github:1234567");
        assert_eq!(
            entry_json["downloadSha256"],
            compute_file_sha256(&bfpkg_path).unwrap()
        );
        assert_eq!(
            entry_json["sizeBytes"].as_u64().unwrap(),
            fs::metadata(&bfpkg_path).unwrap().len()
        );

        // 3. Without --dry-run -> clean zero-secret workflow guidance, no git mutation
        let (code_g, out_g) = run(&s(&[
            "publish",
            plugin_dir.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_g, 0);
        let gj: Value = serde_json::from_str(&out_g).unwrap();
        assert_eq!(gj["ok"], true);
        assert_eq!(gj["dryRun"], false);
        assert_eq!(gj["mutatedGit"], false);
        assert_eq!(gj["zeroSecretWorkflow"], true);
        assert!(!gj["workflowSteps"].as_array().unwrap().is_empty());

        // 4. Default --out writes under .bfpm-tmp/publish and never self-packs into .bfpkg
        let (code_def, out_def) = run(&s(&[
            "publish",
            plugin_dir.to_str().unwrap(),
            "--dry-run",
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_def, 0, "default-out publish --dry-run failed: {}", out_def);
        let def_j: Value = serde_json::from_str(&out_def).unwrap();
        let def_bfpkg = PathBuf::from(def_j["bfpkgPath"].as_str().unwrap());
        let inspected = inspect_bfpkg(&def_bfpkg, &SafeUnpackLimits::default()).unwrap();
        assert!(
            !inspected.file_hashes.keys().any(|k| k.contains(".bfpm-tmp")),
            ".bfpm-tmp artifacts must never be packed into .bfpkg"
        );

        // 5. Failing QuickJS fixture blocks Gate 3 and refuses to emit catalog-entry.json
        fs::write(
            plugin_dir.join("tests/fixtures/smoke.json"),
            serde_json::to_string_pretty(&json!({
                "name": "failing-fixture",
                "args": { "filterPrefix": "R", "limit": 10 },
                "ir": { "irVersion": 1, "components": [] },
                "expectOpsCount": 99
            }))
            .unwrap(),
        )
        .unwrap();
        let dist_bad_fx = base.join("dist-bad-fx");
        let (code_fx, out_fx) = run(&s(&[
            "publish",
            plugin_dir.to_str().unwrap(),
            "--dry-run",
            "--out",
            dist_bad_fx.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_fx, 1);
        let fxj: Value = serde_json::from_str(&out_fx).unwrap();
        assert_eq!(fxj["ok"], false);
        assert!(fxj["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "PUBLISH_FIXTURE_FAILED"));
        assert!(!dist_bad_fx.join("catalog-entry.json").exists());

        // 6. Missing SPDX license blocks Gate 2 with PUBLISH_LICENSE_REQUIRED
        manifest_val["license"] = json!("");
        fs::write(
            &manifest_path,
            format!("{}\n", serde_json::to_string_pretty(&manifest_val).unwrap()),
        )
        .unwrap();
        let dist_no_lic = base.join("dist-no-lic");
        let (code_lic, out_lic) = run(&s(&[
            "publish",
            plugin_dir.to_str().unwrap(),
            "--dry-run",
            "--out",
            dist_no_lic.to_str().unwrap(),
            "--json",
        ]))
        .unwrap();
        assert_eq!(code_lic, 1);
        let licj: Value = serde_json::from_str(&out_lic).unwrap();
        assert!(licj["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "PUBLISH_LICENSE_REQUIRED"));

        let _ = fs::remove_dir_all(&base);
    }
}
