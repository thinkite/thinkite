//! Puts names into the order people expect: `a`, `B`, `é`, `z` instead of the order of their bytes.

use std::cmp::Ordering;
use std::sync::LazyLock;

use icu_collator::{Collator, CollatorBorrowed};
use icu_locale_core::locale;

pub fn by_name(a: &str, b: &str) -> Ordering {
    static COLLATOR: LazyLock<Option<CollatorBorrowed<'static>>> =
        LazyLock::new(|| Collator::try_new(locale!("en").into(), Default::default()).ok());
    COLLATOR.as_ref().map_or_else(|| a.cmp(b), |collator| collator.compare(a, b)).then_with(|| a.cmp(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_sorted_as_people_do() {
        let mut names = ["Zed", "b", "a", "B", "100%", "é", "_x", ".git", "f"];
        names.sort_by(|a, b| by_name(a, b));
        assert_eq!(names, ["_x", ".git", "100%", "a", "b", "B", "é", "f", "Zed"]);
    }
}
