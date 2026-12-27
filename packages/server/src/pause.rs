//! Places where a test can hold the server, so that it decides what happens first. Only builds with the feature `pauses`
//! have them.

#[cfg(not(feature = "pauses"))]
pub use off::*;
#[cfg(feature = "pauses")]
pub use on::*;

#[cfg(not(feature = "pauses"))]
mod off {
    /// Stays here for as long as a test wants.
    pub async fn at(_place: &str, _session: &str) {}

    /// Lets others go first now and then.
    pub async fn sway() {}
}

#[cfg(feature = "pauses")]
mod on {
    use std::collections::HashMap;
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, LazyLock, Mutex};
    use std::time::Duration;

    use axum::extract::Path;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::{Json, Router};
    use fail_parallel::{FailPointRegistry, cfg, fail_point_async};

    static PLACES: LazyLock<Arc<FailPointRegistry>> = LazyLock::new(|| {
        let places = Arc::new(FailPointRegistry::new());
        // For what happens before anybody can ask, such as `begin=1*sleep(500)`.
        for (place, action) in
            std::env::var("PAUSES").iter().flat_map(|all| all.split(';')).filter_map(|one| one.split_once('='))
        {
            cfg(places.clone(), place, action).expect("PAUSES");
        }
        places
    });
    /// How often somebody came by since the test last said what to do there.
    static VISITS: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Mutex::default);
    static SEED: LazyLock<Option<u64>> = LazyLock::new(|| std::env::var("PAUSE_SEED").ok()?.parse().ok());
    static STEPS: AtomicU64 = AtomicU64::new(0);

    pub async fn at(place: &str, session: &str) {
        sway().await;
        for name in [place.to_owned(), format!("{place}:{session}")] {
            *VISITS.lock().unwrap().entry(name.clone()).or_default() += 1;
            fail_point_async!(PLACES.clone(), &name);
        }
    }

    pub async fn sway() {
        let Some(seed) = *SEED else { return };
        let mut hasher = DefaultHasher::new();
        (seed, STEPS.fetch_add(1, Ordering::Relaxed)).hash(&mut hasher);
        let chance = hasher.finish();
        match chance % 100 {
            0..60 => {}
            60..80 => tokio::task::yield_now().await,
            // Rarely long, so that much can happen meanwhile.
            80..97 => tokio::time::sleep(Duration::from_millis(chance / 100 % 12)).await,
            _ => tokio::time::sleep(Duration::from_millis(chance / 100 % 150)).await,
        }
    }

    /// Clients say what happens at a place, such as `1*pause` or `off`, and ask how often somebody came by.
    pub fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
        let visits = |Path(place): Path<String>| async move {
            Json(VISITS.lock().unwrap().get(&place).copied().unwrap_or_default())
        };
        let set = |Path(place): Path<String>, action: String| async move {
            VISITS.lock().unwrap().remove(&place);
            match cfg(PLACES.clone(), place, &action) {
                Ok(()) => StatusCode::NO_CONTENT,
                Err(_) => StatusCode::BAD_REQUEST,
            }
        };
        Router::new().route("/pause/{place}", get(visits).post(set))
    }
}
