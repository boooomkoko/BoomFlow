import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode
} from "react";

import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";

interface StackupNumericInputProps
  extends Omit<
    ComponentProps<typeof Input>,
    "value" | "defaultValue" | "onChange" | "prefix"
  > {
  /** Committed formatted string to display when idle or after reverting invalid input. */
  value: string;
  /**
   * Called on Enter or Blur when text changed.
   * Return `false` to reject invalid input and visually snap back to `value`.
   */
  onCommit: (raw: string) => boolean | void;
  /** Optional inline leading label rendered inside a native shadcn InputGroup. */
  prefix?: ReactNode;
  /** Optional inline trailing unit rendered inside a native shadcn InputGroup. */
  suffix?: ReactNode;
  /** Optional width/layout className applied to the outer InputGroup when prefix/suffix is used. */
  groupClassName?: string;
}

export const StackupNumericInput = memo(function StackupNumericInput({
  value,
  onCommit,
  prefix,
  suffix,
  groupClassName,
  className,
  onBlur,
  onFocus,
  onKeyDown,
  ...rest
}: StackupNumericInputProps) {
  const [draft, setDraft] = useState(value);
  const focusedRef = useRef(false);
  const skipBlurRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(value);
    }
  }, [value]);

  const commitDraft = useCallback(
    (currentRaw: string) => {
      if (currentRaw === value) {
        return;
      }
      const accepted = onCommit(currentRaw);
      if (accepted === false) {
        setDraft(value);
      }
    },
    [onCommit, value]
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") {
        e.preventDefault();
        skipBlurRef.current = true;
        commitDraft(draft);
        e.currentTarget.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        skipBlurRef.current = true;
        setDraft(value);
        e.currentTarget.blur();
      }
      onKeyDown?.(e);
    },
    [commitDraft, draft, onKeyDown, value]
  );

  const inputProps = {
    ...rest,
    value: draft,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft(e.target.value),
    onFocus: (e: React.FocusEvent<HTMLInputElement>) => {
      focusedRef.current = true;
      skipBlurRef.current = false;
      onFocus?.(e);
    },
    onBlur: (e: React.FocusEvent<HTMLInputElement>) => {
      focusedRef.current = false;
      if (!skipBlurRef.current) {
        commitDraft(draft);
      }
      skipBlurRef.current = false;
      onBlur?.(e);
    },
    onKeyDown: handleKeyDown
  };

  if (prefix !== undefined || suffix !== undefined) {
    return (
      <InputGroup className={groupClassName}>
        {prefix !== undefined ? (
          <InputGroupAddon align="inline-start">
            <InputGroupText className="text-[11px]">{prefix}</InputGroupText>
          </InputGroupAddon>
        ) : null}
        <InputGroupInput {...inputProps} className={cn("min-w-0", className)} />
        {suffix !== undefined ? (
          <InputGroupAddon align="inline-end">
            <InputGroupText className="text-[11px]">{suffix}</InputGroupText>
          </InputGroupAddon>
        ) : null}
      </InputGroup>
    );
  }

  return <Input {...inputProps} className={className} />;
});
