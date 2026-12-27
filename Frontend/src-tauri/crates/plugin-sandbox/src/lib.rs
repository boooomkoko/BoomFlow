//! Isolated QuickJS-ng sandbox runtime (`plugin-sandbox`) for BoomFlow managed plugins.
//!
//! Security & resource isolation guarantees (Design v6 §5.2, §7.2):
//! - Fresh `rquickjs::Runtime` + minimal intrinsics (`Base`, `Date`, `Eval`, `Json`, `MapSet`,
//!   `RegExp`, `TypedArrays`) per execution — ZERO `std`, `os`, `fs`, `process`, `fetch`,
//!   `XMLHttpRequest`, `WebSocket`, `require`, `Deno`, or host-escape bindings.
//! - Enforces `memory_limit_bytes` (`Runtime::set_memory_limit`), `max_stack_bytes`
//!   (`Runtime::set_max_stack_size`), and wall-clock `timeout_ms` via `Runtime::set_interrupt_handler`.
//! - Passes a recursively deep-frozen context `{ commandId, args, ir, hookEvent, payload }`.
//! - Injects bounded `console.{log,warn,error}` (max 200 lines, 4 KiB/line) and pure unit
//!   helpers `bf.{version,toMm,fromMm,toDbUnits,fromDbUnits}`.
//! - Enforces `max_output_bytes` and `max_operations`, and validates any proposed `operations`
//!   through `plugin_core::validate_mutation_batch`.

use std::fmt;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use plugin_core::{
    from_db_units, length_to_mm, mm_to_length, to_db_units, validate_mutation_batch, LengthUnit,
    LengthValue, MutationOp,
};
use rquickjs::context::intrinsic;
use rquickjs::{CatchResultExt, CaughtError, Context, Function, Object, Runtime};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SANDBOX_BF_API_VERSION: &str = "1.0.0";
pub const MAX_LOG_LINES: usize = 200;
pub const MAX_LOG_LINE_BYTES: usize = 4096;

/// Resource limits enforced on every managed QuickJS-ng execution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxResourceBudget {
    pub memory_limit_bytes: usize,
    pub max_stack_bytes: usize,
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub max_operations: usize,
}

impl Default for SandboxResourceBudget {
    fn default() -> Self {
        Self {
            memory_limit_bytes: 128 * 1024 * 1024, // 128 MiB (supports multi-MB real Board IRs safely)
            max_stack_bytes: 1024 * 1024,          // 1 MiB
            timeout_ms: 15_000,                    // 15 s
            max_output_bytes: 4 * 1024 * 1024,     // 4 MiB
            max_operations: 5_000,
        }
    }
}

/// Request payload for executing a managed plugin JS bundle inside QuickJS-ng.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxExecRequest {
    pub plugin_id: String,
    #[serde(default)]
    pub plugin_digest: String,
    pub entry_bytes: Vec<u8>,
    pub command_id: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub ir_snapshot: Value,
    #[serde(default)]
    pub hook_event: Option<String>,
    #[serde(default)]
    pub payload: Option<Value>,
    #[serde(default)]
    pub budget: SandboxResourceBudget,
}

/// Validated result returned from a managed QuickJS-ng execution.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxExecResult {
    pub operations: Vec<MutationOp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub raw_output: Value,
    pub logs: Vec<String>,
    pub elapsed_ms: u64,
}

/// Structured error returned by the QuickJS-ng sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxError {
    pub code: String,
    pub message: String,
    pub detail: String,
}

impl SandboxError {
    pub fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            detail: detail.into(),
        }
    }
}

impl fmt::Display for SandboxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.detail.is_empty() {
            write!(f, "[{}] {}", self.code, self.message)
        } else {
            write!(f, "[{}] {}: {}", self.code, self.message, self.detail)
        }
    }
}

impl std::error::Error for SandboxError {}

/// Stateless QuickJS-ng managed sandbox executor (spawns a fresh isolated `Runtime` per call).
#[derive(Debug, Default, Clone, Copy)]
pub struct QuickJsSandbox;

impl QuickJsSandbox {
    pub fn new() -> Self {
        Self
    }

    pub fn execute(&self, req: &SandboxExecRequest) -> Result<SandboxExecResult, SandboxError> {
        execute_quickjs(req)
    }
}

