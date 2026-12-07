import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { AuthStatus } from "../generated/entity/AuthStatus";
import type { ClaudeBinary } from "../generated/entity/ClaudeBinary";
import type { Settings } from "../generated/entity/Settings";
import { call } from "./invoke";
import { runClaude } from "./useTerminalVM";

type ConnectionVM = {
  binary: ClaudeBinary | null;
  checking: boolean;
  settings: Settings | null;
  init: () => Promise<void>;
  findAuto: () => Promise<void>;
  pickManual: () => Promise<void>;
  setManual: (path: string) => Promise<void>;
  refreshingModels: boolean;
  /** 연결된 CLI 에서 쓸 수 있는 모델 목록을 다시 받는다. 실패하면 저장된 목록을 그대로 둔다. */
  refreshModels: () => Promise<void>;
  /** 보낸 뒤 백엔드가 저장한 세션·프로젝트별 모델을 로컬 사본에도 반영한다. */
  rememberModel: (root: string, sessionId: string, model: string) => void;
  /** 로그인 상태. 모르면 null. */
  auth: AuthStatus | null;
  checkingAuth: boolean;
  refreshAuth: () => Promise<void>;
  /** `claude auth login` 을 터미널 탭으로 띄우고, 끝나면 로그인 상태를 다시 읽는다. */
  login: () => Promise<void>;
};

/** 기록이 없을 때 쓰는 모델. 저장된 selectedModel 과 상관없이 언제나 Opus 다. */
export const DEFAULT_MODEL = "claude-opus-5-5";

/** 드롭다운에 보일 이름. CLI 가 알려 준 이름이 없으면 id 그대로. */
export function modelLabel(settings: Settings | null, model: string): string {
  return settings?.modelNames[model] ?? model;
}

/** 세션 기록 → 프로젝트 기록 → Opus 순으로 고른다. */
export function modelFor(settings: Settings | null, root: string | undefined, sessionId: string | undefined): string {
  const opus = settings?.models.find((m) => m.includes("opus")) ?? DEFAULT_MODEL;
  if (!settings) return opus;
  return (
    (sessionId ? settings.sessionModels[sessionId] : undefined) ??
    (root !== undefined ? settings.projectModels[root] : undefined) ??
    opus
  );
}

export const useConnectionVM = create<ConnectionVM>((set, get) => ({
  binary: null,
  checking: false,
  settings: null,
  refreshingModels: false,
  auth: null,
  checkingAuth: false,

  init: async () => {
    set({ checking: true });
    const [binary, settings] = await Promise.all([
      call<ClaudeBinary | null>("connection_get"),
      call<Settings>("settings_get"),
    ]);
    set({ binary: binary ?? null, settings: settings ?? null, checking: false });
    // 저장된 경로가 없거나 깨졌으면 한 번 자동으로 찾아 본다.
    if (!binary) await get().findAuto();
    else {
      void get().refreshModels();
      void get().refreshAuth();
    }
  },

  findAuto: async () => {
    set({ checking: true });
    const binary = await call<ClaudeBinary>("connection_find_auto");
    set({ binary: binary ?? get().binary, checking: false });
    if (binary) {
      void get().refreshModels();
      void get().refreshAuth();
    }
  },

  pickManual: async () => {
    const path = await open({ multiple: false, directory: false, title: "claude 실행 파일 선택" });
    if (typeof path === "string") await get().setManual(path);
  },

  setManual: async (path) => {
    set({ checking: true });
    const binary = await call<ClaudeBinary>("connection_set_manual", { path });
    set({ binary: binary ?? get().binary, checking: false });
    if (binary) {
      void get().refreshModels();
      void get().refreshAuth();
    }
  },

  refreshAuth: async () => {
    if (get().checkingAuth) return;
    set({ checkingAuth: true });
    try {
      // 백그라운드 확인이라 실패해도 토스트를 띄우지 않는다.
      set({ auth: await invoke<AuthStatus>("auth_status") });
    } catch (e) {
      console.warn("로그인 상태 확인 실패", e);
      set({ auth: null });
    } finally {
      set({ checkingAuth: false });
    }
  },

  login: async () => {
    await runClaude("login", () => {
      // 로그인하면 쓸 수 있는 모델도 바뀔 수 있다.
      void get().refreshAuth();
      void get().refreshModels();
    });
  },

  refreshModels: async () => {
    if (get().refreshingModels) return;
    set({ refreshingModels: true });
    try {
      // 앱 시작마다 도는 백그라운드 작업이라 실패해도 토스트를 띄우지 않는다.
      const fresh = await invoke<Settings>("models_refresh");
      const settings = get().settings;
      set({ settings: settings ? { ...settings, models: fresh.models, modelNames: fresh.modelNames } : fresh });
    } catch (e) {
      console.warn("모델 목록 갱신 실패", e);
    } finally {
      set({ refreshingModels: false });
    }
  },

  rememberModel: (root, sessionId, model) => {
    const settings = get().settings;
    if (!settings) return;
    set({
      settings: {
        ...settings,
        sessionModels: { ...settings.sessionModels, [sessionId]: model },
        projectModels: { ...settings.projectModels, [root]: model },
      },
    });
  },
}));
