import { useEffect, useState } from "react";
import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { FsNode } from "../generated/entity/FsNode";
import { call } from "./invoke";
import { useToasts } from "../app/toast";

type TreeVM = {
  root: string | null;
  /** 읽어 둔 폴더의 바로 아래 항목 (키는 normPath). 루트는 프로젝트를 열 때, 나머지는 펼칠 때 읽는다. */
  dirs: Record<string, FsNode[]>;
  /** `dirs` 로 짠 트리. 아직 안 읽은 폴더는 자식이 비어 있다. */
  tree: FsNode | null;
  /** 세션 입력창에 @경로로 붙는 파일 */
  selectedFile: string | null;
  show: (root: string | null) => Promise<void>;
  /** 폴더를 펼칠 때 부른다. 이미 읽었으면 아무 일도 하지 않는다. */
  ensureDir: (path: string) => Promise<void>;
  selectFile: (path: string | null) => void;
  rename: (path: string, newName: string) => Promise<void>;
  move: (path: string, destDir: string) => Promise<void>;
  remove: (path: string) => Promise<void>;
  createFile: (dir: string, name: string) => Promise<void>;
  createDir: (dir: string, name: string) => Promise<void>;
  copyPath: (path: string, relative: boolean) => Promise<void>;
  reveal: (path: string) => Promise<void>;
  run: (path: string) => Promise<void>;
  /** 바뀐 경로(normPath 를 거친 것)가 들어 있는 폴더를 다시 읽는다. null 이면 읽어 둔 폴더 전부. */
  refresh: (paths: string[] | null) => void;
};

/** 경로 비교용: 구분자를 `/` 로, Windows 라 대소문자를 무시한다. */
const normPath = (p: string) => p.replace(/\\/g, "/").toLowerCase();
const parentOf = (p: string) => p.replace(/\/[^/]*$/, "");

function buildTree(root: string, dirs: Record<string, FsNode[]>): FsNode | null {
  const top = dirs[normPath(root)];
  if (!top) return null;
  const fill = (nodes: FsNode[]): FsNode[] =>
    nodes.map((n) => (n.kind === "dir" ? { ...n, children: fill(dirs[normPath(n.path)] ?? []) } : n));
  return { path: root, name: root.split(/[\\/]/).filter(Boolean).pop() ?? root, kind: "dir", children: fill(top) };
}

/** 폴더마다 마지막으로 보낸 읽기 요청. 늦게 온 옛 응답이 새 내용을 덮지 않게 한다. */
const readSeq = new Map<string, number>();