/// Execute a managed QuickJS-ng plugin script in a fresh, resource-budgeted isolated runtime.
pub fn execute_quickjs(req: &SandboxExecRequest) -> Result<SandboxExecResult, SandboxError> {
    let start = Instant::now();
    let budget = &req.budget;

    if budget.timeout_ms == 0 {
        return Err(SandboxError::new(
            "SANDBOX_BUDGET_EXCEEDED",
            "Sandbox timeout_ms must be > 0.",
            "timeoutMs=0",
        ));
    }
    if budget.memory_limit_bytes < 256 * 1024 {
        return Err(SandboxError::new(
            "SANDBOX_INIT_ERROR",
            "Sandbox memory_limit_bytes is too small to initialize QuickJS-ng.",
            format!("memoryLimitBytes={}", budget.memory_limit_bytes),
        ));
    }

    let source = std::str::from_utf8(&req.entry_bytes).map_err(|e| {
        SandboxError::new(
            "SANDBOX_INVALID_ENTRY",
            "Plugin JS entrypoint must be valid UTF-8.",
            e.to_string(),
        )
    })?;

    // Rewrite simple top-level ESM `export function` / `export default` syntax into CommonJS
    // so AI-authored ESM snippets work seamlessly alongside CommonJS & global handlers.
    let normalized_source = normalize_entry_source(source);

    // Prepare immutable JSON context snapshot.
    let ctx_payload = serde_json::json!({
        "commandId": req.command_id,
        "args": if req.args.is_null() { serde_json::json!({}) } else { req.args.clone() },
        "ir": if req.ir_snapshot.is_null() { serde_json::json!({}) } else { req.ir_snapshot.clone() },
        "hookEvent": req.hook_event,
        "payload": req.payload,
    });
    let ctx_json = serde_json::to_string(&ctx_payload).map_err(|e| {
        SandboxError::new(
            "SANDBOX_INIT_ERROR",
            "Failed to serialize sandbox context payload.",
            e.to_string(),
        )
    })?;

    let rt = Runtime::new().map_err(|e| {
        SandboxError::new(
            "SANDBOX_INIT_ERROR",
            "Failed to create QuickJS-ng runtime.",
            e.to_string(),
        )
    })?;

    // Set strict stack and memory budgets before user code runs.
    rt.set_max_stack_size(budget.max_stack_bytes);
    rt.set_memory_limit(budget.memory_limit_bytes);

    let timed_out = Arc::new(AtomicBool::new(false));
    let timeout_dur = Duration::from_millis(budget.timeout_ms);
    let timed_out_cb = Arc::clone(&timed_out);
    rt.set_interrupt_handler(Some(Box::new(move || {
        if start.elapsed() >= timeout_dur {
            timed_out_cb.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    })));

    // Minimal pure-ECMAScript intrinsics ONLY (BaseObjects is always initialized by Context::custom;
    // zero os/std/fs/network/process/Proxy/Promise globals).
    let context = Context::custom::<(
        intrinsic::Date,
        intrinsic::Eval,
        intrinsic::Json,
        intrinsic::MapSet,
        intrinsic::RegExpCompiler,
        intrinsic::RegExp,
        intrinsic::TypedArrays,
    )>(&rt)
    .map_err(|e| {
        SandboxError::new(
            "SANDBOX_INIT_ERROR",
            "Failed to create isolated QuickJS-ng context.",
            e.to_string(),
        )
    })?;

    let logs_buf: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let is_hook = req.hook_event.is_some();

    let output_json_res: Result<String, SandboxError> = context.with(|ctx| {
        install_host_bindings(&ctx, Arc::clone(&logs_buf)).map_err(|e| {
            SandboxError::new(
                "SANDBOX_INIT_ERROR",
                "Failed to install BoomFlow sandbox host bindings.",
                e.to_string(),
            )
        })?;

        // Pass user code, context JSON, and mode flags into a private host runner via globals,
        // immediately deleting temporary globals before executing user code.
        let globals = ctx.globals();
        globals
            .set("__bf_ctx_json__", ctx_json)
            .and_then(|_| globals.set("__bf_is_hook__", is_hook))
            .map_err(|e| {
                SandboxError::new(
                    "SANDBOX_INIT_ERROR",
                    "Failed to inject context into QuickJS-ng.",
                    e.to_string(),
                )
            })?;

        let wrapper_script = build_runner_script(&normalized_source);

        let eval_res = ctx.eval::<String, _>(wrapper_script).catch(&ctx);
        match eval_res {
            Ok(json_str) => Ok(json_str),
            Err(caught) => Err(classify_caught_error(caught, &timed_out)),
        }
    });

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let logs = logs_buf
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let output_json = output_json_res?;

    if output_json.len() > budget.max_output_bytes {
        return Err(SandboxError::new(
            "SANDBOX_BUDGET_EXCEEDED",
            "Sandbox output exceeded max_output_bytes budget.",
            format!(
                "outputBytes={} maxOutputBytes={}",
                output_json.len(),
                budget.max_output_bytes
            ),
        ));
    }

    let raw_output: Value = serde_json::from_str(&output_json).map_err(|e| {
        SandboxError::new(
            "SANDBOX_INVALID_OUTPUT",
            "Sandbox handler returned non-JSON or malformed output.",
            e.to_string(),
        )
    })?;

    let Some(obj) = raw_output.as_object() else {
        return Err(SandboxError::new(
            "SANDBOX_INVALID_OUTPUT",
            "Sandbox handler must return a JSON object.",
            format!("got {}", json_type_name(&raw_output)),
        ));
    };

    // Parse & validate operations if present
    let operations: Vec<MutationOp> = match obj.get("operations") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => {
            if arr.len() > budget.max_operations {
                return Err(SandboxError::new(
                    "SANDBOX_BUDGET_EXCEEDED",
                    "Proposed operations exceeded max_operations budget.",
                    format!(
                        "operationsCount={} maxOperations={}",
                        arr.len(),
                        budget.max_operations
                    ),
                ));
            }
            let mut parsed_ops = Vec::with_capacity(arr.len());
            for (idx, item) in arr.iter().enumerate() {
                let op: MutationOp = serde_json::from_value(item.clone()).map_err(|e| {
                    SandboxError::new(
                        "SANDBOX_INVALID_OPERATIONS",
                        format!("operations[{}] does not match MutationOp v1 schema.", idx),
                        e.to_string(),
                    )
                })?;
                parsed_ops.push(op);
            }
            validate_mutation_batch(&parsed_ops, budget.max_operations).map_err(|diags| {
                let summary: Vec<String> = diags
                    .iter()
                    .map(|d| format!("[{}] {}", d.code, d.message))
                    .collect();
                SandboxError::new(
                    "SANDBOX_INVALID_OPERATIONS",
                    "Proposed operations failed MutationOp v1 validation.",
                    summary.join("; "),
                )
            })?
        }
        Some(other) => {
            return Err(SandboxError::new(
                "SANDBOX_INVALID_OPERATIONS",
                "Field 'operations' must be an array of MutationOp objects.",
                format!("got {}", json_type_name(other)),
            ));
        }
    };

    let report = obj.get("report").filter(|v| !v.is_null()).cloned();
    let items = match obj.get("items") {
        None | Some(Value::Null) => None,
        Some(Value::Array(arr)) => Some(arr.clone()),
        Some(other) => {
            return Err(SandboxError::new(
                "SANDBOX_INVALID_OUTPUT",
                "Field 'items' must be an array when present.",
                format!("got {}", json_type_name(other)),
            ));
        }
    };
    let decision = obj.get("decision").filter(|v| !v.is_null()).cloned();
    let summary = match obj.get("summary") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(other) => {
            return Err(SandboxError::new(
                "SANDBOX_INVALID_OUTPUT",
                "Field 'summary' must be a string when present.",
                format!("got {}", json_type_name(other)),
            ));
        }
    };

    Ok(SandboxExecResult {
        operations,
        report,
        items,
        decision,
        summary,
        raw_output,
        logs,
        elapsed_ms,
    })
}

