import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { markArrival } from "../arrival";
import { amount, sgd } from "../format";
import { navigate } from "../router";
import { usePublicConfig } from "../useFlow";
import { readReservesCents, readSupplyCents } from "../wallet";
import { Icon, Orchid, type GlyphName } from "../components/Glyphs";
import { ThemeSwitch } from "../components/Nav";

/** The four doors. They orbit the coin; touching one dives straight through it to that page. */
const DOORS: { to: string; icon: GlyphName; label: string; blurb: string }[] = [
  { to: "/demo", icon: "spark", label: "Guided demo", blurb: "the whole story, one press at a time" },
  { to: "/partner", icon: "code", label: "Partner portal", blurb: "your key, your calls" },
  { to: "/console", icon: "keys", label: "Issuer console", blurb: "the books live, approvals, controls" },
];

/**
 * Which way the scene is playing. Issuing: a dollar comes in from the left and a coin leaves to the
 * right. Redeeming is the same promise backwards: a coin comes home from the right, is destroyed on
 * the face of the coin, and a dollar leaves to the left.
 */
type Mode = "issue" | "redeem";
/** How long each direction plays before the scene turns round on its own. */
const PHASE_SECONDS = 10;

/* ────────────────────────────────────────────────────────────────── the engine
   A coin struck from light, on a plain 2D canvas with no libraries.

   - The coin is a cloud of about 4,100 points: two faces, a raised rim, a reeded edge and a ring of
     beads. The front face carries the orchid: five petals and a heart, standing proud of the field.
   - It does not spin, it floats: a slow wobble that always keeps the face towards you, with a
     highlight that slides across the metal as it turns.
   - Cash arrives as blue sparks spiralling in from the left. Each one that lands on the heart sends
     a ripple across the face and releases exactly one green spark to the right. One in, one out:
     the product's whole promise, drawn as the animation itself.
   - Every few seconds the scene turns round and plays a redemption: a green coin comes home from
     the right, breaks up into motes on the face (destroyed), and one blue spark of cash leaves to
     the left. Each spark carries its own nature, so the two flows can cross while the scene turns.
   - "Enter" turns the coin square to the camera and flies through the heart.                      */

const TAU = Math.PI * 2;
/** Half the coin's thickness, in units of its radius. */
const T = 0.075;
const PERSP = 2.1;
const REST_CAM = 3.0;

const FIELD = 0, PETAL = 1, HEART = 2, RIM = 3, EDGE = 4, BEAD = 5, WARP = 6;

interface Pt {
  x: number;
  y: number;
  z: number;
  kind: number;
  /** -1 front face, +1 back face, 0 neither (the edge is seen from both sides). */
  face: number;
  /** Brightness this point was born with. */
  b: number;
  tw: number;
  ph: number;
}

/** How far into a petal a point sits: 0 at the edge, 1 on the spine, -1 outside every petal. */
function petalDepth(x: number, y: number): number {
  for (let i = 0; i < 5; i++) {
    const a = (-i * TAU) / 5;
    const c = Math.cos(a), s = Math.sin(a);
    const px = x * c - y * s, py = x * s + y * c;
    const u = px / 0.2, v = (py - 0.43) / 0.36;
    const m = u * u + v * v;
    if (m < 1) return 1 - Math.sqrt(m);
  }
  return -1;
}

