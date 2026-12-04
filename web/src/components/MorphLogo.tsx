import { MORPH_BRAND_PATH } from "@/lib/brand";
import { cn } from "@/lib/utils";

/** Filled official Morph mark; inherits foreground color in either theme. */
export function MorphLogo({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 48 57"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn("shrink-0", className)}
      aria-hidden="true"
    >
      <path d={MORPH_BRAND_PATH} fill="currentColor" />
    </svg>
  );
}