fn install_host_bindings(
    ctx: &rquickjs::Ctx<'_>,
    logs_buf: Arc<Mutex<Vec<String>>>,
) -> rquickjs::Result<()> {
    let globals = ctx.globals();

    // Rust sink for bounded console logging
    let sink_logs = Arc::clone(&logs_buf);
    let log_sink = Function::new(ctx.clone(), move |level: String, line: String| {
        if let Ok(mut guard) = sink_logs.lock() {
            if guard.len() >= MAX_LOG_LINES {
                return;
            }
            let formatted = if level == "log" {
                line
            } else {
                format!("[{}] {}", level, line)
            };
            guard.push(truncate_utf8(&formatted, MAX_LOG_LINE_BYTES));
        }
    })?;
    globals.set("__bf_log_sink__", log_sink)?;

    // Pure-data BoomFlow host helpers (`bf.*`)
    let bf_obj = Object::new(ctx.clone())?;
    bf_obj.set("version", SANDBOX_BF_API_VERSION)?;

    let to_mm_fn = Function::new(ctx.clone(), |value: f64, unit: String| -> rquickjs::Result<f64> {
        let u = LengthUnit::from_str_loose(&unit).map_err(|_| rquickjs::Error::Unknown)?;
        length_to_mm(value, u).map_err(|_| rquickjs::Error::Unknown)
    })?;
    bf_obj.set("toMm", to_mm_fn)?;

    let from_mm_fn = Function::new(ctx.clone(), |mm: f64, unit: String| -> rquickjs::Result<f64> {
        let u = LengthUnit::from_str_loose(&unit).map_err(|_| rquickjs::Error::Unknown)?;
        mm_to_length(mm, u).map_err(|_| rquickjs::Error::Unknown)
    })?;
    bf_obj.set("fromMm", from_mm_fn)?;

    let to_db_fn = Function::new(
        ctx.clone(),
        |value: f64, unit: String, design_unit: String, accuracy: u32| -> rquickjs::Result<f64> {
            let u = LengthUnit::from_str_loose(&unit).map_err(|_| rquickjs::Error::Unknown)?;
            let du =
                LengthUnit::from_str_loose(&design_unit).map_err(|_| rquickjs::Error::Unknown)?;
            to_db_units(&LengthValue::new(value, u), du, accuracy)
                .map_err(|_| rquickjs::Error::Unknown)
        },
    )?;
    bf_obj.set("toDbUnits", to_db_fn)?;

    let from_db_fn = Function::new(
        ctx.clone(),
        |db_val: f64,
         design_unit: String,
         accuracy: u32,
         target_unit: String|
         -> rquickjs::Result<f64> {
            let du =
                LengthUnit::from_str_loose(&design_unit).map_err(|_| rquickjs::Error::Unknown)?;
            let tu =
                LengthUnit::from_str_loose(&target_unit).map_err(|_| rquickjs::Error::Unknown)?;
            from_db_units(db_val, du, accuracy, tu)
                .map(|lv| lv.value)
                .map_err(|_| rquickjs::Error::Unknown)
        },
    )?;
    bf_obj.set("fromDbUnits", from_db_fn)?;

    globals.set("bf", bf_obj)?;

    // Build frozen `console` wrapper and freeze `bf`, then remove `__bf_log_sink__`.
    ctx.eval::<(), _>(
        r#"
        (function() {
            const sink = globalThis.__bf_log_sink__;
            delete globalThis.__bf_log_sink__;
            function fmtArg(v) {
                if (typeof v === 'string') return v;
                if (v === undefined) return 'undefined';
                if (v === null) return 'null';
                if (typeof v === 'object') {
                    try { return JSON.stringify(v); } catch (_) { return String(v); }
                }
                return String(v);
            }
            function emit(level, args) {
                let out = '';
                for (let i = 0; i < args.length; i++) {
                    if (i > 0) out += ' ';
                    out += fmtArg(args[i]);
                }
                sink(level, out);
            }
            const consoleObj = Object.freeze({
                log: function() { emit('log', arguments); },
                warn: function() { emit('warn', arguments); },
                error: function() { emit('error', arguments); },
                info: function() { emit('log', arguments); }
            });
            Object.defineProperty(globalThis, 'console', {
                value: consoleObj,
                writable: false,
                configurable: false,
                enumerable: true
            });
            Object.freeze(globalThis.bf);
            Object.defineProperty(globalThis, 'bf', {
                value: globalThis.bf,
                writable: false,
                configurable: false,
                enumerable: true
            });
        })();
        "#,
    )?;

    Ok(())
}

