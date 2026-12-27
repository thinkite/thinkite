//! The SQLite database. One thread owns the connection, so changes happen strictly one after another.

use std::fs::{OpenOptions, Permissions};
use std::ops::Deref;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use anyhow::{Context, ensure};
use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, Transaction, TransactionBehavior, params};

use crate::error::{Result, crash};
use crate::event::{Bus, Durable, Event};
use crate::id;
use crate::paths::Paths;
use crate::pause;

/// Raise this when `schema.sql` changes, and add the step from the old version to `prepare`.
const VERSION: i64 = 1;

#[derive(Clone)]
pub struct Database {
    connection: tokio_rusqlite::Connection,
    bus: Bus,
    /// Where opencode keeps the files of messages.
    media: PathBuf,
    waker: Arc<OnceLock<Waker>>,
}

/// Hears which sessions have rung once that is stored.
type Waker = Box<dyn Fn(&str) + Send + Sync>;

impl Database {
    pub async fn open(paths: &Paths, bus: Bus) -> anyhow::Result<Self> {
        let path = &paths.database;
        if let Some(folder) = path.parent() {
            std::fs::create_dir_all(folder)?;
        }
        // Conversations are private: only the user may read the file.
        OpenOptions::new().create(true).append(true).mode(0o600).open(path)?;
        let connection = tokio_rusqlite::Connection::open(path).await.with_context(|| format!("{}", path.display()))?;
        let media = paths.data.join("blobs");
        let folder = media.clone();
        let prepare = move |connection: &mut Connection| prepare(connection, folder);
        connection.call(move |connection| prepare(connection).map_err(crate::error::Error::Internal)).await?;
        Ok(Self { connection, bus, media, waker: Arc::default() })
    }

    pub fn on_ring(&self, waker: impl Fn(&str) + Send + Sync + 'static) {
        assert!(self.waker.set(Box::new(waker)).is_ok(), "somebody listens already");
    }

    /// Waits for running changes and leaves a single tidy file behind.
    pub async fn close(self) {
        if let Err(error) = self.connection.close().await {
            tracing::warn!(%error, "the database was not closed properly");
        }
    }

    pub async fn read<T: Send + 'static>(
        &self,
        read: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        pause::sway().await;
        let found = self.connection.call(move |connection| guard(|| read(connection))).await;
        pause::sway().await;
        Ok(found?)
    }

    /// Runs `change` in one transaction. Its events go out only once everything is stored, in the order of the changes.
    pub async fn write<T: Send + 'static>(
        &self,
        change: impl FnOnce(&mut Write) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (bus, media, waker) = (self.bus.clone(), self.media.clone(), self.waker.clone());
        let run = move |connection: &mut Connection| {
            let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut write = Write { transaction, events: vec![], forgotten: vec![], rung: vec![] };
            let result = change(&mut write)?;
            let Write { transaction, events, forgotten, rung } = write;
            let mut unused = vec![];
            for hash in forgotten {
                if !transaction.prepare_cached("SELECT 1 FROM blob_v2 WHERE hash = ?1")?.exists([&hash])? {
                    unused.push(media.join(hash));
                }
            }
            transaction.commit()?;
            unused.iter().for_each(|file| remove_file(file));
            events.into_iter().for_each(|event| bus.publish(event));
            // Here, because whoever asked for the change may have gone away.
            if let Some(wake) = waker.get() {
                rung.iter().for_each(|session| wake(session));
            }
            Ok(result)
        };
        pause::sway().await;
        let done = self.connection.call(move |connection| guard(|| run(connection))).await;
        pause::sway().await;
        Ok(done?)
    }
}

/// There is one thread for the database. It has to outlive our mistakes, or nothing could be stored any more.
fn guard<T>(work: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(work)).unwrap_or_else(|_| Err(crash()))
}

/// opencode writes these files so that nobody changes them by mistake.
fn remove_file(path: &Path) {
    let _ = std::fs::set_permissions(path, Permissions::from_mode(0o600));
    if let Err(error) = std::fs::remove_file(path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(%error, "{} was not removed", path.display());
    }
}

/// An open transaction and the events that tell about it.
pub struct Write<'c> {
    transaction: Transaction<'c>,
    events: Vec<Event>,
    /// Files that may go once everything is stored.
    forgotten: Vec<String>,
    /// Sessions that have something to do once it is stored.
    rung: Vec<String>,
}

impl Deref for Write<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        &self.transaction
    }
}

