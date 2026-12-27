//! BoomFlow Plugin System v1 Core Library (`plugin-core`).
//!
//! Shared, Tauri-free Rust library consumed by both the BoomFlow desktop runtime
//! and the `bfpm` CLI. Provides:
//! - Manifest v1 types, validation, capability checks, and v5 migration (`manifest`)
//! - Canonical Board / Schematic IR v1, length/DB-unit conversion, and `objectKey` guards (`ir`)
//! - Typed `MutationOp` v1 proposals and deterministic batch validation (`mutation`)
//! - Declarative Form v1 schema, bounded JSON predicate evaluator, and cycle detection (`form`)
//! - Canonical JSON Schema Draft 2020-12 generation for Manifest, IR, MutationOps, and Forms (`schema`)
//! - Static security, permission inference, and SPB 16.6-25.1 compatibility scanner (`scanner`)
//! - Deterministic `.bfpkg` packing, hardened streaming unpacking, SHA-256 & minisign checks (`pack`)
//! - Multi-template plugin scaffolding with synchronized AI agent rules (`templates`)

pub mod error;
pub mod form;
pub mod ir;
pub mod manifest;
pub mod mutation;
pub mod pack;
pub mod scanner;
pub mod schema;
pub mod templates;

pub use error::PluginCoreError;
pub use form::{
    evaluate_predicate, validate_form_spec, DeclarativeFormSpec, FormControlType, FormFieldSpec,
    FormOptionSpec, FormPredicate, ResultTableColumn, ResultViewSpec, ResultViewType,
    FORM_SCHEMA_VERSION, MAX_PREDICATE_DEPTH,
};
pub use ir::{
    from_db_units, length_to_mm, mm_to_length, to_db_units, to_db_units_checked,
    validate_object_key, BoardComponent, BoardDesignMeta, BoardDiffPair, BoardIrSnapshot, BoardNet,
    BoardTrack, BoardVia, CanonicalIrSnapshot, DbUnitConversion, LengthUnit, LengthValue,
    PropSource, RefdesTextInfo, RevisionSource, SchematicIrSnapshot, SchematicPage, SchematicPart,
    SchematicProjectMeta, StackupLayer, TrackKind, IR_VERSION, MAX_DB_ACCURACY, MAX_SAFE_DB_VALUE,
};
pub use manifest::{
    check_capabilities, migrate_v5_manifest, validate_manifest, validate_relative_path,
    AllegroMenuContribution, AssetContribution, BackupMode, CaptureMenuContribution,
    CommandContribution, ContributesSpec, Diagnostic, DiagnosticSeverity, EnginesSpec,
    ExecutionMode, HookContribution, LocalizedText, McpExposeSpec, PermissionGrant, PermissionSet,
    PluginHost, PluginManifest, PluginRuntime, RiskLevel, ScopedPermission, SurfaceContribution,
    SurfaceLayout, SurfaceRenderer, SurfaceType, TransactionMode, TrustTier, CANONICAL_SCHEMA_URL,
    MANIFEST_FILENAME, PLUGIN_API_VERSION,
};
pub type PluginDiagnostic = Diagnostic;
pub use mutation::{
    canonical_mutation_batch_digest, validate_mutation_batch, MoveRefdesExpect, MoveRefdesSet,
    MutationOp, PartPropScope,
};
pub use pack::{
    compute_file_sha256, inspect_bfpkg, pack_plugin_dir, safe_unpack_bfpkg,
    verify_dir_file_hashes, verify_minisign_signature, InspectSummary, PackSummary,
    SafeUnpackLimits, UnpackSummary,
};
pub use scanner::{
    fix_manifest_permissions, scan_plugin_dir, ScanReport, SpbApiEntry, SpbApiMatrix,
};
pub use schema::{
    canonical_manifest_json_schema, declarative_form_v1_schema, ir_board_v1_schema,
    ir_schematic_v1_schema, mutation_ops_v1_schema, DECLARATIVE_FORM_SCHEMA_URL,
    IR_BOARD_SCHEMA_URL, IR_SCHEMATIC_SCHEMA_URL, MUTATION_OPS_SCHEMA_URL,
};
pub use templates::{canonical_agents_rules_markdown, scaffold_plugin, PluginTemplateKind};
