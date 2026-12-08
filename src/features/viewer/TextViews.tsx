import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { TextContent } from "../../generated/entity/TextContent";
import { useFileVersion } from "../../viewmodel/useTreeVM";
import { readText, useViewerVM, writeText, type ViewerTab } from "../../viewmodel/useViewerVM";
import type { CodeEditorHandle } from "./CodeEditor";
import { eolOf, indentUnitOf, normalizeEol, symbolAtSelection } from "./editing";
import { highlight } from "./highlighter";
import { Markdown } from "./Markdown";

/** 이보다 큰 파일은 구문 강조 없이 보여 준다. */
const HIGHLIGHT_LIMIT = 400 * 1024;
/** theme.css 의 `12px/1.5` 와 `padding: 8px 0`. 스크롤 위치를 줄 번호로 바꿀 때 쓴다. */
const LINE_HEIGHT = 18;
const CODE_PADDING = 16;

/** 이 파일이 바뀌면 다시 읽는다. `frozen` 이면 (저장 안 한 편집 중) 바깥 변경을 무시한다. */
function useText(path: string, frozen = false, reload = 0) {
  const version = useFileVersion(path);
  const [content, setContent] = useState<TextContent | null>(null);
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  useEffect(() => {
    if (frozenRef.current) return;
    let alive = true;
    // 내용이 같으면 이전 객체를 그대로 둬 다시 그리지 않는다 (스크롤·렌더 상태 유지).
    readText(path).then(
      (c) =>
        alive &&
        c &&
        setContent((prev) =>
          prev && prev.text === c.text && prev.truncated === c.truncated && prev.binary === c.binary ? prev : c,
        ),
    );
    return () => {
      alive = false;
    };
  }, [path, version, reload]);
  return [content, setContent] as const;
}

function Notice({ content, editing }: { content: TextContent; editing?: boolean }) {
  if (!content.truncated) return null;
  return (
    <div className="hint" style={{ padding: "4px 14px" }}>
      {editing ? "파일이 커서 앞부분만 읽었으므로 편집할 수 없습니다." : "파일이 커서 앞부분만 표시합니다."}
    </div>
  );
}

