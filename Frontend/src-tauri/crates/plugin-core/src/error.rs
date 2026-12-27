use std::fmt;

use serde::Serialize;

use crate::manifest::Diagnostic;

/// Unified error type for `plugin-core` operations with stable machine-readable error codes.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PluginCoreError {
    Io {
        context: String,
        message: String,
    },
    ManifestParse {
        message: String,
    },
    ManifestValidation {
        diagnostics: Vec<Diagnostic>,
    },
    MigrationError {
        message: String,
    },
    ZipArchive {
        message: String,
    },
    UnsafePath {
        path: String,
        reason: String,
    },
    ArchiveLimitExceeded {
        limit: String,
        detail: String,
    },
    ArchiveCollision {
        path: String,
        existing: String,
    },
    HashMismatch {
        path: String,
        expected: String,
        actual: String,
    },
    MissingFile {
        path: String,
    },
    UnexpectedFile {
        path: String,
    },
    SignatureInvalid {
        message: String,
    },
    InvalidArgument {
        message: String,
    },
    TargetAlreadyExists {
        path: String,
    },
}

impl PluginCoreError {
    /// Stable error code suitable for JSON CLI output, audit logs, and IPC error envelopes.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Io { .. } => "PLUGIN_IO_ERROR",
            Self::ManifestParse { .. } => "MANIFEST_PARSE_ERROR",
            Self::ManifestValidation { .. } => "MANIFEST_VALIDATION_FAILED",
            Self::MigrationError { .. } => "MANIFEST_MIGRATION_ERROR",
            Self::ZipArchive { .. } => "BFPKG_ARCHIVE_ERROR",
            Self::UnsafePath { .. } => "UNSAFE_ARCHIVE_PATH",
            Self::ArchiveLimitExceeded { .. } => "ARCHIVE_LIMIT_EXCEEDED",
            Self::ArchiveCollision { .. } => "ARCHIVE_PATH_COLLISION",
            Self::HashMismatch { .. } => "FILE_HASH_MISMATCH",
            Self::MissingFile { .. } => "FILE_MISSING",
            Self::UnexpectedFile { .. } => "FILE_UNEXPECTED",
            Self::SignatureInvalid { .. } => "SIGNATURE_INVALID",
            Self::InvalidArgument { .. } => "INVALID_ARGUMENT",
            Self::TargetAlreadyExists { .. } => "TARGET_ALREADY_EXISTS",
        }
    }

    /// Helper constructor wrapping a `std::io::Error` with contextual information.
    pub fn io_err(context: impl Into<String>, err: std::io::Error) -> Self {
        Self::Io {
            context: context.into(),
            message: err.to_string(),
        }
    }
}

impl fmt::Display for PluginCoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { context, message } => write!(f, "[{}] {}: {}", self.code(), context, message),
            Self::ManifestParse { message } => write!(f, "[{}] {}", self.code(), message),
            Self::ManifestValidation { diagnostics } => write!(
                f,
                "[{}] manifest validation failed with {} diagnostic(s)",
                self.code(),
                diagnostics.len()
            ),
            Self::MigrationError { message } => write!(f, "[{}] {}", self.code(), message),
            Self::ZipArchive { message } => write!(f, "[{}] {}", self.code(), message),
            Self::UnsafePath { path, reason } => {
                write!(f, "[{}] unsafe path '{}': {}", self.code(), path, reason)
            }
            Self::ArchiveLimitExceeded { limit, detail } => {
                write!(f, "[{}] limit '{}' exceeded: {}", self.code(), limit, detail)
            }
            Self::ArchiveCollision { path, existing } => write!(
                f,
                "[{}] path '{}' collides with '{}'",
                self.code(),
                path,
                existing
            ),
            Self::HashMismatch {
                path,
                expected,
                actual,
            } => write!(
                f,
                "[{}] sha256 mismatch for '{}': expected {}, got {}",
                self.code(),
                path,
                expected,
                actual
            ),
            Self::MissingFile { path } => {
                write!(f, "[{}] expected file missing: '{}'", self.code(), path)
            }
            Self::UnexpectedFile { path } => {
                write!(f, "[{}] unexpected file present: '{}'", self.code(), path)
            }
            Self::SignatureInvalid { message } => write!(f, "[{}] {}", self.code(), message),
            Self::InvalidArgument { message } => write!(f, "[{}] {}", self.code(), message),
            Self::TargetAlreadyExists { path } => {
                write!(f, "[{}] target already exists: '{}'", self.code(), path)
            }
        }
    }
}

impl std::error::Error for PluginCoreError {}
