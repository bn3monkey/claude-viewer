use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::runtime::Handle;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use crate::data::datasource::stream_json::{
    control_response_id, decode_line, decode_remote_control_response, encode_control_error, encode_permission_response,
    encode_question_answer, encode_remote_control, encode_user_message, unsupported_control_request,
};
use crate::domain::entity::{AppError, ChatEvent};
use crate::domain::repository::{ClaudeProcessRepository, ProcessStatus, SessionStart, SpawnSpec};
use crate::infrastructure::process::{kill_tree, tokio_command};

struct Running {
    /// 같은 세션을 kill 후 다시 띄웠을 때 이전 프로세스의 종료 알림을 구분한다.
    generation: u64,
    pid: Option<u32>,
    stdin: UnboundedSender<String>,
    busy: bool,
    model: String,
    permission_mode: Option<String>,
    remote_control: bool,
    /// 보낸 remote_control 요청 id → 켜기/끄기.
    remote_control_requests: HashMap<String, bool>,
    /// 이 앱이 보내 화면에 이미 그린 메시지. `--replay-user-messages` 로 되돌아오면 버린다.
    /// 목록에 없는 사용자 메시지는 Remote Control 로 들어온 것이라 그린다.
    sent_texts: VecDeque<String>,
}

#[derive(Default)]
struct Shared {
    running: Mutex<HashMap<String, Running>>,
    aborted: Mutex<Vec<u64>>,
    stopped_at: Mutex<HashMap<String, f64>>,
    subscribers: Mutex<Vec<Sender<(String, ChatEvent)>>>,
    next_request: AtomicU64,
}

impl Shared {
    fn mark_stopped(&self, session_id: &str) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
        self.stopped_at.lock().unwrap().insert(session_id.to_string(), now);
    }

    fn publish(&self, session_id: &str, event: ChatEvent) {
        self.subscribers
            .lock()
            .unwrap()
            .retain(|tx| tx.send((session_id.to_string(), event.clone())).is_ok());
    }

    fn send_line(&self, session_id: &str, line: String) -> Result<(), AppError> {
        let running = self.running.lock().unwrap();
        let entry = running
            .get(session_id)
            .ok_or_else(|| AppError::Process("세션 프로세스가 없습니다.".into()))?;
        entry
            .stdin
            .send(format!("{line}\n"))
            .map_err(|_| AppError::Process("세션 프로세스가 이미 종료되었습니다.".into()))
    }

    /// 이 앱이 보낸 메시지가 되돌아온 것이면 true (목록에서 뺀다).
    fn take_echo(&self, session_id: &str, generation: u64, text: &str) -> bool {
        let mut running = self.running.lock().unwrap();
        let Some(entry) = running.get_mut(session_id).filter(|e| e.generation == generation) else {
            return false;
        };
        match entry.sent_texts.iter().position(|sent| sent == text) {
            Some(index) => {
                entry.sent_texts.drain(..=index);
                true
            }
            None => false,
        }
    }

    /// remote_control 요청의 응답 줄이면 이벤트로 바꾸고 상태를 기록한다.
    fn take_remote_control_response(&self, session_id: &str, generation: u64, line: &str) -> Option<ChatEvent> {
        let request_id = control_response_id(line)?;
        let mut running = self.running.lock().unwrap();
        let entry = running.get_mut(session_id).filter(|e| e.generation == generation)?;
        let enabled = entry.remote_control_requests.remove(&request_id)?;
        let event = decode_remote_control_response(line, enabled);
        if let ChatEvent::RemoteControl { enabled, .. } = event {
            entry.remote_control = enabled;
        }
        Some(event)
    }

    fn set_remote_control_off(&self, session_id: &str, generation: u64) {
        if let Some(entry) = self.running.lock().unwrap().get_mut(session_id) {
            if entry.generation == generation {
                entry.remote_control = false;
            }
        }
    }

    fn set_busy(&self, session_id: &str, generation: u64, busy: bool) {
        if let Some(entry) = self.running.lock().unwrap().get_mut(session_id) {
            if entry.generation == generation {
                entry.busy = busy;
            }
        }
    }
}