function buildCoin(): Pt[] {
  const pts: Pt[] = [];
  const add = (x: number, y: number, z: number, kind: number, face: number, b = 1) =>
    pts.push({ x, y, z, kind, face, b: b * (0.8 + Math.random() * 0.4), tw: 0.6 + Math.random() * 1.6, ph: Math.random() * TAU });
  const inDisc = (max: number): [number, number] => {
    const r = Math.sqrt(Math.random()) * max, a = Math.random() * TAU;
    return [r * Math.cos(a), r * Math.sin(a)];
  };

  // Front face: the orchid, raised from a sparse field. The petals get far more points than their
  // share of the area, which is what makes the emblem read as embossed.
  let petals = 0, field = 0, heart = 0;
  while (petals < 1900 || field < 380 || heart < 170) {
    const [x, y] = inDisc(0.9);
    const r = Math.hypot(x, y);
    if (r < 0.115) {
      if (heart < 170) (add(x, y, -(T + 0.05), HEART, -1), heart++);
      continue;
    }
    if (r < 0.155) continue; // a dark moat, so the heart reads as a separate jewel
    const depth = petalDepth(x, y);
    if (depth >= 0) {
      if (petals < 1900) (add(x, y, -(T + 0.02 + 0.02 * depth), PETAL, -1, 0.6 + 0.75 * depth), petals++);
    } else if (field < 380) {
      add(x, y, -T, FIELD, -1);
      field++;
    }
  }
  // Back face: plain.
  for (let i = 0; i < 300; i++) {
    const [x, y] = inDisc(0.9);
    add(x, y, T, FIELD, 1);
  }
  // The raised rim, both sides.
  for (let i = 0; i < 640; i++) {
    const a = Math.random() * TAU, r = 0.93 + Math.random() * 0.07, front = i < 440;
    add(r * Math.cos(a), r * Math.sin(a), front ? -(T + 0.02) : T + 0.02, RIM, front ? -1 : 1);
  }
  // The edge, reeded like a real coin's: brightness rises and falls 90 times round.
  for (let i = 0; i < 560; i++) {
    const a = Math.random() * TAU;
    add(Math.cos(a), Math.sin(a), (Math.random() * 2 - 1) * T, EDGE, 0, 0.55 + 0.45 * Math.max(0, Math.sin(a * 90)));
  }
  // A ring of beads just inside the rim.
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * TAU;
    add(0.86 * Math.cos(a), 0.86 * Math.sin(a), -(T + 0.025), BEAD, -1, 1.2);
  }
  return pts;
}

/** A spark of cash coming in, or a coin going out. Lives in the world, not on the coin. */
interface Spark {
  /** Leaving the coin (true) or arriving at it (false). */
  out: boolean;
  /** Cash (blue, the left side) or a coin (green, the right side). */
  cash: boolean;
  t: number;
  dur: number;
  a0: number;
  sweep: number;
  r: number;
  y: number;
  trail: number[];
}

interface Palette {
  bg: string;
  blend: GlobalCompositeOperation;
  /** r, g, b and a resting alpha for each kind of point. */
  kinds: [number, number, number, number][];
  cash: [number, number, number];
  coin: [number, number, number];
  halo: [string, string];
  dust: string;
  tether: string;
}

/* Canvas cannot read CSS variables per pixel, so the two stages are written out here. They follow the
   tokens in styles.css: green is the coin, blue is cash. On the dark stage light adds up and glows;
   on the light one the same points are laid down as ink. */
const DARK: Palette = {
  bg: "#050908",
  blend: "lighter",
  kinds: [
    [38, 140, 104, 0.32],
    [72, 232, 160, 0.8],
    [112, 170, 255, 0.95],
    [150, 250, 205, 0.7],
    [80, 210, 150, 0.6],
    [190, 255, 225, 0.9],
    [170, 245, 210, 0.7],
  ],
  cash: [106, 165, 255],
  coin: [94, 230, 171],
  halo: ["rgba(52,211,153,0.16)", "rgba(52,211,153,0.04)"],
  dust: "150,220,190",
  tether: "120,220,180",
};
const LIGHT: Palette = {
  bg: "#f5f7f6",
  blend: "source-over",
  kinds: [
    [70, 140, 112, 0.3],
    [10, 150, 92, 0.78],
    [40, 100, 215, 0.95],
    [6, 110, 66, 0.72],
    [20, 130, 84, 0.55],
    [6, 110, 66, 0.9],
    [14, 159, 98, 0.6],
  ],
  cash: [47, 111, 219],
  coin: [14, 159, 98],
  halo: ["rgba(14,159,98,0.13)", "rgba(14,159,98,0.03)"],
  dust: "60,120,95",
  tether: "14,120,80",
};

/* ───────────────────────────────────────────────────────────────── live proof */

/**
 * The two numbers that matter, read by this browser straight from the contract: how many coins exist
 * and how much cash the issuer has proven. Shown only when the chain answers, never invented.
 */
