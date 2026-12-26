import { memo } from "react";
import { sections, type Request } from "./panel";

function inline(line: string) {
  return line
    .split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/g)
    .map((s, i) =>
      i % 2 === 0 ? (
        s
      ) : s.startsWith("*") ? (
        <strong key={i}>{s.slice(2, -2)}</strong>
      ) : (
        <code key={i}>{s.slice(1, -1)}</code>
      ),
    );
}

// Small lexical highlighter. React escapes every token. No HTML, remote
// grammars, inline styles or executable Markdown.
function highlight(code: string, language: string) {
  const python = /^(py|python|bash|sh|shell|ruby|yaml)$/i.test(language);
  const tokens = python
    ? /(#.*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g
    : /(\/\/.*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\\n])*\x60|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;
  return code.split(tokens).map((token, i) => {
    if (i % 2 === 0) return token;
    const kind = /^(#|\/\/)/.test(token)
      ? "comment"
      : /^['"\x60]/.test(token)
        ? "string"
        : /^(?:\d|true$|false$|null$|undefined$|None$|True$|False$)/.test(token)
          ? "number"
          : /^(?:def|fn|let|var|const|function|async|await|for|in|of|if|else|elif|while|return|class|extends|interface|type|enum|from|import|export|default|try|except|catch|throw|new|public|private|static|void|int|string|number|boolean|print|console|yield|match|break|case|switch|package|struct|impl|use|SELECT|FROM|WHERE)$/.test(
                token,
              )
            ? "keyword"
            : undefined;
    return kind ? (
      <span key={i} className={kind}>
        {token}
      </span>
    ) : (
      token
    );
  });
}
export const Markdown = memo(function Markdown({
  text,
  revision,
  turn,
  enabled,
  post,
}: {
  text: string;
  revision: string;
  turn: number;
  enabled: boolean;
  post: (action: Request) => void;
}) {
  return (
    <>
      {sections(text).map(({ body, language, closed }, block) => {
        if (language) {
          return (
            <section className="snippet" key={block}>
              <div>
                <small>{language}</small>
                {closed && enabled && !!body.trim() && (
                  <>
                    <button
                      onClick={() =>
                        post({ type: "copy", revision, turn, block })
                      }
                    >
                      Copy
                    </button>
                    <button
                      title="Review a replacement for the current editor selection"
                      onClick={() =>
                        post({ type: "apply", revision, turn, block })
                      }
                    >
                      Apply…
                    </button>
                  </>
                )}
              </div>
              <pre tabIndex={0} aria-label={language + " code"}>
                <code>{highlight(body, language)}</code>
              </pre>
            </section>
          );
        }
        return body.split("\n").map((line, j) => {
          const key = block + "-" + j;
          if (/^#{1,6} /.test(line))
            return <h3 key={key}>{inline(line.replace(/^#+ /, ""))}</h3>;
          if (/^[-*] /.test(line))
            return <div key={key}>• {inline(line.slice(2))}</div>;
          return line ? (
            <div className="line" key={key}>
              {inline(line)}
            </div>
          ) : (
            <div className="gap" key={key} />
          );
        });
      })}
    </>
  );
});
