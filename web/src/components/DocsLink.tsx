import type { ReactNode } from "react";
import { publicApi } from "../api";
import { useTheme, withTheme } from "../session";

/** Opens the API reference in a new tab, in the same light or dark as this page. */
export function DocsLink({ className, children }: { className?: string; children: ReactNode }) {
  const theme = useTheme();
  return (
    <a className={className} href={withTheme(publicApi.docsUrl, theme)} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}
