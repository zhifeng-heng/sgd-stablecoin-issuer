import { useEffect, useState } from "react";
import { MotionConfig } from "framer-motion";
import { takeArrival } from "./arrival";
import { Link, navigate, useLocation } from "./router";
import { Orchid, UI_SCALE, UiScale } from "./components/Glyphs";
import { Nav } from "./components/Nav";
import { ConsolePage } from "./pages/Console";
import { DemoPage } from "./pages/Demo";
import { LandingPage } from "./pages/Landing";
import { PartnerPage } from "./pages/Partner";
import { StartPage } from "./pages/Start";
import { TrackerPage } from "./pages/Tracker";

/** Pages that have moved, old address to new. */
const MOVED: Record<string, string> = { "/showroom": "/console", "/developers": "/partner" };

function Redirect({ to }: { to: string }) {
  useEffect(() => {
    navigate(to + window.location.search, { replace: true });
  }, [to]);
  return null;
}

function NotFound() {
  return (
    <div className="app">
      <Nav />
      <div className="page-waiting">
        <Orchid size={56} />
        <h1>There is no page here</h1>
        <p>
          Try the <Link href="/">front page</Link>, the <Link href="/demo">guided demo</Link>, the <Link href="/console">issuer console</Link> or the{" "}
          <Link href="/partner">partner portal</Link>. Tracking links look like <code>/flows/…?t=…</code>.
        </p>
      </div>
    </div>
  );
}

/**
 * Routes: / (the landing stage), /demo (the guided demo), /console (the issuer console), /partner (the
 * partner portal), /start (the plain-words guide for an invited partner) and /flows/:id?t= (the tracker).
 * Old addresses still work: /showroom goes to /console and /developers to /partner, keeping any ?tab=,
 * since invitations already sent carry them.
 */
export default function App() {
  const { path } = useLocation();
  const flow = path.match(/^\/flows\/([^/]+)$/);

  // Arriving from the landing page's dive: play the flash fading out over whichever page this is.
  const [arriving, setArriving] = useState(false);
  useEffect(() => {
    if (takeArrival()) setArriving(true);
  }, [path]);

  let page;
  if (flow) page = <TrackerPage key={flow[1]} id={decodeURIComponent(flow[1])} />;
  else if (path === "/") page = <LandingPage />;
  else if (path === "/demo") page = <DemoPage />;
  else if (path === "/partner") page = <PartnerPage />;
  else if (MOVED[path]) page = <Redirect to={MOVED[path]} />;
  else if (path === "/start") page = <StartPage />;
  else if (path === "/console") page = <ConsolePage />;
  else page = <NotFound />;

  // Respect the viewer's reduced-motion setting everywhere.
  return (
    <MotionConfig reducedMotion="user">
      {/* Every page but the landing stage is drawn at UI_SCALE; the top bars set themselves back to 1. */}
      <UiScale value={path === "/" ? 1 : UI_SCALE}>{page}</UiScale>
      {arriving && <div className="arriveflash" aria-hidden="true" onAnimationEnd={() => setArriving(false)} />}
    </MotionConfig>
  );
}
