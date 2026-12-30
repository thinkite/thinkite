//! What to make of a request that failed: how to tell it, and whether and when to try again.

use std::time::Duration;

use opencode_ai::{AiError, AiErrorReason as Reason, NetworkPhase, ProviderProblem, TransportOperation};
use url::Position;

use crate::session::message::{Problem, Response};

const TRIES: u32 = 10;
/// A model that says nothing for minutes will hardly do better the fourth time.
const TIMEOUTS: u32 = 3;
const FIRST_WAIT: Duration = Duration::from_secs(2);
const LONGEST_WAIT: Duration = Duration::from_secs(10);
/// The most a server may ask us to wait.
const LONGEST_REQUESTED: Duration = Duration::from_secs(15 * 60);
/// Without a network it is worth waiting much longer: the laptop may just have been closed.
const LONGEST_OFFLINE: Duration = Duration::from_secs(30);
const OFFLINE: Duration = Duration::from_secs(60 * 60);

pub fn problem(error: &AiError) -> Problem {
    let kind = match error.reason() {
        Reason::RateLimit { .. } => "provider.rate-limit",
        Reason::QuotaExceeded { .. } => "provider.quota",
        Reason::ContextOverflow
        | Reason::PayloadTooLarge
        | Reason::MediaLimit
        | Reason::InvalidReasoning
        | Reason::InvalidRequest { .. } => "provider.invalid-request",
        Reason::Authentication => "provider.auth",
        Reason::ContentFilter => "provider.content-filter",
        Reason::Provider { problem: ProviderProblem::Unknown, .. } => "provider.unknown",
        Reason::Provider { problem: ProviderProblem::IncompleteStream, .. } => "provider.invalid-output",
        Reason::Provider { .. } => "provider.internal",
        Reason::InvalidOutput { .. } | Reason::Incomplete { .. } => "provider.invalid-output",
        Reason::Timeout { .. } | Reason::Network { .. } => "provider.transport",
        Reason::Unsupported { .. } => "provider.unsupported-operation",
        Reason::ProviderConfiguration { .. } => "provider.no-route",
        _ => "provider.unknown",
    };
    let message = match unreachable(error) {
        Some(host) => format!("Can't reach {host}. Check the network connection. ({})", error.message()),
        None => unanswered(error.message()).unwrap_or_else(|| error.message().to_owned()),
    };
    Problem {
        kind: kind.to_owned(),
        message,
        status: error.status(),
        response: error.body().map(|body| Response { body: body.to_owned() }),
        retry_after: error.retry_after().map(|wait| wait.as_millis() as u64),
    }
}

/// The server that no connection could be made to.
fn unreachable(error: &AiError) -> Option<String> {
    let Reason::Network { url, phase: Some(NetworkPhase::Connect), .. } = error.reason() else { return None };
    let host = url.as_deref().and_then(|url| url::Url::parse(url).ok()?.host_str().map(str::to_owned));
    Some(host.unwrap_or_else(|| "the provider".to_owned()))
}

/// Says which address did not answer. The HTTP client says it less clearly, and only in its message.
fn unanswered(message: &str) -> Option<String> {
    let (url, why) = message.strip_prefix("error sending request for url (")?.split_once("): ")?;
    let url = url::Url::parse(url).ok()?;
    Some(format!("Can't reach {}: {why}", &url[Position::BeforeHost..Position::AfterPort]))
}

/// Whether another try may help. If an answer broke off, it is worth one even where the first word never came.
pub fn may_pass(error: &AiError, begun: bool) -> bool {
    let is_cut_off = match error.reason() {
        Reason::Provider { problem, .. } => *problem == ProviderProblem::IncompleteStream,
        Reason::Network { operation, .. } => *operation == TransportOperation::Read,
        Reason::Timeout { operation, .. } => *operation == Some(TransportOperation::Read),
        _ => false,
    };
    error.is_retryable() || begun && is_cut_off
}

/// ChatGPT says this with the status of a rate limit, but it lasts for hours.
fn is_plan_used_up(error: &AiError) -> bool {
    let is_it = |text: &str| text.contains("subscription_sharing_usage_limit_exceeded");
    error.code().is_some_and(is_it) || error.body().is_some_and(is_it)
}

/// Counts how often the same request was tried.
#[derive(Debug, Default)]
pub struct Patience {
    tries: u32,
    timeouts: u32,
    offline: Duration,
    next_offline: Option<Duration>,
}

impl Patience {
    /// The number of the next try, which is 2 after the first failure.
    pub fn attempt(&self) -> u32 {
        self.tries + 1
    }

    /// How long to wait until the next try, or nothing if there is no point in it. `begun` says whether a part of the
    /// answer has arrived.
    pub fn wait(&mut self, error: &AiError, begun: bool) -> Option<Duration> {
        if !may_pass(error, begun) || error.message().contains("certificate") || is_plan_used_up(error) {
            return None;
        }
        self.tries += 1;
        if unreachable(error).is_some() {
            let wait = self.next_offline.unwrap_or(FIRST_WAIT);
            self.next_offline = Some((wait * 2).min(LONGEST_OFFLINE));
            self.offline += wait;
            return (self.offline <= OFFLINE).then(|| scatter(wait));
        }
        self.timeouts += u32::from(error.is_timeout());
        if self.tries > TRIES || self.timeouts > TIMEOUTS {
            return None;
        }
        if let Some(wait) = error.retry_after() {
            return (wait <= LONGEST_REQUESTED).then_some(wait);
        }
        Some(scatter((FIRST_WAIT * 2u32.saturating_pow(self.tries - 1)).min(LONGEST_WAIT)))
    }
}

/// Many clients that fail together should not all come back together.
fn scatter(wait: Duration) -> Duration {
    wait.mul_f64(rand::random_range(0.8..1.2))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_which_address_did_not_answer() {
        let refused =
            "error sending request for url (http://localhost:11434/v1/chat): Connection refused (os error 61)";
        let expected = "Can't reach localhost:11434: Connection refused (os error 61)";
        assert_eq!(unanswered(refused).as_deref(), Some(expected));
        assert_eq!(unanswered("something else"), None);
    }

    #[test]
    fn waits_get_longer_and_end() {
        let error = AiError::new(Reason::Provider { problem: ProviderProblem::Internal, retry_after: None }, "down");
        let mut patience = Patience::default();
        let waits: Vec<_> = std::iter::from_fn(|| patience.wait(&error, false)).collect();
        assert_eq!(waits.len(), 10);
        assert!(waits[0] < Duration::from_millis(2_500) && waits[9] <= Duration::from_secs(12));
        let refused = AiError::new(Reason::Authentication, "no");
        assert_eq!(Patience::default().wait(&refused, true), None);
    }
}