/** 구문 강조 HTML 또는 평문 pre. 두 경우 모두 줄마다 `.line` 이 있어 줄 찾기·F12 가 같은 DOM 을 본다. */
function Highlighted({ text, html }: { text: string; html: string | null }) {
  if (html) {
    // shiki 가 코드 내용을 이스케이프한 HTML 을 만든다.
    return <div dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return (
    <pre className="plain">
      {text.split("\n").map((line, i) => (
        <Fragment key={i}>
          <span className="line">{line}</span>
          {"\n"}
        </Fragment>
      ))}
    </pre>
  );
}

const CodeEditor = lazy(() => import("./CodeEditor"));

/** 긴 줄을 접어서 편집하는 파일. 글을 쓰는 형식은 가로 스크롤이 불편하다. */
const wrapsLines = (path: string) => /\.(md|markdown|txt)$/i.test(path);

export function SourceView({ tab }: { tab: ViewerTab }) {
  const { path, line, reveal, editing = false, saveNonce = 0 } = tab;
  const { setDirty, goToDefinition } = useViewerVM();
  const code = useRef<HTMLDivElement>(null);
  const editor = useRef<CodeEditorHandle>(null);

  const [reload, setReload] = useState(0);
  const [content, setContent] = useText(path, editing && tab.dirty, reload);
  // 편집기에 넘기는 디스크 내용 (줄 끝 LF). 편집 중인 글은 편집기가 갖고 있다.
  const disk = useMemo(() => (content && !content.binary ? normalizeEol(content.text) : ""), [content]);
  const indent = useMemo(() => indentUnitOf(disk), [disk]);
  const editable = !!content && !content.binary && !content.truncated;
  const inEditor = editing && editable;
  const onDirty = useCallback((dirty: boolean) => setDirty(tab.key, dirty), [tab.key, setDirty]);

  // 화면 맨 위 줄. 읽기 모드와 편집기가 서로 넘겨받아 편집을 켜고 꺼도 보던 자리가 유지된다.
  const topLine = useRef(1);
  useEffect(() => {
    const body = code.current?.closest(".vbody");
    if (!body || inEditor) return;
    const onScroll = () => {
      topLine.current = Math.floor(Math.max(body.scrollTop - CODE_PADDING / 2, 0) / LINE_HEIGHT) + 1;
    };
    body.addEventListener("scroll", onScroll, { passive: true });
    return () => body.removeEventListener("scroll", onScroll);
  }, [inEditor, content]);

  // 편집을 끝내면 (버린 변경이 있을 수 있으므로) 디스크 내용으로 되돌리고 보던 줄로 간다.
  const wasEditing = useRef(editing);
  useLayoutEffect(() => {
    if (wasEditing.current && !editing) {
      setReload((n) => n + 1);
      const body = code.current?.closest(".vbody");
      if (body) body.scrollTop = (topLine.current - 1) * LINE_HEIGHT;
    }
    wasEditing.current = editing;
  }, [editing]);

  // 읽기 모드의 구문 강조. 편집 중에는 편집기가 직접 칠한다.
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    if (inEditor) return;
    if (!content || content.binary || content.text.length > HIGHLIGHT_LIMIT) {
      setHtml(null);
      return;
    }
    let alive = true;
    highlight(content.text, path).then((h) => alive && setHtml(h));
    return () => {
      alive = false;
    };
  }, [content, path, inEditor]);

  // 링크로 연 줄을 가운데로 가져오고 강조한다. 구문 강조가 끝나 DOM 이 바뀌면 다시 맞춘다. (편집 중에는 편집기가 한다.)
  useEffect(() => {
    const root = code.current;
    if (!root || !line || inEditor) return;
    root.querySelectorAll(".line.target").forEach((el) => el.classList.remove("target"));
    const target = root.querySelectorAll(".line")[line - 1];
    target?.classList.add("target");
    target?.scrollIntoView({ block: "center" });
  }, [content, html, line, reveal, inEditor]);

  const save = useCallback(async () => {
    const text = editor.current?.text();
    if (!content || !editable || text === undefined) return;
    const eol = eolOf(content.text);
    const out = eol === "\n" ? text : text.replace(/\n/g, eol);
    if ((await writeText(path, out)) !== undefined) setContent({ ...content, text: out });
  }, [content, editable, path, setContent]);

  // 머리글의 저장 버튼.
  const savedNonce = useRef(saveNonce);
  useEffect(() => {
    if (saveNonce !== savedNonce.current) {
      savedNonce.current = saveNonce;
      void save();
    }
  }, [saveNonce, save]);

  // F12: 커서(편집 중) 또는 마지막으로 클릭한 곳(읽기 모드)의 식별자.
  const jump = useCallback(() => {
    const root = code.current;
    if (!root) return false;
    const symbol = editor.current?.hasFocus() ? editor.current.symbol() : symbolAtSelection(root);
    if (!symbol) return false;
    void goToDefinition(path, symbol.name, symbol.line);
    return true;
  }, [path, goToDefinition]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F12" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (jump()) e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [jump]);

  const onClick = (e: MouseEvent) => {
    if ((e.ctrlKey || e.metaKey) && jump()) e.preventDefault();
  };

  if (!content) return <div className="empty">불러오는 중…</div>;
  if (content.binary) return <div className="empty">텍스트로 볼 수 없는 파일입니다.</div>;
  return (
    <div className={`code ${inEditor ? "editing" : ""}`} ref={code} onClick={onClick}>
      <Notice content={content} editing={editing} />
      {inEditor ? (
        <Suspense fallback={null}>
          <CodeEditor
            ref={editor}
            path={path}
            value={disk}
            indent={indent}
            wrap={wrapsLines(path)}
            line={line}
            reveal={reveal}
            topLine={topLine}
            onDirty={onDirty}
            onSave={() => void save()}
          />
        </Suspense>
      ) : (
        <Highlighted text={content.text} html={html} />
      )}
    </div>
  );
}

export function MarkdownView({ path }: { path: string }) {
  const [content] = useText(path);
  if (!content) return <div className="empty">불러오는 중…</div>;
  return (
    <div className="md padded">
      <Notice content={content} />
      <Markdown text={content.text} baseDir={path.replace(/[\\/][^\\/]*$/, "")} />
    </div>
  );
}
