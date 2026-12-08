import { forwardRef, useEffect, useImperativeHandle, useRef, type MutableRefObject } from "react";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, LanguageDescription, bracketMatching, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Text, Transaction, type Extension } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { identifierAt, isIdentifier, type Symbol } from "./editing";

export type CodeEditorHandle = {
  /** 지금 문서. 줄 끝은 LF. */
  text: () => string;
  /** 커서(또는 선택)에 걸친 식별자. F12 가 쓴다. */
  symbol: () => Symbol | null;
  hasFocus: () => boolean;
};

type Props = {
  path: string;
  /** 디스크 내용 (줄 끝 LF). 바뀌면 문서를 이걸로 맞추고, 문서가 이것과 다르면 dirty 다. */
  value: string;
  indent: string;
  /** 긴 줄을 화면 폭에서 접는다 (Markdown·평문). */
  wrap: boolean;
  /** 링크로 연 줄 (1부터). reveal 이 바뀔 때마다 그 줄로 간다. */
  line?: number;
  reveal?: number;
  /** 화면 맨 위 줄 (1부터). 읽기 모드와 서로 넘겨받아 편집을 켜고 꺼도 보던 자리가 유지된다. */
  topLine: MutableRefObject<number>;
  onDirty: (dirty: boolean) => void;
  onSave: () => void;
};

/** shiki 의 dark-plus 와 비슷한 색. 읽기 모드에서 편집으로 넘어가도 눈에 덜 거슬린다. */
const colors = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.bool, t.null, t.atom, t.tagName], color: "#569cd6" },
  { tag: [t.controlKeyword, t.moduleKeyword], color: "#c586c0" },
  { tag: [t.string, t.special(t.string), t.inserted], color: "#ce9178" },
  { tag: [t.regexp, t.escape], color: "#d16969" },
  { tag: [t.comment, t.quote], color: "#6a9955" },
  { tag: [t.number, t.unit], color: "#b5cea8" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "#dcdcaa" },
  { tag: [t.typeName, t.className, t.namespace], color: "#4ec9b0" },
  { tag: [t.variableName, t.propertyName, t.attributeName, t.labelName], color: "#9cdcfe" },
  { tag: [t.meta, t.processingInstruction, t.contentSeparator], color: "#808080" },
  { tag: t.heading, color: "#569cd6", fontWeight: "bold" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "#4e8cff" },
  { tag: t.monospace, color: "#ce9178" },
  { tag: t.deleted, color: "#f14c4c" },
  { tag: t.invalid, color: "#f48771" },
]);

const theme = EditorView.theme(
  {
    "&": { height: "100%", color: "var(--fg)", backgroundColor: "transparent", fontSize: "12px" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.5", overflow: "auto" },
    ".cm-content": { padding: "8px 0", caretColor: "var(--fg)" },
    ".cm-line": { padding: "0 8px 0 0" },
    ".cm-gutters": { backgroundColor: "transparent", color: "#6e6e6e", border: "none" },
    ".cm-lineNumbers .cm-gutterElement": { minWidth: "3.5em", padding: "0 1em 0 0" },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, .04)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--fg)" },
    ".cm-cursor": { borderLeftColor: "var(--fg)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "var(--sel)",
    },
    ".cm-selectionMatch": { backgroundColor: "rgba(255, 255, 255, .1)" },
    ".cm-searchMatch": { backgroundColor: "rgba(229, 192, 123, .35)" },
    ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "#e5c07b", color: "#111" },
    ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "rgba(255, 255, 255, .12)", outline: "none" },
    ".cm-panels": { backgroundColor: "#252526", color: "var(--fg)", fontSize: "12px" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--line)" },
    ".cm-panel.cm-search input, .cm-panel.cm-search button": { fontSize: "12px" },
    ".cm-panel.cm-search label": { fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "3px" },
  },
  { dark: true },
);