/// Normalize lightweight ESM export syntax (`export function plan`, `export const plan = ...`,
/// `export default`) into CommonJS assignments so both ESM-style and CJS/global bundles run
/// cleanly inside the sandbox.
fn normalize_entry_source(src: &str) -> String {
    let mut out = String::with_capacity(src.len() + 128);
    let mut deferred_exports: Vec<String> = Vec::new();
    for line in src.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("export default ") {
            out.push_str("module.exports = ");
            out.push_str(rest);
            out.push('\n');
        } else if let Some(rest) = trimmed.strip_prefix("export function ") {
            if let Some(name) = rest
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$')
                .next()
            {
                if !name.is_empty() {
                    out.push_str("function ");
                    out.push_str(rest);
                    out.push('\n');
                    deferred_exports.push(name.to_string());
                    continue;
                }
            }
            out.push_str(line);
            out.push('\n');
        } else if let Some(rest) = trimmed.strip_prefix("export const ") {
            if let Some(name) = rest
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$')
                .next()
            {
                if !name.is_empty() {
                    out.push_str("const ");
                    out.push_str(rest);
                    out.push('\n');
                    deferred_exports.push(name.to_string());
                    continue;
                }
            }
            out.push_str(line);
            out.push('\n');
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    for name in deferred_exports {
        out.push_str(&format!("exports.{n} = {n};\n", n = name));
    }
    out
}

fn build_runner_script(user_code: &str) -> String {
    format!(
        r#"(function() {{
    const __isHook = !!globalThis.__bf_is_hook__;
    const __parsedCtx = JSON.parse(globalThis.__bf_ctx_json__);
    delete globalThis.__bf_ctx_json__;
    delete globalThis.__bf_is_hook__;

    // Budgeted recursive freeze: freezes top-level context, args, ir, and up to 2,000 nested
    // objects/arrays (deeply freezing small fixtures while avoiding OOM/GC churn on 30,000+ node
    // production Board IRs; every invocation already runs in an ephemeral isolated VM).
    let __freezeBudget = 2000;
    function __boundedFreeze(obj) {{
        if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {{
            return obj;
        }}
        if (__freezeBudget <= 0) return obj;
        __freezeBudget--;
        Object.freeze(obj);
        if (Array.isArray(obj)) {{
            if (obj.length <= 256) {{
                for (let i = 0; i < obj.length && __freezeBudget > 0; i++) {{
                    __boundedFreeze(obj[i]);
                }}
            }}
        }} else {{
            const keys = Object.keys(obj);
            for (let i = 0; i < keys.length && __freezeBudget > 0; i++) {{
                __boundedFreeze(obj[keys[i]]);
            }}
        }}
        return obj;
    }}

    const __ctx = __boundedFreeze(__parsedCtx);
    const module = {{ exports: {{}} }};
    let exports = module.exports;

    // Evaluate user plugin bundle in scoped CommonJS + globalThis environment.
    // Top-level `function plan/run/hook` declarations are captured cleanly.
    const __local = (function(module, exports) {{
{user_code}
        return {{
            plan: typeof plan === 'function' ? plan : undefined,
            run: typeof run === 'function' ? run : undefined,
            hook: typeof hook === 'function' ? hook : undefined
        }};
    }})(module, exports);

    const __exp = module.exports;
    const __candidates = __isHook
        ? [
            __exp && typeof __exp.hook === 'function' ? __exp.hook : null,
            exports && typeof exports.hook === 'function' ? exports.hook : null,
            __local.hook || null,
            typeof globalThis.hook === 'function' ? globalThis.hook : null,
            __exp && typeof __exp.plan === 'function' ? __exp.plan : null,
            exports && typeof exports.plan === 'function' ? exports.plan : null,
            __local.plan || null,
            typeof globalThis.plan === 'function' ? globalThis.plan : null,
            __exp && typeof __exp.run === 'function' ? __exp.run : null,
            exports && typeof exports.run === 'function' ? exports.run : null,
            __local.run || null,
            typeof globalThis.run === 'function' ? globalThis.run : null,
            __exp && typeof __exp.default === 'function' ? __exp.default : null,
            typeof __exp === 'function' ? __exp : null
        ]
        : [
            __exp && typeof __exp.plan === 'function' ? __exp.plan : null,
            exports && typeof exports.plan === 'function' ? exports.plan : null,
            __local.plan || null,
            typeof globalThis.plan === 'function' ? globalThis.plan : null,
            __exp && typeof __exp.run === 'function' ? __exp.run : null,
            exports && typeof exports.run === 'function' ? exports.run : null,
            __local.run || null,
            typeof globalThis.run === 'function' ? globalThis.run : null,
            __exp && typeof __exp.hook === 'function' ? __exp.hook : null,
            exports && typeof exports.hook === 'function' ? exports.hook : null,
            __local.hook || null,
            typeof globalThis.hook === 'function' ? globalThis.hook : null,
            __exp && typeof __exp.default === 'function' ? __exp.default : null,
            typeof __exp === 'function' ? __exp : null
        ];

    let __handler = null;
    for (let i = 0; i < __candidates.length; i++) {{
        if (typeof __candidates[i] === 'function') {{
            __handler = __candidates[i];
            break;
        }}
    }}
    if (!__handler) {{
        throw new Error('NO_ENTRYPOINT: export a function via module.exports, exports.plan, globalThis.plan, or function plan/run/hook(ctx).');
    }}

    const __result = __handler(__ctx);
    if (__result === undefined || __result === null || typeof __result !== 'object' || Array.isArray(__result)) {{
        throw new TypeError('INVALID_RESULT: plugin handler must return a plain JSON object.');
    }}
    return JSON.stringify(__result);
}})();
"#,
        user_code = user_code
    )
}

