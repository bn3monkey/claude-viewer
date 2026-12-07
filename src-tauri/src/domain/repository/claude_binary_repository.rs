use crate::domain::entity::{AppError, AuthStatus, ClaudeSource, ModelOption};

#[derive(Debug, Clone, PartialEq)]
pub struct ClaudeCandidate {
    pub path: String,
    pub source: ClaudeSource,
}

pub trait ClaudeBinaryRepository: Send + Sync {
    /// 자동 찾기 우선순위대로 정렬된 후보. 실제 실행 가능한지는 probe_version 으로 검증한다.
    fn locate_candidates(&self) -> Vec<ClaudeCandidate>;
    fn probe_version(&self, path: &str) -> Result<String, AppError>;
    /// CLI 를 잠깐 띄워 `initialize` 제어 요청으로 쓸 수 있는 모델 목록을 받는다. 모델 호출은 하지 않는다.
    fn list_models(&self, path: &str) -> Result<Vec<ModelOption>, AppError>;
    /// `claude auth status --json` 으로 로그인 상태를 묻는다.
    fn auth_status(&self, path: &str) -> Result<AuthStatus, AppError>;
}
