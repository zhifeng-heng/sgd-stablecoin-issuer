import { createContext, useContext } from "react";
import type { IconName } from "../copy";

/**
 * The pages (guided demo, issuer console, partner portal, start page, tracker) are drawn at this size:
 * their stylesheet lengths were scaled by it once. The top bars and the landing page stay at full size.
 * Icons and marks are sized in code, so they read the scale from context: App sets it for the pages and
 * each top bar sets it back to 1.
 */
export const UI_SCALE = 0.9;
const Scale = createContext(1);
export const UiScale = Scale.Provider;
const useSize = (size: number) => Math.round(size * useContext(Scale) * 2) / 2;

/** The mark: a five-petal orchid drawn from plain ellipses. Five petals for the five stars. */
export function Orchid({ size = 28, className }: { size?: number; className?: string }) {
  const px = useSize(size);
  return (
    <svg className={`orchid${className ? ` ${className}` : ""}`} width={px} height={px} viewBox="0 0 40 40" aria-hidden="true">
      <g transform="translate(20 20)">
        {[0, 72, 144, 216, 288].map((angle) => (
          <ellipse key={angle} className="orchid-petal" cx="0" cy="-9.4" rx="5.4" ry="9.6" transform={`rotate(${angle})`} />
        ))}
        <circle className="orchid-heart" r="3.4" />
      </g>
    </svg>
  );
}

const paths: Record<
  IconName | "check" | "cross" | "bolt" | "eye" | "copy" | "link" | "minus" | "arrow" | "logout" | "plus" | "trash" | "spark" | "sun" | "moon" | "auto" | "info" | "chevron" | "lock" | "columns",
  string[]
> = {
  bank: ["M3 9.5 12 4l9 5.5", "M5.5 10v7.5M10 10v7.5M14 10v7.5M18.5 10v7.5", "M3.5 20h17"],
  vault: ["M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z", "M12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Z", "M12 6.6v2M12 15.4v2M6.6 12h2M15.4 12h2", "M6 19v1.6M18 19v1.6"],
  shield: ["M12 3.2 19.5 6v5.6c0 4.4-3 7.9-7.5 9.2-4.5-1.3-7.5-4.8-7.5-9.2V6L12 3.2Z", "m8.7 12 2.3 2.3 4.4-4.8"],
  keys: ["M8 11.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z", "M11 12.6 20 3.8", "M16.6 7.2l2.6 2.6M14 9.8l2 2"],
  cube: ["M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z", "M4 7.5 12 12l8-4.5", "M12 12v9"],
  wallet: ["M4 7.2A2.2 2.2 0 0 1 6.2 5H17v3", "M4 7.2V17a2 2 0 0 0 2 2h13a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H6.2A2.2 2.2 0 0 1 4 5.8", "M16.4 13.5h.2"],
  book: ["M5 4.5h11a3 3 0 0 1 3 3V20H8a3 3 0 0 1-3-3V4.5Z", "M5 17a3 3 0 0 1 3-3h11", "M9 8.5h6"],
  snow: ["M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9", "M9.6 4.6 12 7l2.4-2.4M9.6 19.4 12 17l2.4 2.4"],
  pause: ["M8.5 5v14M15.5 5v14"],
  stop: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z", "m6.2 6.2 11.6 11.6"],
  user: ["M12 4a3.8 3.8 0 1 0 0 7.6A3.8 3.8 0 0 0 12 4Z", "M4.5 20c.6-3.8 3.6-6 7.5-6s6.9 2.2 7.5 6"],
  scale: ["M12 4v16M7 20h10", "M4 7.5h16", "M6.5 7.5 3.8 13.6a3 3 0 0 0 5.4 0L6.5 7.5ZM17.5 7.5l-2.7 6.1a3 3 0 0 0 5.4 0L17.5 7.5Z"],
  code: ["m8.5 7.5-4.5 4.5 4.5 4.5", "m15.5 7.5 4.5 4.5-4.5 4.5", "m13.5 5-3 14"],
  bell: ["M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.8H5l1.5-1.8Z", "M10 20.3a2.2 2.2 0 0 0 4 0"],
  flame: ["M12 3.5c.6 3.2 4.8 5.3 4.8 10a4.8 4.8 0 0 1-9.6 0c0-2.3 1.2-3.6 2.4-4.6.2 1.7 1 2.6 2 2.9-.6-2.8-.4-5.6.4-8.3Z"],
  clock: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z", "M12 7.5V12l3 2"],
  check: ["m5 12.5 4.5 4.5L19 7.5"],
  info: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z", "M12 11v5.5", "M12 7.8v.4"],
  cross: ["M6 6l12 12M18 6 6 18"],
  minus: ["M6 12h12"],
  bolt: ["M13 3 5 13.5h6L10 21l9-11h-6.5L13 3Z"],
  eye: ["M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z", "M12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z"],
  copy: ["M9 9h10v11H9z", "M5 15V4h10"],
  link: ["M14 4h6v6", "M20 4 11 13", "M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"],
  arrow: ["M4 12h15", "m13.5 6.5 5.5 5.5-5.5 5.5"],
  chevron: ["m6.5 9.5 5.5 5.5 5.5-5.5"],
  lock: ["M6 11h12v9H6z", "M8.5 11V8a3.5 3.5 0 0 1 7 0v3"],
  columns: ["M3.5 5h7.5v14H3.5z", "M13 5h7.5v14H13z"],
  logout: ["M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4", "M10 16.5 5.5 12 10 7.5", "M5.5 12H15"],
  plus: ["M12 5v14M5 12h14"],
  trash: ["M4.5 7h15", "M9.5 7V4.5h5V7", "M6.5 7l1 12.5h9l1-12.5"],
  sun: ["M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z", "M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4", "m5.6 5.6 1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7"],
  moon: ["M20 14.2A8.2 8.2 0 0 1 9.8 4 8.5 8.5 0 1 0 20 14.2Z"],
  auto: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z", "M12 3.5a8.5 8.5 0 0 1 0 17Z"],
  spark: ["M12 3v4M12 17v4M3 12h4M17 12h4", "m6 6 2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"],
};

export type GlyphName = keyof typeof paths;

export function Icon({ name, size = 20 }: { name: GlyphName; size?: number }) {
  const px = useSize(size);
  return (
    <svg
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="icon"
    >
      {paths[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