pub struct ClaudeProcessRepositoryImpl {
    runtime: Handle,
    shared: Arc<Shared>,
    next_generation: AtomicU64,
}

impl ClaudeProcessRepositoryImpl {
    pub fn new(runtime: Handle) -> Self {
        Self { runtime, shared: Arc::default(), next_generation: AtomicU64::new(1) }
    }
}

impl ClaudeProcessRepository for ClaudeProcessRepositoryImpl {
    fn spawn(&self, spec: SpawnSpec) -> Result<(), AppError> {
        let mut command = tokio_command(&spec.binary);
        command
            .current_dir(&spec.cwd)
            .args(["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose"])
            // Remote Control 로 다른 기기에서 보낸 메시지도 stdout 으로 받는다.
            .arg("--replay-user-messages")
            // 권한 질문을 stdout 의 control_request 로 받는다. 없으면 질문이 전부 거부된다.
            .args(["--permission-prompt-tool", "stdio"])
            .args(["--model", &spec.model])
            .args(["--append-system-prompt", &spec.append_system_prompt]);
        match spec.start {
            SessionStart::New => command.args(["--session-id", &spec.session_id]),
            SessionStart::Resume => command.args(["--resume", &spec.session_id]),
        };
        if let Some(mode) = &spec.permission_mode {
            command.args(["--permission-mode", mode]);
        }
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());

        // tokio::process 는 런타임 안에서 만들어야 한다.
        let _guard = self.runtime.enter();
        let mut child = command
            .spawn()
            .map_err(|e| AppError::Process(format!("claude 실행 실패 ({}): {e}", spec.binary)))?;

        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        let (stdin_tx, mut stdin_rx) = unbounded_channel::<String>();
        let mut stdin = child.stdin.take().expect("stdin piped");
        let stdout = child.stdout.take().expect("stdout piped");
        let stderr = child.stderr.take().expect("stderr piped");

        self.shared.running.lock().unwrap().insert(
            spec.session_id.clone(),
            Running {
                generation,
                pid: child.id(),
                stdin: stdin_tx,
                busy: false,
                model: spec.model.clone(),
                permission_mode: spec.permission_mode.clone(),
                remote_control: false,
                remote_control_requests: HashMap::new(),
                sent_texts: VecDeque::new(),
            },
        );

