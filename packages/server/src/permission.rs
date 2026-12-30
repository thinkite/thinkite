//! Decides what a tool may do, and asks the user where the rules leave it open.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};

use regex::RegexBuilder;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use serde_with::skip_serializing_none;
use tokio::sync::oneshot;

use crate::db::Database;
use crate::error::{Error, Result};
use crate::event::{Bus, Event};
use crate::id;
use crate::project::Location;
use crate::session::{self, Effect, Rule};
use crate::tool::files::tidy;

/// Actions whose resources are paths. Like the file system of macOS, they do not tell upper from lower case.
pub const PATHS: [&str; 3] = ["external_directory", "read", "edit"];

/// Whether `text` fits `pattern`, where `*` stands for anything and `?` for one character. A pattern that ends in ` *`
/// also fits without the last word: `git *` covers plain `git`.
fn matches(text: &str, pattern: &str, ignore_case: bool) -> bool {
    let plain = |text: &str| text.replace('\\', "/");
    let mut expression = regex::escape(&plain(pattern)).replace(r"\*", ".*").replace(r"\?", ".");
    if let Some(start) = expression.strip_suffix(" .*") {
        expression = format!("{start}( .*)?");
    }
    let expression =
        RegexBuilder::new(&format!("^{expression}$")).dot_matches_new_line(true).case_insensitive(ignore_case).build();
    expression.is_ok_and(|expression| expression.is_match(&plain(text)))
}

/// The last rule that fits one of the names of a resource decides.
fn last<'r>(rules: &'r [Rule], action: &str, names: &[String]) -> Option<&'r Rule> {
    let ignore_case = cfg!(target_os = "macos") && PATHS.contains(&action);
    let fits = |rule: &Rule| names.iter().any(|name| matches(name, &rule.resource, ignore_case));
    rules.iter().rfind(|rule| matches(action, &rule.action, false) && fits(rule))
}

/// What `rules` say about all the resources together: one that is denied spoils all, and one that needs asking makes
/// the user decide. What was approved for good only answers questions, it never lifts a ban.
pub fn judge(rules: &[Rule], approved: &[Rule], action: &str, resources: &[String]) -> Effect {
    judge_names(rules, approved, action, resources.iter().map(|resource| vec![resource.clone()]))
}

/// The same in a folder: a rule may name a file there by its whole path, too.
fn judge_in(folder: &str, rules: &[Rule], approved: &[Rule], action: &str, resources: &[String]) -> Effect {
    let is_file = matches!(action, "read" | "edit");
    let names = |resource: &String| {
        let whole = (is_file && Path::new(resource).is_relative()).then(|| tidy(&Path::new(folder).join(resource)));
        [resource.clone()].into_iter().chain(whole.map(|path| path.to_string_lossy().into_owned())).collect()
    };
    judge_names(rules, approved, action, resources.iter().map(names))
}

fn judge_names(
    rules: &[Rule],
    approved: &[Rule],
    action: &str,
    resources: impl Iterator<Item = Vec<String>>,
) -> Effect {
    let effects = resources.map(|names| {
        let effect = last(rules, action, &names).map_or(Effect::Ask, |rule| rule.effect);
        match effect {
            Effect::Ask => last(approved, action, &names).map_or(Effect::Ask, |rule| rule.effect),
            decided => decided,
        }
    });
    let effects: Vec<_> = effects.collect();
    [Effect::Deny, Effect::Ask].into_iter().find(|effect| effects.contains(effect)).unwrap_or(Effect::Allow)
}

/// Every effect that `rules` could have on some resource of `action`.
fn possible(rules: &[Rule], action: &str) -> Vec<Effect> {
    let mut effects = vec![Effect::Ask];
    for rule in rules.iter().filter(|rule| matches(action, &rule.action, false)) {
        let everything = rule.resource.strip_suffix(" *").unwrap_or(&rule.resource);
        if !everything.is_empty() && everything.chars().all(|c| c == '*') {
            effects.clear();
        }
        effects.push(rule.effect);
    }
    effects
}

/// Whether the action is ruled out whatever it is applied to.
pub fn never(rules: &[Rule], action: &str) -> bool {
    possible(rules, action).iter().all(|effect| *effect == Effect::Deny)
}

/// Whether there is something the action must not be applied to.
pub fn has_ban(rules: &[Rule], action: &str) -> bool {
    possible(rules, action).contains(&Effect::Deny)
}

/// The tool call that wants something.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Source {
    #[serde(rename = "type")]
    pub kind: &'static str,
    #[serde(rename = "messageID")]
    pub message: String,
    #[serde(rename = "id")]
    pub call: String,
}

