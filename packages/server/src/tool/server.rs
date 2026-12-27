//! Shows the user a web page or an API on this computer, and starts it if it does not run yet.

use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};

use super::files::{Kind, Target};
use super::shell::{approve, check_folder, launch};
use super::{Call, Failure, Output, Tool, fields};
use crate::hosting::{Hosted, answers};
use crate::shell::ending::{Ending, capture};
use crate::shell::{Info, Running};

/// How long to wait for an answer. Some servers compile first.
const START: Duration = Duration::from_secs(10);
const GLANCE: Duration = Duration::from_millis(100);

#[derive(Deserialize)]
#[serde(rename = "object")]
struct Input {
    name: String,
    port: u16,
    command: Option<String>,
    workdir: Option<String>,
}

pub struct Server;

#[async_trait]
impl Tool for Server {
    fn name(&self) -> &'static str {
        "server"
    }

    async fn run(&self, call: &Call<'_>, input: Value) -> Result<Output, Failure> {
        let Input { name, port, command, workdir } = call.arguments(self.name(), input)?;
        let hosting = &call.turn.engine.hosting;
        let here = &call.turn.log.location;
        let old = hosting.find(here, &name);
        let hosted =
            |running| Hosted::new(name.clone(), port, here.clone(), call.turn.log.session.to_string(), running);
        let Some(command) = command else {
            if !answers(port).await {
                let text = format!("Nothing answers on port {port}. Pass a command to start {name}.");
                return Err(Failure::new(text));
            }
            // It may have started on another port than it was meant to.
            let running = old.and_then(|old| old.runs().cloned());
            let info = running.as_ref().map(Running::info);
            hosting.put(hosted(running));
            return Ok(shown(&name, port, info.as_ref()));
        };

        let folder = Target::new(call.turn, workdir.as_deref().unwrap_or("."), call.turn.here(), Kind::Folder);
        approve(call, &command, &folder).await?;
        check_folder(&folder)?;
        if let Some(running) = old.as_ref().and_then(Hosted::runs) {
            let info = running.info();
            if info.command == command && info.cwd == folder.path && answers(port).await {
                return Ok(shown(&name, port, Some(&info)));
            }
            running.stop();
            running.finished().await;
        }
        if answers(port).await {
            return Err(Failure::new(format!(
                "Port {port} is taken, so {name} was not started. If {name} runs there already, call server without a \
                 command. Otherwise choose another port."
            )));
        }
        let running = launch(call, command, folder.path, true, None)?;
        hosting.put(hosted(Some(running.clone())));
        let answered = async {
            while !answers(port).await {
                tokio::time::sleep(GLANCE).await;
            }
        };
        tokio::select! {
            () = answered => Ok(shown(&name, port, Some(&running.info()))),
            info = running.finished() => {
                let ending = Ending::read(&info, None).await.full_text();
                Err(Failure::new(format!("{name} ended right away.\n\n{ending}")))
            }
            () = tokio::time::sleep(START) => Ok(silent(&name, port, &running.info()).await),
        }
    }
}

fn place(info: &Info) -> String {
    let pid = info.pid.map(|pid| format!("PID: {pid}\n")).unwrap_or_default();
    format!("{pid}Output is streaming to: {}", info.file.display())
}

fn result(text: String, port: u16) -> Output {
    Output { metadata: fields(json!({"port": port})), ..Output::text(text) }
}

fn shown(name: &str, port: u16, info: Option<&Info>) -> Output {
    let place = info.map(|info| format!("\n{}", place(info))).unwrap_or_default();
    result(
        format!("The user can open {name} at http://localhost:{port}/, also from Thinkite on their phone.{place}"),
        port,
    )
}

async fn silent(name: &str, port: u16, info: &Info) -> Output {
    let (output, _) = capture(info).await;
    let output = if output.is_empty() { "(nothing)" } else { &output };
    let text = format!(
        "{name} runs, but nothing answers on port {port} yet. If it took another port, call server again with that port \
         and without a command, or the user cannot open it.\n{}\n\nOutput so far:\n{output}",
        place(info)
    );
    result(text, port)
}
