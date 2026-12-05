import { CircleAlert, CircleCheck, CircleHelp, CircleMinus, Clock3, TriangleAlert } from "lucide-react";
import { barTone, STATUS_LABEL } from "@/lib/format";
import type { AccountUsage } from "@/lib/types";
import { cn } from "@/lib/utils";

const accountStatusIcons = {
  ok: CircleCheck, low: TriangleAlert, exhausted: CircleMinus, pending: Clock3, error: CircleAlert,
};

export function StatusDot({ status }: { status: AccountUsage["status"] }) {
  const Icon = accountStatusIcons[status] ?? CircleHelp;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-xs font-medium",
        status === "ok"
          ? "text-foreground"
          : status === "error"
            ? "text-red-700 dark:text-red-400"
            : "text-muted-foreground"
      )}
    >
      <Icon size={14} aria-hidden="true" />
      <span>{STATUS_LABEL[status]}</span>
    </span>
  );
}

/**
 * Sleek monochrome quota bar with restrained pace marker:
 * - primary (Weekly constraint): h-[5px]
 * - secondary (5h sub-window): h-[3px]
 * - Bars stay calm monochrome when >= 20%; urgent pace shows via refined amber tick + forecast copy.
 */
export function QuotaBar({
  pct,
  size = "primary",
  targetPct = null,
  urgent = false,
  surface = "canvas",
}: {
  pct: number;
  size?: "primary" | "secondary";
  targetPct?: number | null;
  urgent?: boolean;
  surface?: "canvas" | "card";
}) {
  const showMarker = pct > 0 && targetPct !== null && targetPct >= 4 && targetPct <= 96;
  const ahead = targetPct !== null ? pct >= targetPct : true;
  const barH = size === "primary" ? "h-[5px]" : "h-[3px]";
  const markerH = size === "primary" ? "h-2.5" : "h-2";
  const ringCls = surface === "card" ? "ring-card" : "ring-background";

  return (
    <div className="relative w-full py-1">
      <div className={cn("relative w-full overflow-hidden rounded-full bg-secondary", barH)}>
        {pct > 0 ? (
          <div
            className={cn("h-full rounded-full transition-all duration-300", barTone(pct))}
            style={{ width: `${Math.max(3, pct)}%` }}
          />
        ) : (
          <div className={cn("h-full w-1 rounded-full", barTone(0))} />
        )}
      </div>
      {showMarker && (
        <span
          className={cn(
            "pointer-events-none absolute top-1/2 w-[1.5px] -translate-x-1/2 -translate-y-1/2 rounded-full ring-2",
            ringCls,
            markerH,
            urgent || !ahead ? "bg-amber-600 dark:bg-amber-400" : "bg-muted-foreground/70"
          )}
          style={{ left: `${targetPct}%` }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function DisabledTrack({ size = "secondary" }: { size?: "primary" | "secondary" }) {
  return (
    <div className="w-full py-1">
      <div
        className={cn(
          "w-full rounded-full border border-dashed border-zinc-400/50 dark:border-zinc-700/70",
          size === "primary" ? "h-[5px]" : "h-[3px]"
        )}
      />
    </div>
  );
}