export const useTreeVM = create<TreeVM>((set, get) => {
  const store = (root: string, key: string, nodes: FsNode[] | undefined) => {
    if (get().root !== root) return;
    const dirs = { ...get().dirs };
    // 읽지 못했으면 (지워진 폴더) 캐시에서 뺀다. 루트는 남겨 둔다.
    if (nodes) dirs[key] = nodes;
    else if (key !== normPath(root)) delete dirs[key];
    else return;
    set({ dirs, tree: buildTree(root, dirs) });
  };

  const read = async (root: string, dir: string, command: "tree_read" | "tree_read_dir") => {
    const key = normPath(dir);
    const seq = (readSeq.get(key) ?? 0) + 1;
    readSeq.set(key, seq);
    // 펼친 폴더가 그새 지워졌을 수 있으므로 다시 읽기 실패는 알리지 않는다.
    const nodes =
      command === "tree_read"
        ? await call<FsNode[]>(command, { root: dir })
        : await invoke<FsNode[]>(command, { dir }).catch(() => undefined);
    if (readSeq.get(key) === seq) store(root, key, nodes);
  };

  return {
  root: null,
  dirs: {},
  tree: null,
  selectedFile: null,

  show: async (root) => {
    if (root === get().root) return;
    readSeq.clear();
    set({ root, dirs: {}, tree: null, selectedFile: null });
    if (root) await read(root, root, "tree_read");
  },

  ensureDir: async (path) => {
    const { root, dirs } = get();
    if (root && !(normPath(path) in dirs)) await read(root, path, "tree_read_dir");
  },

  selectFile: (selectedFile) => set({ selectedFile }),

  // 변경 결과는 파일 감시가 fs://changed 로 알려 주면 그 폴더를 다시 읽는다.
  rename: async (path, newName) => void (await call("tree_rename", { path, newName })),
  move: async (path, destDir) => void (await call("tree_move", { path, destDir })),
  remove: async (path) => {
    if ((await call("tree_delete", { path })) !== undefined && get().selectedFile === path) {
      set({ selectedFile: null });
    }
  },
  createFile: async (dir, name) => void (await call("tree_create_file", { dir, name })),
  createDir: async (dir, name) => void (await call("tree_create_dir", { dir, name })),
  copyPath: async (path, relative) => {
    if ((await call("tree_copy_path", { path, relative })) !== undefined) {
      useToasts.getState().push(relative ? "상대 경로를 복사했습니다" : "절대 경로를 복사했습니다", "info");
    }
  },
  reveal: async (path) => void (await call("tree_reveal", { path })),
  run: async (path) => {
    if ((await call("tree_run", { path })) !== undefined) {
      useToasts.getState().push(`실행: ${path.split(/[\\/]/).pop()}`, "info");
    }
  },

  refresh: (paths) => {
    const { root, dirs } = get();
    if (!root) return;
    // 바뀐 항목이 들어 있는 폴더 중 이미 읽어 둔 것만. 무엇이 바뀌었는지 모르면 읽어 둔 폴더 전부.
    const changed = paths && new Set(paths.map(parentOf));
    const loaded = new Map<string, string>([[normPath(root), root]]);
    const collect = (nodes: FsNode[]) =>
      nodes.forEach((n) => {
        const key = normPath(n.path);
        if (n.kind === "dir" && key in dirs) {
          loaded.set(key, n.path);
          collect(dirs[key]);
        }
      });
    collect(dirs[normPath(root)] ?? []);
    for (const [key, path] of loaded) {
      if (!changed || changed.has(key)) void read(root, path, "tree_read_dir");
    }
  },
  };
});

export function startTreeEvents() {
  const unFiles = listen<string[]>("fs://changed", ({ payload }) => {
    notifyFilesChanged(payload);
    useTreeChanged.setState((s) => ({ nonce: s.nonce + 1 }));
  });
  // git pull 처럼 감시 밖에서 알린 변경도 같이 받는다.
  const unTree = useFileChanges.subscribe(({ paths }) => useTreeVM.getState().refresh(paths));
  return () => {
    void unFiles.then((f) => f());
    unTree();
  };
}

/** 프로젝트 안 무엇이든 바뀌면 올라가는 카운터. Git 패널처럼 전체를 다시 봐야 하는 곳만 쓴다. */
export const useTreeChanged = create<{ nonce: number }>(() => ({ nonce: 0 }));

/** 마지막으로 바뀐 파일들. `paths === null` 이면 무엇이 바뀌었는지 모른다 (예: git pull) → 모두 다시 읽는다. */
const useFileChanges = create<{ seq: number; paths: string[] | null }>(() => ({ seq: 0, paths: null }));

export function notifyFilesChanged(paths: string[] | null) {
  useFileChanges.setState((s) => ({ seq: s.seq + 1, paths: paths && paths.map(normPath) }));
}

/** 바뀐 경로 `changed` 가 `self` 를 보는 화면에 영향을 주는가. 두 값 모두 normPath 를 거쳤다. */
export type Relevance = (changed: string, self: string) => boolean;
export const sameFile: Relevance = (changed, self) => changed === self;

/**
 * `path` 와 관련된 파일이 바뀔 때만 올라가는 버전. 뷰어는 이걸 의존성으로 다시 읽는다.
 * `related` 는 모듈 수준 상수로 넘긴다 (렌더마다 새 함수면 구독을 다시 건다).
 */
export function useFileVersion(path: string, related: Relevance = sameFile, enabled = true): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const self = normPath(path);
    return useFileChanges.subscribe(({ paths }) => {
      if (!paths || paths.some((p) => related(p, self))) setVersion((v) => v + 1);
    });
  }, [path, related, enabled]);
  return version;
}
