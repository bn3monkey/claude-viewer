use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TerminalKind {
    Cmd,
    PowerShell,
    GitBash,
    /// macOS 의 Terminal 셸 (기본 /bin/zsh)
    MacTerminal,
    /// 셸 없이 claude CLI 를 PTY 로 바로 띄운 것 (로그인, Remote Control)
    Claude,
}

/// 터미널 탭에서 대화형으로 돌리는 claude CLI 명령.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ClaudeCommand {
    /// `claude auth login` (대화형 `/login` 과 같은 로그인)
    Login,
}

/// 사용자가 설정한 터미널 실행 파일 경로. None 이면 자동 감지한 경로를 쓴다.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct TerminalPaths {
    pub cmd: Option<String>,
    pub power_shell: Option<String>,
    pub git_bash: Option<String>,
    pub mac_terminal: Option<String>,
}

impl TerminalPaths {
    pub fn get(&self, kind: TerminalKind) -> Option<&str> {
        match kind {
            TerminalKind::Cmd => self.cmd.as_deref(),
            TerminalKind::PowerShell => self.power_shell.as_deref(),
            TerminalKind::GitBash => self.git_bash.as_deref(),
            TerminalKind::MacTerminal => self.mac_terminal.as_deref(),
            TerminalKind::Claude => None,
        }
    }
}

/// 뷰어에 띄운 터미널 하나.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TerminalSession {
    pub id: String,
    pub kind: TerminalKind,
    /// 실행한 파일 (셸·claude 명령이면 그 작업 폴더)
    pub path: String,
    /// 탭 이름. None 이면 프론트가 파일 이름과 터미널 종류로 만든다.
    #[serde(default)]
    pub title: Option<String>,
}