/// A question to the user.
#[skip_serializing_none]
#[derive(Debug, Clone, Serialize)]
pub struct Request {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session: String,
    pub action: String,
    pub resources: Vec<String>,
    /// What "always" would approve for good.
    pub save: Option<Vec<String>>,
    pub metadata: Option<Value>,
    pub source: Source,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Once,
    Always,
    Reject,
}

/// Why something may not be done.
#[derive(Debug, Clone, PartialEq)]
pub enum Refusal {
    /// A rule forbids this action. The model is told and goes on.
    Forbidden(String),
    /// The user said no and why. The model is told and goes on.
    Rejected(String),
    /// The user said no without a word, which stops the work.
    Declined,
    /// Nobody will answer any more.
    Cancelled,
}

type Answer = Result<(), Refusal>;

struct Pending {
    request: Request,
    asker: Asker,
    answer: oneshot::Sender<Answer>,
}

pub struct Permissions {
    db: Database,
    bus: Bus,
    pending: Mutex<VecDeque<Pending>>,
}

/// In whose name the questions are asked.
#[derive(Debug, Clone)]
pub struct Asker {
    pub session: String,
    pub project: String,
    pub location: Location,
    /// The rules of the agent. Those of the session are looked up each time, because the user may change them while the
    /// model answers.
    pub agent: Arc<[Rule]>,
    pub source: Source,
}

/// What a tool wants to do.
#[derive(Debug, Default)]
pub struct Wish<'a> {
    pub action: &'a str,
    pub resources: Vec<String>,
    pub save: Vec<String>,
    pub metadata: Option<Value>,
}

impl Permissions {
    pub fn new(db: Database, bus: Bus) -> Self {
        Self { db, bus, pending: Mutex::default() }
    }

    /// Whether the wish is granted without asking.
    pub async fn judge(&self, asker: &Asker, wish: &Wish<'_>) -> Result<Effect> {
        let (rules, approved) = self.rules(asker).await?;
        Ok(judge_in(&asker.location.directory, &rules, &approved, wish.action, &wish.resources))
    }

    /// Whether any rule forbids a part of this action.
    pub async fn has_ban(&self, asker: &Asker, action: &str) -> Result<bool> {
        Ok(has_ban(&self.rules(asker).await?.0, action))
    }

    /// The rules as they are now, and what the user approved for good.
    async fn rules(&self, asker: &Asker) -> Result<(Vec<Rule>, Vec<Rule>)> {
        let session = asker.session.clone();
        let own = self.db.read(move |db| Ok(session::get(db, &session)?.permissions)).await?;
        let own = own.into_iter().flat_map(|rules| rules.0);
        Ok((asker.agent.iter().cloned().chain(own).collect(), self.approved(&asker.project).await?))
    }

    /// Returns once the wish is granted. Dropping the future takes the question back without a word.
    pub async fn ask(&self, asker: &Asker, wish: Wish<'_>) -> Result<Answer> {
        match self.judge(asker, &wish).await? {
            Effect::Allow => return Ok(Ok(())),
            Effect::Deny => return Ok(Err(Refusal::Forbidden(wish.action.to_owned()))),
            Effect::Ask => {}
        }
        let request = Request {
            id: id::ascending("per"),
            session: asker.session.clone(),
            action: wish.action.to_owned(),
            resources: wish.resources,
            save: (!wish.save.is_empty()).then_some(wish.save),
            metadata: wish.metadata,
            source: asker.source.clone(),
        };
        let (answer, answered) = oneshot::channel();
        let event = Event::new("permission.asked", serde_json::to_value(&request)?).at(asker.location.clone());
        let taken_back = TakenBack { permissions: self, id: request.id.clone() };
        self.pending.lock().unwrap().push_back(Pending { request, asker: asker.clone(), answer });
        self.bus.publish(event);
        let answer = answered.await.unwrap_or(Err(Refusal::Cancelled));
        drop(taken_back);
        Ok(answer)
    }

    pub fn list(&self, session: &str) -> Vec<Request> {
        let pending = self.pending.lock().unwrap();
        pending.iter().map(|pending| &pending.request).filter(|request| request.session == session).cloned().collect()
    }

    /// Everything that waits for an answer.
    pub fn open(&self) -> Vec<Request> {
        self.pending.lock().unwrap().iter().map(|pending| pending.request.clone()).collect()
    }