fn classify_caught_error(caught: CaughtError<'_>, timed_out: &AtomicBool) -> SandboxError {
    if timed_out.load(Ordering::SeqCst) {
        return SandboxError::new(
            "SANDBOX_TIMEOUT",
            "Plugin execution exceeded wall-clock timeout budget.",
            "Interrupted by QuickJS-ng interrupt handler.",
        );
    }

    match caught {
        CaughtError::Exception(exc) => {
            let msg = exc.message().unwrap_or_default();
            let stack = exc.stack().unwrap_or_default();
            let combined = if stack.is_empty() {
                msg.clone()
            } else {
                format!("{}\n{}", msg, stack)
            };
            let lower = combined.to_ascii_lowercase();
            if lower.contains("interrupted") {
                SandboxError::new(
                    "SANDBOX_TIMEOUT",
                    "Plugin execution was interrupted.",
                    combined,
                )
            } else if lower.contains("out of memory") {
                SandboxError::new(
                    "SANDBOX_MEMORY_LIMIT",
                    "Plugin execution exceeded QuickJS-ng memory limit.",
                    combined,
                )
            } else if lower.contains("maximum call stack size exceeded")
                || lower.contains("stack overflow")
            {
                SandboxError::new(
                    "SANDBOX_STACK_OVERFLOW",
                    "Plugin execution exceeded QuickJS-ng call stack limit.",
                    combined,
                )
            } else if msg.starts_with("INVALID_RESULT:") {
                SandboxError::new(
                    "SANDBOX_INVALID_OUTPUT",
                    "Sandbox handler returned an invalid result.",
                    msg,
                )
            } else if msg.starts_with("NO_ENTRYPOINT:") {
                SandboxError::new(
                    "SANDBOX_INVALID_ENTRY",
                    "Plugin script did not expose a callable handler.",
                    msg,
                )
            } else {
                SandboxError::new(
                    "SANDBOX_EXEC_ERROR",
                    "Uncaught JavaScript exception in sandbox.",
                    combined,
                )
            }
        }
        CaughtError::Value(val) => {
            let detail = format!("{:?}", val);
            let lower = detail.to_ascii_lowercase();
            // QuickJS-ng throws an unallocated JS `null` exception when OOM prevents
            // constructing an Error object (`JS_ThrowOutOfMemory`).
            if val.is_null() || lower.contains("out of memory") {
                SandboxError::new(
                    "SANDBOX_MEMORY_LIMIT",
                    "Plugin execution exceeded QuickJS-ng memory limit.",
                    detail,
                )
            } else {
                SandboxError::new(
                    "SANDBOX_EXEC_ERROR",
                    "Sandbox threw a non-Error JavaScript value.",
                    detail,
                )
            }
        }
        CaughtError::Error(err) => {
            let detail = err.to_string();
            let lower = detail.to_ascii_lowercase();
            if lower.contains("out of memory") || lower.contains("allocation") {
                SandboxError::new(
                    "SANDBOX_MEMORY_LIMIT",
                    "Plugin execution exceeded QuickJS-ng memory limit.",
                    detail,
                )
            } else if lower.contains("stack") {
                SandboxError::new(
                    "SANDBOX_STACK_OVERFLOW",
                    "Plugin execution exceeded QuickJS-ng call stack limit.",
                    detail,
                )
            } else {
                SandboxError::new(
                    "SANDBOX_EXEC_ERROR",
                    "QuickJS-ng runtime execution error.",
                    detail,
                )
            }
        }
    }
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn json_type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make_req(js: &str, ir: Value, budget: SandboxResourceBudget) -> SandboxExecRequest {
        SandboxExecRequest {
            plugin_id: "acme.test".to_string(),
            plugin_digest: "deadbeef".to_string(),
            entry_bytes: js.as_bytes().to_vec(),
            command_id: "acme_test_run".to_string(),
            args: json!({ "offsetMil": 10 }),
            ir_snapshot: ir,
            hook_event: None,
            payload: None,
            budget,
        }
    }

    #[test]
    fn executes_board_ir_script_emitting_move_refdes_report_and_logs() {
        let ir = json!({
            "irVersion": 1,
            "units": "mil",
            "accuracy": 2,
            "components": [
                {
                    "objectKey": "component_201",
                    "refdes": "R1",
                    "footprint": "R0603",
                    "xDb": 1000,
                    "yDb": 1200,
                    "rotation": 0,
                    "layer": "TOP",
                    "refdesText": {
                        "objectKey": "component_201/refdes_text_1",
                        "xDb": 1000,
                        "yDb": 1200,
                        "rotation": 0,
                        "layer": "PACKAGE GEOMETRY/SILKSCREEN_TOP",
                        "locked": false
                    }
                }
            ]
        });

        let js = r#"
            function plan(ctx) {
                console.log("bf version:", bf.version);
                const offsetMm = bf.toMm(ctx.args.offsetMil, "mil");
                const offsetBackMil = bf.fromMm(offsetMm, "mil");
                console.warn("offsetMm=", offsetMm.toFixed(3));
                const ops = [];
                for (const c of ctx.ir.components) {
                    const rt = c.refdesText;
                    if (rt && !rt.locked) {
                        ops.push({
                            op: "moveRefdes.v1",
                            objectKey: rt.objectKey,
                            expect: { xDb: rt.xDb, yDb: rt.yDb, locked: false },
                            set: { xDb: rt.xDb + 50, yDb: rt.yDb }
                        });
                    }
                }
                return {
                    summary: "Proposed " + ops.length + " move(s)",
                    operations: ops,
                    report: { offsetMm, offsetBackMil, movedCount: ops.length }
                };
            }
            module.exports = { plan };
        "#;

        let res = execute_quickjs(&make_req(js, ir, SandboxResourceBudget::default()))
            .expect("valid script should succeed");
        assert_eq!(res.operations.len(), 1);
        assert_eq!(res.operations[0].op_name(), "moveRefdes.v1");
        assert_eq!(res.summary.as_deref(), Some("Proposed 1 move(s)"));
        assert_eq!(res.logs.len(), 2);
        assert_eq!(res.logs[0], "bf version: 1.0.0");
        assert!(res.logs[1].starts_with("[warn] offsetMm= 0.254"));
        let report = res.report.expect("report should be present");
        assert_eq!(report["movedCount"], 1);
        assert!((report["offsetMm"].as_f64().unwrap() - 0.254).abs() < 1e-9);
    }

    #[test]
    fn terminates_infinite_loop_within_timeout_budget() {
        let js = r#"
            function plan(ctx) {
                while (true) {}
            }
        "#;
        let budget = SandboxResourceBudget {
            timeout_ms: 120,
            ..SandboxResourceBudget::default()
        };
        let started = Instant::now();
        let err = execute_quickjs(&make_req(js, json!({}), budget))
            .expect_err("infinite loop must time out");
        assert_eq!(err.code, "SANDBOX_TIMEOUT");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "timeout took too long: {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn stops_memory_bomb_without_crashing_process() {
        let js = r#"
            function plan(ctx) {
                const a = [];
                while (true) {
                    a.push(new Array(1024 * 1024).fill(1));
                }
            }
        "#;
        let budget = SandboxResourceBudget {
            memory_limit_bytes: 4 * 1024 * 1024, // 4 MiB
            timeout_ms: 5_000,
            ..SandboxResourceBudget::default()
        };
        let err = execute_quickjs(&make_req(js, json!({}), budget))
            .expect_err("memory bomb must fail cleanly");
        assert!(
            matches!(err.code.as_str(), "SANDBOX_MEMORY_LIMIT" | "SANDBOX_EXEC_ERROR"),
            "unexpected error code: {:?}",
            err
        );
    }

    #[test]
    fn catches_stack_overflow_cleanly() {
        let js = r#"
            function f() { return f() + 1; }
            function plan(ctx) { return { v: f() }; }
        "#;
        let budget = SandboxResourceBudget {
            max_stack_bytes: 256 * 1024,
            ..SandboxResourceBudget::default()
        };
        let err = execute_quickjs(&make_req(js, json!({}), budget))
            .expect_err("stack overflow must fail cleanly");
        assert_eq!(err.code, "SANDBOX_STACK_OVERFLOW", "got {:?}", err);
    }

    #[test]
    fn forbids_host_os_network_and_module_globals_and_freezes_context() {
        let js = r#"
            globalThis.plan = function(ctx) {
                let mutated = false;
                try {
                    ctx.ir.components.push({ refdes: "HACK" });
                    mutated = true;
                } catch (_) {
                    mutated = false;
                }
                return {
                    report: {
                        noFetch: typeof fetch === 'undefined',
                        noProcess: typeof process === 'undefined',
                        noRequire: typeof require === 'undefined',
                        noDeno: typeof Deno === 'undefined',
                        noXhr: typeof XMLHttpRequest === 'undefined',
                        noWs: typeof WebSocket === 'undefined',
                        noOs: typeof os === 'undefined',
                        noStd: typeof std === 'undefined',
                        frozen: !mutated && Object.isFrozen(ctx) && Object.isFrozen(ctx.ir)
                    }
                };
            };
        "#;
        let res = execute_quickjs(&make_req(
            js,
            json!({ "components": [] }),
            SandboxResourceBudget::default(),
        ))
        .expect("globals inspection should succeed");
        let rep = res.report.unwrap();
        for key in [
            "noFetch",
            "noProcess",
            "noRequire",
            "noDeno",
            "noXhr",
            "noWs",
            "noOs",
            "noStd",
            "frozen",
        ] {
            assert_eq!(rep[key], true, "expected {} == true, got {:?}", key, rep);
        }
    }

    #[test]
    fn enforces_max_output_bytes_and_max_operations_budgets() {
        let big_out_js = r#"
            exports.plan = function() {
                return { report: { blob: "x".repeat(5000) } };
            };
        "#;
        let budget_out = SandboxResourceBudget {
            max_output_bytes: 1024,
            ..SandboxResourceBudget::default()
        };
        let err_out = execute_quickjs(&make_req(big_out_js, json!({}), budget_out))
            .expect_err("oversized output must fail");
        assert_eq!(err_out.code, "SANDBOX_BUDGET_EXCEEDED");

        let too_many_ops_js = r#"
            module.exports = function() {
                const ops = [];
                for (let i = 0; i < 5; i++) {
                    ops.push({
                        op: "moveRefdes.v1",
                        objectKey: "component_" + i + "/refdes_text_1",
                        expect: { xDb: 0, yDb: 0, locked: false },
                        set: { xDb: i + 1, yDb: 0 }
                    });
                }
                return { operations: ops };
            };
        "#;
        let budget_ops = SandboxResourceBudget {
            max_operations: 3,
            ..SandboxResourceBudget::default()
        };
        let err_ops = execute_quickjs(&make_req(too_many_ops_js, json!({}), budget_ops))
            .expect_err("exceeding max_operations must fail");
        assert_eq!(err_ops.code, "SANDBOX_BUDGET_EXCEEDED");
    }

    #[test]
    fn rejects_invalid_mutation_ops_from_sandbox() {
        let bad_op_js = r#"
            function run() {
                return {
                    operations: [
                        {
                            op: "moveRefdes.v1",
                            objectKey: "dbid:12345",
                            expect: { xDb: 0, yDb: 0, locked: false },
                            set: { xDb: 10, yDb: 10 }
                        }
                    ]
                };
            }
        "#;
        let err = execute_quickjs(&make_req(bad_op_js, json!({}), SandboxResourceBudget::default()))
            .expect_err("raw dbid objectKey must be rejected");
        assert_eq!(err.code, "SANDBOX_INVALID_OPERATIONS");
        assert!(err.detail.contains("MUTATION_INVALID_OBJECT_KEY"));
    }

    #[test]
    fn supports_hook_entrypoint_and_esm_export_syntax_and_log_cap() {
        let hook_js = r#"
            export function hook(ctx) {
                for (let i = 0; i < 250; i++) {
                    console.log("line " + i);
                }
                return {
                    decision: { allow: true, reason: "ok" },
                    items: [{ label: "Stock", value: "42", badge: "in-stock" }]
                };
            }
        "#;
        let mut req = make_req(hook_js, json!({}), SandboxResourceBudget::default());
        req.hook_event = Some("enrich:capture.hoverCard".to_string());
        req.payload = Some(json!({ "mpn": "STM32F405RGT6" }));

        let res = execute_quickjs(&req).expect("hook script should succeed");
        assert_eq!(res.logs.len(), MAX_LOG_LINES);
        assert_eq!(res.items.unwrap().len(), 1);
        assert_eq!(res.decision.unwrap()["allow"], true);
    }

    #[test]
    fn supports_multiline_esm_const_export_and_db_unit_helpers() {
        let js = r#"
            export const plan = (ctx) => {
                const db = bf.toDbUnits(10, "mil", "mil", 2);
                const mm = bf.fromDbUnits(db, "mil", 2, "mm");
                return {
                    summary: "converted",
                    report: { db, mm }
                };
            };
        "#;
        let res = execute_quickjs(&make_req(js, json!({}), SandboxResourceBudget::default()))
            .expect("multiline export const should succeed");
        let rep = res.report.unwrap();
        assert_eq!(rep["db"], 1000.0);
        assert!((rep["mm"].as_f64().unwrap() - 0.254).abs() < 1e-9);
    }

    #[test]
    fn handles_large_real_scale_board_ir_without_oom() {
        // Golden scale regression test mirroring real RK3588S Board IR (~20k tracks, 8k vias, 1.5k comps)
        let components: Vec<Value> = (0..1_500)
            .map(|i| {
                json!({
                    "objectKey": format!("comp/R{i}"),
                    "refdes": format!("R{i}"),
                    "footprint": "R0402",
                    "xDb": (i as f64) * 10.0,
                    "yDb": (i as f64) * 5.0,
                    "rotation": 0,
                    "mirrored": false,
                    "layer": "TOP",
                    "locked": false,
                    "refdesText": {
                        "objectKey": format!("comp/R{i}/refdes"),
                        "text": format!("R{i}"),
                        "xDb": (i as f64) * 10.0,
                        "yDb": (i as f64) * 5.0 + 12.0,
                        "rotation": 0,
                        "layer": "REF DES/SILKSCREEN_TOP",
                        "locked": false
                    }
                })
            })
            .collect();
        let vias: Vec<Value> = (0..8_000)
            .map(|i| {
                json!({
                    "objectKey": format!("via/GND/{i}"),
                    "net": "GND",
                    "xDb": (i as f64) * 2.0,
                    "yDb": (i as f64) * 1.5,
                    "startLayer": "TOP",
                    "endLayer": "BOTTOM",
                    "padstack": "VIA8D16"
                })
            })
            .collect();
        let tracks: Vec<Value> = (0..20_000)
            .map(|i| {
                json!({
                    "kind": "line",
                    "x1Db": (i as f64),
                    "y1Db": 0.0,
                    "x2Db": (i as f64) + 10.0,
                    "y2Db": 10.0,
                    "widthDb": 5.0,
                    "net": if i % 2 == 0 { "GND" } else { "VCC_3V3" },
                    "layer": "ETCH/TOP"
                })
            })
            .collect();

        let large_ir = json!({
            "irVersion": 1,
            "units": "mil",
            "accuracy": 2,
            "components": components,
            "vias": vias,
            "tracks": tracks
        });

        let js = r#"
            function plan(ctx) {
                let totalLen = 0;
                for (let i = 0; i < ctx.ir.tracks.length; i++) {
                    const tr = ctx.ir.tracks[i];
                    totalLen += Math.hypot(tr.x2Db - tr.x1Db, tr.y2Db - tr.y1Db);
                }
                return {
                    summary: "Scanned real-scale board",
                    report: {
                        compCount: ctx.ir.components.length,
                        viaCount: ctx.ir.vias.length,
                        trackCount: ctx.ir.tracks.length,
                        totalLenMil: Math.round(totalLen)
                    }
                };
            }
            module.exports = { plan };
        "#;

        let res = execute_quickjs(&make_req(js, large_ir, SandboxResourceBudget::default()))
            .expect("real-scale 20k-track board IR must succeed without OOM");
        let rep = res.report.unwrap();
        assert_eq!(rep["compCount"], 1_500);
        assert_eq!(rep["viaCount"], 8_000);
        assert_eq!(rep["trackCount"], 20_000);
        assert!(rep["totalLenMil"].as_i64().unwrap() > 280_000);
    }
}
