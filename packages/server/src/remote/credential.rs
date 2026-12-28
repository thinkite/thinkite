//! The credential of a device: a JWS that names the device, this computer and the account, signed by the account service.
//! It is checked without asking the service.

use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use iroh::{PublicKey, Signature};
use serde::Deserialize;
use serde::de::DeserializeOwned;

/// How far the clock here and that of the service may be apart.
const TOLERANCE: i64 = 120_000;
/// A real one has less than 400 characters.
const LONGEST: usize = 2048;

/// Why a device may not come in, or has to leave.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Refusal {
    NoCredential,
    Malformed,
    BadSignature,
    WrongHost,
    WrongClient,
    WrongOwner,
    NotYetValid,
    Expired,
    /// The user has not let this device in (`sharing/`).
    NotLetIn,
}

impl Refusal {
    pub fn name(self) -> &'static str {
        match self {
            Self::NoCredential => "no_credential",
            Self::Malformed => "malformed",
            Self::BadSignature => "bad_signature",
            Self::WrongHost => "wrong_host",
            Self::WrongClient => "wrong_client",
            Self::WrongOwner => "wrong_owner",
            Self::NotYetValid => "not_yet_valid",
            Self::Expired => "expired",
            Self::NotLetIn => "not_let_in",
        }
    }
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    typ: String,
}

/// Times are in seconds.
#[derive(Deserialize)]
struct Claims {
    sub: String,
    client: String,
    host: String,
    iat: f64,
    exp: f64,
}

/// Whom a credential has to name.
pub struct Expected<'a> {
    pub trusted: &'a [PublicKey],
    pub owner: &'a str,
    pub host: &'a str,
    pub client: &'a str,
}

/// Returns until when the device may stay, in milliseconds.
pub fn check(credential: Option<&str>, expected: &Expected<'_>, now: i64) -> Result<i64, Refusal> {
    let credential = credential.filter(|text| !text.is_empty()).ok_or(Refusal::NoCredential)?;
    if credential.len() > LONGEST {
        return Err(Refusal::Malformed);
    }
    let (signed, signature) = credential.rsplit_once('.').ok_or(Refusal::Malformed)?;
    let (header, claims) = signed.split_once('.').ok_or(Refusal::Malformed)?;
    let header: Header = decode(header)?;
    let claims: Claims = decode(claims)?;
    if header.alg != "EdDSA" || header.typ != "thinkite-connect+jwt" || claims.sub.is_empty() {
        return Err(Refusal::Malformed);
    }

    // Nothing in it counts before this.
    let signature = BASE64_URL_SAFE_NO_PAD.decode(signature).ok().and_then(|bytes| bytes.try_into().ok());
    let signature = Signature::from_bytes(&signature.ok_or(Refusal::BadSignature)?);
    if !expected.trusted.iter().any(|key| key.verify(signed.as_bytes(), &signature).is_ok()) {
        return Err(Refusal::BadSignature);
    }
    if claims.host != expected.host {
        return Err(Refusal::WrongHost);
    }
    if claims.client != expected.client {
        return Err(Refusal::WrongClient);
    }
    // Before the time, because a new one would not help a device of another account.
    if claims.sub != expected.owner {
        return Err(Refusal::WrongOwner);
    }
    if (claims.iat * 1000.0) as i64 > now + TOLERANCE {
        return Err(Refusal::NotYetValid);
    }
    let until = ((claims.exp * 1000.0) as i64).saturating_add(TOLERANCE);
    if now >= until { Err(Refusal::Expired) } else { Ok(until) }
}

fn decode<T: DeserializeOwned>(part: &str) -> Result<T, Refusal> {
    let bytes = BASE64_URL_SAFE_NO_PAD.decode(part).map_err(|_| Refusal::Malformed)?;
    serde_json::from_slice(&bytes).map_err(|_| Refusal::Malformed)
}

#[cfg(test)]
pub mod tests {
    use iroh::SecretKey;
    use serde_json::{Value, json};

    use super::*;

    pub fn sign(service: &SecretKey, header: &Value, claims: &Value) -> String {
        let [header, claims] = [header, claims].map(|part| BASE64_URL_SAFE_NO_PAD.encode(part.to_string()));
        let signed = format!("{header}.{claims}");
        let signature = BASE64_URL_SAFE_NO_PAD.encode(service.sign(signed.as_bytes()).to_bytes());
        format!("{signed}.{signature}")
    }

    pub fn header() -> Value {
        json!({"alg": "EdDSA", "typ": "thinkite-connect+jwt"})
    }

    #[test]
    fn only_the_right_credential_counts() {
        let (service, other) = (SecretKey::from_bytes(&[1; 32]), SecretKey::from_bytes(&[2; 32]));
        let trusted = [service.public()];
        let expected = Expected { trusted: &trusted, owner: "ada", host: "mac", client: "phone" };
        let now = 1_000_000_000;
        let check = |credential: &str| super::check(Some(credential), &expected, now);
        let claims = |changes: Value| {
            let mut claims =
                json!({"sub": "ada", "client": "phone", "host": "mac", "iat": 1_000_000, "exp": 1_000_600});
            claims.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
            claims
        };
        let with = |changes| check(&sign(&service, &header(), &claims(changes)));

        assert_eq!(with(json!({})), Ok(1_000_600_000 + TOLERANCE));
        assert_eq!(with(json!({"host": "pc"})), Err(Refusal::WrongHost));
        assert_eq!(with(json!({"client": "tablet"})), Err(Refusal::WrongClient));
        assert_eq!(with(json!({"sub": "bob", "exp": 1})), Err(Refusal::WrongOwner));
        assert_eq!(with(json!({"iat": 1_000_119})), with(json!({})));
        assert_eq!(with(json!({"iat": 1_000_121})), Err(Refusal::NotYetValid));
        assert_eq!(with(json!({"exp": 999_881})), Ok(999_881_000 + TOLERANCE));
        assert_eq!(with(json!({"exp": 999_880})), Err(Refusal::Expired));
        assert_eq!(with(json!({"exp": "soon"})), Err(Refusal::Malformed));
        assert_eq!(with(json!({"sub": ""})), Err(Refusal::Malformed));

        assert_eq!(check(&sign(&other, &header(), &claims(json!({})))), Err(Refusal::BadSignature));
        let foreign = json!({"alg": "EdDSA", "typ": "JWT"});
        assert_eq!(check(&sign(&service, &foreign, &claims(json!({})))), Err(Refusal::Malformed));
        // Changed after it was signed.
        let good = sign(&service, &header(), &claims(json!({})));
        let changed = BASE64_URL_SAFE_NO_PAD.encode(claims(json!({"exp": 9_000_000})).to_string());
        let parts: Vec<_> = good.split('.').collect();
        assert_eq!(check(&format!("{}.{changed}.{}", parts[0], parts[2])), Err(Refusal::BadSignature));
        assert_eq!(check(&good.replace('.', "")), Err(Refusal::Malformed));
        assert_eq!(check(&"x".repeat(LONGEST + 1)), Err(Refusal::Malformed));
        assert_eq!(super::check(None, &expected, now), Err(Refusal::NoCredential));
    }
}