    /// What waits for an answer in one folder.
    pub fn list_in(&self, location: &Location) -> Vec<Request> {
        let pending = self.pending.lock().unwrap();
        pending
            .iter()
            .filter(|pending| pending.asker.location == *location)
            .map(|pending| pending.request.clone())
            .collect()
    }

    pub fn find(&self, session: &str, id: &str) -> Result<Request> {
        let found = self.list(session).into_iter().find(|request| request.id == id);
        found.ok_or_else(|| Error::PermissionNotFound(id.to_owned()))
    }

    pub async fn reply(&self, session: &str, id: &str, decision: Decision, message: Option<String>) -> Result<()> {
        self.find(session, id)?;
        let Some(first) = self.take(|pending| pending.request.id == id).pop() else {
            return Err(Error::PermissionNotFound(id.to_owned()));
        };
        let (project, source) = (first.asker.project.clone(), first.request.source.message.clone());
        let save = first.request.save.clone().filter(|_| decision == Decision::Always);
        if let Some(save) = &save {
            let (project, action, save) = (project.clone(), first.request.action.clone(), save.clone());
            self.db.write(move |write| approve(write, &project, &action, &save)).await?;
        }
        let refusal = || match &message {
            Some(message) if !message.is_empty() => Refusal::Rejected(message.clone()),
            _ => Refusal::Declined,
        };
        if decision == Decision::Reject {
            self.answer(first, decision, Err(refusal()));
            // The model asked for these together, so a no is meant for all of them.
            let others = self.take(|other| other.request.session == session && other.request.source.message == source);
            others.into_iter().for_each(|other| self.answer(other, decision, Err(refusal())));
            return Ok(());
        }
        self.answer(first, decision, Ok(()));
        if save.is_some() {
            let same = |other: &&Pending| other.asker.project == project;
            let others: Vec<_> = {
                let pending = self.pending.lock().unwrap();
                pending.iter().filter(same).map(|other| (other.asker.clone(), other.request.clone())).collect()
            };
            for (asker, Request { id, action, resources, .. }) in others {
                // One that belongs to a session that is gone is none of ours.
                let Ok((rules, approved)) = self.rules(&asker).await else { continue };
                if judge_in(&asker.location.directory, &rules, &approved, &action, &resources) == Effect::Allow {
                    let now_fine = self.take(|other| other.request.id == id);
                    now_fine.into_iter().for_each(|other| self.answer(other, decision, Ok(())));
                }
            }
        }
        Ok(())
    }

    /// Refuses everything a session waits for, because the session is going away.
    pub fn reject_all(&self, session: &str) {
        let waiting = self.take(|pending| pending.request.session == session);
        waiting.into_iter().for_each(|pending| self.answer(pending, Decision::Reject, Err(Refusal::Cancelled)));
    }

    fn take(&self, wanted: impl Fn(&Pending) -> bool) -> Vec<Pending> {
        let mut pending = self.pending.lock().unwrap();
        let (taken, kept) = pending.drain(..).partition(|pending| wanted(pending));
        *pending = kept;
        Vec::from(taken)
    }

    fn answer(&self, pending: Pending, decision: Decision, answer: Answer) {
        let data = json!({
            "sessionID": pending.request.session, "requestID": pending.request.id, "reply": decision,
        });
        self.bus.publish(Event::new("permission.replied", data).at(pending.asker.location));
        // Fails only when the tool was stopped in the meantime.
        let _ = pending.answer.send(answer);
    }

    async fn approved(&self, project: &str) -> Result<Vec<Rule>> {
        let rule = |saved: Saved| Rule { action: saved.action, resource: saved.resource, effect: Effect::Allow };
        Ok(self.saved(project).await?.into_iter().map(rule).collect())
    }

    /// What the user approved for good in this project.
    pub async fn saved(&self, project: &str) -> Result<Vec<Saved>> {
        let project = project.to_owned();
        let read = move |db: &Connection| {
            let mut statement =
                db.prepare_cached(&format!("{SAVED} WHERE project_id = ?1 ORDER BY action, resource, id"))?;
            Ok(statement.query_map([project], saved)?.collect::<Result<_, _>>()?)
        };
        self.db.read(read).await
    }

