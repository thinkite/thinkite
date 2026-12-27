//! Who works with a database. There is one server at a time. `thinkite run` may work beside it, but not on the same session.
//! The system gives a lock back however its program ends.

use std::fs::{File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};

use anyhow::{Result, bail};

/// Held for as long as the value lives.
pub struct Claim {
    _lock: File,
}

/// Beside the database, because SQLite has locks of its own on that one.
fn file(database: &Path, who: &str) -> io::Result<File> {
    if let Some(folder) = database.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let mut name = database.as_os_str().to_owned();
    name.push(format!(".{who}.lock"));
    File::options().create(true).truncate(false).write(true).open(PathBuf::from(name))
}

/// For the only server.
pub fn serve(database: &Path) -> Result<Claim> {
    let lock = file(database, "server")?;
    match lock.try_lock() {
        Ok(()) => Ok(Claim { _lock: lock }),
        Err(TryLockError::WouldBlock) => {
            bail!("another thinkite already works with {}. `thinkite stop` ends it", database.display())
        }
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// Whether there is a server.
pub fn is_served(database: &Path) -> Result<bool> {
    match file(database, "server")?.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(TryLockError::WouldBlock) => Ok(true),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// For one of many runs. Waits while a server looks for work that was cut off.
pub fn run(database: &Path) -> Result<Claim> {
    let lock = file(database, "run")?;
    lock.lock_shared()?;
    Ok(Claim { _lock: lock })
}

/// For a server that wants to continue what was cut off. Nothing while there are runs, because their work looks the same.
pub fn resume(database: &Path) -> Result<Option<Claim>> {
    let lock = file(database, "run")?;
    match lock.try_lock() {
        Ok(()) => Ok(Some(Claim { _lock: lock })),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_server_and_many_runs() {
        let folder = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&folder).unwrap();
        let database = folder.join("a.db");
        assert!(!is_served(&database).unwrap());
        let server = serve(&database).unwrap();
        assert!(is_served(&database).unwrap());
        assert!(serve(&database).is_err());
        serve(&folder.join("b.db")).unwrap();
        drop(server);
        serve(&database).unwrap();

        let runs = [run(&database).unwrap(), run(&database).unwrap()];
        assert!(resume(&database).unwrap().is_none());
        drop(runs);
        assert!(resume(&database).unwrap().is_some());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
