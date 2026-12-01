use crate::{Error, Result};
use futures::StreamExt;
use std::{
    os::unix::fs::PermissionsExt,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    sync::Notify,
    task::JoinHandle,
};

pub type OutputCallback = Arc<dyn Fn(String) + Send + Sync + 'static>;

#[derive(Clone)]
pub struct CommandOptions {
    pub timeout: Duration,
    pub max_buffer_bytes: usize,
    pub on_stdout: Option<OutputCallback>,
    pub on_stderr: Option<OutputCallback>,
    pub env: Vec<(String, String)>,
}

impl Default for CommandOptions {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(120),
            max_buffer_bytes: 24 * 1024 * 1024,
            on_stdout: None,
            on_stderr: None,
            env: Vec::new(),
        }
    }
}

impl CommandOptions {
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn with_max_buffer(mut self, max_buffer_bytes: usize) -> Self {
        self.max_buffer_bytes = max_buffer_bytes;
        self
    }

    pub fn on_stdout(mut self, callback: impl Fn(String) + Send + Sync + 'static) -> Self {
        self.on_stdout = Some(Arc::new(callback));
        self
    }

    pub fn on_stderr(mut self, callback: impl Fn(String) + Send + Sync + 'static) -> Self {
        self.on_stderr = Some(Arc::new(callback));
        self
    }
}

#[derive(Clone, Debug, Default)]
pub struct CommandResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub max_buffer_exceeded: bool,
}

async fn read_stream<R>(
    mut reader: R,
    used_bytes: Arc<AtomicUsize>,
    max_bytes: usize,
    exceeded: Arc<AtomicBool>,
    terminate: Arc<Notify>,
    callback: Option<OutputCallback>,
) -> String
where
    R: AsyncReadExt + Unpin,
{
    let mut output = String::new();
    let mut buffer = [0_u8; 16 * 1024];

    loop {
        let read = reader.read(&mut buffer).await;
        let count = match read {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };

        if exceeded.load(Ordering::Acquire) {
            continue;
        }

        let mut current = used_bytes.load(Ordering::Acquire);
        let accepted = loop {
            if current.saturating_add(count) > max_bytes {
                break false;
            }
            match used_bytes.compare_exchange_weak(
                current,
                current + count,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break true,
                Err(updated) => current = updated,
            }
        };

        if !accepted {
            exceeded.store(true, Ordering::Release);
            terminate.notify_one();
            continue;
        }

        let text = String::from_utf8_lossy(&buffer[..count]).into_owned();
        if let Some(callback) = &callback {
            callback(text.clone());
        }
        output.push_str(&text);
    }

    output
}

async fn terminate_process_group(child: &mut Child) {
    let Some(pid) = child.id() else {
        return;
    };

    // Der Kindprozess wurde in einer eigenen Prozessgruppe gestartet.
    unsafe {
        libc::kill(-(pid as i32), libc::SIGTERM);
    }

    if tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .is_err()
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = child.wait().await;
    }
}

pub async fn run_command(
    program: impl AsRef<Path>,
    args: &[String],
    options: CommandOptions,
) -> Result<CommandResult> {
    let program = program.as_ref();
    let mut command = Command::new(program);
    command
        .args(args)
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in options.env {
        command.env(key, value);
    }
    command.as_std_mut().process_group(0);

    let mut child = command.spawn().map_err(|error| {
        Error::Message(format!(
            "{} konnte nicht gestartet werden: {error}",
            program.display()
        ))
    })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::message("Stdout des Kindprozesses fehlt."))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| Error::message("Stderr des Kindprozesses fehlt."))?;

    let used_bytes = Arc::new(AtomicUsize::new(0));
    let exceeded = Arc::new(AtomicBool::new(false));
    let terminate = Arc::new(Notify::new());

    let stdout_task: JoinHandle<String> = tokio::spawn(read_stream(
        stdout,
        Arc::clone(&used_bytes),
        options.max_buffer_bytes,
        Arc::clone(&exceeded),
        Arc::clone(&terminate),
        options.on_stdout,
    ));
    let stderr_task: JoinHandle<String> = tokio::spawn(read_stream(
        stderr,
        Arc::clone(&used_bytes),
        options.max_buffer_bytes,
        Arc::clone(&exceeded),
        Arc::clone(&terminate),
        options.on_stderr,
    ));

    let mut timed_out = false;
    tokio::select! {
        result = child.wait() => {
            if result.is_err() && !exceeded.load(Ordering::Acquire) {
                let _ = terminate_process_group(&mut child).await;
            }
        }
        () = tokio::time::sleep(options.timeout) => {
            timed_out = true;
            terminate_process_group(&mut child).await;
        }
        () = terminate.notified() => {
            terminate_process_group(&mut child).await;
        }
    }

    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    let status = child.try_wait().ok().flatten();

    Ok(CommandResult {
        code: status.and_then(|status| status.code()),
        stdout,
        stderr,
        timed_out,
        max_buffer_exceeded: exceeded.load(Ordering::Acquire),
    })
}

pub async fn run_successful(
    program: impl AsRef<Path>,
    args: &[String],
    options: CommandOptions,
) -> Result<CommandResult> {
    let program = program.as_ref().to_path_buf();
    let result = run_command(&program, args, options).await?;
    if result.timed_out {
        return Err(Error::Timeout(program.display().to_string()));
    }
    if result.max_buffer_exceeded {
        return Err(Error::BufferLimit(program.display().to_string()));
    }
    if result.code != Some(0) {
        let message = result.stderr.trim();
        let message = if message.is_empty() {
            result.stdout.trim()
        } else {
            message
        };
        let message = if message.is_empty() {
            format!("Exit-Code {:?}", result.code)
        } else {
            message.to_string()
        };
        return Err(Error::Command(message));
    }
    Ok(result)
}

pub async fn command_exists(command: impl AsRef<Path>) -> bool {
    let path = command.as_ref();
    if path.is_absolute() {
        return tokio::fs::metadata(path)
            .await
            .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false);
    }

    let Some(path_env) = std::env::var_os("PATH") else {
        return false;
    };
    for directory in std::env::split_paths(&path_env) {
        let candidate: PathBuf = directory.join(path);
        if let Ok(metadata) = tokio::fs::metadata(&candidate).await
            && metadata.is_file()
            && metadata.permissions().mode() & 0o111 != 0
        {
            return true;
        }
    }
    false
}

pub fn is_pkexec_cancelled(error: &Error) -> bool {
    let detail = error.to_string();
    ["126", "127", "dismiss", "cancel", "abort"]
        .iter()
        .any(|needle| detail.to_ascii_lowercase().contains(needle))
}

pub async fn map_concurrent<T, R, F, Fut>(items: Vec<T>, concurrency: usize, mapper: F) -> Vec<R>
where
    T: Send,
    R: Send,
    F: FnMut(T) -> Fut,
    Fut: std::future::Future<Output = R>,
{
    futures::stream::iter(items.into_iter().map(mapper))
        .buffered(concurrency.max(1))
        .collect()
        .await
}
