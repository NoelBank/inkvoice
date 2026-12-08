import { useEffect } from "react";
import { cn } from "@/lib/utils";
import { brandInitials, useBrand } from "@/stores/brand.store";

interface BrandMarkProps {
  className?: string;
  iconOnly?: boolean;
  size?: "sm" | "lg";
}

export function BrandMark({ className, iconOnly = false, size = "sm" }: BrandMarkProps) {
  const { name, logo } = useBrand();
  const box = size === "lg" ? "size-14 text-lg rounded-xl" : "size-8 text-xs rounded-md";

  if (logo) {
    return (
      <img
        src={logo}
        alt={name}
        className={cn(
          "shrink-0 object-contain",
          iconOnly ? box : size === "lg" ? "h-16 max-w-[220px]" : "h-9 max-w-[160px]",
          className,
        )}
      />
    );
  }

  return (
    <span className={cn("flex min-w-0 items-center gap-2.5", className)}>
      <span
        aria-hidden="true"
        className={cn(
          "grid shrink-0 place-items-center bg-foreground font-semibold tracking-tight text-background",
          box,
        )}
      >
        {brandInitials(name)}
      </span>
      {!iconOnly && (
        <span
          className={cn(
            "truncate font-semibold tracking-tight",
            size === "lg" ? "text-2xl" : "text-base",
          )}
        >
          {name}
        </span>
      )}
    </span>
  );
}

/** Keeps the tab title suffix and favicon on the owner's brand instead of the bundled one. */
export function BrandHead() {
  const { name, logo, loaded } = useBrand();

  useEffect(() => {
    if (!loaded) return;
    if (document.title === "Invoice") document.title = name;
    const href = logo || monogramIcon(brandInitials(name));
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.type = logo ? "" : "image/svg+xml";
    link.href = href;
  }, [loaded, name, logo]);

  return null;
}

function monogramIcon(initials: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#1d2026"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="28" font-weight="700" fill="#fff">${initials}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