impl Write<'_> {
    /// Takes the next number in the history of `aggregate`, a session or a project.
    pub fn number(&self, aggregate: &str) -> Result<i64> {
        // A lost number must not be given out again while something still has it.
        let query = if aggregate.starts_with("ses_") {
            "INSERT INTO event_sequence (aggregate_id, seq) SELECT ?1, 1 + MAX(
                 COALESCE((SELECT seq FROM event_sequence WHERE aggregate_id = ?1), -1),
                 COALESCE((SELECT MAX(seq) FROM event WHERE aggregate_id = ?1), -1),
                 COALESCE((SELECT MAX(seq) FROM session_message WHERE session_id = ?1), -1),
                 COALESCE((SELECT MAX(enqueued_seq) FROM session_inbox WHERE session_id = ?1), -1)) WHERE TRUE
             ON CONFLICT (aggregate_id) DO UPDATE SET seq = excluded.seq RETURNING seq"
        } else {
            "INSERT INTO event_sequence (aggregate_id, seq) VALUES (?1, 0)
             ON CONFLICT (aggregate_id) DO UPDATE SET seq = seq + 1 RETURNING seq"
        };
        Ok(self.transaction.prepare_cached(query)?.query_row([aggregate], |row| row.get(0))?)
    }

    /// Leaves out the next `count` numbers.
    pub fn skip(&self, aggregate: &str, count: usize) -> Result<()> {
        let query = "UPDATE event_sequence SET seq = seq + ?2 WHERE aggregate_id = ?1";
        self.transaction.execute(query, params![aggregate, count as i64])?;
        Ok(())
    }

    /// Gives `event` the next number in the history of `aggregate` and returns the number.
    pub fn record(&mut self, aggregate: &str, version: u32, event: Event) -> Result<i64> {
        let seq = self.number(aggregate)?;
        self.announce(Event { durable: Some(Durable { aggregate: aggregate.to_owned(), seq, version }), ..event });
        Ok(seq)
    }

    /// The number of the last event of `aggregate`.
    pub fn last_number(&self, aggregate: &str) -> Result<i64> {
        let query = "SELECT seq FROM event_sequence WHERE aggregate_id = ?1";
        Ok(self.transaction.query_row(query, [aggregate], |row| row.get(0))?)
    }

    /// Removes the file of a message from the disk, unless another message has the same.
    pub fn forget(&mut self, hash: String) {
        self.forgotten.push(hash);
    }

    /// Somebody should look at this session once everything is stored.
    pub fn rang(&mut self, session: &str) {
        self.rung.push(session.to_owned());
    }

    /// An event without a place in a history.
    pub fn announce(&mut self, event: Event) {
        self.events.push(event);
    }
}

fn is_empty(connection: &Connection) -> rusqlite::Result<bool> {
    connection.query_row("SELECT NOT EXISTS (SELECT 1 FROM sqlite_schema)", [], |row| row.get(0))
}

fn prepare(connection: &mut Connection, media: PathBuf) -> anyhow::Result<()> {
    ensure!(!connection.table_exists(None, "migration")?, "this is a database of opencode, which is not touched");
    connection.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;
         PRAGMA cache_size = -64000; PRAGMA foreign_keys = ON;",
    )?;
    connection.execute_batch(include_str!("live.sql"))?;
    // SQLite itself ignores case only in English letters.
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    connection.create_scalar_function("lower_all", 1, flags, |context| {
        Ok(context.get::<Option<String>>(0)?.map(|text| text.to_lowercase()))
    })?;
    // Files that opencode stores outside of the database. Their names are checked by the caller.
    connection.create_scalar_function("media_file", 1, FunctionFlags::SQLITE_UTF8, move |context| {
        Ok(std::fs::read(media.join(context.get::<String>(0)?)).ok())
    })?;
    // Nobody else may make the tables between the look and the change.
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if is_empty(&transaction)? {
        transaction.execute_batch(include_str!("schema.sql"))?;
        // opencode notes here which way of finding project icons it last used.
        transaction.execute("INSERT INTO kv VALUES ('project.icon.discovery_version', '2', ?1, ?1)", [id::now()])?;
        transaction.pragma_update(None, "user_version", VERSION)?;
    }
    let version: i64 = transaction.pragma_query_value(None, "user_version", |row| row.get(0))?;
    ensure!(version == VERSION, "the database has version {version}, but this program knows only version {VERSION}");
    transaction.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn outlives_a_mistake() {
        let connection = tokio_rusqlite::Connection::open_in_memory().await.unwrap();
        let bus = Bus::default();
        let db = Database { connection, bus, media: PathBuf::new(), waker: Arc::default() };
        let table = |write: &mut Write| Ok(write.execute_batch("CREATE TABLE fruit (name TEXT)")?);
        db.write(table).await.unwrap();
        let broken = |write: &mut Write| -> Result<()> {
            write.execute("INSERT INTO fruit VALUES ('apple')", [])?;
            panic!("a mistake")
        };
        db.write(broken).await.unwrap_err();
        db.read(|_| -> Result<()> { panic!("another mistake") }).await.unwrap_err();
        let count = |db: &Connection| Ok(db.query_row("SELECT count(*) FROM fruit", [], |row| row.get::<_, i64>(0))?);
        assert_eq!(db.read(count).await.unwrap(), 0);
    }
}