    pub async fn change_saved(&self, id: String, change: ChangeSaved) -> Result<Saved> {
        let write = move |write: &mut crate::db::Write| {
            let find = |id: &str| write.query_row(&format!("{SAVED} WHERE id = ?1"), [id], saved).optional();
            let Some(old) = find(&id)? else { return Err(Error::PermissionSavedNotFound(id)) };
            let action = change.action.unwrap_or(old.action);
            let resource = change.resource.unwrap_or(old.resource);
            let taken: bool = write.query_row(
                    "SELECT EXISTS (SELECT 1 FROM permission WHERE project_id = ?1 AND action = ?2 AND resource = ?3 AND id <> ?4)",
                    params![old.project, action, resource, id],
                    |row| row.get(0),
                )?;
            if taken {
                let message = format!("A saved permission already allows {action} for {resource}");
                return Err(Error::Conflict { message, resource: id });
            }
            write.execute(
                "UPDATE permission SET action = ?2, resource = ?3, time_updated = ?4 WHERE id = ?1",
                params![id, action, resource, id::now()],
            )?;
            find(&id)?.ok_or(Error::PermissionSavedNotFound(id))
        };
        self.db.write(write).await
    }

    pub async fn remove_saved(&self, id: String) -> Result<()> {
        self.db.write(move |write| Ok(write.execute("DELETE FROM permission WHERE id = ?1", [id]).map(drop)?)).await
    }
}

/// Removes a question that nobody waits for any more.
struct TakenBack<'a> {
    permissions: &'a Permissions,
    id: String,
}

impl Drop for TakenBack<'_> {
    fn drop(&mut self) {
        self.permissions.take(|pending| pending.request.id == self.id);
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Saved {
    id: String,
    #[serde(rename = "projectID")]
    project: String,
    action: String,
    resource: String,
    time: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename = "object")]
pub struct ChangeSaved {
    action: Option<String>,
    resource: Option<String>,
}

const SAVED: &str = "SELECT id, project_id, action, resource, time_created, time_updated FROM permission";

fn saved(row: &Row) -> rusqlite::Result<Saved> {
    Ok(Saved {
        id: row.get(0)?,
        project: row.get(1)?,
        action: row.get(2)?,
        resource: row.get(3)?,
        time: json!({"created": row.get::<_, i64>(4)?, "updated": row.get::<_, i64>(5)?}),
    })
}

fn approve(db: &Connection, project: &str, action: &str, resources: &[String]) -> Result<()> {
    let mut statement = db.prepare_cached(
        "INSERT INTO permission (id, project_id, action, resource, time_created, time_updated)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT DO NOTHING",
    )?;
    for resource in resources {
        statement.execute(params![id::ascending("psv"), project, action, resource, id::now()])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(action: &str, resource: &str, effect: Effect) -> Rule {
        Rule { action: action.to_owned(), resource: resource.to_owned(), effect }
    }

    #[test]
    fn patterns() {
        assert!(matches("git status", "git *", false));
        assert!(matches("git", "git *", false));
        assert!(!matches("gitk", "git *", false));
        assert!(matches("a\nb", "a*", false));
        assert!(matches("src/A.TS", "src/?.ts", true));
        assert!(!matches("src/a+ts", "src/a.ts", false));
    }

    #[test]
    fn the_last_rule_decides_and_bans_win() {
        let rules =
            [rule("*", "*", Effect::Allow), rule("shell", "*", Effect::Ask), rule("shell", "rm *", Effect::Deny)];
        let approved = [rule("shell", "echo *", Effect::Allow), rule("shell", "rm *", Effect::Allow)];
        let ask = |commands: &[&str]| {
            judge(&rules, &approved, "shell", &commands.iter().map(|command| (*command).to_owned()).collect::<Vec<_>>())
        };
        assert_eq!(ask(&["echo hi"]), Effect::Allow);
        assert_eq!(ask(&["echo hi", "ls"]), Effect::Ask);
        assert_eq!(ask(&["ls", "rm -rf /"]), Effect::Deny);
        assert!(has_ban(&rules, "shell") && !never(&rules, "shell") && !has_ban(&rules, "read"));
        assert!(never(&[rule("*", "*", Effect::Deny)], "edit"));
    }

    #[test]
    fn a_rule_may_name_the_whole_path() {
        let rules = [
            rule("*", "*", Effect::Allow),
            rule("edit", "/work/app/secret/*", Effect::Deny),
            rule("read", "/work/shared/*", Effect::Deny),
        ];
        let ask = |action: &str, name: &str| judge_in("/work/app", &rules, &[], action, &[name.to_owned()]);
        assert_eq!(ask("edit", "secret/key"), Effect::Deny);
        assert_eq!(ask("edit", "src/key"), Effect::Allow);
        assert_eq!(ask("read", "../shared/a"), Effect::Deny);
        assert_eq!(ask("shell", "secret/key"), Effect::Allow);
    }
}
