import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ExternalLink, Radio, X } from "lucide-react";
import type { ChatEvent } from "../../generated/entity/ChatEvent";
import { modelFor, modelLabel, useConnectionVM } from "../../viewmodel/useConnectionVM";
import { findSession, useProjectVM } from "../../viewmodel/useProjectVM";
import { compactStep, summarizeUsage, useSessionVM } from "../../viewmodel/useSessionVM";
import { useSubagentVM } from "../../viewmodel/useSubagentVM";
import { useTreeVM } from "../../viewmodel/useTreeVM";
import { call } from "../../viewmodel/invoke";
import { LinkBase, LinkOpenTarget } from "../viewer/Markdown";
import { AgentTabs, SubagentSummary } from "./AgentTabs";
import { ChatItem } from "./ChatItem";
import { UsageBar } from "./UsageBar";

const EMPTY: ChatEvent[] = [];
const LOADING: ChatEvent[] = [];

/** `--permission-mode` 선택지. null 은 CLI 기본값(매번 물어봄). */
const PERMISSION_MODES: { value: string | null; label: string; hint: string }[] = [
  { value: null, label: "default", hint: "도구마다 물어봄" },
  { value: "acceptEdits", label: "acceptEdits", hint: "파일 편집은 자동 허용" },
  { value: "plan", label: "plan", hint: "읽기만, 계획 수립" },
  { value: "bypassPermissions", label: "bypassPermissions", hint: "전부 자동 허용 (주의)" },
];