function LiveProof() {
  const { config } = usePublicConfig();
  const [figures, setFigures] = useState<{ supply: number; reserves: number } | null>(null);

  useEffect(() => {
    if (!config) return;
    let cancelled = false;
    const read = async () => {
      try {
        const [supply, reserves] = await Promise.all([readSupplyCents(config), readReservesCents(config)]);
        if (!cancelled) setFigures({ supply, reserves });
      } catch {
        /* the chain is unreachable: say nothing rather than something stale */
      }
    };
    void read();
    const timer = window.setInterval(read, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [config]);

  if (!config) return <div className="lfoot">Sandbox · test money only · no coin here has any value</div>;
  return (
    <div className="lfoot">
      <span className="llive" aria-hidden="true" />
      {config.chain.name}
      {figures && (
        <>
          <span className="lsep" aria-hidden="true" />
          <b>
            {amount(figures.supply)} {config.token.symbol}
          </b>{" "}
          in existence
          <span className="lsep" aria-hidden="true" />
          <b>{sgd(figures.reserves)}</b> of cash proven on-chain
          <span className="lsep" aria-hidden="true" />
          read by this browser, not by us
        </>
      )}
    </div>
  );
}

/* ───────────────────────────────────────────────────────────────── the page */

export function LandingPage() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const doorRefs = useRef<(HTMLButtonElement | null)[]>([]);
  /** The door under the pointer or the keyboard focus. The orbit holds still while there is one. */
  const heldDoor = useRef<number | null>(null);
  const diveRef = useRef<() => void>(() => {});
  const timers = useRef<number[]>([]);
  const [leaving, setLeaving] = useState(false);
  const [flash, setFlash] = useState(false);
  const [mode, setMode] = useState<Mode>("issue");
  /** The engine reads the direction from here every frame; the state above is for the words. */
  const modeRef = useRef<Mode>("issue");
  /** Once someone picks a direction, the scene stops turning on its own until this moment. */
  const holdRef = useRef(0);
  const pick = (next: Mode) => {
    modeRef.current = next;
    holdRef.current = performance.now() + 30_000;
    setMode(next);
  };
  const { config } = usePublicConfig();
  const coinName = config?.brand.coinName ?? "VandaCoin";
  const symbol = config?.token.symbol ?? "VSGD";

  useEffect(() => {
    document.title = `${coinName}: a Singapore dollar, on chain`;
  }, [coinName]);

  const enter = (to: string) => {
    if (leaving) return;
    setLeaving(true);
    const go = () => {
      markArrival();
      navigate(to);
    };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setFlash(true);
      timers.current.push(window.setTimeout(go, 350));
      return;
    }
    diveRef.current();
    timers.current.push(window.setTimeout(() => setFlash(true), 900));
    timers.current.push(window.setTimeout(go, 1350));
  };

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((id) => window.clearTimeout(id));
  }, []);

  // Enter anywhere on the page does what the big button does. When a control has the keyboard focus
  // (a door in orbit, the theme switch), Enter stays that control's, as it would anywhere else.
  const enterRef = useRef(enter);
  enterRef.current = enter;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("button, a, input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      enterRef.current("/demo");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const pts = buildCoin();
    const coinCount = pts.length;
    const prev = new Float32Array((coinCount + 460) * 2);
    const sparks: Spark[] = [];
    const ripples: { age: number; cash: boolean }[] = [];
    /** What is left of a coin that came home: a puff of motes, in screen pixels. */
    const motes: { x: number; y: number; vx: number; vy: number; age: number }[] = [];
    const dust = Array.from({ length: 90 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: Math.random() * 1.3 + 0.4,
      a: Math.random() * 0.25 + 0.05,
      vx: (Math.random() - 0.5) * 0.008,
      vy: (Math.random() - 0.5) * 0.006,
      ph: Math.random() * TAU,
    }));

    const st = { diving: false, diveT: 0, t: 0, last: performance.now(), cam: REST_CAM, mx: 0, my: 0, tmx: 0, tmy: 0, heart: 0, next: 0.6, mode: modeRef.current, phase: 0, orbit: 0, spin: 1 };

    diveRef.current = () => {
      if (st.diving) return;
      st.diving = true;
      // A tunnel of light to fly down once the coin has gone past.
      for (let i = 0; i < 460; i++) {
        const a = Math.random() * TAU, r = 0.35 + Math.random() * 1.9;
        pts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r * 0.75, z: Math.random() * 4.4 - 0.6, kind: WARP, face: 0, b: 0.8 + Math.random() * 0.6, tw: 1, ph: 0 });
      }
    };

    let w = 0, h = 0, dpr = 1;
    const stage = canvas.parentElement as HTMLElement;
    const heroEl = stage.querySelector<HTMLElement>(".lhero");
    const headEl = stage.querySelector<HTMLElement>(".lhead");
    const spaceEl = stage.querySelector<HTMLElement>(".lspace");
    const footEl = stage.querySelector<HTMLElement>(".lbottom");
    /** Where the coin sits and how big it is, in pixels. Worked out by fit(), used by every frame. */
    const geo = { cx: 0, cy: 0, SC: 1 };
    /**
     * The words, the coin and the button are one group, centred between the top bar and the footer,
     * so the space left over is shared evenly above and below instead of pooling at one end. The coin
     * is sized first, from the window and from the room the words leave it, and capped so it never
     * crowds them; the page then lays the group out around a gap of exactly that size (.lspace), and
     * the coin is drawn in the gap. The issue/redeem switch sits at the top of the gap.
     * Three breaths keep the parts apart: words to switch, switch to coin, coin to button. They grow
     * with the window's height (more room, more air) within limits, and the coin takes what is left.
     * offsetTop and offsetHeight ignore the entry animations' transforms, so they are the settled layout.
     */
    const modeEl = stage.querySelector<HTMLElement>(".lmode");
    const breath = (share: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, h * share)));
    const fit = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const pad = heroEl ? getComputedStyle(heroEl) : null;
      const padTop = pad ? parseFloat(pad.paddingTop) : 64;
      const padBottom = pad ? parseFloat(pad.paddingBottom) : 52;
      const words = (headEl?.offsetHeight ?? 160) + (footEl?.offsetHeight ?? 60);
      const switchH = modeEl?.offsetHeight || 32;
      const aboveSwitch = breath(0.026, 12, 34); // the words, then the switch
      const underSwitch = breath(0.03, 16, 38); // the switch, then the coin
      const BUTTON_ROOM = breath(0.042, 20, 48); // the coin, then the button
      const SWITCH_ROOM = aboveSwitch + switchH + underSwitch;
      stage.style.setProperty("--switch-drop", `${switchH + underSwitch}px`);
      const room = h - padTop - padBottom - words - SWITCH_ROOM - BUTTON_ROOM;
      // 1.05: the near edge of a tilted coin is drawn a little larger than its radius.
      const r = Math.max(56, Math.min(w * (w < 700 ? 0.32 : 0.24), h * 0.185, 210, room / 2 / 1.05));
      stage.style.setProperty("--coin-space", `${Math.round(SWITCH_ROOM + 2 * r * 1.05 + BUTTON_ROOM)}px`);
      // Reading offsetTop after the change lays the page out again, so this is where the gap now is.
      const gapTop = spaceEl ? spaceEl.offsetTop : (h - words) / 2;
      geo.cx = w / 2;
      geo.cy = gapTop + SWITCH_ROOM + r * 1.05;
      geo.SC = r / (PERSP / REST_CAM);
      // The words on the stage place themselves against the coin (landing.css), so they are told
      // where it really is.
      stage.style.setProperty("--coin-cy", `${geo.cy.toFixed(1)}px`);
      stage.style.setProperty("--coin-r", `${r.toFixed(1)}px`);
    };
    const resize = fit;
    resize();
    // The band moves when the words wrap differently or the web font arrives, not only on resize.
    const watcher = new ResizeObserver(fit);
    if (headEl) watcher.observe(headEl);
    if (footEl) watcher.observe(footEl);
    void document.fonts?.ready.then(fit);
    const onMouse = (e: MouseEvent) => {
      st.tmx = e.clientX / Math.max(w, 1) - 0.5;
      st.tmy = e.clientY / Math.max(h, 1) - 0.5;
    };
    window.addEventListener("resize", resize);
    window.addEventListener("mousemove", onMouse);

    const launch = (out: boolean, cash: boolean) => {
      // Cash belongs to the left and coins to the right, whichever way they are travelling: the same
      // sides the issuance line uses.
      const centre = cash ? Math.PI : 0;
      sparks.push({
        out,
        cash,
        t: 0,
        dur: 2.5 + Math.random() * 1.1,
        a0: centre + (Math.random() - 0.5) * 1.5,
        sweep: (Math.random() < 0.5 ? -1 : 1) * (0.8 + Math.random() * 0.8),
        r: 2.7 + Math.random() * 0.9,
        y: (Math.random() - 0.5) * 1.7,
        trail: [],
      });
    };

    let raf = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min((now - st.last) / 1000, 0.05);
      st.last = now;
      st.t += dt;
      st.mx += (st.tmx - st.mx) * Math.min(1, dt * 3);
      st.my += (st.tmy - st.my) * Math.min(1, dt * 3);
      st.heart = Math.max(0, st.heart - dt * 1.8);

      // The turn: on its own every few seconds, or at once when someone picks a direction.
      if (!reduced && !st.diving && now > holdRef.current) {
        st.phase += dt;
        if (st.phase > PHASE_SECONDS) {
          modeRef.current = st.mode === "issue" ? "redeem" : "issue";
          setMode(modeRef.current);
        }
      }
      if (modeRef.current !== st.mode) {
        st.mode = modeRef.current;
        st.phase = 0;
        st.next = 1.1; // a breath with nothing new setting off, so the two flows barely overlap
      }

      let settle = 1; // 1 while floating, 0 once square to the camera for the dive
      if (st.diving) {
        st.diveT += dt;
        const u = Math.min(st.diveT / 1.1, 1);
        settle = 1 - u;
        st.cam -= dt * (0.4 + 15 * u * u * u);
      }

      const pal = document.documentElement.dataset.theme === "light" ? LIGHT : DARK;
      const glow = pal.blend === "lighter";

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, w, h);

      const { cx, cy, SC } = geo;

      const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, SC * 2.1);
      halo.addColorStop(0, pal.halo[0]);
      halo.addColorStop(0.55, pal.halo[1]);
      halo.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = halo;
      ctx.fillRect(0, 0, w, h);

      ctx.globalCompositeOperation = pal.blend;

      for (const d of dust) {
        d.x = (d.x + d.vx * dt + 1) % 1;
        d.y = (d.y + d.vy * dt + 1) % 1;
        ctx.fillStyle = `rgba(${pal.dust},${(d.a * (0.6 + 0.4 * Math.sin(st.t * 0.8 + d.ph))).toFixed(3)})`;
        ctx.fillRect(d.x * w, d.y * h, d.r, d.r);
      }

      // The float: a slow wobble that never shows the back, steered a little by the mouse.
      const speed = reduced ? 0.25 : 1;
      const yaw = (Math.sin(st.t * 0.42 * speed) * 0.55 + st.mx * 0.5) * settle;
      const tilt = (0.16 + Math.sin(st.t * 0.31 * speed + 1) * 0.1 + st.my * 0.3) * settle;
      const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
      const ctilt = Math.cos(tilt), stilt = Math.sin(tilt);
      const facing = cyaw * ctilt; // +1 when the front face looks straight at the camera
      const band = -yaw * 2.4 + 0.25 * Math.sin(st.t * 0.7); // where the highlight sits on the metal

      const project = (x: number, y: number, z: number, onCoin: boolean): [number, number, number] => {
        let xr = x, yr = y, zr = z;
        if (onCoin) {
          xr = x * cyaw + z * syaw;
          const z1 = z * cyaw - x * syaw;
          yr = y * ctilt - z1 * stilt;
          zr = y * stilt + z1 * ctilt;
        }
        const d = zr + st.cam;
        if (d < 0.13) return [0, 0, 0];
        const s = PERSP / d;
        return [cx + xr * s * SC, cy - yr * s * SC, s];
      };

      // The coin.
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const [px, py, s] = project(p.x, p.y, p.z, p.kind !== WARP);
        if (s === 0) {
          prev[i * 2] = 0;
          prev[i * 2 + 1] = 0;
          continue;
        }
        const k = pal.kinds[p.kind];
        // A face turned away is almost dark; one seen at an angle is dimmer than one seen square on.
        const seen = p.face === 0 ? 1 : p.face * facing < 0 ? 0.55 + 0.45 * Math.abs(facing) : 0.08;
        const u = p.x * 0.82 + p.y * 0.57;
        const glint = p.kind === WARP || p.kind === HEART ? 0 : Math.exp(-((u - band) * (u - band)) / 0.07);
        const pulse = p.kind === HEART ? 1 + st.heart * 0.5 : 1;
        const twinkle = 0.78 + 0.22 * Math.sin(st.t * p.tw * 2 + p.ph);
        const a = Math.min(1, k[3] * p.b * seen * twinkle * pulse * (1 + 0.9 * glint) * Math.min(1, (s - 0.2) * 3));
        if (a < 0.012) continue;
        const size = Math.max(0.6, (0.5 + s * 1.15) * (p.kind === BEAD || p.kind === HEART ? 1.35 : 1) * (1 + 0.45 * glint));
        // The highlight pulls the metal towards white on the dark stage.
        const lift = glow ? glint * 0.38 : 0;
        const r = Math.round(k[0] + (255 - k[0]) * lift), g = Math.round(k[1] + (255 - k[1]) * lift), b = Math.round(k[2] + (255 - k[2]) * lift);
        ctx.fillStyle = `rgba(${r},${g},${b},${a.toFixed(3)})`;
        if (st.diving && prev[i * 2] !== 0) {
          ctx.strokeStyle = ctx.fillStyle;
          ctx.lineWidth = size;
          ctx.beginPath();
          ctx.moveTo(prev[i * 2], prev[i * 2 + 1]);
          ctx.lineTo(px, py);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(px, py, size, 0, TAU);
        ctx.fill();
        prev[i * 2] = px;
        prev[i * 2 + 1] = py;
      }

      // Ripples across the face: green for a coin being made, blue for cash being let go.
      for (let i = ripples.length - 1; i >= 0; i--) {
        ripples[i].age += dt * 0.9;
        const age = ripples[i].age;
        if (age >= 1 || st.diving) {
          ripples.splice(i, 1);
          continue;
        }
        const radius = 0.13 + age * 0.8;
        ctx.strokeStyle = `rgba(${(ripples[i].cash ? pal.cash : pal.coin).join(",")},${(0.5 * (1 - age) * Math.max(0, facing)).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        for (let seg = 0; seg <= 64; seg++) {
          const a = (seg / 64) * TAU;
          const [px, py, s] = project(radius * Math.cos(a), radius * Math.sin(a), -(T + 0.06), true);
          if (s === 0) continue;
          if (seg === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      // A coin that came home, destroyed: its motes scatter from the heart and go out.
      for (let i = motes.length - 1; i >= 0; i--) {
        const m = motes[i];
        m.age += dt * 1.5;
        if (m.age >= 1 || st.diving) {
          motes.splice(i, 1);
          continue;
        }
        m.x += m.vx * dt;
        m.y += m.vy * dt;
        ctx.fillStyle = `rgba(${pal.coin.join(",")},${(0.9 * (1 - m.age)).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(m.x, m.y, 2.2 * (1 - m.age * 0.6), 0, TAU);
        ctx.fill();
      }

      // One in, one out. Issuing sends cash in; redeeming sends a coin home.
      if (!st.diving && !reduced) {
        st.next -= dt;
        if (st.next <= 0 && sparks.length < 26) {
          launch(false, st.mode === "issue");
          st.next = 0.28 + Math.random() * 0.5;
        }
      }
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.t += dt / sp.dur;
        if (sp.t >= 1) {
          if (!sp.out && !st.diving) {
            st.heart = 1;
            if (sp.cash) {
              // A dollar landed: a coin is made and leaves.
              ripples.push({ age: 0, cash: false });
              launch(true, false);
            } else {
              // A coin came home: it is destroyed here, and its dollar is let go.
              const [hx, hy, hs] = project(0, 0, -(T + 0.06), true);
              if (hs !== 0) {
                for (let n = 0; n < 14; n++) {
                  const a = Math.random() * TAU, v = 40 + Math.random() * 90;
                  motes.push({ x: hx, y: hy, vx: Math.cos(a) * v, vy: Math.sin(a) * v, age: 0 });
                }
              }
              ripples.push({ age: 0, cash: true });
              launch(true, true);
            }
          }
          sparks.splice(i, 1);
          continue;
        }
        // Eased 0→1. An arrival falls inward and lands; a departure starts at the heart and leaves.
        const e = sp.t * sp.t * (3 - 2 * sp.t);
        const along = sp.out ? e : 1 - e;
        const radius = sp.r * Math.pow(along, 1.2);
        const angle = sp.a0 + sp.sweep * (1 - along);
        const [px, py, s] = project(radius * Math.cos(angle), sp.y * along * along, radius * Math.sin(angle) * 0.9, false);
        if (s === 0) continue;
        const fade = sp.out ? Math.min(1, sp.t * 6) * (1 - e * e) : Math.min(1, sp.t * 5);
        const c = sp.cash ? pal.cash : pal.coin;
        sp.trail.push(px, py);
        if (sp.trail.length > 28) sp.trail.splice(0, 2);
        for (let k = 2; k < sp.trail.length; k += 2) {
          ctx.strokeStyle = `rgba(${c.join(",")},${(fade * 0.5 * (k / sp.trail.length)).toFixed(3)})`;
          ctx.lineWidth = 0.6 + 1.6 * (k / sp.trail.length);
          ctx.beginPath();
          ctx.moveTo(sp.trail[k - 2], sp.trail[k - 1]);
          ctx.lineTo(sp.trail[k], sp.trail[k + 1]);
          ctx.stroke();
        }
        const head = ctx.createRadialGradient(px, py, 0, px, py, 9);
        head.addColorStop(0, glow ? `rgba(240,255,250,${(0.95 * fade).toFixed(3)})` : `rgba(${c.join(",")},${(0.95 * fade).toFixed(3)})`);
        head.addColorStop(0.4, `rgba(${c.join(",")},${(0.55 * fade).toFixed(3)})`);
        head.addColorStop(1, `rgba(${c.join(",")},0)`);
        ctx.fillStyle = head;
        ctx.beginPath();
        ctx.arc(px, py, 9, 0, TAU);
        ctx.fill();
      }

      // The doors: real buttons, placed by the engine on a ring round the coin. While one is pointed at
      // the ring eases to a stop, so the door stays under the pointer; it eases back into motion after.
      st.spin += ((heldDoor.current === null ? 1 : 0) - st.spin) * Math.min(1, dt * 9);
      st.orbit += dt * (reduced ? 0.04 : 0.12) * st.spin;
      for (let i = 0; i < doorRefs.current.length; i++) {
        const el = doorRefs.current[i];
        if (!el) continue;
        const a = st.orbit + (i * TAU) / DOORS.length + 0.6;
        // A wide, shallow, tilted ring: wide so a door passes beside the coin rather than over it,
        // shallow so its size barely changes, tilted so the near side dips under the emblem.
        // The ring is no wider than the screen allows, so a door never slides off the edge of a phone,
        // and no wider than 2 coin-widths, which leaves room outside it for the two labels (landing.css).
        const reach = Math.max(0.95, Math.min(2.0, (w * 0.5 - 92) / (0.7 * SC)));
        const [px, py, s] = project(Math.cos(a) * reach, 0.62 * Math.sin(a), Math.sin(a) * 0.85, false);
        if (s === 0 || st.diving) {
          el.style.opacity = "0";
          continue;
        }
        const front = Math.sin(a) < 0;
        // The door being pointed at comes forward, whole and on top, wherever it is on the ring.
        const held = heldDoor.current === i;
        el.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) translate(-50%,-50%) scale(${(held ? 1.06 : 0.78 + s * 0.3).toFixed(3)})`;
        el.style.opacity = front || held ? "1" : "0.72"; // behind the coin: dimmer, still readable
        el.style.zIndex = held ? "9" : front ? "6" : "2";
        ctx.strokeStyle = `rgba(${pal.tether},${front ? 0.16 : 0.06})`;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(cx, cy);
        ctx.stroke();
      }
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      watcher.disconnect();
      window.removeEventListener("resize", resize);
      window.removeEventListener("mousemove", onMouse);
    };
  }, []);

  return (
    <div className={`landing${leaving ? " leaving" : ""}`}>
      <canvas ref={canvasRef} className="lcanvas" aria-hidden="true" />

      <header className="ltop">
        <span className="lmark">
          <Orchid size={26} />
          {coinName}
        </span>
        <ThemeSwitch iconSize={19} />
      </header>

      {DOORS.map((door, i) => (
        <button
          key={door.to}
          type="button"
          ref={(el) => {
            doorRefs.current[i] = el;
          }}
          className="ldoor"
          onClick={() => enter(door.to)}
          onPointerEnter={() => (heldDoor.current = i)}
          onPointerLeave={() => heldDoor.current === i && (heldDoor.current = null)}
          onFocus={() => (heldDoor.current = i)}
          onBlur={() => heldDoor.current === i && (heldDoor.current = null)}
        >
          <span className="ldoor-icon">
            <Icon name={door.icon} size={16} />
          </span>
          <span className="ldoor-label">{door.label}</span>
          <span className="ldoor-blurb">{door.blurb}</span>
        </button>
      ))}

      <span className="lside lside-in" aria-hidden="true">
        <span className="lside-text">
          <b>S$</b>
          {mode === "issue" ? "cash in" : "cash out"}
        </span>
        <span className={`lflow${mode === "redeem" ? " rev" : ""}`}>
          <i />
          <i />
          <i />
        </span>
      </span>
      <span className="lside lside-out" aria-hidden="true">
        <span className={`lflow${mode === "redeem" ? " rev" : ""}`}>
          <i />
          <i />
          <i />
        </span>
        <span className="lside-text">
          <b>{symbol}</b>
          {mode === "issue" ? "coins out" : "coins in"}
        </span>
      </span>

      <div className="lmode" role="group" aria-label="Which way the scene is playing">
        <button type="button" aria-pressed={mode === "issue"} onClick={() => pick("issue")}>
          <b>Issue</b>
          S$ <Icon name="arrow" size={12} /> {symbol}
        </button>
        <button type="button" aria-pressed={mode === "redeem"} onClick={() => pick("redeem")}>
          <b>Redeem</b>
          {symbol} <Icon name="arrow" size={12} /> S$
        </button>
      </div>

      <div className="lhero">
        <div className="lhead">
          <p className="lkicker">A Singapore dollar · on chain</p>
          <h1 className="ltitle" aria-label="One dollar in, one coin out. One coin in, one dollar out.">
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={mode}
                className="ltitle-line"
                aria-hidden="true"
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.32, ease: "easeOut" }}
              >
                {mode === "issue" ? (
                  <>
                    One dollar in. <span className="lgrad">One coin out.</span>
                  </>
                ) : (
                  <>
                    One coin in. <span className="lgrad cash">One dollar out.</span>
                  </>
                )}
              </motion.span>
            </AnimatePresence>
          </h1>
          {/* Two sentences, one to a line: what it is, then where the name comes from. */}
          <p className="lsub">
            <span>{coinName} is a working stablecoin issuer you can run end to end.</span>
            <span>
              Its name comes from Vanda Miss Joaquim, Singapore's national flower: the orchid in its logo.
            </span>
          </p>
        </div>
        <div className="lspace" aria-hidden="true" />
        <div className="lbottom">
          <button type="button" className="lenter" onClick={() => enter("/demo")}>
            Enter the demo
            <Icon name="arrow" size={18} />
          </button>
          <p className="lhint">
            press <kbd>Enter</kbd>, or step through anything in orbit
          </p>
        </div>
      </div>

      <LiveProof />
      <div className={`lflash${flash ? " on" : ""}`} aria-hidden="true" />
    </div>
  );
}