const phrases = EditorState.phrases.of({
  Find: "찾기",
  Replace: "바꾸기",
  next: "다음",
  previous: "이전",
  all: "모두 선택",
  "match case": "대소문자 구분",
  regexp: "정규식",
  "by word": "단어 단위",
  replace: "바꾸기",
  "replace all": "모두 바꾸기",
  close: "닫기",
});

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/** 확장자에 맞는 문법. 필요한 것만 그때 불러온다. */
async function languageFor(path: string): Promise<Extension> {
  if (isMarkdown(path)) return markdown({ base: markdownLanguage, codeLanguages: languages });
  const found = LanguageDescription.matchFilename(languages, fileName(path));
  return found ? found.load().catch(() => []) : [];
}

const lineStart = (doc: Text, line: number) => doc.line(Math.min(Math.max(line, 1), doc.lines)).from;

/**
 * 소스 탭의 편집기. 글자는 치는 대로 이 자리에 그려지고 (IME 조합 포함) 강조는 바뀐 곳만 다시 계산한다.
 * 스크롤은 편집기가 스스로 하고, Ctrl+F 는 편집기의 찾기·바꾸기를 연다.
 */
const CodeEditor = forwardRef<CodeEditorHandle, Props>(function CodeEditor(props, ref) {
  const { path, value, indent, wrap, line, reveal, topLine } = props;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const saved = useRef(Text.of(value.split("\n")));
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const language = new Compartment();
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          history(),
          drawSelection(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          bracketMatching(),
          highlightSelectionMatches(),
          search({ top: true }),
          syntaxHighlighting(colors),
          language.of([]),
          EditorState.tabSize.of(4),
          indentUnit.of(indent),
          wrap ? EditorView.lineWrapping : [],
          phrases,
          theme,
          keymap.of([
            { key: "Mod-s", run: () => (latest.current.onSave(), true) },
            indentWithTab,
            ...searchKeymap,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "off", autocorrect: "off" }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onDirty(!update.state.doc.eq(saved.current));
          }),
        ],
      }),
      // 읽기 모드에서 보던 줄에서 시작한다.
      scrollTo: EditorView.scrollIntoView(lineStart(saved.current, topLine.current), { y: "start" }),
    });
    view.current = editor;
    editor.focus();

    const onScroll = () => {
      const block = editor.lineBlockAtHeight(editor.scrollDOM.scrollTop);
      topLine.current = editor.state.doc.lineAt(block.from).number;
    };
    editor.scrollDOM.addEventListener("scroll", onScroll, { passive: true });

    let alive = true;
    void languageFor(path).then((extension) => alive && editor.dispatch({ effects: language.reconfigure(extension) }));

    return () => {
      alive = false;
      view.current = null;
      editor.destroy();
    };
    // 탭마다 새로 만든다 (.vbody 가 탭 key 로 다시 마운트된다). 나머지 값은 아래 effect 들이 따라간다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // 디스크 내용이 바뀌면 (저장했거나, 고치지 않은 채 바깥에서 바뀌었거나) 그 내용으로 맞춘다.
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    saved.current = Text.of(value.split("\n"));
    if (!editor.state.doc.eq(saved.current)) {
      const head = Math.min(editor.state.selection.main.head, value.length);
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: value },
        selection: { anchor: head },
        annotations: Transaction.addToHistory.of(false),
      });
    }
    latest.current.onDirty(false);
  }, [value]);

  // 편집 중에 링크로 다시 열면 그 줄로 간다. 편집을 켤 때는 보던 자리를 지킨다.
  const revealed = useRef(reveal);
  useEffect(() => {
    const editor = view.current;
    if (!editor || !line || revealed.current === reveal) return;
    revealed.current = reveal;
    const at = lineStart(editor.state.doc, line);
    editor.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
  }, [line, reveal]);

  useImperativeHandle(
    ref,
    () => ({
      text: () => view.current?.state.doc.toString() ?? value,
      symbol: () => {
        const state = view.current?.state;
        if (!state) return null;
        const { from, to, head } = state.selection.main;
        const at = state.doc.lineAt(head);
        const selected = state.sliceDoc(from, to);
        const name = selected && isIdentifier(selected) ? selected : identifierAt(at.text, head - at.from);
        return name ? { name, line: at.number } : null;
      },
      hasFocus: () => !!view.current?.hasFocus,
    }),
    [value],
  );

  return <div className="editor-host" ref={host} />;
});

export default CodeEditor;
