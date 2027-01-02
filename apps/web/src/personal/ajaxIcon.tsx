import { cn } from "~/lib/utils";

/** T3 knows a local ACP agent only by the name given in Settings, and shows one grey mark for them all. */
export function isAjax(driverKind: string, displayName: string): boolean {
  return driverKind === "acpRegistry" && /^ajax\b/i.test(displayName.trim());
}

/** A Greek helmet with its crest. */
export function AjaxIcon({ className }: { readonly className?: string | undefined }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="currentColor"
      className={cn("size-5 shrink-0 text-warning", className)}
      data-slot="ajax-icon"
    >
      <path d="M12 1C8.9 1 6.2 2.3 4.4 4.5l1.7 1.3C7.6 4.1 9.7 3.1 12 3.1s4.4 1 5.9 2.7l1.7-1.3C17.8 2.3 15.1 1 12 1Z" />
      <path d="M12 4.6c-4.6 0-7.6 3.2-7.6 7.9v7.3L10 23v-7.2l-3.2-1.9v-2.1l4.2 1.3v5.1h2v-5.1l4.2-1.3v2.1L14 15.8V23l5.6-3.2v-7.3c0-4.7-3-7.9-7.6-7.9Z" />
    </svg>
  );
}