/** ④ Session: 사용량, 대화, 선택 파일, 모델, 권한, 입력, Commit / Abort */
export function SessionPanel() {
  const { projects, selection } = useProjectVM();
  const session = findSession(projects, selection);
  const project = projects.find((p) => p.root === selection?.root);
  const events = useSessionVM((s) => (session ? s.events[session.id] : undefined)) ?? EMPTY;
  const rateWindows = useSessionVM((s) => s.rateWindows);
  const { ensureLoaded, send, compact, abort, setRemoteControl } = useSessionVM();
  const remote = useSessionVM((s) => (session ? s.remote[session.id] : undefined)) ?? { status: "off" as const };
  const selectedFile = useTreeVM((s) => s.selectedFile);
  const treeRoot = useTreeVM((s) => s.root);
  const settings = useConnectionVM((s) => s.settings);
  const rememberModel = useConnectionVM((s) => s.rememberModel);
  const refreshModels = useConnectionVM((s) => s.refreshModels);
  const refreshingModels = useConnectionVM((s) => s.refreshingModels);
  // 아직 보내지 않은 모델 선택. 세션마다 따로 둔다.
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [permissionMode, setPermissionMode] = useState<string | null | undefined>(undefined);
  const drafts = useSessionVM((s) => s.drafts);
  const setDraft = useSessionVM((s) => s.setDraft);
  const [sending, setSending] = useState(false);

  const loadSubagents = useSubagentVM((s) => s.load);
  const pendingCount = useSessionVM((s) => (session ? (s.pending[session.id]?.length ?? 0) : 0));
  // 서브에이전트 탭을 보고 있으면 그 대화를 보여 준다. 입력은 언제나 Main 으로 간다.
  const tabId = useSubagentVM((s) => (session ? s.active[session.id] : undefined));
  const tabRun = useSubagentVM((s) => (session && tabId ? s.runs[session.id]?.find((r) => r.agentId === tabId) : undefined));
  const tabLog = useSubagentVM((s) => (tabId ? s.logs[tabId] : undefined)) ?? LOADING;
  useEffect(() => {
    if (session && project) ensureLoaded(project.root, session.id);
  }, [session?.id, project?.root, ensureLoaded]);
  // 서브에이전트는 메인 로그가 그대로여도 따로 기록되므로, 메인 로그가 바뀔 때도 다시 읽는다.
  useEffect(() => {
    if (session && project) void loadSubagents(project.root, session.id);
  }, [session?.id, project?.root, session?.updatedAt, loadSubagents]);

  const currentModel = (session ? picked[session.id] : undefined) ?? modelFor(settings, project?.root, session?.id);
  const currentPermission = permissionMode === undefined ? (settings?.permissionMode ?? null) : permissionMode;
  const draft = session ? (drafts[session.id] ?? "") : "";
  const attached = selectedFile && treeRoot === project?.root ? selectedFile : null;
  const relative = attached && project ? attached.slice(project.root.length).replace(/^[\\/]/, "").replace(/\\/g, "/") : null;
  // 다른 클라이언트에서 돌고 있는 세션에 끼어들면 대화가 갈라지므로 막는다.
  const runningElsewhere = !!session && session.state === "running" && !session.busy && session.messageCount > 0;
  const idle = !!session && !session.busy && !runningElsewhere && !sending;
  // 응답 중에도 보낼 수 있다. CLI 가 진행 중인 턴에 덧붙여 다음 단계에서 읽는다.
  const canCommit = !!session && !runningElsewhere && !sending && draft.trim().length > 0;
  const usage = useMemo(() => summarizeUsage(events), [events]);
  const ctxRatio = usage.contextWindow > 0 ? usage.contextTokens / usage.contextWindow : 0;
  const step = compactStep(ctxRatio);
  const asked = useSessionVM((s) => (session ? (s.compactAsked[session.id] ?? 0) : 0));
  const setCompactAsked = useSessionVM((s) => s.setCompactAsked);

  // compact 로 컨텍스트가 줄면 다음에 다시 넘을 때 또 묻는다.
  useEffect(() => {
    if (session && step < asked) setCompactAsked(session.id, step);
  }, [session?.id, step, asked, setCompactAsked]);
  // 응답이 끝나 한가할 때, 새 단계를 넘었으면 묻는다.
  const askCompact = idle && step > asked;

  const runCompact = () => {
    if (!session || !project) return;
    void compact({ root: project.root, sessionId: session.id, model: currentModel, permissionMode: currentPermission });
    rememberModel(project.root, session.id, currentModel);
  };

  const toggleRemote = () => {
    if (!session || !project) return;
    void setRemoteControl({
      root: project.root,
      sessionId: session.id,
      enabled: remote.status === "off",
      model: currentModel,
      permissionMode: currentPermission,
    });
  };

  const commit = async () => {
    if (!session || !project || !canCommit) return;
    setSending(true);
    const ok = await send({
      root: project.root,
      sessionId: session.id,
      text: draft.trim(),
      model: currentModel,
      permissionMode: currentPermission,
      attachedFile: attached,
    });
    setSending(false);
    if (ok) {
      setDraft(session.id, "");
      rememberModel(project.root, session.id, currentModel);
    }
  };

  if (!session || !project) {
    return (
      <div className="session-panel">
        <div className="head">
          <span className="crumb">{project ? `${project.name} /` : ""}</span>
        </div>
        <div className="empty" style={{ marginTop: 40 }}>
          {project ? "세션을 선택하거나, 프로젝트를 우클릭해 새 활성화 세션을 만드세요." : "왼쪽에서 프로젝트를 열고 세션을 선택하세요."}
        </div>
      </div>
    );
  }

  return (
    <div className="session-panel">
      <div className="head">
        <span className="crumb">{project.name} /</span>
        <strong title={session.title}>{session.title}</strong>
        <span className={`state ${session.state}`} style={{ marginLeft: 4 }} title={session.state === "running" ? "진행 중" : "완료"} />
        <span className="spacer" />
        {remote.status === "on" && (
          <button className="icon rc-link" title={`브라우저로 열기: ${remote.url}`} onClick={() => void call("viewer_open_url", { url: remote.url })}>
            <ExternalLink size={12} /> 원격에서 열기
          </button>
        )}
        <button
          className={`icon rc ${remote.status}`}
          disabled={runningElsewhere || remote.status === "connecting"}
          title={
            runningElsewhere
              ? "다른 곳(VSCode, 터미널)에서 진행 중인 세션은 연결할 수 없습니다"
              : remote.status === "on"
                ? "Remote Control 끊기"
                : remote.status === "off" && remote.error
                  ? `Remote Control 다시 연결 (${remote.error})`
                  : "이 세션을 claude.ai / Claude 앱에서 이어 쓸 수 있게 연결"
          }
          onClick={toggleRemote}
        >
          <Radio size={12} /> {remote.status === "connecting" ? "연결 중…" : remote.status === "on" ? "Remote Control 켜짐" : "Remote Control"}
        </button>
        <span className="hint">
          session {session.id.slice(0, 4)}…{session.id.slice(-4)} · 메시지 {session.messageCount}
        </span>
      </div>
      <UsageBar
        {...usage}
        rateWindows={rateWindows}
        canCompact={idle && usage.contextTokens > 0}
        onCompact={runCompact}
      />
      <AgentTabs sessionId={session.id} />
      <PanelGroup direction="vertical" autoSaveId="layout-session">
        <Panel defaultSize={75} minSize={20}>
          <div className="chat-wrap">
            <LinkOpenTarget.Provider value="left">
            <LinkBase.Provider value={project.root}>
              {/* 세션·탭마다 새로 그려 맨 아래에서 시작한다. */}
              {tabRun ? (
                <>
                  <SubagentSummary run={tabRun} />
                  {tabLog === LOADING ? (
                    <div className="empty">기록을 읽는 중…</div>
                  ) : (
                    <ChatList key={tabRun.agentId} events={tabLog} spinner={tabRun.running} sessionId={session.id} />
                  )}
                </>
              ) : (
                <ChatList key={session.id} events={events} spinner={session.busy && pendingCount === 0} sessionId={session.id} />
              )}
            </LinkBase.Provider>
            </LinkOpenTarget.Provider>
          </div>
        </Panel>
        <PanelResizeHandle className="resize-v" />
        <Panel defaultSize={25} minSize={12}>
          <div className="compose">
            {askCompact && (
              <div className="compact-ask">
                <span>
                  컨텍스트가 <b>{Math.round(ctxRatio * 100)}%</b> 찼습니다 ({Math.round(step * 100)}% 넘음). 지금 compact 할까요?
                  <span className="hint"> 대화를 요약해 다음 요청부터 토큰을 덜 씁니다.</span>
                </span>
                <span className="spacer" />
                <button
                  className="primary"
                  onClick={() => {
                    setCompactAsked(session.id, step);
                    runCompact();
                  }}
                >
                  Compact
                </button>
                <button onClick={() => setCompactAsked(session.id, step)}>나중에</button>
              </div>
            )}
            <div className="ctx">
              <span>선택 파일</span>
              {relative ? (
                <span className="chip" title={attached!}>
                  {relative}
                  <button title="첨부 해제" onClick={() => useTreeVM.getState().selectFile(null)}>
                    <X size={12} />
                  </button>
                </span>
              ) : (
                <span className="hint">없음</span>
              )}
              <span>모델</span>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button className="icon" title={currentModel}>
                    {modelLabel(settings, currentModel)} <ChevronDown size={12} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="menu" align="start">
                    {settings?.models.map((m) => (
                      <DropdownMenu.Item key={m} className="it" title={m} onSelect={() => session && setPicked((p) => ({ ...p, [session.id]: m }))}>
                        {modelLabel(settings, m)}
                        {m === currentModel && <span className="k">✓</span>}
                      </DropdownMenu.Item>
                    ))}
                    <DropdownMenu.Separator className="sep" />
                    <DropdownMenu.Item
                      className="it"
                      disabled={refreshingModels}
                      onSelect={(e) => {
                        e.preventDefault();
                        void refreshModels();
                      }}
                    >
                      {refreshingModels ? "모델 목록 받는 중…" : "모델 목록 새로 고침"}
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
              <span>권한</span>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button className="icon" title="--permission-mode. 바꾸면 다음 메시지부터 적용">
                    {PERMISSION_MODES.find((m) => m.value === currentPermission)?.label ?? currentPermission} <ChevronDown size={12} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="menu" align="start">
                    {PERMISSION_MODES.map((m) => (
                      <DropdownMenu.Item key={m.label} className="it" onSelect={() => setPermissionMode(m.value)}>
                        {m.label}
                        <span className="k">{m.value === currentPermission ? "✓ " : ""}{m.hint}</span>
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
            <textarea
              placeholder="메시지를 입력하세요… (Ctrl+Enter 또는 Alt+Enter 로 Commit)"
              value={draft}
              onChange={(e) => setDraft(session.id, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey || e.altKey)) {
                  e.preventDefault();
                  commit();
                }
              }}
            />
            <div className="actions">
              <span className="hint">
                {tabRun
                  ? "서브에이전트 탭을 보는 중입니다. 메시지는 Main 에이전트에게 갑니다"
                  : runningElsewhere
                  ? "다른 곳(VSCode, 터미널)에서 진행 중인 세션입니다. 끝난 뒤에 보낼 수 있습니다."
                  : session.busy
                    ? "응답 중에 보낸 메시지는 Claude 가 다음 단계에서 읽습니다 (모델·권한 변경은 다음 턴부터)"
                    : "선택한 파일은 프롬프트에 @경로 로 자동 첨부됩니다"}
              </span>
              <span className="spacer" />
              <button className="danger" disabled={!session.busy} title="진행 중인 응답을 중단" onClick={() => abort(session.id)}>
                ■ Abort
              </button>
              <button className="primary" disabled={!canCommit} onClick={commit}>
                Commit ⏎
              </button>
            </div>
          </div>
        </Panel>
      </PanelGroup>
    </div>
  );
}

function ChatList({ events, spinner, sessionId }: { events: ChatEvent[]; spinner: boolean; sessionId: string }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const items = useMemo(() => events.filter((e) => e.kind !== "init" && e.kind !== "usage" && e.kind !== "rateLimit"), [events]);
  const count = items.length + (spinner ? 1 : 0);

  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    estimateSize: () => 48,
    overscan: 8,
  });

  // 맨 아래를 보고 있을 때만 새 메시지를 따라 내려간다.
  useEffect(() => {
    if (stickToBottom.current && count > 0) virtualizer.scrollToIndex(count - 1, { align: "end" });
  }, [count, virtualizer]);

  // 항목 높이는 그려진 뒤에야 재므로 전체 높이가 늘 때마다 다시 맨 아래로 붙인다.
  // 그렇지 않으면 세션을 열었을 때 추정 높이만큼 위에서 멈춘다.
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [totalSize]);

  return (
    <div
      className="chat"
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
        {virtualizer.getVirtualItems().map((row) => (
          <div
            key={row.key}
            data-index={row.index}
            ref={virtualizer.measureElement}
            className="chat-item"
            style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${row.start}px)` }}
          >
            {row.index < items.length ? (
              <ChatItem event={items[row.index]} sessionId={sessionId} />
            ) : (
              <div className="msg thinking">응답 생성 중 ▍</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
