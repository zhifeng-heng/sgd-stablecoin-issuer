import { MotionConfig } from "framer-motion";
import { Link, useLocation } from "./router";
import { Orchid } from "./components/Glyphs";
import { Nav } from "./components/Nav";
import { ConsolePage } from "./pages/Console";
import { DevelopersPage } from "./pages/Developers";
import { ShowroomPage } from "./pages/Showroom";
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
          Try <Link href="/start">Start here</Link>, the <Link href="/">showroom</Link>, the <Link href="/console">officer console</Link> or the{" "}
          <Link href="/developers">developer portal</Link>. Tracking links look like <code>/flows/…?t=…</code>.
        </p>
      </div>
    </div>
  );
}

/** Routes: /start (public front door), / (showroom), /console, /developers and /flows/:id?t= (tracker). */
export default function App() {
  const { path } = useLocation();
  const flow = path.match(/^\/flows\/([^/]+)$/);

  let page;
  if (flow) page = <TrackerPage key={flow[1]} id={decodeURIComponent(flow[1])} />;
  else if (path === "/") page = <ShowroomPage />;
  else if (path === "/start") page = <StartPage />;
  else if (path === "/console") page = <ConsolePage />;
  else if (path === "/developers") page = <DevelopersPage />;
  else page = <NotFound />;

  // Respect the viewer's reduced-motion setting everywhere.
  return <MotionConfig reducedMotion="user">{page}</MotionConfig>;
}
