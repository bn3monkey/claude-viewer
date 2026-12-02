use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ClaudeSource {
    VsCodeExtension,
    NativeInstall,
    PackageManager,
    Path,
    Manual,
}

/// claude CLI 가 `initialize` 응답으로 알려 주는, 지금 계정에서 쓸 수 있는 모델 하나.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ModelOption {
    /// `--model` 에 넘기는 값. CLI 가 별칭을 풀어 준 실제 모델 id (예: `claude-opus-5-5`).
    pub id: String,
    /// 화면에 보이는 이름 (예: `Opus 5.5`).
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ClaudeBinary {
    pub path: String,
    pub version: String,
    pub source: ClaudeSource,
}
