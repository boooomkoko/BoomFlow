import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { ScrollArea } from "@/components/ui/scroll-area";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import {
  formatReleaseDate,
  parseReleaseNotes
} from "@/features/boomflow/release-notes";
import { cn } from "@/lib/utils";

interface OtaChangelogCardProps {
  title?: string;
  emptyText?: string;
  version?: string | null;
  releaseNotes?: string | null;
  releaseUrl?: string | null;
  releaseDate?: string | null;
  compact?: boolean;
  className?: string;
}

function formatVersionTag(version?: string | null): string | null {
  const trimmed = String(version || "").trim();
  if (!trimmed) return null;
  return /^[vV]/.test(trimmed) ? trimmed : `v${trimmed}`;
}

export function OtaChangelogCard({
  title,
  emptyText,
  version,
  releaseNotes,
  releaseUrl,
  releaseDate,
  compact = false,
  className
}: OtaChangelogCardProps) {
  const { t } = useTranslation("ota");
  const [opening, setOpening] = useState(false);

  const parsed = useMemo(
    () =>
      parseReleaseNotes(releaseNotes, {
        maxSections: compact ? 3 : 4,
        maxItems: compact ? 6 : 8,
        maxLeadChars: compact ? 150 : 200,
        maxItemChars: compact ? 84 : 108
      }),
    [releaseNotes, compact]
  );

  const versionTag = useMemo(() => formatVersionTag(version), [version]);
  const formattedDate = useMemo(() => formatReleaseDate(releaseDate), [releaseDate]);
  const targetUrl = String(releaseUrl || "").trim();

  if (parsed.isEmpty && !targetUrl) {
    return null;
  }

  const handleOpenGithub = async () => {
    if (!targetUrl || opening) return;
    setOpening(true);
    try {
      await boomflowApi.openExternalUrl(targetUrl);
    } catch {
      toast.error(t("openChangelogFailed"));
    } finally {
      setOpening(false);
    }
  };

  return (
    <div
      className={cn(
        "overflow-hidden border border-border/70 bg-muted/30 text-left",
        SHADCN_PANEL_RADIUS,
        className
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconPlaceholder
            lucide="FileText"
            hugeicons="File01Icon"
            remixicon="RiFileTextLine"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate text-xs font-medium text-foreground">
            {title || t("changelogTitle")}
          </span>
          {versionTag ? (
            <Badge
              variant="secondary"
              className="h-4 shrink-0 px-1.5 font-mono text-[10px] font-normal"
            >
              {versionTag}
            </Badge>
          ) : null}
        </div>
        {formattedDate ? (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {formattedDate}
          </span>
        ) : null}
      </div>

      <ScrollArea
        viewportClassName={cn(
          "[&>div]:!block",
          compact ? "max-h-44" : "max-h-56"
        )}
      >
        <div
          className={cn(
            "px-3 py-2.5 text-xs leading-relaxed",
            compact ? "space-y-2" : "space-y-2.5"
          )}
        >
          {parsed.isEmpty ? (
            <p className="text-muted-foreground">{emptyText || t("noChangelogSummary")}</p>
          ) : (
            <>
              {parsed.lead ? (
                <p className="break-words text-foreground/90">{parsed.lead}</p>
              ) : null}

              {parsed.sections.map((section, sectionIndex) => (
                <div key={`${section.title || "section"}-${sectionIndex}`} className="space-y-1">
                  {section.title ? (
                    <div className="text-[11px] font-medium text-foreground">
                      {section.title}
                    </div>
                  ) : null}
                  <ul className="space-y-1 text-muted-foreground">
                    {section.items.map((item, itemIndex) => (
                      <li key={itemIndex} className="flex items-start gap-1.5">
                        <span
                          aria-hidden="true"
                          className="mt-[0.5em] size-1 shrink-0 rounded-full bg-muted-foreground/60 style-lyra:rounded-none"
                        />
                        <span className="min-w-0 break-words">{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}

              {parsed.hasMore ? (
                <p className="pt-0.5 text-[11px] text-muted-foreground/80">
                  {t("moreChangesOnGithub")}
                </p>
              ) : null}
            </>
          )}
        </div>
      </ScrollArea>

      {targetUrl ? (
        <div className="border-t border-border/50 bg-background/40 p-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-between px-2 text-xs font-medium text-foreground/90 hover:text-foreground"
            onClick={() => void handleOpenGithub()}
            disabled={opening}
          >
            <span className="truncate">{t("viewFullChangelogOnGithub")}</span>
            <IconPlaceholder
              lucide="ExternalLink"
              hugeicons="LinkSquare02Icon"
              remixicon="RiExternalLinkLine"
              className="size-3.5 shrink-0 text-muted-foreground"
            />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
