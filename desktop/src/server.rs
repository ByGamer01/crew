//! The `crew serve` child process and a minimal HTTP client for its local API.

use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

pub fn http(port: u16, method: &str, path: &str, body: Option<&str>) -> Result<String, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(6)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(6)));
    let request = match body {
        Some(b) => format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}",
            b.len()
        ),
        None => format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
    };
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let raw = &buf[..];
    let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("bad response".into());
    };
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let rest = &raw[split + 4..];
    if !(head.starts_with("HTTP/1.1 2") || head.starts_with("HTTP/1.0 2")) {
        let status = head.lines().next().unwrap_or("");
        return Err(format!("{status} {}", String::from_utf8_lossy(rest)));
    }
    // The server always sends Content-Length, never chunks.
    Ok(String::from_utf8_lossy(rest).into_owned())
}

pub struct Server {
    child: Child,
    pub port: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        // The server was spawned as its own process-group leader, so
        // signalling the group takes down the whole tree with the window:
        // the node server, the agent CLIs it is running mid-round (claude,
        // agy, codex…) and anything they spawned. Graceful SIGTERM first,
        // then force it if the tree is still alive after two seconds.
        #[cfg(unix)]
        {
            let pgid = self.child.id() as i32;
            unsafe {
                libc::kill(-pgid, libc::SIGTERM);
            }
        }
        #[cfg(not(unix))]
        let _ = self.child.kill();

        // Node leaves quickly; its agents may not, so the group SIGKILL always follows.
        for _ in 0..20 {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                _ => thread::sleep(Duration::from_millis(100)),
            }
        }

        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn bundled_cli(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let contents = exe.parent()?.parent()?;
    let cli = contents.join("Resources/src/cli.ts");
    cli.is_file().then_some(cli)
}

fn cli_path() -> String {
    // An explicit override wins; a shipped app then uses its own Resources,
    // and a development build falls back to the checkout that compiled it.
    if let Ok(path) = std::env::var("CREW_CLI") {
        return path;
    }
    if let Some(path) = std::env::current_exe().ok().and_then(|exe| bundled_cli(&exe)) {
        return path.to_string_lossy().into_owned();
    }
    concat!(env!("CARGO_MANIFEST_DIR"), "/../src/cli.ts").to_string()
}

pub fn spawn_server(repo: &str) -> Result<Server, String> {
    // New process group: killing the group on window close also kills the
    // agent CLIs the server spawns mid-run instead of orphaning them.
    #[cfg(unix)]
    let mut command = {
        use std::os::unix::process::CommandExt;
        let mut command = Command::new("node");
        command.process_group(0);
        command
    };
    #[cfg(not(unix))]
    let mut command = Command::new("node");

    let mut child = command
        .arg(cli_path())
        .args(["serve", "--port", "0"])
        .current_dir(repo)
        // The server watches this pipe: when the window dies, even by SIGKILL, it ends.
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("could not run `node` (is it installed?): {e}"))?;

    // The server prints one JSON line with the URL, then keeps talking to
    // stdout (round logs). Read the line we need, then keep draining so the
    // pipe never fills and blocks the server.
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "no stdout".to_string())?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                if let Some(p) = v.get("port").and_then(|p| p.as_u64()) {
                    let _ = tx.send(p as u16);
                }
            }
        }
    });

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut port: Option<u16> = None;
    while Instant::now() < deadline {
        if let Ok(p) = rx.try_recv() {
            port = Some(p);
            break;
        }
        if let Ok(Some(_)) = child.try_wait() {
            return Err("crew serve exited before printing its URL".into());
        }
        thread::sleep(Duration::from_millis(50));
    }
    let Some(port) = port else {
        return Err("crew serve did not report a port in 20s".into());
    };
    Ok(Server { child, port })
}


pub fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::bundled_cli;
    use std::fs;

    #[test]
    fn bundled_cli_uses_the_app_not_the_build_checkout() {
        let root = std::env::temp_dir().join(format!("crew-bundled-cli-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let exe = root.join("Contents/MacOS/crew-desktop");
        assert_eq!(bundled_cli(&exe), None, "a development binary has no bundled CLI");

        let cli = root.join("Contents/Resources/src/cli.ts");
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        fs::write(&cli, "// bundled test CLI").unwrap();
        assert_eq!(bundled_cli(&exe), Some(cli), "the app reads its own Resources");
        fs::remove_dir_all(root).unwrap();
    }
}
