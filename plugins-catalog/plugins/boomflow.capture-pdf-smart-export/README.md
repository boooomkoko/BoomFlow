# boomflow.capture-pdf-smart-export

Official BoomFlow P3 showcase plugin (`runtime: "tcl"`, `execution: "native"`) demonstrating OrCAD Capture Tcl 8.4 compatibility (SPB 16.6-25.1), managed DBO scoped iteration, declarative `capture-page-picker` forms, and scoped `fs.write` permissions (`$designDir`, `$pluginData`).

## Features

- **Managed DBO Scopes**: Enumerates hierarchical pages, reused schematics, and effective Occurrence-aware part properties exclusively through BoomFlow managed `withParts` iterators (zero raw DBO pointer leaks, zero global pointer purges).
- **Strict Tcl 8.4 Compatibility**: Pure 7-bit ASCII source enclosed in `namespace eval ::BoomFlowPlugin::boomflow_capture_pdf_smart_export`, with top-level declarations limited strictly to `variable` and `proc`.
- **Smart Bookmark & Property Sidecar**: Emits structured hierarchical page + part property bookmark manifests alongside Capture PDF export and supports `dryRun` preview mode.
- **Scoped Filesystem Permission**: Requests `fs.write` restricted to `["$designDir", "$pluginData"]`, rejecting path traversal and non-ASCII output paths.

## License

MIT