        self.runtime.spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let shared = self.shared.clone();
        let id = spec.session_id.clone();
        self.runtime.spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.trim().is_empty() {
                    shared.publish(&id, ChatEvent::Error { message: line });
                }
            }
        });

        let shared = self.shared.clone();
        let id = spec.session_id;
        self.runtime.spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(event) = shared.take_remote_control_response(&id, generation, &line) {
                    shared.publish(&id, event);
                    continue;
                }
                if let Some((request_id, subtype)) = unsupported_control_request(&line) {
                    let message = format!("Claude Viewer 가 아직 지원하지 않는 요청입니다: {subtype}");
                    let _ = shared.send_line(&id, encode_control_error(&request_id, &message));
                    shared.publish(&id, ChatEvent::Error { message });
                    continue;
                }
                for event in decode_line(&line) {
                    match event {
                        ChatEvent::Result { .. } => shared.set_busy(&id, generation, false),
                        // result 직후에 도착한 메시지는 새 턴이 된다. 출력이 다시 오면 busy 로 되돌린다.
                        ChatEvent::AssistantText { .. } | ChatEvent::Thinking { .. } | ChatEvent::ToolUse { .. } => {
                            shared.set_busy(&id, generation, true)
                        }
                        ChatEvent::User { ref text } if shared.take_echo(&id, generation, text) => continue,
                        ChatEvent::RemoteControl { .. } => shared.set_remote_control_off(&id, generation),
                        _ => {}
                    }
                    shared.publish(&id, event);
                }
            }
            let code = child.wait().await.ok().and_then(|status| status.code());
            let aborted = {
                let mut aborted = shared.aborted.lock().unwrap();
                let was = aborted.contains(&generation);
                aborted.retain(|g| *g != generation);
                was
            };
            {
                let mut running = shared.running.lock().unwrap();
                if running.get(&id).map_or(false, |entry| entry.generation == generation) {
                    running.remove(&id);
                    shared.mark_stopped(&id);
                }
            }
            shared.publish(&id, ChatEvent::Exited { code, aborted });
        });
        Ok(())
    }

    fn write_stdin(&self, session_id: &str, text: &str) -> Result<(), AppError> {
        let mut running = self.shared.running.lock().unwrap();
        let entry = running
            .get_mut(session_id)
            .ok_or_else(|| AppError::Process("세션 프로세스가 없습니다.".into()))?;
        entry
            .stdin
            .send(format!("{}\n", encode_user_message(text)))
            .map_err(|_| AppError::Process("세션 프로세스가 이미 종료되었습니다.".into()))?;
        entry.busy = true;
        entry.sent_texts.push_back(text.trim().to_string());
        // 되돌아오지 않는 메시지(슬래시 명령 등)가 쌓이지 않게 한다.
        while entry.sent_texts.len() > 32 {
            entry.sent_texts.pop_front();
        }
        Ok(())
    }

    fn respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        allow: bool,
        updated_permissions: Option<&str>,
    ) -> Result<(), AppError> {
        self.shared.send_line(session_id, encode_permission_response(request_id, allow, updated_permissions))
    }

    fn answer_question(
        &self,
        session_id: &str,
        request_id: &str,
        input: &str,
        answers: &[(String, String)],
    ) -> Result<(), AppError> {
        self.shared.send_line(session_id, encode_question_answer(request_id, input, answers))
    }

    fn set_remote_control(&self, session_id: &str, enabled: bool) -> Result<(), AppError> {
        let request_id = format!("claude_viewer_rc_{}", self.shared.next_request.fetch_add(1, Ordering::Relaxed));
        let mut running = self.shared.running.lock().unwrap();
        let entry = running
            .get_mut(session_id)
            .ok_or_else(|| AppError::Process("세션 프로세스가 없습니다.".into()))?;
        entry
            .stdin
            .send(format!("{}\n", encode_remote_control(&request_id, enabled)))
            .map_err(|_| AppError::Process("세션 프로세스가 이미 종료되었습니다.".into()))?;
        entry.remote_control_requests.insert(request_id, enabled);
        Ok(())
    }

    fn kill(&self, session_id: &str) -> Result<(), AppError> {
        let removed = self.shared.running.lock().unwrap().remove(session_id);
        if let Some(entry) = removed {
            self.shared.mark_stopped(session_id);
            self.shared.aborted.lock().unwrap().push(entry.generation);
            if let Some(pid) = entry.pid {
                kill_tree(pid);
            }
        }
        Ok(())
    }

    fn kill_all(&self) {
        let pids: Vec<u32> =
            self.shared.running.lock().unwrap().drain().filter_map(|(_, entry)| entry.pid).collect();
        for pid in pids {
            kill_tree(pid);
        }
    }

    fn status(&self, session_id: &str) -> Option<ProcessStatus> {
        self.shared
            .running
            .lock()
            .unwrap()
            .get(session_id)
            .map(|entry| ProcessStatus {
                busy: entry.busy,
                model: entry.model.clone(),
                permission_mode: entry.permission_mode.clone(),
                remote_control: entry.remote_control,
            })
    }

    fn stopped_at(&self, session_id: &str) -> Option<f64> {
        self.shared.stopped_at.lock().unwrap().get(session_id).copied()
    }

    fn subscribe(&self) -> Receiver<(String, ChatEvent)> {
        let (tx, rx) = channel();
        self.shared.subscribers.lock().unwrap().push(tx);
        rx
    }
}
