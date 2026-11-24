import { forwardRef, useImperativeHandle, useRef, type ReactNode } from "react";
import { Icon, type GlyphName } from "./Glyphs";
import { CopyButton } from "./ui";

/*
 * Code with colours and line numbers, for the partner portal's samples. A small left-to-right scanner per
 * line is enough for shell and JavaScript as written here; no highlighter dependency. Copying is done
 * from the plain string elsewhere, and line numbers are drawn by CSS so a selection never picks them up.
 */

export type Lang = "shell" | "js";

const JS_WORDS = new Set([
  "import", "from", "export", "const", "let", "await", "async", "function", "return", "if", "else", "new",
  "true", "false", "null", "undefined",
]);
const SH_WORDS = new Set(["curl", "export", "jq", "tee", "uuidgen"]);

type Tok = { text: string; cls?: string };

/** Splits one line into coloured pieces. Strings first, so a "//" or "#" inside a string stays a string. */
function scan(line: string, lang: Lang): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let plain = "";
  const flush = () => {
    if (plain) out.push({ text: plain });
    plain = "";
  };
  const push = (text: string, cls: string) => {
    flush();
    out.push({ text, cls });
    i += text.length;
  };
  while (i < line.length) {
    const rest = line.slice(i);
    const prev = i === 0 ? " " : line[i - 1];
    let m: RegExpExecArray | null;
    if (lang === "js" && rest.startsWith("//")) {
      push(rest, "tk-c");
      continue;
    }
    if (lang === "shell" && rest.startsWith("#") && /\s/.test(prev)) {
      push(rest, "tk-c");
      continue;
    }
    if ((m = /^"(?:[^"\\]|\\.)*"?|^'(?:[^'\\]|\\.)*'?|^`(?:[^`\\]|\\.)*`?/.exec(rest))) {
      push(m[0], "tk-s");
      continue;
    }
    if (lang === "shell" && (m = /^\$\(|^\$[A-Za-z_][A-Za-z0-9_]*/.exec(rest))) {
      push(m[0], "tk-v");
      continue;
    }
    if (lang === "shell" && /\s/.test(prev) && (m = /^--?[A-Za-z][\w-]*/.exec(rest))) {
      push(m[0], "tk-f");
      continue;
    }
    if (!/[\w$]/.test(prev) && (m = /^\d[\d_]*n?\b/.exec(rest))) {
      push(m[0], "tk-n");
      continue;
    }
    if (!/[\w$.]/.test(prev) && (m = /^[A-Za-z_][\w]*/.exec(rest))) {
      const word = m[0];
      const isWord = lang === "js" ? JS_WORDS.has(word) : SH_WORDS.has(word);
      if (isWord) push(word, "tk-k");
      else if (lang === "js" && /^[A-Z][A-Z0-9_]+$/.test(word)) push(word, "tk-v");
      else {
        plain += word;
        i += word.length;
      }
      continue;
    }
    plain += line[i];
    i += 1;
  }
  flush();
  return out;
}

/** Saves `text` as a file called `name`, from the browser. */
export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * The bar above a sample: its file name and language, then any extra tools, Download when it is a file
 * to keep, and Copy. `code` is what Copy and Download take, which may differ from what is on screen.
 */
export function CodeHead({
  file,
  lang,
  icon,
  code,
  canDownload = false,
  tools,
}: {
  file: string;
  lang: Lang;
  icon: GlyphName;
  code: string;
  canDownload?: boolean;
  tools?: ReactNode;
}) {
  return (
    <>
      <span className="cv-file">
        <Icon name={icon} size={14} />
        {file}
        <span className="cv-lang">{lang === "shell" ? "bash" : "Node.js"}</span>
      </span>
      <span className="cv-tools">
        {tools}
        {canDownload && (
          <button type="button" className="btn ghost tiny" onClick={() => download(file, code)}>
            <Icon name="arrow" size={13} />
            Download
          </button>
        )}
        <CopyButton text={code} what={file} />
      </span>
    </>
  );
}

export interface CodeViewHandle {
  /** Scrolls to the first line containing `needle` and flashes it. */
  jumpTo: (needle: string) => void;
}

export const CodeView = forwardRef<CodeViewHandle, { code: string; lang: Lang; label: string; head?: ReactNode }>(
  function CodeView({ code, lang, label, head }, ref) {
    const pre = useRef<HTMLPreElement>(null);
    const lines = code.replace(/\n$/, "").split("\n");

    useImperativeHandle(ref, () => ({
      jumpTo(needle) {
        const box = pre.current;
        if (!box) return;
        const at = lines.findIndex((l) => l.trimStart().startsWith(needle));
        const row = box.querySelectorAll<HTMLElement>(".cv-line")[at];
        if (!row) return;
        box.scrollTo({ top: Math.max(0, row.offsetTop - 12), behavior: "smooth" });
        row.classList.remove("flash");
        void row.offsetWidth; // restart the animation
        row.classList.add("flash");
      },
    }));

    return (
      <figure className="cv">
        {head && <figcaption className="cv-head">{head}</figcaption>}
        <pre ref={pre} tabIndex={0} aria-label={label}>
          <code>
            {lines.map((line, n) => (
              <span key={n} className="cv-line">
                {line === "" ? "\n" : scan(line, lang).map((t, k) => (t.cls ? <span key={k} className={t.cls}>{t.text}</span> : t.text))}
                {line !== "" && "\n"}
              </span>
            ))}
          </code>
        </pre>
      </figure>
    );
  },
);
