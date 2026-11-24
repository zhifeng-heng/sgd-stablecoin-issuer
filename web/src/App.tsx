import { useEffect, useState } from "react";
import { MotionConfig } from "framer-motion";
import { takeArrival } from "./arrival";
import { Link, useLocation } from "./router";
import { Orchid } from "./components/Glyphs";
import { Nav } from "./components/Nav";
import { ConsolePage, ControlRoomRedirect } from "./pages/Console";
import { DemoPage } from "./pages/Demo";
import { DevelopersPage } from "./pages/Developers";
import { LandingPage } from "./pages/Landing";
import { StartPage } from "./pages/Start";
import { TrackerPage } from "./pages/Tracker";

function NotFound() {
  return (
    <div className="app">
      <Nav />
      <div className="page-waiting">
        <Orchid size={56} />
        <h1>There is no page here</h1>
        <p>
          Try the <Link href="/">front page</Link>, the <Link href="/demo">guided demo</Link>, the <Link href="/console">issuer console</Link> or the{" "}
          <Link href="/developers">partner portal</Link>. Tracking links look like <code>/flows/…?t=…</code>.
        </p>
      </div>
    </div>
  );
}

/**
 * Routes: / (the landing stage), /demo (the guided demo), /console (the back office; /showroom, the old
 * control room, redirects there),
 * /developers, /start (the plain-words guide for an invited partner) and /flows/:id?t= (the tracker).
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
  else if (path === "/showroom") page = <ControlRoomRedirect />;
  else if (path === "/start") page = <StartPage />;
  else if (path === "/console") page = <ConsolePage />;
  else if (path === "/developers") page = <DevelopersPage />;
  else page = <NotFound />;

  // Respect the viewer's reduced-motion setting everywhere.
  return (
    <MotionConfig reducedMotion="user">
      {page}
      {arriving && <div className="arriveflash" aria-hidden="true" onAnimationEnd={() => setArriving(false)} />}
    </MotionConfig>
  );
}
