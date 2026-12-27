package plugins

import "fmt"

const (
	ErrCodeBadRequest     = "BAD_REQUEST"
	ErrCodeValidation     = "VALIDATION_FAILED"
	ErrCodeNotFound       = "NOT_FOUND"
	ErrCodeConflict       = "CONFLICT"
	ErrCodeChecksumFailed = "CHECKSUM_FAILED"
	ErrCodeRateLimited    = "RATE_LIMITED"
	ErrCodeInternal       = "INTERNAL_ERROR"
)

var (
	ErrVersionConflict = &Error{
		Code:    ErrCodeConflict,
		Message: "Plugin version already exists with a different SHA-256 digest",
	}
	ErrNotFound = &Error{
		Code:    ErrCodeNotFound,
		Message: "Plugin resource not found",
	}
	ErrRateLimited = &Error{
		Code:    ErrCodeRateLimited,
		Message: "Too many requests; please try again later",
	}
	ErrInvalidPath = &Error{
		Code:    ErrCodeBadRequest,
		Message: "Invalid path segment",
	}
)

type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Detail  string `json:"detail,omitempty"`
	cause   error
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.Detail == "" {
		return e.Message
	}
	return fmt.Sprintf("%s: %s", e.Message, e.Detail)
}

func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.cause
}

func NewError(code, message, detail string) *Error {
	return &Error{
		Code:    code,
		Message: message,
		Detail:  detail,
	}
}

func NewErrorWithCause(code, message, detail string, cause error) *Error {
	return &Error{
		Code:    code,
		Message: message,
		Detail:  detail,
		cause:   cause,
	}
}
