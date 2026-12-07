use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crate::data::datasource::stream_json;
use crate::domain::entity::{AppError, AuthStatus, ClaudeSource, ModelOption};
use crate::domain::repository::{ClaudeBinaryRepository, ClaudeCandidate};
use crate::infrastructure::platform::{CandidateKind, Platform};
use crate::infrastructure::process::{kill_tree, std_command};

pub struct ClaudeBinaryRepositoryImpl {
    pub platform: Box<dyn Platform>,
}

impl ClaudeBinaryRepository for ClaudeBinaryRepositoryImpl {
    fn locate_candidates(&self) -> Vec<ClaudeCandidate> {
        let mut found: Vec<ClaudeCandidate> = Vec::new();
        let mut push = |path: PathBuf, source: ClaudeSource| {
            let path = path.to_string_lossy().into_owned();
            if !found.iter().any(|c| c.path == path) {
                found.push(ClaudeCandidate { path, source });
            }
        };
        for candidate in self.platform.candidate_paths() {
            let source = to_source(candidate.kind);
            if candidate.glob {
                for path in newest_first(&candidate.path.to_string_lossy()) {
                    push(path, source);
                }
            } else if candidate.path.is_file() {
                push(candidate.path, source);
            }
        }
        for path in self.platform.find_in_path() {
            push(path, ClaudeSource::Path);
        }
        found
    }

    fn probe_version(&self, path: &str) -> Result<String, AppError> {
        let output = std_command(path)
            .arg("--version")
            .output()
            .map_err(|e| AppError::ClaudeNotFound(format!("실행할 수 없습니다 ({path}): {e}")))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        // "2.1.314 (Claude Code)"
        let version = stdout.split_whitespace().next().unwrap_or_default();
        if !output.status.success() || !version.chars().next().map_or(false, |c| c.is_ascii_digit()) {
            return Err(AppError::ClaudeNotFound(format!("Claude Code 가 아닙니다: {path}")));
        }
        Ok(version.to_string())
    }

    fn list_models(&self, path: &str) -> Result<Vec<ModelOption>, AppError> {
        const REQUEST_ID: &str = "claude_viewer_models";
        const TIMEOUT: Duration = Duration::from_secs(30);
        let fail = |e: String| AppError::Process(format!("모델 목록을 받지 못했습니다: {e}"));
        // 프로젝트 훅·CLAUDE.md 가 끼어들지 않게 임시 폴더에서 띄운다.
        let mut child = std_command(path)
            .current_dir(std::env::temp_dir())
            .args(["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| fail(e.to_string()))?;
        let pid = child.id();
        let stdout = child.stdout.take().expect("stdout piped");
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut stdin = child.stdin.take().expect("stdin piped");
        let sent = writeln!(stdin, "{}", stream_json::encode_initialize(REQUEST_ID)).and_then(|_| stdin.flush());

        let deadline = Instant::now() + TIMEOUT;
        let result = match sent {
            Err(e) => Err(fail(e.to_string())),
            Ok(()) => loop {
                match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(line) => {
                        if let Some(models) = stream_json::decode_models(&line, REQUEST_ID) {
                            break Ok(models);
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => break Err(fail("응답 시간 초과".into())),
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        break Err(fail("CLI 가 응답 없이 끝났습니다".into()))
                    }
                }
            },
        };
        // initialize 가 띄운 MCP 서버까지 함께 끝낸다.
        drop(stdin);
        kill_tree(pid);
        let _ = child.wait();
        result
    }

    fn auth_status(&self, path: &str) -> Result<AuthStatus, AppError> {
        // 로그인이 안 됐으면 종료 코드가 0 이 아닐 수 있으니 출력만 본다.
        let output = std_command(path)
            .current_dir(std::env::temp_dir())
            .args(["auth", "status", "--json"])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| AppError::Process(format!("로그인 상태를 확인하지 못했습니다: {e}")))?;
        decode_auth_status(&String::from_utf8_lossy(&output.stdout))
            .ok_or_else(|| AppError::Process("로그인 상태를 확인하지 못했습니다: 알 수 없는 응답".into()))
    }
}

/// `{"loggedIn":true,"authMethod":"claude.ai","email":"…","subscriptionType":"max",…}`
fn decode_auth_status(stdout: &str) -> Option<AuthStatus> {
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).ok()?;
    let text = |key: &str| value.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string);
    Some(AuthStatus {
        logged_in: value.get("loggedIn")?.as_bool()?,
        auth_method: text("authMethod"),
        email: text("email"),
        subscription_type: text("subscriptionType"),
    })
}

fn to_source(kind: CandidateKind) -> ClaudeSource {
    match kind {
        CandidateKind::VsCodeExtension => ClaudeSource::VsCodeExtension,
        CandidateKind::NativeInstall => ClaudeSource::NativeInstall,
        CandidateKind::PackageManager => ClaudeSource::PackageManager,
    }
}

/// 확장 폴더가 여러 버전이면 가장 높은 버전부터.
fn newest_first(pattern: &str) -> Vec<PathBuf> {
    let Ok(paths) = glob::glob(pattern) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = paths.flatten().filter(|p| p.is_file()).collect();
    paths.sort_by_key(|path| std::cmp::Reverse(extension_version(path)));
    paths
}

/// `anthropic.claude-code-2.1.314-win32-x64` → [2, 1, 314]
fn extension_version(path: &std::path::Path) -> Vec<u32> {
    path.ancestors()
        .filter_map(|p| p.file_name()?.to_str())
        .find_map(|name| name.strip_prefix("anthropic.claude-code-"))
        .and_then(|rest| rest.split('-').next())
        .map(|version| version.split('.').map(|n| n.parse().unwrap_or(0)).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 실제 CLI 로 확인: `CLAUDE_VIEWER_TEST_CLAUDE=<claude 경로> cargo test -- --ignored list_models`
    #[test]
    #[ignore]
    fn list_models_from_real_cli() {
        let path = std::env::var("CLAUDE_VIEWER_TEST_CLAUDE").expect("CLAUDE_VIEWER_TEST_CLAUDE");
        let repo = ClaudeBinaryRepositoryImpl { platform: crate::infrastructure::platform::current() };
        let models = repo.list_models(&path).unwrap();
        println!("{models:#?}");
        assert!(models.iter().any(|m| m.id.contains("opus")));
    }

    #[test]
    fn auth_status_reads_cli_json() {
        let status = decode_auth_status(
            r#"{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c","subscriptionType":"max","orgId":"x"}"#,
        )
        .unwrap();
        assert!(status.logged_in);
        assert_eq!(status.email.as_deref(), Some("a@b.c"));
        assert_eq!(status.subscription_type.as_deref(), Some("max"));
        assert_eq!(decode_auth_status(r#"{"loggedIn":false}"#).unwrap(), AuthStatus::default());
        assert_eq!(decode_auth_status("Not logged in"), None);
    }

    #[test]
    fn extension_version_is_numeric_not_lexical() {
        let v = |s: &str| extension_version(&PathBuf::from(s).join("resources/native-binary/claude.exe"));
        assert_eq!(v("x/anthropic.claude-code-2.1.314-win32-x64"), vec![2, 1, 314]);
        assert!(v("x/anthropic.claude-code-2.1.314-win32-x64") > v("x/anthropic.claude-code-2.1.94-win32-x64"));
        assert_eq!(v("x/other"), Vec::<u32>::new());
    }
}
